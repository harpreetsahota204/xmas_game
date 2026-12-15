// @ts-check
/**
 * The pure half of `npm run check-city` and `npm run shot`: argument
 * parsing, landmark-name matching, turning what the browser printed into
 * report items, and the report itself. No files, no browser, so all of it
 * is unit-tested (cityTools.test.ts).
 *
 * The reader is often not a programmer, or is a coding agent acting for
 * one, so every error says what was wrong and exactly what to type instead.
 */

import { join } from 'node:path';
import { parseArgs } from 'node:util';

/** @typedef {import('./cityChecks').CheckItem} CheckItem */
/** @typedef {import('./gameSession.mjs').ConsoleEntry} ConsoleEntry */

/** Usage text for `npm run check-city -- --help` and argument errors. */
export const CHECK_USAGE = `Check a city pack before you play or share it.

Usage (from the game/ folder):
  npm run check-city -- <slug> [--no-boot] [--json]

  <slug>      The pack's folder name in game/public/cities/ (e.g. winnipeg).
  --no-boot   Only check the files; skip starting the game in a headless browser.
  --json      Print the report as JSON (for scripts and agents).
  --help      Show this text.

Exit code: 0 when nothing is ❌, 1 when something must be fixed (or the arguments are wrong).`;

/** Usage text for `npm run shot -- --help` and argument errors. */
export const SHOT_USAGE = `Save a screenshot of a spot in a city pack (no HUD), to look at your work.

Usage (from the game/ folder):
  npm run shot -- --city <slug> --at "<landmark name>"   [--view aerial|street] [--out <file.png>]
  npm run shot -- --city <slug> --lat <lat> --lon <lon>  [--view street|aerial] [--out <file.png>]
  npm run shot -- --city <slug> --spawn                  [--view street|aerial] [--out <file.png>]

  --city <slug>      The pack's folder name in game/public/cities/.
  --at "<name>"      A landmark from the pack (or the pack it extends); any part of the name, any case.
  --lat/--lon        A spot on the map, latitude first (copy both from a web map).
  --spawn            Where the sleigh starts a shift.
  --view             aerial: up high and pulled back (default for --at).
                     street: at eye height behind the sleigh (default otherwise).
  --out <file.png>   Where to save it. Default: artifacts/shots/<slug>-<target>.png (inside game/).
  --help             Show this text.

Exit code: 0 with the screenshot's path printed, 1 if it couldn't be taken.`;

/** Where shots go unless --out says otherwise (relative to game/; gitignored there). */
export const SHOTS_DIR = 'artifacts/shots';

/**
 * @typedef {object} CheckCityOptions
 * @property {string} slug - The pack to check.
 * @property {boolean} boot - Whether to run the browser boot check.
 * @property {boolean} json - Whether to print JSON.
 */

/**
 * @typedef {{ kind: 'landmark', name: string }
 *   | { kind: 'point', lat: number, lon: number }
 *   | { kind: 'spawn' }} ShotTarget
 */

/**
 * @typedef {object} ShotOptions
 * @property {string} slug - The pack.
 * @property {ShotTarget} target - What to frame.
 * @property {'aerial' | 'street'} view - Camera style.
 * @property {string | null} out - Output path as given, or null for the default.
 */

/**
 * @template T
 * @typedef {{ ok: true, options: T } | { ok: false, help: boolean, errors: string[] }} Parsed
 */

/**
 * Parses `check-city` arguments.
 *
 * @param {string[]} argv - Arguments after `npm run check-city --`.
 * @returns {Parsed<CheckCityOptions>} The options, or the errors (or a help request).
 */
export function parseCheckCityArgs(argv) {
  /** @type {ReturnType<typeof parseArgs>} */
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { 'no-boot': { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean' } },
    });
  } catch (error) {
    return { ok: false, help: false, errors: [`${/** @type {Error} */ (error).message.split('\n')[0]}`] };
  }
  const { values, positionals } = parsed;
  if (values.help) return { ok: false, help: true, errors: [] };
  if (positionals.length !== 1) {
    return {
      ok: false,
      help: false,
      errors: [positionals.length === 0 ? 'Name the pack to check, e.g. npm run check-city -- winnipeg' : `Check one pack at a time (got ${positionals.join(', ')}).`],
    };
  }
  return { ok: true, options: { slug: positionals[0], boot: !values['no-boot'], json: Boolean(values.json) } };
}

/**
 * `--lon -97.1` reads to parseArgs like a second flag (it wants
 * `--lon=-97.1`), and negative longitudes are the norm west of Greenwich,
 * so glue a dash-led number onto its flag first.
 *
 * @param {string[]} argv - Raw arguments.
 * @param {string[]} flags - Options that take numbers (without dashes).
 * @returns {string[]} The arguments with `--flag -N` joined as `--flag=-N`.
 */
