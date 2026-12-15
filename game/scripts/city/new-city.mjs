#!/usr/bin/env node
// @ts-check
/**
 * `npm run new-city`: turns a spot on the map into a playable city pack.
 *
 *   npm run new-city -- --slug halifax --name Halifax \
 *     --region "Nova Scotia, Canada" --center 44.6476,-63.5728
 *
 * Steps: validate the arguments (cityArgs.mjs), get the raw OpenStreetMap
 * data (from --from-raw, the per-slug download cache, or Overpass via
 * overpass.mjs), build map.json (mapPipeline.mjs), write the pack into
 * game/public/cities/<slug>/, and print a summary with next steps.
 *
 * Files:
 *   game/public/cities/<slug>/map.json    always (re)written; ships with the game
 *   game/public/cities/<slug>/city.json   starter pack, only if absent (or --force)
 *   map/data/<slug>/overpass_raw.json     raw download cache; outside public/ so
 *   map/data/<slug>/slice.json            it never ships, and gitignored (see
 *                                         TECH.md, "Map pipeline")
 *
 * `runNewCity` takes its paths, output streams and fetch as arguments so the
 * whole command can be tested offline against a temporary folder.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEV_SERVER_PORT,
  USAGE,
  WINNIPEG_REFERENCE,
  compassPoint,
  formatBBox,
  isHeavyMap,
  parseNewCityArgs,
  starterCityPack,
} from './cityArgs.mjs';
import { buildGameMap, serializeGameMap } from './mapPipeline.mjs';
import { buildQuery, fetchOverpass } from './overpass.mjs';

/** @typedef {import('./mapPipeline.mjs').OverpassDump} OverpassDump */
/** @typedef {import('./mapPipeline.mjs').BBox} BBox */

/** The repository root, resolved from this file so any cwd works. */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * @typedef {object} RunIO
 * @property {string} [repoRoot] - Where game/ and map/ live.
 * @property {string} [cwd] - Base for relative --from-raw paths.
 * @property {Record<string, string | undefined>} [env] - Environment.
 * @property {(line: string) => void} [out] - Normal output.
 * @property {(line: string) => void} [err] - Progress, warnings and errors.
 * @property {typeof fetch} [fetchImpl] - Injected for tests.
 */

/**
 * Runs the command.
 *
 * @param {string[]} argv - Arguments after the script name.
 * @param {RunIO} [io] - Paths, streams and test seams.
 * @returns {Promise<number>} Exit code: 0 done, 1 failed, 2 bad arguments.
 */
