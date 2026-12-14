// @ts-check
/**
 * The map pipeline: turns a raw OpenStreetMap (Overpass) dump into the
 * compact `map.json` the game loads (the `GameMap` schema in
 * src/world/MapData.ts).
 *
 * Place in the system: build time only, driven by `npm run new-city`
 * (new-city.mjs), which handles the network, files and arguments. This
 * module is pure: data in, data out, no I/O, so unit tests can run it on a
 * fixture or on the full Winnipeg dump.
 *
 * It is a faithful port of the original Python pipeline,
 * map/build_game_map.py, and reproduces the shipped Winnipeg map.json byte
 * for byte (see mapPipeline.test.ts). That forces two habits below:
 * - every rounding, distance and JSON step goes through pyCompat.mjs, which
 *   mirrors Python's numerics exactly;
 * - loops keep Python's evaluation order, because float sums and "first
 *   match wins" tie-breaks depend on it.
 * The output must be deterministic: no randomness, clocks or locale anywhere.
 *
 * Three Winnipeg-specific choices in the Python script became options:
 * the bbox (was a summary file), the spawn anchor (was Old Market Square),
 * and which rivers to rebuild from their centre lines (was "Red River").
 */

import { createHash } from 'node:crypto';
import { pyDegrees, pyDist, pyHypot, pyJsonDumps, pyRadians, pyRound } from './pyCompat.mjs';

/** @typedef {import('../../src/world/MapData').GameMap} GameMap */
/** @typedef {import('../../src/world/MapData').RoadSegment} RoadSegment */
/** @typedef {import('../../src/world/MapData').BuildingRecord} BuildingRecord */
/** @typedef {import('../../src/world/MapData').AreaRecord} AreaRecord */
/** @typedef {[number, number]} Point [x, z] in local metres (x east, z south). */
/** @typedef {{ south: number, west: number, north: number, east: number }} BBox Degrees. */
/** @typedef {{ lat: number, lon: number }} LatLon Degrees. */
/** @typedef {Record<string, string>} Tags OSM tags of one element. */
/**
 * @typedef {object} OverpassWay A raw Overpass way element.
 * @property {'way'} type
 * @property {number} id
 * @property {number[]} [nodes]
 * @property {Tags} [tags]
 */
/**
 * @typedef {object} OverpassDump A raw Overpass JSON response.
 * @property {Array<{ type: string, id: number, lat?: number, lon?: number, nodes?: number[], tags?: Tags }>} elements
 */

// ---------------------------------------------------------------------------
// Tunables (all distances in metres unless noted). Values match the Python.
// ---------------------------------------------------------------------------

/**
 * Equirectangular arc lengths: metres per degree of latitude, and of
 * longitude before the cos(lat) shrink. Well under a metre of error across a
 * few-km slice, finer than the 0.1 m output grid.
 */
const METERS_PER_DEG_LAT = 110540.0;
const METERS_PER_DEG_LON = 111320.0;

/**
 * Roadway widths by OSM highway class (about 3.5 m per lane plus shoulders on
 * the bigger classes). This is also the drivable allowlist: footways, service
 * roads, cycleways and the like are not game roads.
 */
export const ROAD_WIDTHS = new Map([
  ['motorway', 12.0],
  ['trunk', 11.0],
  ['primary', 10.0],
  ['secondary', 8.5],
  ['tertiary', 7.5],
  ['residential', 6.5],
  ['unclassified', 6.0],
  ['living_street', 6.0],
]);
/** Ramps (`*_link`) are about one lane narrower than their parent class. */
const LINK_WIDTH_PENALTY = 1.5;

/**
 * Simplification drops an interior vertex whose direction change is under
 * this angle: 3 degrees keeps roads drivably smooth; outlines tolerate 5.
 */
const ROAD_TURN_THRESHOLD_DEG = 3.0;
const AREA_TURN_THRESHOLD_DEG = 5.0;

/** Storey height plus parapet/roof allowance for `building:levels`. */
const METERS_PER_LEVEL = 3.2;
const LEVEL_ROOF_ALLOWANCE = 1.4;

/** Heights by building type when neither height nor levels are tagged. */
const TYPE_HEIGHTS = new Map([
  ['house', 4.5],
  ['detached', 4.5],
  ['garage', 4.5],
  ['shed', 4.5],
  ['hut', 4.5],
  ['bungalow', 4.5],
  ['apartments', 12.0],
  ['terrace', 12.0],
  ['semidetached_house', 12.0],
  ['office', 18.0],
  ['commercial', 18.0],
  ['retail', 18.0],
  ['hotel', 18.0],
  ['church', 15.0],
  ['cathedral', 15.0],
]);
/** Any other tagged type (warehouse, school, ...): a plain mid height. */
const DEFAULT_TYPE_HEIGHT = 8.0;
/**
 * `building=yes` (the big unlabelled downtown blocks): a base height plus a
 * -2..+4 m bump (7 buckets) from an md5 of the way id, so the skyline varies
 * yet every rebuild is identical.
 */
const YES_BASE_HEIGHT = 10.0;
const YES_VARIATION_MIN = -2;
const YES_VARIATION_BUCKETS = 7n;

/** The renderer's height band: nothing under a shed, nothing over 60 m. */
const MIN_HEIGHT = 3.0;
const MAX_HEIGHT = 60.0;

/** Footprints under 4 m^2 are kiosks, switch boxes or digitising slivers. */
export const MIN_FOOTPRINT_AREA_M2 = 4.0;

