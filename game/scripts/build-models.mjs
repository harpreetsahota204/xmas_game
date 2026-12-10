#!/usr/bin/env node
/**
 * Fetches and optimizes the game's 3D models for the browser.
 *
 * Reads `assets/models.manifest.json`, downloads each CC0 source GLB into a
 * local cache (`assets/.cache/`, gitignored), then runs gltf-transform to fit
 * the game's budgets and writes `public/models/<id>.glb`:
 *
 *   1. weld + simplify to `targetTriangles` (meshoptimizer; skinning kept)
 *   2. resize textures to `textureSize`, re-encode as WebP
 *   3. prune/dedup, then meshopt-compress geometry (the game's GLTFLoader
 *      registers MeshoptDecoder)
 *
 * Re-running is cheap: sources are cached by id. Usage:
 *   node scripts/build-models.mjs              # all models
 *   node scripts/build-models.mjs santa rink   # only these ids
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

async function main() {
  const { models } = JSON.parse(await readFile(manifestPath, 'utf8'));
  // Optional ids on the command line restrict the build to those models.
  const only = new Set(process.argv.slice(2));
  await mkdir(cacheDir, { recursive: true });
  await mkdir(outDir, { recursive: true });

  for (const model of models) {
    if (only.size > 0 && !only.has(model.id)) continue;

    // Stage 1: fetch the source once into the cache.
    const source = path.join(cacheDir, `${model.id}.source.glb`);
    if (!existsSync(source)) {
      const response = await fetch(model.source);
      if (!response.ok) throw new Error(`${model.id}: download failed (${response.status})`);
      await writeFile(source, Buffer.from(await response.arrayBuffer()));
    }

    // Stage 2: simplify to budget. Ratio is derived from the source's
    // triangle count; the error cap stops simplification from destroying
    // silhouettes on already-light models.
    const sourceTriangles = triangleCount(source);
    const ratio = Math.min(1, model.targetTriangles / Math.max(sourceTriangles, 1));
    const simplified = path.join(cacheDir, `${model.id}.simplified.glb`);
    gltf(['weld', source, simplified]);
    if (ratio < 1) {
      gltf(['simplify', simplified, simplified, '--ratio', ratio.toFixed(5), '--error', '0.01']);
    }

    // Stage 3: textures to budget as WebP, then prune + meshopt compress.
    const output = path.join(outDir, `${model.id}.glb`);
    gltf(['resize', simplified, output, '--width', String(model.textureSize), '--height', String(model.textureSize)]);
    gltf(['webp', output, output]);
    gltf(['prune', output, output]);
    gltf(['meshopt', output, output]);

    const { size } = await stat(output);
    console.log(
      `${model.id.padEnd(8)} ${sourceTriangles.toLocaleString().padStart(9)} -> ${triangleCount(output)
        .toLocaleString()
        .padStart(7)} tris  ${(size / 1e6).toFixed(2)} MB`,
    );
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
