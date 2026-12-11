import * as THREE from 'three';
import { getToonGradient } from '../render/ToonMaterials';
import type { GameMap, RoadSegment } from './MapData';
import { CellGrid, hash01 } from './MapSpatial';

/**
 * Ground dressing: the snowy street surface of the reference art
 * (`docs/art/cartoon-noir-reference.jpg`) — packed-snow roads with inked tyre
 * tracks and slush, raised sidewalk strips with kerb stones and slab joints,
 * lumpy plough snowbanks along the kerbs, and a snow ground with soft drifts
 * and sparkle instead of a flat white plane.
 *
 * ## What it builds (all cel-shaded `MeshToonMaterial` + small shader hooks)
 * - **Road surface** (1 mesh, replaces WorldBuilder's `createRoadMesh`): the
 *   same per-class ribbons, split at junctions, with per-vertex road-space
 *   data (`aSurface` = lateral metres, metres along the road, half width,
 *   surface kind; `aJunction` = metres beyond the junction disc at either
 *   end). The fragment shader draws two tyre ruts per worn lane that follow
 *   the road, tread hatching and an ink border on each rut (both fade out
 *   once they are sub-pixel), slush patches and fresh snow pushed to the
 *   kerbs. Junctions: higher-class streets sit 4 mm higher per rank and keep
 *   their ruts straight through (the through street); lesser streets fade to
 *   a world-space-only colour inside the disc, so equal-rank overlaps are
 *   pixel-identical and cannot z-fight visibly.
 * - **Sidewalks** (same mesh, `kind = 1`): a 2.4 m (or 1.3 m) strip along each kerb,
 *   2 cm above the road (below StreetDressing's light pools at 0.08 m so the
 *   lamp pools still show), trimmed back at junctions and dropped where it
 *   would overlap another carriageway. Kerb stones, slab joints and the kerb
 *   ink line are painted in the shader; the outer edge drifts over with snow.
 * - **Snowbanks** (chunked merged meshes): low lumpy windrows straddling the
 *   kerb (up to 0.45 m into the gutter, never the driving lane), in deterministic
 *   runs with gaps, downtown only; chunks beyond view distance are hidden.
 * - **Snow ground** (1 mesh, replaces WorldBuilder's `createGround`): warm
 *   cream snow with soft drift shading, hand-drawn drift contour strokes,
 *   wind streaks and view-dependent sparkle (kept below the bloom threshold).
 *
 * Determinism: placement uses {@link hash01} of stable ids, never
 * `Math.random`. Coordinates: local metres, +x east, +z south, ground y = 0.
 *
 * Draw cost: road + sidewalks 1 mesh, ground 1 mesh, snowbanks one mesh per
 * visible 300 m chunk within 230 m (typically 2-4 drawn, about +6 calls and
 * +40k triangles across colour + ink passes). No shadow casting.
 *
 * @module
 */

// =============================================================================
// Tuning
// =============================================================================

/** Road surface height (m). Must match WorldBuilder's ROAD_Y (pools sit at 0.08). */
const ROAD_Y = 0.05;
/** Sidewalk top (m): 2 cm above the road, still under the 0.08 m lamp-pool decals. */
const SIDEWALK_Y = 0.07;
/** Per-strip sidewalk height step (m), cycled over 4 values: separates overlapping corner squares in depth. */
const SIDEWALK_LAYER_STEP = 0.0015;
/** Sidewalk width (m): Exchange District sidewalks are ~2–3.5 m; 2.4 keeps lamps (1.2 m set-back) on it. */
const SIDEWALK_WIDTH = 2.4;
/** Narrow fallback width (m) where the full strip would touch another road. */
const SIDEWALK_NARROW_WIDTH = 1.3;
/** Classes with no sidewalks or banks: expressway decks and their ramps. */
const NO_KERB_CLASSES = new Set(['trunk', 'trunk_link', 'motorway', 'motorway_link']);
/** Junction disc margin (m) beyond the (angle-corrected) widest incident half width. */
const JUNCTION_MARGIN = 1.0;
/** Lower bound on |sin| between incident streets: acute angles grow the disc by at most 1.43x. */
const JUNCTION_MIN_SIN = 0.7;
/** Two incident directions within ~10 degrees (|sin| < 0.17) are the same street continuing. */
const COLLINEAR_SIN = 0.17;
/** Stand-in "distance to junction" (m) for strip ends that are not junctions. */
const NO_JUNCTION = 1000;
/** Clearance (m) added when testing whether a strip point lies on another road. */
const OVERLAP_PAD = 0.1;
/** Sample spacing (m) for the sidewalk/other-road overlap test (sidewalk pieces break at this resolution). */
const OVERLAP_SAMPLE_SPACING = 2;
/** Shortest sidewalk piece worth drawing (m): about three slabs. */
const SIDEWALK_MIN_PIECE = 4;
/** Spatial hash cell (m) for road-segment queries. */
const GRID_CELL = 25;

/** Snowbanks only within this distance of spawn (m): the downtown core the player drives. */
const BANK_RADIUS = 750;
/** Spacing (m) between bank cross-section rings: lumps read at ~2.5 m, fewer rings save triangles. */
const BANK_RING_SPACING = 2.6;
/** Bank run length range (m) and gap range (m): plough windrows are broken by driveways and doors. */
const BANK_RUN_MIN = 8;
const BANK_RUN_MAX = 24;
const BANK_GAP_MIN = 5;
const BANK_GAP_MAX = 16;
/** How far the bank reaches into the gutter (m) — never into the driving lane. */
const BANK_INNER_REACH = 0.45;
/** How far the bank reaches onto the sidewalk (m), up to the lamps' 1.2 m set-back. */
const BANK_OUTER_REACH = 1.15;
/** Crest height range (m): plough windrows, shin to knee height (must read from a 10 m chase cam). */
const BANK_HEIGHT_MIN = 0.45;
const BANK_HEIGHT_MAX = 0.85;
/** Keep banks this far (m) past the junction trim, so corners and turning paths stay open. */
const BANK_JUNCTION_CLEARANCE = 2.5;
/** Bank chunk edge (m) and view distance (m): banks are low, so they only matter up close. */
const BANK_CHUNK_SIZE = 300;
const BANK_VIEW_DISTANCE = 230;
/** Bank chunk visibility is re-evaluated after the player moves this far (m). */
const BANK_REFRESH_DISTANCE = 5;

/**
 * Packed-snow road tints by OSM class, warm cream-beige (reference road):
 * major streets are more trafficked, so a little darker and browner.
 */
const ROAD_TINTS: Record<string, number> = {
  motorway: 0xbdb3a3,
  trunk: 0xbdb3a3,
  primary: 0xc8bead,
  secondary: 0xcec5b5,
  tertiary: 0xd4ccbd,
  residential: 0xdad3c5,
  unclassified: 0xdad3c5,
  living_street: 0xdad3c5,
};
const DEFAULT_ROAD_TINT = 0xdad3c5;

/** Shared palette (sRGB hex; converted to linear by THREE.Color). */
const PALETTE = {
  /** Fresh snow: warm cream, never blue-white (vintage stock). */
  snow: 0xfff2de,
  /** Drift troughs: cool lavender shade, the reference's blue-grey snow shadow. */
  snowShade: 0xdcdae6,
  /** Trampled intersection snow, shared by every ribbon in a junction. */
  junction: 0xcbc1b0,
  /** Wet slush: brown-grey. */
  slush: 0xa39888,
  /** Concrete slab: mid warm grey, clearly darker than the cream road so the strip reads (reference sidewalk). */
  slab: 0xaba49a,
  /** Granite kerb stone: a step darker again, so kerb, slab and road are three distinct tones. */
  kerb: 0x8a8379,
  /** Bank plough grime near the road: dark enough that the bank foot reads against the cream road. */
  grime: 0x9a8e7c,
} as const;