/** `leisure` values drawn as parkland. */
const PARK_LEISURE_VALUES = new Set(['park', 'garden', 'pitch', 'playground', 'nature_reserve']);

/** The ODbL credit the game must show for derived OSM data. */
export const ATTRIBUTION = 'Map data (c) OpenStreetMap contributors, available under the ODbL';

/** A leading decimal number, tolerating units ("15", "19.9 m", "12m"). */
const HEIGHT_RE = /^\s*([0-9]+(?:\.[0-9]+)?)/;

// ---------------------------------------------------------------------------
// Projection
// ---------------------------------------------------------------------------

/**
 * Rounds a metre value to the 0.1 m output grid, folding -0.0 into 0.0 so
 * the JSON stays clean (Python: `round(v, 1) + 0.0`).
 *
 * @param {number} value - Metres.
 * @returns {number} The snapped value.
 */
export function snap(value) {
  return pyRound(value, 1) + 0.0;
}

/**
 * Projects WGS84 lat/lon into local metres around an origin (the bbox
 * centre): +x east, +z south, matching the game's ground plane.
 */
export class LocalProjection {
  /**
   * Stores the origin and precomputes the longitude scale at its latitude.
   *
   * @param {number} lat0 - Origin latitude in degrees.
   * @param {number} lon0 - Origin longitude in degrees.
   */
  constructor(lat0, lon0) {
    this.lat0 = lat0;
    this.lon0 = lon0;
    this.metersPerDegLon = METERS_PER_DEG_LON * Math.cos(pyRadians(lat0));
  }

  /**
   * Projects one coordinate, snapped to the 0.1 m grid.
   *
   * @param {number} lat - Latitude in degrees.
   * @param {number} lon - Longitude in degrees.
   * @returns {Point} [x, z] in metres from the origin.
   */
  toLocal(lat, lon) {
    const x = (lon - this.lon0) * this.metersPerDegLon;
    const z = -(lat - this.lat0) * METERS_PER_DEG_LAT;
    return [snap(x), snap(z)];
  }

  /**
   * Inverse of `toLocal` (without the snapping), for writing a local point
   * back out as lat/lon, e.g. the spawn in a starter city.json.
   *
   * @param {Point} point - [x, z] in local metres.
   * @returns {LatLon} The point in degrees.
   */
  toLatLon(point) {
    return {
      lat: this.lat0 - point[1] / METERS_PER_DEG_LAT,
      lon: this.lon0 + point[0] / this.metersPerDegLon,
    };
  }
}

/**
 * Metres per degree of latitude and longitude at a latitude, using the same
 * equirectangular model as the projection (so a `--size` square really is
 * that many metres on the game's ground plane).
 *
 * @param {number} lat - Latitude in degrees.
 * @returns {{ lat: number, lon: number }} Metres per degree.
 */
export function metresPerDegree(lat) {
  return { lat: METERS_PER_DEG_LAT, lon: METERS_PER_DEG_LON * Math.cos(pyRadians(lat)) };
}

// ---------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------

/**
 * True when two points are equal (Python list equality).
 *
 * @param {Point} a - First point.
 * @param {Point} b - Second point.
 * @returns {boolean} Whether both coordinates match.
 */
function samePoint(a, b) {
  return a[0] === b[0] && a[1] === b[1];
}

/**
 * Drops consecutive duplicates: snapping can merge two OSM nodes, and a
 * zero-length segment would break the turn-angle test.
 *
 * @param {Point[]} points - Polyline or ring.
 * @returns {Point[]} The points without consecutive repeats.
 */
export function dedupeConsecutive(points) {
  /** @type {Point[]} */
  const result = [];
  for (const pt of points) {
    if (result.length === 0 || !samePoint(pt, result[result.length - 1])) result.push(pt);
  }
  return result;
}

/**
 * Direction change at vertex b of the polyline a-b-c.
 *
 * @param {Point} a - Previous point.
 * @param {Point} b - The vertex.
 * @param {Point} c - Next point.
 * @returns {number | null} Turn in degrees, or null when a neighbouring
 *   segment has zero length (treated as "keep the vertex").
 */
export function turnAngleDeg(a, b, c) {
  const abx = b[0] - a[0];
  const abz = b[1] - a[1];
  const bcx = c[0] - b[0];
  const bcz = c[1] - b[1];
  const lenAb = pyHypot(abx, abz);
  const lenBc = pyHypot(bcx, bcz);
  if (lenAb === 0 || lenBc === 0) return null;
  // Clamp against float drift just outside acos's domain.
  const cos = (abx * bcx + abz * bcz) / (lenAb * lenBc);
  return pyDegrees(Math.acos(clamp(cos, -1.0, 1.0)));
}

/**
 * Python's `max(lo, min(hi, v))`.
 *
 * @param {number} v - Value.
 * @param {number} lo - Lower bound.
 * @param {number} hi - Upper bound.
 * @returns {number} The clamped value.
 */
function clamp(v, lo, hi) {
  const capped = v < hi ? v : hi;
  return capped > lo ? capped : lo;
}

/**
 * One-pass simplification: keeps an interior vertex only when the turn
 * through it (measured against its original neighbours) reaches the
 * threshold. The ends always stay, since they anchor intersections.
 *
 * @param {Point[]} points - Polyline or open ring.
 * @param {number} thresholdDeg - Minimum turn to keep a vertex.
 * @returns {Point[]} The simplified points.
 */
