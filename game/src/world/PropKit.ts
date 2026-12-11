import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';
import { getToonGradient, ignorePointLights } from '../render/ToonMaterials';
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
 *   meshes (lantern glass, bulbs, plus the cottage's window panes) are merged
 *   into one unlit vertex-coloured "glow" part, so a market stall is 2 draw
 *   calls instead of 6.
 *
 * Each high-poly prop also gets a **proxy**: a few-dozen-triangle lathe of
 * the model's own silhouette, coloured per height band from its texture
 * (or, for the cottage, a 16-triangle gable house). StreetDressing draws
 * the full model only for the instances nearest the sleigh and the proxy
 * everywhere else (a lamp post is 3,432 triangles; two thousand of them at
 * full detail would blow the frame budget ~10×). Props with a coarser
 * `<id>-lod1.glb` (see {@link LOD1_IDS}; the cottage: ~1k of its ~4.6k
 * triangles) also get a **mid** level for the ring of instances between the
 * two.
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
  | 'snow-plow'
  | 'sack'
  | 'hex-tile';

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
  'sack',
  'hex-tile',
];

/** Props that ship a coarser `<id>-lod1.glb` for the mid-distance ring. */
const LOD1_IDS: readonly PropId[] = [
  'elf-cottage',
  'pine',
  // Street and yard figures (playtest: they popped from proxy blob to full detail too close).
  'lamp-post',
  'xmas-tree',
  'snowman',
  'realistic-snowman',
  'nutcracker',
  'mailbox',
  'snowmobile',
  // Rinks are scattered over the parks and rivers now: the far ones draw this (see LayerOptions.farLod).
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
  /**
   * True when the material repaints wall colours from the instance colour
   * (the cottage's wall tint; see {@link createWallTintMaterial}). Layers set
   * `instanceColor` only on these parts: on any other part it would tint
   * the whole mesh (windows, trim, snow).
   */
  readonly tintable?: boolean;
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

/**
 * A rigged character (the yeti, or the workshop Santa as Bad Santa) baked
 * into a seated riding pose (static geometry, instanceable): the snowmobile
 * riders draw it with one InstancedMesh instead of a SkinnedMesh each.
 */
export interface RiderModel {
  /** Baked body (textured), in the character's model frame at scale 1 (metres, +Z forward, feet frame y = 0). */
  readonly body: PropPart;
  /** Pelvis (hips bone) position in that frame: sits on the snowmobile seat. */
  readonly hips: THREE.Vector3;
  /** Neck position in that frame: the scarf ring goes here. */
  readonly neck: THREE.Vector3;
}

/** The loaded prop kit, consumed by `StreetDressing`. */
export interface PropKit {
  /** Every prop, keyed by id. */
  readonly models: Readonly<Record<PropId, PropModel>>;
  /** The cottage's footprint at scale 1, for fitting it to OSM house lots. */
  readonly houseFrame: HouseModelFrame;
  /** The rigged yeti (`yeti.glb`) that wanders the parks (cloned per walker). */
  readonly yeti: RiggedModel;
  /** The yeti posed astride a snowmobile, baked once at load. */
  readonly riderYeti: RiderModel;
  /** The rigged kid in a snowsuit (`kid.glb`: walk, run), waiting on delivery doorsteps. */
  readonly kid: RiggedModel;
  /** The rigged workshop Santa (`workshop-santa.glb`: walk), the Old Market Square mall Santa. */
  readonly workshopSanta: RiggedModel;
  /** The workshop Santa posed astride a snowmobile like the yeti riders: Bad Santa. */
  readonly badSanta: RiderModel;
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

/**
 * Reference wall colour of the elf cottage (sRGB hex): the fir green its
 * texture paints the walls with. The tint shader rescales wall texels so a
 * texel of exactly this colour becomes the instance colour, keeping the
 * texture's own light/dark detail (planks, shading) on the new paint. The
 * gable proxy's walls use the same colour, so a tinted house keeps its
 * shade when it swaps to the proxy.
 */
export const COTTAGE_WALL_COLOR = 0x2e5e45;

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
  // Hex ice tile: a hexagonal lathe (6 sides) is the tile itself.
  'hex-tile': { segments: 6, bands: 2 },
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
      wallColor: COTTAGE_WALL_COLOR, roofColor: 0xe8ecef, doorColor: 0xa83a2e,
    },
  },
  // Realistic snowman: three stacked snowballs under a top hat.
  'realistic-snowman': { segments: 6, bands: 5 },
  // Parked vehicles: boxy, so 4-sided lathes (boxes) on 3 bands.
  snowmobile: { segments: 4, bands: 3 },
  'snow-plow': { segments: 4, bands: 3 },
  // Ice block: a cube of ice, so a 4-sided lathe (a box) on 2 bands.
  'ice-block': { segments: 4, bands: 2 },
  // Market stalls, stables and the display sleigh are now repeated across
  // the map (market clusters, stable corners), so they need a far stand-in
  // too: boxes in their banded colours.
  'market-stall': { segments: 4, bands: 4 },
  'reindeer-stable': { segments: 4, bands: 4 },
  'display-sleigh': { segments: 4, bands: 3 },
  // Decorated tree: a green cone with a gold tip (the star) and a ring of lights.
  'xmas-tree': {
    segments: 6,
    bands: 6,
    percentile: 0.95,
    colors: [0x5a3b22, 0x2c5f3f, 0x9c3a30, 0x2e6644, 0x356d4a, 0xe9c25a],
  },
  // Signpost: a striped pole with arms; a thin 4-sided column at a distance.
  'north-pole-signpost': { segments: 4, bands: 4 },
  'hay-bale': { segments: 6, bands: 2 },
  sack: { segments: 6, bands: 3 },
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
const LAMP_GLASS_COLOR = new THREE.Color(0xffc062).multiplyScalar(1.3);