/** Surface kinds written into `aSurface.w`. */
const SurfaceKind = { Road: 0, Sidewalk: 1 } as const;

// =============================================================================
// Public API
// =============================================================================

/** Construction options for {@link buildGroundDressing}. */
export interface GroundDressingOptions {
  /** Multiplier on the snowbank view distance (mobile tier uses ~0.55). */
  viewScale?: number;
}

/** Everything {@link buildGroundDressing} hands back. */
export interface GroundDressing {
  /** Root group: snow ground, road surface (+ sidewalks), snowbank chunks. */
  group: THREE.Group;
  /** Road ribbons + sidewalks (replaces WorldBuilder's road mesh). */
  roadMesh: THREE.Mesh;
  /** Snow ground plane (replaces WorldBuilder's ground mesh). */
  groundMesh: THREE.Mesh;
  /** Build statistics for diagnostics. */
  stats: { roadTriangles: number; bankTriangles: number; bankChunks: number; sidewalkMetres: number };
  /** Hides snowbank chunks beyond view distance; call once per frame with the player position. */
  update(playerPosition: THREE.Vector3): void;
  /** Frees every geometry and material this module created. */
  dispose(): void;
}

/**
 * Builds the road surface, sidewalks, snowbanks and snow ground for a map.
 *
 * @param map - The processed OSM slice.
 * @param options - Optional view-distance scaling.
 * @returns The dressing group and its runtime handles.
 */
export function buildGroundDressing(map: GameMap, options: GroundDressingOptions = {}): GroundDressing {
  const viewScale = options.viewScale ?? 1;
  const roads = map.roads.filter((road) => road.points.length >= 2).map(prepareRoad);
  const junctions = findJunctions(roads);
  const grid = new SegmentGrid(roads);
  assignOverlapLayers(roads, grid);
  const strips = splitIntoStrips(roads, junctions);

  const group = new THREE.Group();
  group.name = 'GroundDressing';

  // --- Snow ground ------------------------------------------------------------
  const groundGeometry = new THREE.PlaneGeometry(4000, 4000);
  groundGeometry.rotateX(-Math.PI / 2);
  const groundMaterial = createSnowMaterial(false);
  const groundMesh = new THREE.Mesh(groundGeometry, groundMaterial);
  groundMesh.name = 'GroundSnow';
  groundMesh.receiveShadow = true;
  group.add(groundMesh);

  // --- Road surface + sidewalks (one mesh) -------------------------------------
  const surface = new SurfaceBuilder();
  for (const strip of strips) addRoadRibbon(surface, strip);
  let sidewalkMetres = 0;
  strips.forEach((strip, stripIndex) => {
    for (const side of [1, -1] as const) {
      sidewalkMetres += addSidewalk(surface, strip, side, grid, stripIndex);
    }
  });
  const roadGeometry = surface.build();
  const roadMaterial = createRoadSurfaceMaterial();
  const roadMesh = new THREE.Mesh(roadGeometry, roadMaterial);
  roadMesh.name = 'RoadSurface';
  roadMesh.receiveShadow = true;
  group.add(roadMesh);

  // --- Snowbanks (chunked) -------------------------------------------------------
  const bankMaterial = createSnowMaterial(true);
  const [spawnX, spawnZ] = map.meta.spawn;
  const bankChunks = buildSnowbanks(strips, grid, spawnX, spawnZ, bankMaterial);
  let bankTriangles = 0;
  for (const chunk of bankChunks) {
    group.add(chunk.mesh);
    bankTriangles += (chunk.mesh.geometry.index?.count ?? 0) / 3;
  }

  const bankViewDistance = BANK_VIEW_DISTANCE * viewScale;
  const lastRefresh = new THREE.Vector2(Infinity, Infinity);

  return {
    group,
    roadMesh,
    groundMesh,
    stats: {
      roadTriangles: (roadGeometry.index?.count ?? 0) / 3,
      bankTriangles,
      bankChunks: bankChunks.length,
      sidewalkMetres: Math.round(sidewalkMetres),
    },
    update(playerPosition: THREE.Vector3): void {
      if (Math.hypot(playerPosition.x - lastRefresh.x, playerPosition.z - lastRefresh.y) < BANK_REFRESH_DISTANCE) return;
      lastRefresh.set(playerPosition.x, playerPosition.z);
      for (const chunk of bankChunks) {
        // Distance to the chunk's nearest point, so long chunks never pop in late.
        const dx = Math.max(Math.abs(playerPosition.x - chunk.centerX) - BANK_CHUNK_SIZE / 2, 0);
        const dz = Math.max(Math.abs(playerPosition.z - chunk.centerZ) - BANK_CHUNK_SIZE / 2, 0);
        chunk.mesh.visible = Math.hypot(dx, dz) < bankViewDistance;
      }
    },
    dispose(): void {
      groundGeometry.dispose();
      groundMaterial.dispose();
      roadGeometry.dispose();
      roadMaterial.dispose();
      for (const chunk of bankChunks) chunk.mesh.geometry.dispose();
      bankMaterial.dispose();
    },
  };
}

// =============================================================================
// Road topology
// =============================================================================

/** A road with derived per-vertex data. */
interface PreparedRoad {
  /** Index into the filtered road list (stable id for hashing). */
  id: number;
  halfWidth: number;
  /** Polyline vertices `[x, z]`. */
  points: [number, number][];
  /** Cumulative distance (m) at each vertex. */
  along: number[];
  /** Mitred unit normal per vertex (left of travel), `[x, z]`. */
  normals: [number, number][];
  /** sRGB tint as a linear THREE.Color. */
  tint: THREE.Color;
  /** True when this class gets sidewalks and banks. */
  kerbed: boolean;
  /** Class rank (higher = more important); the top-ranked street keeps its ruts through junctions. */
  rank: number;
  /** Tie-break layer among overlapping same-rank roads (0..OVERLAP_LAYERS-1), see {@link assignOverlapLayers}. */
  layer: number;
}

/**
 * Street hierarchy for junction priority and surface layering: a higher rank
 * is drawn {@link ROAD_LAYER_STEP} higher and keeps its tyre tracks across
 * the junction (the through street), while lesser streets fade into it.
 */
const CLASS_RANK: Record<string, number> = { motorway: 4, trunk: 4, primary: 3, secondary: 2, tertiary: 1 };
/** Height step (m) per class rank: 4 mm resolves in a 24-bit depth buffer out to ~150 m (near = 0.5 m). */
const ROAD_LAYER_STEP = 0.004;
/**
 * Same-rank roads that overlap without a shared OSM junction node (T-junctions
 * onto a way with no vertex there, bends where the next way continues) used to
 * sit at the same height and z-fight: one street's ruts and slush flashed
 * through the other. Each overlapping pair gets distinct 1 mm layers (graph
 * colouring); 3 steps stay under one rank step, so ranks never interleave.
 */
const OVERLAP_LAYERS = 4;
const OVERLAP_LAYER_STEP = 0.001;
/** Sample spacing (m) along each road when looking for overlapping roads. */
const OVERLAP_PROBE_SPACING = 2;