export function simplifyPolyline(points, thresholdDeg) {
  if (points.length <= 2) return [...points];
  /** @type {Point[]} */
  const kept = [points[0]];
  for (let i = 1; i < points.length - 1; i++) {
    const angle = turnAngleDeg(points[i - 1], points[i], points[i + 1]);
    if (angle === null || angle >= thresholdDeg) kept.push(points[i]);
  }
  kept.push(points[points.length - 1]);
  return kept;
}

/**
 * Drops a ring's repeated closing vertex; the game closes rings itself.
 *
 * @param {Point[]} points - Ring, possibly closed.
 * @returns {Point[]} The open ring.
 */
export function openRing(points) {
  if (points.length > 1 && samePoint(points[0], points[points.length - 1])) return points.slice(0, -1);
  return points;
}

/**
 * Polygon area by the shoelace formula (open or closed rings).
 *
 * @param {Point[]} points - Ring in local metres.
 * @returns {number} Area in square metres.
 */
export function shoelaceArea(points) {
  const n = points.length;
  if (n < 3) return 0.0;
  let total = 0.0;
  for (let i = 0; i < n; i++) {
    const [x1, z1] = points[i];
    const [x2, z2] = points[(i + 1) % n];
    total += x1 * z2 - x2 * z1;
  }
  return Math.abs(total) / 2.0;
}

/**
 * Length of a polyline.
 *
 * @param {Point[]} points - Polyline in local metres.
 * @returns {number} Length in kilometres.
 */
