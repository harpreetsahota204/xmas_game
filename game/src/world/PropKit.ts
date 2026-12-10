import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { loadModelVerified } from '../utils/loadModel';
import type { HouseModelFrame } from './HouseSites';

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
 * the model's own silhouette, coloured per height band from its texture
 * (or, for the cottage, a 16-triangle gable house). StreetDressing draws
 * the full model only for the instances nearest the sleigh and the proxy
 * everywhere else (a lamp post is 3,432 triangles; two thousand of them at
 * full detail would blow the frame budget ~10×). Props with a coarser
 * `<id>-lod1.glb` (the cottage: ~1k of its ~4.6k triangles) also get a
 * **mid** level for the ring of instances between the two.
 *
 * The cottage source is a diorama: a 12 × 12 m snowy base plate with yard
 * pines around a ~7.5 m house. A per-prop clip box keeps the house (and
 * porch) and drops the yard, so the house sits on the real snow and fits
 * real OSM lots.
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
  | 'rink'
  | 'elf-cottage'
  | 'igloo-house'
  | 'reindeer-stable'
  | 'north-pole-signpost'
  | 'ice-block'
  | 'ice-fishing-hole-kit'
  | 'nutcracker'
  | 'realistic-snowman'
  | 'display-sleigh'
  | 'snowmobile'
  | 'hay-bale'
  | 'snow-plow';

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
  'elf-cottage',
  'igloo-house',
  'reindeer-stable',
  'north-pole-signpost',
  'ice-block',
  'ice-fishing-hole-kit',
  'nutcracker',
  'realistic-snowman',
  'display-sleigh',
  'snowmobile',
  'hay-bale',
  'snow-plow',
];

/** Props that ship a coarser `<id>-lod1.glb` for the mid-distance ring. */
const LOD1_IDS: readonly PropId[] = ['elf-cottage'];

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
  /** Mid-distance parts from `<id>-lod1.glb` (same frame as `parts`), or `null`. */
  readonly lod: readonly PropPart[] | null;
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

/** A loaded, rigged model (skinned mesh + clips), used as-is rather than instanced. */
export interface RiggedModel {
  /** Scene root holding the SkinnedMesh and its skeleton. */
  readonly scene: THREE.Object3D;
  /** Animation clips (the yeti: `walk`, `run`). */
  readonly animations: readonly THREE.AnimationClip[];
}

/** The loaded prop kit, consumed by `StreetDressing`. */
export interface PropKit {
  /** Every prop, keyed by id. */
  readonly models: Readonly<Record<PropId, PropModel>>;
  /** The cottage's footprint at scale 1, for fitting it to OSM house lots. */
  readonly houseFrame: HouseModelFrame;
  /** The rigged yeti (`yeti.glb`) that wanders a downtown park. */
  readonly yeti: RiggedModel;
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
  /** Build a gable-roofed box instead of a lathe (houses). */
  gable?: GableSpec;
}

/**
 * A house-shaped far proxy, in the source model's frame (metres, +Z = front
 * door). Measured from `elf-cottage.glb`: walls ±3.75 m, eaves at 2.45 m,
 * ridge 7.05 m running front to back. Walls are inset 10 cm so the real
 * window-glow quads (kept at every distance) sit just outside them.
 */
interface GableSpec {
  halfWidth: number;
  minZ: number;
  maxZ: number;
  eave: number;
  ridge: number;
  /** Roof overhang past the walls (m). */
  overhang: number;
  /** sRGB colours: walls, roof, door. */
  wallColor: number;
  roofColor: number;
  doorColor: number;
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
  // Igloo house: a dome on a low drum; 8 sides keep it round from a block away.
  'igloo-house': { segments: 8, bands: 4 },
  // Nutcracker: hat, body and legs read as a 6-band column at a distance.
  nutcracker: { segments: 6, bands: 6 },
  // Cottage: a gable box in the model's fir green and snow white with its
  // red door — the read of the full house from a block away.
  'elf-cottage': {
    segments: 0,
    bands: 0,
    gable: {
      halfWidth: 3.65, minZ: -3.65, maxZ: 3.65, eave: 2.45, ridge: 7.05, overhang: 0.35,
      wallColor: 0x2e5e45, roofColor: 0xe8ecef, doorColor: 0xa83a2e,
    },
  },
  // Realistic snowman: three stacked snowballs under a top hat.
  'realistic-snowman': { segments: 6, bands: 5 },
  // Parked vehicles: boxy, so 4-sided lathes (boxes) on 3 bands.
  snowmobile: { segments: 4, bands: 3 },
  'snow-plow': { segments: 4, bands: 3 },
};