export function joinNegativeNumbers(argv, flags) {
  /** @type {string[]} */
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1];
    if (flags.some((flag) => argv[i] === `--${flag}`) && next !== undefined && /^-\d/.test(next)) {
      out.push(`${argv[i]}=${next}`);
      i++;
    } else {
      out.push(argv[i]);
    }
  }
  return out;
}

/**
 * Parses `shot` arguments.
 *
 * @param {string[]} argv - Arguments after `npm run shot --`.
 * @returns {Parsed<ShotOptions>} The options, or the errors (or a help request).
 */
export function parseShotArgs(argv) {
  /** @type {ReturnType<typeof parseArgs>} */
  let parsed;
  try {
    parsed = parseArgs({
      args: joinNegativeNumbers(argv, ['lat', 'lon']),
      options: {
        city: { type: 'string' },
        at: { type: 'string' },
        lat: { type: 'string' },
        lon: { type: 'string' },
        spawn: { type: 'boolean' },
        out: { type: 'string' },
        view: { type: 'string' },
        help: { type: 'boolean' },
      },
    });
  } catch (error) {
    return { ok: false, help: false, errors: [`${/** @type {Error} */ (error).message.split('\n')[0]}`] };
  }
  const values = /** @type {Record<string, string | boolean | undefined>} */ (parsed.values);
  if (values.help) return { ok: false, help: true, errors: [] };
  /** @type {string[]} */
  const errors = [];
  const slug = typeof values.city === 'string' ? values.city : '';
  if (!slug) errors.push('Say which pack with --city <slug>, e.g. --city winnipeg');

  const hasPoint = values.lat !== undefined || values.lon !== undefined;
  const chosen = [values.at !== undefined, hasPoint, Boolean(values.spawn)].filter(Boolean).length;
  /** @type {ShotTarget | null} */
  let target = null;
  if (chosen !== 1) {
    errors.push(`Pick ${chosen === 0 ? 'what to shoot' : 'just one thing to shoot'}: --at "<landmark name>", --lat <lat> --lon <lon>, or --spawn.`);
  } else if (typeof values.at === 'string') {
    if (values.at.trim() === '') errors.push('--at needs a landmark name, e.g. --at "Union Bank Tower"');
    else target = { kind: 'landmark', name: values.at };
  } else if (hasPoint) {
    const lat = Number(values.lat);
    const lon = Number(values.lon);
    if (values.lat === undefined || values.lon === undefined) errors.push('Give both --lat and --lon (latitude first, e.g. --lat 49.8989 --lon -97.1396).');
    else if (!Number.isFinite(lat) || Math.abs(lat) > 90) errors.push(`--lat ${values.lat} should be a latitude in degrees, -90 to 90 (e.g. 49.8989).`);
    else if (!Number.isFinite(lon) || Math.abs(lon) > 180) errors.push(`--lon ${values.lon} should be a longitude in degrees, -180 to 180 (e.g. -97.1396).`);
    else target = { kind: 'point', lat, lon };
  } else {
    target = { kind: 'spawn' };
  }

  const view = values.view ?? (target?.kind === 'landmark' ? 'aerial' : 'street');
  if (view !== 'aerial' && view !== 'street') errors.push(`--view ${view} isn't a view; use --view aerial or --view street.`);
  const out = typeof values.out === 'string' ? values.out : null;
  if (out !== null && !/\.png$/i.test(out)) errors.push(`--out ${out} should end in .png.`);

  if (errors.length > 0 || !target) return { ok: false, help: false, errors };
  return { ok: true, options: { slug, target, view: /** @type {'aerial' | 'street'} */ (view), out } };
}

/**
 * Lowercase words only: accents, punctuation and extra spaces dropped, so
 * "saint boniface" finds "Saint-Boniface Cathedral".
 *
 * @param {string} text - A name or query.
 * @returns {string} The normalised text.
 */
function normalise(text) {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Finds the landmark a person meant: an exact name (any case) first, else
 * the one name containing every word they typed.
 *
 * @param {string} query - What they typed after --at.
 * @param {readonly string[]} names - The pack's landmark names (base pack's included).
 * @returns {{ ok: true, name: string } | { ok: false, message: string }} The name, or a message listing the choices.
 */
export function matchLandmark(query, names) {
  const wanted = normalise(query);
  const exact = names.find((name) => normalise(name) === wanted);
  if (exact) return { ok: true, name: exact };
  const words = wanted.split(' ').filter(Boolean);
  const hits = [...new Set(names.filter((name) => words.length > 0 && words.every((word) => normalise(name).split(' ').some((part) => part.startsWith(word)))))];
  if (hits.length === 1) return { ok: true, name: hits[0] };
  const list = (/** @type {readonly string[]} */ choices) => choices.map((name) => `  - ${name}`).join('\n');
  if (hits.length > 1) return { ok: false, message: `"${query}" matches ${hits.length} landmarks; say which:\n${list(hits)}` };
  if (names.length === 0) return { ok: false, message: 'This pack has no landmarks yet. Use --lat <lat> --lon <lon> or --spawn instead.' };
  return { ok: false, message: `No landmark called "${query}". The landmarks in this pack are:\n${list(names)}` };
}

