import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { createFacadeMaterial } from '../render/ToonMaterials';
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
 * Muted Technicolor façade palettes. The Exchange District is a district of
 * brick warehouses, which is a gift for the 1930s cartoon-noir style: most
 * blocks draw from the brick palette; offices and civic buildings lean to
 * stone and cast-iron greys. Each building picks a swatch by its seed.
 */
const BRICK_PALETTE = [0x9a4f3c, 0x8a4434, 0xa65d43, 0x7c4a38, 0x93573f];
const STONE_PALETTE = [0xb5a585, 0xa8987c, 0x8f8a7c, 0x9c8e74];
const HOUSE_PALETTE = [0x7f8b6a, 0x9a6a4a, 0xb59a6e, 0x6f6a78];
const STONE_TYPES = new Set(['office', 'commercial', 'hotel', 'civic', 'public', 'church', 'cathedral']);
const HOUSE_TYPES = new Set(['house', 'detached', 'semidetached_house', 'terrace', 'garage', 'shed']);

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
  const material = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: {
      top: { value: new THREE.Color(SKY_TOP_COLOR) },
      bottom: { value: new THREE.Color(SKY_BOTTOM_COLOR) },
    },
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
      varying vec3 vWorld;
      void main() {
        float height = normalize(vWorld).y;
        float blend = pow(clamp(height, 0.0, 1.0), 0.7);
        gl_FragColor = vec4(mix(bottom, top, blend), 1.0);
        // Uniform colours are linear (three's colour management); without
        // these the dome skips tone mapping + sRGB encoding and renders far
        // darker than its hex values.
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
  return new THREE.Mesh(new THREE.SphereGeometry(2400, 32, 16), material);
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

/** Picks a palette swatch for a building from its OSM type and seed. */
function buildingColor(type: string, seed: number): number {
  const palette = STONE_TYPES.has(type)
    ? STONE_PALETTE
    : HOUSE_TYPES.has(type)
      ? HOUSE_PALETTE
      : BRICK_PALETTE;
  return palette[Math.floor(seed * palette.length) % palette.length];
}

/**
 * Extrudes every building footprint to its resolved height and merges the
 * blocks into a single mesh (one draw call for the district) using the
 * procedural façade material.
 *
 * Per-vertex data feeds the façade shader: `color` (palette swatch) and
 * `aFacade` = (building height in metres, seed). ExtrudeGeometry's default
 * UV generator already produces metre-scaled wall UVs, which the shader uses
 * to lay out storeys and windows.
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

    const seed = buildingSeed(index);
    tint.setHex(buildingColor(building.type, seed));
    const vertexCount = geometry.attributes.position.count;
    const vertexColors = new Float32Array(vertexCount * 3);
    const facade = new Float32Array(vertexCount * 2);
    for (let i = 0; i < vertexCount; i++) {
      vertexColors[i * 3] = tint.r;
      vertexColors[i * 3 + 1] = tint.g;
      vertexColors[i * 3 + 2] = tint.b;
      facade[i * 2] = building.height;
      facade[i * 2 + 1] = seed;
    }
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(vertexColors, 3));
    geometry.setAttribute('aFacade', new THREE.Float32BufferAttribute(facade, 2));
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