/**
 * Clip boxes in the source model's frame (metres): triangles whose centroid
 * falls outside are dropped, as are low flat triangles (all corners below
 * `groundY`) that poke outside it. The cottage keeps its house, chimney and
 * porch steps (x ±4.3 m, z -4.3…6.0 m) and loses the 12 m diorama plate and
 * yard pines around them.
 */
interface ClipSpec {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  groundY: number;
}

const CLIP_SPECS: Partial<Record<PropId, ClipSpec>> = {
  'elf-cottage': { minX: -4.3, maxX: 4.3, minZ: -4.3, maxZ: 6.0, groundY: 0.25 },
};

/**
 * Ridge height as a share of the cottage's total height: the solid roof line
 * (7.1 m) under the chimney top (7.75 m). Sets the collider height.
 */
const COTTAGE_RIDGE_FRACTION = 0.916;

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
  // Verified load: retries once if any embedded texture failed (see utils/loadModel.ts).
  const load = (file: string): Promise<GLTF> => loadModelVerified(loader, `${baseUrl}models/${file}.glb`);
  const [loaded, lods, yeti] = await Promise.all([
    Promise.all(PROP_IDS.map((id) => load(id))),
    Promise.all(LOD1_IDS.map((id) => load(`${id}-lod1`))),
    load('yeti'),
  ]);

  const models = {} as Record<PropId, PropModel>;
  PROP_IDS.forEach((id, index) => {
    const lodIndex = LOD1_IDS.indexOf(id);
    models[id] = flattenModel(id, loaded[index].scene, shared, lodIndex >= 0 ? lods[lodIndex].scene : null);
  });
  const cottage = models['elf-cottage'].size;
  return {
    models,
    houseFrame: { width: cottage.x, depth: cottage.z, ridgeHeight: cottage.y * COTTAGE_RIDGE_FRACTION },
    yeti: { scene: yeti.scene, animations: yeti.animations },
  };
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
 *
 * @param lodRoot - Optional coarser copy (`<id>-lod1.glb`); it is clipped
 *   and re-based exactly like the full model so the two swap in place.
 */
function flattenModel(id: PropId, root: THREE.Object3D, shared: SharedMaterials, lodRoot: THREE.Object3D | null): PropModel {
  const clip = CLIP_SPECS[id];
  const baked = bakeMeshes(id, root, clip);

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

  const { parts, glowBounds } = buildParts(id, baked, shared);

  let lod: PropPart[] | null = null;
  if (lodRoot) {
    const lodBaked = bakeMeshes(id, lodRoot, clip);
    for (const mesh of lodBaked) mesh.geometry.applyMatrix4(rebase);
    lod = buildParts(id, lodBaked, shared).parts;
    disposeUnmerged(lodBaked, lod);
  }

  const spec = PROXY_SPECS[id];
  let proxy: PropPart | null = null;
  if (spec?.gable) proxy = makePart(buildGableProxy(spec.gable, rebase), shared.proxy, 'proxy');
  else if (spec) proxy = makePart(buildProxy(baked, size, glowBounds, spec), shared.proxy, 'proxy');
  disposeUnmerged(baked, parts);

  return { id, parts, lod, proxy, size, glowBounds };
}

/**
 * Bakes every standard-material mesh of a GLB into float geometry in model
 * space (node transforms applied), optionally clipped (see {@link ClipSpec}).
 */
function bakeMeshes(id: PropId, root: THREE.Object3D, clip: ClipSpec | undefined): BakedMesh[] {
  root.updateMatrixWorld(true);
  const baked: BakedMesh[] = [];
  root.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    const material = Array.isArray(object.material) ? object.material[0] : object.material;
    if (!(material instanceof THREE.MeshStandardMaterial)) return;
    const geometry = toFloatGeometry(object.geometry as THREE.BufferGeometry);
    geometry.applyMatrix4(object.matrixWorld);
    if (clip && !clipGeometry(geometry, clip)) {
      geometry.dispose();
      return;
    }
    baked.push({ geometry, material });
  });
  if (baked.length === 0) throw new Error(`Prop ${id} has no standard-material meshes.`);
  return baked;
}

/**
 * Drops the triangles a {@link ClipSpec} excludes by rewriting the index.
 *
 * @returns False if no triangle survived (the mesh should be dropped).
 */