/**
 * A file-name-safe version of a target, e.g. "union-bank-tower".
 *
 * @param {ShotTarget} target - What was shot.
 * @returns {string} The name part of the default output file.
 */
export function targetFileName(target) {
  if (target.kind === 'spawn') return 'spawn';
  if (target.kind === 'point') return `${target.lat.toFixed(5)}_${target.lon.toFixed(5)}`;
  return normalise(target.name).replace(/ /g, '-') || 'landmark';
}

/**
 * The default screenshot path, relative to game/.
 *
 * @param {string} slug - The pack.
 * @param {ShotTarget} target - What was shot.
 * @returns {string} e.g. "artifacts/shots/winnipeg-union-bank-tower.png".
 */
export function defaultShotPath(slug, target) {
  return join(SHOTS_DIR, `${slug}-${targetFileName(target)}.png`);
}

/** Longest console message kept in the report: stack traces are for the console, not the checklist. */
const MAX_MESSAGE = 300;

/**
 * Turns what the browser printed during boot into report items. Repeats of
 * problems the static checks already reported (messages starting with one
 * of `echoes`) are dropped, and identical messages are counted once.
 *
 * @param {readonly ConsoleEntry[]} messages - Console errors and warnings.
 * @param {readonly string[]} echoes - How the messages the static checks already cover begin.
 * @returns {CheckItem[]} One item per distinct message.
 */
export function consoleItems(messages, echoes) {
  /** @type {Map<string, { level: 'error' | 'warning', count: number }>} */
  const distinct = new Map();
  for (const { level, text } of messages) {
    if (echoes.some((echo) => text.startsWith(echo))) continue;
    const firstLine = text.split('\n')[0];
    const short = firstLine.length > MAX_MESSAGE ? `${firstLine.slice(0, MAX_MESSAGE)}…` : firstLine;
    const seen = distinct.get(short);
    if (seen) seen.count++;
    else distinct.set(short, { level, count: 1 });
  }
  return [...distinct].map(([text, { level, count }]) => {
    const times = count > 1 ? ` (×${count})` : '';
    if (level === 'error') {
      return {
        status: /** @type {const} */ ('fail'),
        check: 'boot-console',
        message: `The game logged an error: ${text}${times}`,
        fix: 'If you changed engine code (a Tier 3 landmark in game/src/), that change is the likely cause; otherwise report this message to the game\'s maintainers.',
      };
    }
    return {
      status: /** @type {const} */ ('warn'),
      check: 'boot-console',
      message: `The game logged a warning: ${text}${times}`,
      fix: /^\[city/.test(text)
        ? 'The game skipped something the pack asked for; fix it in city.json (or the models/ folder) as the message says.'
        : 'Usually harmless; mention it if something looks wrong in the game.',
    };
  });
}

/**
 * Counts items by status.
 *
 * @param {readonly CheckItem[]} items - The report.
 * @returns {{ pass: number, warn: number, fail: number }} The counts.
 */
export function countItems(items) {
  const counts = { pass: 0, warn: 0, fail: 0 };
  for (const item of items) counts[item.status]++;
  return counts;
}

/** Report marks, one per status. */
const MARK = { pass: '✅', warn: '⚠️ ', fail: '❌' };

/**
 * The human-readable report.
 *
 * @param {string} slug - The pack checked.
 * @param {readonly CheckItem[]} items - Findings, in check order.
 * @param {boolean} bootSkipped - Whether --no-boot skipped the boot check (the report says so).
 * @returns {string} The report text.
 */
export function formatReport(slug, items, bootSkipped) {
  const lines = [`check-city ${slug}`, ''];
  for (const item of items) {
    lines.push(`${MARK[item.status]} ${item.message}`);
    if (item.fix) lines.push(`   Fix: ${item.fix}`);
  }
  const { pass, warn, fail } = countItems(items);
  const plural = (/** @type {number} */ n, /** @type {string} */ word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  lines.push('');
  if (bootSkipped) lines.push('(Boot check skipped: --no-boot.)');
  if (fail > 0) lines.push(`Not ready: ${plural(fail, 'problem')} to fix (❌)${warn > 0 ? `, ${plural(warn, 'warning')} (⚠️)` : ''}.`);
  else if (warn > 0) lines.push(`Ready to play, with ${plural(warn, 'warning')} worth a look (⚠️). ${plural(pass, 'check')} passed.`);
  else lines.push(`All good: ${plural(pass, 'check')} passed.`);
  return lines.join('\n');
}