export function polylineLengthKm(points) {
  let total = 0.0;
  for (let i = 0; i < points.length - 1; i++) {
    total += pyHypot(points[i + 1][0] - points[i][0], points[i + 1][1] - points[i][1]);
  }
  return total / 1000.0;
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

/**
 * Reads one tag, ignoring inherited object properties so a tag value like
 * "constructor" can never resolve to a prototype member.
 *
 * @param {Tags | undefined} tags - The element's tags.
 * @param {string} key - Tag key.
 * @returns {string | undefined} The value, if tagged.
 */
function tag(tags, key) {
  return tags !== undefined && Object.hasOwn(tags, key) ? tags[key] : undefined;
}

/**
 * Splits an Overpass dump into a node lookup and the ways in file order
 * (order is kept so the output is deterministic). Relations are ignored:
 * the game has no multipolygon support.
 *
 * @param {OverpassDump} dump - Parsed Overpass JSON.
 * @returns {{ nodes: Map<number, [number, number]>, ways: OverpassWay[] }}
 *   Node id -> [lat, lon], and the way elements.
 */
export function indexOverpass(dump) {
  /** @type {Map<number, [number, number]>} */
  const nodes = new Map();
  /** @type {OverpassWay[]} */
  const ways = [];
  for (const element of dump.elements) {
    if (element.type === 'node' && element.lat !== undefined && element.lon !== undefined) {
      nodes.set(element.id, [element.lat, element.lon]);
    } else if (element.type === 'way') {
      ways.push(/** @type {OverpassWay} */ (element));
    }
  }
  return { nodes, ways };
}

/**
 * Projects a way's nodes into local points.
 *
 * @param {OverpassWay} way - The way.
 * @param {Map<number, [number, number]>} nodes - Node lookup.
 * @param {LocalProjection} proj - The slice projection.
 * @returns {Point[] | null} Snapped, de-duplicated points, or null when a
 *   node is missing from the dump (skipped rather than drawn with a hole).
 */
function wayToPoints(way, nodes, proj) {
  /** @type {Point[]} */
  const points = [];
  for (const ref of way.nodes ?? []) {
    const latlon = nodes.get(ref);
    if (latlon === undefined) return null;
    points.push(proj.toLocal(latlon[0], latlon[1]));
  }
  return dedupeConsecutive(points);
}

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

/**
 * Render width for a highway class, or null when it is not a game road.
 *
 * @param {string} highwayClass - The `highway` tag value.
 * @returns {number | null} Width in metres.
 */
export function roadWidth(highwayClass) {
  const width = ROAD_WIDTHS.get(highwayClass);
  if (width !== undefined) return width;
  if (highwayClass.endsWith('_link')) {
    const parent = ROAD_WIDTHS.get(highwayClass.slice(0, -'_link'.length));
    if (parent !== undefined) return parent - LINK_WIDTH_PENALTY;
  }
  return null;
}

/**
 * The street's display name. Bilingual streets (Winnipeg's St. Boniface)
 * combine both languages in `name`; `name:en` holds the clean English form.
 *
 * @param {Tags | undefined} tags - The way's tags.
 * @returns {string} The name, or "" for unnamed ways such as ramps.
 */
function streetName(tags) {
  return tag(tags, 'name:en') || tag(tags, 'name') || '';
}

/**
 * The road layer: allowlisted highway classes, simplified at 3 degrees.
 *
 * @param {OverpassWay[]} ways - All ways.
 * @param {Map<number, [number, number]>} nodes - Node lookup.
 * @param {LocalProjection} proj - The slice projection.
 * @returns {{ roads: RoadSegment[], totalKm: number }} Roads and their total length.
 */
function extractRoads(ways, nodes, proj) {
  /** @type {RoadSegment[]} */
  const roads = [];
  let totalKm = 0.0;
  for (const way of ways) {
    const highwayClass = tag(way.tags, 'highway');
    if (highwayClass === undefined) continue;
    const width = roadWidth(highwayClass);
    if (width === null) continue;
    const raw = wayToPoints(way, nodes, proj);
    if (raw === null || raw.length < 2) continue;
    const points = simplifyPolyline(raw, ROAD_TURN_THRESHOLD_DEG);
    totalKm += polylineLengthKm(points);
    roads.push({ class: highwayClass, width, name: streetName(way.tags), points });
  }
  return { roads, totalKm };
}

/**
 * Leading decimal number of a tag value, or null.
 *
 * @param {string} value - Raw tag text.
 * @returns {number | null} The number.
 */
function parseLeadingNumber(value) {
  const match = HEIGHT_RE.exec(value);
  return match === null ? null : Number(match[1]);
}

/**
 * The -2..+4 m `building=yes` height bump from an md5 of the way id.
 *
 * @param {number} wayId - OSM way id.
 * @returns {number} Offset in metres.
 */
export function stableHeightVariation(wayId) {
  const digest = createHash('md5').update(String(wayId), 'utf8').digest('hex');
  const bucket = BigInt(`0x${digest}`) % YES_VARIATION_BUCKETS;
  return YES_VARIATION_MIN + Number(bucket);
}

/**
 * A building's height: `height` tag, else `building:levels` x 3.2 + 1.4,
 * else by type (with the hashed bump for `building=yes`); clamped to
 * [3, 60] m (which also tames survey outliers) and snapped to 0.1 m.
 *
 * @param {OverpassWay} way - The building way.
 * @returns {number} Height in metres.
 */
export function resolveHeight(way) {
  /** @type {number | null} */
  let height = null;
  const heightTag = tag(way.tags, 'height');
  if (heightTag !== undefined) height = parseLeadingNumber(heightTag);
  const levelsTag = tag(way.tags, 'building:levels');
  if (height === null && levelsTag !== undefined) {
    // "2;3" style multi-values: the first part counts.
    const levels = parseLeadingNumber(levelsTag.split(';')[0]);
    if (levels !== null) height = levels * METERS_PER_LEVEL + LEVEL_ROOF_ALLOWANCE;
  }
  if (height === null) {
    const type = tag(way.tags, 'building') ?? 'yes';
    height =
      type === 'yes'
        ? YES_BASE_HEIGHT + stableHeightVariation(way.id)
        : (TYPE_HEIGHTS.get(type) ?? DEFAULT_TYPE_HEIGHT);
  }
  return snap(clamp(height, MIN_HEIGHT, MAX_HEIGHT));
}

/**
 * The building layer: footprints opened, simplified at 5 degrees, slivers
 * dropped. The area test runs after simplification so it measures exactly
 * what the game will receive.
 *
 * @param {OverpassWay[]} ways - All ways.
 * @param {Map<number, [number, number]>} nodes - Node lookup.
 * @param {LocalProjection} proj - The slice projection.
 * @returns {{ buildings: BuildingRecord[], dropped: number }} Buildings and
 *   how many were too small or degenerate.
 */
function extractBuildings(ways, nodes, proj) {
  /** @type {BuildingRecord[]} */
  const buildings = [];
  let dropped = 0;
  for (const way of ways) {
    const type = tag(way.tags, 'building');
    if (type === undefined) continue;
    const raw = wayToPoints(way, nodes, proj);
    if (raw === null) continue;
    const ring = openRing(raw);
    if (ring.length < 3) {
      dropped += 1;
      continue;
    }
    const footprint = simplifyPolyline(ring, AREA_TURN_THRESHOLD_DEG);
    if (shoelaceArea(footprint) < MIN_FOOTPRINT_AREA_M2) {
      dropped += 1;
      continue;
    }
    buildings.push({ height: resolveHeight(way), type, footprint });
  }
  return { buildings, dropped };
}

/**
 * A filled-polygon layer (water or parks) from ways whose `tagKey` value
 * passes `accept`.
 *
 * @param {OverpassWay[]} ways - All ways.
 * @param {Map<number, [number, number]>} nodes - Node lookup.
 * @param {LocalProjection} proj - The slice projection.
 * @param {string} tagKey - "natural" for water, "leisure" for parks.
 * @param {(value: string) => boolean} accept - Value filter.
 * @returns {AreaRecord[]} Open-ring outlines.
 */
function extractAreas(ways, nodes, proj, tagKey, accept) {
  /** @type {AreaRecord[]} */
  const areas = [];
  for (const way of ways) {
    const value = tag(way.tags, tagKey);
    if (value === undefined || !accept(value)) continue;
    const raw = wayToPoints(way, nodes, proj);
    if (raw === null) continue;
    const ring = openRing(raw);
    if (ring.length < 3) continue;
    areas.push({ points: simplifyPolyline(ring, AREA_TURN_THRESHOLD_DEG) });
  }
  return areas;
}

// ---------------------------------------------------------------------------
// Rivers mapped only as a centre line
// ---------------------------------------------------------------------------
//
// Big rivers' banks are usually OSM multipolygon relations, which the query
// (ways only) does not fetch; only the waterway=river centre line arrives.
// Without a polygon, bridges stand over dry land. So named rivers can be
// rebuilt from the centre line: widened to a typical bank width, pulled in
// wherever buildings or streets come close.

/** Half-width of the open river (Winnipeg's Red River is ~120-140 m wide). */
const RIVER_HALF_WIDTH = 64.0;
/** Narrowest half-width, and the gap the bank keeps to buildings/streets. */
const RIVER_MIN_HALF_WIDTH = 28.0;
const RIVER_BANK_MARGIN = 8.0;
/** Centre-line resampling step, and the probe step out to each bank. */
const RIVER_SAMPLE_STEP = 15.0;
const RIVER_PROBE_STEP = 2.0;
/** Smoothing windows (samples): erode, then average, so banks never poke into a street. */
const RIVER_ERODE = 2;
const RIVER_SMOOTH = 3;
/** Only the reach within this distance of the slice is rebuilt. */
const RIVER_REACH_MARGIN = 300.0;
/** Buildings/streets this close to the centre line are on the water (bridges, piers). */
const RIVER_ON_WATER = 15.0;
/** A river-water polygon ending this close to the centre line is a tributary mouth. */
const RIVER_MOUTH_JOIN = 160.0;
/** Path classes that may run along the bank without narrowing the river. */
const RIVER_IGNORED_ROADS = new Set(['footway', 'path', 'cycleway', 'steps', 'pedestrian', 'track', 'bridleway']);
/** Obstacle grid cell size for the bank probes. */
const GRID_CELL = 50.0;

/**
 * Resamples a polyline at roughly even spacing, keeping both ends.
 *
 * @param {Point[]} points - Polyline.
 * @param {number} step - Target spacing.
 * @returns {Point[]} The resampled points (unsnapped).
 */
function resample(points, step) {
  /** @type {Point[]} */
  const out = [points[0]];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const count = Math.max(1, Math.ceil(pyDist(a, b) / step));
    for (let k = 1; k <= count; k++) {
      const t = k / count;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return out;
}

/**
 * Even-odd point-in-polygon test.
 *
 * @param {number} x - Probe x.
 * @param {number} z - Probe z.
 * @param {Point[]} ring - Polygon ring.
 * @returns {boolean} Whether the point is inside.
 */
function pointInRing(x, z, ring) {
  let inside = false;
  let j = ring.length - 1;
  for (let i = 0; i < ring.length; i++) {
    const [xi, zi] = ring[i];
    const [xj, zj] = ring[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
    j = i;
  }
  return inside;
}

/**
 * Distance from a point to a segment.
 *
 * @param {number} x - Point x.
 * @param {number} z - Point z.
 * @param {Point} a - Segment start.
 * @param {Point} b - Segment end.
 * @returns {number} The distance.
 */
function segmentDistance(x, z, a, b) {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const length2 = dx * dx + dz * dz;
  const t = length2 === 0 ? 0.0 : clamp(((x - a[0]) * dx + (z - a[1]) * dz) / length2, 0.0, 1.0);
  return pyHypot(x - a[0] - dx * t, z - a[1] - dz * t);
}

/**
 * Distance from a point to a polyline (first minimum wins, as in Python).
 *
 * @param {number} x - Point x.
 * @param {number} z - Point z.
 * @param {Point[]} points - Polyline with at least two points.
 * @returns {number} The distance.
 */
function polylineDistance(x, z, points) {
  let best = Infinity;
  for (let i = 0; i < points.length - 1; i++) {
    const d = segmentDistance(x, z, points[i], points[i + 1]);
    if (d < best) best = d;
  }
  return best;
}

/**
 * Smallest distance from any of `probes` to the polyline.
 *
 * @param {Point[]} probes - Points to measure.
 * @param {Point[]} line - Polyline.
 * @returns {number} The smallest distance.
 */
function nearestDistance(probes, line) {
  let best = Infinity;
  for (const p of probes) {
    const d = polylineDistance(p[0], p[1], line);
    if (d < best) best = d;
  }
  return best;
}

/** Buildings and street segments bucketed into 50 m cells, for the bank probes. */
class ObstacleGrid {
  /** Starts empty. */
  constructor() {
    /** @type {Map<string, Array<{ ring: Point[] } | { a: Point, b: Point, half: number }>>} */
    this.cells = new Map();
  }

  /**
   * Adds an item to every cell its bounds touch.
   *
   * @param {number} minX - Bounds.
   * @param {number} minZ - Bounds.
   * @param {number} maxX - Bounds.
   * @param {number} maxZ - Bounds.
   * @param {{ ring: Point[] } | { a: Point, b: Point, half: number }} item - The obstacle.
   */
  insert(minX, minZ, maxX, maxZ, item) {
    for (let cx = Math.floor(minX / GRID_CELL); cx <= Math.floor(maxX / GRID_CELL); cx++) {
      for (let cz = Math.floor(minZ / GRID_CELL); cz <= Math.floor(maxZ / GRID_CELL); cz++) {
        const key = `${cx},${cz}`;
        const cell = this.cells.get(key);
        if (cell) cell.push(item);
        else this.cells.set(key, [item]);
      }
    }
  }

  /**
   * Adds a building footprint.
   *
   * @param {Point[]} ring - Footprint.
   */
  addRing(ring) {
    const xs = ring.map((p) => p[0]);
    const zs = ring.map((p) => p[1]);
    this.insert(Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs), { ring });
  }

  /**
   * Adds a street segment with its half-width.
   *
   * @param {Point} a - Segment start.
   * @param {Point} b - Segment end.
   * @param {number} half - Half the road width.
   */
  addSegment(a, b, half) {
    this.insert(
      Math.min(a[0], b[0]) - half,
      Math.min(a[1], b[1]) - half,
      Math.max(a[0], b[0]) + half,
      Math.max(a[1], b[1]) + half,
      { a, b, half },
    );
  }

  /**
   * Whether a probe point lands in a building or on a street.
   *
   * @param {number} x - Probe x.
   * @param {number} z - Probe z.
   * @returns {boolean} True on a hit.
   */
  hit(x, z) {
    const cell = this.cells.get(`${Math.floor(x / GRID_CELL)},${Math.floor(z / GRID_CELL)}`) ?? [];
    for (const item of cell) {
      if ('ring' in item) {
        if (pointInRing(x, z, item.ring)) return true;
      } else if (segmentDistance(x, z, item.a, item.b) <= item.half) {
        return true;
      }
    }
    return false;
  }
}

/**
 * Whether segment a-b properly crosses the polyline.
 *
 * @param {Point} a - Segment start.
 * @param {Point} b - Segment end.
 * @param {Point[]} line - Polyline.
 * @returns {boolean} True on a crossing.
 */
function crosses(a, b, line) {
  /**
   * Signed area of p-q-r (orientation test).
   *
   * @param {Point} p - First point.
   * @param {Point} q - Second point.
   * @param {Point} r - Third point.
   * @returns {number} Positive, negative, or zero when collinear.
   */
  const orient = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  for (let i = 0; i < line.length - 1; i++) {
    const c = line[i];
    const d = line[i + 1];
    if (orient(a, b, c) * orient(a, b, d) < 0 && orient(c, d, a) * orient(c, d, b) < 0) return true;
  }
  return false;
}

/**
 * The point of a polyline closest to p.
 *
 * @param {Point} p - The point.
 * @param {Point[]} line - Polyline with at least two points.
 * @returns {Point} The closest point (unsnapped).
 */
function closestOn(p, line) {
  let bestDist = Infinity;
  /** @type {Point} */
  let best = line[0];
  for (let i = 0; i < line.length - 1; i++) {
    const a = line[i];
    const b = line[i + 1];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const length2 = dx * dx + dz * dz;
    const t = length2 === 0 ? 0.0 : clamp(((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / length2, 0.0, 1.0);
    /** @type {Point} */
    const q = [a[0] + dx * t, a[1] + dz * t];
    const d = pyDist(p, q);
    if (d < bestDist) {
      bestDist = d;
      best = q;
    }
  }
  return best;
}

/**
 * Rebuilds bank polygons for the named rivers the dump has only as centre
 * lines, plus a connector for each tributary mouth (a river-water polygon
 * ending near the centre line) so confluences are continuous.
 *
 * @param {OverpassWay[]} ways - All ways.
 * @param {Map<number, [number, number]>} nodes - Node lookup.
 * @param {LocalProjection} proj - The slice projection.
 * @param {RoadSegment[]} roads - Extracted roads (street clearance).
 * @param {BuildingRecord[]} buildings - Extracted buildings (building clearance).
 * @param {[number, number, number, number]} bboxLocal - Slice bounds in
 *   local metres (minX, minZ, maxX, maxZ).
 * @param {ReadonlySet<string>} riverNames - `name` values of the rivers to rebuild.
 * @returns {AreaRecord[]} New water polygons.
 */
function synthesizeRivers(ways, nodes, proj, roads, buildings, bboxLocal, riverNames) {
  /** @type {AreaRecord[]} */
  const areas = [];
  const [minX, minZ, maxX, maxZ] = bboxLocal;
  const margin = RIVER_REACH_MARGIN;
  /** @param {Point} p @returns {boolean} Whether p is near the slice. */
  const near = (p) => minX - margin <= p[0] && p[0] <= maxX + margin && minZ - margin <= p[1] && p[1] <= maxZ + margin;
  const riverPolys = ways
    .filter((way) => tag(way.tags, 'natural') === 'water' && tag(way.tags, 'water') === 'river')
    .map((way) => wayToPoints(way, nodes, proj));

  for (const way of ways) {
    const name = tag(way.tags, 'name');
    if (tag(way.tags, 'waterway') !== 'river' || name === undefined || !riverNames.has(name)) continue;
    const line = wayToPoints(way, nodes, proj);
    if (line === null) continue;
    const keep = [];
    for (let i = 0; i < line.length; i++) if (near(line[i])) keep.push(i);
    if (keep.length < 2) continue;
    const centre = resample(line.slice(keep[0], keep[keep.length - 1] + 1), RIVER_SAMPLE_STEP);

    // Obstacles: buildings and streets that are not themselves on the water.
    const grid = new ObstacleGrid();
    for (const building of buildings) {
      if (nearestDistance(building.footprint, centre) > RIVER_ON_WATER) grid.addRing(building.footprint);
    }
    for (const road of roads) {
      if (RIVER_IGNORED_ROADS.has(road.class)) continue;
      const pts = road.points;
      // A bridge crosses the centre line: its segments near the water don't count.
      let bridge = false;
      for (let i = 0; i < pts.length - 1 && !bridge; i++) bridge = crosses(pts[i], pts[i + 1], centre);
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        if (bridge && nearestDistance([a, b], centre) < RIVER_HALF_WIDTH + 2 * RIVER_BANK_MARGIN) continue;
        grid.addSegment(a, b, road.width / 2);
      }
    }

    // Probe out to each bank from every centre sample.
    /** @type {[number[], number[]]} */
    const widths = [[], []];
    /** @type {Point[]} */
    const normals = [];
    for (let i = 0; i < centre.length; i++) {
      const c = centre[i];
      const a = centre[Math.max(0, i - 1)];
      const b = centre[Math.min(centre.length - 1, i + 1)];
      const tx = b[0] - a[0];
      const tz = b[1] - a[1];
      const length = pyHypot(tx, tz) || 1.0;
      const nx = -tz / length;
      const nz = tx / length;
      normals.push([nx, nz]);
      for (const [sideIndex, side] of /** @type {const} */ ([[0, 1.0], [1, -1.0]])) {
        let reach = RIVER_HALF_WIDTH + RIVER_BANK_MARGIN;
        for (let d = RIVER_ON_WATER; d <= RIVER_HALF_WIDTH + RIVER_BANK_MARGIN; d += RIVER_PROBE_STEP) {
          if (grid.hit(c[0] + nx * side * d, c[1] + nz * side * d)) {
            reach = d;
            break;
          }
        }
        widths[sideIndex].push(clamp(reach - RIVER_BANK_MARGIN, RIVER_MIN_HALF_WIDTH, RIVER_HALF_WIDTH));
      }
    }
    for (const sideIndex of [0, 1]) {
      const w = widths[sideIndex];
      const eroded = w.map((_, i) => Math.min(...w.slice(Math.max(0, i - RIVER_ERODE), i + RIVER_ERODE + 1)));
      widths[sideIndex] = eroded.map((_, i) => {
        const window = eroded.slice(Math.max(0, i - RIVER_SMOOTH), i + RIVER_SMOOTH + 1);
        // Plain left-to-right sum, as Python 3.9's sum() (3.12+ compensates).
        let total = 0;
        for (const v of window) total += v;
        return total / window.length;
      });
    }
    /** @type {Point[]} */
    const left = centre.map((c, i) => [c[0] + normals[i][0] * widths[0][i], c[1] + normals[i][1] * widths[0][i]]);
    /** @type {Point[]} */
    const right = centre.map((c, i) => [c[0] - normals[i][0] * widths[1][i], c[1] - normals[i][1] * widths[1][i]]);
    /** @type {Point[]} */
    const ring = [...left, ...right.reverse()].map((p) => [snap(p[0]), snap(p[1])]);
    areas.push({ points: simplifyPolyline(dedupeConsecutive(ring), AREA_TURN_THRESHOLD_DEG) });

    // Tributary mouths: join each nearby river-water polygon's closest long
    // edge to the centre line.
    for (const raw of riverPolys) {
      if (raw === null) continue;
      const poly = openRing(raw);
      /** @type {{ d: number, a: Point, b: Point } | null} */
      let best = null;
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i];
        const b = poly[(i + 1) % poly.length];
        const d = polylineDistance((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, centre);
        if (pyDist(a, b) > 20 && (best === null || d < best.d)) best = { d, a, b };
      }
      if (best === null || best.d > RIVER_MOUTH_JOIN) continue;
      const pa = closestOn(best.a, centre);
      const pb = closestOn(best.b, centre);
      areas.push({ points: [best.a, best.b, pb, pa].map((p) => [snap(p[0]), snap(p[1])]) });
    }
  }
  return areas;
}

/**
 * Named rivers the map shows only as a line: `waterway=river` centre lines
 * whose in-slice vertices mostly fall outside every mapped water polygon,
 * and that were not rebuilt. The CLI suggests `--river` for these. (A river
 * whose banks are mapped, like Winnipeg's Assiniboine, is not listed.)
 *
 * @param {OverpassWay[]} ways - All ways.
 * @param {Map<number, [number, number]>} nodes - Node lookup.
 * @param {LocalProjection} proj - The slice projection.
 * @param {AreaRecord[]} water - Mapped water polygons.
 * @param {[number, number, number, number]} bboxLocal - Slice bounds in local metres.
 * @param {ReadonlySet<string>} rebuilt - River names already rebuilt.
 * @returns {string[]} Sorted unique names.
 */
function dryRivers(ways, nodes, proj, water, bboxLocal, rebuilt) {
  const [minX, minZ, maxX, maxZ] = bboxLocal;
  /** @type {Map<string, { inside: number, total: number }>} */
  const coverage = new Map();
  for (const way of ways) {
    const name = tag(way.tags, 'name');
    if (tag(way.tags, 'waterway') !== 'river' || !name || rebuilt.has(name)) continue;
    const line = wayToPoints(way, nodes, proj) ?? [];
    const counts = coverage.get(name) ?? { inside: 0, total: 0 };
    for (const [x, z] of line) {
      if (x < minX || x > maxX || z < minZ || z > maxZ) continue;
      counts.total += 1;
      if (water.some((area) => pointInRing(x, z, area.points))) counts.inside += 1;
    }
    coverage.set(name, counts);
  }
  return [...coverage]
    .filter(([, c]) => c.total >= 2 && c.inside * 2 < c.total)
    .map(([name]) => name)
    .sort();
}

// ---------------------------------------------------------------------------
// Spawn
// ---------------------------------------------------------------------------

/**
 * Whether a road is a good first street: named, and not a motorway (a new
 * player should start on a city street, not a highway ramp).
 *
 * @param {RoadSegment} road - A road record.
 * @returns {boolean} True for a preferred spawn road.
 */
export function isPreferredSpawnRoad(road) {
  return road.name !== '' && !road.class.startsWith('motorway');
}

/**
 * Picks the spawn: the road vertex nearest an anchor, facing along its road.
 * Preferred roads (named, non-motorway) are searched first; any road is the
 * fallback, then the anchor itself facing north if there are no roads.
 * Ties go to the first vertex in road order, so the choice is deterministic.
 *
 * @param {RoadSegment[]} roads - The road layer.
 * @param {Point} anchor - Target point in local metres.
 * @returns {{ spawn: Point, heading: number, street: string }} Spawn point,
 *   heading in radians (0 = north / -z, clockwise positive, the game's
 *   convention) rounded to 4 decimals, and the spawn road's name.
 */
export function chooseSpawn(roads, anchor) {
  const preferred = roads.filter(isPreferredSpawnRoad);
  const candidates = preferred.length > 0 ? preferred : roads;
  /** @type {Point} */
  let best = anchor;
  let bestHeading = 0.0;
  let bestStreet = '';
  let bestDistSq = Infinity;
  for (const road of candidates) {
    const points = road.points;
    for (let index = 0; index < points.length; index++) {
      const pt = points[index];
      const dx0 = pt[0] - anchor[0];
      const dz0 = pt[1] - anchor[1];
      const distSq = dx0 * dx0 + dz0 * dz0;
      if (distSq >= bestDistSq) continue;
      bestDistSq = distSq;
      best = pt;
      bestStreet = road.name;
      // Face towards the next vertex, or away from the previous one at the end.
      const [from, to] = index + 1 < points.length ? [pt, points[index + 1]] : [points[index - 1], pt];
      bestHeading = pyRound(Math.atan2(to[0] - from[0], -(to[1] - from[1])), 4);
    }
  }
  return { spawn: best, heading: bestHeading, street: bestStreet };
}

// ---------------------------------------------------------------------------
// Whole build
// ---------------------------------------------------------------------------

/**
 * @typedef {object} BuildOptions
 * @property {BBox} bbox - The slice in degrees; its centre is the origin.
 * @property {LatLon} [spawnAnchor] - Where to look for the spawn road.
 *   Defaults to the bbox centre.
 * @property {Iterable<string>} [rivers] - `name`s of rivers to rebuild from
 *   their centre lines (e.g. "Red River" for Winnipeg). Default none.
 */

/**
 * @typedef {object} BuildStats
 * @property {number} roadKm - Total kept road length.
 * @property {number} buildingsDropped - Footprints dropped as slivers/degenerate.
 * @property {LatLon} spawnLatLon - The spawn as lat/lon.
 * @property {number} spawnHeadingDeg - The spawn heading as a compass bearing.
 * @property {string} spawnStreet - Name of the spawn road ("" if unnamed).
 * @property {string[]} unbuiltRivers - Rivers present only as centre lines
 *   and not rebuilt (candidates for `rivers`).
 */

/**
 * Builds the whole map from a raw Overpass dump.
 *
 * @param {OverpassDump} dump - Parsed Overpass JSON.
 * @param {BuildOptions} options - Slice, spawn anchor and rivers.
 * @returns {{ map: GameMap, stats: BuildStats }} The map document and build
 *   statistics for the CLI summary.
 */
export function buildGameMap(dump, options) {
  const { bbox } = options;
  const riverNames = new Set(options.rivers ?? []);
  const { nodes, ways } = indexOverpass(dump);
  // The origin is the bbox centre, so [0, 0] means "middle of the slice".
  const lat0 = (bbox.south + bbox.north) / 2.0;
  const lon0 = (bbox.west + bbox.east) / 2.0;
  const proj = new LocalProjection(lat0, lon0);

  const { roads, totalKm } = extractRoads(ways, nodes, proj);
  const { buildings, dropped } = extractBuildings(ways, nodes, proj);
  const water = extractAreas(ways, nodes, proj, 'natural', (v) => v === 'water');
  const sw = proj.toLocal(bbox.south, bbox.west);
  const ne = proj.toLocal(bbox.north, bbox.east);
  /** @type {[number, number, number, number]} */
  const bboxLocal = [Math.min(sw[0], ne[0]), Math.min(sw[1], ne[1]), Math.max(sw[0], ne[0]), Math.max(sw[1], ne[1])];
  const unbuiltRivers = dryRivers(ways, nodes, proj, water, bboxLocal, riverNames);
  // Rebuilt rivers go after the mapped water, so earlier indices are stable.
  water.push(...synthesizeRivers(ways, nodes, proj, roads, buildings, bboxLocal, riverNames));
  const parks = extractAreas(ways, nodes, proj, 'leisure', (v) => PARK_LEISURE_VALUES.has(v));

  const anchor = options.spawnAnchor ?? { lat: lat0, lon: lon0 };
  const { spawn, heading, street } = chooseSpawn(roads, proj.toLocal(anchor.lat, anchor.lon));

  // Key order is the on-disk order (and Python's), keeping output stable.
  /** @type {GameMap} */
  const map = {
    meta: {
      originLat: pyRound(lat0, 6),
      originLon: pyRound(lon0, 6),
      south: pyRound(bbox.south, 6),
      west: pyRound(bbox.west, 6),
      north: pyRound(bbox.north, 6),
      east: pyRound(bbox.east, 6),
      spawn,
      spawnHeading: heading,
      attribution: ATTRIBUTION,
    },
    roads,
    buildings,
    water,
    parks,
  };
  const spawnLatLon = proj.toLatLon(spawn);
  return {
    map,
    stats: {
      roadKm: totalKm,
      buildingsDropped: dropped,
      spawnLatLon,
      spawnHeadingDeg: ((pyDegrees(heading) % 360) + 360) % 360,
      spawnStreet: street,
      unbuiltRivers,
    },
  };
}

/**
 * Serialises a map exactly as the Python pipeline wrote it: compact JSON,
 * floats in Python's notation, non-ASCII escaped, one trailing newline.
 *
 * @param {GameMap} map - The map document.
 * @returns {string} The map.json file contents.
 */
export function serializeGameMap(map) {
  return `${pyJsonDumps(map)}\n`;
}
