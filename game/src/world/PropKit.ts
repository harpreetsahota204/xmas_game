import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { loadModelVerified } from '../utils/loadModel';

/**
 * Street-prop kit: loads the CC0 prop GLBs (see `assets/models.manifest.json`
 * and `docs/ASSETS.md`) and converts each into instancing-ready parts.
 *
 * Why a conversion step: an `InstancedMesh` draws one geometry with one
 * material, but a GLB is a node tree whose meshes carry their own transforms
 * and (often) several materials. Each model is therefore flattened:
 *
 * - every mesh's node transform is baked into its geometry, and the whole
 *   model is re-based so it is centred on X/Z and rests on y = 0 (instancing
 *   matrices then only need position, yaw and uniform scale);
 * - quantized attributes (`KHR_mesh_quantization`: int16 positions, int8
 *   normals) are expanded to float32 first, because baking a node scale into
 *   normalized integers would clamp everything outside [-1, 1];
 * - meshes sharing a textured material are merged into one part; untextured
 *   meshes are merged into a single vertex-coloured part; emissive untextured
 *   meshes (lantern glass, bulbs) are merged into one unlit vertex-coloured
 *   "glow" part, so a market stall is 2 draw calls instead of 6.
 *
 * Each high-poly prop also gets a **proxy**: a few-dozen-triangle lathe of
 * the model's own silhouette, coloured per height band from its texture.
 * StreetDressing draws the full model only for the instances nearest the
 * sleigh and the proxy everywhere else (a lamp post is 3,432 triangles; two
 * thousand of them at full detail would blow the frame budget ~10×).
 *
 * Materials are `MeshStandardMaterial` (converted to cel shading by the
 * Game's `toonifyScene`, which keeps `map`, `color`, `emissive` and vertex
 * colours) or `MeshBasicMaterial` for glow parts, which toonify leaves alone
 * so they stay unlit and read as light sources.
 *
 * Ownership: the kit's geometries and materials are handed to the
 * StreetDressing that consumes it, which disposes them with its group.
 */

/** Ids of the props this kit loads (file names in `public/models/`). */
export type PropId =
  | 'lamp-post'
  | 'xmas-tree'
  | 'pine'
  | 'snowman'
  | 'mailbox'
  | 'market-stall'
  | 'snow-drift'
  | 'ice-star'
  | 'rink';

/** Every prop id, in load order. */
export const PROP_IDS: readonly PropId[] = [
  'lamp-post',
  'xmas-tree',
  'pine',
  'snowman',
  'mailbox',
  'market-stall',
  'snow-drift',
  'ice-star',
  'rink',
];

/** How a part is shaded; drives LOD and ink decisions in StreetDressing. */
export type PropPartKind =
  /** One textured GLB material (merged across meshes that share it). */
  | 'textured'
  /** All untextured, non-emissive meshes, merged with vertex colours. */
  | 'flat'
  /** Emissive untextured meshes (lantern glass, bulbs): unlit, vertex-coloured. */
  | 'glow'
  /** Low-poly silhouette stand-in for distant instances. */
  | 'proxy';

/** One geometry + material pair, ready to become an `InstancedMesh`. */
export interface PropPart {
  /** Geometry in the model's normalized frame (centred on X/Z, base at y = 0). */
  readonly geometry: THREE.BufferGeometry;
  /** Material shared by every instance of this part. */
  readonly material: THREE.Material;
  /** Shading role of the part. */
  readonly kind: PropPartKind;
  /** Triangle count of one instance (for budgeting and stats). */
  readonly triangles: number;
}

/** One prop flattened into instancing parts. */
export interface PropModel {
  /** Prop id (matches the GLB file name). */
  readonly id: PropId;
  /** Full-detail parts. */
  readonly parts: readonly PropPart[];
  /**
   * Distant stand-in replacing every non-glow part, or `null` when the prop
   * is rare enough to always draw at full detail (set pieces, the rink).
   */
  readonly proxy: PropPart | null;
  /** Bounding-box size in metres at scale 1 (x = width, y = height, z = depth). */
  readonly size: THREE.Vector3;
  /** Bounds of the glow parts in the normalized frame (lamp-head anchor), or `null`. */
  readonly glowBounds: THREE.Box3 | null;
}

/** The loaded prop kit, consumed by `StreetDressing`. */
export interface PropKit {
  /** Every prop, keyed by id. */
  readonly models: Readonly<Record<PropId, PropModel>>;
}