/** Derives cumulative distances, mitred normals and tint for one road. */
function prepareRoad(road: RoadSegment, id: number): PreparedRoad {
  const points = road.points;
  const along: number[] = [0];
  for (let i = 1; i < points.length; i++) {
    along.push(along[i - 1] + Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]));
  }
  const normals: [number, number][] = points.map((_, i) => {
    // Joint direction = average of the incoming and outgoing segments, so
    // ribbon corners mitre instead of pinching (same rule as WorldBuilder).
    const previous = points[Math.max(i - 1, 0)];
    const next = points[Math.min(i + 1, points.length - 1)];
    const dx = next[0] - previous[0];
    const dz = next[1] - previous[1];
    const length = Math.hypot(dx, dz) || 1;
    return [-dz / length, dx / length];
  });
  const baseClass = road.class.replace(/_link$/, '');
  return {
    id,
    // Same minimum as WorldBuilder: no ribbon narrower than 2 m.
    halfWidth: Math.max(road.width, 2) / 2,
    points,
    along,
    normals,
    tint: new THREE.Color(ROAD_TINTS[baseClass] ?? DEFAULT_ROAD_TINT),
    kerbed: !NO_KERB_CLASSES.has(road.class),
    rank: CLASS_RANK[baseClass] ?? 0,
    layer: 0,
  };
}

/** Node key: coordinates rounded to 10 cm (OSM shared nodes coincide exactly). */
function nodeKey(point: [number, number]): string {
  return `${Math.round(point[0] * 10)},${Math.round(point[1] * 10)}`;
}

/** One street edge leaving a node. */
interface NodeEdge { rank: number; dx: number; dz: number }

/** A junction: the disc it clears and the street edges meeting there. */
interface Junction { radius: number; edges: NodeEdge[] }

/**
 * Finds junction nodes (three or more incident street edges) and the radius
 * of the disc each one clears.
 *
 * Radius = widest incident half width / |sin| of the most acute crossing
 * (an oblique street's surface reaches further along its neighbour), plus a
 * margin. Collinear pairs (one street continuing) are ignored for the angle.
 *
 * @returns Junction per node key.
 */
function findJunctions(roads: PreparedRoad[]): Map<string, Junction> {
  interface NodeInfo { maxHalfWidth: number; edges: NodeEdge[] }
  const nodes = new Map<string, NodeInfo>();
  const addEdge = (point: [number, number], toward: [number, number], road: PreparedRoad): void => {
    const key = nodeKey(point);
    const info = nodes.get(key) ?? { maxHalfWidth: 0, edges: [] };
    info.maxHalfWidth = Math.max(info.maxHalfWidth, road.halfWidth);
    const dx = toward[0] - point[0];
    const dz = toward[1] - point[1];
    const length = Math.hypot(dx, dz) || 1;
    info.edges.push({ rank: road.rank, dx: dx / length, dz: dz / length });
    nodes.set(key, info);
  };
  for (const road of roads) {
    const p = road.points;
    for (let i = 0; i < p.length; i++) {
      if (i > 0) addEdge(p[i], p[i - 1], road);
      if (i < p.length - 1) addEdge(p[i], p[i + 1], road);
    }
  }
  const junctions = new Map<string, Junction>();
  for (const [key, info] of nodes) {
    if (info.edges.length < 3) continue;
    let minSin = 1;
    for (let a = 0; a < info.edges.length; a++) {
      for (let b = a + 1; b < info.edges.length; b++) {
        const sin = Math.abs(cross(info.edges[a], info.edges[b]));
        if (sin > COLLINEAR_SIN) minSin = Math.min(minSin, sin);
      }
    }
    junctions.set(key, {
      radius: info.maxHalfWidth / Math.max(minSin, JUNCTION_MIN_SIN) + JUNCTION_MARGIN,
      edges: info.edges,
    });
  }
  return junctions;
}

/** 2D cross product (z-up convention) of two unit directions: sin of the angle between them. */
function cross(a: { dx: number; dz: number }, b: { dx: number; dz: number }): number {
  return a.dx * b.dz - a.dz * b.dx;
}

/**
 * True when a street leaving a junction along (dx, dz) with `rank` outranks
 * every street that crosses it there. Edges collinear with it (its own edge
 * and its continuation on the far side) are ignored: they meet end-to-end
 * and never overlap.
 */
function dominates(junction: Junction, rank: number, dx: number, dz: number): boolean {
  const own = { dx, dz };
  for (const edge of junction.edges) {
    if (Math.abs(cross(edge, own)) < COLLINEAR_SIN) continue;
    if (edge.rank >= rank) return false;
  }
  return true;
}

/** A run of a road between junctions (or road ends). */
interface Strip {
  road: PreparedRoad;
  /** First and last vertex index (inclusive). */
  first: number;
  last: number;
  /** Junction disc radius at the start / end, or -1 when the end is not a junction. */
  startRadius: number;
  endRadius: number;
  /** True when this street outranks every crossing street at that end (keeps its ruts). */
  startDominant: boolean;
  endDominant: boolean;
}

/** Splits every road at its interior junction vertices. */
function splitIntoStrips(roads: PreparedRoad[], junctions: Map<string, Junction>): Strip[] {
  const strips: Strip[] = [];
  /** Junction info for an end vertex, with the strip's direction away from it. */
  const endInfo = (road: PreparedRoad, at: number, toward: number): [number, boolean] => {
    const junction = junctions.get(nodeKey(road.points[at]));
    if (!junction) return [-1, false];
    const dx = road.points[toward][0] - road.points[at][0];
    const dz = road.points[toward][1] - road.points[at][1];
    const length = Math.hypot(dx, dz) || 1;
    return [junction.radius, dominates(junction, road.rank, dx / length, dz / length)];
  };
  for (const road of roads) {
    const p = road.points;
    let first = 0;
    for (let i = 1; i < p.length; i++) {
      if (!junctions.has(nodeKey(p[i])) && i < p.length - 1) continue;
      const [startRadius, startDominant] = endInfo(road, first, first + 1);
      const [endRadius, endDominant] = endInfo(road, i, i - 1);
      strips.push({ road, first, last: i, startRadius, endRadius, startDominant, endDominant });
      first = i;
    }
  }
  return strips;
}

/** A point on a road at a given distance, with the local unit normal. */
interface RoadSample { x: number; z: number; nx: number; nz: number }

/**
 * Samples a road at distance `s` (clamped to the polyline). The normal is the
 * segment perpendicular, or the mitred joint normal when `s` hits a vertex.
 */
function sampleRoad(road: PreparedRoad, s: number, out: RoadSample): RoadSample {
  const along = road.along;
  const p = road.points;
  const clamped = Math.min(Math.max(s, 0), along[along.length - 1]);
  let i = 1;
  while (i < along.length - 1 && along[i] < clamped) i++;
  const length = along[i] - along[i - 1] || 1;
  const t = (clamped - along[i - 1]) / length;
  out.x = p[i - 1][0] + (p[i][0] - p[i - 1][0]) * t;
  out.z = p[i - 1][1] + (p[i][1] - p[i - 1][1]) * t;
  if (t < 1e-4) {
    [out.nx, out.nz] = road.normals[i - 1];
  } else if (t > 1 - 1e-4) {
    [out.nx, out.nz] = road.normals[i];
  } else {
    out.nx = -(p[i][1] - p[i - 1][1]) / length;
    out.nz = (p[i][0] - p[i - 1][0]) / length;
  }
  return out;
}

/** Spatial hash of every road segment, for "is this point on another road?" queries. */
class SegmentGrid {
  private readonly grid = new CellGrid<{ road: number; ax: number; az: number; bx: number; bz: number; halfWidth: number }>(GRID_CELL);

