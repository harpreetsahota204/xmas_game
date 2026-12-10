import type { RoadSegment } from './MapData';
import { CellGrid } from './MapSpatial';

/**
 * Drivable street network as a weighted graph, for route guidance (the
 * Christmas guide lights, see GuideLights.ts).
 *
 * Built once from the OSM road polylines in `map.json`:
 * - Polyline vertices shared by several roads (OSM junction nodes) merge
 *   into one graph node.
 * - The map pipeline simplifies ways, which drops some junction nodes. The
 *   game world is flat (every street sits at y = 0), so two road segments
 *   that cross anywhere are a drivable intersection: crossings are split and
 *   joined. Dangling road ends within {@link JUNCTION_TOLERANCE} of another
 *   road (T-junctions whose node was simplified away) are joined to it too.
 * - Every street is two-way: it's a sleigh, not traffic.
 *
 * Queries: {@link RoadGraph.snap} projects a world point onto the nearest
 * edge; {@link RoadGraph.search} runs Dijkstra from a snapped point over the
 * whole graph (one run prices every destination at once, which is what
 * "nearest house by road" needs); {@link RoadGraph.costTo} and
 * {@link RoadGraph.writePath} then read the result. All search state lives
 * in preallocated typed arrays: no allocation per query.
 *
 * Coordinates are local metres (+x east, +z south), as in MapData.
 */

/** Dangling road ends this close to another road (m) are joined to it. */
const JUNCTION_TOLERANCE = 4;
/** Vertices closer than this (m) merge into one node. */
const MERGE_QUANTUM = 0.25;
/** Spatial grid cell size (m) for segment and edge lookups. */
const GRID_CELL = 48;
/** Snap search gives up beyond this many grid rings (~ 6 × 48 m). */
const MAX_SNAP_RINGS = 6;

/** A point projected onto the road graph. Reuse instances: queries write into them. */
export interface RoadSnap {
  /** Edge index the point projects onto (-1 = no road found). */
  edge: number;
  /** Projection parameter along the edge, 0 at node A .. 1 at node B. */
  t: number;
  /** Projected point on the edge centreline. */
  x: number;
  z: number;
  /** Distance from the query point to the projection (m). */
  distance: number;
}

/** Creates an empty, reusable snap record. */
export function createRoadSnap(): RoadSnap {
  return { edge: -1, t: 0, x: 0, z: 0, distance: Infinity };
}

/** Polyline output buffer for {@link RoadGraph.writePath}. */
export interface RoadPath {
  /** Interleaved x, z per point; sized for the longest possible path. */
  readonly points: Float32Array;
  /** Road width (m) of the segment from point i to point i + 1. */
  readonly widths: Float32Array;
  /** Points written. */
  count: number;
  /** Total length along the polyline (m). */
  length: number;
}

export class RoadGraph {
  /** Node positions (m). */
  readonly nodeX: Float64Array;
  readonly nodeZ: Float64Array;
  /** Undirected edges: endpoints and length. */
  readonly edgeA: Int32Array;
  readonly edgeB: Int32Array;
  readonly edgeLength: Float64Array;
  /** Road width (m) of each edge (widest road using it). */
  readonly edgeWidth: Float32Array;

  // Compressed adjacency (CSR): neighbours of node n are adjNode[adjStart[n] .. adjStart[n + 1]).
  private readonly adjStart: Int32Array;
  private readonly adjNode: Int32Array;
  private readonly adjEdge: Int32Array;
  private readonly adjCost: Float64Array;

  private readonly edgeGrid = new CellGrid<number>(GRID_CELL);

  // Search state (reused by every query).
  private readonly dist: Float64Array;
  private readonly prev: Int32Array;
  /** Edge used to reach each node (-1 for the search seeds). */
  private readonly prevEdge: Int32Array;
  private readonly heapNode: Int32Array;
  private readonly heapCost: Float64Array;
  private heapSize = 0;
  /** Edge stamp for snap queries (dedupes edges registered in several cells). */
  private readonly edgeStamp: Int32Array;
  private stamp = 0;
  /** The snap the last search started from (copied, so callers may reuse theirs). */
  private readonly origin = createRoadSnap();
  /** Cost added to leaving the origin towards edge end A / B (heading penalty). */
  private originPenaltyA = 0;
  private originPenaltyB = 0;
  private searched = false;

