import type { BuildingRecord, GameMap } from './MapData';
import { hash01, PolygonIndex, polygonArea, RoadSurfaceIndex } from './MapSpatial';

/**
 * Chooses which OSM buildings become real `elf-cottage` houses instead of
 * extruded blocks, and how each cottage sits on its lot.
 *
 * Used twice with the same inputs (so both agree, deterministically):
 * WorldBuilder drops the chosen footprints from the merged building mesh,
 * StreetDressing instances a cottage on each, and the Game registers each
 * site's {@link HouseSite.collider} with Rapier so the sleigh still bounces
 * off the house.
 *
 * Rules (real-world reasoning in the constants below):
 * - **Type**: explicit house tags (house, detached, bungalow, …), or the
 *   generic `yes` / `residential` tag on a small lot that fronts a
 *   residential street and is not wedged against a downtown block (most of
 *   Winnipeg's untagged small buildings are houses; the ones on arterials
 *   next to warehouses are shops and stay brick).
 * - **Size**: 50–260 m² footprint, a compact roughly rectangular shape.
 * - **Pose**: centred on the footprint's minimum-area oriented bounding box
 *   (OBB), snapped to its axes, front door (+Z of the model) toward the
 *   nearest road, else toward the footprint's longest edge.
 * - **Scale**: uniform, the largest that fits the OBB, clamped to house
 *   sizes; a lot that would push the cottage onto a road or into a
 *   neighbouring building is not converted (it stays an extruded house).
 *
 * Coordinates: local metres, +x east, +z south. Yaw rotates model +Z to
 * world direction (sin yaw, cos yaw), matching StreetDressing placements.
 */

/** Footprint of the cottage model at scale 1 (metres, model frame: +Z = front door). */
export interface HouseModelFrame {
  /** Extent across the front (model X), eaves to eaves. */
  readonly width: number;
  /** Extent front to back (model Z), including the porch steps. */
  readonly depth: number;
  /** Ridge height (the solid roof line; the chimney pokes above it). */
  readonly ridgeHeight: number;
}

/** Oriented box collider for one cottage (world space). */
export interface HouseCollider {
  /** Centre on the ground (m). */
  readonly x: number;
  readonly z: number;
  /** Half extents along the box's local X / Z (m). */
  readonly halfX: number;
  readonly halfZ: number;
  /** Box height from the ground (m). */
  readonly height: number;
  /** Rotation about +Y (rad), same convention as {@link HouseSite.yaw}. */
  readonly yaw: number;
}

/** One building converted to a cottage. */
export interface HouseSite {
  /** Index into `map.buildings`. */
  readonly buildingIndex: number;
  /** Cottage origin (centre of its bounds, on the ground). */
  readonly x: number;
  readonly z: number;
  /** Rotation about +Y (rad): model +Z (front door) faces (sin yaw, cos yaw). */
  readonly yaw: number;
  /** Uniform model scale. */
  readonly scale: number;
  /** Solid volume the sleigh collides with. */
  readonly collider: HouseCollider;
  /** True when the front faces a road (false: faces the longest footprint edge). */
  readonly facesRoad: boolean;
}

// ---- Selection rules -------------------------------------------------------

/** Tags that always mean a detached / small house. */
const HOUSE_TAGS = new Set([
  'house', 'detached', 'semidetached_house', 'semidetached', 'terrace', 'bungalow', 'cabin', 'hut',
]);
/** Generic tags that are houses when the lot looks residential (see module doc). */
const GENERIC_TAGS = new Set(['yes', 'residential']);
/** Footprint area window (m²): a garage is < 50; a Winnipeg house 80–160; 260 is a big infill duplex. */
const MIN_AREA = 50;
const MAX_AREA = 260;
/** Street classes a generic-tag house may front (arterial frontage is shops). */
const RESIDENTIAL_ROADS = new Set(['residential', 'unclassified', 'living_street', 'service']);
/** A generic-tag lot within this distance (m) of a big block is downtown, not a house. */
const BIG_NEIGHBOUR_RADIUS = 12;
/** Footprint area (m²) that counts as a "big block" (warehouse, apartment, office). */
const BIG_BUILDING_AREA = 500;
/** Footprint must fill this share of its OBB (rejects L-shapes and slivers). */
const MIN_RECTANGULARITY = 0.65;
/** OBB aspect ratio limit: longer lots are row houses or garages-with-sheds. */
const MAX_ASPECT = 2.8;