  constructor(roads: PreparedRoad[]) {
    for (const road of roads) {
      const p = road.points;
      for (let i = 1; i < p.length; i++) {
        const [ax, az] = p[i - 1];
        const [bx, bz] = p[i];
        const entry = { road: road.id, ax, az, bx, bz, halfWidth: road.halfWidth };
        const reach = road.halfWidth + OVERLAP_PAD;
        this.grid.insertBox(Math.min(ax, bx) - reach, Math.min(az, bz) - reach, Math.max(ax, bx) + reach, Math.max(az, bz) + reach, entry);
      }
    }
  }

  /** True when (x, z) lies on the surface of any road other than `exceptRoad`. */
  onOtherRoad(x: number, z: number, exceptRoad: number): boolean {
    const list = this.grid.cellOf(x, z);
    if (!list) return false;
    for (const s of list) {
      if (s.road === exceptRoad) continue;
      const dx = s.bx - s.ax;
      const dz = s.bz - s.az;
      const lengthSq = dx * dx + dz * dz || 1;
      const t = Math.min(Math.max(((x - s.ax) * dx + (z - s.az) * dz) / lengthSq, 0), 1);
      const ex = s.ax + dx * t - x;
      const ez = s.az + dz * t - z;
      const reach = s.halfWidth + OVERLAP_PAD;
      if (ex * ex + ez * ez < reach * reach) return true;
    }
    return false;
  }

  /** Adds to `out` every road other than `exceptRoad` whose surface covers (x, z). */
  roadsAt(x: number, z: number, exceptRoad: number, out: Set<number>): void {
    const list = this.grid.cellOf(x, z);
    if (!list) return;
    for (const s of list) {
      if (s.road === exceptRoad || out.has(s.road)) continue;
      const dx = s.bx - s.ax;
      const dz = s.bz - s.az;
      const lengthSq = dx * dx + dz * dz || 1;
      const t = Math.min(Math.max(((x - s.ax) * dx + (z - s.az) * dz) / lengthSq, 0), 1);
      const ex = s.ax + dx * t - x;
      const ez = s.az + dz * t - z;
      if (ex * ex + ez * ez < s.halfWidth * s.halfWidth) out.add(s.road);
    }
  }
}

/**
 * Gives every road a {@link PreparedRoad.layer} so that no two overlapping
 * roads of the same rank share a height. Overlaps are found by sampling each
 * ribbon's centre line and both edges every {@link OVERLAP_PROBE_SPACING} m;
 * then a greedy colouring in id order (deterministic) picks the lowest layer
 * no already-coloured neighbour uses. Different ranks are already separated
 * by {@link ROAD_LAYER_STEP}.
 */
function assignOverlapLayers(roads: PreparedRoad[], grid: SegmentGrid): void {
  const sample: RoadSample = { x: 0, z: 0, nx: 0, nz: 0 };
  const touching = new Set<number>();
  for (const road of roads) {
    touching.clear();
    const length = road.along[road.along.length - 1];
    const count = Math.max(1, Math.ceil(length / OVERLAP_PROBE_SPACING));
    for (let k = 0; k <= count; k++) {
      const p = sampleRoad(road, (length * k) / count, sample);
      for (const reach of [0, road.halfWidth * 0.95, -road.halfWidth * 0.95]) {
        grid.roadsAt(p.x + p.nx * reach, p.z + p.nz * reach, road.id, touching);
      }
    }
    const used = new Set<number>();
    for (const other of touching) {
      const neighbour = roads[other];
      if (other < road.id && neighbour.rank === road.rank) used.add(neighbour.layer);
    }
    let layer = 0;
    while (used.has(layer) && layer < OVERLAP_LAYERS - 1) layer++;
    road.layer = layer;
  }
}

// =============================================================================
// Road + sidewalk geometry
// =============================================================================

/** Accumulates the merged road/sidewalk mesh. */
class SurfaceBuilder {
  readonly positions: number[] = [];
  readonly colors: number[] = [];
  /** lateral (m), along (m), half width (m) or sidewalk width, kind. */
  readonly surface: number[] = [];
  /** Metres beyond the start / end junction disc: (colour + kerb snow) xy, (ruts) zw. */
  readonly junction: number[] = [];
  readonly indices: number[] = [];

  /** Appends one vertex and returns its index. */
  vertex(x: number, y: number, z: number, color: THREE.Color, s: [number, number, number, number], j: JunctionDistances): number {
    this.positions.push(x, y, z);
    this.colors.push(color.r, color.g, color.b);
    this.surface.push(...s);
    this.junction.push(...j);
    return this.positions.length / 3 - 1;
  }

  /**
   * Appends the quad (a0, a1) -> (b0, b1) where a/b are consecutive
   * stations, choosing the winding so the face points up (+y).
   */
  quad(a0: number, a1: number, b0: number, b1: number): void {
    const P = this.positions;
    // Up-facing test on triangle (a0, b0, a1): y of (b0 - a0) x (a1 - a0).
    const ux = P[b0 * 3] - P[a0 * 3];
    const uz = P[b0 * 3 + 2] - P[a0 * 3 + 2];
    const vx = P[a1 * 3] - P[a0 * 3];
    const vz = P[a1 * 3 + 2] - P[a0 * 3 + 2];
    const up = uz * vx - ux * vz > 0;
    if (up) this.indices.push(a0, b0, a1, a1, b0, b1);
    else this.indices.push(a0, a1, b0, a1, b1, b0);
  }

  /** Bakes the accumulated arrays into an indexed geometry with up normals. */
  build(): THREE.BufferGeometry {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(this.colors, 3));
    geometry.setAttribute('aSurface', new THREE.Float32BufferAttribute(this.surface, 4));
    geometry.setAttribute('aJunction', new THREE.Float32BufferAttribute(this.junction, 4));
    const normals = new Float32Array(this.positions.length);
    for (let i = 1; i < normals.length; i += 3) normals[i] = 1; // flat streets: straight up
    geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    geometry.setIndex(this.indices);
    geometry.computeBoundingSphere();
    return geometry;
  }
}

/**
 * Per-vertex junction distances (m beyond the disc): `[start, end]` for the
 * junction colour and kerb snow, then `[start, end]` again for the ruts,
 * where an end the street dominates reads as "no junction" so its tracks
 * run straight through.
 */
type JunctionDistances = [number, number, number, number];

/** Junction distances at road distance `s` within a strip. */
function junctionDistances(strip: Strip, s: number): JunctionDistances {
  const along = strip.road.along;
  const start = strip.startRadius < 0 ? NO_JUNCTION : s - along[strip.first] - strip.startRadius;
  const end = strip.endRadius < 0 ? NO_JUNCTION : along[strip.last] - s - strip.endRadius;
  return [start, end, strip.startDominant ? NO_JUNCTION : start, strip.endDominant ? NO_JUNCTION : end];
}

/** Junction distances for surfaces that never meet a junction (sidewalks). */
const NO_JUNCTIONS: JunctionDistances = [NO_JUNCTION, NO_JUNCTION, NO_JUNCTION, NO_JUNCTION];