/** Proxy (far LOD) settings per prop; props without an entry draw full detail everywhere. */
interface ProxySpec {
  /** Radial segments of the lathe (5 reads as round at 70 m; each costs 2 tris per band). */
  segments: number;
  /** Height bands sampled from the model's silhouette. */
  bands: number;
  /** Outline radius percentile per band (default {@link PROXY_RADIUS_PERCENTILE}). */
  percentile?: number;
  /**
   * Per-band colours (sRGB hex, bottom → top) overriding the texture
   * average. Needed where averaging mixes two strong colours into a muddy
   * third (pine: dark needles + white snow average to grey).
   */
  colors?: number[];
}

const PROXY_SPECS: Partial<Record<PropId, ProxySpec>> = {
  // Lamp: mostly a thin pole; 6 bands catch base, pole and lantern head.
  'lamp-post': { segments: 5, bands: 6 },
  // Pine: canopy envelope (95th percentile), needle green banded with snow
  // on the tiers, white tip — the full model's read at a distance.
  pine: {
    segments: 6,
    bands: 6,
    percentile: 0.95,
    colors: [0x2a5e4f, 0x2a5e4f, 0xdfe7ec, 0x2e6655, 0xdfe7ec, 0xf1f5f7],
  },
  // Snowman: stacked balls read well with 5 bands.
  snowman: { segments: 6, bands: 5 },
  // Mailbox: boxy, so a 4-sided lathe (a box) on 3 bands.
  mailbox: { segments: 4, bands: 3 },
  // Drift: a low mound; 3 bands make a dome.
  'snow-drift': { segments: 6, bands: 3 },
};

/**
 * Lantern glass colour for lamp posts (linear RGB):
 * a warm sodium-gold (brief: #ffcf7a-ish, a touch deeper so it stays gold
 * rather than clipping to white), pushed above 1.0 so it reads as a light
 * source in the HDR colour pass.
 */
const LAMP_GLASS_COLOR = new THREE.Color(0xffc062).multiplyScalar(1.8);

/** Upper bound for glow vertex colours, so HDR emissive strengths don't blow out to white. */
const MAX_GLOW_VALUE = 3;

/** Size (px) of the downsampled texture used to colour proxies; 32² keeps the average of each region. */
const TEXTURE_SAMPLE_SIZE = 32;

/** Proxy radius percentile per band: ignores outliers like snowman stick arms or a lamp's base flare. */
const PROXY_RADIUS_PERCENTILE = 0.85;

/**
 * Loads every street prop in parallel and converts it to instancing parts.
 *
 * @param baseUrl - Base URL the `models/` folder lives under (usually `import.meta.env.BASE_URL`).
 * @returns The prop kit; ownership of its GPU resources passes to the consumer.
 */
export async function loadPropKit(baseUrl: string): Promise<PropKit> {
  const loader = new GLTFLoader();
  // The optimized GLBs use EXT_meshopt_compression + KHR_mesh_quantization.
  loader.setMeshoptDecoder(MeshoptDecoder);

  const shared = createSharedMaterials();
  const loaded = await Promise.all(
    // Verified load: retries once if any embedded texture failed (see utils/loadModel.ts).
    PROP_IDS.map((id) => loadModelVerified(loader, `${baseUrl}models/${id}.glb`)),
  );

  const models = {} as Record<PropId, PropModel>;
  PROP_IDS.forEach((id, index) => {
    models[id] = flattenModel(id, loaded[index].scene, shared);
  });
  return { models };
}

/** Materials shared by every prop's merged parts (one program, fewer state changes). */
interface SharedMaterials {
  flat: THREE.MeshStandardMaterial;
  glow: THREE.MeshBasicMaterial;
  proxy: THREE.MeshStandardMaterial;
}

function createSharedMaterials(): SharedMaterials {
  return {
    flat: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0 }),
    // Unlit: glass and bulbs are light sources, not lit surfaces.
    glow: new THREE.MeshBasicMaterial({ vertexColors: true }),
    proxy: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, metalness: 0 }),
  };
}

/** A baked mesh awaiting merge: float geometry in model space plus its source material. */
interface BakedMesh {
  geometry: THREE.BufferGeometry;
  material: THREE.MeshStandardMaterial;
}

/**
 * Flattens a loaded GLB scene into instancing parts (see module doc).
 */
