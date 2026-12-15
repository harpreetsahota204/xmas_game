import {
  CITY_PACK_SCHEMA_VERSION,
  type CityPack,
  type LandmarkSpec,
  type LatLon,
  type NeonSignsSpec,
  type PropSpec,
  type SetPieceKind,
  type SetPieceSpec,
  type ShopChainSpec,
  type SpawnSpec,
} from './CityPack';
import { parseModelRef } from './ModelRegistry';

/**
 * The one gate between a hand- (or agent-) written `city.json` and the
 * engine. Every problem comes back as a readable sentence naming the field,
 * so a person sees everything wrong in one go; an entry that fails is left
 * out and the rest of the pack still loads, so one typo never stops the game
 * from booting. Only a pack with no usable slug or name is refused outright.
 *
 * Pure (no fetch, no DOM): the loader runs it at boot and unit tests run it
 * on the shipped packs, so a broken pack fails CI with the same message.
 * Whether a referenced model really exists is a separate question the caller
 * can answer through {@link ValidateOptions.isKnownModel}; .glb files are
 * only found (or not) when the game loads them.
 */

/** Limits shared by the validator and docs/CITY_PACKS.md. */
export const CITY_PACK_LIMITS = {
  /** Display text (name, region, landmark names). */
  text: 60,
  /** Neon sign word: the board is sized for this many letters. */
  neonText: 12,
  /** Most scattered neon signs (each is two draw calls and a rooftop search). */
  neonCount: 20,
  /** Shop chain fascia name and tagline. */
  chainName: 24,
  chainTagline: 40,
  /** Most shops one chain scatters (each needs its own fascia in the sign atlas). */
  chainCount: 24,
  /** Most shop chains in a city (each needs its own hanging-board region in the sign atlas). */
  chains: 5,
  /** Uniform scale range for landmarks and props. */
  minScale: 0.05,
  maxScale: 20,
} as const;

/**
 * What a neon sign may say: the stroke font (world/NeonSignsPlan.ts) draws
 * A–Z, 0–9, spaces and this punctuation.
 */
