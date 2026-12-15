// @ts-check
/**
 * The pure half of `npm run new-city`: argument parsing and validation, the
 * slice geometry, the size budget, the starter city.json, and the text of
 * the final summary. No files, no network, so all of it is unit-tested.
 *
 * The person reading these messages is often not a programmer (or is a
 * coding agent acting for one), so every error says what was wrong and
 * exactly what to type instead.
 */

import { parseArgs } from 'node:util';
import { metresPerDegree } from './mapPipeline.mjs';

/** @typedef {import('./mapPipeline.mjs').BBox} BBox */
/** @typedef {import('./mapPipeline.mjs').LatLon} LatLon */
/** @typedef {import('../../src/city/CityPack').CityPack} CityPack */

/**
 * The size budget, measured against the Winnipeg slice the game is tuned
 * for: 2.15 km x 2.45 km (5.3 km^2), 2,604 buildings, 82 km of streets and
 * a 489 KB map.json.
 */
export const SIZE_LIMITS = {
  /** Default square side: 4 km^2, about three quarters of Winnipeg's slice. */
  defaultM: 2000,
  /** Below a few blocks there is nothing to drive around. */
  minM: 300,
  /** Above this (9 km^2, ~1.7x Winnipeg) loading and memory start to show: warn. */
  softMaxM: 3000,
  /**
   * Above this (25 km^2, ~5x Winnipeg) Overpass often times out on a dense
   * city, map.json runs to several MB, and the game builds every building
   * at boot: refuse unless --force.
   */
  hardMaxM: 5000,
};

/** Winnipeg's built map, the yardstick for the post-build size notice. */
export const WINNIPEG_REFERENCE = { mapBytes: 500_464, buildings: 2604, areaKm2: 5.26 };

/**
 * The port `npm run dev` serves on (vite.config.ts `server.port`; a test
 * keeps the two equal). Printed in the next steps, so it must be the real one.
 */
export const DEV_SERVER_PORT = 5188;

/**
 * Whether a built map is heavy enough to warn about: over twice Winnipeg's
 * map.json bytes or building count. Shared by new-city's summary and
 * check-city's size check, so both draw the line in the same place.
 *
 * @param {number} mapBytes - Size of map.json in bytes.
 * @param {number} buildings - Number of buildings in it.
 * @returns {boolean} True when the map will load noticeably slower than Winnipeg's.
 */
export function isHeavyMap(mapBytes, buildings) {
  return mapBytes > 2 * WINNIPEG_REFERENCE.mapBytes || buildings > 2 * WINNIPEG_REFERENCE.buildings;
}

/** Folder-name rule from CityPack.slug: lowercase letters, digits, single hyphens. */
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Display text stays short so it fits the HUD and the gallery cards. */
const MAX_TEXT = 40;

/** Example command reused in help and error text. */
const EXAMPLE =
  'npm run new-city -- --slug halifax --name Halifax --region "Nova Scotia, Canada" --center 44.6476,-63.5728';

/** Full usage text for --help and argument errors. */
export const USAGE = `Make a city pack from OpenStreetMap.

Usage (from the game/ folder):
  npm run new-city -- --slug <slug> --name "<Name>" --region "<Region>" --center <lat,lon> [options]

Required:
  --slug <slug>        Folder name: lowercase letters, digits and hyphens (e.g. halifax, new-york).
  --name "<Name>"      The city as locals say it (e.g. "Halifax").
  --region "<Region>"  Province/state and country (e.g. "Nova Scotia, Canada").
  --center <lat,lon>   Middle of the map, latitude first (copy it from any web map).

Options:
  --size <metres>      Side of the square map (default ${SIZE_LIMITS.defaultM}; also "1.5km").
                       Over ${SIZE_LIMITS.softMaxM} m warns; over ${SIZE_LIMITS.hardMaxM} m needs --force.
  --bbox <s,w,n,e>     Exact bounds instead of --center/--size (south,west,north,east).
  --spawn <lat,lon>    Where the sleigh starts (snaps to the nearest named street).
                       Default: the named street nearest the centre.
  --river "<Name>"     Fill in a river OSM has only as a line (repeatable). The summary
                       lists any such rivers.
  --from-raw <file>    Build from an Overpass dump on disk instead of downloading.
  --refetch            Download again even if a cached download for this area exists.
  --force              Overwrite an existing city.json, and allow maps over ${SIZE_LIMITS.hardMaxM} m.
  --help               Show this text.

Example:
  ${EXAMPLE}`;