/** Adds one strip's carriageway ribbon. */
function addRoadRibbon(builder: SurfaceBuilder, strip: Strip): void {
  const road = strip.road;
  const hw = road.halfWidth;
  let previous: [number, number] | null = null;
  for (let i = strip.first; i <= strip.last; i++) {
    const [x, z] = road.points[i];
    const [nx, nz] = road.normals[i];
    const s = road.along[i];
    const j = junctionDistances(strip, s);
    const y = ROAD_Y + road.rank * ROAD_LAYER_STEP + road.layer * OVERLAP_LAYER_STEP;
    const left = builder.vertex(x + nx * hw, y, z + nz * hw, road.tint, [hw, s, hw, SurfaceKind.Road], j);
    const right = builder.vertex(x - nx * hw, y, z - nz * hw, road.tint, [-hw, s, hw, SurfaceKind.Road], j);
    if (previous) builder.quad(previous[0], previous[1], left, right);
    previous = [left, right];
  }
}

/** Road-distance range of a strip after trimming `extra` metres past each junction disc. */
function trimmedRange(strip: Strip, extra: number): [number, number] {
  const along = strip.road.along;
  const s0 = along[strip.first] + (strip.startRadius < 0 ? 0 : strip.startRadius + extra);
  const s1 = along[strip.last] - (strip.endRadius < 0 ? 0 : strip.endRadius + extra);
  return [s0, s1];
}

/** Station distances: the range ends plus every polyline vertex strictly inside. */
function stationsBetween(road: PreparedRoad, s0: number, s1: number): number[] {
  const stations = [s0];
  for (const s of road.along) if (s > s0 + 0.05 && s < s1 - 0.05) stations.push(s);
  stations.push(s1);
  return stations;
}

const scratchSample: RoadSample = { x: 0, z: 0, nx: 0, nz: 0 };

/**
 * Adds sidewalk pieces on one side of a road strip wherever they fit.
 *
 * The strip is sampled every {@link OVERLAP_SAMPLE_SPACING} m; a sample is
 * usable when the sidewalk's middle and outer edge both clear every other
 * carriageway (T-junctions without a shared OSM node, bends where the next
 * way continues, narrow medians). Contiguous usable samples form a piece;
 * a piece is full width if every sample allows it, otherwise narrow.
 *
 * @returns Sidewalk length added (m), for stats.
 */
function addSidewalk(builder: SurfaceBuilder, strip: Strip, side: 1 | -1, grid: SegmentGrid, stripIndex: number): number {
  const road = strip.road;
  if (!road.kerbed) return 0;
  const [s0, s1] = trimmedRange(strip, 0);
  if (s1 - s0 < SIDEWALK_MIN_PIECE) return 0;

  const clear = (s: number, width: number): boolean => {
    const p = sampleRoad(road, s, scratchSample);
    for (const reach of [road.halfWidth + width * 0.5, road.halfWidth + width]) {
      if (grid.onOtherRoad(p.x + p.nx * side * reach, p.z + p.nz * side * reach, road.id)) return false;
    }
    return true;
  };

  const count = Math.max(1, Math.ceil((s1 - s0) / OVERLAP_SAMPLE_SPACING));
  const step = (s1 - s0) / count;
  let added = 0;
  let pieceStart = -1;
  let pieceFull = true;
  const flush = (pieceEnd: number): void => {
    if (pieceStart >= 0 && pieceEnd - pieceStart >= SIDEWALK_MIN_PIECE) {
      emitSidewalkPiece(builder, road, side, pieceStart, pieceEnd, pieceFull ? SIDEWALK_WIDTH : SIDEWALK_NARROW_WIDTH, stripIndex);
      added += pieceEnd - pieceStart;
    }
    pieceStart = -1;
    pieceFull = true;
  };
  for (let k = 0; k <= count; k++) {
    const s = s0 + step * k;
    const full = clear(s, SIDEWALK_WIDTH);
    if (full || clear(s, SIDEWALK_NARROW_WIDTH)) {
      if (pieceStart < 0) pieceStart = s;
      pieceFull &&= full;
      if (k === count) flush(s);
    } else {
      // Stop the piece at the last good sample.
      flush(s - step);
    }
  }
  return added;
}

/** Emits one flat sidewalk piece from road distance `from` to `to`. */
function emitSidewalkPiece(
  builder: SurfaceBuilder,
  road: PreparedRoad,
  side: 1 | -1,
  from: number,
  to: number,
  width: number,
  stripIndex: number,
): void {
  const y = SIDEWALK_Y + SIDEWALK_LAYER_STEP * (stripIndex % 4) * (side > 0 ? 1 : 0.5);
  const hw = road.halfWidth;
  const color = road.tint; // unused by the sidewalk shader branch, kept for a uniform layout
  let previous: [number, number] | null = null;
  for (const s of stationsBetween(road, from, to)) {
    const p = sampleRoad(road, s, scratchSample);
    const nx = p.nx * side;
    const nz = p.nz * side;
    // aSurface.x = metres from the kerb; aSurface.z = this piece's width.
    const inner = builder.vertex(p.x + nx * hw, y, p.z + nz * hw, color, [0, s, width, SurfaceKind.Sidewalk], NO_JUNCTIONS);
    const outer = builder.vertex(p.x + nx * (hw + width), y, p.z + nz * (hw + width), color, [width, s, width, SurfaceKind.Sidewalk], NO_JUNCTIONS);
    if (previous) builder.quad(previous[0], previous[1], inner, outer);
    previous = [inner, outer];
  }
}

// =============================================================================
// Snowbanks
// =============================================================================

/** One chunk of merged snowbank geometry. */
interface BankChunk {
  mesh: THREE.Mesh;
  centerX: number;
  centerZ: number;
}

/** Per-chunk accumulation arrays. */
interface BankAccumulator { positions: number[]; colors: number[]; indices: number[]; sumX: number; sumZ: number; runs: number }

/**
 * Lays lumpy plough windrows along the kerbs of downtown strips and merges
 * them into one mesh per chunk.
 *
 * Cross-section (5 vertices, gutter to sidewalk): gutter foot on the road,
 * inner shoulder, crest, outer shoulder, sidewalk foot. Each ring gets its
 * own hashed crest height, width and lateral wobble; smooth vertex normals
 * turn that into soft lumps that cel-shade into 2–3 bands and only take ink
 * at their silhouettes.
 */