/** Upper bound for glow vertex colours, so HDR emissive strengths don't blow out to white. */
const MAX_GLOW_VALUE = 3;
/**
 * Christmas-light bulbs on the cottages, igloos, stables and market stalls
 * (materials named `*bulb*`): the source emissive is a plain 0..1 colour,
 * under the bloom threshold, so they read as painted dots. Each bulb keeps
 * its hue, normalized so its brightest channel is BULB_GLOW_PEAK (linear)
 * and the selective bloom gives it a coloured glow; a bulb is only a few cm
 * across, so it takes this much energy for the halo to read from the road
 * (playtest: 3 was still too faint).
 */
const BULB_GLOW_PEAK = 6;
/**
 * Emissive strength of the fairy lights painted into textures (see
 * TEXTURE_BULB_IDS). Lower than BULB_GLOW_PEAK: each painted dot is
 * already larger than a modelled bulb, and a tree carries hundreds.
 */
const TEXTURE_BULB_GLOW = 3;
/**
 * Modelled bulbs are drawn this much larger (each about its own centre): at
 * a few cm they covered a pixel or two from the road, too little for the
 * bloom to spread (playtest: house lights still too faint).
 */
const BULB_SWELL = 1.8;
/**
 * Brightness kept per mip level of a bulb emissive map. Plain averaging
 * quarters an isolated dot's value per level, so a tree's lights died out a
 * few metres away (playtest: "too dim at range"); tripling keeps 3/4 per level.
 */
const BULB_MIP_GAIN = 3;
/**
 * Soft warm light inside the ice star's ice (linear emissive added to its
 * textured body), on top of its own lantern glow (playtest: soft and warm).
 */
const ICE_STAR_INNER_GLOW = new THREE.Color(0xffb060).multiplyScalar(0.22);
/**
 * Props whose fairy lights are painted into their texture (the tree's
 * branches, the lamp post's wreath) rather than modelled as bulb meshes:
 * {@link withTextureBulbs} finds the bulbs in the texture and lights them.
 */
const TEXTURE_BULB_IDS: readonly PropId[] = ['xmas-tree', 'lamp-post'];
/**
 * Night fill for the nutcracker: its texture (deep crimson, navy, black) is
 * added back as emissive at this strength so the uniform reads under the
 * night light (playtest: "the nutcrackers all look dark"). Its brightest
 * texels (white, gold) stay well under the bloom threshold.
 */
const NUTCRACKER_SELF_LIGHT = 0.3;
/**
 * A bulb texel: bright (sRGB max channel), saturated, and not the green /
 * teal of the foliage. Snow and grey stone fail the saturation test, bark
 * and soot the brightness test.
 */
const BULB_TEXEL_MIN_VALUE = 0.55;
const BULB_TEXEL_MIN_SATURATION = 0.2;
const FOLIAGE_HUE_MIN = 80;
const FOLIAGE_HUE_MAX = 200;
/**
 * A bulb is a small round dot of bulb texels (on the 512² atlases: 3..80
 * texels, roughly square, filling at least ~half its box). Larger or
 * stringy shapes are ornament rings, the trunk, the star or the ribbon.
 */
const BULB_DOT_MIN_TEXELS = 3;
const BULB_DOT_MAX_TEXELS = 80;
const BULB_DOT_MAX_ASPECT = 2.2;
const BULB_DOT_MIN_FILL = 0.45;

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
  const [loaded, lods, yeti, yetiLod, kid, workshopSanta] = await Promise.all([
    Promise.all(PROP_IDS.map((id) => load(id))),
    Promise.all(LOD1_IDS.map((id) => load(`${id}-lod1`))),
    load('yeti'),
    // 4k-tri copy of the rig for the riders: up to five are on screen at once.
    load('yeti-lod1'),
    load('kid'),
    load('workshop-santa'),
  ]);

  const models = {} as Record<PropId, PropModel>;
  PROP_IDS.forEach((id, index) => {
    const lodIndex = LOD1_IDS.indexOf(id);
    models[id] = flattenModel(id, loaded[index].scene, shared, lodIndex >= 0 ? lods[lodIndex].scene : null);
  });
  models['elf-cottage'] = withWallTint(models['elf-cottage']);
  withInnerGlow(models['ice-star'], ICE_STAR_INNER_GLOW);
  for (const id of TEXTURE_BULB_IDS) withTextureBulbs(models[id]);
  withSelfLight(models.nutcracker, NUTCRACKER_SELF_LIGHT);
  models['hex-tile'] = flattenY(models['hex-tile'], HEX_TILE_THICKNESS / models['hex-tile'].size.y);
  const cottage = models['elf-cottage'].size;
  return {
    models,
    houseFrame: { width: cottage.x, depth: cottage.z, ridgeHeight: cottage.y * COTTAGE_RIDGE_FRACTION, height: cottage.y },
    yeti: { scene: yeti.scene, animations: yeti.animations },
    riderYeti: bakeRider(yetiLod.scene),
    kid: { scene: kid.scene, animations: kid.animations },
    workshopSanta: { scene: workshopSanta.scene, animations: workshopSanta.animations },
    // Same Meshy rig (bone names) as the yeti; the bake clones, so the mall Santa keeps the scene.
    badSanta: bakeRider(workshopSanta.scene),
  };
}

