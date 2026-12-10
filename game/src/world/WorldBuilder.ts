import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { createFacadeMaterial, FacadeStyle } from '../render/ToonMaterials';
import type { AreaRecord, BuildingRecord, GameMap, RoadSegment } from './MapData';

/**
 * Builds the playable Winnipeg world from the processed OSM slice.
 *
 * Input is the typed {@link GameMap} document (local metres: +x east, +z
 * south). Output is a single scene subtree — gradient twilight sky, snow
 * ground, merged road ribbons, merged extruded buildings with procedural
 * 1930s façades, river/park flats, jump ramps, and the lighting rig — plus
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
 * roads, buildings, water, and parks, which is what keeps 2,600+ buildings
 * cheap on mid-range GPUs.
 *
 * The district geometry is derived from OpenStreetMap data (see MapData.ts
 * for the attribution requirement).
 */

/** Height of the road surface above the snow ground, in metres. */
const ROAD_Y = 0.05;
/** Height of park flats (snow-topped grass) above the ground. */
const PARK_Y = 0.02;
/** Height of water flats (frozen river surfaces) above the ground. */
const WATER_Y = 0.03;

/**
 * Road surface colours by OSM class: packed, tyre-worn snow — major streets
 * are a little more trampled (darker) than side streets, so the network
 * still reads against the snow ground in a muted palette.
 */
const ROAD_COLORS: Record<string, number> = {
  motorway: 0xb7b0a4,
  trunk: 0xb7b0a4,
  primary: 0xc0b9ad,
  secondary: 0xc7c1b5,
  tertiary: 0xcec8bd,
  residential: 0xd5d0c5,
  unclassified: 0xd5d0c5,
  living_street: 0xd5d0c5,
};
const DEFAULT_ROAD_COLOR = 0xd5d0c5;

/**
 * Muted Technicolor façade palettes, one per façade style. The Exchange
 * District is a district of red-brick warehouses, which is a gift for the
 * 1930s cartoon-noir style; commercial blocks get Tyndall-stone creams and
 * buff terracotta; houses get painted siding; utility sheds get plain brick.
 */
const BRICK_PALETTE = [0x9a4f3c, 0x8a4434, 0xa65d43, 0x7c4a38, 0x93573f, 0x84503e];
const STONE_PALETTE = [0xb5a585, 0xa8987c, 0x8f8a7c, 0x9c8e74, 0xb8865e, 0xa9785a];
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
/** Twilight-noir sky: deep teal-navy zenith, dusty blue horizon (see reference art). */
const SKY_TOP_COLOR = 0x1b2a4a;
const SKY_BOTTOM_COLOR = 0x45597c;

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
  /** Jump pads placed near the spawn point. */
  ramps: RampPad[];
}

/**
 * Ramp placements as distances (metres) along the spawn street, measured from
 * the spawn vertex in the spawn heading's direction. Sitting on the real
 * street keeps ramps out of buildings wherever the spawn lands.
 */
const RAMP_DISTANCES_ALONG_STREET: readonly number[] = [45, 140];
const RAMP_PLANK_TILT = 0.3;
const RAMP_PLANK_LENGTH = 8;
const RAMP_PLANK_WIDTH = 5;

/**
 * Builds the whole static world from the map document.
 *
 * @param map - The processed OSM slice (see `map/build_game_map.py`).
 * @returns The world group, the moon light, and the ramp pads.
 */
export function buildWorld(map: GameMap): WorldBuild {
  const group = new THREE.Group();
  const sky = createSkyDome();
  group.add(sky);
  group.add(createGround());
  group.add(createRoadMesh(map.roads));
  const buildings = createBuildingsMesh(map.buildings);
  group.add(buildings);
  group.add(createAreaMesh(map.water, WATER_Y, createIceMaterial()));
  group.add(createAreaMesh(map.parks, PARK_Y, createParkMaterial()));

  const { rampGroup, pads } = createRamps(map);
  group.add(rampGroup);

  const lights = createLights();
  group.add(lights.hemisphere, lights.moon);

  return { group, moonLight: lights.moon, sky, buildingGeometry: buildings.geometry, ramps: pads };
}

