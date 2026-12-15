import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { createFacadeMaterial, FacadeStyle } from '../render/ToonMaterials';
import { buildFacadeDressing, type DressedBuilding } from './FacadeDressing';
import { buildGroundDressing, type GroundDressing } from './GroundDressing';
import type { CityLayout } from '../city/CityLayout';
import { buildLandmarks, type Landmarks } from './Landmarks';
import { findHouseSites, type HouseModelFrame, type HouseSite } from './HouseSites';
import type { AreaRecord, BuildingRecord, GameMap, RoadSegment } from './MapData';

/**
 * Builds the playable world from the city pack's processed OSM slice.
 *
 * Input is the typed {@link GameMap} document (local metres: +x east, +z
 * south). Output is a single scene subtree — gradient night sky, the
 * ground dressing (snow, rutted roads, sidewalks, snowbanks; GroundDressing.ts),
 * merged extruded buildings with procedural 1930s façades, the hand-built
 * landmarks (Landmarks.ts), river/park flats, jump ramps, and the lighting rig — plus
 * the handles the Game class needs at runtime: the moon light (repositioned
 * every frame so its shadow camera stays local to the sleigh) and the ramp
 * pads.
 *
 * Real geometry, stylized rendering: footprints, heights and streets come
 * straight from OSM; the cartoon-noir look is applied by materials
 * (render/ToonMaterials.ts) and post-processing (render/CartoonNoirPipeline.ts).
 * Builders here emit standard materials; Game toonifies the scene once.
 *
 * Everything static is merged into a handful of draw calls: one mesh each for
 * buildings, water and parks (plus GroundDressing's ground and road meshes),
 * which is what keeps 2,600+ buildings cheap on mid-range GPUs.
 *
 * The district geometry is derived from OpenStreetMap data (see MapData.ts
 * for the attribution requirement).
 */

/** Height of park flats (snow-topped grass) above the ground. */
const PARK_Y = 0.02;
/** Height of water flats (frozen river surfaces) above the ground. */
const WATER_Y = 0.03;

/**
 * Muted Technicolor façade palettes, one per façade style. The Exchange
 * District is a district of red-brick warehouses, which is a gift for the
 * 1930s cartoon-noir style; commercial blocks get Tyndall-stone creams and
 * buff terracotta; houses get painted siding; utility sheds get plain brick.
 */
const BRICK_PALETTE = [0x9a4f3c, 0x8a4434, 0xa65d43, 0x7c4a38, 0x93573f, 0x84503e];
// Stone: Tyndall creams first (0xcfc09c, 0xc6b48e: the cream that dominates
// downtown Winnipeg), then greys and buff terracotta.
const STONE_PALETTE = [0xcfc09c, 0xc6b48e, 0xb5a585, 0xa8987c, 0x8f8a7c, 0x9c8e74, 0xb8865e, 0xa9785a];
const HOUSE_PALETTE = [0x7f8b6a, 0x9a6a4a, 0xb59a6e, 0x6f6a78, 0x8a5a4c];
const UTILITY_PALETTE = [0x7d5a48, 0x8a7a68, 0x6e5f55];

/** OSM types that read as stone/terracotta commercial blocks first. */
const STONE_TYPES = new Set([
  'office', 'commercial', 'hotel', 'civic', 'public', 'church', 'cathedral', 'government',
  'bank', 'train_station', 'university', 'college', 'school', 'hospital', 'synagogue', 'chapel',
]);
/** OSM types that are timber-frame houses with siding. */
const HOUSE_TYPES = new Set(['house', 'detached', 'semidetached_house', 'semidetached', 'terrace', 'bungalow']);
/** OSM types that are sheds, garages and canopies: plain walls, no windows. */
const UTILITY_TYPES = new Set([
  'garage', 'garages', 'shed', 'roof', 'parking', 'container', 'carport', 'service',
  'greenhouse', 'construction', 'proposed', 'ruins', 'counterweight', 'steps', 'stage', 'bridge',
]);
/** OSM types that are the Exchange District's bread and butter: warehouses. */
const WAREHOUSE_TYPES = new Set(['warehouse', 'industrial', 'manufacture', 'disused']);
/** Brick walk-ups and mixed-use blocks: split between warehouse and commercial looks. */
const MIXED_TYPES = new Set(['apartments', 'residential', 'dormitory', 'retail', 'market', 'yes']);

/**
 * Style weights (warehouse share) per type family. The remainder is
 * commercial. Tuned so a typical Exchange District street is roughly 70/30
 * brick warehouse to stone commercial, which matches the historic district
 * (about 150 heritage buildings, mostly brick warehouses, 1880s–1920s).
 */
const WAREHOUSE_SHARE_MIXED = 0.7;
const WAREHOUSE_SHARE_STONE = 0.25;
/** Deep-night sky: near-black navy zenith, a slightly lifted navy horizon glow (matches the Game's fog). */
const SKY_TOP_COLOR = 0x070d22;
const SKY_BOTTOM_COLOR = 0x1a2748;

/**
 * A jump pad: a visual ramp plus the trigger the Game polls each frame.
 * `readyAt` is mutated by the Game as a per-pad cooldown timestamp.
 */