function flattenModel(id: PropId, root: THREE.Object3D, shared: SharedMaterials): PropModel {
  root.updateMatrixWorld(true);
  const baked: BakedMesh[] = [];
  root.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    const material = Array.isArray(object.material) ? object.material[0] : object.material;
    if (!(material instanceof THREE.MeshStandardMaterial)) return;
    const geometry = toFloatGeometry(object.geometry as THREE.BufferGeometry);
    geometry.applyMatrix4(object.matrixWorld);
    baked.push({ geometry, material });
  });
  if (baked.length === 0) throw new Error(`Prop ${id} has no standard-material meshes.`);

  // Re-base: centre on X/Z, rest on y = 0, so instance matrices are just T·R·S.
  const bounds = new THREE.Box3();
  for (const mesh of baked) {
    mesh.geometry.computeBoundingBox();
    if (mesh.geometry.boundingBox) bounds.union(mesh.geometry.boundingBox);
  }
  const centre = bounds.getCenter(new THREE.Vector3());
  const rebase = new THREE.Matrix4().makeTranslation(-centre.x, -bounds.min.y, -centre.z);
  for (const mesh of baked) mesh.geometry.applyMatrix4(rebase);
  const size = bounds.getSize(new THREE.Vector3());

  // Classify and merge.
  const texturedGroups = new Map<THREE.MeshStandardMaterial, THREE.BufferGeometry[]>();
  const flatGeometries: THREE.BufferGeometry[] = [];
  const glowGeometries: THREE.BufferGeometry[] = [];
  for (const { geometry, material } of baked) {
    if (material.map) {
      const list = texturedGroups.get(material) ?? [];
      list.push(geometry);
      texturedGroups.set(material, list);
    } else if (isEmissive(material)) {
      const glow = id === 'lamp-post' ? LAMP_GLASS_COLOR : emissiveColor(material);
      glowGeometries.push(withVertexColor(stripToPositionNormal(geometry), glow));
    } else {
      flatGeometries.push(withVertexColor(stripToPositionNormal(geometry), material.color));
    }
  }

  const parts: PropPart[] = [];
  const unusedMaterials = new Set(baked.map((mesh) => mesh.material));
  for (const [material, geometries] of texturedGroups) {
    // Normal/roughness maps are dropped by toonify; free them now.
    material.normalMap?.dispose();
    material.roughnessMap?.dispose();
    material.metalnessMap?.dispose();
    material.normalMap = null;
    material.roughnessMap = null;
    material.metalnessMap = null;
    parts.push(makePart(mergeOrSingle(geometries, id), material, 'textured'));
    unusedMaterials.delete(material);
  }
  if (flatGeometries.length > 0) parts.push(makePart(mergeOrSingle(flatGeometries, id), shared.flat, 'flat'));
  let glowBounds: THREE.Box3 | null = null;
  if (glowGeometries.length > 0) {
    const glow = mergeOrSingle(glowGeometries, id);
    glow.computeBoundingBox();
    glowBounds = glow.boundingBox ? glow.boundingBox.clone() : null;
    parts.push(makePart(glow, shared.glow, 'glow'));
  }
  // Untextured source materials were replaced by the shared ones.
  for (const material of unusedMaterials) material.dispose();

  const spec = PROXY_SPECS[id];
  const proxy = spec ? makePart(buildProxy(baked, size, glowBounds, spec), shared.proxy, 'proxy') : null;
  // The baked source geometries were copied into the merged parts.
  for (const mesh of baked) {
    if (!parts.some((part) => part.geometry === mesh.geometry)) mesh.geometry.dispose();
  }

  return { id, parts, proxy, size, glowBounds };
}

function makePart(geometry: THREE.BufferGeometry, material: THREE.Material, kind: PropPartKind): PropPart {
  geometry.computeBoundingSphere();
  const triangles = (geometry.index ? geometry.index.count : geometry.getAttribute('position').count) / 3;
  return { geometry, material, kind, triangles };
}

function mergeOrSingle(geometries: THREE.BufferGeometry[], id: PropId): THREE.BufferGeometry {
  if (geometries.length === 1) return geometries[0];
  const merged = mergeGeometries(geometries, false);
  if (!merged) throw new Error(`Prop ${id}: parts could not be merged (attribute mismatch).`);
  return merged;
}