  /** @param roads - Drivable street polylines from the map. */
  constructor(roads: readonly RoadSegment[]) {
    const built = buildGraph(roads);
    this.nodeX = Float64Array.from(built.nodeX);
    this.nodeZ = Float64Array.from(built.nodeZ);
    const edgeCount = built.edges.length / 2;
    this.edgeA = new Int32Array(edgeCount);
    this.edgeB = new Int32Array(edgeCount);
    this.edgeLength = new Float64Array(edgeCount);
    this.edgeWidth = Float32Array.from(built.widths);
    const nodeCount = this.nodeX.length;
    const degree = new Int32Array(nodeCount + 1);
    for (let e = 0; e < edgeCount; e++) {
      const a = built.edges[e * 2];
      const b = built.edges[e * 2 + 1];
      this.edgeA[e] = a;
      this.edgeB[e] = b;
      this.edgeLength[e] = Math.hypot(this.nodeX[b] - this.nodeX[a], this.nodeZ[b] - this.nodeZ[a]);
      degree[a] += 1;
      degree[b] += 1;
      this.edgeGrid.insertBox(
        Math.min(this.nodeX[a], this.nodeX[b]),
        Math.min(this.nodeZ[a], this.nodeZ[b]),
        Math.max(this.nodeX[a], this.nodeX[b]),
        Math.max(this.nodeZ[a], this.nodeZ[b]),
        e,
      );
    }

    this.adjStart = new Int32Array(nodeCount + 1);
    for (let n = 0; n < nodeCount; n++) this.adjStart[n + 1] = this.adjStart[n] + degree[n];
    this.adjNode = new Int32Array(edgeCount * 2);
    this.adjEdge = new Int32Array(edgeCount * 2);
    this.adjCost = new Float64Array(edgeCount * 2);
    const fill = this.adjStart.slice(0, nodeCount);
    for (let e = 0; e < edgeCount; e++) {
      const a = this.edgeA[e];
      const b = this.edgeB[e];
      this.adjNode[fill[a]] = b;
      this.adjEdge[fill[a]] = e;
      this.adjCost[fill[a]++] = this.edgeLength[e];
      this.adjNode[fill[b]] = a;
      this.adjEdge[fill[b]] = e;
      this.adjCost[fill[b]++] = this.edgeLength[e];
    }

    this.dist = new Float64Array(nodeCount);
    this.prev = new Int32Array(nodeCount);
    this.prevEdge = new Int32Array(nodeCount);
    // Lazy-deletion heap: at most one push per relaxation plus the two seeds.
    this.heapNode = new Int32Array(edgeCount * 2 + 4);
    this.heapCost = new Float64Array(edgeCount * 2 + 4);
    this.edgeStamp = new Int32Array(edgeCount);
  }

  get nodeCount(): number {
    return this.nodeX.length;
  }

  get edgeCount(): number {
    return this.edgeA.length;
  }

  /** Largest number of points {@link writePath} can emit (size path buffers with this). */
  get maxPathPoints(): number {
    return this.nodeX.length + 2;
  }

  /** Creates a path buffer large enough for any route on this graph. */
  createPath(): RoadPath {
    return {
      points: new Float32Array(this.maxPathPoints * 2),
      widths: new Float32Array(this.maxPathPoints),
      count: 0,
      length: 0,
    };
  }