/**
 * @typedef {object} NewCityOptions
 * @property {string} slug
 * @property {string} name
 * @property {string} region
 * @property {BBox} bbox - The slice to fetch and build.
 * @property {LatLon} center - Centre of the slice.
 * @property {{ widthM: number, heightM: number }} extent - Slice size on the ground.
 * @property {LatLon | null} spawn - Explicit spawn anchor, if given.
 * @property {string[]} rivers - Rivers to rebuild from their centre lines.
 * @property {string | null} fromRaw - Dump path, if building offline.
 * @property {boolean} refetch
 * @property {boolean} force
 */

/**
 * @typedef {{ ok: true, options: NewCityOptions, warnings: string[] }
 *   | { ok: false, help: boolean, errors: string[] }} ParseResult
 */

/**
 * Parses and validates the command line.
 *
 * @param {string[]} argv - Arguments after the script name.
 * @param {Record<string, string | undefined>} [env] - Environment, used only
 *   to spot options npm swallowed because the `--` separator was missing.
 * @returns {ParseResult} Options plus warnings, or every problem found.
 */
export function parseNewCityArgs(argv, env = {}) {
  const parsed = tryParseArgs(argv);
  if (typeof parsed === 'string') return { ok: false, help: false, errors: [parsed] };
  const { values, positionals } = parsed;
  if (values.help) return { ok: false, help: true, errors: [] };

  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const warnings = [];

  // `npm run new-city --slug x` (no `--`) hands the options to npm, which
  // stores them as npm_config_* and passes only the bare values along.
  if (values.slug === undefined && env.npm_config_slug !== undefined) {
    return {
      ok: false,
      help: false,
      errors: [`npm swallowed the options: put "--" right after "npm run new-city", like this:\n  ${EXAMPLE}`],
    };
  }
  if (positionals.length > 0) {
    errors.push(
      `Unexpected "${positionals.join(' ')}". Every value needs its option name in front (e.g. --name "Halifax"), ` +
        'and values with spaces need quotes.',
    );
  }

  const slug = values.slug;
  if (slug === undefined) errors.push('Missing --slug. Example: --slug halifax');
  else if (!SLUG_RE.test(slug) || slug.length > MAX_TEXT) {
    errors.push(
      `--slug "${slug}" is not a valid folder name. Use lowercase letters, digits and single hyphens, ` +
        `at most ${MAX_TEXT} characters (e.g. --slug ${suggestSlug(slug) || 'halifax'}).`,
    );
  }
  const name = checkText('name', values.name, '--name "Halifax"', errors);
  const region = checkText('region', values.region, '--region "Nova Scotia, Canada"', errors);

  /** @type {BBox | null} */
  let bbox = null;
  /** @type {LatLon | null} */
  let center = null;
  if (values.bbox !== undefined) {
    if (values.center !== undefined || values.size !== undefined) {
      errors.push('Use either --bbox, or --center with --size, not both.');
    }
    bbox = parseBBox(values.bbox, errors);
    if (bbox) center = { lat: (bbox.south + bbox.north) / 2, lon: (bbox.west + bbox.east) / 2 };
  } else if (values.center === undefined) {
    errors.push('Missing --center. Give the middle of your map as latitude,longitude, e.g. --center 44.6476,-63.5728');
  } else {
    center = parseLatLon('center', values.center, errors);
    const size = values.size === undefined ? SIZE_LIMITS.defaultM : parseSize(values.size, errors);
    if (center && size !== null) bbox = bboxAround(center, size);
  }

  /** @type {{ widthM: number, heightM: number } | null} */
  let extent = null;
  if (bbox) {
    extent = bboxExtent(bbox);
    const budget = checkSizeBudget(extent, values.force === true);
    if (budget.level === 'refuse') errors.push(budget.message);
    else if (budget.level === 'warn') warnings.push(budget.message);
  }

  const spawn = values.spawn === undefined ? null : parseLatLon('spawn', values.spawn, errors);
  if (spawn && bbox && !insideBBox(spawn, bbox)) {
    errors.push(
      `--spawn ${values.spawn} is outside the map area (${formatBBox(bbox)}). ` +
        'Pick a point inside it, or leave --spawn out to start near the centre.',
    );
  }

  if (errors.length > 0 || !slug || !name || !region || !bbox || !center || !extent) {
    return { ok: false, help: false, errors };
  }
  return {
    ok: true,
    warnings,
    options: {
      slug,
      name,
      region,
      bbox,
      center,
      extent,
      spawn,
      rivers: values.river ?? [],
      fromRaw: values['from-raw'] ?? null,
      refetch: values.refetch === true,
      force: values.force === true,
    },
  };
}

