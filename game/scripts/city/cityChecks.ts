/**
 * The static half of `npm run check-city`: reads a pack from
 * `game/public/cities/<slug>/` and checks it with the engine's own code, so
 * the verdict is exactly what the game will do at boot.
 *
 * - the slug through loadCity.ts `resolveCitySlug` (the `?city=` rule);
 * - city.json through `validateCityPack`, and `extends` through
 *   `mergeCityPacks`, the way loadCity.ts does it;
 * - map.json through MapData.ts `loadGameMap`'s shape check;
 * - every placement through CityLayout.ts `layoutCity` (off-map items,
 *   unknown models, the 30 m spawn snap) and geo.ts `insideMapBounds`;
 * - the map's size against new-city's budget (cityArgs.mjs).
 *
 * TypeScript, not .mjs, because src/city's imports have no file extensions
 * (Vite and tsc resolve them; Node's type stripping can't). The check-city
 * and shot commands load this file through Vite's module runner, the same
 * way Vitest loads it for the unit tests, so src/city stays untouched.
 *
 * Every finding is a {@link CheckItem} with a plain-words fix, written for
 * someone who may never have edited JSON before (or their coding agent).
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { CityPack, LatLon } from '../../src/city/CityPack';
import { layoutCity, type CityLayout } from '../../src/city/CityLayout';
import { insideMapBounds, projectLatLon } from '../../src/city/geo';
import { resolveCitySlug } from '../../src/city/loadCity';
import { mergeCityPacks } from '../../src/city/mergeCityPacks';
import { parseModelRef } from '../../src/city/ModelRegistry';
import { validateCityPack } from '../../src/city/validateCityPack';
import { loadGameMap, type GameMap } from '../../src/world/MapData';
import { bboxExtent, checkSizeBudget, isHeavyMap, SIZE_LIMITS, WINNIPEG_REFERENCE } from './cityArgs.mjs';

/** ✅ fine, ⚠️ worth a look, ❌ must be fixed (check-city exits 1). */
export type CheckStatus = 'pass' | 'warn' | 'fail';

/** One line of the report. */
export interface CheckItem {
  status: CheckStatus;
  /** Which check this came from (stable, for `--json` consumers). */
  check: string;
  /** What was found, in one sentence. */
  message: string;
  /** What to do about it, in plain words (absent on a pass). */
  fix?: string;
}

/** A pack resolved the way the game resolves it, for tools that need positions (shot). */
export interface ResolvedCity {
  slug: string;
  /** The pack as the game plays it (`extends` merged). */
  pack: CityPack;
  map: GameMap;
  /** Engine placements in local metres, plus the layout's own warnings. */
  layout: CityLayout;
}

/** What {@link runStaticChecks} found. */
export interface StaticCheckResult {
  items: CheckItem[];
  /** The resolved city, or null when it couldn't get that far. */
  city: ResolvedCity | null;
  /**
   * How the console messages that repeat a problem reported here begin
   * (main.ts logs pack problems and layout warnings as `[city <slug>] …`;
   * PackModels.ts logs a missing .glb), so the boot check can skip them.
   */
  bootEchoes: string[];
}

/** A .glb above this many bytes loads slowly on phones: warn. */
export const GLB_WARN_BYTES = 5 * 1024 * 1024;
/** glTF binary files start with these four bytes. */
const GLB_MAGIC = 'glTF';

/**
 * Runs every static check on one pack.
 *
 * @param citiesDir - The `public/cities` folder.
 * @param slug - The pack folder name.
 * @param shown - How to print the cities folder in messages (default `game/public/cities`).
 * @returns The findings and, when the pack could be laid out, the resolved city.
 */
