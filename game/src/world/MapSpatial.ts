import type { RoadSegment } from './MapData';

/**
 * Spatial queries over the OSM map shared by the world-dressing modules
 * (StreetDressing, HouseSites): uniform-grid indices for road surfaces,
 * polygons (buildings, water, parks) and points, plus the small polygon
 * helpers and the deterministic hash every placement rule draws from.
 *
 * Coordinates are local metres (+x east, +z south) as in MapData.
 */

// =============================================================================
// Spatial indices (uniform grids — 2,604 buildings, so no O(n²))
// =============================================================================

/** Packs integer cell coordinates into one map key (valid for |i| < 32768). */
export function cellKey(ix: number, iz: number): number {
  return (ix + 32768) * 65536 + (iz + 32768);
}

/** Uniform grid of items registered by bounding box. */
export class CellGrid<T> {
  private readonly cells = new Map<number, T[]>();

  constructor(readonly cellSize: number) {}

  /** Registers `item` in every cell overlapping the box. */
  insertBox(minX: number, minZ: number, maxX: number, maxZ: number, item: T): void {
    const x0 = Math.floor(minX / this.cellSize);
    const x1 = Math.floor(maxX / this.cellSize);
    const z0 = Math.floor(minZ / this.cellSize);
    const z1 = Math.floor(maxZ / this.cellSize);
    for (let ix = x0; ix <= x1; ix++) {
      for (let iz = z0; iz <= z1; iz++) {
        const key = cellKey(ix, iz);
        const list = this.cells.get(key);
        if (list) list.push(item);
        else this.cells.set(key, [item]);
      }
    }
  }

  /** Items registered in the cell containing (x, z). */
  cellOf(x: number, z: number): readonly T[] | undefined {
    return this.cells.get(cellKey(Math.floor(x / this.cellSize), Math.floor(z / this.cellSize)));
  }

  /** Items registered in cell (ix, iz). */
  cellAt(ix: number, iz: number): readonly T[] | undefined {
    return this.cells.get(cellKey(ix, iz));
  }
}

/** Road centreline segments with half-widths, for "is this point on a road?" queries. */
export class RoadSurfaceIndex {
  /** Largest clearance ever queried (m); segments are registered this far out. */
  private static readonly MAX_QUERY = 30;
  private readonly grid = new CellGrid<number>(32);
  private readonly segments: number[] = []; // ax, az, bx, bz, halfWidth per segment
  private readonly classes: string[] = []; // OSM class per segment

  constructor(roads: RoadSegment[]) {
    for (const road of roads) {
      const half = road.width / 2;
      for (let i = 0; i + 1 < road.points.length; i++) {
        const [ax, az] = road.points[i];
        const [bx, bz] = road.points[i + 1];
        const id = this.segments.length / 5;
        this.segments.push(ax, az, bx, bz, half);
        this.classes.push(road.class);
        const pad = half + RoadSurfaceIndex.MAX_QUERY;
        this.grid.insertBox(Math.min(ax, bx) - pad, Math.min(az, bz) - pad, Math.max(ax, bx) + pad, Math.max(az, bz) + pad, id);
      }
    }
  }

  /**
   * Distance (m) from (x, z) to the nearest road surface edge: negative on a
   * road, `Infinity` if no road is within {@link RoadSurfaceIndex.MAX_QUERY}.
   */
  surfaceDistance(x: number, z: number): number {
    const cell = this.grid.cellOf(x, z);
    if (!cell) return Infinity;
    let best = Infinity;
    for (const id of cell) {
      const o = id * 5;
      const distance = segmentDistance(x, z, this.segments[o], this.segments[o + 1], this.segments[o + 2], this.segments[o + 3]) - this.segments[o + 4];
      if (distance < best) best = distance;
    }
    return best;
  }