/** Option table for node:util parseArgs. */
const OPTION_SPEC = /** @type {const} */ ({
  slug: { type: 'string' },
  name: { type: 'string' },
  region: { type: 'string' },
  center: { type: 'string' },
  size: { type: 'string' },
  bbox: { type: 'string' },
  spawn: { type: 'string' },
  river: { type: 'string', multiple: true },
  'from-raw': { type: 'string' },
  refetch: { type: 'boolean' },
  force: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
});

/**
 * Runs node:util parseArgs, turning its exceptions into friendly text.
 *
 * @param {string[]} argv - Arguments after the script name.
 * @returns {ReturnType<typeof parseRaw> | string} Parsed values, or an error message.
 */
function tryParseArgs(argv) {
  try {
    return parseRaw(joinNegativeValues(argv));
  } catch (error) {
    return explainParseError(error);
  }
}

/**
 * Glues a negative-number value onto its option ("--center -33.86,151.2"
 * becomes "--center=-33.86,151.2"). parseArgs otherwise refuses any value
 * starting with "-", and southern or western coordinates often do.
 *
 * @param {string[]} argv - Raw arguments.
 * @returns {string[]} Arguments safe for parseArgs.
 */
function joinNegativeValues(argv) {
  /** @type {string[]} */
  const joined = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const name = arg.startsWith('--') ? arg.slice(2) : '';
    const spec = Object.hasOwn(OPTION_SPEC, name) ? OPTION_SPEC[/** @type {keyof typeof OPTION_SPEC} */ (name)] : null;
    const next = argv[i + 1];
    if (spec?.type === 'string' && next !== undefined && /^-\d/.test(next)) {
      joined.push(`${arg}=${next}`);
      i += 1;
    } else {
      joined.push(arg);
    }
  }
  return joined;
}

/**
 * parseArgs with this command's option table (strict: unknown flags throw).
 *
 * @param {string[]} argv - Arguments after the script name.
 * @returns The option values and any positional words.
 */
function parseRaw(argv) {
  return parseArgs({ args: argv, options: OPTION_SPEC, strict: true, allowPositionals: true });
}

/**
 * Rewords parseArgs' errors (unknown flag, missing value) for a non-coder.
 *
 * @param {unknown} error - What parseArgs threw.
 * @returns {string} A friendly message.
 */
function explainParseError(error) {
  const message = error instanceof Error ? error.message : String(error);
  const unknown = /Unknown option '([^']+)'/.exec(message);
  if (unknown) {
    return `Unknown option ${unknown[1]}. Run "npm run new-city -- --help" to see the options.`;
  }
  const missing = /Option '(?:-\w, )?(--[\w-]+)[^']*' argument missing/.exec(message);
  if (missing) return `${missing[1]} needs a value after it (see "npm run new-city -- --help").`;
  return `${message}\nRun "npm run new-city -- --help" to see the options.`;
}

/**
 * Checks a required display-text option.
 *
 * @param {string} option - Option name without dashes.
 * @param {string | undefined} value - The value given.
 * @param {string} example - Example usage for the message.
 * @param {string[]} errors - Collects problems.
 * @returns {string | null} The trimmed text, or null when invalid.
 */
