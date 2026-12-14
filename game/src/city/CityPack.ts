/**
 * The city-pack contract: everything that makes the game *a particular city*,
 * as data a person (or their coding agent) can edit without touching engine
 * code. See docs/CITY_PACKS.md for the human-facing guide.
 *
 * A pack lives at `game/public/cities/<slug>/`:
 *
 *   city.json     this file's `CityPack` shape (identity, spawn, places, signs)
 *   map.json      the processed OpenStreetMap slice (`GameMap`, see world/MapData.ts),
 *                 produced by `npm run new-city`
 *   models/       optional .glb files the pack places (Tier 2 landmarks/props)
 *
 * `game/public/cities/index.json` names the default pack; `?city=<slug>` in the
 * URL overrides it (handy for trying a pack in dev). A fork usually changes
 * that one `default` line and adds its own folder.
 *
 * Everything the engine generates procedurally (façades, shop windows, houses,
 * lamp posts, trees, snow, traffic, delivery stops) works on any map and needs
 * no configuration. A pack only lists what is *specific* to its city.
 *
 * Positions are always WGS84 latitude/longitude in degrees, so a human can copy
 * them straight out of any web map. The engine projects them into local metres
 * (Landmarks.ts `projectLatLon`) against the pack's `map.json` origin.
 *
 * Reuse is the point: `model` ids of the form `winnipeg/<id>` refer to the
 * hand-built Winnipeg landmark library, and any pack may place them anywhere.
 */

/** Current `schemaVersion`. Bump only with a migration note in docs/CITY_PACKS.md. */
export const CITY_PACK_SCHEMA_VERSION = 1;

/** A point on the real map. */
export interface LatLon {
  lat: number;
  lon: number;
}

/**
 * Compass heading in degrees, clockwise from north (0 = north, 90 = east).
 * Used for anything that faces a direction: spawn, landmark fronts, signs.
 */
export type HeadingDeg = number;

/** Where the sleigh starts a shift. */
export interface SpawnSpec extends LatLon {
  /** Facing direction. Omit to face along the nearest road. */
  heading?: HeadingDeg;
}

/**
 * A model to place. One of:
 * - `winnipeg/<id>`: a hand-built landmark from the Winnipeg library (the
 *   `LandmarkId`s in world/Landmarks.ts, e.g. `winnipeg/union-bank-tower`);
 * - `<slug>/<id>`: a hand-built landmark registered by another pack's code in
 *   `game/src/cities/<slug>/` (Tier 3);
 * - `kit/<id>`: a prop from the shared prop kit (world/PropKit.ts), e.g.
 *   `kit/christmas-tree`;
 * - `glb:<file>`: a .glb in this pack's `models/` folder (Tier 2).
 */
export type ModelRef = string;

/** A landmark: a model standing on a real lot. */
export interface LandmarkSpec extends LatLon {
  /** Shown in debug tools, `npm run shot -- --at`, and the minimap label. */
  name: string;
  model: ModelRef;
  /** Which way the model's front faces. Default 0 (north). */
  heading?: HeadingDeg;
  /** Uniform scale. Default 1. */
  scale?: number;
  /**
   * Generic OSM buildings this landmark replaces, as rectangles in the
   * model's own frame (metres; +z = the model's front). A building whose
   * centroid falls inside any rectangle is left out. Omit to replace the
   * building whose footprint contains the landmark's lat/lon (if any).
   */
  replaces?: { x: number; z: number; halfX: number; halfZ: number }[];
}

/** A one-off prop: a tree in a yard, a snowman at a corner, a mailbox. */
export interface PropSpec extends LatLon {
  /** A `kit/<id>` or `glb:<file>` reference. */
  model: ModelRef;
  heading?: HeadingDeg;
  scale?: number;
}

/**
 * Christmas set pieces the engine knows how to build and keep clear of
 * houses and traffic. Winnipeg's are Old Market Square's market, The Forks
 * rink, and Santa's stable corner.
 */
export type SetPieceKind = 'christmas-market' | 'rink' | 'santa-stable' | 'ice-fishing';

export interface SetPieceSpec extends LatLon {
  kind: SetPieceKind;
  heading?: HeadingDeg;
}

/**
 * Rooftop neon signs in red tube letters (Winnipeg's are the HUMBUG signs).
 * `auto` scatters the word over suitable rooftops; `placed` puts one exactly.
 */
export interface NeonSignsSpec {
  auto?: {
    /** The word. A–Z, 0–9, spaces and basic punctuation; at most 12 characters. */
    text: string;
    /** How many to scatter. Default: the engine's own density. */
    count?: number;
  };
  placed?: (LatLon & { text: string; heading?: HeadingDeg })[];
}

/**
 * A recurring shop chain with its own fascia sign, and optionally a big
 * 3D motif hanging over the pavement (Winnipeg's is Academy Optical with its
 * giant spectacles). `auto` picks storefronts; `placed` pins exact shops.
 */
export interface ShopChainSpec {
  /** Painted on the fascia, e.g. "ACADEMY OPTICAL". At most 24 characters. */
  name: string;
  /** Second, smaller fascia line, e.g. "EYE EXAMS · GLASSES". Optional. */
  tagline?: string;
  /** The 3D motif over the door. `none` gives a plain hanging blade sign. */
  motif?: 'spectacles' | 'none';
  auto?: {
    count?: number;
    /** Metres between two shops of the chain. */
    minSpacing?: number;
  };
  placed?: LatLon[];
}

/** The whole city pack (`city.json`). */
export interface CityPack {
  schemaVersion: typeof CITY_PACK_SCHEMA_VERSION;
  /** Folder name, lowercase letters/digits/hyphens. */
  slug: string;
  /** How locals say it, e.g. "Winnipeg". Used in loading text and the HUD. */
  name: string;
  /** e.g. "Manitoba, Canada". */
  region: string;
  /**
   * Another pack this one builds on, e.g. `"winnipeg"`: its map and every list
   * below are inherited, and this pack's lists are appended. Scalars here
   * override. One level only. This lets someone "keep Winnipeg and add their
   * own spin" without editing (and later merge-conflicting) Winnipeg's files.
   */
  extends?: string;
  /** Map file in this folder. Default `map.json`. Required unless `extends`. */
  map?: string;
  /** Default: the spawn baked into map.json by the pipeline. */
  spawn?: SpawnSpec;
  sky?: {
    /** Northern lights on the north horizon. Default true. */
    aurora?: boolean;
  };
  landmarks?: LandmarkSpec[];
  props?: PropSpec[];
  setPieces?: SetPieceSpec[];
  neonSigns?: NeonSignsSpec;
  shopChains?: ShopChainSpec[];
}