export interface RampPad {
  /** Trigger centre in world space (y = 0). */
  center: THREE.Vector3;
  /** Trigger radius in metres. */
  radius: number;
  /** Base lift imparted on trigger, in metres/second of vertical velocity. */
  liftBase: number;
  /** Extra lift per metre/second of sleigh speed (fast hits fly higher). */
  liftPerSpeed: number;
  /** Forward speed added on launch (m/s). */
  launchBoost: number;
  /** Cooldown between triggers of the same pad, in seconds. */
  cooldownSeconds: number;
  /** Elapsed time (seconds) at which the pad can trigger again. */
  readyAt: number;
}

/** Everything {@link buildWorld} hands back to the Game class. */
export interface WorldBuild {
  /** Complete static scene subtree, ready to add to the scene. */
  group: THREE.Group;
  /** Moon light; the Game repositions it each frame to follow the sleigh. */
  moonLight: THREE.DirectionalLight;
  /** Sky dome; the Game excludes it from ink edges (the skyline comes from cleared depth). */
  sky: THREE.Mesh;
  /**
   * Merged building geometry (world space, identity transform). The physics
   * layer builds its static collider from this exact mesh, so what you see
   * is what you hit.
   */
  buildingGeometry: THREE.BufferGeometry;
  /** Jump pads: two on the spawn street plus the extra ramps across the district. */
  ramps: RampPad[];
  /** Bulbs lining the ramp edges; the Game keeps them out of the ink pass (they are only a few pixels wide). */
  rampLights: THREE.InstancedMesh;
  /** Ground, roads, sidewalks and snowbanks; call `update(position)` each frame to cull far bank chunks. */
  groundDressing: GroundDressing;
  /** The pack's code-built landmarks: the Game adds their box colliders and ink exclusions. */
  landmarks: Landmarks;
  /**
   * Small OSM houses replaced by instanced cottages (see HouseSites.ts):
   * their footprints are left out of {@link buildingGeometry}, so the Game
   * registers each site's box collider separately and StreetDressing draws
   * the cottages.
   */
  houseSites: HouseSite[];
}

/**
 * Ramp placements as distances (metres) along the spawn street, measured from
 * the spawn vertex in the spawn heading's direction. Sitting on the real
 * street keeps ramps out of buildings wherever the spawn lands.
 */
const RAMP_DISTANCES_ALONG_STREET: readonly number[] = [45, 140];
/**
 * More ramps across the district (playtest round 5: "we should have more
 * ramps"): this many extra, on the midpoints of long straight stretches of
 * these street classes within the search radius, spaced apart.
 */
const EXTRA_RAMP_COUNT = 18;
const RAMP_ROAD_CLASSES = new Set(['primary', 'secondary', 'tertiary', 'residential', 'unclassified']);
const RAMP_MIN_SEGMENT = 60;
const RAMP_MIN_SPACING = 170;
const RAMP_SEARCH_RADIUS = 1500;
/**
 * Launch (playtest round 5: "the ramps should really launch you far"):
 * vertical speed base + per m/s of sleigh speed, plus a forward kick. At
 * 22 m/s: 25 m/s up (13 m apex), then the magic float-down — ~4 s and
 * ~110 m of air before touching down.
 */
const RAMP_LIFT_BASE = 14;
const RAMP_LIFT_PER_SPEED = 0.5;
const RAMP_LAUNCH_BOOST = 8;
const RAMP_PLANK_TILT = 0.3;
/** Christmas bulbs along each ramp edge, so ramps read at night. */
const RAMP_BULBS_PER_EDGE = 6;
const RAMP_BULB_RADIUS = 0.2;
/** Red, green, amber, blue, warm white (sRGB), cycled along each edge. */
const RAMP_BULB_COLORS = [0xe8352b, 0x2fb85a, 0xffb43a, 0x3d7bff, 0xfff1d0] as const;
/** Linear-colour gain: pushes the brightest channel past the bloom threshold (1.05). */
const RAMP_BULB_GAIN = 1.6;
const RAMP_PLANK_LENGTH = 8;
const RAMP_PLANK_WIDTH = 5;

/**
 * Builds the whole static world from the city's layout.
 *
 * @param city - The pack laid out on its map (CityLayout.ts): the map, the
 *   code-built landmarks and the buildings they replace, the home keep-outs
 *   and the sky.
 * @param houseFrame - Footprint of the cottage model that replaces small
 *   houses (from the loaded prop kit); omit to extrude every building.
 * @param options.viewScale - Detail scale for the ground dressing and landmarks (mobile passes < 1).
 * @returns The world group plus the runtime handles listed on {@link WorldBuild}.
 */