  /**
   * Projects (x, z) onto the nearest road edge.
   *
   * @param out - Written with the result (`edge = -1` if no road is within ~300 m).
   * @returns True if a road was found.
   */
  snap(x: number, z: number, out: RoadSnap): boolean {
    out.edge = -1;
    out.distance = Infinity;
    this.stamp += 1;
    const cx = Math.floor(x / GRID_CELL);
    const cz = Math.floor(z / GRID_CELL);
    for (let ring = 0; ring <= MAX_SNAP_RINGS; ring++) {
      for (let ix = cx - ring; ix <= cx + ring; ix++) {
        for (let iz = cz - ring; iz <= cz + ring; iz++) {
          // Only the ring's border cells; the interior was scanned already.
          if (ring > 0 && ix !== cx - ring && ix !== cx + ring && iz !== cz - ring && iz !== cz + ring) continue;
          const cell = this.edgeGrid.cellAt(ix, iz);
          if (!cell) continue;
          for (const e of cell) {
            if (this.edgeStamp[e] === this.stamp) continue;
            this.edgeStamp[e] = this.stamp;
            this.projectOnto(e, x, z, out);
          }
        }
      }
      // Anything outside the scanned square is at least `ring * GRID_CELL` away.
      if (out.edge >= 0 && out.distance <= ring * GRID_CELL) return true;
    }
    return out.edge >= 0;
  }

  /**
   * Dijkstra from a snapped origin over the whole graph.
   *
   * @param from - Snapped start point.
   * @param forwardX - Optional travel direction x (unit or any length; 0, 0 = none).
   * @param forwardZ - Optional travel direction z.
   * @param reversePenalty - Extra cost (m) for setting off against the travel
   *   direction: a U-turn costs the sleigh time, so a route that starts by
   *   turning around must be clearly shorter to win.
   */
  search(from: RoadSnap, forwardX = 0, forwardZ = 0, reversePenalty = 0): void {
    copySnap(from, this.origin);
    this.dist.fill(Infinity);
    this.prev.fill(-1);
    this.heapSize = 0;
    this.searched = from.edge >= 0;
    if (!this.searched) return;

    const e = from.edge;
    const a = this.edgeA[e];
    const b = this.edgeB[e];
    // Direction from A to B along the edge vs the travel direction.
    const along = (this.nodeX[b] - this.nodeX[a]) * forwardX + (this.nodeZ[b] - this.nodeZ[a]) * forwardZ;
    this.originPenaltyA = along > 0 ? reversePenalty : 0;
    this.originPenaltyB = along < 0 ? reversePenalty : 0;
    const length = this.edgeLength[e];
    this.relax(a, from.t * length + this.originPenaltyA, -1, -1);
    this.relax(b, (1 - from.t) * length + this.originPenaltyB, -1, -1);

    while (this.heapSize > 0) {
      const node = this.heapNode[0];
      const cost = this.heapCost[0];
      this.popHeap();
      if (cost > this.dist[node]) continue; // stale entry
      for (let i = this.adjStart[node]; i < this.adjStart[node + 1]; i++) {
        this.relax(this.adjNode[i], cost + this.adjCost[i], node, this.adjEdge[i]);
      }
    }
  }

  /**
   * Road distance (m) from the last {@link search} origin to a snapped
   * destination, including the origin's heading penalty. `Infinity` if
   * unreachable or nothing was searched.
   */
  costTo(to: RoadSnap): number {
    if (!this.searched || to.edge < 0) return Infinity;
    const e = to.edge;
    const length = this.edgeLength[e];
    let best = Math.min(
      this.dist[this.edgeA[e]] + to.t * length,
      this.dist[this.edgeB[e]] + (1 - to.t) * length,
    );
    // Same edge as the origin: drive straight along it.
    if (e === this.origin.edge) {
      const direct = Math.abs(to.t - this.origin.t) * length + (to.t < this.origin.t ? this.originPenaltyA : this.originPenaltyB);
      best = Math.min(best, direct);
    }
    return best;
  }