/** Emissive enough to count as a light source (glass, bulbs), ignoring faint tints. */
function isEmissive(material: THREE.MeshStandardMaterial): boolean {
  const e = material.emissive;
  return Math.max(e.r, e.g, e.b) * material.emissiveIntensity > 0.05;
}

/** Linear emissive radiance of a material, capped so HDR strengths stay coloured. */
function emissiveColor(material: THREE.MeshStandardMaterial): THREE.Color {
  const color = material.emissive.clone().multiplyScalar(material.emissiveIntensity);
  const peak = Math.max(color.r, color.g, color.b);
  if (peak > MAX_GLOW_VALUE) color.multiplyScalar(MAX_GLOW_VALUE / peak);
  return color;
}

/**
 * Copies a (possibly quantized / interleaved) geometry into plain float32
 * attributes: position, normal and uv (when present) plus the index.
 */
function toFloatGeometry(source: THREE.BufferGeometry): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  for (const name of ['position', 'normal', 'uv'] as const) {
    const attribute = source.getAttribute(name) as THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined;
    if (!attribute) continue;
    const itemSize = attribute.itemSize;
    const array = new Float32Array(attribute.count * itemSize);
    for (let i = 0; i < attribute.count; i++) {
      // getX/Y/Z de-normalize quantized integers.
      array[i * itemSize] = attribute.getX(i);
      if (itemSize > 1) array[i * itemSize + 1] = attribute.getY(i);
      if (itemSize > 2) array[i * itemSize + 2] = attribute.getZ(i);
    }
    geometry.setAttribute(name, new THREE.BufferAttribute(array, itemSize));
  }
  if (!geometry.getAttribute('normal')) geometry.computeVertexNormals();
  if (source.index) geometry.setIndex(new THREE.BufferAttribute(Uint32Array.from(source.index.array), 1));
  return geometry;
}

/** Keeps only position + normal (+ index) so untextured meshes can merge regardless of UVs. */
function stripToPositionNormal(geometry: THREE.BufferGeometry): THREE.BufferGeometry {
  const stripped = new THREE.BufferGeometry();
  stripped.setAttribute('position', geometry.getAttribute('position'));
  stripped.setAttribute('normal', geometry.getAttribute('normal'));
  // Normalize index presence so mergeGeometries accepts the set.
  stripped.setIndex(geometry.index ?? sequentialIndex(geometry.getAttribute('position').count));
  return stripped;
}

function sequentialIndex(count: number): THREE.BufferAttribute {
  const index = new Uint32Array(count);
  for (let i = 0; i < count; i++) index[i] = i;
  return new THREE.BufferAttribute(index, 1);
}

function withVertexColor(geometry: THREE.BufferGeometry, color: THREE.Color): THREE.BufferGeometry {
  const count = geometry.getAttribute('position').count;
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    colors[i * 3] = color.r;
    colors[i * 3 + 1] = color.g;
    colors[i * 3 + 2] = color.b;
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geometry;
}

/** RGBA pixels of a texture downsampled to TEXTURE_SAMPLE_SIZE², or null if unreadable. */
function sampleTexture(texture: THREE.Texture): Uint8ClampedArray | null {
  const image = texture.image as CanvasImageSource | undefined;
  if (!image) return null;
  const canvas = document.createElement('canvas');
  canvas.width = TEXTURE_SAMPLE_SIZE;
  canvas.height = TEXTURE_SAMPLE_SIZE;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  try {
    context.drawImage(image, 0, 0, TEXTURE_SAMPLE_SIZE, TEXTURE_SAMPLE_SIZE);
    return context.getImageData(0, 0, TEXTURE_SAMPLE_SIZE, TEXTURE_SAMPLE_SIZE).data;
  } catch {
    return null; // tainted or detached image: fall back to the material colour
  }
}

/**
 * Builds the far-LOD proxy: an (elliptical) lathe of the model's silhouette.
 *
 * The model is cut into horizontal bands; in each band the outline radius is
 * the 85th-percentile vertex radius (normalized by the half-width and
 * half-depth, so non-round props become ellipses), and the band colour is
 * the average of its vertices' texture colours. Bands overlapping the glow
 * parts are pinched inside the glass so the lantern still shows at distance.
 */