function clipGeometry(geometry: THREE.BufferGeometry, clip: ClipSpec): boolean {
  const position = geometry.getAttribute('position');
  const index = geometry.index ?? sequentialIndex(position.count);
  const kept: number[] = [];
  const outside = (v: number): boolean => {
    const x = position.getX(v);
    const z = position.getZ(v);
    return x < clip.minX || x > clip.maxX || z < clip.minZ || z > clip.maxZ;
  };
  for (let t = 0; t + 2 < index.count; t += 3) {
    const a = index.getX(t);
    const b = index.getX(t + 1);
    const c = index.getX(t + 2);
    const cx = (position.getX(a) + position.getX(b) + position.getX(c)) / 3;
    const cz = (position.getZ(a) + position.getZ(b) + position.getZ(c)) / 3;
    if (cx < clip.minX || cx > clip.maxX || cz < clip.minZ || cz > clip.maxZ) continue;
    const low = Math.max(position.getY(a), position.getY(b), position.getY(c)) < clip.groundY;
    if (low && (outside(a) || outside(b) || outside(c))) continue; // a slab of the base plate
    kept.push(a, b, c);
  }
  if (kept.length === 0) return false;

  // Compact: drop the vertices no kept triangle uses, so bounding boxes (and
  // the model's size / re-base centre) describe only what is drawn.
  const remap = new Int32Array(position.count).fill(-1);
  let used = 0;
  for (const v of kept) if (remap[v] < 0) remap[v] = used++;
  for (const name of Object.keys(geometry.attributes)) {
    const source = geometry.getAttribute(name);
    const size = source.itemSize;
    const array = new Float32Array(used * size);
    for (let v = 0; v < source.count; v++) {
      const target = remap[v];
      if (target < 0) continue;
      for (let k = 0; k < size; k++) array[target * size + k] = source.getComponent(v, k);
    }
    geometry.setAttribute(name, new THREE.BufferAttribute(array, size, source.normalized));
  }
  geometry.setIndex(new THREE.BufferAttribute(Uint32Array.from(kept, (v) => remap[v]), 1));
  return true;
}

/** Classifies baked meshes into textured / flat / glow parts and merges each class (see module doc). */
function buildParts(id: PropId, baked: BakedMesh[], shared: SharedMaterials): { parts: PropPart[]; glowBounds: THREE.Box3 | null } {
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
  return { parts, glowBounds };
}

/** Frees baked source geometries that were copied into merged parts (kept: those used as-is). */
function disposeUnmerged(baked: BakedMesh[], parts: readonly PropPart[]): void {
  for (const mesh of baked) {
    if (!parts.some((part) => part.geometry === mesh.geometry)) mesh.geometry.dispose();
  }
}

/**
 * Builds the 16-triangle gable-house proxy (walls, gable ends, two roof
 * slopes, front door) in the source frame, then re-bases it like the model.
 * Non-indexed with flat normals so the cel bands read as crisp planes.
 */
function buildGableProxy(spec: GableSpec, rebase: THREE.Matrix4): THREE.BufferGeometry {
  const positions: number[] = [];
  const colors: number[] = [];
  const color = new THREE.Color();
  const quad = (a: number[], b: number[], c: number[], d: number[], hex: number): void => {
    tri(a, b, c, hex);
    tri(a, c, d, hex);
  };
  const tri = (a: number[], b: number[], c: number[], hex: number): void => {
    color.setHex(hex); // sRGB hex → linear working colour
    for (const v of [a, b, c]) {
      positions.push(v[0], v[1], v[2]);
      colors.push(color.r, color.g, color.b);
    }
  };
  const { halfWidth: w, minZ, maxZ, eave, ridge, overhang: o, wallColor, roofColor, doorColor } = spec;
  // Walls (counter-clockwise seen from outside).
  quad([-w, 0, maxZ], [w, 0, maxZ], [w, eave, maxZ], [-w, eave, maxZ], wallColor); // front
  quad([w, 0, minZ], [-w, 0, minZ], [-w, eave, minZ], [w, eave, minZ], wallColor); // back
  quad([w, 0, maxZ], [w, 0, minZ], [w, eave, minZ], [w, eave, maxZ], wallColor); // right
  quad([-w, 0, minZ], [-w, 0, maxZ], [-w, eave, maxZ], [-w, eave, minZ], wallColor); // left
  // Gable ends (front and back triangles under the ridge).
  tri([-w, eave, maxZ], [w, eave, maxZ], [0, ridge, maxZ], wallColor);
  tri([w, eave, minZ], [-w, eave, minZ], [0, ridge, minZ], wallColor);
  // Roof slopes, overhanging walls and gables; the eave drops by the overhang's share of the pitch.
  const drop = (o * (ridge - eave)) / w;
  quad([w + o, eave - drop, maxZ + o], [w + o, eave - drop, minZ - o], [0, ridge, minZ - o], [0, ridge, maxZ + o], roofColor);
  quad([-w - o, eave - drop, minZ - o], [-w - o, eave - drop, maxZ + o], [0, ridge, maxZ + o], [0, ridge, minZ - o], roofColor);
  // Front door: a red panel 1 cm proud of the wall.
  quad([-0.6, 0, maxZ + 0.01], [0.6, 0, maxZ + 0.01], [0.6, 2, maxZ + 0.01], [-0.6, 2, maxZ + 0.01], doorColor);

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.computeVertexNormals();
  geometry.applyMatrix4(rebase);
  return geometry;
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