  /**
   * Nearest point on any road centreline within
   * {@link RoadSurfaceIndex.MAX_QUERY} of (x, z), written to `out` as
   * `[x, z]`, plus the road's class (for "which kind of street is this
   * house on?").
   *
   * @returns Distance (m) from (x, z) to that road's surface edge
   *   (negative on the road), or `Infinity` if no road is near.
   */
  nearest(x: number, z: number, out: [number, number]): { distance: number; roadClass: string } {
    const result = { distance: Infinity, roadClass: '' };
    const cell = this.grid.cellOf(x, z);
    if (!cell) return result;
    for (const id of cell) {
      const o = id * 5;
      const ax = this.segments[o];
      const az = this.segments[o + 1];
      const dx = this.segments[o + 2] - ax;
      const dz = this.segments[o + 3] - az;
      const lengthSq = dx * dx + dz * dz;
      const t = lengthSq > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / lengthSq)) : 0;
      const px = ax + t * dx;
      const pz = az + t * dz;
      const distance = Math.hypot(x - px, z - pz) - this.segments[o + 4];
      if (distance < result.distance) {
        result.distance = distance;
        result.roadClass = this.classes[id];
        out[0] = px;
        out[1] = pz;
      }
    }
    return result;
  }
}

/** Polygons (building footprints, water) for inside / near-outline tests. */
export class PolygonIndex {
  private readonly grid: CellGrid<number>;
  private readonly bounds: number[] = [];

  /**
   * @param polygons - Rings in local metres.
   * @param cellSize - Grid cell (m).
   * @param maxMargin - Largest margin ever queried (m); polygons are registered this far out.
   */
  constructor(private readonly polygons: [number, number][][], cellSize: number, maxMargin: number) {
    this.grid = new CellGrid<number>(cellSize);
    polygons.forEach((ring, id) => {
      const [minX, minZ, maxX, maxZ] = polygonBounds(ring);
      this.bounds.push(minX, minZ, maxX, maxZ);
      this.grid.insertBox(minX - maxMargin, minZ - maxMargin, maxX + maxMargin, maxZ + maxMargin, id);
    });
  }

  /** True if (x, z) is inside any polygon or within `margin` metres of its outline. */
  blocked(x: number, z: number, margin: number): boolean {
    return this.hit(x, z, margin) >= 0;
  }

  /**
   * Visits every polygon containing (x, z) or within `margin` of it.
   *
   * @returns The number of polygons visited.
   */
  forEachHit(x: number, z: number, margin: number, visit: (id: number) => void): number {
    const cell = this.grid.cellOf(x, z);
    if (!cell) return 0;
    let count = 0;
    for (const id of cell) {
      const o = id * 4;
      if (x < this.bounds[o] - margin || x > this.bounds[o + 2] + margin) continue;
      if (z < this.bounds[o + 1] - margin || z > this.bounds[o + 3] + margin) continue;
      const ring = this.polygons[id];
      if (pointInPolygon(x, z, ring) || (margin > 0 && ringDistance(x, z, ring) < margin)) {
        visit(id);
        count++;
      }
    }
    return count;
  }

  /** Index of a polygon containing (x, z) or within `margin` of it, else -1. */
  hit(x: number, z: number, margin: number): number {
    const cell = this.grid.cellOf(x, z);
    if (!cell) return -1;
    for (const id of cell) {
      const o = id * 4;
      if (x < this.bounds[o] - margin || x > this.bounds[o + 2] + margin) continue;
      if (z < this.bounds[o + 1] - margin || z > this.bounds[o + 3] + margin) continue;
      const ring = this.polygons[id];
      if (pointInPolygon(x, z, ring)) return id;
      if (margin > 0 && ringDistance(x, z, ring) < margin) return id;
    }
    return -1;
  }
}

/** Points with a fixed query radius ≤ cell size (3×3 neighbourhood search). */
export class PointIndex {
  private readonly grid: CellGrid<number>;
  private readonly coords: number[] = [];

  constructor(cellSize: number) {
    this.grid = new CellGrid<number>(cellSize);
  }

  /** Stores a point; ids are assigned in insertion order (0, 1, 2…). */
  add(x: number, z: number): void {
    const id = this.coords.length / 2;
    this.coords.push(x, z);
    this.grid.insertBox(x, z, x, z, id);
  }