/**
 * Hex ice tile thickness (m): the source is a 1.2 m deep board-game block;
 * squashed to a 6 cm snow crust it lies on the river ice as a patch.
 */
const HEX_TILE_THICKNESS = 0.06;

/**
 * Squashes a flattened model vertically by `factor` (every part, LOD and
 * proxy; normals corrected for the non-uniform scale), so instancing can
 * keep uniform scales.
 */
function flattenY(model: PropModel, factor: number): PropModel {
  const squash = (geometry: THREE.BufferGeometry): void => {
    geometry.scale(1, factor, 1);
    const normal = geometry.getAttribute('normal');
    if (!normal) return;
    // Inverse-transpose of diag(1, f, 1) is diag(1, 1/f, 1).
    for (let i = 0; i < normal.count; i++) {
      const nx = normal.getX(i);
      const ny = normal.getY(i) / factor;
      const nz = normal.getZ(i);
      const length = Math.hypot(nx, ny, nz) || 1;
      normal.setXYZ(i, nx / length, ny / length, nz / length);
    }
    normal.needsUpdate = true;
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
  };
  const geometries = new Set<THREE.BufferGeometry>();
  for (const part of [...model.parts, ...(model.lod ?? []), ...(model.proxy ? [model.proxy] : [])]) geometries.add(part.geometry);
  for (const geometry of geometries) squash(geometry);
  const size = model.size.clone();
  size.y *= factor;
  const glowBounds = model.glowBounds ? model.glowBounds.clone() : null;
  if (glowBounds) {
    glowBounds.min.y *= factor;
    glowBounds.max.y *= factor;
  }
  return { ...model, size, glowBounds };
}

// =============================================================================
// Cottage wall tint (per-instance colour, walls only)
// =============================================================================

/**
 * A cel-shaded material that repaints the cottage's walls with the
 * per-instance colour (`InstancedMesh.instanceColor`) and leaves everything
 * else — snow roof, candy-stripe trim, door, windows — as authored.
 *
 * Wall texels are found by colour: the walls are the only strongly green
 * surfaces on the house (green dominance g − max(r, b) in linear RGB; fir
 * green is ~0.05, white snow and red/cream trim are ≤ 0). With
 * `useWallAttribute` the mask comes from a per-vertex `aWall` attribute
 * instead (the 16-triangle gable proxy, whose walls are flat vertex colour).
 *
 * Built as a `MeshToonMaterial` directly (with the shared toon gradient) so
 * `toonifyScene` leaves it alone — it only converts standard materials and
 * would drop the shader hook. Without an instance colour the shader is a
 * no-op, so the same material is safe on any mesh.
 */