export async function runStaticChecks(citiesDir: string, slug: string, shown = 'game/public/cities'): Promise<StaticCheckResult> {
  const items: CheckItem[] = [];
  // Raw problem texts; main.ts prefixes each with "[city <slug>] " when it logs them.
  const bootEchoes: string[] = [];
  // Console messages from elsewhere, as they begin.
  const otherEchoes: string[] = [];
  const echoes = () => [...bootEchoes.map((text) => `[city ${slug}] ${text}`), ...otherEchoes];
  const done = (): StaticCheckResult => ({ items, city: null, bootEchoes: echoes() });
  const others = () => listPacks(citiesDir).filter((name) => name !== slug);
  const folderOf = (name: string) => `${shown}/${name}/`;

  // 1. The slug and the folder.
  try {
    await resolveCitySlug(`?city=${encodeURIComponent(slug)}`, '');
  } catch (error) {
    items.push(fail('folder', (error as Error).message, `Use the pack's folder name, e.g. ${others()[0] ?? 'winnipeg'}.`));
    return done();
  }
  if (!existsSync(join(citiesDir, slug))) {
    const known = others();
    items.push(
      fail(
        'folder',
        `There's no pack folder ${folderOf(slug)}.`,
        `Check the spelling${known.length > 0 ? ` (packs here: ${known.join(', ')})` : ''}, or make the pack with npm run new-city -- --slug ${slug} …`,
      ),
    );
    return done();
  }
  items.push(pass('folder', `Pack folder found: ${folderOf(slug)}`));

  // 2. city.json, and the pack it extends.
  const own = readPack(citiesDir, slug, shown, items, bootEchoes);
  if (!own) return done();
  if (own.slug !== slug) {
    const note = `cities/${slug}/city.json says its slug is "${own.slug}"; the folder name wins`;
    bootEchoes.push(note);
    items.push(warn('fields', `city.json says "slug": "${own.slug}", but the folder is ${slug}; the game goes by the folder.`, `Set "slug": "${slug}" in ${folderOf(slug)}city.json.`));
  }
  let pack: CityPack = { ...own, slug };
  let mapFolder = slug;
  let base: CityPack | null = null;
  if (own.extends) {
    if (!existsSync(join(citiesDir, own.extends, 'city.json'))) {
      items.push(
        fail(
          'extends',
          `city.json says "extends": "${own.extends}", but there's no pack called ${own.extends}.`,
          `Use an existing pack's folder name${others().length > 0 ? ` (${others().join(', ')})` : ''}, or remove "extends".`,
        ),
      );
      return done();
    }
    base = readPack(citiesDir, own.extends, shown, items, bootEchoes);
    if (!base) return done();
    base = { ...base, slug: own.extends };
    if (base.extends) {
      bootEchoes.push(`${base.slug} extends ${base.extends}, but extends is one level only: ignored`);
      items.push(warn('extends', `${base.slug} itself extends ${base.extends}; only one level of "extends" counts, so ${base.extends}'s content isn't included.`, `Extend ${base.extends} directly, or copy what you need from it.`));
    }
    pack = mergeCityPacks(base, pack);
    if (!own.map) {
      mapFolder = base.slug;
      if (base.map) pack = { ...pack, map: base.map };
    }
    items.push(pass('extends', `Builds on ${base.slug}: ${countPlaced(base)} inherited, ${countPlaced(own)} of its own.`));
  }

  // 3. map.json.
  const mapFile = pack.map ?? 'map.json';
  const mapShown = `${folderOf(mapFolder)}${mapFile}`;
  const mapPath = join(citiesDir, mapFolder, mapFile);
  if (!existsSync(mapPath)) {
    items.push(
      fail(
        'map',
        `The map file ${mapShown} is missing.`,
        `Build it with npm run new-city -- --slug ${slug} --name "…" --region "…" --center <lat,lon> (it keeps your city.json), or add "extends": "winnipeg" to use Winnipeg's streets.`,
      ),
    );
    return done();
  }
  const mapText = readFileSync(mapPath, 'utf8');
  let map: GameMap;
  try {
    // loadGameMap fetches; a data: URL lets the game's own shape check read the file from disk.
    map = await loadGameMap(`data:application/json,${encodeURIComponent(mapText)}`);
  } catch (error) {
    items.push(fail('map', `${mapShown} can't be used: ${(error as Error).message}`, `Rebuild it with npm run new-city -- --slug ${slug} … --force (hand edits to map.json aren't supported).`));
    return done();
  }
  items.push(mapSizeItem(map, Buffer.byteLength(mapText), mapShown, slug));

  // 4. Placements, through the engine's own layout.
  const layout = layoutCity(pack, map);
  for (const warning of layout.warnings) bootEchoes.push(warning);
  items.push(...boundsItems(pack, map, slug, mapFolder));
  items.push(...modelItems(layout.warnings, slug));
  items.push(...glbItems(citiesDir, shown, own, slug, base, otherEchoes));
  items.push(...spawnItems(pack, map, layout, slug));
  // Anything else the layout had to drop or doubt (e.g. too many shop chains once merged).
  for (const warning of layout.warnings) {
    if (/is outside the map|unknown model|from the nearest road|props take kit\//.test(warning)) continue;
    items.push(warn('layout', `The game will say: ${warning}.`, `Adjust ${folderOf(slug)}city.json so the game can use everything as written.`));
  }
  return { items, city: { slug, pack, map, layout }, bootEchoes: echoes() };
}

/**
 * A lat/lon in the map's local metres, the way the game projects it, or
 * null when it lies outside the map (for `npm run shot -- --lat --lon`).
 *
 * @param map - The city's map.
 * @param point - Latitude/longitude in degrees.
 * @returns `[x, z]` in metres, or null.
 */
export function localPoint(map: GameMap, point: LatLon): [number, number] | null {
  return insideMapBounds(map.meta, point) ? projectLatLon(map.meta, point.lat, point.lon) : null;
}

/** Reads and validates one pack's city.json, adding its findings; null when it can't be used at all. */
function readPack(citiesDir: string, slug: string, shown: string, items: CheckItem[], bootEchoes: string[]): CityPack | null {
  const file = `${shown}/${slug}/city.json`;
  const path = join(citiesDir, slug, 'city.json');
  if (!existsSync(path)) {
    items.push(fail('city-json', `${file} is missing.`, `Create it: npm run new-city writes a starter one, or copy the example in docs/CITY_PACKS.md.`));
    return null;
  }
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    items.push(
      fail(
        'city-json',
        `${file} isn't valid JSON: ${(error as Error).message}.`,
        'Fix the punctuation near that spot: usually a missing or extra comma, a missing quote, or a // comment (JSON allows none).',
      ),
    );
    return null;
  }
  const check = validateCityPack(data);
  for (const problem of check.problems) {
    bootEchoes.push(`cities/${slug}/city.json: ${problem}`);
    items.push(fail('fields', `${file}: ${problem}.`, fieldFix(problem, check.pack !== null)));
  }
  if (!check.pack) return null;
  if (check.problems.length === 0) items.push(pass('fields', `${file} is valid (${countPlaced(check.pack)}).`));
  return check.pack;
}