  /**
   * Writes the cheapest route from the last {@link search} origin to `to`
   * into `out` as a polyline (origin point, junction nodes, destination
   * point) and its length.
   *
   * @returns False if `to` is unreachable (out.count = 0).
   */
  writePath(to: RoadSnap, out: RoadPath): boolean {
    out.count = 0;
    out.length = 0;
    const cost = this.costTo(to);
    if (!Number.isFinite(cost)) return false;
    const e = to.edge;
    const length = this.edgeLength[e];
    const viaA = this.dist[this.edgeA[e]] + to.t * length;
    const viaB = this.dist[this.edgeB[e]] + (1 - to.t) * length;
    const sameEdge = e === this.origin.edge && cost < Math.min(viaA, viaB);

    // Walk the predecessor chain backwards from the destination's entry node,
    // writing it at the buffer's end, then shift it to the front.
    // widths[i] belongs to the segment leaving point i, so each node writes
    // the width of the edge it was reached by into the slot before it.
    const points = out.points;
    const widths = out.widths;
    let cursor = points.length / 2 - 1;
    points[cursor * 2] = to.x;
    points[cursor * 2 + 1] = to.z;
    widths[cursor] = 0;
    let incoming = this.edgeWidth[e]; // width of the segment ending at `cursor`
    if (!sameEdge) {
      for (let node = viaA <= viaB ? this.edgeA[e] : this.edgeB[e]; node >= 0; node = this.prev[node]) {
        cursor -= 1;
        points[cursor * 2] = this.nodeX[node];
        points[cursor * 2 + 1] = this.nodeZ[node];
        widths[cursor] = incoming;
        const via = this.prevEdge[node];
        incoming = via >= 0 ? this.edgeWidth[via] : this.edgeWidth[this.origin.edge];
      }
    }
    cursor -= 1;
    points[cursor * 2] = this.origin.x;
    points[cursor * 2 + 1] = this.origin.z;
    widths[cursor] = incoming;
    const count = points.length / 2 - cursor;
    points.copyWithin(0, cursor * 2, points.length);
    widths.copyWithin(0, cursor, widths.length);
    out.count = count;
    for (let i = 1; i < count; i++) {
      out.length += Math.hypot(points[i * 2] - points[i * 2 - 2], points[i * 2 + 1] - points[i * 2 - 1]);
    }
    return true;
  }

  /** Number of connected components (diagnostics and tests). */
  countComponents(): number {
    const seen = new Uint8Array(this.nodeCount);
    const stack = new Int32Array(this.nodeCount);
    let components = 0;
    for (let start = 0; start < this.nodeCount; start++) {
      if (seen[start]) continue;
      components += 1;
      let top = 0;
      stack[top++] = start;
      seen[start] = 1;
      while (top > 0) {
        const node = stack[--top];
        for (let i = this.adjStart[node]; i < this.adjStart[node + 1]; i++) {
          const next = this.adjNode[i];
          if (!seen[next]) {
            seen[next] = 1;
            stack[top++] = next;
          }
        }
      }
    }
    return components;
  }

  private projectOnto(e: number, x: number, z: number, out: RoadSnap): void {
    const ax = this.nodeX[this.edgeA[e]];
    const az = this.nodeZ[this.edgeA[e]];
    const abx = this.nodeX[this.edgeB[e]] - ax;
    const abz = this.nodeZ[this.edgeB[e]] - az;
    const lengthSq = abx * abx + abz * abz;
    const t = lengthSq > 0 ? Math.min(1, Math.max(0, ((x - ax) * abx + (z - az) * abz) / lengthSq)) : 0;
    const px = ax + abx * t;
    const pz = az + abz * t;
    const distance = Math.hypot(x - px, z - pz);
    if (distance < out.distance) {
      out.edge = e;
      out.t = t;
      out.x = px;
      out.z = pz;
      out.distance = distance;
    }
  }