function buildSnowbanks(strips: Strip[], grid: SegmentGrid, spawnX: number, spawnZ: number, material: THREE.Material): BankChunk[] {
  const chunks = new Map<string, BankAccumulator>();
  // Vertex colours are relative to white: the snow shader multiplies its own
  // cream/lavender drift tone on top, so these only add grime and shade.
  const snow = new THREE.Color(1, 1, 1);
  const grime = new THREE.Color(PALETTE.grime);
  const shade = new THREE.Color(PALETTE.snowShade);
  const ringColor = new THREE.Color();
  const sample: RoadSample = { x: 0, z: 0, nx: 0, nz: 0 };

  strips.forEach((strip, stripIndex) => {
    const road = strip.road;
    if (!road.kerbed) return;
    const [s0, s1] = trimmedRange(strip, BANK_JUNCTION_CLEARANCE);
    if (s1 - s0 < BANK_RUN_MIN) return;
    const mid = sampleRoad(road, (s0 + s1) / 2, sample);
    if (Math.hypot(mid.x - spawnX, mid.z - spawnZ) > BANK_RADIUS + (s1 - s0) / 2) return;

    for (const side of [1, -1] as const) {
      const sideId = side > 0 ? 1 : 2;
      // Runs and gaps alternate from a hashed starting gap.
      let cursor = s0 + hash01(stripIndex, sideId, 1) * BANK_GAP_MAX;
      for (let run = 0; cursor < s1 - BANK_RUN_MIN; run++) {
        const length = BANK_RUN_MIN + hash01(stripIndex, sideId * 100 + run, 2) * (BANK_RUN_MAX - BANK_RUN_MIN);
        const end = Math.min(cursor + length, s1);
        addBankRun(road, side, cursor, end, stripIndex * 4 + sideId, run);
        cursor = end + BANK_GAP_MIN + hash01(stripIndex, sideId * 100 + run, 3) * (BANK_GAP_MAX - BANK_GAP_MIN);
      }
    }
  });

  /** Emits one windrow from road distance `from` to `to` on `side`. */
  function addBankRun(road: PreparedRoad, side: 1 | -1, from: number, to: number, seedA: number, seedB: number): void {
    const rings = Math.max(3, Math.round((to - from) / BANK_RING_SPACING) + 1);
    // Collect ring samples first so a run touching another road is dropped whole.
    const ringData: RoadSample[] = [];
    for (let r = 0; r < rings; r++) {
      const p = sampleRoad(road, from + ((to - from) * r) / (rings - 1), sample);
      const nx = p.nx * side;
      const nz = p.nz * side;
      const outerX = p.x + nx * (road.halfWidth + BANK_OUTER_REACH);
      const outerZ = p.z + nz * (road.halfWidth + BANK_OUTER_REACH);
      if (grid.onOtherRoad(outerX, outerZ, road.id)) return;
      ringData.push({ x: p.x, z: p.z, nx, nz });
    }
    const first = ringData[0];
    const key = `${Math.floor(first.x / BANK_CHUNK_SIZE)},${Math.floor(first.z / BANK_CHUNK_SIZE)}`;
    const acc = chunks.get(key) ?? { positions: [], colors: [], indices: [], sumX: 0, sumZ: 0, runs: 0 };
    chunks.set(key, acc);
    acc.sumX += first.x;
    acc.sumZ += first.z;
    acc.runs += 1;

    const base = acc.positions.length / 3;
    const hw = road.halfWidth;
    ringData.forEach((ring, r) => {
      // Taper: both run ends shrink to a sliver, so no end caps are needed.
      const t = Math.min(r, rings - 1 - r);
      const taper = t === 0 ? 0.12 : t === 1 ? 0.65 : 1;
      const h1 = hash01(seedA, seedB * 64 + r, 4);
      const h2 = hash01(seedA, seedB * 64 + r, 5);
      const h3 = hash01(seedA, seedB * 64 + r, 6);
      // Alternate crests and saddles (every other ring dips to ~55 %), so the
      // inked silhouette reads as a row of shovelled lumps, not an extrusion.
      const lump = r % 2 === 0 ? 1 : 0.5 + 0.15 * h2;
      const height = (BANK_HEIGHT_MIN + h1 * (BANK_HEIGHT_MAX - BANK_HEIGHT_MIN)) * taper * lump;
      const inner = BANK_INNER_REACH * (0.6 + 0.4 * h2) * Math.max(taper, 0.4);
      const outer = BANK_OUTER_REACH * (0.7 + 0.3 * h3) * Math.max(taper, 0.4);
      // Crest wanders across the kerb line (+-12 cm) so the bank looks shovelled, not extruded.
      const crest = (h2 - 0.5) * 0.24 + 0.1;
      // [lateral offset from the kerb, height] for the five profile vertices.
      const profile: [number, number][] = [
        [-inner, ROAD_Y - 0.02],
        [crest - (crest + inner) * 0.55, height * 0.72],
        [crest, height],
        [crest + (outer - crest) * 0.5, height * 0.7],
        [outer, SIDEWALK_Y - 0.02],
      ];
      profile.forEach(([lateral, y], v) => {
        acc.positions.push(ring.x + ring.nx * (hw + lateral), y, ring.z + ring.nz * (hw + lateral));
        // Grime at the gutter foot, cool shade on the far side, cream crest.
        ringColor.copy(snow);
        if (v === 0) ringColor.lerp(grime, 0.75);
        else if (v === 1) ringColor.lerp(grime, 0.25);
        else if (v === 4) ringColor.lerp(shade, 0.3);
        ringColor.multiplyScalar(0.97 + 0.05 * h3);
        acc.colors.push(ringColor.r, ringColor.g, ringColor.b);
      });
    });
    // Quads between consecutive rings; winding picked so faces point outward/up.
    const pushTri = (i0: number, i1: number, i2: number): void => {
      const P = acc.positions;
      const ax = P[i1 * 3] - P[i0 * 3];
      const az = P[i1 * 3 + 2] - P[i0 * 3 + 2];
      const bx = P[i2 * 3] - P[i0 * 3];
      const bz = P[i2 * 3 + 2] - P[i0 * 3 + 2];
      // y of the face normal (a x b) must be positive: bank surfaces all face the sky.
      const ny = az * bx - ax * bz;
      if (ny >= 0) acc.indices.push(i0, i1, i2);
      else acc.indices.push(i0, i2, i1);
    };
    for (let r = 0; r < rings - 1; r++) {
      for (let v = 0; v < 4; v++) {
        const a = base + r * 5 + v;
        const b = a + 5;
        pushTri(a, b, a + 1);
        pushTri(a + 1, b, b + 1);
      }
    }
  }

  const result: BankChunk[] = [];
  for (const [key, acc] of chunks) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(acc.positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(acc.colors, 3));
    geometry.setIndex(acc.indices);
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = `SnowBanks(${key})`;
    mesh.receiveShadow = true;
    result.push({ mesh, centerX: acc.sumX / acc.runs, centerZ: acc.sumZ / acc.runs });
  }
  return result;
}

// =============================================================================
// Materials
// =============================================================================

/**
 * GLSL helpers shared by the road and snow shaders: integer-free hash, value
 * noise and a two-octave fbm, all in world metres. Hash after Dave Hoskins
 * ("Hash without Sine"): stable across GPUs, no trig precision loss.
 */
const NOISE_GLSL = /* glsl */ `
  float gdHash(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }
  // Smooth value noise in [0, 1].
  float gdNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(gdHash(i), gdHash(i + vec2(1.0, 0.0)), u.x),
               mix(gdHash(i + vec2(0.0, 1.0)), gdHash(i + vec2(1.0, 1.0)), u.x), u.y);
  }
  // Two octaves (lacunarity ~2, gain ~0.6), offset to decorrelate.
  float gdFbm(vec2 p) {
    return gdNoise(p) * 0.62 + gdNoise(p * 2.03 + 17.1) * 0.38;
  }
`;

/** Vertex hook shared by both materials: world position for the noise fields. */
function injectWorldVarying(shader: THREE.WebGLProgramParametersWithUniforms, extraDecl: string, extraBody: string): void {
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', `#include <common>\nvarying vec3 vGdWorld;\n${extraDecl}`)
    .replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>\nvGdWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;\n${extraBody}`,
    );
}

/** Creates a THREE.Color uniform from an sRGB hex. */
function colorUniform(hex: number): THREE.IUniform<THREE.Color> {
  return { value: new THREE.Color(hex) };
}

/**
 * Road + sidewalk material: cel-shaded toon base, with the street surface
 * painted procedurally in road space (see module docs).
 */
function createRoadSurfaceMaterial(): THREE.MeshToonMaterial {
  const material = new THREE.MeshToonMaterial({
    vertexColors: true,
    gradientMap: getToonGradient(),
    // Matches the old ribbons: robust to any winding the mitres produce.
    side: THREE.DoubleSide,
  });
  material.name = 'GroundDressing.road';
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, {
      uGdSnow: colorUniform(PALETTE.snow),
      uGdJunction: colorUniform(PALETTE.junction),
      uGdSlush: colorUniform(PALETTE.slush),
      uGdSlab: colorUniform(PALETTE.slab),
      uGdKerb: colorUniform(PALETTE.kerb),
    });
    injectWorldVarying(
      shader,
      'attribute vec4 aSurface;\nattribute vec4 aJunction;\nvarying vec4 vGdSurface;\nvarying vec4 vGdJunction;',
      'vGdSurface = aSurface;\nvGdJunction = aJunction;',
    );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${ROAD_FRAGMENT_DECL}`)
      .replace('#include <color_fragment>', `#include <color_fragment>\n${ROAD_FRAGMENT_BODY}`);
  };
  material.customProgramCacheKey = () => 'GroundDressing.road.v2';
  return material;
}