  /** True if any stored point lies within `radius` (≤ cell size) of (x, z). */
  hasWithin(x: number, z: number, radius: number): boolean {
    const ix = Math.floor(x / this.grid.cellSize);
    const iz = Math.floor(z / this.grid.cellSize);
    const r2 = radius * radius;
    for (let cx = ix - 1; cx <= ix + 1; cx++) {
      for (let cz = iz - 1; cz <= iz + 1; cz++) {
        const cell = this.grid.cellAt(cx, cz);
        if (!cell) continue;
        for (const id of cell) {
          const dx = this.coords[id * 2] - x;
          const dz = this.coords[id * 2 + 1] - z;
          if (dx * dx + dz * dz < r2) return true;
        }
      }
    }
    return false;
  }

  /** Id of the nearest stored point within `radius` (≤ cell size) of (x, z), or -1. */
  nearest(x: number, z: number, radius: number): number {
    const ix = Math.floor(x / this.grid.cellSize);
    const iz = Math.floor(z / this.grid.cellSize);
    let best = -1;
    let bestD2 = radius * radius;
    for (let cx = ix - 1; cx <= ix + 1; cx++) {
      for (let cz = iz - 1; cz <= iz + 1; cz++) {
        const cell = this.grid.cellAt(cx, cz);
        if (!cell) continue;
        for (const id of cell) {
          const dx = this.coords[id * 2] - x;
          const dz = this.coords[id * 2 + 1] - z;
          const d2 = dx * dx + dz * dz;
          if (d2 < bestD2) {
            bestD2 = d2;
            best = id;
          }
        }
      }
    }
    return best;
  }

  /** Visits every stored point with its id. */
  forEach(visit: (x: number, z: number, id: number) => void): void {
    for (let id = 0; id < this.coords.length / 2; id++) visit(this.coords[id * 2], this.coords[id * 2 + 1], id);
  }
}

// =============================================================================
// Geometry helpers and deterministic hashing
// =============================================================================

/**
 * Deterministic hash of three integers to [0, 1) (integer avalanche mix).
 * Used instead of a sequential RNG so each placement decision depends only
 * on its own ids.
 */
export function hash01(a: number, b: number, salt: number): number {
  let h = Math.imul(a | 0, 0x27d4eb2d) ^ Math.imul(b | 0, 0x165667b1) ^ Math.imul(salt | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Distance (m) from point (px, pz) to segment a–b. */
export function segmentDistance(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const lengthSq = dx * dx + dz * dz;
  let t = lengthSq > 0 ? ((px - ax) * dx + (pz - az) * dz) / lengthSq : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - ax - t * dx, pz - az - t * dz);
}

/** Even-odd point-in-polygon test (ring may be open or closed). */
export function pointInPolygon(x: number, z: number, ring: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i];
    const [xj, zj] = ring[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/** Distance from (x, z) to the nearest edge of a ring. */
export function ringDistance(x: number, z: number, ring: [number, number][]): number {
  let best = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const distance = segmentDistance(x, z, ring[j][0], ring[j][1], ring[i][0], ring[i][1]);
    if (distance < best) best = distance;
  }
  return best;
}

/** Axis-aligned bounds of a ring: `[minX, minZ, maxX, maxZ]`. */
export function polygonBounds(ring: [number, number][]): [number, number, number, number] {
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const [x, z] of ring) {
    minX = Math.min(minX, x);
    minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x);
    maxZ = Math.max(maxZ, z);
  }
  return [minX, minZ, maxX, maxZ];
}

/** Shoelace area (m²). */
export function polygonArea(ring: [number, number][]): number {
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) sum += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  return Math.abs(sum) / 2;
}

/** Vertex-average centre (adequate for distance sorting). */
export function polygonCentroid(ring: [number, number][]): [number, number] {
  let x = 0;
  let z = 0;
  for (const [px, pz] of ring) {
    x += px;
    z += pz;
  }
  return [x / ring.length, z / ring.length];
}
