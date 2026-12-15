// @ts-check
/**
 * The browser half shared by `npm run check-city` and `npm run shot`: start
 * the game's own Vite dev server on a free port, open a city in headless
 * Chromium, wait until the game is really drawing frames, and shut both
 * down again, whatever happened in between.
 *
 * Why a private server rather than "open http://127.0.0.1:5188": the owner's
 * `npm run dev` may or may not be running, may be showing a different
 * branch, and must never be disturbed. So this server takes a free port
 * (never 5188), keeps its own dependency cache, and doesn't watch files.
 *
 * The page runs in dev mode, so the QA hooks (`__THREE_GAME_*__`, see
 * src/core/qa.ts) are on.
 */

import { createServer as createNetServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { createServer, runnerImport } from 'vite';

/** @typedef {import('@playwright/test').Page} Page */

/** The owner's `npm run dev` port (vite.config.ts); these tools never take it. */
export const OWNER_DEV_PORT = 5188;

/** The game/ folder (Vite root). */
export const GAME_DIR = fileURLToPath(new URL('../../', import.meta.url));

/** Frames the game must have drawn before it counts as booted: past the first, shader-compiling ones. */
const BOOT_FRAMES = 30;
/** A cold first run pre-bundles Three.js and Rapier and plans the whole map, so allow plenty. */
const BOOT_TIMEOUT_MS = 180_000;
/** main.ts logs this (console.error) when boot fails; the loading line then says why. */
export const BOOT_FAILED_PREFIX = 'Failed to start Santa Sleigh Delivery';

/**
 * @typedef {object} ConsoleEntry
 * @property {'error' | 'warning'} level - Console level (an uncaught exception counts as an error).
 * @property {string} text - The message.
 */

/**
 * @typedef {object} GameSession
 * @property {Page} page - The page, booted and drawing.
 * @property {ConsoleEntry[]} messages - Every console error and warning so far (keeps filling).
 * @property {() => Promise<void>} close - Closes Chromium and stops Vite. Safe to call twice.
 */

/**
 * @typedef {object} BootFailure
 * @property {string} reason - What the loading screen said, or why waiting stopped.
 * @property {ConsoleEntry[]} messages - Console errors and warnings up to the failure.
 */

/**
 * Loads cityChecks.ts through Vite's module runner: it imports src/city,
 * whose extensionless TypeScript imports Node can't load on its own (the
 * same runner Vitest uses, so the tools and the tests run identical code).
 *
 * @returns {Promise<typeof import('./cityChecks')>} The module.
 */
export async function importCityChecks() {
  const { module } = await runnerImport(join(GAME_DIR, 'scripts', 'city', 'cityChecks.ts'), { root: GAME_DIR, logLevel: 'error' });
  return /** @type {typeof import('./cityChecks')} */ (module);
}

/**
 * Asks the OS for a free TCP port on 127.0.0.1, skipping the owner's dev port.
 *
 * @returns {Promise<number>} A port nothing is listening on right now.
 */
export async function freePort() {
  for (;;) {
    const port = await new Promise((resolve, reject) => {
      const probe = createNetServer();
      probe.unref();
      probe.on('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const address = probe.address();
        probe.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
      });
    });
    if (port !== 0 && port !== OWNER_DEV_PORT) return port;
  }
}

/**
 * Starts Vite and Chromium and opens `/?city=<slug>`, resolving once the
 * game has drawn {@link BOOT_FRAMES} frames. Throws (after cleaning up) only
 * when the tooling itself can't start, e.g. Chromium isn't installed; see
 * {@link toolingHelp}.
 *
 * @param {object} options - What to open.
 * @param {string} options.slug - The city pack to load.
 * @param {{ width: number, height: number }} [options.viewport] - Page size (default 1280×720, the QA baseline).
 * @param {() => void} [options.initScript] - Runs in the page before any of the game's scripts.
 * @returns {Promise<{ ok: true, session: GameSession } | { ok: false, failure: BootFailure }>}
 *   The running session, or why the game didn't boot (everything already shut down).
 */
export async function openCity({ slug, viewport = { width: 1280, height: 720 }, initScript }) {
  /** @type {ConsoleEntry[]} */
  const messages = [];
  /** @type {import('vite').ViteDevServer | null} */
  let server = null;
  /** @type {import('@playwright/test').Browser | null} */
  let browser = null;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await browser?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
  };
  // Ctrl-C mid-run must not leave a Vite server or a Chromium behind.
  const onSignal = () => {
    void close().finally(() => process.exit(130));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    const port = await freePort();
    server = await createServer({
      root: GAME_DIR,
      configFile: join(GAME_DIR, 'vite.config.ts'),
      // A separate pre-bundle cache, so this never rewrites the one a running `npm run dev` uses.
      cacheDir: 'node_modules/.vite-city-tools',
      server: { host: '127.0.0.1', port, strictPort: true, hmr: false, watch: null, forwardConsole: false },
      logLevel: 'error',
      clearScreen: false,
    });
    await server.listen();

    // The full Chromium build renders headless on the GPU; the default headless shell falls back to the CPU (see playwright.config.ts).
    browser = await chromium.launch({ channel: 'chromium' });
    const page = await browser.newPage({ viewport });
    if (initScript) await page.addInitScript(initScript);
    let bootFailed = false;
    page.on('console', (message) => {
      const type = message.type();
      if (type !== 'error' && type !== 'warning') return;
      const text = message.text();
      if (text.startsWith(BOOT_FAILED_PREFIX)) bootFailed = true;
      messages.push({ level: type, text });
    });
    page.on('pageerror', (error) => messages.push({ level: 'error', text: `Uncaught: ${error.message}` }));

    await page.goto(`http://127.0.0.1:${port}/?city=${encodeURIComponent(slug)}`);
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    for (;;) {
      const frame = await page.evaluate(() => window.__THREE_GAME_DIAGNOSTICS__?.frame ?? 0);
      if (frame > BOOT_FRAMES) return { ok: true, session: { page, messages, close } };
      if (bootFailed) {
        const status = await page.locator('#status-line').textContent().catch(() => null);
        await close();
        return { ok: false, failure: { reason: status?.trim() || 'the game stopped during boot', messages } };
      }
      if (Date.now() > deadline) {
        await close();
        return { ok: false, failure: { reason: `no frames after ${BOOT_TIMEOUT_MS / 1000} s`, messages } };
      }
      await page.waitForTimeout(250);
    }
  } catch (error) {
    await close();
    throw error;
  }
}

/**
 * Plain-words help for a tooling failure (not a problem with the pack),
 * e.g. Playwright's Chromium was never downloaded.
 *
 * @param {unknown} error - What {@link openCity} threw.
 * @returns {string} One line saying what went wrong and what to run.
 */
export function toolingHelp(error) {
  const first = String(error instanceof Error ? error.message : error).split('\n')[0];
  return /Executable doesn't exist|playwright install/i.test(String(error))
    ? 'The headless browser isn\'t installed yet. Run npx playwright install chromium (once), then try again.'
    : `Couldn't start the game's dev server or the headless browser: ${first}`;
}