/**
 * Scale clamp. At 1.0 the cottage is ~7.9 m wide, ~7.1 m to the ridge: a
 * storey-and-a-half Winnipeg house. 0.72 is a small bungalow (5.7 m wide);
 * 1.2 a large two-storey (9.5 m wide, 8.5 m ridge) — never a giant.
 */
const MIN_SCALE = 0.72;
const MAX_SCALE = 1.2;
/** Lots whose fitted scale falls below MIN_SCALE by more than this factor stay extruded. */
const MAX_OVERHANG = 0.85;
/** The fitted cottage keeps this gap (m) to every road surface edge. */
const ROAD_GAP = 0.5;
/** The fitted cottage may not overlap another building by more than this (m). */
const NEIGHBOUR_TOLERANCE = 0.3;
/** "Faces a road" search: roads beyond this many metres from the centre don't count. */
const ROAD_SEARCH = 30;

/**
 * Picks the buildings to convert and fits a cottage to each.
 *
 * @param map - Processed OSM slice.
 * @param frame - The cottage model's footprint at scale 1.
 * @returns One site per converted building, in building order.
 */
export function findHouseSites(map: GameMap, frame: HouseModelFrame): HouseSite[] {
  const roads = new RoadSurfaceIndex(map.roads);
  const footprints = map.buildings.map((building) => building.footprint);
  const buildings = new PolygonIndex(footprints, 20, 3);
  const areas = footprints.map(polygonArea);
  const big = new PolygonIndex(
    footprints.filter((_, index) => areas[index] > BIG_BUILDING_AREA),
    40,
    BIG_NEIGHBOUR_RADIUS,
  );

  const sites: HouseSite[] = [];
  const nearest: [number, number] = [0, 0];
  map.buildings.forEach((building, index) => {
    const area = areas[index];
    if (area < MIN_AREA || area > MAX_AREA) return;
    const tagged = HOUSE_TAGS.has(building.type);
    if (!tagged && !GENERIC_TAGS.has(building.type)) return;

    const box = orientedBox(building.footprint);
    if (area / (4 * box.halfU * box.halfV) < MIN_RECTANGULARITY) return;
    if (Math.max(box.halfU, box.halfV) / Math.min(box.halfU, box.halfV) > MAX_ASPECT) return;

    const road = roads.nearest(box.x, box.z, nearest);
    if (!tagged) {
      if (!RESIDENTIAL_ROADS.has(road.roadClass)) return;
      if (big.blocked(box.x, box.z, BIG_NEIGHBOUR_RADIUS)) return;
    }

    // Front axis: the OBB axis (±u or ±v) best aligned with the way to the
    // road; with no road near, the normal of the longest edge (±v, since u
    // runs along the long side by construction), side picked by hash.
    const ux = Math.cos(box.angle);
    const uz = Math.sin(box.angle);
    let frontX: number;
    let frontZ: number;
    const facesRoad = road.distance <= ROAD_SEARCH;
    if (facesRoad) {
      const toX = nearest[0] - box.x;
      const toZ = nearest[1] - box.z;
      const alongU = toX * ux + toZ * uz;
      const alongV = -toX * uz + toZ * ux;
      if (Math.abs(alongU) >= Math.abs(alongV)) {
        frontX = Math.sign(alongU) * ux;
        frontZ = Math.sign(alongU) * uz;
      } else {
        frontX = -Math.sign(alongV) * uz;
        frontZ = Math.sign(alongV) * ux;
      }
    } else {
      const side = hash01(index, 0, 61) < 0.5 ? 1 : -1;
      frontX = -uz * side;
      frontZ = ux * side;
    }
    // Half extents across (model X) and along (model Z) the front axis.
    const frontIsU = Math.abs(frontX * ux + frontZ * uz) > 0.5;
    const halfAcross = frontIsU ? box.halfV : box.halfU;
    const halfAlong = frontIsU ? box.halfU : box.halfV;

    const fit = Math.min((2 * halfAcross) / frame.width, (2 * halfAlong) / frame.depth);
    if (fit < MIN_SCALE * MAX_OVERHANG) return; // too small a lot: it would spill onto the neighbours
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, fit));
    const yaw = Math.atan2(frontX, frontZ);
    const halfX = (frame.width / 2) * scale;
    const halfZ = (frame.depth / 2) * scale;

    // The fitted cottage (corners + edge midpoints) must stay off roads and
    // out of every other building.
    const rightX = frontZ; // model +X in world space: R_y(yaw)·(1, 0, 0)
    const rightZ = -frontX;
    for (const [sx, sz] of PROBES) {
      const px = box.x + rightX * halfX * sx + frontX * halfZ * sz;
      const pz = box.z + rightZ * halfX * sx + frontZ * halfZ * sz;
      if (roads.surfaceDistance(px, pz) < ROAD_GAP) return;
      let clash = false;
      buildings.forEachHit(px, pz, 0, (hit) => {
        if (hit !== index && overlapDepth(px, pz, map.buildings[hit]) > NEIGHBOUR_TOLERANCE) clash = true;
      });
      if (clash) return;
    }

    sites.push({
      buildingIndex: index,
      x: box.x,
      z: box.z,
      yaw,
      scale,
      facesRoad,
      collider: {
        x: box.x,
        z: box.z,
        // The solid is the cottage itself, clipped to the lot: what you
        // see is what you hit (the lot's spare yard stays drivable).
        halfX: Math.min(halfX, halfAcross),
        halfZ: Math.min(halfZ, halfAlong),
        height: frame.ridgeHeight * scale,
        yaw,
      },
    });
  });
  return sites;
}

