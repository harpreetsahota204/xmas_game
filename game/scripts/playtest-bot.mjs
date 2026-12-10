/**
 * Bot playtest: plays a real shift through keyboard input only and reports
 * what happened — throws, deliveries, score, Spirit, pause/results/restart.
 * Drives toward the nearest beacon using the HUD's nearest-house arrow
 * (steering by its bearing) and throws gift/coal when close, so it exercises
 * the actual delivery loop end to end. Usage: node scripts/playtest-bot.mjs [outDir] [url]
 */
import { chromium } from '@playwright/test';
import { mkdir } from 'node:fs/promises';

const outDir = process.argv[2] ?? 'artifacts/captures/bot';
const url = process.argv[3] ?? 'http://127.0.0.1:5188/?qa';
await mkdir(outDir, { recursive: true });
const browser = await chromium.launch({ channel: 'chromium' });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
await page.goto(url);
await page.waitForFunction(() => (window.__THREE_GAME_DIAGNOSTICS__?.frame ?? 0) > 30);

const banners = [];
await page.evaluate(() => {
  window.__banners = [];
  const el = document.querySelector('#stunt-banked');
  new MutationObserver(() => window.__banners.push(el.textContent)).observe(el, { childList: true, subtree: true, characterData: true });
});

// Read the nearest-house arrow: rotation (rad) and distance text.
const readNearest = () => page.evaluate(() => {
  const arrow = document.querySelector('#nearest-arrow');
  const m = /rotate\((-?[\d.]+)rad\)/.exec(arrow?.style.transform ?? '');
  const d = parseFloat(document.querySelector('#nearest-distance')?.textContent ?? 'NaN');
  const nice = document.querySelector('#nice-left')?.textContent;
  return { bearing: m ? parseFloat(m[1]) : 0, distance: d, nice, street: document.querySelector('#street-name')?.textContent };
});

await page.keyboard.down('KeyW');
let throws = 0; let shot = 0;
for (let step = 0; step < 90; step++) {
  const n = await readNearest();
  // Steer toward the beacon by its bearing.
  await page.keyboard.up('KeyA'); await page.keyboard.up('KeyD');
  if (n.bearing > 0.15) await page.keyboard.down('KeyD');
  else if (n.bearing < -0.15) await page.keyboard.down('KeyA');
  if (n.distance < 40 && Math.abs(n.bearing) < 0.9) {
    // The bot can't read the beacon, so alternate items: exercises both cells.
    await page.keyboard.press(throws % 2 ? 'KeyK' : 'KeyJ');
    throws++;
  }
  if (step === 30 && shot === 0) { await page.screenshot({ path: `${outDir}/active-play.png` }); shot++; }
  await page.waitForTimeout(250);
}
await page.keyboard.up('KeyW'); await page.keyboard.up('KeyA'); await page.keyboard.up('KeyD');
await page.screenshot({ path: `${outDir}/after-deliveries.png` });

// Pause → resume, then force the results screen via the test hook and restart with R.
await page.keyboard.press('Escape');
const paused = await page.locator('#pause-screen').isVisible();
await page.screenshot({ path: `${outDir}/paused.png` });
await page.keyboard.press('Escape');
const resumed = !(await page.locator('#pause-screen').isVisible());
const diag = await page.evaluate(() => window.__THREE_GAME_DIAGNOSTICS__);
await page.evaluate(() => window.__THREE_GAME_TEST_HOOKS__.setState('complete'));
await page.waitForTimeout(300);
const results = await page.locator('#results-screen').isVisible();
await page.screenshot({ path: `${outDir}/results.png` });
await page.keyboard.press('KeyR');
await page.waitForTimeout(300);
const restarted = !(await page.locator('#results-screen').isVisible());

console.log(JSON.stringify({
  errors, throws, score: diag.score, targetScore: diag.targetScore,
  banners: (await page.evaluate(() => window.__banners)).filter(Boolean),
  paused, resumed, results, restarted, renderer: diag.renderer,
}, null, 1));
await browser.close();