/** The fix for one validator problem: the sentence already says what's wanted; this says where and what happens meanwhile. */
function fieldFix(problem: string, usable: boolean): string {
  if (problem.startsWith('unknown field')) return 'Check the spelling against the field list in docs/CITY_PACKS.md (capitals matter); as written, the game ignores it.';
  if (!usable) return 'Fix this first: the game refuses a pack without a usable slug and name.';
  return 'Change that value in city.json as described; until then the game leaves that entry out.';
}

/** "15 landmarks, 3 set pieces" for a pack (or "nothing placed"). */
function countPlaced(pack: CityPack): string {
  const counts: [number, string][] = [
    [pack.landmarks?.length ?? 0, 'landmark'],
    [pack.props?.length ?? 0, 'prop'],
    [pack.setPieces?.length ?? 0, 'set piece'],
    [pack.neonSigns?.placed?.length ?? 0, 'placed neon sign'],
    [pack.shopChains?.length ?? 0, 'shop chain'],
  ];
  const parts = counts.filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}${n === 1 ? '' : 's'}`);
  return parts.length > 0 ? parts.join(', ') : 'nothing placed';
}

/** The map against new-city's size budget. */
function mapSizeItem(map: GameMap, bytes: number, shown: string, slug: string): CheckItem {
  const extent = bboxExtent(map.meta);
  const budget = checkSizeBudget(extent, false);
  const size = `${Math.round(bytes / 1024)} KB, ${map.buildings.length.toLocaleString('en-US')} buildings, ${(extent.widthM / 1000).toFixed(1)} × ${(extent.heightM / 1000).toFixed(1)} km`;
  const smaller = `Rebuild it smaller: npm run new-city -- --slug ${slug} … --size ${SIZE_LIMITS.defaultM} --force (keeps your city.json).`;
  if (budget.level === 'refuse') return fail('map-size', `${shown} is ${size}: over new-city's ${SIZE_LIMITS.hardMaxM / 1000} km limit, so the game will load very slowly.`, smaller);
  if (budget.level === 'warn' || isHeavyMap(bytes, map.buildings.length)) {
    return warn('map-size', `${shown} is ${size}, heavier than Winnipeg's ${Math.round(WINNIPEG_REFERENCE.mapBytes / 1024)} KB: it will load more slowly, especially on phones.`, smaller);
  }
  return pass('map-size', `${shown} is within the size budget (${size}).`);
}