export const NEON_TEXT_PATTERN = /^[A-Z0-9 .,!?'"&:/#+()-]+$/;

/** Set-piece kinds the engine knows how to build. */
export const SET_PIECE_KINDS: readonly SetPieceKind[] = ['christmas-market', 'rink', 'santa-stable', 'ice-fishing'];

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAP_FILE = /^[A-Za-z0-9_][A-Za-z0-9._-]*\.json$/;
const TOP_LEVEL_FIELDS = new Set([
  'schemaVersion', 'slug', 'name', 'region', 'extends', 'map', 'spawn', 'sky',
  'landmarks', 'props', 'setPieces', 'neonSigns', 'shopChains',
]);

/** Options for {@link validateCityPack}. */
export interface ValidateOptions {
  /**
   * Whether the engine can build a model reference that is well formed
   * (e.g. the registry knows `winnipeg/<id>`, the kit has `kit/<id>`).
   * Omit to check the reference's form only.
   */
  isKnownModel?: (ref: string) => boolean;
}

/** Result of {@link validateCityPack}. */
export interface CityPackCheck {
  /** The pack with every bad entry left out, or null when it can't be used at all. */
  pack: CityPack | null;
  /** Every problem found, as readable sentences. */
  problems: string[];
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isText = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= max;

/**
 * Checks a parsed `city.json` and returns the usable pack plus every problem.
 *
 * @param data - The parsed JSON (shape unknown).
 * @param options - See {@link ValidateOptions}.
 * @returns The cleaned pack (bad entries dropped) and the problems found.
 */
export function validateCityPack(data: unknown, options: ValidateOptions = {}): CityPackCheck {
  if (!isObject(data)) return { pack: null, problems: ['city.json must be a JSON object'] };
  const problems: string[] = [];
  for (const key of Object.keys(data)) {
    if (!TOP_LEVEL_FIELDS.has(key)) problems.push(`unknown field "${key}" (ignored; check the spelling against CityPack.ts)`);
  }
  if (data.schemaVersion !== CITY_PACK_SCHEMA_VERSION) {
    problems.push(`"schemaVersion" must be ${CITY_PACK_SCHEMA_VERSION}`);
  }
  const slugOk = typeof data.slug === 'string' && SLUG.test(data.slug);
  if (!slugOk) problems.push('"slug" must be lowercase letters, digits and single hyphens (e.g. "st-johns")');
  const nameOk = isText(data.name, CITY_PACK_LIMITS.text);
  if (!nameOk) problems.push(`"name" is required (at most ${CITY_PACK_LIMITS.text} characters)`);
  if (!slugOk || !nameOk) return { pack: null, problems };

  const pack: CityPack = {
    schemaVersion: CITY_PACK_SCHEMA_VERSION,
    slug: data.slug as string,
    name: data.name as string,
    region: '',
  };
  if (isText(data.region, CITY_PACK_LIMITS.text)) pack.region = data.region;
  else problems.push(`"region" is required (at most ${CITY_PACK_LIMITS.text} characters)`);

  if (data.extends !== undefined) {
    if (typeof data.extends === 'string' && SLUG.test(data.extends) && data.extends !== pack.slug) pack.extends = data.extends;
    else problems.push('"extends" must be another pack\'s slug (e.g. "winnipeg")');
  }
  if (data.map !== undefined) {
    if (typeof data.map === 'string' && MAP_FILE.test(data.map)) pack.map = data.map;
    else problems.push('"map" must be a .json file name in the pack folder (no folders)');
  }
  if (data.spawn !== undefined) {
    const spawn = checkPoint(data.spawn, '"spawn"', problems, true);
    if (spawn) pack.spawn = spawn as SpawnSpec;
  }
  if (data.sky !== undefined) {
    if (isObject(data.sky) && (data.sky.aurora === undefined || typeof data.sky.aurora === 'boolean')) {
      pack.sky = data.sky.aurora === undefined ? {} : { aurora: data.sky.aurora };
    } else {
      problems.push('"sky" must be an object like { "aurora": true }');
    }
  }

  const model = (value: unknown, label: string, allowCode = true): string | null => {
    if (typeof value !== 'string' || parseModelRef(value) === null) {
      problems.push(`${label}: "model" must be winnipeg/<id>, <slug>/<id>, kit/<id> or glb:<file>.glb`);
      return null;
    }
    if (!allowCode && parseModelRef(value)?.kind === 'code') {
      problems.push(`${label}: props take kit/<id> or glb:<file>.glb models (put code landmarks under "landmarks")`);
      return null;
    }
    if (options.isKnownModel && !options.isKnownModel(value)) {
      problems.push(`${label}: unknown model "${value}" (see the model lists in docs/CITY_PACKS.md)`);
      return null;
    }
    return value;
  };

  pack.landmarks = list(data.landmarks, 'landmarks', problems, (entry, label) => {
    const name = isObject(entry) && isText(entry.name, CITY_PACK_LIMITS.text) ? entry.name : null;
    const where = name ? `${label} ("${name}")` : label;
    if (!name) problems.push(`${where}: "name" is required (at most ${CITY_PACK_LIMITS.text} characters)`);
    const point = checkPoint(entry, where, problems, true);
    const ref = isObject(entry) ? model(entry.model, where) : null;
    const scale = checkScale(entry, where, problems);
    const replaces = checkReplaces(entry, where, problems);
    if (!name || !point || !ref || scale === null || replaces === null) return null;
    const landmark: LandmarkSpec = { name, model: ref, ...point };
    if (scale !== undefined) landmark.scale = scale;
    if (replaces !== undefined) landmark.replaces = replaces;
    return landmark;
  });
  pack.props = list(data.props, 'props', problems, (entry, label) => {
    const point = checkPoint(entry, label, problems, true);
    const ref = isObject(entry) ? model(entry.model, label, false) : null;
    const scale = checkScale(entry, label, problems);
    if (!point || !ref || scale === null) return null;
    const prop: PropSpec = { model: ref, ...point };
    if (scale !== undefined) prop.scale = scale;
    return prop;
  });
  pack.setPieces = list(data.setPieces, 'setPieces', problems, (entry, label) => {
    const kind = isObject(entry) ? entry.kind : undefined;
    const kindOk = typeof kind === 'string' && (SET_PIECE_KINDS as readonly string[]).includes(kind);
    if (!kindOk) problems.push(`${label}: "kind" must be one of ${SET_PIECE_KINDS.join(', ')}`);
    const point = checkPoint(entry, label, problems, true);
    if (!kindOk || !point) return null;
    return { kind: kind as SetPieceKind, ...point } satisfies SetPieceSpec;
  });
  if (data.neonSigns !== undefined) pack.neonSigns = checkNeonSigns(data.neonSigns, problems);
  pack.shopChains = list(data.shopChains, 'shopChains', problems, (entry, label) => checkShopChain(entry, label, problems));
  if (pack.shopChains.length > CITY_PACK_LIMITS.chains) {
    problems.push(`"shopChains" has ${pack.shopChains.length} chains; only the first ${CITY_PACK_LIMITS.chains} are used`);
    pack.shopChains = pack.shopChains.slice(0, CITY_PACK_LIMITS.chains);
  }

  // Absent lists stay absent: `extends` merging and the docs read cleaner without empty arrays.
  for (const key of ['landmarks', 'props', 'setPieces', 'shopChains'] as const) {
    if (data[key] === undefined) delete pack[key];
  }
  return { pack, problems };
}

/** Validates an optional array field entry by entry, dropping the bad ones. */
function list<T>(value: unknown, field: string, problems: string[], check: (entry: unknown, label: string) => T | null): T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    problems.push(`"${field}" must be a list`);
    return [];
  }
  const kept: T[] = [];
  value.forEach((entry, i) => {
    const checked = check(entry, `${field}[${i}]`);
    if (checked !== null) kept.push(checked);
  });
  return kept;
}