function createWallTintMaterial(map: THREE.Texture | null, useWallAttribute: boolean): THREE.MeshToonMaterial {
  const material = new THREE.MeshToonMaterial({
    map,
    vertexColors: useWallAttribute,
    gradientMap: getToonGradient(),
    side: THREE.DoubleSide,
  });
  const reference = new THREE.Color(COTTAGE_WALL_COLOR); // sRGB hex → linear
  const referenceLuma = 0.2126 * reference.r + 0.7152 * reference.g + 0.0722 * reference.b;
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uWallLuma = { value: referenceLuma };
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vWallTint;
        ${useWallAttribute ? 'attribute float aWall;\nvarying float vWall;' : 'attribute float aBody;\nvarying float vBody;'}`,
      )
      // Own colour handling: vertex colours as usual, but the instance
      // colour is routed to vWallTint instead of multiplying everything.
      .replace(
        '#include <color_vertex>',
        `#if defined( USE_COLOR ) || defined( USE_INSTANCING_COLOR )
          vColor = vec4( 1.0 );
        #endif
        #ifdef USE_COLOR
          vColor.rgb *= color;
        #endif
        #ifdef USE_INSTANCING_COLOR
          vWallTint = instanceColor.rgb;
        #else
          vWallTint = vec3( 0.0 );
        #endif
        ${useWallAttribute ? 'vWall = aWall;' : 'vBody = aBody;'}`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uWallLuma;
        varying vec3 vWallTint;
        ${useWallAttribute ? 'varying float vWall;' : 'varying float vBody;'}`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        if ( vWallTint.r + vWallTint.g + vWallTint.b > 0.0 ) {
          ${useWallAttribute
            ? 'float wall = vWall;'
            : 'float wall = vBody * smoothstep( 0.012, 0.04, diffuseColor.g - max( diffuseColor.r, diffuseColor.b ) );'}
          float luma = dot( diffuseColor.rgb, vec3( 0.2126, 0.7152, 0.0722 ) );
          vec3 paint = vWallTint * clamp( luma / uWallLuma, 0.35, 1.6 );
          diffuseColor.rgb = mix( diffuseColor.rgb, paint, wall );
        }`,
      );
  };
  material.customProgramCacheKey = () => (useWallAttribute ? 'wall-tint-attr-v1' : 'wall-tint-tex-v2');
  return material;
}

// =============================================================================
// Cottage windows: lit rooms, some dark
// =============================================================================

/**
 * Cottage window panes, drawn as lit (or dark) rooms: glass in the source
 * (10 % opaque, which instancing can't sort), recoloured here as a glow
 * panel. The build keeps them unsimplified (a uniform ratio deletes 2-tri
 * panels) and drops the source's lit panels behind a few of them.
 */
const WINDOW_NODES = new Set(['elf-cottage_window_glass']);
/**
 * Lamp-lit room colour (sRGB #f59a3c) at a linear peak ~1.3, so the panes
 * just bloom like the façade windows of the extruded buildings (1.55).
 */
const WINDOW_GLOW_COLOR = new THREE.Color(0xf59a3c).multiplyScalar(1.45);
/** Share of walls (per house, per facing) with the lights on; each lit wall at 75–125 % brightness. */
const WINDOW_LIT_FRACTION = 0.8;
/** A dark room behind the glass (linear): reads as a window, not a hole. */
const WINDOW_DARK_COLOR = new THREE.Color(0x0b1220);

/**
 * Unlit glow material for the cottage's glow part: bulbs and lanterns as
 * usual; window panels (`aWindow` = 1) lit or dark per wall, hashed from the
 * instance position and the panel's model-frame facing, so a street of
 * identical cottages shows different rooms lit. One material for every
 * tier (near, mid, far glow), so a house keeps its pattern as it swaps LOD.
 */
function createWindowGlowMaterial(): THREE.MeshBasicMaterial {
  const material = new THREE.MeshBasicMaterial({ vertexColors: true });
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uDarkWindow = { value: WINDOW_DARK_COLOR };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aWindow;\nuniform vec3 uDarkWindow;')
      .replace(
        '#include <color_vertex>',
        `#include <color_vertex>
        if ( aWindow > 0.5 ) {
          #ifdef USE_INSTANCING
            vec2 housePos = instanceMatrix[3].xz;
          #else
            vec2 housePos = vec2( 0.0 );
          #endif
          vec2 wallSide = floor( normal.xz * 1.4 + 0.5 ); // -1/0/1 per axis: which wall
          vec3 h3 = fract( vec3( housePos.xyx + wallSide.xyx * 7.13 ) * 0.1031 );
          h3 += dot( h3, h3.yzx + 33.33 );
          float wallHash = fract( ( h3.x + h3.y ) * h3.z );
          vColor.rgb = wallHash < ${WINDOW_LIT_FRACTION.toFixed(3)}
            ? vColor.rgb * ( 0.75 + 0.5 * fract( wallHash * 37.0 ) )
            : uDarkWindow;
        }`,
      );
  };
  material.customProgramCacheKey = () => 'cottage-window-glow-v1';
  return material;
}

/**
 * Per-vertex 1 on the house body, 0 on small detached pieces. The texture
 * test for "wall" is "green", and the little pines flanking the porch are
 * green too (playtest: they were repainted beige/red/yellow with the walls).
 * Pieces are found by connectivity, with vertices split at UV seams welded
 * by position; a piece counts as body when it spans at least
 * BODY_PIECE_SHARE of the model's height or of its smaller footprint side.
 */
const BODY_PIECE_SHARE = 0.35;

function houseBodyMask(geometry: THREE.BufferGeometry): Float32Array {
  const { pieceOf, bounds } = geometryPieces(geometry);
  const all = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (const box of bounds.values()) {
    for (let k = 0; k < 3; k++) {
      all[k] = Math.min(all[k], box[k]);
      all[k + 3] = Math.max(all[k + 3], box[k + 3]);
    }
  }
  const minHeight = (all[4] - all[1]) * BODY_PIECE_SHARE;
  const minSpan = Math.min(all[3] - all[0], all[5] - all[2]) * BODY_PIECE_SHARE;
  const body = new Map<number, number>();
  for (const [root, box] of bounds) {
    const isBody = box[4] - box[1] >= minHeight || Math.max(box[3] - box[0], box[5] - box[2]) >= minSpan;
    body.set(root, isBody ? 1 : 0);
  }
  return Float32Array.from(pieceOf, (root) => body.get(root) ?? 1);
}

/**
 * Splits a geometry into its connected pieces: vertices joined by triangles,
 * with vertices split at UV / normal seams welded by position (1 mm).
 *
 * @returns Each vertex's piece id and each piece's bounds (min x, y, z, max x, y, z).
 */
function geometryPieces(geometry: THREE.BufferGeometry): { pieceOf: Int32Array; bounds: Map<number, number[]> } {
  const position = geometry.getAttribute('position');
  const count = position.count;
  const parent = Int32Array.from({ length: count }, (_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };
  const welded = new Map<string, number>();
  for (let i = 0; i < count; i++) {
    const key = `${Math.round(position.getX(i) * 1000)},${Math.round(position.getY(i) * 1000)},${Math.round(position.getZ(i) * 1000)}`;
    const other = welded.get(key);
    if (other === undefined) welded.set(key, i);
    else union(i, other);
  }
  const index = geometry.index;
  const corners = index ? index.count : count;
  for (let t = 0; t + 2 < corners; t += 3) {
    const a = index ? index.getX(t) : t;
    union(a, index ? index.getX(t + 1) : t + 1);
    union(a, index ? index.getX(t + 2) : t + 2);
  }
  const pieceOf = new Int32Array(count);
  const bounds = new Map<number, number[]>();
  for (let i = 0; i < count; i++) {
    const root = find(i);
    pieceOf[i] = root;
    let box = bounds.get(root);
    if (!box) bounds.set(root, (box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]));
    for (let k = 0; k < 3; k++) {
      const v = position.getComponent(i, k);
      box[k] = Math.min(box[k], v);
      box[k + 3] = Math.max(box[k + 3], v);
    }
  }
  return { pieceOf, bounds };
}

/** Scales every bulb of a bulb geometry by BULB_SWELL about its own centre (see BULB_SWELL). */
function swellBulbs(geometry: THREE.BufferGeometry): THREE.BufferGeometry {
  const { pieceOf, bounds } = geometryPieces(geometry);
  // A copy: the stripped geometry shares its attributes with the baked mesh.
  const position = geometry.getAttribute('position').clone();
  geometry.setAttribute('position', position);
  for (let i = 0; i < position.count; i++) {
    const box = bounds.get(pieceOf[i]) as number[];
    for (let k = 0; k < 3; k++) {
      const centre = (box[k] + box[k + 3]) / 2;
      position.setComponent(i, k, centre + (position.getComponent(i, k) - centre) * BULB_SWELL);
    }
  }
  return geometry;
}

/** Adds a prop's own texture back as emissive at `strength` on its textured parts (toonify keeps it). */
function withSelfLight(model: PropModel, strength: number): void {
  for (const part of [...model.parts, ...(model.lod ?? [])]) {
    const material = part.material;
    if (part.kind !== 'textured' || !(material instanceof THREE.MeshStandardMaterial) || !material.map) continue;
    material.emissiveMap = material.map;
    material.emissive.setScalar(strength);
  }
}

/** Adds a uniform emissive to a prop's textured parts (toonify keeps it). */
function withInnerGlow(model: PropModel, glow: THREE.Color): void {
  for (const part of [...model.parts, ...(model.lod ?? [])]) {
    if (part.kind === 'textured' && part.material instanceof THREE.MeshStandardMaterial) part.material.emissive.copy(glow);
  }
}

/**
 * Lights the fairy-light bulbs painted into a prop's texture: each textured
 * part gets an emissive map holding only the bulb dots (their hue at full
 * value; everything else black) at TEXTURE_BULB_GLOW. The texture is
 * unchanged; toonify keeps the map.
 */
function withTextureBulbs(model: PropModel): void {
  for (const part of [...model.parts, ...(model.lod ?? [])]) {
    const material = part.material;
    if (part.kind !== 'textured' || !(material instanceof THREE.MeshStandardMaterial) || !material.map) continue;
    const emissiveMap = bulbEmissiveMap(material.map);
    if (!emissiveMap) continue;
    material.emissiveMap = emissiveMap;
    material.emissive.setRGB(1, 1, 1);
    material.emissiveIntensity = TEXTURE_BULB_GLOW;
  }
}

/** The bulb dots of a texture (see {@link BULB_DOT_MAX_TEXELS}) as an sRGB emissive map, or null if it has none. */
function bulbEmissiveMap(map: THREE.Texture): THREE.DataTexture | null {
  const image = map.image as CanvasImageSource & { width: number; height: number };
  const width = image.width;
  const height = image.height;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  context.drawImage(image, 0, 0);
  const pixels = context.getImageData(0, 0, width, height).data;

  const count = width * height;
  const candidate = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const r = pixels[i * 4] / 255;
    const g = pixels[i * 4 + 1] / 255;
    const b = pixels[i * 4 + 2] / 255;
    const max = Math.max(r, g, b);
    const range = max - Math.min(r, g, b);
    if (max < BULB_TEXEL_MIN_VALUE || range < BULB_TEXEL_MIN_SATURATION * max) continue;
    const hue = max === r ? 60 * (((g - b) / range + 6) % 6) : max === g ? 60 * ((b - r) / range + 2) : 60 * ((r - g) / range + 4);
    candidate[i] = hue > FOLIAGE_HUE_MIN && hue < FOLIAGE_HUE_MAX ? 0 : 1;
  }

  // Flood-fill each 4-connected blob of candidates; keep the small round ones.
  const glow = new Uint8Array(count * 4);
  const visited = new Uint8Array(count);
  const blob: number[] = [];
  const stack: number[] = [];
  let dots = 0;
  for (let seed = 0; seed < count; seed++) {
    if (!candidate[seed] || visited[seed]) continue;
    blob.length = 0;
    stack.push(seed);
    visited[seed] = 1;
    let minX = width;
    let maxX = 0;
    let minY = height;
    let maxY = 0;
    while (stack.length > 0) {
      const i = stack.pop() as number;
      blob.push(i);
      const x = i % width;
      const y = (i - x) / width;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      const neighbours = [x > 0 ? i - 1 : -1, x < width - 1 ? i + 1 : -1, y > 0 ? i - width : -1, y < height - 1 ? i + width : -1];
      for (const n of neighbours) {
        if (n >= 0 && candidate[n] && !visited[n]) {
          visited[n] = 1;
          stack.push(n);
        }
      }
    }
    const boxWidth = maxX - minX + 1;
    const boxHeight = maxY - minY + 1;
    const isDot =
      blob.length >= BULB_DOT_MIN_TEXELS &&
      blob.length <= BULB_DOT_MAX_TEXELS &&
      Math.max(boxWidth, boxHeight) <= BULB_DOT_MAX_ASPECT * Math.min(boxWidth, boxHeight) &&
      blob.length >= BULB_DOT_MIN_FILL * boxWidth * boxHeight;
    if (!isDot) continue;
    dots++;
    for (const i of blob) {
      // The bulb's hue at full value, so every colour blooms equally.
      const peak = Math.max(pixels[i * 4], pixels[i * 4 + 1], pixels[i * 4 + 2]);
      for (let c = 0; c < 3; c++) glow[i * 4 + c] = Math.round((pixels[i * 4 + c] / peak) * 255);
      glow[i * 4 + 3] = 255;
    }
  }
  if (dots === 0) return null;

  const texture = new THREE.DataTexture(glow, width, height);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.flipY = map.flipY;
  texture.wrapS = map.wrapS;
  texture.wrapT = map.wrapT;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.mipmaps = bulbMipmaps(glow, width, height);
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}

/**
 * Full mip chain of a bulb emissive map (RGBA8, level 0 = `base`): each
 * level is the 2×2 box average times BULB_MIP_GAIN, so the lights stay
 * visible on distant trees instead of fading into the dark texels round them.
 */
function bulbMipmaps(base: Uint8Array, width: number, height: number): THREE.CompressedTextureMipmap[] {
  const levels: { data: Uint8Array; width: number; height: number }[] = [{ data: base, width, height }];
  let previous = levels[0];
  while (previous.width > 1 || previous.height > 1) {
    const w = Math.max(1, previous.width >> 1);
    const h = Math.max(1, previous.height >> 1);
    const data = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const x0 = Math.min(x * 2, previous.width - 1);
        const x1 = Math.min(x * 2 + 1, previous.width - 1);
        const y0 = Math.min(y * 2, previous.height - 1);
        const y1 = Math.min(y * 2 + 1, previous.height - 1);
        for (let c = 0; c < 4; c++) {
          const sum =
            previous.data[(y0 * previous.width + x0) * 4 + c] +
            previous.data[(y0 * previous.width + x1) * 4 + c] +
            previous.data[(y1 * previous.width + x0) * 4 + c] +
            previous.data[(y1 * previous.width + x1) * 4 + c];
          data[(y * w + x) * 4 + c] = Math.min(255, Math.round((sum / 4) * BULB_MIP_GAIN));
        }
      }
    }
    previous = { data, width: w, height: h };
    levels.push(previous);
  }
  return levels;
}

/**
 * Swaps the cottage's textured parts and gable proxy onto wall-tint
 * materials, and its glow parts onto the window-glow material.
 */
function withWallTint(model: PropModel): PropModel {
  const windowGlow = createWindowGlowMaterial();
  const swap = (parts: readonly PropPart[]): PropPart[] =>
    parts.map((part) => {
      if (part.kind === 'glow' && part.geometry.getAttribute('aWindow')) return { ...part, material: windowGlow };
      if (part.kind !== 'textured' || !(part.material instanceof THREE.MeshStandardMaterial)) return part;
      const material = createWallTintMaterial(part.material.map, false);
      part.material.dispose(); // the map lives on in the tint material
      part.geometry.setAttribute('aBody', new THREE.BufferAttribute(houseBodyMask(part.geometry), 1));
      return { ...part, material, tintable: true };
    });
  const proxy = model.proxy && model.proxy.geometry.getAttribute('aWall')
    ? { ...model.proxy, material: createWallTintMaterial(null, true), tintable: true }
    : model.proxy;
  return { ...model, parts: swap(model.parts), lod: model.lod ? swap(model.lod) : null, proxy };
}

// =============================================================================
// Snowmobile riders: skinned pose baked to static geometry
// =============================================================================

/**
 * Bone aims for the seated pose, as world-space directions (rider frame:
 * +Z forward, +X the rider's left, +Y up): thighs forward along the seat,
 * shins down to the footrests, arms reaching forward-down to the
 * handlebars. Each pair is (bone, child bone that sets its direction).
 */
const RIDER_POSE: readonly [string, string, [number, number, number]][] = [
  ['LeftUpLeg', 'LeftLeg', [0.42, -0.18, 1]],
  ['RightUpLeg', 'RightLeg', [-0.42, -0.18, 1]],
  ['LeftLeg', 'LeftFoot', [0.12, -1, 0.15]],
  ['RightLeg', 'RightFoot', [-0.12, -1, 0.15]],
  ['LeftArm', 'LeftForeArm', [0.55, -0.55, 0.75]],
  ['RightArm', 'RightForeArm', [-0.55, -0.55, 0.75]],
  ['LeftForeArm', 'LeftHand', [0.15, -0.35, 1]],
  ['RightForeArm', 'RightHand', [-0.15, -0.35, 1]],
];

/**
 * Poses a clone of a character on the yeti's Meshy rig (same bone names:
 * the yeti, the workshop Santa) astride a snowmobile and bakes the skinned
 * result into one static, instanceable geometry (linear blend skinning on
 * the CPU, once, at load). The source scene is not modified.
 */
function bakeRider(source: THREE.Object3D): RiderModel {
  const root = cloneSkinned(source);
  root.updateMatrixWorld(true);
  let skinned: THREE.SkinnedMesh | null = null;
  root.traverse((object) => {
    if (!skinned && object instanceof THREE.SkinnedMesh) skinned = object;
  });
  if (!skinned) throw new Error('Yeti has no skinned mesh to bake.');
  const mesh: THREE.SkinnedMesh = skinned;
  const bone = (name: string): THREE.Bone => {
    const found = mesh.skeleton.bones.find((candidate) => candidate.name === name);
    if (!found) throw new Error(`Yeti rig has no bone ${name}.`);
    return found;
  };

  // Aim each bone (parents first) so its child lies along the target direction.
  const from = new THREE.Vector3();
  const to = new THREE.Vector3();
  const head = new THREE.Vector3();
  const delta = new THREE.Quaternion();
  const world = new THREE.Quaternion();
  const parentWorld = new THREE.Quaternion();
  for (const [name, childName, direction] of RIDER_POSE) {
    const target = bone(name);
    root.updateMatrixWorld(true);
    target.getWorldPosition(head);
    bone(childName).getWorldPosition(from).sub(head).normalize();
    to.set(direction[0], direction[1], direction[2]).normalize();
    delta.setFromUnitVectors(from, to);
    target.getWorldQuaternion(world);
    target.parent?.getWorldQuaternion(parentWorld) ?? parentWorld.identity();
    // local' = parentWorld⁻¹ · delta · world
    target.quaternion.copy(parentWorld.invert().multiply(delta.multiply(world)));
  }
  root.updateMatrixWorld(true);
  mesh.skeleton.update();

  // Linear blend skinning of positions and normals into the root frame.
  const geometry = mesh.geometry as THREE.BufferGeometry;
  const position = geometry.getAttribute('position');
  const normal = geometry.getAttribute('normal');
  const uv = geometry.getAttribute('uv');
  const skinIndex = geometry.getAttribute('skinIndex');
  const skinWeight = geometry.getAttribute('skinWeight');
  const count = position.count;
  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const uvs = new Float32Array(count * 2);
  const boneMatrices = mesh.skeleton.bones.map((b, i) =>
    new THREE.Matrix4().multiplyMatrices(b.matrixWorld, mesh.skeleton.boneInverses[i]),
  );
  const toRoot = new THREE.Matrix4().copy(root.matrixWorld).invert().multiply(mesh.matrixWorld).multiply(mesh.bindMatrixInverse);
  const blend = new THREE.Matrix4();
  const full = new THREE.Matrix4();
  const normalMatrix = new THREE.Matrix3();
  const p = new THREE.Vector3();
  const n = new THREE.Vector3();
  for (let i = 0; i < count; i++) {
    const elements = blend.elements;
    elements.fill(0); // all 16 (makeScale(0,0,0) would leave w = 1 and halve the result)
    for (let k = 0; k < 4; k++) {
      const weight = skinWeight.getComponent(i, k);
      if (weight === 0) continue;
      const m = boneMatrices[skinIndex.getComponent(i, k)].elements;
      for (let e = 0; e < 16; e++) elements[e] += m[e] * weight;
    }
    full.multiplyMatrices(toRoot, blend).multiply(mesh.bindMatrix);
    p.fromBufferAttribute(position, i).applyMatrix4(full).toArray(positions, i * 3);
    normalMatrix.getNormalMatrix(full);
    n.fromBufferAttribute(normal, i).applyMatrix3(normalMatrix).normalize().toArray(normals, i * 3);
    if (uv) uvs.set([uv.getX(i), uv.getY(i)], i * 2);
  }
  const baked = new THREE.BufferGeometry();
  baked.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  baked.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  if (uv) baked.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  if (geometry.index) baked.setIndex(new THREE.BufferAttribute(Uint32Array.from(geometry.index.array), 1));

  const hips = new THREE.Vector3();
  const neck = new THREE.Vector3();
  bone('Hips').getWorldPosition(hips);
  bone('neck').getWorldPosition(neck);
  const sourceMaterial = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.MeshStandardMaterial;
  // Own material copy (same texture): the skinned original stays with the walking yetis / mall Santa.
  const material = new THREE.MeshStandardMaterial({ map: sourceMaterial.map, color: sourceMaterial.color, roughness: 0.9, metalness: 0 });
  return { body: makePart(baked, material, 'textured'), hips, neck };
}

/** Materials shared by every prop's merged parts (one program, fewer state changes). */
interface SharedMaterials {
  flat: THREE.MeshStandardMaterial;
  /** `flat` for the lamp post, blind to the lamps' own PointLights (see ignorePointLights). */
  lampFlat: THREE.MeshStandardMaterial;
  glow: THREE.MeshBasicMaterial;
  proxy: THREE.MeshStandardMaterial;
}

function createSharedMaterials(): SharedMaterials {
  const flat = (): THREE.MeshStandardMaterial => new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0 });
  const shared: SharedMaterials = {
    flat: flat(),
    lampFlat: flat(),
    // Unlit: glass and bulbs are light sources, not lit surfaces.
    glow: new THREE.MeshBasicMaterial({ vertexColors: true }),
    proxy: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, metalness: 0 }),
  };
  // The lamp's PointLight sits in the glass, so it must not light the post itself.
  ignorePointLights(shared.lampFlat);
  return shared;
}

/** A baked mesh awaiting merge: float geometry in model space plus its source material. */
interface BakedMesh {
  geometry: THREE.BufferGeometry;
  material: THREE.MeshStandardMaterial;
  /** Source node name (e.g. one of WINDOW_NODES). */
  name: string;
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
    baked.push({ geometry, material, name: object.name });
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
  const isLamp = id === 'lamp-post';
  // Cottage: tag the window panels (aWindow = 1) for the window-glow material.
  const tagWindows = baked.some((mesh) => WINDOW_NODES.has(mesh.name));
  for (const { geometry, material, name } of baked) {
    const isWindow = WINDOW_NODES.has(name);
    if (material.map) {
      const list = texturedGroups.get(material) ?? [];
      list.push(geometry);
      texturedGroups.set(material, list);
    } else if (isWindow || isEmissive(material)) {
      const isBulb = /bulb/i.test(material.name);
      const glow = isLamp ? LAMP_GLASS_COLOR : isWindow ? WINDOW_GLOW_COLOR : isBulb ? bulbColor(material) : emissiveColor(material);
      const stripped = stripToPositionNormal(geometry);
      const glowGeometry = withVertexColor(isBulb ? swellBulbs(stripped) : stripped, glow);
      if (tagWindows) {
        const flags = new Float32Array(glowGeometry.getAttribute('position').count).fill(isWindow ? 1 : 0);
        glowGeometry.setAttribute('aWindow', new THREE.BufferAttribute(flags, 1));
      }
      glowGeometries.push(glowGeometry);
    } else {
      flatGeometries.push(withVertexColor(stripToPositionNormal(geometry), material.color));
    }
  }

  const parts: PropPart[] = [];
  const unusedMaterials = new Set(baked.map((mesh) => mesh.material));
  for (const [material, geometries] of texturedGroups) {
    // The lamp's PointLight sits in the glass, so it must not light the post itself.
    if (isLamp) ignorePointLights(material);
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
  if (flatGeometries.length > 0) parts.push(makePart(mergeOrSingle(flatGeometries, id), isLamp ? shared.lampFlat : shared.flat, 'flat'));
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
  const walls: number[] = [];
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
      // Wall mask for the per-instance wall tint (see createWallTintMaterial).
      walls.push(hex === spec.wallColor ? 1 : 0);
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
  geometry.setAttribute('aWall', new THREE.Float32BufferAttribute(walls, 1));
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

/** A bulb's glow: its emissive hue at BULB_GLOW_PEAK brightness. */
function bulbColor(material: THREE.MeshStandardMaterial): THREE.Color {
  const color = material.emissive.clone();
  const peak = Math.max(color.r, color.g, color.b);
  return peak > 0 ? color.multiplyScalar(BULB_GLOW_PEAK / peak) : color;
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
 * a high-percentile vertex radius (`spec.percentile`, default the 85th;
 * normalized by the half-width and half-depth, so non-round props become
 * ellipses), and the band colour is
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