/** Declarations for the road fragment shader (uniforms, varyings, helpers). */
const ROAD_FRAGMENT_DECL = /* glsl */ `
  varying vec3 vGdWorld;
  varying vec4 vGdSurface;   // lateral m, along m, half width (road) / width (sidewalk), kind
  varying vec4 vGdJunction;  // m beyond the start / end junction disc: xy colour + kerb snow, zw ruts
  uniform vec3 uGdSnow;
  uniform vec3 uGdJunction;
  uniform vec3 uGdSlush;
  uniform vec3 uGdSlab;
  uniform vec3 uGdKerb;
  ${NOISE_GLSL}

  // Wheel track (m): a car's tyres sit ~0.85 m either side of the lane centre.
  const float GD_TRACK_HALF = 0.85;
  // Rut half width (m): a ~50 cm compacted band per tyre, wide enough to
  // stay 3+ px across ~40 m ahead of the chase camera.
  const float GD_RUT_HALF = 0.25;
  // Worn-track spacing (m): one pair of ruts per ~4.5 m of carriageway, so a
  // 6-7.5 m side street gets the reference's single central pair and a
  // 10 m carriageway two pairs (traffic keeps to the worn tracks).
  const float GD_LANE = 4.5;

  /** 1 on a thin line at distance 0, anti-aliased to ~1 px using the pixel footprint. */
  float gdLine(float dist, float halfWidth, float px) {
    float w = max(halfWidth, px * 0.5);
    // Lines thinner than a pixel fade instead of aliasing.
    float coverage = clamp(halfWidth / max(px * 0.5, 1e-4), 0.0, 1.0);
    return (1.0 - smoothstep(w - px * 0.5, w + px * 0.5, dist)) * coverage;
  }

  /** Packed-snow carriageway with ruts, slush and kerb snow (linear colour). */
  // px = metres per pixel across (x) and along (y) the street: anisotropic,
  // because at the chase camera's grazing angle 'along' is ~10x coarser.
  vec3 gdRoad(vec3 tint, float lateral, float along, float halfWidth, vec2 wp, vec2 px) {
    // 1 inside a junction disc, fading to 0 over 6 m beyond it. Ruts use a
    // second pair that ignores junctions this street dominates (through street).
    float junction = 1.0 - smoothstep(0.0, 6.0, min(vGdJunction.x, vGdJunction.y));
    float junctionRut = 1.0 - smoothstep(0.0, 6.0, min(vGdJunction.z, vGdJunction.w));

    // 1. Packed-snow mottling (world space, so junction overlaps match).
    float mottle = gdFbm(wp * 0.45);
    vec3 col = mix(tint, uGdJunction, junction) * (0.93 + 0.12 * mottle);

    // 2. Tyre ruts: lane-local x, two tracks per lane, gently meandering.
    float lanes = max(1.0, floor(2.0 * halfWidth / GD_LANE + 0.25));
    float laneW = 2.0 * halfWidth / lanes;
    float local = lateral + halfWidth;
    float lane = clamp(floor(local / laneW), 0.0, lanes - 1.0);
    float x = local - (lane + 0.5) * laneW;
    // +-0.4 m wander over ~20 m, independent per lane: drivers never hold a perfect line.
    float wobble = (gdNoise(vec2(along * 0.05, lane * 7.13)) - 0.5) * 0.8;
    float d = abs(abs(x - wobble) - GD_TRACK_HALF);           // m from the rut centre line
    float rut = 1.0 - smoothstep(GD_RUT_HALF - px.x, GD_RUT_HALF + px.x, d);
    // Ruts fade a little along the street (80-100 %) so they never look
    // stencilled, but stay continuous enough to read as the lane; never
    // inside junctions.
    float presence = mix(0.8, 1.0, smoothstep(0.3, 0.6, gdNoise(vec2(along * 0.025, lane * 3.31 + 11.0))));
    presence *= 1.0 - junctionRut;
    // Tread chevrons: diagonal bands every 0.4 m, only while > ~3 px apart.
    float treadPhase = fract(along * 2.5 + d * 2.0);
    float tread = smoothstep(0.05, 0.15, treadPhase) * (1.0 - smoothstep(0.35, 0.45, treadPhase));
    float treadVisible = 1.0 - smoothstep(0.05, 0.14, px.y);
    // Rut floor: compacted, dirty snow, most of the way to the slush
    // brown-grey and a further ~16 % down (playtest round 5: ruts were too
    // subtle to read); the ink borders below carry the read at distance.
    vec3 rutFloor = col * mix(vec3(1.0), uGdSlush / max(uGdJunction, vec3(1e-3)), 0.85) * (0.84 - 0.14 * tread * treadVisible);
    col = mix(col, rutFloor, presence * rut);
    // Ink border on each rut edge (cartoon tyre track outline). The line is
    // 6 cm wide and its floor of 1.5 px keeps it alive (as a thinner, lighter
    // stroke) out to ~60 m instead of vanishing past ~15 m.
    float border = gdLine(abs(d - GD_RUT_HALF), 0.03, px.x);
    col = mix(col, col * 0.3, border * presence * 0.85 * (1.0 - smoothstep(0.08, 0.22, px.x)));

    // 3. Slush patches: thresholded fbm, wetter in junctions, with a darker rim.
    float slushNoise = gdFbm(wp * 0.11 + 3.7);
    float slushCut = mix(0.68, 0.58, junction);
    float slush = smoothstep(slushCut, slushCut + 0.035, slushNoise);
    col = mix(col, uGdSlush * (0.9 + 0.2 * mottle), slush * 0.8);
    // Rim: a narrow band of the noise field just outside the patch edge.
    float rim = 1.0 - smoothstep(0.0, 0.012, abs(slushNoise - slushCut));
    col *= 1.0 - 0.15 * rim * (1.0 - smoothstep(0.04, 0.12, px.x));

    // 4. Fresh snow pushed to the kerbs: a noisy 0.5-1.4 m band, off in junctions.
    float edgeDist = halfWidth - abs(lateral);
    float edgeW = 0.5 + 0.9 * gdNoise(wp * 0.4);
    float edgeSnow = (1.0 - smoothstep(edgeW * 0.35, edgeW, edgeDist)) * (1.0 - junction);
    col = mix(col, uGdSnow, edgeSnow);

    // 5. Gutter: a dark wet slush line right against the kerb face (its
    // shadow, in cartoon terms), so the road edge reads at speed. ~25 cm,
    // widened to at least ~2 px so it survives distance; off in junctions.
    float gutterW = max(0.25, px.x * 2.0);
    float gutter = (1.0 - smoothstep(gutterW * 0.4, gutterW, edgeDist)) * (1.0 - junction);
    return mix(col, uGdSlush * 0.42, gutter * 0.9);
  }

  /** Sidewalk: kerb stones, slab joints, snow drifting over the outer edge. */
  vec3 gdSidewalk(float fromKerb, float along, float width, vec2 wp, vec2 px) {
    // Each 1.5 m slab gets its own +-5 % tone, so the paving reads as slabs
    // even where the joints are sub-pixel.
    float slabTone = 0.95 + 0.1 * gdHash(vec2(floor(along / 1.5), 7.0 + floor(fromKerb / 1.2)));
    vec3 col = uGdSlab * (0.92 + 0.1 * gdFbm(wp * 0.8)) * slabTone;
    // Granite kerb band (0.3 m), stones 1.2 m long: darker than the slabs.
    float kerb = 1.0 - smoothstep(0.3 - px.x, 0.3 + px.x, fromKerb);
    col = mix(col, uGdKerb * (0.92 + 0.12 * gdHash(vec2(floor(along / 1.2), 3.0))), kerb);
    float detail = 1.0 - smoothstep(0.1, 0.3, px.y);
    // Joints: kerb stones every 1.2 m, slabs every 1.5 m, one seam at the kerb back.
    float kerbJoint = gdLine(abs(fract(along / 1.2 + 0.5) - 0.5) * 1.2, 0.02, px.y) * kerb;
    float slabJoint = gdLine(abs(fract(along / 1.5 + 0.5) - 0.5) * 1.5, 0.018, px.y) * (1.0 - kerb);
    float seam = gdLine(abs(fromKerb - 0.3), 0.025, px.x);
    col *= 1.0 - 0.5 * max(max(kerbJoint, slabJoint) * detail, seam);
    // Kerb ink line: the reference's drawn kerb edge, visible at any distance
    // (at least ~1.5 px wide, like the post-pass outlines).
    float kerbInk = gdLine(fromKerb, max(0.06, px.x * 0.75), px.x);
    col = mix(col, uGdSlush * 0.15, kerbInk * 0.9);
    // Snow cover on the outer edge only (the shovelled path stays bare),
    // with a noisy, lobed front.
    float cover = smoothstep(0.62, 0.8, fromKerb / max(width, 0.1) + (gdFbm(wp * 0.5) - 0.5) * 0.5);
    return mix(col, uGdSnow * (0.96 + 0.06 * gdNoise(wp * 2.0)), cover);
  }
`;