/** Corner and edge-midpoint probes of the fitted cottage, in half-extent units. */
const PROBES: readonly [number, number][] = [
  [-1, -1], [1, -1], [1, 1], [-1, 1], [0, 1], [0, -1], [1, 0], [-1, 0],
];

/** Distance (m) from a point to a footprint's outline: its depth inside, for a point known to be inside. */
function overlapDepth(x: number, z: number, building: BuildingRecord): number {
  const ring = building.footprint;
  let best = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, az] = ring[j];
    const [bx, bz] = ring[i];
    const dx = bx - ax;
    const dz = bz - az;
    const lengthSq = dx * dx + dz * dz;
    const t = lengthSq > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / lengthSq)) : 0;
    best = Math.min(best, Math.hypot(x - ax - t * dx, z - az - t * dz));
  }
  return best;
}

/** Minimum-area oriented bounding box of a ring. */
export interface OrientedBox {
  /** Centre (m). */
  x: number;
  z: number;
  /** Direction of the box's u axis (rad, atan2(z, x)); u runs along the longer side. */
  angle: number;
  /** Half extent along u (≥ halfV) and along v = u rotated +90°. */
  halfU: number;
  halfV: number;
}

/**
 * Minimum-area oriented bounding box (rotating calipers over the convex
 * hull: the optimal box has a side collinear with a hull edge).
 *
 * @param ring - Footprint ring (open or closed, any winding).
 * @returns The box, with u along its longer side.
 */
export function orientedBox(ring: readonly [number, number][]): OrientedBox {
  const hull = convexHull(ring);
  let best: OrientedBox = { x: 0, z: 0, angle: 0, halfU: 0, halfV: 0 };
  let bestArea = Infinity;
  for (let i = 0; i < hull.length; i++) {
    const [ax, az] = hull[i];
    const [bx, bz] = hull[(i + 1) % hull.length];
    const length = Math.hypot(bx - ax, bz - az);
    if (length < 1e-6) continue;
    const ux = (bx - ax) / length;
    const uz = (bz - az) / length;
    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    for (const [px, pz] of hull) {
      const u = px * ux + pz * uz;
      const v = -px * uz + pz * ux;
      minU = Math.min(minU, u);
      maxU = Math.max(maxU, u);
      minV = Math.min(minV, v);
      maxV = Math.max(maxV, v);
    }
    const area = (maxU - minU) * (maxV - minV);
    if (area >= bestArea) continue;
    bestArea = area;
    const cu = (minU + maxU) / 2;
    const cv = (minV + maxV) / 2;
    const halfU = (maxU - minU) / 2;
    const halfV = (maxV - minV) / 2;
    const x = cu * ux - cv * uz;
    const z = cu * uz + cv * ux;
    // Keep u along the longer side so callers can reason about "long edge".
    best = halfU >= halfV
      ? { x, z, angle: Math.atan2(uz, ux), halfU, halfV }
      : { x, z, angle: Math.atan2(ux, -uz), halfU: halfV, halfV: halfU };
  }
  return best;
}

/** Convex hull (Andrew's monotone chain), counter-clockwise in x/z. */
function convexHull(points: readonly [number, number][]): [number, number][] {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (sorted.length < 3) return sorted;
  const cross = (o: [number, number], a: [number, number], b: [number, number]): number =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: [number, number][] = [];
  for (const point of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], point) <= 0) lower.pop();
    lower.push(point);
  }
  const upper: [number, number][] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const point = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], point) <= 0) upper.pop();
    upper.push(point);
  }
  upper.pop();
  lower.pop();
  return lower.concat(upper);
}