/** One placed thing with a position, labelled the way a person would find it in city.json. */
interface Placed extends LatLon {
  label: string;
}

/** Everything in the merged pack that stands at a lat/lon. */
function placements(pack: CityPack): Placed[] {
  const out: Placed[] = [];
  for (const item of pack.landmarks ?? []) out.push({ label: `Landmark "${item.name}"`, lat: item.lat, lon: item.lon });
  for (const item of pack.props ?? []) out.push({ label: `Prop ${item.model}`, lat: item.lat, lon: item.lon });
  for (const item of pack.setPieces ?? []) out.push({ label: `Set piece ${item.kind}`, lat: item.lat, lon: item.lon });
  for (const item of pack.neonSigns?.placed ?? []) out.push({ label: `Neon sign "${item.text}"`, lat: item.lat, lon: item.lon });
  for (const chain of pack.shopChains ?? []) {
    for (const point of chain.placed ?? []) out.push({ label: `Pinned shop "${chain.name}"`, lat: point.lat, lon: point.lon });
  }
  if (pack.spawn) out.push({ label: 'The spawn', lat: pack.spawn.lat, lon: pack.spawn.lon });
  return out;
}

/** Every placement outside the map is a ❌ (the game skips it); otherwise one ✅. `mapFolder` is whose map it is (the base's, for most `extends` packs). */
function boundsItems(pack: CityPack, map: GameMap, slug: string, mapFolder: string): CheckItem[] {
  const { meta } = map;
  const all = placements(pack);
  const outside = all.filter((point) => !insideMapBounds(meta, point));
  const covers = `${meta.south}..${meta.north} N, ${meta.west}..${meta.east} E`;
  if (outside.length === 0) {
    const what = all.length === 1 ? 'The one placed thing is' : `All ${all.length} placed things are`;
    return [pass('bounds', all.length === 0 ? `Nothing is placed yet; the map covers ${covers}.` : `${what} inside the map (${covers}).`)];
  }
  const reach =
    mapFolder === slug
      ? `The map covers ${covers}; to reach that spot, rebuild the map bigger with npm run new-city -- --slug ${slug} … --size or --bbox.`
      : `This pack plays on ${mapFolder}'s map, which covers ${covers}; pick a spot inside it.`;
  return outside.map((point) =>
    fail(
      'bounds',
      `${point.label} at ${point.lat}, ${point.lon} is ${offMapBy(map, point)} of the map's edge, so the game skips it.`,
      `Check its lat/lon (latitude first, both copied from the same spot on a web map). ${reach}`,
    ),
  );
}

/** How far, and which way, a point lies beyond the map's edge ("about 1.2 km north"). */
function offMapBy(map: GameMap, point: LatLon): string {
  const { meta } = map;
  const [x, z] = projectLatLon(meta, point.lat, point.lon);
  const [west, north] = projectLatLon(meta, meta.north, meta.west);
  const [east, south] = projectLatLon(meta, meta.south, meta.east);
  const dx = x < west ? west - x : x > east ? x - east : 0;
  const dz = z < north ? north - z : z > south ? z - south : 0;
  const way = [z < north ? 'north' : z > south ? 'south' : '', x < west ? 'west' : x > east ? 'east' : ''].filter(Boolean).join('-');
  const metres = Math.hypot(dx, dz);
  const far = metres >= 1000 ? `${(metres / 1000).toFixed(1)} km` : `${Math.max(1, Math.round(metres))} m`;
  return `about ${far} ${way}`;
}

