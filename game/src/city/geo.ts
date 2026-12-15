import type { MapMeta } from '../world/MapData';
import type { HeadingDeg, LatLon } from './CityPack';

/**
 * Conversions between a city pack's frame and the engine's.
 *
 * A pack speaks the language of web maps: WGS84 latitude/longitude in
 * degrees and compass headings in degrees (0 = north, 90 = east, clockwise).
 * The engine works in the map's local metres (+x east, +z south, y up; see
 * world/MapData.ts) and in two angle conventions:
 *
 * - **yaw** (models: landmarks, props, set pieces): radians about +y that
 *   turn a model's front (+Z) toward world direction (sin yaw, cos yaw).
 *   Yaw 0 faces south, so compass heading h is yaw `π − h`;
 * - **map heading** (`MapMeta.spawnHeading`, the sleigh): radians clockwise
 *   from north, i.e. compass heading h in radians.
 *
 * Every function here is the exact algebraic inverse of its partner, so a
 * pack written from engine numbers (the Winnipeg pack was) lands the same
 * places to within floating-point rounding (well under a millimetre).
 */

/** Equirectangular scale used by the map pipeline (metres per degree). */
const METERS_PER_DEG_LAT = 110540;
const METERS_PER_DEG_LON = 111320;

/** The part of the map meta the projection needs. */
export type MapOrigin = Pick<MapMeta, 'originLat' | 'originLon'>;

/** Metres per degree of longitude at the map origin's latitude. */
function metresPerDegLon(origin: MapOrigin): number {
  return METERS_PER_DEG_LON * Math.cos((origin.originLat * Math.PI) / 180);
}

/**
 * Projects WGS84 lat/lon to the map's local metres exactly like the offline
 * map pipeline (equirectangular around the map origin, x east, z south).
 *
 * @param origin - Map meta block (origin).
 * @param lat - Latitude in degrees.
 * @param lon - Longitude in degrees.
 * @returns `[x, z]` in metres.
 */
export function projectLatLon(origin: MapOrigin, lat: number, lon: number): [number, number] {
  return [(lon - origin.originLon) * metresPerDegLon(origin), -(lat - origin.originLat) * METERS_PER_DEG_LAT];
}

/**
 * The exact inverse of {@link projectLatLon}: local metres back to lat/lon.
 *
 * @param origin - Map meta block (origin).
 * @param x - Metres east of the origin.
 * @param z - Metres south of the origin.
 * @returns The point as latitude/longitude in degrees.
 */
export function unprojectLocal(origin: MapOrigin, x: number, z: number): LatLon {
  return { lat: origin.originLat - z / METERS_PER_DEG_LAT, lon: origin.originLon + x / metresPerDegLon(origin) };
}

/**
 * True when a point lies strictly inside the map's lat/lon bounding box
 * (the playable slice; anything outside it would stand in the edge haze or
 * off the ground entirely).
 *
 * @param meta - Map meta block (bounds).
 * @param point - The point to test.
 */
export function insideMapBounds(meta: Pick<MapMeta, 'south' | 'north' | 'west' | 'east'>, point: LatLon): boolean {
  return point.lat > meta.south && point.lat < meta.north && point.lon > meta.west && point.lon < meta.east;
}

/**
 * Compass heading → model yaw (front +Z toward the heading).
 *
 * @param heading - Degrees clockwise from north.
 * @returns Yaw in radians (see the module doc).
 */
export function headingToYaw(heading: HeadingDeg): number {
  return Math.PI - (heading * Math.PI) / 180;
}

/**
 * Model yaw → compass heading, the inverse of {@link headingToYaw}.
 *
 * @param yaw - Radians; model +Z points along (sin yaw, cos yaw).
 * @returns Degrees clockwise from north, in [0, 360).
 */
export function yawToHeading(yaw: number): HeadingDeg {
  return normalizeHeading(180 - (yaw * 180) / Math.PI);
}

/**
 * Compass heading → map heading (the sleigh's and `MapMeta.spawnHeading`'s
 * convention: radians clockwise from north).
 *
 * @param heading - Degrees clockwise from north.
 * @returns Radians clockwise from north.
 */
export function headingToMapHeading(heading: HeadingDeg): number {
  return (heading * Math.PI) / 180;
}

/**
 * Map heading → compass heading, the inverse of {@link headingToMapHeading}.
 *
 * @param radians - Radians clockwise from north.
 * @returns Degrees clockwise from north, in [0, 360).
 */
export function mapHeadingToHeading(radians: number): HeadingDeg {
  return normalizeHeading((radians * 180) / Math.PI);
}

/** Wraps degrees into [0, 360). */
function normalizeHeading(degrees: number): number {
  const wrapped = degrees % 360;
  return wrapped < 0 ? wrapped + 360 : wrapped;
}