export function buildWorld(city: CityLayout, houseFrame?: HouseModelFrame, options: { viewScale?: number } = {}): WorldBuild {
  const { map } = city;
  const viewScale = options.viewScale ?? 1;
  const group = new THREE.Group();
  const sky = createSkyDome(city.aurora);
  group.add(sky);
  // Snow ground, rutted roads, sidewalks and snowbanks (one cel-shaded system).
  const groundDressing = buildGroundDressing(map, { viewScale });
  group.add(groundDressing.group);
  const houseSites = houseFrame ? findHouseSites(map, houseFrame, { keepOut: city.homeKeepOuts }) : [];
  // Hand-built landmarks replace their generic OSM extrusions (and so drop out of the building collider too).
  const landmarks = buildLandmarks(city.landmarks, { viewScale });
  group.add(landmarks.group);
  const replaced = new Set(city.suppressed);
  for (const site of houseSites) replaced.add(site.buildingIndex);
  const { mesh: buildings, dressed } = createBuildingsMesh(map.buildings, replaced);
  group.add(buildings);
  // Projecting cornices and fire escapes on those same blocks (one frustum-culled mesh per map chunk).
  group.add(buildFacadeDressing(dressed, { viewScale }).group);
  group.add(createAreaMesh(map.water, WATER_Y, createIceMaterial()));
  group.add(createAreaMesh(map.parks, PARK_Y, createParkMaterial()));

  const { rampGroup, pads, lights: rampLights } = createRamps(map);
  group.add(rampGroup);

  const lights = createLights();
  group.add(lights.hemisphere, lights.moon);

  return { group, moonLight: lights.moon, sky, buildingGeometry: buildings.geometry, ramps: pads, rampLights, houseSites, groundDressing, landmarks };
}

/**
 * Creates the gradient night-sky dome (unlit shader, ignores fog). The
 * aurora is compiled in only when the pack keeps it (`sky.aurora`).
 */