export async function runNewCity(argv, io = {}) {
  const repoRoot = io.repoRoot ?? REPO_ROOT;
  const env = io.env ?? process.env;
  // npm runs scripts from game/; INIT_CWD is where the person typed the command.
  const cwd = io.cwd ?? env.INIT_CWD ?? process.cwd();
  const out = io.out ?? ((line) => process.stdout.write(`${line}\n`));
  const err = io.err ?? ((line) => process.stderr.write(`${line}\n`));
  /** @param {string} p @returns {string} p relative to the repo, for display. */
  const show = (p) => relative(repoRoot, p) || '.';

  const parsed = parseNewCityArgs(argv, env);
  if (!parsed.ok) {
    if (parsed.help) {
      out(USAGE);
      return 0;
    }
    err(`Can't build the map yet:\n${parsed.errors.map((e) => `  - ${e}`).join('\n')}`);
    err('\nRun "npm run new-city -- --help" for all options.');
    return 2;
  }
  const { options, warnings } = parsed;
  for (const warning of warnings) err(`Note: ${warning}`);

  const outDir = join(repoRoot, 'game', 'public', 'cities', options.slug);
  const cacheDir = join(repoRoot, 'map', 'data', options.slug);
  const mapPath = join(outDir, 'map.json');
  const cityPath = join(outDir, 'city.json');

  // 1. Raw OpenStreetMap data.
  /** @type {OverpassDump} */
  let dump;
  /** @type {string} */
  let source;
  try {
    if (options.fromRaw !== null) {
      const rawPath = isAbsolute(options.fromRaw) ? options.fromRaw : resolve(cwd, options.fromRaw);
      dump = readDump(rawPath);
      source = show(rawPath);
      err(`Building from ${source} (no download).`);
    } else {
      const cached = options.refetch ? null : readCache(cacheDir, options.bbox);
      if (cached) {
        dump = cached;
        source = `${show(cacheDir)}/overpass_raw.json (cached)`;
        err(`Using the OpenStreetMap download cached in ${show(cacheDir)}/ (add --refetch for fresh data).`);
      } else {
        err(`Map area: ${formatBBox(options.bbox)} (${describeExtent(options.extent)}).`);
        const query = buildQuery(options.bbox);
        const fetched = await fetchOverpass(query, { log: err, fetchImpl: io.fetchImpl });
        dump = fetched.dump;
        writeCache(cacheDir, fetched.text, {
          bbox: options.bbox,
          center: options.center,
          extentM: options.extent,
          endpoint: fetched.endpoint,
          fetchedAt: new Date().toISOString(),
          query,
        });
        source = `${show(cacheDir)}/overpass_raw.json`;
      }
    }
  } catch (error) {
    err(`\n${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  // 2. Build.
  const known = riverNames(dump);
  for (const river of options.rivers) {
    if (!known.includes(river)) {
      err(
        `Note: no river called "${river}" in this area` +
          (known.length > 0 ? ` (rivers here: ${known.join(', ')}).` : ' (OSM has no rivers here).'),
      );
    }
  }
  err('Building the map...');
  const { map, stats } = buildGameMap(dump, {
    bbox: options.bbox,
    spawnAnchor: options.spawn ?? options.center,
    rivers: options.rivers,
  });
  for (const warning of stats.warnings) err(`Note: ${warning}`);
  if (map.roads.length === 0) {
    err(
      `\nNo drivable streets in ${formatBBox(options.bbox)}, so there is nowhere to drive. ` +
        'Check that --center is latitude,longitude (in that order) and sits in a town, or try a larger --size.',
    );
    return 1;
  }

  // 3. Write the pack.
  const mapText = serializeGameMap(map);
  mkdirSync(outDir, { recursive: true });
  writeAtomic(mapPath, mapText);
  const cityExisted = existsSync(cityPath);
  /** @type {string} */
  let cityNote;
  if (!cityExisted || options.force) {
    const pack = starterCityPack({ ...options, spawn: stats.spawnLatLon });
    writeAtomic(cityPath, `${JSON.stringify(pack, null, 2)}\n`);
    cityNote = cityExisted ? 'replaced with a fresh starter (--force)' : 'new starter pack';
  } else {
    cityNote = 'kept as it was (add --force to replace it)';
  }

  // 4. Summary.
  const mapBytes = Buffer.byteLength(mapText);
  const km2 = (options.extent.widthM * options.extent.heightM) / 1e6;
  const lines = [
    '',
    `Done! Built ${options.name}, ${options.region} (${options.slug}).`,
    '',
    `  Area        ${describeExtent(options.extent)}`,
    `  Buildings   ${fmt(map.buildings.length)} (${stats.buildingsDropped} slivers dropped)`,
    `  Roads       ${fmt(map.roads.length)} streets, ${stats.roadKm.toFixed(1)} km`,
    `  Water       ${map.water.length} areas${describeWaterSources(stats)}    Parks  ${map.parks.length}`,
    `  map.json    ${kb(mapBytes)} (Winnipeg's is ${kb(WINNIPEG_REFERENCE.mapBytes)})`,
    `  Spawn       ${stats.spawnLatLon.lat.toFixed(6)},${stats.spawnLatLon.lon.toFixed(6)} on ` +
      `${stats.spawnStreet || 'an unnamed road'}, facing ${Math.round(stats.spawnHeadingDeg)}° (${compassPoint(stats.spawnHeadingDeg)})`,
    '',
    '  Files',
    `    ${show(mapPath)}`,
    `    ${show(cityPath)}  (${cityNote})`,
    `    ${source}  (raw OSM data, not shipped)`,
  ];
  if (isHeavyMap(mapBytes, map.buildings.length)) {
    lines.push(
      '',
      `  Heads up: this map is over twice as heavy as Winnipeg's (${km2.toFixed(1)} km²). It will load more slowly, ` +
        'especially on phones. A smaller --size keeps it snappy.',
    );
  }
  if (stats.unbuiltRivers.length > 0) {
    const flags = stats.unbuiltRivers.map((r) => `--river "${r}"`).join(' ');
    lines.push(
      '',
      `  Rivers: OpenStreetMap has ${stats.unbuiltRivers.join(', ')} here only as a line, so the game would show dry land.`,
      `  To fill in the water, run the same command again with ${flags}`,
    );
  }
  lines.push(
    '',
    'Next steps',
    '  1. Start the game:   cd game && npm run dev',
    `  2. Open it with ?city=${options.slug} on the end of the address, e.g. http://127.0.0.1:${DEV_SERVER_PORT}/?city=${options.slug}`,
    `  3. Make it yours: edit ${show(cityPath)} (landmarks, signs, set pieces, spawn).`,
    '     docs/CITY_PACKS.md explains every field.',
    `  4. Check it and look at it:   npm run check-city -- ${options.slug}`,
    `                                npm run shot -- --city ${options.slug} --spawn`,
    `  5. To make it the game's default city, set "default": "${options.slug}" in game/public/cities/index.json.`,
  );
  out(lines.join('\n'));
  return 0;
}

/**
 * Reads and sanity-checks an Overpass dump from disk.
 *
 * @param {string} path - The file.
 * @returns {OverpassDump} The parsed dump.
 * @throws {Error} With a fix-it message when missing or not a dump.
 */
function readDump(path) {
  if (!existsSync(path)) throw new Error(`--from-raw: no file at ${path}. Check the path (relative paths start where you ran the command).`);
  /** @type {unknown} */
  let data;
  try {
    data = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`--from-raw: ${path} is not valid JSON. It should be an Overpass dump (JSON with an "elements" list).`);
  }
  if (!data || typeof data !== 'object' || !Array.isArray(/** @type {{ elements?: unknown }} */ (data).elements)) {
    throw new Error(`--from-raw: ${path} has no "elements" list, so it is not an Overpass JSON dump.`);
  }
  return /** @type {OverpassDump} */ (data);
}

/**
 * Loads the cached download for this slug when it covers exactly this bbox.
 *
 * @param {string} cacheDir - map/data/<slug>.
 * @param {BBox} bbox - The requested slice.
 * @returns {OverpassDump | null} The cached dump, or null to download afresh.
 */
function readCache(cacheDir, bbox) {
  const metaPath = join(cacheDir, 'slice.json');
  const rawPath = join(cacheDir, 'overpass_raw.json');
  if (!existsSync(metaPath) || !existsSync(rawPath)) return null;
  try {
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    const same = ['south', 'west', 'north', 'east'].every(
      (k) => meta.bbox?.[k] === bbox[/** @type {keyof BBox} */ (k)],
    );
    return same ? readDump(rawPath) : null;
  } catch {
    // A damaged cache is not an error: just download again.
    return null;
  }
}

/**
 * Saves the raw download (byte-for-byte as received) and its metadata.
 *
 * @param {string} cacheDir - map/data/<slug>.
 * @param {string} rawText - The Overpass response body.
 * @param {object} meta - What was fetched, from where, and when.
 */
function writeCache(cacheDir, rawText, meta) {
  mkdirSync(cacheDir, { recursive: true });
  writeAtomic(join(cacheDir, 'overpass_raw.json'), rawText);
  writeAtomic(join(cacheDir, 'slice.json'), `${JSON.stringify(meta, null, 2)}\n`);
}

/**
 * Writes via a temp file and rename, so an interrupted run never leaves a
 * half-written map.json for the game to choke on.
 *
 * @param {string} path - Destination.
 * @param {string} text - Contents.
 */
function writeAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

/**
 * Names of all `waterway=river` ways in a dump.
 *
 * @param {OverpassDump} dump - The dump.
 * @returns {string[]} Sorted unique names.
 */
function riverNames(dump) {
  const names = new Set();
  for (const el of dump.elements) {
    if (el.type === 'way' && el.tags?.waterway === 'river' && el.tags.name) names.add(el.tags.name);
  }
  return [...names].sort();
}

/**
 * "2.0 km x 2.0 km (4.0 km²)".
 *
 * @param {{ widthM: number, heightM: number }} extent - Slice size.
 * @returns {string} The description.
 */
function describeExtent(extent) {
  const km2 = (extent.widthM * extent.heightM) / 1e6;
  return `${(extent.widthM / 1000).toFixed(2)} km x ${(extent.heightM / 1000).toFixed(2)} km, ${km2.toFixed(2)} km²`;
}

/**
 * Where the lake and sea polygons came from, when there are any, e.g.
 * " (2 from lake/river relations, 1 sea)".
 *
 * @param {{ relationWaterAreas: number, seaAreas: number }} stats - Build stats.
 * @returns {string} The note, or "" when all water came from plain ways.
 */
function describeWaterSources(stats) {
  const parts = [];
  if (stats.relationWaterAreas > 0) parts.push(`${stats.relationWaterAreas} from lake/river relations`);
  if (stats.seaAreas > 0) parts.push(`${stats.seaAreas} sea`);
  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}

/**
 * A count with thousands separators.
 *
 * @param {number} n - The count.
 * @returns {string} e.g. "2,604".
 */
function fmt(n) {
  return n.toLocaleString('en-US');
}

/**
 * A byte count in KB.
 *
 * @param {number} bytes - Size.
 * @returns {string} e.g. "489 KB".
 */
function kb(bytes) {
  return `${Math.round(bytes / 1024)} KB`;
}

// Run only when executed directly, not when imported by the tests.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await runNewCity(process.argv.slice(2));
}
