import * as THREE from 'three';
import type { GameMap } from '../world/MapData';
import { projectLatLon } from '../world/Landmarks';

/**
 * Edge haze: the world ends in fog instead of an empty snowfield.
 *
 * The OSM slice is a lat/lon box; past it there are no buildings, only cut-off
 * roads and the bare ground plane. The sleigh is walled in at that box (see
 * {@link boundaryWalls}), and everything near and beyond it fades into the
 * scene's fog colour, so the edge reads as a bank of night haze. Stars and
 * the aurora stay visible because the sky dome is unfogged.
 *
 * How: three's standard fog chunks are patched once, before any material
 * compiles. The vertex stage passes the world xz (recovered from the view
 * position, no extra matrix uniform needed) and the fragment stage raises the
 * fog factor with the distance outside the box. Every material with
 * `fog: true` that uses the standard chunks (toon, standard, basic, points,
 * sprites, onBeforeCompile variants) picks it up; custom shaders that compute
 * their own fog can call {@link EDGE_HAZE_GLSL}'s `edgeHaze(worldXZ)`.
 *
 * Coordinates: local metres, +x east, +z south.
 *
 * @module
 */

/** Axis-aligned world rectangle (m). */
export interface WorldBounds {
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

/** Haze starts this far (m) inside the edge, so the last block dims into it. */
const HAZE_INSIDE = 60;
/** ...and is solid this far (m) outside the edge. */
const HAZE_OUTSIDE = 170;
/** Boundary wall thickness (m) and height (m): taller than any glide. */
const WALL_THICKNESS = 20;
const WALL_HEIGHT = 2000;

/** The playable box: the OSM extract's lat/lon bounds in local metres. */
export function worldBounds(map: GameMap): WorldBounds {
  const [minX, minZ] = projectLatLon(map.meta, map.meta.north, map.meta.west);
  const [maxX, maxZ] = projectLatLon(map.meta, map.meta.south, map.meta.east);
  return { minX, minZ, maxX, maxZ };
}

/**
 * Four static boxes just outside the bounds (for PhysicsWorld.addStaticBoxes):
 * the sleigh bounces off the edge of the world like off a building.
 */
export function boundaryWalls(bounds: WorldBounds): { x: number; z: number; halfX: number; halfZ: number; height: number; yaw: number }[] {
  const t = WALL_THICKNESS / 2;
  const cx = (bounds.minX + bounds.maxX) / 2;
  const cz = (bounds.minZ + bounds.maxZ) / 2;
  const halfX = (bounds.maxX - bounds.minX) / 2 + WALL_THICKNESS;
  const halfZ = (bounds.maxZ - bounds.minZ) / 2 + WALL_THICKNESS;
  return [
    { x: cx, z: bounds.minZ - t, halfX, halfZ: t, height: WALL_HEIGHT, yaw: 0 },
    { x: cx, z: bounds.maxZ + t, halfX, halfZ: t, height: WALL_HEIGHT, yaw: 0 },
    { x: bounds.minX - t, z: cz, halfX: t, halfZ, height: WALL_HEIGHT, yaw: 0 },
    { x: bounds.maxX + t, z: cz, halfX: t, halfZ, height: WALL_HEIGHT, yaw: 0 },
  ];
}

/** GLSL float literal (always has a decimal point). */
const f = (value: number): string => (Number.isInteger(value) ? `${value}.0` : `${value}`);

/** `float edgeHaze(vec2 worldXZ)`: 0 well inside the bounds, 1 in the haze beyond them. Set by {@link installEdgeHaze}. */
export let EDGE_HAZE_GLSL = 'float edgeHaze(vec2 worldXZ) { return 0.0; }';

let installed = false;

/**
 * Patches three's fog shader chunks with the edge haze. Call once, before the
 * first render (materials compile lazily, so before the first frame is enough).
 *
 * @param bounds - The playable box.
 */
export function installEdgeHaze(bounds: WorldBounds): void {
  if (installed) return;
  installed = true;
  EDGE_HAZE_GLSL = /* glsl */ `
    float edgeHaze(vec2 worldXZ) {
      vec2 outside = max(vec2(${f(bounds.minX)}, ${f(bounds.minZ)}) - worldXZ, worldXZ - vec2(${f(bounds.maxX)}, ${f(bounds.maxZ)}));
      return smoothstep(${f(-HAZE_INSIDE)}, ${f(HAZE_OUTSIDE)}, max(outside.x, outside.y));
    }`;
  const chunks = THREE.ShaderChunk as unknown as Record<string, string>;
  chunks.fog_pars_vertex = '#ifdef USE_FOG\n\tvarying float vFogDepth;\n\tvarying vec2 vEdgeHazeXZ;\n#endif';
  // World xz from the view-space position: the view matrix is rigid, so its
  // inverse rotation is the transpose (cameraPosition is a built-in uniform).
  chunks.fog_vertex =
    '#ifdef USE_FOG\n\tvFogDepth = - mvPosition.z;\n\tvEdgeHazeXZ = (cameraPosition + transpose(mat3(viewMatrix)) * mvPosition.xyz).xz;\n#endif';
  chunks.fog_pars_fragment = `#ifdef USE_FOG
	uniform vec3 fogColor;
	varying float vFogDepth;
	varying vec2 vEdgeHazeXZ;
	#ifdef FOG_EXP2
		uniform float fogDensity;
	#else
		uniform float fogNear;
		uniform float fogFar;
	#endif
	${EDGE_HAZE_GLSL}
#endif`;
  chunks.fog_fragment = `#ifdef USE_FOG
	#ifdef FOG_EXP2
		float fogFactor = 1.0 - exp( - fogDensity * fogDensity * vFogDepth * vFogDepth );
	#else
		float fogFactor = smoothstep( fogNear, fogFar, vFogDepth );
	#endif
	fogFactor = max( fogFactor, edgeHaze( vEdgeHazeXZ ) );
	gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogFactor );
#endif`;
}
