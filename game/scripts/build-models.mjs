#!/usr/bin/env node
/**
 * Fetches and optimizes the game's 3D models for the browser.
 *
 * Reads `assets/models.manifest.json`, downloads each CC0 source GLB into a
 * local cache (`assets/.cache/`, gitignored), then runs gltf-transform to fit
 * the game's budgets and writes `public/models/<id>.glb`:
 *
 *   0. optional `dropNodes`: delete named nodes (hidden interiors, glass
 *      that would render opaque) before anything counts their triangles;
 *      optional `keepAnimations`: keep only these clips (rigged sources
 *      ship every clip twice, e.g. `Gallop` and `AnimalArmature|Gallop`)
 *   1. weld + simplify to `targetTriangles` (meshoptimizer; skinning kept;
 *      `simplifyError` overrides the default 0.01 error cap for sources
 *      that must shrink 100x+). `simplifyFlags` (e.g. `["Permissive",
 *      "Prune"]`) switches to a per-primitive meshoptimizer pass with those
 *      flags: procedural kit models are hundreds of UV islands, and the
 *      default simplifier will not collapse across their seams (the elf
 *      cottage stalls at 11.7k of a 4k target; Permissive reaches it);
 *      `simplifyKeepNodes` lists nodes that pass through unsimplified
 *      (tiny emissive panels a uniform ratio would delete)
 *   2. resize textures to `textureSize`, re-encode as WebP
 *   3. prune/dedup, then meshopt-compress geometry (the game's GLTFLoader
 *      registers MeshoptDecoder)
 *
 * Optional `lods` entries write extra, coarser copies as
 * `public/models/<id>-<suffix>.glb` (same pipeline, their own triangle /
 * texture budgets and extra `dropNodes`), for props instanced by the
 * hundred that need a mid-distance level of detail.
 *
 * A source already present in the cache (e.g. copied from a local
 * download) is used as-is. Re-running is cheap: sources are cached by id.
 * Usage:
 *   node scripts/build-models.mjs              # all models
 *   node scripts/build-models.mjs santa rink   # only these ids
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { compactPrimitive, weld } from '@gltf-transform/functions';
import { MeshoptSimplifier } from 'meshoptimizer';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = path.join(root, 'assets', 'models.manifest.json');
const cacheDir = path.join(root, 'assets', '.cache');
const outDir = path.join(root, 'public', 'models');
const cli = path.join(root, 'node_modules', '.bin', 'gltf-transform');

/** Runs one gltf-transform command, failing loudly with its output. */
function gltf(args) {
  execFileSync(cli, args, { stdio: ['ignore', 'ignore', 'inherit'] });
}

/**
 * Reads the triangle count gltf-transform reports for a file.
 *
 * The CSV MESHES section has rows `#,name,mode,meshPrimitives,glPrimitives,…`;
 * for TRIANGLES-mode meshes, glPrimitives is the triangle count (× instances).
 */
function triangleCount(file) {
  const csv = execFileSync(cli, ['inspect', file, '--format', 'csv'], { encoding: 'utf8' });
  const rows = csv.matchAll(/^\d+,[^,\n]*,TRIANGLES,\d+,(\d+),.*,(\d+),\d+$/gm);
  let total = 0;
  for (const [, primitives, instances] of rows) total += Number(primitives) * Math.max(1, Number(instances));
  return total;
}

/** Default simplification error cap: stops light models losing their silhouettes. */
const DEFAULT_SIMPLIFY_ERROR = 0.01;

/**
 * Writes a copy of `input` without the named nodes (and their meshes) to
 * `output`, keeping only the `keepAnimations` clips when that list is given.
 * Extensions are registered so e.g. emissive strength survives. The later
 * `prune` stage removes the dropped clips' orphaned keyframe data.
 */
async function trimSource(input, output, names, keepAnimations) {
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  const document = await io.read(input);
  const drop = new Set(names ?? []);
  for (const node of document.getRoot().listNodes()) {
    if (!drop.has(node.getName())) continue;
    node.getMesh()?.dispose();
    node.dispose();
  }
  if (keepAnimations) {
    const keep = new Set(keepAnimations);
    for (const animation of document.getRoot().listAnimations()) {
      if (!keep.has(animation.getName())) animation.dispose();
    }
  }
  await io.write(output, document);
}

/**
 * Weights of UV and normal error in the attribute-aware simplifier,
 * relative to geometric error. With Permissive the simplifier may collapse
 * across UV seams; weighting UVs makes those collapses expensive, so they
 * happen last and texture atlases do not smear (measured on the elf
 * cottage and reindeer stable: weight 0 streaks candy stripes across the
 * walls, 1 keeps every panel clean at the same triangle count).
 */
const UV_ERROR_WEIGHT = 1;
const NORMAL_ERROR_WEIGHT = 0.5;

/**
 * Simplifies every primitive of `input` to `ratio` of its triangles with
 * meshoptimizer `flags` (attribute-aware: UVs and normals count toward the
 * error) and writes `output`. Vertices are only re-indexed, never moved, so
 * UVs, normals and skin weights stay valid; unused vertices are compacted
 * away afterwards.
 */