function checkText(option, value, example, errors) {
  const text = value?.trim();
  if (!text) {
    errors.push(`Missing --${option}. Example: ${example}`);
    return null;
  }
  if (text.length > MAX_TEXT) {
    errors.push(`--${option} is ${text.length} characters; keep it to ${MAX_TEXT} so it fits the game's screens.`);
    return null;
  }
  return text;
}

/**
 * A slug-shaped version of free text, for "did you mean" hints.
 *
 * @param {string} text - Anything.
 * @returns {string} Lowercase, hyphenated, ASCII-only.
 */
function suggestSlug(text) {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_TEXT);
}

/**
 * Parses "lat,lon", catching the classic swapped-order mistake.
 *
 * @param {string} option - Option name, for messages.
 * @param {string} text - The value given.
 * @param {string[]} errors - Collects problems.
 * @returns {LatLon | null} The point, or null when invalid.
 */
function parseLatLon(option, text, errors) {
  const parts = text.split(',').map((p) => p.trim());
  const [lat, lon] = parts.map(Number);
  if (parts.length !== 2 || parts.some((p) => p === '') || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    errors.push(
      `--${option} "${text}" should be two numbers, latitude then longitude, separated by a comma ` +
        '(e.g. 44.6476,-63.5728; no spaces unless you quote it).',
    );
    return null;
  }
  if (Math.abs(lat) > 90) {
    const hint = Math.abs(lon) <= 90 && Math.abs(lat) <= 180 ? ` It looks like longitude,latitude: try --${option} ${lon},${lat}` : '';
    errors.push(`--${option} latitude ${lat} is outside -90..90.${hint}`);
    return null;
  }
  if (Math.abs(lon) > 180) {
    errors.push(`--${option} longitude ${lon} is outside -180..180.`);
    return null;
  }
  return { lat, lon };
}

/**
 * Parses a map size: metres, or with an "m"/"km" suffix.
 *
 * @param {string} text - e.g. "1500", "1500m", "1.5km".
 * @param {string[]} errors - Collects problems.
 * @returns {number | null} Metres, or null when invalid.
 */
function parseSize(text, errors) {
  const match = /^\s*(\d+(?:\.\d+)?)\s*(m|km)?\s*$/i.exec(text);
  if (!match) {
    errors.push(`--size "${text}" should be a distance in metres, e.g. --size 1500 (or --size 1.5km).`);
    return null;
  }
  const metres = Number(match[1]) * (match[2]?.toLowerCase() === 'km' ? 1000 : 1);
  if (metres < SIZE_LIMITS.minM) {
    errors.push(`--size ${metres} m is too small to drive around; use at least ${SIZE_LIMITS.minM}.`);
    return null;
  }
  return metres;
}

/**
 * Parses "south,west,north,east".
 *
 * @param {string} text - The value given.
 * @param {string[]} errors - Collects problems.
 * @returns {BBox | null} The bbox, or null when invalid.
 */
function parseBBox(text, errors) {
  const parts = text.split(',').map((p) => Number(p.trim()));
  if (parts.length !== 4 || !parts.every(Number.isFinite)) {
    errors.push(`--bbox "${text}" should be four numbers: south,west,north,east (e.g. 49.883,-97.148,49.905,-97.118).`);
    return null;
  }
  const [south, west, north, east] = parts;
  if (south >= north || west >= east || Math.abs(south) > 90 || Math.abs(north) > 90) {
    errors.push(
      `--bbox "${text}" is not south,west,north,east: south must be below north and west left of east ` +
        '(e.g. 49.883,-97.148,49.905,-97.118).',
    );
    return null;
  }
  return { south, west, north, east };
}

/**
 * A square slice of `sizeM` metres centred on a point, rounded to 6
 * decimals (~10 cm) so the bbox, cache key and map metadata stay tidy.
 *
 * @param {LatLon} center - Centre in degrees.
 * @param {number} sizeM - Side length in metres.
 * @returns {BBox} The bbox.
 */
export function bboxAround(center, sizeM) {
  const scale = metresPerDegree(center.lat);
  const dLat = sizeM / 2 / scale.lat;
  const dLon = sizeM / 2 / scale.lon;
  /** @param {number} v @returns {number} v rounded to 6 decimals. */
  const r6 = (v) => Math.round(v * 1e6) / 1e6;
  return { south: r6(center.lat - dLat), west: r6(center.lon - dLon), north: r6(center.lat + dLat), east: r6(center.lon + dLon) };
}

