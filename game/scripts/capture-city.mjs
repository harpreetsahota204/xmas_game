/**
 * City-pack parity captures: clean frames (no HUD, touch controls or
 * overlays) of the running dev server, plus a JSON fingerprint of what the
 * world placed, so a refactor can be checked for "looks and plays exactly
 * the same" by comparing two runs.
 *
 * Frames: spawn, a drive down the street, a hop held into flight, and
 * paused stills that frame each set piece the dressing reports and, for the
 * Winnipeg pack, a few hand-built landmarks. Everything is seeded (test hook
 * `seed(1)`), and the stills are taken paused with a scripted camera, so two
 * runs of the same build match frame for frame; the drive and hop are real
 * keyboard input and match closely, not exactly.
 *
 * Usage: node scripts/capture-city.mjs [outDir] [url]
 *   e.g. node scripts/capture-city.mjs artifacts/parity/before "http://127.0.0.1:5201/?city=winnipeg"
 */
import { chromium } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';

const outDir = process.argv[2] ?? 'artifacts/captures/city';
const url = process.argv[3] ?? 'http://127.0.0.1:5188/';

/**
 * Winnipeg landmark stills in the Winnipeg map's local metres (+x east,
 * +z south): where to stand the sleigh and where the camera looks. Other
 * packs skip these (the set-piece stills still run).
 */
const WINNIPEG_STILLS = [
  { name: 'union-bank-tower', target: [-471.6, 18, -538.8], eye: [-400, 45, -470] },
  { name: 'manitoba-legislature', target: [-993.2, 20, 1054], eye: [-930, 55, 930] },
  { name: 'forks-market', target: [108.6, 10, 766.3], eye: [190, 45, 700] },
  { name: 'cmhr', target: [142.2, 25, 374.4], eye: [60, 60, 260] },
];

await mkdir(outDir, { recursive: true });
const browser = await chromium.launch({ channel: 'chromium' });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const errors = [];
const warnings = [];
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(message.text());
  if (message.type() === 'warning') warnings.push(message.text());
});

await page.goto(url);
// Clean frames: the HUD, touch controls and every overlay (loading, pause, results) hidden.
await page.addStyleTag({ content: '#hud, #touch-controls, .overlay { display: none !important; }' });
await page.waitForFunction(() => (window.__THREE_GAME_DIAGNOSTICS__?.frame ?? 0) > 30, null, { timeout: 120_000 });
await page.evaluate(async () => {
  const hooks = window.__THREE_GAME_TEST_HOOKS__;
  await hooks.seed(1);
  await hooks.setState('active-play');
});
await page.waitForTimeout(800);

/** Screenshot helper. */
const shot = (name) => page.screenshot({ path: `${outDir}/${name}.png` });

// Spawn, held still.
await page.evaluate(() => window.__THREE_GAME_TEST_HOOKS__.setPausedForScreenshot(true));
await page.waitForTimeout(200);
await shot('01-spawn');
await page.evaluate(() => window.__THREE_GAME_TEST_HOOKS__.setPausedForScreenshot(false));

// Drive down the spawn street.
await page.keyboard.down('ArrowUp');
await page.waitForTimeout(2500);
await shot('02-drive');

// Hop, then hold W to fly on Santa magic.
await page.keyboard.down('KeyW');
await page.waitForTimeout(1200);
await shot('03-fly');
await page.keyboard.up('KeyW');
await page.keyboard.up('ArrowUp');

// What the world placed (dressing anchors and counts, HUMBUG signs, route, renderer totals).
const fingerprint = await page.evaluate(() => ({
  dressing: window.__THREE_GAME_DRESSING__?.(),
  humbug: window.__THREE_GAME_HUMBUG__?.(),
  route: window.__THREE_GAME_ROUTE__?.(),
  renderer: window.__THREE_GAME_DIAGNOSTICS__?.renderer,
}));

/**
 * A paused still: stand the sleigh a little off the target, aim the camera
 * eye → target, let a few frames render, shoot.
 */
async function still(name, eye, target) {
  await page.evaluate(
    ([eyeAt, targetAt]) => {
      window.__THREE_GAME_TEST_HOOKS__.setPausedForScreenshot(true);
      window.__THREE_GAME_TELEPORT__(targetAt[0] + 25, targetAt[2] + 25, 0);
      window.__THREE_GAME_CAMERA__(eyeAt, targetAt);
    },
    [eye, target],
  );
  await page.waitForTimeout(400);
  await shot(name);
}

// Set pieces, wherever this pack put them (the dressing reports each anchor as {x, z, yaw}).
const spots = fingerprint.dressing?.landmarks ?? {};
const setPieces = {
  market: spots.mallSanta,
  rink: spots.rinks?.[0],
  stable: spots.stable,
  'ice-fishing': spots.fishingKit,
  'ice-patch': spots.icePatch,
  signpost: spots.signpost,
};
let index = 4;
for (const [name, spot] of Object.entries(setPieces)) {
  if (!spot) continue;
  await still(`${String(index++).padStart(2, '0')}-${name}`, [spot.x + 30, 22, spot.z + 30], [spot.x, 2, spot.z]);
}
if (/[?&]city=(winnipeg)?(&|$)/.test(url) || !/[?&]city=/.test(url)) {
  for (const { name, eye, target } of WINNIPEG_STILLS) {
    await still(`${String(index++).padStart(2, '0')}-${name}`, eye, target);
  }
}

await writeFile(`${outDir}/fingerprint.json`, JSON.stringify({ ...fingerprint, errors, warnings }, null, 2));
console.log(JSON.stringify({ outDir, errors, warnings: warnings.length, renderer: fingerprint.renderer }, null, 2));
await browser.close();