/** Creates the gradient night-sky dome (unlit shader, ignores fog). */
function createSkyDome(): THREE.Mesh {
  const uniforms = {
    top: { value: new THREE.Color(SKY_TOP_COLOR) },
    bottom: { value: new THREE.Color(SKY_BOTTOM_COLOR) },
    uTime: { value: 0 },
  };
  const material = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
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

        // ---- Aurora borealis: curtains low over the NORTHERN horizon (-z),
        // as Winnipeg actually sees them. Azimuth drives the curtain's
        // wavering base line; fine azimuthal noise makes the vertical rays.
        float azimuth = atan(dir.x, -dir.z);                 // 0 = due north
        float north = smoothstep(1.4, 0.1, abs(azimuth));    // fade toward east/west, none in the south
        float sway = noise(vec2(azimuth * 2.2 + uTime * 0.05, uTime * 0.03)) * 0.12
                   + sin(azimuth * 3.0 + uTime * 0.12) * 0.035;
        float base = 0.16 + sway;                             // curtain bottom (sine of elevation), above the rooflines
        float rise = (height - base) / 0.2;                   // 0 at the base, 1 at the curtain top
        float curtain = smoothstep(0.0, 0.08, rise) * (1.0 - smoothstep(0.35, 1.0, rise));
        float rays = noise(vec2(azimuth * 38.0, uTime * 0.25)) * 0.7
                   + noise(vec2(azimuth * 90.0, uTime * 0.6)) * 0.3;
        // Rays gate the curtain hard so it reads as separate luminous folds, not a sheet.
        float intensity = curtain * north * smoothstep(0.3, 0.85, rays);
        // Second, fainter, higher curtain for depth.
        float rise2 = (height - base - 0.16) / 0.22;
        float curtain2 = smoothstep(0.0, 0.1, rise2) * (1.0 - smoothstep(0.3, 1.0, rise2));
        intensity += 0.35 * curtain2 * north * smoothstep(0.4, 0.9, noise(vec2(azimuth * 24.0 + 3.0, uTime * 0.2)));

        // Cel-banded: 4 flat steps; green at the base, teal, violet at the top.
        float level = bands(intensity, 4.0);
        // Saturated, modest values: ACES desaturates and washes out bright
        // additive colour, so a deep green reads better than a bright one.
        vec3 auroraColor = mix(vec3(0.05, 0.62, 0.3), vec3(0.04, 0.45, 0.5), smoothstep(0.25, 0.7, rise));
        auroraColor = mix(auroraColor, vec3(0.42, 0.18, 0.62), smoothstep(0.65, 1.0, rise));
        color += auroraColor * level * 0.55;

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

/** Creates the snow ground plane. */
function createGround(): THREE.Mesh {
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(4000, 4000),
    // Warm off-white snow: vintage film stock never renders pure blue-white.
    new THREE.MeshStandardMaterial({ color: 0xf4f0e6, roughness: 0.92, metalness: 0 }),
  );
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  return ground;
}

/**
 * Builds every drivable street as triangle-strip ribbons merged into a single
 * mesh with per-vertex colours by road class.
 *
 * @param roads - Drivable road polylines from the map document.
 * @returns One shadow-receiving mesh containing all streets.
 */
function createRoadMesh(roads: RoadSegment[]): THREE.Mesh {
  const positions: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const tint = new THREE.Color();

  for (const road of roads) {
    const points = road.points;
    if (points.length < 2) continue;

    // `_link` ramps share their parent class colour.
    const baseClass = road.class.replace(/_link$/, '');
    tint.setHex(ROAD_COLORS[baseClass] ?? DEFAULT_ROAD_COLOR);

    const baseVertex = positions.length / 3;
    const halfWidth = Math.max(road.width, 2) / 2;

    for (let i = 0; i < points.length; i++) {
      // Joint direction = average of the incoming and outgoing segments, so
      // ribbon corners mitre instead of pinching.
      const previous = points[Math.max(i - 1, 0)];
      const next = points[Math.min(i + 1, points.length - 1)];
      const deltaX = next[0] - previous[0];
      const deltaZ = next[1] - previous[1];
      const length = Math.hypot(deltaX, deltaZ) || 1;
      const perpendicularX = -deltaZ / length;
      const perpendicularZ = deltaX / length;

      const [pointX, pointZ] = points[i];
      positions.push(
        pointX + perpendicularX * halfWidth, ROAD_Y, pointZ + perpendicularZ * halfWidth,
        pointX - perpendicularX * halfWidth, ROAD_Y, pointZ - perpendicularZ * halfWidth,
      );
      colors.push(tint.r, tint.g, tint.b, tint.r, tint.g, tint.b);
    }

    // Two triangles per ribbon segment (double-sided material sidesteps
    // winding-order sensitivity across the merged mesh).
    for (let i = 0; i < points.length - 1; i++) {
      const a = baseVertex + i * 2;
      indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();

  const mesh = new THREE.Mesh(
    geometry,
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.9,
      metalness: 0,
      side: THREE.DoubleSide,
    }),
  );
  mesh.receiveShadow = true;
  return mesh;
}

/**
 * Deterministic per-building seed in [0, 1) from its index (integer hash), so
 * palette picks and lit windows never change between loads.
 */