async function simplifyWithFlags(input, output, ratio, error, flags, keepNodes = []) {
  await MeshoptSimplifier.ready;
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  const document = await io.read(input);
  await document.transform(weld());
  // Meshes of `keepNodes` stay at full detail (a uniform ratio would
  // decimate a cottage's 2-tri window glow panels out of existence).
  const keep = new Set(
    document.getRoot().listNodes().filter((node) => keepNodes.includes(node.getName())).map((node) => node.getMesh()),
  );
  for (const mesh of document.getRoot().listMeshes()) {
    if (keep.has(mesh)) continue;
    for (const primitive of mesh.listPrimitives()) {
      const indexAccessor = primitive.getIndices();
      const position = primitive.getAttribute('POSITION');
      if (!indexAccessor || !position || primitive.getMode() !== 4) continue; // TRIANGLES only
      const uv = primitive.getAttribute('TEXCOORD_0');
      const normal = primitive.getAttribute('NORMAL');
      const count = position.getCount();
      // Packed per-vertex attributes for the error metric: u, v, nx, ny, nz.
      const attributes = new Float32Array(count * 5);
      const uvScratch = [0, 0];
      const normalScratch = [0, 0, 0];
      for (let i = 0; i < count; i++) {
        if (uv) attributes.set(uv.getElement(i, uvScratch), i * 5);
        if (normal) attributes.set(normal.getElement(i, normalScratch), i * 5 + 2);
      }
      const weights = [UV_ERROR_WEIGHT, UV_ERROR_WEIGHT, NORMAL_ERROR_WEIGHT, NORMAL_ERROR_WEIGHT, NORMAL_ERROR_WEIGHT];
      const indices = Uint32Array.from(indexAccessor.getArray());
      const positions = Float32Array.from(position.getArray());
      const target = Math.max(3, Math.floor((indices.length * ratio) / 3) * 3);
      const [simplified] = MeshoptSimplifier.simplifyWithAttributes(
        indices, positions, 3, attributes, 5, weights, null, target, error, flags,
      );
      // Prune can delete a primitive outright (tiny bulbs at LOD distance);
      // empty primitives are invalid glTF, so drop them.
      if (simplified.length === 0) {
        primitive.dispose();
        continue;
      }
      indexAccessor.setArray(simplified);
      compactPrimitive(primitive);
    }
  }
  await io.write(output, document);
}

/**
 * Runs stages 0-3 (see module doc) from a cached source to one output GLB.
 */
async function optimize(
  source,
  output,
  { targetTriangles, textureSize, simplifyError, simplifyFlags, simplifyKeepNodes, dropNodes: names, keepAnimations },
) {
  let input = source;
  if ((names && names.length > 0) || keepAnimations) {
    input = path.join(cacheDir, `${path.basename(output, '.glb')}.trimmed.glb`);
    await trimSource(source, input, names, keepAnimations);
  }

  // Simplify to budget. Ratio is derived from the source's triangle count;
  // the error cap stops simplification from destroying silhouettes on
  // already-light models.
  const sourceTriangles = triangleCount(input);
  const ratio = Math.min(1, targetTriangles / Math.max(sourceTriangles, 1));
  const simplified = path.join(cacheDir, `${path.basename(output, '.glb')}.simplified.glb`);
  const error = simplifyError ?? DEFAULT_SIMPLIFY_ERROR;
  if (simplifyFlags && ratio < 1) {
    await simplifyWithFlags(input, simplified, ratio, error, simplifyFlags, simplifyKeepNodes);
  } else {
    gltf(['weld', input, simplified]);
    if (ratio < 1) gltf(['simplify', simplified, simplified, '--ratio', ratio.toFixed(5), '--error', String(error)]);
  }

  // Textures to budget as WebP, then prune + meshopt compress.
  gltf(['resize', simplified, output, '--width', String(textureSize), '--height', String(textureSize)]);
  gltf(['webp', output, output]);
  gltf(['prune', output, output]);
  gltf(['meshopt', output, output]);

  const { size } = await stat(output);
  console.log(
    `${path.basename(output, '.glb').padEnd(22)} ${sourceTriangles.toLocaleString().padStart(9)} -> ${triangleCount(output)
      .toLocaleString()
      .padStart(7)} tris  ${(size / 1e6).toFixed(2)} MB`,
  );
}

async function main() {
  const { models } = JSON.parse(await readFile(manifestPath, 'utf8'));
  // Optional ids on the command line restrict the build to those models.
  const only = new Set(process.argv.slice(2));
  await mkdir(cacheDir, { recursive: true });
  await mkdir(outDir, { recursive: true });

  for (const model of models) {
    if (only.size > 0 && !only.has(model.id)) continue;

    // Fetch the source once into the cache (a pre-seeded local copy wins).
    const source = path.join(cacheDir, `${model.id}.source.glb`);
    if (!existsSync(source)) {
      const response = await fetch(model.source);
      if (!response.ok) throw new Error(`${model.id}: download failed (${response.status})`);
      await writeFile(source, Buffer.from(await response.arrayBuffer()));
    }

    // Stages 0-3, then any coarser LOD copies (their drop lists add to the model's).
    await optimize(source, path.join(outDir, `${model.id}.glb`), model);
    for (const lod of model.lods ?? []) {
      await optimize(source, path.join(outDir, `${model.id}-${lod.suffix}.glb`), {
        simplifyFlags: model.simplifyFlags,
        simplifyKeepNodes: model.simplifyKeepNodes,
        ...lod,
        dropNodes: [...(model.dropNodes ?? []), ...(lod.dropNodes ?? [])],
      });
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
