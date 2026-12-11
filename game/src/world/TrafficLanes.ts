import type { GameMap } from './MapData';

/**
 * Traffic lanes: a drivable street graph built from the OSM road polylines,
 * for traffic that follows the streets (the yeti snowmobile riders).
 *
 * OSM ways share their junction nodes, so a vertex used by two or more ways
 * (or a way's first/last vertex) is a graph node; each way is split at its
 * nodes into edges. Every edge carries two precomputed **lanes**: the
 * centreline offset to the right of travel (right-hand traffic, as in
 * Winnipeg) in each direction, with cumulative lengths, so a follower can
 * sample a lane point by distance without allocating.
 *
 * Coordinates: local metres, +x east, +z south. "Right of travel" for a unit
 * tangent (tx, tz) is (-tz, tx) in this frame.
 */

/** Street classes traffic may use (no expressways, ramps or footpaths). */
export const TRAFFIC_CLASSES: ReadonlySet<string> = new Set([
  'residential', 'unclassified', 'living_street', 'tertiary', 'secondary', 'primary',
  'tertiary_link', 'secondary_link', 'primary_link',
]);

/** One directed lane along an edge. */
export interface Lane {
  /** Lane polyline, x/z interleaved. */
  readonly points: Float32Array;
  /** Cumulative length (m) at each point (first 0, last = {@link length}). */
  readonly distances: Float32Array;
  /** Total lane length (m). */
  readonly length: number;
  /** Graph node this lane starts at / ends at. */
  readonly from: number;
  readonly to: number;
  /** The edge this lane belongs to. */
  readonly edge: number;
}

/** A street segment between two nodes, with a lane in each direction. */
export interface RoadEdge {
  /** Node ids at the polyline's first and last point. */
  readonly a: number;
  readonly b: number;
  /** Lane a → b and lane b → a. */
  readonly forward: Lane;
  readonly backward: Lane;
  /** Carriageway width (m). */
  readonly width: number;
}

/** A junction or dead end. */
export interface RoadNode {
  readonly x: number;
  readonly z: number;
  /** Lanes leaving this node. */
  readonly out: Lane[];
}

/** The street graph with its lanes. */
export interface LaneGraph {
  readonly nodes: RoadNode[];
  readonly edges: RoadEdge[];
}

/** Lane centre offset: a quarter of the carriageway (middle of the right half), clamped to sane lanes (m). */
const LANE_OFFSET_MIN = 1.3;
const LANE_OFFSET_MAX = 3.6;
/**
 * Short-edge threshold (m): edges this short stay in the graph but never seed
 * traffic (YetiRiders only starts riders on edges at least 10× this long).
 */
export const MIN_EDGE_LENGTH = 4;

/**
 * Builds the street graph from the map (deterministic, in road order).
 *
 * @param map - Processed OSM slice.
 * @param classes - Road classes to include (default {@link TRAFFIC_CLASSES}).
 */
export function buildLaneGraph(map: GameMap, classes: ReadonlySet<string> = TRAFFIC_CLASSES): LaneGraph {
  const roads = map.roads.filter((road) => classes.has(road.class) && road.points.length >= 2);
  // Vertex keys on a 0.5 m lattice (OSM junctions are exact shared nodes).
  const key = (x: number, z: number): string => `${Math.round(x * 2)},${Math.round(z * 2)}`;
  const uses = new Map<string, number>();
  for (const road of roads) {
    road.points.forEach(([x, z], index) => {
      const k = key(x, z);
      // Way ends always count twice so they become nodes.
      uses.set(k, (uses.get(k) ?? 0) + (index === 0 || index === road.points.length - 1 ? 2 : 1));
    });
  }

  const nodes: RoadNode[] = [];
  const nodeIds = new Map<string, number>();
  const nodeAt = (x: number, z: number): number => {
    const k = key(x, z);
    let id = nodeIds.get(k);
    if (id === undefined) {
      id = nodes.length;
      nodes.push({ x, z, out: [] });
      nodeIds.set(k, id);
    }
    return id;
  };

  const edges: RoadEdge[] = [];
  for (const road of roads) {
    const offset = Math.min(LANE_OFFSET_MAX, Math.max(LANE_OFFSET_MIN, road.width / 4));
    let start = 0;
    for (let i = 1; i < road.points.length; i++) {
      const [x, z] = road.points[i];
      const isNode = i === road.points.length - 1 || (uses.get(key(x, z)) ?? 0) >= 2;
      if (!isNode) continue;
      const polyline = road.points.slice(start, i + 1);
      start = i;
      if (polylineLength(polyline) < 0.5) continue; // duplicate vertices
      const a = nodeAt(polyline[0][0], polyline[0][1]);
      const b = nodeAt(polyline[polyline.length - 1][0], polyline[polyline.length - 1][1]);
      const edgeId = edges.length;
      const forward = makeLane(polyline, offset, a, b, edgeId);
      const backward = makeLane([...polyline].reverse(), offset, b, a, edgeId);
      edges.push({ a, b, forward, backward, width: road.width });
      nodes[a].out.push(forward);
      nodes[b].out.push(backward);
    }
  }
  return { nodes, edges };
}

/** Length (m) of a polyline. */
function polylineLength(points: readonly [number, number][]): number {
  let length = 0;
  for (let i = 1; i < points.length; i++) length += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  return length;
}

/**
 * Offsets a polyline to the right of travel by `offset` metres (vertex
 * normals from the blended tangent of the segments meeting there, so
 * corners stay joined) and measures it.
 */
function makeLane(polyline: readonly [number, number][], offset: number, from: number, to: number, edge: number): Lane {
  const count = polyline.length;
  const points = new Float32Array(count * 2);
  const distances = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    // Blend the segments meeting at this vertex: the chord from the previous
    // to the next vertex (length-weighted sum of the two segment directions).
    const [px, pz] = polyline[Math.max(0, i - 1)];
    const [nx, nz] = polyline[Math.min(count - 1, i + 1)];
    let tx = nx - px;
    let tz = nz - pz;
    const length = Math.hypot(tx, tz) || 1;
    tx /= length;
    tz /= length;
    points[i * 2] = polyline[i][0] - tz * offset;
    points[i * 2 + 1] = polyline[i][1] + tx * offset;
    if (i > 0) {
      distances[i] = distances[i - 1] + Math.hypot(points[i * 2] - points[i * 2 - 2], points[i * 2 + 1] - points[i * 2 - 1]);
    }
  }
  return { points, distances, length: distances[count - 1], from, to, edge };
}

/**
 * Samples a lane at distance `s` (clamped to the lane), writing the point
 * and unit tangent into `out` as [x, z, tx, tz].
 */
export function sampleLane(lane: Lane, s: number, out: Float32Array | number[]): void {
  const { points, distances } = lane;
  const last = distances.length - 1;
  const d = Math.min(Math.max(s, 0), lane.length);
  // Binary search for the segment containing d.
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (distances[mid] <= d) lo = mid;
    else hi = mid;
  }
  const segment = distances[hi] - distances[lo];
  const t = segment > 1e-6 ? (d - distances[lo]) / segment : 0;
  const ax = points[lo * 2];
  const az = points[lo * 2 + 1];
  const bx = points[hi * 2];
  const bz = points[hi * 2 + 1];
  out[0] = ax + (bx - ax) * t;
  out[1] = az + (bz - az) * t;
  const length = Math.hypot(bx - ax, bz - az) || 1;
  out[2] = (bx - ax) / length;
  out[3] = (bz - az) / length;
}
