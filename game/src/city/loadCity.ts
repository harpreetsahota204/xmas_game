import { loadGameMap, type GameMap } from '../world/MapData';
import type { CityPack } from './CityPack';
import { mergeCityPacks } from './mergeCityPacks';
import { parseModelRef } from './ModelRegistry';
import { validateCityPack } from './validateCityPack';

/**
 * Boot-time loading of the city pack: which city (`?city=<slug>`, else
 * `cities/index.json`'s `default`), its `city.json` (validated, `extends`
 * merged), and its map. Every URL is relative to the site's base URL, so
 * the game works under a GitHub Pages sub-path.
 *
 * Problems inside a pack are warnings: bad entries are dropped and the game
 * boots. Only a city that can't be found or identified at all stops boot,
 * with a {@link CityLoadError} whose message the loading screen shows.
 */

/** A loaded, validated, merged pack and its map. */
export interface LoadedCity {
  slug: string;
  pack: CityPack;
  map: GameMap;
  /** URL of every `glb:<file>` the pack (or its base) places, by model ref. */
  modelUrls: Map<string, string>;
  /** Everything the validator dropped or doubted (the game logs these). */
  problems: string[];
}

/** A city that can't be loaded; `message` is written for the loading screen. */
export class CityLoadError extends Error {
  override name = 'CityLoadError';
}

/** Where the default city is named (`{ "default": "<slug>" }`). */
const INDEX_FILE = 'cities/index.json';
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Picks the city slug: `?city=<slug>` when present, else the index's default.
 *
 * @param search - `window.location.search`.
 * @param baseUrl - `import.meta.env.BASE_URL`.
 * @returns The slug to load.
 * @throws CityLoadError when the URL names a malformed slug or the index is missing.
 */
export async function resolveCitySlug(search: string, baseUrl: string): Promise<string> {
  const requested = new URLSearchParams(search).get('city');
  if (requested !== null) {
    if (!SLUG.test(requested)) throw new CityLoadError(`"${requested}" isn't a city pack name (lowercase letters, digits and hyphens).`);
    return requested;
  }
  const index = await fetchJson(`${baseUrl}${INDEX_FILE}`);
  const fallback = typeof index === 'object' && index !== null ? (index as { default?: unknown }).default : undefined;
  if (typeof fallback !== 'string' || !SLUG.test(fallback)) {
    throw new CityLoadError(`${INDEX_FILE} must name the default city, like { "default": "winnipeg" }.`);
  }
  return fallback;
}

/**
 * Loads the city to play: slug, pack (and the pack it extends), then the map.
 *
 * @param search - `window.location.search` (for `?city=`).
 * @param baseUrl - `import.meta.env.BASE_URL`.
 * @returns The loaded city.
 * @throws CityLoadError when the city can't be found or used.
 */
export async function loadCity(search: string, baseUrl: string): Promise<LoadedCity> {
  const slug = await resolveCitySlug(search, baseUrl);
  const problems: string[] = [];
  const child = await loadPack(slug, baseUrl, problems);
  let pack = child;
  let mapFolder = slug;
  const modelUrls = new Map<string, string>();
  if (child.extends) {
    const base = await loadPack(child.extends, baseUrl, problems);
    if (base.extends) problems.push(`${base.slug} extends ${base.extends}, but extends is one level only: ignored`);
    collectModelUrls(base, baseUrl, modelUrls);
    pack = mergeCityPacks(base, child);
    // The map comes from the base unless the child ships its own.
    if (!child.map) mapFolder = base.slug;
    if (!child.map && base.map) pack = { ...pack, map: base.map };
  }
  // The child's own models win a file-name clash with the base's.
  collectModelUrls(child, baseUrl, modelUrls);
  const mapUrl = `${baseUrl}cities/${mapFolder}/${pack.map ?? 'map.json'}`;
  let map: GameMap;
  try {
    map = await loadGameMap(mapUrl);
  } catch (error) {
    throw new CityLoadError(`Couldn't load the map for ${pack.name} (${mapUrl}): ${(error as Error).message}`);
  }
  return { slug, pack, map, modelUrls, problems };
}

/** Fetches, parses and validates one pack's city.json. */
async function loadPack(slug: string, baseUrl: string, problems: string[]): Promise<CityPack> {
  const url = `${baseUrl}cities/${slug}/city.json`;
  let data: unknown;
  try {
    data = await fetchJson(url);
  } catch {
    throw new CityLoadError(`No city pack called "${slug}" (looked for cities/${slug}/city.json).`);
  }
  const check = validateCityPack(data);
  problems.push(...check.problems.map((problem) => `cities/${slug}/city.json: ${problem}`));
  if (!check.pack) throw new CityLoadError(`cities/${slug}/city.json can't be used: ${check.problems.join('; ')}`);
  if (check.pack.slug !== slug) problems.push(`cities/${slug}/city.json says its slug is "${check.pack.slug}"; the folder name wins`);
  return { ...check.pack, slug };
}

/** Adds the URL of every `glb:` model the pack places, resolved in its own folder. */
function collectModelUrls(pack: CityPack, baseUrl: string, out: Map<string, string>): void {
  for (const entry of [...(pack.landmarks ?? []), ...(pack.props ?? [])]) {
    const ref = parseModelRef(entry.model);
    if (ref?.kind === 'glb') out.set(entry.model, `${baseUrl}cities/${pack.slug}/models/${ref.file}`);
  }
}

/** GET + JSON parse, throwing on a non-2xx status. */
async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status} ${response.statusText} for ${url}`);
  return response.json();
}