function buildProxy(
  baked: BakedMesh[],
  size: THREE.Vector3,
  glowBounds: THREE.Box3 | null,
  spec: ProxySpec,
): THREE.BufferGeometry {
  const halfX = Math.max(size.x / 2, 1e-3);
  const halfZ = Math.max(size.z / 2, 1e-3);
  const height = Math.max(size.y, 1e-3);
  const radii: number[][] = Array.from({ length: spec.bands }, () => []);
  const sums = Array.from({ length: spec.bands }, () => new THREE.Vector4());
  const sample = new THREE.Color();

  for (const { geometry, material } of baked) {
    if (!material.map && isEmissive(material)) continue; // glow parts stay real at every LOD
    const pixels = material.map ? sampleTexture(material.map) : null;
    const position = geometry.getAttribute('position');
    const uv = geometry.getAttribute('uv');
    for (let i = 0; i < position.count; i++) {
      const x = position.getX(i);
      const y = position.getY(i);
      const z = position.getZ(i);
      const band = Math.min(spec.bands - 1, Math.max(0, Math.floor((y / height) * spec.bands)));
      radii[band].push(Math.hypot(x / halfX, z / halfZ));
      if (pixels && uv) {
        // glTF UVs have a top-left origin (textures use flipY = false).
        const u = uv.getX(i) - Math.floor(uv.getX(i));
        const v = uv.getY(i) - Math.floor(uv.getY(i));
        const px = Math.min(TEXTURE_SAMPLE_SIZE - 1, Math.floor(u * TEXTURE_SAMPLE_SIZE));
        const py = Math.min(TEXTURE_SAMPLE_SIZE - 1, Math.floor(v * TEXTURE_SAMPLE_SIZE));
        const offset = (py * TEXTURE_SAMPLE_SIZE + px) * 4;
        sample.setRGB(pixels[offset] / 255, pixels[offset + 1] / 255, pixels[offset + 2] / 255, THREE.SRGBColorSpace);
        sample.multiply(material.color);
      } else {
        sample.copy(material.color);
      }
      sums[band].x += sample.r;
      sums[band].y += sample.g;
      sums[band].z += sample.b;
      sums[band].w += 1;
    }
  }

  // Pinch radius for bands at lantern height (normalized glow half-extent).
  const glowRadius = glowBounds
    ? 0.9 * Math.max((glowBounds.max.x - glowBounds.min.x) / 2 / halfX, (glowBounds.max.z - glowBounds.min.z) / 2 / halfZ)
    : Infinity;

  const profile: THREE.Vector2[] = [];
  const bandColors: THREE.Color[] = [];
  let lastRadius = 0.1;
  for (let band = 0; band < spec.bands; band++) {
    const list = radii[band].sort((a, b) => a - b);
    const percentile = spec.percentile ?? PROXY_RADIUS_PERCENTILE;
    let radius = list.length > 0 ? list[Math.floor((list.length - 1) * percentile)] : lastRadius;
    const bandMin = (band / spec.bands) * height;
    const bandMax = ((band + 1) / spec.bands) * height;
    if (glowBounds && bandMax > glowBounds.min.y && bandMin < glowBounds.max.y) radius = Math.min(radius, glowRadius);
    lastRadius = radius;
    profile.push(new THREE.Vector2(radius, ((band + 0.5) / spec.bands) * height));
    const sum = sums[band];
    const override = spec.colors?.[band];
    if (override !== undefined) bandColors.push(new THREE.Color(override)); // hex is sRGB → linear
    else bandColors.push(sum.w > 0 ? new THREE.Color(sum.x / sum.w, sum.y / sum.w, sum.z / sum.w) : new THREE.Color(0.5, 0.5, 0.5));
  }
  // Close the outline: base ring on the ground, apex on top.
  profile.unshift(new THREE.Vector2(profile[0].x, 0));
  bandColors.unshift(bandColors[0].clone());
  profile.push(new THREE.Vector2(0, height));
  bandColors.push(bandColors[bandColors.length - 1].clone());

  const lathe = new THREE.LatheGeometry(profile, spec.segments);
  lathe.deleteAttribute('uv');
  lathe.scale(halfX, 1, halfZ);
  lathe.computeVertexNormals();
  // LatheGeometry lays vertices out segment-major: index = segment * points + point.
  const count = lathe.getAttribute('position').count;
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const color = bandColors[i % profile.length];
    colors[i * 3] = color.r;
    colors[i * 3 + 1] = color.g;
    colors[i * 3 + 2] = color.b;
  }
  lathe.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return lathe;
}