/** Unknown models (the layout's warnings), or one ✅. */
function modelItems(warnings: readonly string[], slug: string): CheckItem[] {
  const unknown = warnings.filter((warning) => /unknown model|props take kit\//.test(warning));
  if (unknown.length === 0) return [pass('models', 'Every model name is one the game knows.')];
  return unknown.map((warning) =>
    fail('models', `${capitalise(warning.replace(/: skipped$/, ''))}, so the game skips it.`, `Use an id from the lists in docs/CITY_PACKS.md (winnipeg/<id>, kit/<id>), a glb:<file>.glb in ${slug}'s models/ folder, or a code landmark registered in game/src/cities/.`),
  );
}

/**
 * Every `glb:` file a pack places must be in that pack's own models/ folder
 * (a child's file wins a name clash with its base's, as in loadCity.ts),
 * really be a .glb, and stay light enough to download.
 */
function glbItems(citiesDir: string, shown: string, own: CityPack, slug: string, base: CityPack | null, bootPrefixes: string[]): CheckItem[] {
  const items: CheckItem[] = [];
  const owner = new Map<string, string>();
  for (const pack of base ? [base, own] : [own]) {
    for (const entry of [...(pack.landmarks ?? []), ...(pack.props ?? [])]) {
      const ref = parseModelRef(entry.model);
      if (ref?.kind === 'glb') owner.set(ref.file, pack === own ? slug : pack.slug);
    }
  }
  for (const [file, folder] of owner) {
    const where = `${shown}/${folder}/models/${file}`;
    const path = join(citiesDir, folder, 'models', file);
    if (!existsSync(path)) {
      items.push(fail('glb', `glb:${file} is placed, but ${where} doesn't exist.`, `Put the file there (the name must match exactly, capitals included), or fix the name in city.json.`));
      // PackModels.ts then logs "[city] couldn't load glb:<file> (<url>), skipped: …" at boot: the same problem.
      bootPrefixes.push(`[city] couldn't load glb:${file} (`);
      continue;
    }
    const bytes = statSync(path).size;
    const head = readFileSync(path).subarray(0, 4).toString('latin1');
    if (head !== GLB_MAGIC) {
      items.push(fail('glb', `${where} isn't a binary glTF (.glb) file.`, 'Export it again as glTF Binary (.glb); a renamed .gltf, .fbx or .obj won\'t load.'));
    } else if (bytes > GLB_WARN_BYTES) {
      items.push(warn('glb', `${where} is ${(bytes / 1024 / 1024).toFixed(1)} MB, slow to download on phones.`, `Shrink it below ${GLB_WARN_BYTES / 1024 / 1024} MB: npx gltf-transform optimize in.glb out.glb --compress meshopt --texture-compress webp.`));
    } else {
      items.push(pass('glb', `${where} is ready (${Math.max(1, Math.round(bytes / 1024))} KB).`));
    }
  }
  return items;
}

/** The spawn must snap to a road (the layout's 30 m rule). */
function spawnItems(pack: CityPack, map: GameMap, layout: CityLayout, slug: string): CheckItem[] {
  const spawn = pack.spawn;
  if (!spawn) return [pass('spawn', 'The sleigh starts at the map\'s own spawn, on a road.')];
  // Off the map: the bounds check has already said so (the game falls back to the map's spawn).
  if (!insideMapBounds(map.meta, spawn)) return [];
  const offRoad = layout.warnings.find((warning) => /from the nearest road/.test(warning));
  if (offRoad) {
    return [fail('spawn', `The ${offRoad}.`, `Move "spawn" in ${slug}'s city.json onto a street: copy the lat/lon from the middle of a road on a web map (the game snaps it to a point on a road within 30 m).`)];
  }
  const [x, z] = projectLatLon(map.meta, spawn.lat, spawn.lon);
  const [sx, sz] = layout.map.meta.spawn;
  return [pass('spawn', `The spawn snaps to a road ${Math.round(Math.hypot(sx - x, sz - z))} m away.`)];
}

/** Pack folders in the cities folder (every subfolder with a city.json). */
function listPacks(citiesDir: string): string[] {
  if (!existsSync(citiesDir)) return [];
  return readdirSync(citiesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(citiesDir, entry.name, 'city.json')))
    .map((entry) => entry.name)
    .sort();
}

/** First letter upper-cased. */
function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A ✅ item. */
function pass(check: string, message: string): CheckItem {
  return { status: 'pass', check, message };
}

/** A ⚠️ item. */
function warn(check: string, message: string, fix: string): CheckItem {
  return { status: 'warn', check, message, fix };
}

/** A ❌ item. */
function fail(check: string, message: string, fix: string): CheckItem {
  return { status: 'fail', check, message, fix };
}
