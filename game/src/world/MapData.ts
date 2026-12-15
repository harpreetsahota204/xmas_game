/**
 * Map data types and loader for the processed OpenStreetMap slice.
 *
 * This module is the only place that knows the on-disk schema of a city
 * pack's `map.json` (`game/public/cities/<slug>/map.json`, loaded by
 * city/loadCity.ts), which is produced offline by the map pipeline (see
 * TECH.md, "Map pipeline"). Everything downstream
 * of the loader works with these typed records in local metre coordinates:
 * +x is east, +z is south (north is -z), and the origin sits at the centre of
 * the extracted bounding box.
 */

/** Bounding box and spawn information for the playable district. */
export interface MapMeta {
  originLat: number;
  originLon: number;
  south: number;
  west: number;
  north: number;
  east: number;
  /** Spawn point on a road vertex in local metres: `[x, z]`. */
  spawn: [number, number];
  /** Spawn facing along the spawn road, radians (0 = north / -z, clockwise positive). */
  spawnHeading: number;
  /** Required ODbL attribution string for the derived map data. */
  attribution: string;
}

/** One drivable street polyline. */
export interface RoadSegment {
  /** OSM highway class, e.g. `"primary"`, `"residential"`. */
  class: string;
  /** Road width in metres (already resolved by the pipeline). */
  width: number;
  /** Street name in English ("" for unnamed ramps/links). */
  name: string;
  /** Polyline vertices in local metres: `[x, z]`. */
  points: [number, number][];
}

/** One building footprint extruded to its resolved height. */
export interface BuildingRecord {
  /** Building height in metres. */
  height: number;
  /** OSM building type, e.g. `"office"`, `"apartments"`, `"yes"`. */
  type: string;
  /** Closed-then-unwrapped footprint ring in local metres: `[x, z]`. */
  footprint: [number, number][];
}

/** A flat area polygon (water body or park). */
export interface AreaRecord {
  /** Ring vertices in local metres: `[x, z]`. */
  points: [number, number][];
}

/** The whole playable district, as consumed by the world builder. */
export interface GameMap {
  meta: MapMeta;
  roads: RoadSegment[];
  buildings: BuildingRecord[];
  water: AreaRecord[];
  parks: AreaRecord[];
}

/**
 * Fetches and validates the processed OSM slice.
 *
 * @param url - URL of `map.json` (use `import.meta.env.BASE_URL`-relative so
 *   the game works under any static-hosting base path).
 * @returns The parsed and shape-checked map document.
 * @throws Error with a descriptive message on fetch failure or schema drift,
 *   so boot failures surface in the HUD instead of a blank canvas.
 */
export async function loadGameMap(url: string): Promise<GameMap> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Map request failed: ${response.status} ${response.statusText} for ${url}`);
  }

  const map = (await response.json()) as Partial<GameMap>;

  // Shape-check the document once at boot so downstream code can assume the
  // contract holds (no per-frame defensive checks in the world builder).
  if (!map.meta || !map.meta.spawn || typeof map.meta.spawnHeading !== 'number') {
    throw new Error('Map data is missing its meta block or spawn fields.');
  }
  for (const key of ['roads', 'buildings', 'water', 'parks'] as const) {
    if (!Array.isArray(map[key])) {
      throw new Error(`Map data is missing the "${key}" array.`);
    }
  }

  return map as GameMap;
}