function buildingSeed(index: number): number {
  let h = Math.imul(index ^ 0x9e3779b9, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Second independent hash stream for the same building (style pick). */
function buildingSeed2(seed: number): number {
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
function buildingStyle(building: BuildingRecord, pick: number): FacadeStyle {
  const { type, height } = building;
  if (UTILITY_TYPES.has(type)) return FacadeStyle.Utility;
  if (HOUSE_TYPES.has(type)) return FacadeStyle.House;
  if (WAREHOUSE_TYPES.has(type)) return FacadeStyle.Warehouse;
  const area = footprintArea(building.footprint);
  if (STONE_TYPES.has(type)) {
    return pick < WAREHOUSE_SHARE_STONE ? FacadeStyle.Warehouse : FacadeStyle.Commercial;
  }
  if (type === 'yes' || type === 'residential') {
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
 * @param buildings - Building records from the map document.
 * @returns One shadow-casting mesh containing all buildings.
 */
function createBuildingsMesh(buildings: BuildingRecord[]): THREE.Mesh {
  const geometries: THREE.BufferGeometry[] = [];
  const tint = new THREE.Color();

  for (const [index, building] of buildings.entries()) {
    const footprint = building.footprint;
    if (footprint.length < 3 || building.height <= 0) continue;

    // Shape space maps (x, -z) so the rotateX(-PI/2) below puts the ring back
    // on the ground plane and turns the extrusion depth into world-up height.
    const shape = new THREE.Shape();
    shape.moveTo(footprint[0][0], -footprint[0][1]);
    for (let i = 1; i < footprint.length; i++) {
      shape.lineTo(footprint[i][0], -footprint[i][1]);
    }
    shape.closePath();

    const geometry = new THREE.ExtrudeGeometry(shape, {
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
  return mesh;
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
    const shape = new THREE.Shape();
    shape.moveTo(area.points[0][0], -area.points[0][1]);
    for (let i = 1; i < area.points.length; i++) {
      shape.lineTo(area.points[i][0], -area.points[i][1]);
    }
    shape.closePath();
    const geometry = new THREE.ShapeGeometry(shape);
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

  for (const road of map.roads) {
    const index = road.points.findIndex(([x, z]) => x === spawnX && z === spawnZ);
    if (index < 0) continue;

    // Walk forward if the next vertex lies in the heading direction,
    // otherwise walk backwards along the polyline.
    const forward = index + 1 < road.points.length;
    const step = forward ? 1 : -1;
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
 * Places the M1 jump ramps down the spawn street.
 *
 * Ramps sit on the real street the player starts on, aligned with it, so the
 * first thing the player can do is build speed and launch.
 *
 * @param map - The map document (spawn meta + roads).
 * @returns The ramp meshes and their trigger pads.
 */
function createRamps(map: GameMap): { rampGroup: THREE.Group; pads: RampPad[] } {
  const rampGroup = new THREE.Group();
  const pads: RampPad[] = [];

  const woodMaterial = new THREE.MeshStandardMaterial({ color: 0x7a5c3e, roughness: 0.8 });
  const plankGeometry = new THREE.BoxGeometry(RAMP_PLANK_WIDTH, 0.4, RAMP_PLANK_LENGTH);
  const supportGeometry = new THREE.BoxGeometry(0.8, 1.6, 0.8);

  for (const distance of RAMP_DISTANCES_ALONG_STREET) {
    const pose = poseAlongSpawnStreet(map, distance);
    const ramp = new THREE.Group();
    ramp.position.set(pose.x, 0, pose.z);
    // Three's rotation.y is counter-clockwise; our heading is clockwise.
    ramp.rotation.y = -pose.heading;

    // Tilted plank. Local -z is the travel direction, so the sleigh arrives
    // from +z: the low lip sits at +z and the plank rises towards -z
    // (a positive x-rotation lifts the -z end).
    const plank = new THREE.Mesh(plankGeometry, woodMaterial);
    plank.position.y = Math.sin(RAMP_PLANK_TILT) * (RAMP_PLANK_LENGTH / 2);
    plank.rotation.x = RAMP_PLANK_TILT;
    plank.castShadow = true;
    plank.receiveShadow = true;
    ramp.add(plank);

    // Two supports under the raised (-z) end.
    for (const side of [-1, 1]) {
      const support = new THREE.Mesh(supportGeometry, woodMaterial);
      support.position.set(side * 1.8, 0.8, -(RAMP_PLANK_LENGTH / 2 - 0.8));
      support.castShadow = true;
      ramp.add(support);
    }

    rampGroup.add(ramp);
    pads.push({
      center: ramp.position.clone(),
      radius: 5,
      liftBase: 7.5,
      liftPerSpeed: 0.32,
      cooldownSeconds: 1.5,
      readyAt: 0,
    });
  }

  return { rampGroup, pads };
}

/**
 * Creates the twilight lighting rig: a generous hemisphere fill — cool sky
 * above, warm bounce from below (cel shading needs real light for its bands
 * to read) — plus a neutral moonlight key whose shadow camera the Game keeps
 * local to the sleigh. Global light stays neutral so snow reads cream with
 * cool shadows, as in the reference; warmth is local (lamps, lit windows,
 * brick). A warm global key turns the snow into desert sand.
 */
function createLights(): { hemisphere: THREE.HemisphereLight; moon: THREE.DirectionalLight } {
  const hemisphere = new THREE.HemisphereLight(0xb4c2de, 0x6e5a4c, 0.9);

  const moon = new THREE.DirectionalLight(0xeef0ff, 1.7);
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