/**
 * Ground size of a bbox, on the same projection the map uses.
 *
 * @param {BBox} bbox - The bbox.
 * @returns {{ widthM: number, heightM: number }} East-west and north-south extent.
 */
export function bboxExtent(bbox) {
  const scale = metresPerDegree((bbox.south + bbox.north) / 2);
  return { widthM: (bbox.east - bbox.west) * scale.lon, heightM: (bbox.north - bbox.south) * scale.lat };
}

/**
 * Whether a point lies inside a bbox.
 *
 * @param {LatLon} p - The point.
 * @param {BBox} bbox - The bbox.
 * @returns {boolean} True when inside (edges included).
 */
function insideBBox(p, bbox) {
  return p.lat >= bbox.south && p.lat <= bbox.north && p.lon >= bbox.west && p.lon <= bbox.east;
}

/**
 * A bbox as "s,w,n,e" text.
 *
 * @param {BBox} bbox - The bbox.
 * @returns {string} The text.
 */
export function formatBBox(bbox) {
  return `${bbox.south},${bbox.west},${bbox.north},${bbox.east}`;
}

/**
 * Applies the size budget to a slice's longer side.
 *
 * @param {{ widthM: number, heightM: number }} extent - Slice size.
 * @param {boolean} force - Whether --force was given.
 * @returns {{ level: 'ok' | 'warn' | 'refuse', message: string }} Verdict and message.
 */
export function checkSizeBudget(extent, force) {
  const side = Math.max(extent.widthM, extent.heightM);
  const km2 = (extent.widthM * extent.heightM) / 1e6;
  const what = `${(side / 1000).toFixed(1)} km across (${km2.toFixed(1)} km², Winnipeg's map is ${WINNIPEG_REFERENCE.areaKm2} km²)`;
  if (side > SIZE_LIMITS.hardMaxM && !force) {
    return {
      level: 'refuse',
      message:
        `This map would be ${what}, over the ${SIZE_LIMITS.hardMaxM / 1000} km limit: the download may time out and ` +
        `the game would load slowly. Use a smaller --size (the default is ${SIZE_LIMITS.defaultM}), ` +
        'or add --force if you really want it.',
    };
  }
  if (side > SIZE_LIMITS.softMaxM) {
    return {
      level: 'warn',
      message: `This map is ${what}. Big maps download slowly and make the game heavier to load; ${SIZE_LIMITS.defaultM} m is the default.`,
    };
  }
  return { level: 'ok', message: '' };
}

/** `CITY_PACK_SCHEMA_VERSION` from src/city/CityPack.ts (a test keeps them equal). */
export const CITY_PACK_SCHEMA_VERSION = 1;

/**
 * The starter city.json: identity, the spawn the map was built with, and
 * empty lists ready to fill in (see docs/CITY_PACKS.md).
 *
 * @param {{ slug: string, name: string, region: string, spawn: LatLon }} input - Pack identity and spawn.
 * @returns {CityPack} The pack.
 */
export function starterCityPack({ slug, name, region, spawn }) {
  return {
    schemaVersion: CITY_PACK_SCHEMA_VERSION,
    slug,
    name,
    region,
    map: 'map.json',
    // No heading: the engine then faces along the nearest road, which stays
    // right if someone moves the spawn by editing only lat/lon.
    spawn: { lat: round6(spawn.lat), lon: round6(spawn.lon) },
    landmarks: [],
    props: [],
    setPieces: [],
    shopChains: [],
  };
}

/**
 * Rounds degrees to 6 decimals (~10 cm), plenty for a hand-edited file.
 *
 * @param {number} v - Degrees.
 * @returns {number} The rounded value.
 */
function round6(v) {
  return Math.round(v * 1e6) / 1e6;
}

/**
 * Compass point for a bearing, for the summary ("facing 92° (E)").
 *
 * @param {number} deg - Bearing in degrees, 0 = north.
 * @returns {string} One of N, NE, E, SE, S, SW, W, NW.
 */
export function compassPoint(deg) {
  const points = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  return points[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
}
