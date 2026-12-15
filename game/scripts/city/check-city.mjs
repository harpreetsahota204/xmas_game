#!/usr/bin/env node
// @ts-check
/**
 * `npm run check-city -- <slug>`: is this city pack ready to play?
 *
 *   npm run check-city -- halifax            static checks, then boot it in a headless browser
 *   npm run check-city -- halifax --no-boot  static checks only (a second or so)
 *   npm run check-city -- halifax --json     the same report as JSON
 *
 * Static checks (cityChecks.ts) read the pack with the engine's own
 * validator, merger and layout. The boot check (gameSession.mjs) starts the
 * game on a private Vite server, waits for frames, and reports every
 * console error and warning the static checks didn't already cover.
 *
 * Prints a ✅/⚠️/❌ list with a fix for each problem; exits 1 if anything
 * is ❌ (or the arguments are wrong), else 0.
 */

import { join } from 'node:path';
import { CHECK_USAGE, consoleItems, countItems, formatReport, parseCheckCityArgs } from './cityTools.mjs';
import { BOOT_FAILED_PREFIX, GAME_DIR, importCityChecks, openCity, toolingHelp } from './gameSession.mjs';

/** @typedef {import('./cityChecks').CheckItem} CheckItem */

/**
 * Runs the command.
 *
 * @param {string[]} argv - Arguments after `npm run check-city --`.
 * @returns {Promise<number>} The exit code.
 */
async function main(argv) {
  const parsed = parseCheckCityArgs(argv);
  if (!parsed.ok) {
    if (parsed.help) {
      console.log(CHECK_USAGE);
      return 0;
    }
    console.error(`${parsed.errors.join('\n')}\n\n${CHECK_USAGE}`);
    return 1;
  }
  const { slug, boot, json } = parsed.options;
  const { runStaticChecks } = await importCityChecks();
  const result = await runStaticChecks(join(GAME_DIR, 'public', 'cities'), slug);
  /** @type {CheckItem[]} */
  const items = [...result.items];

  /** @type {{ ran: boolean, seconds?: number }} */
  const bootInfo = { ran: false };
  // A pack the game refuses outright still gets booted (to show the loading-screen message) unless its folder is missing.
  const folderFound = !result.items.some((item) => item.check === 'folder' && item.status === 'fail');
  if (boot && folderFound) {
    if (!json) console.error(`Starting the game with ${slug} in a headless browser…`);
    const started = Date.now();
    const opened = await openCity({ slug }).catch((error) => ({ ok: /** @type {const} */ (false), tooling: toolingHelp(error) }));
    bootInfo.ran = true;
    bootInfo.seconds = Math.round((Date.now() - started) / 100) / 10;
    if ('tooling' in opened) {
      items.push({ status: 'fail', check: 'boot', message: opened.tooling, fix: 'This is about your computer, not the pack; --no-boot runs the file checks alone meanwhile.' });
    } else if (opened.ok) {
      const { session } = opened;
      // A moment of play, so warnings from the first streamed chunks and loaded models show up too.
      await session.page.waitForTimeout(1500);
      await session.close();
      items.push({ status: 'pass', check: 'boot', message: `The game boots with ${slug} and draws frames (${bootInfo.seconds} s).` });
      items.push(...consoleItems(session.messages, result.bootEchoes));
    } else {
      const { failure } = opened;
      items.push({
        status: 'fail',
        check: 'boot',
        message: `The game didn't start: ${failure.reason}`,
        fix: 'Fix the ❌ problems above first; if there are none, the console messages below say what broke.',
      });
      // The boot-failure error itself is already the item above.
      items.push(...consoleItems(failure.messages.filter((m) => !m.text.startsWith(BOOT_FAILED_PREFIX)), result.bootEchoes));
    }
  }

  const counts = countItems(items);
  if (json) console.log(JSON.stringify({ slug, ok: counts.fail === 0, counts, boot: bootInfo, items }, null, 2));
  else console.log(formatReport(slug, items, !boot));
  return counts.fail > 0 ? 1 : 0;
}

process.exitCode = await main(process.argv.slice(2));