/** Road fragment body: runs after <color_fragment> (diffuseColor already holds the vertex tint). */
const ROAD_FRAGMENT_BODY = /* glsl */ `
  {
    vec2 gdWp = vGdWorld.xz;
    // Metres per pixel across / along the street: drives anti-aliasing and
    // the fade-out of fine detail.
    vec2 gdPx = max(vec2(fwidth(vGdSurface.x), fwidth(vGdSurface.y)), vec2(1e-4));
    if (vGdSurface.w < 0.5) {
      diffuseColor.rgb = gdRoad(diffuseColor.rgb, vGdSurface.x, vGdSurface.y, vGdSurface.z, gdWp, gdPx);
    } else {
      diffuseColor.rgb = gdSidewalk(vGdSurface.x, vGdSurface.y, vGdSurface.z, gdWp, gdPx);
    }
    diffuseColor.rgb = max(diffuseColor.rgb, 0.0);
  }
`;

/**
 * Snow material for the ground (and, with vertex colours, the banks):
 * soft drift shading between warm cream and cool lavender, faint wind
 * streaks, and view-dependent sparkle near the camera.
 *
 * @param vertexColors - Multiply by per-vertex colour (snowbanks).
 */
function createSnowMaterial(vertexColors: boolean): THREE.MeshToonMaterial {
  const material = new THREE.MeshToonMaterial({
    color: 0xffffff,
    vertexColors,
    gradientMap: getToonGradient(),
  });
  material.name = vertexColors ? 'GroundDressing.bank' : 'GroundDressing.snow';
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, {
      uGdSnow: colorUniform(PALETTE.snow),
      uGdSnowShade: colorUniform(PALETTE.snowShade),
    });
    injectWorldVarying(shader, '', '');
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vGdWorld;
        uniform vec3 uGdSnow;
        uniform vec3 uGdSnowShade;
        ${NOISE_GLSL}`,
      )
      .replace('#include <color_fragment>', `#include <color_fragment>\n${SNOW_COLOR_BODY}`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n${SNOW_SPARKLE_BODY}`);
  };
  material.customProgramCacheKey = () => `GroundDressing.snow.v1.${vertexColors ? 'vc' : 'plain'}`;
  return material;
}

/** Snow albedo: drift shading + wind streaks (after <color_fragment>). */
const SNOW_COLOR_BODY = /* glsl */ `
  {
    vec2 gdWp = vGdWorld.xz;
    // Soft drifts: ~25 m swells plus ~6 m ripples; troughs take the cool
    // lavender shade (reference's blue-grey snow shadow), crests stay cream.
    float drift = gdFbm(gdWp * 0.04) * 0.65 + gdNoise(gdWp * 0.17 + 5.3) * 0.35;
    vec3 snowTone = mix(uGdSnowShade, uGdSnow, smoothstep(0.25, 0.75, drift));
    // Wind streaks: long thin bands along a fixed prevailing wind (NW), warped by noise.
    float streak = gdNoise(vec2(dot(gdWp, vec2(0.8, 0.6)) * 0.9, dot(gdWp, vec2(-0.6, 0.8)) * 0.08));
    snowTone *= 0.97 + 0.05 * streak;
    // Drift contour strokes: two iso-lines of the drift field drawn as thin
    // lavender lines, like the hand-drawn drift edges in the reference. The
    // line width is in pixels (fwidth of the field) and fades out with
    // distance before it could alias.
    float gdFw = max(fwidth(drift), 1e-4);
    float gdIso = min(abs(drift - 0.42), abs(drift - 0.62));
    float gdStroke = 1.0 - smoothstep(gdFw * 0.6, gdFw * 1.6, gdIso);
    float gdPxSize = length(fwidth(gdWp));
    gdStroke *= 1.0 - smoothstep(0.04, 0.12, gdPxSize);
    snowTone = mix(snowTone, uGdSnowShade * 0.82, gdStroke * 0.55);
    diffuseColor.rgb *= snowTone;
  }
`;

/**
 * Sparkle (after <emissivemap_fragment>): 12 cm cells, ~2 % of them hold an
 * ice facet that flashes as the eye ray sweeps across it (the view direction
 * dotted with a hashed facet axis drives a sharp periodic glint, so glints
 * twinkle as the sleigh moves). Added as a small emissive (0.12) so it reads
 * at night but stays under the bloom threshold; faded beyond ~25 m where
 * the cells would alias.
 */
const SNOW_SPARKLE_BODY = /* glsl */ `
  {
    vec2 gdCell = floor(vGdWorld.xz * 8.0);
    float gdSeed = gdHash(gdCell);
    if (gdSeed > 0.98) {
      vec3 gdView = normalize(cameraPosition - vGdWorld);
      vec3 gdFacet = normalize(vec3(gdHash(gdCell + 1.7) - 0.5, gdHash(gdCell + 2.9), gdHash(gdCell + 4.1) - 0.5));
      // 40 rad per unit dot: a glint every ~9 degrees of view change; pow 24 keeps it a brief flash.
      float gdGlint = pow(max(sin(dot(gdView, gdFacet) * 40.0 + gdSeed * 600.0), 0.0), 24.0);
      float gdNear = 1.0 - smoothstep(10.0, 25.0, length(cameraPosition - vGdWorld));
      totalEmissiveRadiance += vec3(1.0, 0.97, 0.9) * 0.12 * gdGlint * gdNear;
    }
  }
`;