/** A lat/lon (plus optional heading) or null, reporting what is wrong. */
function checkPoint(entry: unknown, label: string, problems: string[], heading: boolean): (LatLon & { heading?: number }) | null {
  if (!isObject(entry)) {
    problems.push(`${label} must be an object with "lat" and "lon"`);
    return null;
  }
  const { lat, lon } = entry;
  if (!isNumber(lat) || lat < -90 || lat > 90 || !isNumber(lon) || lon < -180 || lon > 180) {
    problems.push(`${label}: "lat" and "lon" must be numbers in degrees (copy them from any web map)`);
    return null;
  }
  const point: LatLon & { heading?: number } = { lat, lon };
  if (heading && entry.heading !== undefined) {
    if (!isNumber(entry.heading)) {
      problems.push(`${label}: "heading" must be a compass bearing in degrees (0 = north, 90 = east)`);
      return null;
    }
    point.heading = entry.heading;
  }
  return point;
}

/** The optional scale: undefined when absent, null when bad. */
function checkScale(entry: unknown, label: string, problems: string[]): number | undefined | null {
  if (!isObject(entry) || entry.scale === undefined) return undefined;
  const { scale } = entry;
  if (isNumber(scale) && scale >= CITY_PACK_LIMITS.minScale && scale <= CITY_PACK_LIMITS.maxScale) return scale;
  problems.push(`${label}: "scale" must be a number from ${CITY_PACK_LIMITS.minScale} to ${CITY_PACK_LIMITS.maxScale}`);
  return null;
}

/** The optional `replaces` rectangles: undefined when absent, null when bad. */
function checkReplaces(entry: unknown, label: string, problems: string[]): LandmarkSpec['replaces'] | null {
  if (!isObject(entry) || entry.replaces === undefined) return undefined;
  const rects = entry.replaces;
  const ok =
    Array.isArray(rects) &&
    rects.every((r) => isObject(r) && isNumber(r.x) && isNumber(r.z) && isNumber(r.halfX) && isNumber(r.halfZ) && r.halfX > 0 && r.halfZ > 0);
  if (ok) return (rects as Json[]).map((r) => ({ x: r.x as number, z: r.z as number, halfX: r.halfX as number, halfZ: r.halfZ as number }));
  problems.push(`${label}: "replaces" must be a list of { "x", "z", "halfX", "halfZ" } in metres (half sizes above 0)`);
  return null;
}

/**
 * A neon word in the stroke font's alphabet (upper-cased, curly apostrophes
 * straightened), or null after reporting why not.
 */