  private relax(node: number, cost: number, from: number, via: number): void {
    if (cost >= this.dist[node]) return;
    this.dist[node] = cost;
    this.prev[node] = from;
    this.prevEdge[node] = via;
    // Sift up.
    let i = this.heapSize++;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.heapCost[parent] <= cost) break;
      this.heapNode[i] = this.heapNode[parent];
      this.heapCost[i] = this.heapCost[parent];
      i = parent;
    }
    this.heapNode[i] = node;
    this.heapCost[i] = cost;
  }

  private popHeap(): void {
    const size = --this.heapSize;
    if (size === 0) return;
    const node = this.heapNode[size];
    const cost = this.heapCost[size];
    let i = 0;
    for (;;) {
      const left = i * 2 + 1;
      if (left >= size) break;
      const right = left + 1;
      const child = right < size && this.heapCost[right] < this.heapCost[left] ? right : left;
      if (this.heapCost[child] >= cost) break;
      this.heapNode[i] = this.heapNode[child];
      this.heapCost[i] = this.heapCost[child];
      i = child;
    }
    this.heapNode[i] = node;
    this.heapCost[i] = cost;
  }
}

function copySnap(from: RoadSnap, to: RoadSnap): void {
  to.edge = from.edge;
  to.t = from.t;
  to.x = from.x;
  to.z = from.z;
  to.distance = from.distance;
}

// =============================================================================
// Construction (boot only; allocation is fine here)
// =============================================================================

/** One raw polyline segment before splitting. */
interface RawSegment {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  road: number;
  width: number;
  /** Split parameters along the segment (0..1), filled by the junction passes. */
  splits: number[];
}

/**
 * Turns road polylines into nodes + undirected edges, splitting segments at
 * crossings and joining dangling ends to nearby roads (see class doc).
 */
