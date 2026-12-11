import { landmarkPlacements } from './Landmarks';
import type { BuildingRecord, GameMap } from './MapData';
import { hash01, PointIndex, PolygonIndex, polygonArea, RoadSurfaceIndex } from './MapSpatial';

/**
 * Chooses which OSM buildings become real `elf-cottage` houses instead of
 * extruded blocks, and how each cottage sits on its lot.
 *
 * Computed once by WorldBuilder and shared, so every consumer agrees:
 * WorldBuilder drops the chosen footprints from the merged building mesh,
 * StreetDressing instances a cottage on each, DeliveryRoute picks delivery
 * houses from them, and the Game registers each site's
 * {@link HouseSite.collider} with Rapier so the sleigh still bounces off the
 * house.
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
 * **Infill homes** ({@link findInfillSites}, playtest round 5: "place more
 * homes everywhere … in empty areas"): new cottages on open frontage along
 * residential and minor streets — never on a road, in a building, a park,
 * the river or a landmark's grounds — facing the street with a front yard.
 * They have no OSM building (`buildingIndex` -1, `infill` true) but are
 * otherwise identical sites: drawn, collided with and deliverable.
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
  /** Full model height including the chimney (defaults to the ridge height). */
  readonly height?: number;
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

/** One cottage: a converted OSM building, or a new infill home on open land. */
export interface HouseSite {
  /** Index into `map.buildings`, or -1 for an infill home (no OSM building). */
  readonly buildingIndex: number;
  /** True for a new home on open land (see {@link findInfillSites}). */
  readonly infill: boolean;
  /** Height of the model's top (chimney) above the ground (m). */
  readonly roofHeight: number;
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

/** Options for {@link findHouseSites}. */
export interface HouseSiteOptions {
  /** Also add infill homes on open frontage (default true). */
  infill?: boolean;
}

/**
 * Picks the buildings to convert, fits a cottage to each, then (by default)
 * adds infill homes on open frontage.
 *
 * @param map - Processed OSM slice.
 * @param frame - The cottage model's footprint at scale 1.
 * @param options - See {@link HouseSiteOptions}.
 * @returns Converted lots in building order, then infill homes in road order.
 */
export function findHouseSites(map: GameMap, frame: HouseModelFrame, options: HouseSiteOptions = {}): HouseSite[] {
  const lots = findLotSites(map, frame);
  return options.infill === false ? lots : lots.concat(findInfillSites(map, frame, lots));
}

/** Converts small OSM house buildings into cottage sites (see module doc). */
function findLotSites(map: GameMap, frame: HouseModelFrame): HouseSite[] {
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
      infill: false,
      roofHeight: (frame.height ?? frame.ridgeHeight) * scale,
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

// ---- Infill homes (new cottages on open frontage) ---------------------------

/** Streets that get infill homes: neighbourhood and collector streets, not arterials. */
const INFILL_CLASSES = new Set(['residential', 'unclassified', 'living_street', 'tertiary', 'secondary']);
/** Candidate stations along each street (m): one cottage plus a side yard per ~17 m of frontage. */
const INFILL_SPACING = 17;
/** Share of clear stations that get a home: leaves some open snow between houses. */
const INFILL_ACCEPT = 0.72;
/** Front yard depth (m) between the road edge and the cottage's porch: sidewalk + a little lawn. */
const INFILL_FRONT_YARD = 4;
/** Infill scale range: bungalow to storey-and-a-half (see MIN_SCALE / MAX_SCALE). */
const INFILL_SCALE_MIN = 0.82;
const INFILL_SCALE_MAX = 1.05;
/** Clearances (m) the fitted cottage keeps: to buildings, roads (porch corners), water. */
const INFILL_BUILDING_GAP = 1.5;
const INFILL_ROAD_GAP = 1.0;
const INFILL_WATER_GAP = 3;
/** Minimum centre distance (m) between any two cottages (8 m houses with side yards). */
const INFILL_MIN_SPACING = 13;
/** Keep-outs (m): spawn street, the Old Market Square market, The Forks rink lawn, landmark grounds. */
const INFILL_SPAWN_CLEAR = 200;
const INFILL_KEEP_OUT: readonly [number, number, number][] = [
  [-363, -599, 30], // Old Market Square market (StreetDressing MARKET_CENTRE)
  [340, 640, 90], // The Forks rink + Santa's stable corner (StreetDressing RINK_POSITION)
];
const INFILL_LANDMARK_CLEAR = 75;
/** Upper bound on infill homes (instance and collider budget). */
const INFILL_CAP = 900;

/**
 * Places new cottages on open frontage (see module doc): walks every
 * eligible street both sides every {@link INFILL_SPACING} m, fits a cottage
 * whose porch sits {@link INFILL_FRONT_YARD} m behind the road edge, and
 * keeps it only if its whole (padded) footprint is clear of roads,
 * buildings, parks, water, landmark grounds and other cottages.
 *
 * @param map - Processed OSM slice.
 * @param frame - The cottage model's footprint at scale 1.
 * @param existing - Sites already placed (converted lots); infill keeps its distance.
 * @returns New sites (deterministic): road order, or nearest-to-spawn first when capped.
 */
export function findInfillSites(map: GameMap, frame: HouseModelFrame, existing: readonly HouseSite[]): HouseSite[] {
  const [spawnX, spawnZ] = map.meta.spawn;
  const roads = new RoadSurfaceIndex(map.roads);
  const buildings = new PolygonIndex(map.buildings.map((building) => building.footprint), 20, INFILL_BUILDING_GAP);
  const parks = new PolygonIndex(map.parks.map((park) => park.points), 50, 1);
  const water = new PolygonIndex(map.water.map((area) => area.points), 50, INFILL_WATER_GAP);
  const keepOut: [number, number, number][] = [...INFILL_KEEP_OUT];
  for (const landmark of landmarkPlacements(map)) {
    if (landmark.insideBounds) keepOut.push([landmark.x, landmark.z, INFILL_LANDMARK_CLEAR]);
  }
  const homes = new PointIndex(INFILL_MIN_SPACING);
  for (const site of existing) homes.add(site.x, site.z);

  const sites: HouseSite[] = [];
  map.roads.forEach((road, roadId) => {
    if (!INFILL_CLASSES.has(road.class)) return;
    const points = road.points;
    let travelled = 0;
    let next = INFILL_SPACING / 2;
    let station = 0;
    for (let i = 0; i + 1 < points.length; i++) {
      const [ax, az] = points[i];
      const [bx, bz] = points[i + 1];
      const length = Math.hypot(bx - ax, bz - az);
      if (length < 1e-6) continue;
      const tx = (bx - ax) / length;
      const tz = (bz - az) / length;
      for (; next <= travelled + length; next += INFILL_SPACING, station++) {
        const along = next - travelled;
        for (const side of [1, -1]) {
          const slot = station * 2 + (side > 0 ? 0 : 1);
          if (hash01(roadId, slot, 211) > INFILL_ACCEPT) continue;
          const scale = INFILL_SCALE_MIN + hash01(roadId, slot, 212) * (INFILL_SCALE_MAX - INFILL_SCALE_MIN);
          const halfX = (frame.width / 2) * scale;
          const halfZ = (frame.depth / 2) * scale;
          // Away from the street: n = left normal × side; the front door faces back along -n.
          const nx = -tz * side;
          const nz = tx * side;
          const offset = road.width / 2 + INFILL_FRONT_YARD + halfZ;
          const x = ax + tx * along + nx * offset;
          const z = az + tz * along + nz * offset;
          if (Math.hypot(x - spawnX, z - spawnZ) < INFILL_SPAWN_CLEAR) continue;
          if (keepOut.some(([kx, kz, radius]) => Math.hypot(x - kx, z - kz) < radius)) continue;
          if (homes.hasWithin(x, z, INFILL_MIN_SPACING)) continue;
          const frontX = -nx;
          const frontZ = -nz;
          if (!infillClear(x, z, frontX, frontZ, halfX, halfZ, roads, buildings, parks, water)) continue;
          homes.add(x, z);
          const yaw = Math.atan2(frontX, frontZ);
          sites.push({
            buildingIndex: -1,
            infill: true,
            roofHeight: (frame.height ?? frame.ridgeHeight) * scale,
            x,
            z,
            yaw,
            scale,
            facesRoad: true,
            collider: { x, z, halfX, halfZ, height: frame.ridgeHeight * scale, yaw },
          });
        }
      }
      travelled += length;
    }
  });
  if (sites.length <= INFILL_CAP) return sites;
  // Over budget: keep the homes nearest spawn, where the shifts are driven.
  const distance = (site: HouseSite): number => Math.hypot(site.x - spawnX, site.z - spawnZ);
  return sites.sort((a, b) => distance(a) - distance(b)).slice(0, INFILL_CAP);
}

/** True if a cottage footprint (padded by 0.5 m) at (x, z) facing (frontX, frontZ) is open land. */
function infillClear(
  x: number,
  z: number,
  frontX: number,
  frontZ: number,
  halfX: number,
  halfZ: number,
  roads: RoadSurfaceIndex,
  buildings: PolygonIndex,
  parks: PolygonIndex,
  water: PolygonIndex,
): boolean {
  const rightX = frontZ;
  const rightZ = -frontX;
  const reachX = halfX + 0.5;
  const reachZ = halfZ + 0.5;
  for (const [sx, sz] of INFILL_PROBES) {
    const px = x + rightX * reachX * sx + frontX * reachZ * sz;
    const pz = z + rightZ * reachX * sx + frontZ * reachZ * sz;
    if (roads.surfaceDistance(px, pz) < INFILL_ROAD_GAP) return false;
    if (buildings.blocked(px, pz, INFILL_BUILDING_GAP)) return false;
    if (parks.blocked(px, pz, 0) || water.blocked(px, pz, INFILL_WATER_GAP)) return false;
  }
  return true;
}

/** Centre, corners and edge midpoints (half-extent units) for the infill footprint test. */
const INFILL_PROBES: readonly [number, number][] = [
  [0, 0], [-1, -1], [1, -1], [1, 1], [-1, 1], [0, 1], [0, -1], [1, 0], [-1, 0], [0.5, 0.5], [-0.5, 0.5], [0.5, -0.5], [-0.5, -0.5],
];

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