function neonText(value: unknown, label: string, problems: string[]): string | null {
  const text = typeof value === 'string' ? value.toUpperCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"') : '';
  if (text.trim() !== '' && text.length <= CITY_PACK_LIMITS.neonText && NEON_TEXT_PATTERN.test(text)) return text;
  problems.push(`${label}: "text" must be 1 to ${CITY_PACK_LIMITS.neonText} characters of A–Z, 0–9, spaces and . , ! ? ' " & : / # + ( ) -`);
  return null;
}

/** The `neonSigns` block with bad parts left out. */
function checkNeonSigns(value: unknown, problems: string[]): NeonSignsSpec {
  if (!isObject(value)) {
    problems.push('"neonSigns" must be an object with "auto" and/or "placed"');
    return {};
  }
  const signs: NeonSignsSpec = {};
  if (value.auto !== undefined) {
    const auto = value.auto;
    const text = isObject(auto) ? neonText(auto.text, 'neonSigns.auto', problems) : null;
    if (!isObject(auto)) problems.push('"neonSigns.auto" must be an object like { "text": "HUMBUG" }');
    const count = isObject(auto) ? auto.count : undefined;
    const countOk = count === undefined || (Number.isInteger(count) && (count as number) >= 0 && (count as number) <= CITY_PACK_LIMITS.neonCount);
    if (!countOk) problems.push(`neonSigns.auto: "count" must be a whole number from 0 to ${CITY_PACK_LIMITS.neonCount}`);
    if (text !== null && countOk) signs.auto = count === undefined ? { text } : { text, count: count as number };
  }
  if (value.placed !== undefined) {
    signs.placed = list(value.placed, 'neonSigns.placed', problems, (entry, label) => {
      const point = checkPoint(entry, label, problems, true);
      const text = isObject(entry) ? neonText(entry.text, label, problems) : null;
      return point && text !== null ? { ...point, text } : null;
    });
  }
  return signs;
}

/** One shop chain, or null after reporting why it can't be used. */
function checkShopChain(entry: unknown, label: string, problems: string[]): ShopChainSpec | null {
  if (!isObject(entry)) {
    problems.push(`${label} must be an object with at least a "name"`);
    return null;
  }
  const where = typeof entry.name === 'string' ? `${label} ("${entry.name}")` : label;
  let ok = true;
  if (!isText(entry.name, CITY_PACK_LIMITS.chainName)) {
    problems.push(`${where}: "name" is required (at most ${CITY_PACK_LIMITS.chainName} characters)`);
    ok = false;
  }
  if (entry.tagline !== undefined && !isText(entry.tagline, CITY_PACK_LIMITS.chainTagline)) {
    problems.push(`${where}: "tagline" must be at most ${CITY_PACK_LIMITS.chainTagline} characters`);
    ok = false;
  }
  if (entry.motif !== undefined && entry.motif !== 'spectacles' && entry.motif !== 'none') {
    problems.push(`${where}: "motif" must be "spectacles" or "none"`);
    ok = false;
  }
  let auto: ShopChainSpec['auto'];
  if (entry.auto !== undefined) {
    const a = entry.auto;
    const countOk = isObject(a) && (a.count === undefined || (Number.isInteger(a.count) && (a.count as number) >= 0 && (a.count as number) <= CITY_PACK_LIMITS.chainCount));
    const spacingOk = isObject(a) && (a.minSpacing === undefined || (isNumber(a.minSpacing) && a.minSpacing >= 0));
    if (!countOk || !spacingOk) {
      problems.push(`${where}: "auto" must be like { "count": 12, "minSpacing": 200 } (count 0 to ${CITY_PACK_LIMITS.chainCount}, spacing in metres)`);
      ok = false;
    } else {
      auto = {};
      if (a.count !== undefined) auto.count = a.count as number;
      if (a.minSpacing !== undefined) auto.minSpacing = a.minSpacing as number;
    }
  }
  const placed = entry.placed === undefined ? undefined : list(entry.placed, `${where}.placed`, problems, (point, pointLabel) => checkPoint(point, pointLabel, problems, false));
  if (!ok) return null;
  const chain: ShopChainSpec = { name: entry.name as string };
  if (entry.tagline !== undefined) chain.tagline = entry.tagline as string;
  if (entry.motif !== undefined) chain.motif = entry.motif as 'spectacles' | 'none';
  if (auto) chain.auto = auto;
  if (placed) chain.placed = placed;
  return chain;
}