function buildGraph(roads: readonly RoadSegment[]): { nodeX: number[]; nodeZ: number[]; edges: number[]; widths: number[] } {
  const segments: RawSegment[] = [];
  for (let r = 0; r < roads.length; r++) {
    const points = roads[r].points;
    for (let i = 0; i + 1 < points.length; i++) {
      const [ax, az] = points[i];
      const [bx, bz] = points[i + 1];
      if (ax === bx && az === bz) continue;
      segments.push({ ax, az, bx, bz, road: r, width: roads[r].width, splits: [] });
    }
  }

  const grid = new CellGrid<number>(GRID_CELL);
  segments.forEach((s, index) => {
    const pad = JUNCTION_TOLERANCE;
    grid.insertBox(Math.min(s.ax, s.bx) - pad, Math.min(s.az, s.bz) - pad, Math.max(s.ax, s.bx) + pad, Math.max(s.az, s.bz) + pad, index);
  });
  const stamp = new Int32Array(segments.length).fill(-1);
  /** Calls `visit` once per `query` id for every segment whose padded box overlaps the box. */
  const forNearby = (query: number, minX: number, minZ: number, maxX: number, maxZ: number, visit: (index: number) => void): void => {
    for (let ix = Math.floor(minX / GRID_CELL); ix <= Math.floor(maxX / GRID_CELL); ix++) {
      for (let iz = Math.floor(minZ / GRID_CELL); iz <= Math.floor(maxZ / GRID_CELL); iz++) {
        for (const other of grid.cellAt(ix, iz) ?? []) {
          if (stamp[other] === query) continue;
          stamp[other] = query;
          visit(other);
        }
      }
    }
  };

  // Pass 1: proper crossings (interior of both segments) become junctions.
  segments.forEach((s, i) => {
    forNearby(i, Math.min(s.ax, s.bx), Math.min(s.az, s.bz), Math.max(s.ax, s.bx), Math.max(s.az, s.bz), (j) => {
      if (j <= i) return;
      const o = segments[j];
      const rx = s.bx - s.ax;
      const rz = s.bz - s.az;
      const sx = o.bx - o.ax;
      const sz = o.bz - o.az;
      const denominator = rx * sz - rz * sx;
      if (Math.abs(denominator) < 1e-9) return; // parallel
      const qx = o.ax - s.ax;
      const qz = o.az - s.az;
      const t = (qx * sz - qz * sx) / denominator;
      const u = (qx * rz - qz * rx) / denominator;
      const EDGE = 1e-4;
      if (t > EDGE && t < 1 - EDGE && u > EDGE && u < 1 - EDGE) {
        s.splits.push(t);
        o.splits.push(u);
      }
    });
  });

  // Count how many segments touch each vertex, to find dangling road ends.
  const vertexUse = new Map<string, number>();
  const vertexKey = (x: number, z: number): string => `${Math.round(x / MERGE_QUANTUM)},${Math.round(z / MERGE_QUANTUM)}`;
  for (const s of segments) {
    for (const key of [vertexKey(s.ax, s.az), vertexKey(s.bx, s.bz)]) vertexUse.set(key, (vertexUse.get(key) ?? 0) + 1);
  }

  // Pass 2: a dangling end near another road's segment gets a junction there,
  // plus a short connector edge (added after nodes exist).
  const connectors: [number, number, number, number, number][] = [];
  segments.forEach((s, i) => {
    for (const [px, pz] of [[s.ax, s.az], [s.bx, s.bz]] as const) {
      if ((vertexUse.get(vertexKey(px, pz)) ?? 0) !== 1) continue;
      let bestDistance = JUNCTION_TOLERANCE;
      let bestSegment = -1;
      let bestT = 0;
      forNearby(segments.length + i * 2 + (px === s.ax && pz === s.az ? 0 : 1), px, pz, px, pz, (j) => {
        const o = segments[j];
        if (o.road === s.road) return;
        const abx = o.bx - o.ax;
        const abz = o.bz - o.az;
        const lengthSq = abx * abx + abz * abz;
        const t = Math.min(1, Math.max(0, ((px - o.ax) * abx + (pz - o.az) * abz) / lengthSq));
        const distance = Math.hypot(o.ax + abx * t - px, o.az + abz * t - pz);
        if (distance < bestDistance) {
          bestDistance = distance;
          bestSegment = j;
          bestT = t;
        }
      });
      if (bestSegment < 0) continue;
      const o = segments[bestSegment];
      if (bestT > 1e-4 && bestT < 1 - 1e-4) o.splits.push(bestT);
      const jx = o.ax + (o.bx - o.ax) * bestT;
      const jz = o.az + (o.bz - o.az) * bestT;
      connectors.push([px, pz, jx, jz, Math.min(s.width, o.width)]);
    }
  });

  // Nodes: every vertex and split point, merged by quantised position.
  const nodeX: number[] = [];
  const nodeZ: number[] = [];
  const nodeIndex = new Map<string, number>();
  const nodeAt = (x: number, z: number): number => {
    const key = vertexKey(x, z);
    let index = nodeIndex.get(key);
    if (index === undefined) {
      index = nodeX.length;
      nodeX.push(x);
      nodeZ.push(z);
      nodeIndex.set(key, index);
    }
    return index;
  };

  const edges: number[] = [];
  const widths: number[] = [];
  const edgeSeen = new Map<string, number>();
  const addEdge = (a: number, b: number, width: number): void => {
    if (a === b) return;
    const key = a < b ? `${a}:${b}` : `${b}:${a}`;
    const existing = edgeSeen.get(key);
    if (existing !== undefined) {
      widths[existing] = Math.max(widths[existing], width);
      return;
    }
    edgeSeen.set(key, widths.length);
    edges.push(a, b);
    widths.push(width);
  };

  for (const s of segments) {
    s.splits.sort((p, q) => p - q);
    let previous = nodeAt(s.ax, s.az);
    for (const t of s.splits) {
      const node = nodeAt(s.ax + (s.bx - s.ax) * t, s.az + (s.bz - s.az) * t);
      addEdge(previous, node, s.width);
      previous = node;
    }
    addEdge(previous, nodeAt(s.bx, s.bz), s.width);
  }
  for (const [px, pz, jx, jz, width] of connectors) addEdge(nodeAt(px, pz), nodeAt(jx, jz), width);

  return { nodeX, nodeZ, edges, widths };
}