function createSkyDome(aurora: boolean): THREE.Mesh {
  const uniforms = {
    top: { value: new THREE.Color(SKY_TOP_COLOR) },
    bottom: { value: new THREE.Color(SKY_BOTTOM_COLOR) },
    uTime: { value: 0 },
  };
  const material = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    defines: aurora ? { AURORA: '' } : {},
    uniforms,
    vertexShader: /* glsl */ `
      varying vec3 vWorld;
      void main() {
        vec4 world = modelMatrix * vec4(position, 1.0);
        vWorld = world.xyz;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 top;
      uniform vec3 bottom;
      uniform float uTime;
      varying vec3 vWorld;

      // Sin-free hash + value noise (stable on all GPUs; fract(sin) biases).
      float hash12(vec2 p) {
        vec3 p3 = fract(vec3(p.xyx) * 0.1031);
        p3 += dot(p3, p3.yzx + 33.33);
        return fract((p3.x + p3.y) * p3.z);
      }
      float noise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(mix(hash12(i), hash12(i + vec2(1.0, 0.0)), u.x),
                   mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), u.x), u.y);
      }

      // Cel posterize: snap a 0..1 value to flat bands, matching the toon look.
      float bands(float v, float steps) {
        return floor(clamp(v, 0.0, 0.999) * steps) / (steps - 1.0);
      }

      void main() {
        // View direction from the camera, so the sky stays put as we drive.
        vec3 dir = normalize(vWorld - cameraPosition + vec3(1e-5));
        float height = dir.y;
        vec3 color = mix(bottom, top, pow(max(0.0001, clamp(height, 0.0, 1.0)), 0.7));

        // ---- Stars: sparse hashed points that twinkle; only above the haze.
        vec2 starUv = vec2(atan(dir.z, dir.x) * 180.0, height * 260.0);
        vec2 cell = floor(starUv);
        float star = step(0.985, hash12(cell));
        float twinkle = 0.6 + 0.4 * sin(uTime * (2.0 + 3.0 * hash12(cell + 7.0)) + hash12(cell) * 40.0);
        float starMask = smoothstep(0.08, 0.25, height) * star * twinkle;
        vec2 inCell = fract(starUv) - 0.5;
        color += vec3(1.0, 0.97, 0.88) * starMask * smoothstep(0.32, 0.0, length(inCell)) * 1.4;

        #ifdef AURORA
        // ---- Aurora borealis over the NORTHERN horizon (-z), as Winnipeg sees it.
        // One continuous ribbon whose lower edge snakes across the sky in
        // S-folds. Like the real thing: the lower edge is the sharp, brightest
        // line; fine vertical rays rise from it and fade slowly upward; colour
        // shifts by height inside the same rays (green, teal, a faint magenta
        // tail); folds turned toward us read denser; brightness pulses drift
        // sideways along the ribbon. A fainter, lower ribbon sits further away.
        float azimuth = atan(dir.x, -dir.z);                 // 0 = due north
        float north = smoothstep(1.45, 0.3, abs(azimuth));  // fade toward east/west, none in the south
        float aurora = 0.0;                                   // accumulated brightness
        float tint = 0.0;                                     // brightness-weighted height in the curtain
        for (int i = 0; i < 2; i++) {
          float fi = float(i);
          float a = azimuth + fi * 0.7;                       // de-correlate the two ribbons
          float drift = uTime * (0.035 - fi * 0.012);
          // Base line (sine of elevation): large S-folds plus slow wander.
          float baseAt = 0.15 - fi * 0.05
                       + sin(a * 2.6 + drift) * 0.035
                       + (noise(vec2(a * 1.7 + drift * 0.8, fi * 5.0)) - 0.5) * 0.07;
          float baseAhead = 0.15 - fi * 0.05
                       + sin((a + 0.02) * 2.6 + drift) * 0.035
                       + (noise(vec2((a + 0.02) * 1.7 + drift * 0.8, fi * 5.0)) - 0.5) * 0.07;
          // Steep stretches of the base line are folds seen edge-on: denser light.
          float fold = 1.0 + clamp(abs(baseAhead - baseAt) / 0.02 * 0.6, 0.0, 1.2);
          float rise = (height - baseAt) / (0.34 - fi * 0.1);  // 0 at the lower edge, 1 near the top
          // Fine vertical rays, leaning a little as they rise; each ray has its own length.
          float rays = noise(vec2(a * 70.0 + rise * 1.5, uTime * 0.18 + fi * 9.0)) * 0.65
                     + noise(vec2(a * 170.0 + rise * 3.0, uTime * 0.4)) * 0.35;
          float rayLength = 0.5 + 0.8 * noise(vec2(a * 22.0, uTime * 0.07 + fi * 3.0));
          float profile = smoothstep(-0.01, 0.035, rise)       // knife-sharp lower edge
                        * exp(-2.2 * rise / rayLength)          // slow fade upward
                        * (1.0 - smoothstep(0.6, 1.0, rise / rayLength));
          // Sideways brightness pulses and slow large-scale breaks in the ribbon.
          float pulse = 0.7 + 0.3 * sin(a * 7.0 - uTime * 0.5 + noise(vec2(a * 3.0, uTime * 0.05)) * 4.0);
          float patches = smoothstep(0.08, 0.45, noise(vec2(a * 2.3 - drift * 1.5, 11.0 + fi * 4.0)));
          float b = profile * (0.15 + 0.85 * smoothstep(0.25, 0.8, rays)) * fold * pulse * patches * (1.0 - fi * 0.55);
          aurora += b;
          tint += b * clamp(rise / rayLength, 0.0, 1.0);
        }
        aurora *= north * smoothstep(0.02, 0.1, height);      // stays above the rooflines/haze
        float h = tint / max(aurora, 0.0001);
        // Soft cel feel: a light 3-step band blended with the smooth value.
        float lit = clamp(aurora * 1.1, 0.0, 1.0);
        float level = mix(lit, bands(lit, 4.0), 0.35);
        // Saturated, modest values: ACES desaturates bright additive colour.
        vec3 auroraColor = mix(vec3(0.08, 0.78, 0.36), vec3(0.04, 0.5, 0.46), smoothstep(0.15, 0.55, h));
        auroraColor = mix(auroraColor, vec3(0.42, 0.12, 0.48), smoothstep(0.5, 0.95, h));
        color += auroraColor * level * 0.4;
        #endif

        gl_FragColor = vec4(color, 1.0);
        // Uniform colours are linear (three's colour management); without
        // these the dome skips tone mapping + sRGB encoding and renders far
        // darker than its hex values.
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
  const sky = new THREE.Mesh(new THREE.SphereGeometry(2400, 32, 16), material);
  // Just before each draw: advance the aurora/star clock (ambience, so
  // wall-clock time is fine) and centre the dome on the camera. The dome is
  // 2,400 m across; left at the origin, driving 1 km+ away would push its far
  // side past the camera's 3 km far plane and clip the sky. three computes
  // matrixWorld before this hook, so refresh it after moving.
  sky.onBeforeRender = (_renderer, _scene, camera) => {
    uniforms.uTime.value = performance.now() / 1000;
    sky.position.copy(camera.position);
    sky.updateMatrixWorld();
  };
  sky.frustumCulled = false;
  return sky;
}

/**
 * Deterministic per-building seed in [0, 1) from its index (integer hash), so
 * palette picks and lit windows never change between loads. Exported so
 * BuildingLights can recompute each façade's layout and hang its lights and
 * wreaths on the painted bays.
 */
export function buildingSeed(index: number): number {
  let h = Math.imul(index ^ 0x9e3779b9, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Second independent hash stream for the same building (style pick). */
export function buildingSeed2(seed: number): number {
  return buildingSeed(Math.floor(seed * 4294967296) ^ 0x2545f491);
}

/** Shoelace area of a footprint ring in square metres. */
function footprintArea(footprint: [number, number][]): number {
  let area = 0;
  for (let i = 0; i < footprint.length; i++) {
    const [x0, z0] = footprint[i];
    const [x1, z1] = footprint[(i + 1) % footprint.length];
    area += x0 * z1 - x1 * z0;
  }
  return Math.abs(area) * 0.5;
}

/**
 * Chooses a façade style from the OSM type, height and footprint.
 *
 * Generic `building=yes` records dominate OSM; small low ones are almost
 * always sheds/garages (< 45 m², ≤ 5 m) or houses (< 160 m², ≤ 7.5 m;
 * Winnipeg houses are ~80–120 m²), the rest are the district's brick and
 * terracotta blocks.
 *
 * @param building - The OSM building record.
 * @param pick - Uniform random in [0, 1) for weighted choices.
 * @returns A {@link FacadeStyle} id.
 */
export function buildingStyle(building: BuildingRecord, pick: number): FacadeStyle {
  const { type, height } = building;
  if (UTILITY_TYPES.has(type)) return FacadeStyle.Utility;
  if (HOUSE_TYPES.has(type)) return FacadeStyle.House;
  if (WAREHOUSE_TYPES.has(type)) return FacadeStyle.Warehouse;
  if (STONE_TYPES.has(type)) {
    return pick < WAREHOUSE_SHARE_STONE ? FacadeStyle.Warehouse : FacadeStyle.Commercial;
  }
  if (type === 'yes' || type === 'residential') {
    const area = footprintArea(building.footprint);
    if (area < 45 && height <= 5) return FacadeStyle.Utility;
    if (area < 160 && height <= 7.5) return FacadeStyle.House;
  }
  if (MIXED_TYPES.has(type)) {
    return pick < WAREHOUSE_SHARE_MIXED ? FacadeStyle.Warehouse : FacadeStyle.Commercial;
  }
  return pick < 0.5 ? FacadeStyle.Warehouse : FacadeStyle.Commercial;
}

/** Picks a palette swatch for a building from its façade style and seed. */
function buildingColor(style: FacadeStyle, seed: number): number {
  const palette =
    style === FacadeStyle.Commercial
      ? STONE_PALETTE
      : style === FacadeStyle.House
        ? HOUSE_PALETTE
        : style === FacadeStyle.Utility
          ? UTILITY_PALETTE
          : BRICK_PALETTE;
  return palette[Math.floor(seed * palette.length) % palette.length];
}

/** Vertices per side-wall quad in ExtrudeGeometry (two triangles, non-indexed). */
const WALL_QUAD_VERTICES = 6;

/**
 * Wall segments meeting at less than this turn (radians, ~30°) are treated as
 * one continuous façade, so curved OSM footprints (rotundas, rounded corners
 * drawn as many 1–2 m segments) still get a window rhythm instead of blank
 * slivers, and collinear splits do not reset the bay layout.
 */
const FACADE_RUN_MAX_TURN = Math.PI / 6;

/**
 * Rewrites ExtrudeGeometry's side-wall UVs so `u` is the true distance in
 * metres along each façade run from its own corner (the default generator
 * projects onto world x or z, so windows never line up with corners), and
 * returns the per-vertex run length so the shader can fit a whole number of
 * window bays between the corners.
 *
 * Relies on ExtrudeGeometry's layout: group 1 holds the side walls, emitted
 * in contour order as 6-vertex quads (a, b, d, b, c, d) where a/d share one
 * footprint corner and b/c the next; each quad's b corner is the following
 * quad's a corner.
 *
 * @param geometry - Rotated extrusion (y up), non-indexed.
 * @returns Façade run length per vertex (0 for roof/floor caps).
 */
function fitWallUvs(geometry: THREE.BufferGeometry): Float32Array {
  const position = geometry.attributes.position;
  const uv = geometry.attributes.uv;
  const wallLength = new Float32Array(position.count);
  const sides = geometry.groups.find((group) => group.materialIndex === 1);
  if (!sides) return wallLength;

  // Per-quad horizontal start, direction and length.
  const quadCount = Math.floor(sides.count / WALL_QUAD_VERTICES);
  if (quadCount === 0) return wallLength;
  const starts: number[] = [];
  const lengths: number[] = [];
  const angles: number[] = [];
  for (let qi = 0; qi < quadCount; qi++) {
    const q = sides.start + qi * WALL_QUAD_VERTICES;
    const dx = position.getX(q + 1) - position.getX(q);
    const dz = position.getZ(q + 1) - position.getZ(q);
    starts.push(q);
    lengths.push(Math.hypot(dx, dz));
    angles.push(Math.atan2(dz, dx));
  }
  const isCorner = (qi: number): boolean => {
    const prev = angles[(qi + quadCount - 1) % quadCount];
    const turn = Math.abs(Math.atan2(Math.sin(angles[qi] - prev), Math.cos(angles[qi] - prev)));
    return turn > FACADE_RUN_MAX_TURN;
  };

  // Start at a real corner so runs never straddle the contour's seam (a
  // smooth closed footprint simply becomes one run around the perimeter).
  let first = 0;
  while (first < quadCount && !isCorner(first)) first++;
  if (first === quadCount) first = 0;

  let runStart = 0;
  while (runStart < quadCount) {
    let runEnd = runStart + 1;
    while (runEnd < quadCount && !isCorner((first + runEnd) % quadCount)) runEnd++;
    let runLength = 0;
    for (let r = runStart; r < runEnd; r++) runLength += lengths[(first + r) % quadCount];

    let along = 0;
    for (let r = runStart; r < runEnd; r++) {
      const qi = (first + r) % quadCount;
      const q = starts[qi];
      const ax = position.getX(q);
      const az = position.getZ(q);
      for (let i = q; i < q + WALL_QUAD_VERTICES; i++) {
        const offset = Math.hypot(position.getX(i) - ax, position.getZ(i) - az);
        uv.setXY(i, along + offset, 1 - position.getY(i));
        wallLength[i] = runLength;
      }
      along += lengths[qi];
    }
    runStart = runEnd;
  }
  uv.needsUpdate = true;
  return wallLength;
}

/**
 * Converts a ground ring (`[x, z]` metres) to a shape in shape space (x, -z),
 * so a `rotateX(-PI/2)` puts it back on the ground plane (and turns an
 * extrusion's depth into world-up height).
 */
function ringToShape(ring: [number, number][]): THREE.Shape {
  const shape = new THREE.Shape();
  shape.moveTo(ring[0][0], -ring[0][1]);
  for (let i = 1; i < ring.length; i++) {
    shape.lineTo(ring[i][0], -ring[i][1]);
  }
  shape.closePath();
  return shape;
}

/**
 * Extrudes every building footprint to its resolved height and merges the
 * blocks into a single mesh (one draw call for the district) using the
 * procedural façade material.
 *
 * Per-vertex data feeds the façade shader: `color` (palette swatch) and
 * `aFacade` = (building height m, seed, {@link FacadeStyle} id, façade run
 * length m). Wall UVs are rewritten by {@link fitWallUvs} to metres along the wall
 * and `1 - height above ground`, which the shader uses to lay out bays,
 * storeys, storefronts and cornices.
 *
 * Buildings in `skip` (small houses replaced by cottage models) are left
 * out; seeds stay keyed by the original index, so every other building
 * keeps its palette and windows.
 *
 * @param buildings - Building records from the map document.
 * @param skip - Indices of buildings drawn as cottages instead.
 * @returns One shadow-casting mesh containing all extruded buildings, plus
 *   each extruded building with its style and seed (for FacadeDressing).
 */
function createBuildingsMesh(
  buildings: BuildingRecord[],
  skip: ReadonlySet<number>,
): { mesh: THREE.Mesh; dressed: DressedBuilding[] } {
  const geometries: THREE.BufferGeometry[] = [];
  const dressed: DressedBuilding[] = [];
  const tint = new THREE.Color();

  for (const [index, building] of buildings.entries()) {
    const footprint = building.footprint;
    if (footprint.length < 3 || building.height <= 0 || skip.has(index)) continue;

    const geometry = new THREE.ExtrudeGeometry(ringToShape(footprint), {
      depth: building.height,
      bevelEnabled: false,
      steps: 1,
    });
    geometry.rotateX(-Math.PI / 2);
    const wallLength = fitWallUvs(geometry);

    const seed = buildingSeed(index);
    const style = buildingStyle(building, buildingSeed2(seed));
    tint.setHex(buildingColor(style, seed));
    const vertexCount = geometry.attributes.position.count;
    const vertexColors = new Float32Array(vertexCount * 3);
    const facade = new Float32Array(vertexCount * 4);
    for (let i = 0; i < vertexCount; i++) {
      vertexColors[i * 3] = tint.r;
      vertexColors[i * 3 + 1] = tint.g;
      vertexColors[i * 3 + 2] = tint.b;
      facade[i * 4] = building.height;
      facade[i * 4 + 1] = seed;
      facade[i * 4 + 2] = style;
      facade[i * 4 + 3] = wallLength[i];
    }
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(vertexColors, 3));
    geometry.setAttribute('aFacade', new THREE.Float32BufferAttribute(facade, 4));
    geometries.push(geometry);
    dressed.push({ footprint, height: building.height, style, seed });
  }

  // The pipeline guarantees buildings; the guard keeps a degenerate map from
  // crashing boot with mergeGeometries' null return.
  const merged =
    geometries.length > 0
      ? mergeGeometries(geometries, false)
      : new THREE.BufferGeometry();
  if (!merged) throw new Error('Building geometries could not be merged.');

  const mesh = new THREE.Mesh(merged, createFacadeMaterial());
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return { mesh, dressed };
}

/**
 * Flattens a set of area rings (water or parks) into one merged mesh.
 *
 * @param areas - Area records from the map document.
 * @param y - Height of the flat surface above the ground.
 * @param material - Shared material for the merged mesh.
 * @returns One shadow-receiving flat mesh.
 */
function createAreaMesh(areas: AreaRecord[], y: number, material: THREE.Material): THREE.Mesh {
  const geometries: THREE.BufferGeometry[] = [];
  for (const area of areas) {
    if (area.points.length < 3) continue;
    const geometry = new THREE.ShapeGeometry(ringToShape(area.points));
    geometry.rotateX(-Math.PI / 2);
    geometry.translate(0, y, 0);
    geometries.push(geometry);
  }

  const merged =
    geometries.length > 0 ? mergeGeometries(geometries, false) : new THREE.BufferGeometry();
  if (!merged) throw new Error('Area geometries could not be merged.');

  const mesh = new THREE.Mesh(merged, material);
  mesh.receiveShadow = true;
  return mesh;
}

/** Frozen-river material: pale vintage ice blue. */
function createIceMaterial(): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ color: 0x9cc0cf, roughness: 0.3, metalness: 0 });
}

/**
 * Park material: snow-covered lawn with a faint sage cast, so parks read as
 * open snowy squares rather than the dark holes a green lawn makes at night.
 */
function createParkMaterial(): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ color: 0xebe8da, roughness: 1, metalness: 0 });
}

/** A position and facing on a street: `[x, z]` plus heading in radians. */
interface StreetPose {
  x: number;
  z: number;
  heading: number;
}

/**
 * Walks a distance along the spawn street and returns the pose there.
 *
 * The spawn street is the road whose polyline contains the spawn vertex; the
 * walk proceeds towards the vertex the spawn heading points at. Past the end
 * of the polyline the last segment is extrapolated, which keeps placement
 * defined even on short streets.
 *
 * @param map - The map document (roads + spawn meta).
 * @param distance - Metres to travel from the spawn vertex.
 * @returns The pose `distance` metres down the street.
 */
function poseAlongSpawnStreet(map: GameMap, distance: number): StreetPose {
  const [spawnX, spawnZ] = map.meta.spawn;
  const fallback: StreetPose = {
    x: spawnX + Math.sin(map.meta.spawnHeading) * distance,
    z: spawnZ - Math.cos(map.meta.spawnHeading) * distance,
    heading: map.meta.spawnHeading,
  };

  // The spawn vertex is usually a junction shared by several road pieces:
  // walk the piece (and direction) that best matches the spawn heading.
  const hx = Math.sin(map.meta.spawnHeading);
  const hz = -Math.cos(map.meta.spawnHeading);
  let best: { road: RoadSegment; index: number; step: 1 | -1 } | null = null;
  let bestDot = 0.5;
  for (const road of map.roads) {
    const index = road.points.findIndex(([x, z]) => x === spawnX && z === spawnZ);
    if (index < 0) continue;
    for (const step of [1, -1] as const) {
      const next = road.points[index + step];
      if (!next) continue;
      const length = Math.hypot(next[0] - spawnX, next[1] - spawnZ);
      const dot = length > 0 ? ((next[0] - spawnX) * hx + (next[1] - spawnZ) * hz) / length : -1;
      if (dot > bestDot) {
        bestDot = dot;
        best = { road, index, step };
      }
    }
  }

  if (best) {
    const { road, index, step } = best;
    let remaining = distance;
    let current = index;
    while (current + step >= 0 && current + step < road.points.length) {
      const [ax, az] = road.points[current];
      const [bx, bz] = road.points[current + step];
      const segmentLength = Math.hypot(bx - ax, bz - az);
      const heading = Math.atan2(bx - ax, -(bz - az));
      const isLast = current + 2 * step < 0 || current + 2 * step >= road.points.length;
      if (remaining <= segmentLength || isLast) {
        const t = segmentLength > 0 ? remaining / segmentLength : 0;
        return { x: ax + (bx - ax) * t, z: az + (bz - az) * t, heading };
      }
      remaining -= segmentLength;
      current += step;
    }
  }
  return fallback;
}

/**
 * Ramp poses: the two on the spawn street (the first thing the player can
 * do is build speed and launch), then {@link EXTRA_RAMP_COUNT} more on the
 * midpoints of long straight street segments, nearest first, kept
 * {@link RAMP_MIN_SPACING} apart. Midpoints of long segments sit well clear
 * of junctions. Deterministic (map order + distance sort).
 */
function rampPoses(map: GameMap): StreetPose[] {
  const poses = RAMP_DISTANCES_ALONG_STREET.map((distance) => poseAlongSpawnStreet(map, distance));
  const [spawnX, spawnZ] = map.meta.spawn;
  const candidates: (StreetPose & { distance: number })[] = [];
  for (const road of map.roads) {
    if (!RAMP_ROAD_CLASSES.has(road.class)) continue;
    for (let i = 0; i < road.points.length - 1; i++) {
      const [ax, az] = road.points[i];
      const [bx, bz] = road.points[i + 1];
      if (Math.hypot(bx - ax, bz - az) < RAMP_MIN_SEGMENT) continue;
      const x = (ax + bx) / 2;
      const z = (az + bz) / 2;
      const distance = Math.hypot(x - spawnX, z - spawnZ);
      if (distance > RAMP_SEARCH_RADIUS) continue;
      candidates.push({ x, z, heading: Math.atan2(bx - ax, -(bz - az)), distance });
    }
  }
  candidates.sort((p, q) => p.distance - q.distance);
  const extra = RAMP_DISTANCES_ALONG_STREET.length + EXTRA_RAMP_COUNT;
  for (const candidate of candidates) {
    if (poses.length >= extra) break;
    if (poses.every((pose) => Math.hypot(pose.x - candidate.x, pose.z - candidate.z) >= RAMP_MIN_SPACING)) {
      poses.push(candidate);
    }
  }
  return poses;
}

/**
 * Builds the jump ramps (one merged mesh) and their trigger pads.
 *
 * @param map - The map document (spawn meta + roads).
 * @returns The ramp mesh group, the trigger pads and the edge bulbs.
 */
function createRamps(map: GameMap): { rampGroup: THREE.Group; pads: RampPad[]; lights: THREE.InstancedMesh } {
  const rampGroup = new THREE.Group();
  const pads: RampPad[] = [];

  const woodMaterial = new THREE.MeshStandardMaterial({ color: 0x7a5c3e, roughness: 0.8 });
  const plankGeometry = new THREE.BoxGeometry(RAMP_PLANK_WIDTH, 0.4, RAMP_PLANK_LENGTH);
  const supportGeometry = new THREE.BoxGeometry(0.8, 1.6, 0.8);
  const parts: THREE.BufferGeometry[] = [];
  const rampMatrix = new THREE.Matrix4();
  const partMatrix = new THREE.Matrix4();
  const tilt = new THREE.Euler();
  const poses = rampPoses(map);
  // Edge bulbs: at deep night the dark wood vanishes, so each plank edge
  // carries a row of Christmas bulbs (HDR colours just catch the bloom).
  const bulbGeometry = new THREE.IcosahedronGeometry(RAMP_BULB_RADIUS, 1);
  const lights = new THREE.InstancedMesh(bulbGeometry, new THREE.MeshBasicMaterial({ color: 0xffffff }), poses.length * RAMP_BULBS_PER_EDGE * 2);
  lights.name = 'RampLights';
  const bulbMatrix = new THREE.Matrix4();
  const bulbColor = new THREE.Color();
  let bulbIndex = 0;

  for (const pose of poses) {
    // Three's rotation.y is counter-clockwise; our heading is clockwise.
    rampMatrix.makeRotationY(-pose.heading).setPosition(pose.x, 0, pose.z);

    // Tilted plank. Local -z is the travel direction, so the sleigh arrives
    // from +z: the low lip sits at +z and the plank rises towards -z
    // (a positive x-rotation lifts the -z end).
    partMatrix.makeRotationFromEuler(tilt.set(RAMP_PLANK_TILT, 0, 0));
    partMatrix.setPosition(0, Math.sin(RAMP_PLANK_TILT) * (RAMP_PLANK_LENGTH / 2), 0);
    parts.push(plankGeometry.clone().applyMatrix4(partMatrix.premultiply(rampMatrix)));
    // Bulbs on the plank's top edges (partMatrix is now plank -> world).
    for (const side of [-1, 1]) {
      for (let i = 0; i < RAMP_BULBS_PER_EDGE; i++) {
        const along = (i / (RAMP_BULBS_PER_EDGE - 1) - 0.5) * (RAMP_PLANK_LENGTH - 1.2);
        bulbMatrix.makeTranslation(side * (RAMP_PLANK_WIDTH / 2 - 0.2), 0.2 + RAMP_BULB_RADIUS, along).premultiply(partMatrix);
        lights.setMatrixAt(bulbIndex, bulbMatrix);
        lights.setColorAt(bulbIndex, bulbColor.setHex(RAMP_BULB_COLORS[(i + (side > 0 ? 2 : 0)) % RAMP_BULB_COLORS.length]).multiplyScalar(RAMP_BULB_GAIN));
        bulbIndex++;
      }
    }
    // Two supports under the raised (-z) end.
    for (const side of [-1, 1]) {
      partMatrix.makeTranslation(side * 1.8, 0.8, -(RAMP_PLANK_LENGTH / 2 - 0.8));
      parts.push(supportGeometry.clone().applyMatrix4(partMatrix.premultiply(rampMatrix)));
    }

    pads.push({
      center: new THREE.Vector3(pose.x, 0, pose.z),
      radius: 5,
      liftBase: RAMP_LIFT_BASE,
      liftPerSpeed: RAMP_LIFT_PER_SPEED,
      launchBoost: RAMP_LAUNCH_BOOST,
      cooldownSeconds: 1.5,
      readyAt: 0,
    });
  }

  const merged = mergeGeometries(parts);
  for (const part of parts) part.dispose();
  plankGeometry.dispose();
  supportGeometry.dispose();
  if (merged) {
    const ramps = new THREE.Mesh(merged, woodMaterial);
    ramps.name = 'Ramps';
    ramps.castShadow = true;
    ramps.receiveShadow = true;
    rampGroup.add(ramps);
  }
  lights.count = bulbIndex;
  lights.computeBoundingSphere();
  rampGroup.add(lights);
  return { rampGroup, pads, lights };
}

/**
 * Creates the deep-night lighting rig (playtest round 5): a dim hemisphere
 * fill (blue-grey sky, a lilac bounce off the snow so walls keep some form)
 * plus a faint cool moonlight key whose shadow camera the Game keeps local
 * to the sleigh. Global light is low and only mildly blue: the pipeline's
 * navy shadow grade supplies the night colour while sparing warm materials,
 * so brick stays dark maroon instead of black. The light you actually see
 * by is local and warm (lamps, lit windows, string lights, the sleigh
 * lantern, Rudolph's nose). A warm global key turns the snow into desert sand.
 */
function createLights(): { hemisphere: THREE.HemisphereLight; moon: THREE.DirectionalLight } {
  const hemisphere = new THREE.HemisphereLight(0x7080b0, 0x605870, 0.45);

  const moon = new THREE.DirectionalLight(0x9fb0e8, 0.45);
  moon.position.set(60, 90, 40);
  moon.castShadow = true;
  moon.shadow.mapSize.set(2048, 2048);
  // Shadow volume sized for local detail around the sleigh (~half a block),
  // not the whole district — the Game moves the light every frame. At 2048²
  // texels over 110 m this is ~5 cm/texel, enough to avoid stair-stepped
  // edges on the snow in front of the camera.
  moon.shadow.camera.left = -55;
  moon.shadow.camera.right = 55;
  moon.shadow.camera.top = 55;
  moon.shadow.camera.bottom = -55;
  moon.shadow.camera.near = 5;
  moon.shadow.camera.far = 300;
  moon.shadow.bias = -0.0004;
  moon.shadow.normalBias = 0.02;

  return { hemisphere, moon };
}
