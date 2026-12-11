/**
 * VFX motion evidence: captures short unpaused frame sequences of the
 * runner spray (hard slide), a hop landing, and a delivery impact (steering
 * to the nearest beacon by the HUD arrow and throwing). Frames are ~100 ms
 * apart so anticipation → impact → aftermath timing can be inspected.
 * Usage: node scripts/capture-vfx.mjs [outDir] [url]
 */
import { chromium } from '@playwright/test';
import { mkdir } from 'node:fs/promises';

const outDir = process.argv[2] ?? 'artifacts/captures/vfx';
const url = process.argv[3] ?? 'http://127.0.0.1:5188/?qa';
await mkdir(outDir, { recursive: true });
const browser = await chromium.launch({ channel: 'chromium' });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto(url);
await page.waitForFunction(() => (window.__THREE_GAME_DIAGNOSTICS__?.frame ?? 0) > 30);

const burst = async (name, count) => {
  for (let i = 0; i < count; i++) {
    await page.screenshot({ path: `${outDir}/${name}-${String(i).padStart(2, '0')}.png` });
    await page.waitForTimeout(100);
  }
};

await page.keyboard.down('ArrowUp');
// 1) Delivery impact (first, from spawn: the first house is always within ~120 m): steer by the HUD arrow toward the nearest beacon, throw when close.
let thrown = false;
for (let step = 0; step < 160 && !thrown; step++) {
  const n = await page.evaluate(() => {
    const m = /rotate\((-?[\d.]+)rad\)/.exec(document.querySelector('#nearest-arrow')?.style.transform ?? '');
    return { bearing: m ? parseFloat(m[1]) : 0, distance: parseFloat(document.querySelector('#nearest-distance')?.textContent ?? 'NaN') };
  });
  await page.keyboard.up('ArrowLeft');
  await page.keyboard.up('ArrowRight');
  if (n.bearing > 0.15) await page.keyboard.down('ArrowRight');
  else if (n.bearing < -0.15) await page.keyboard.down('ArrowLeft');
  if (n.distance < 40 && Math.abs(n.bearing) < 0.9) {
    await page.keyboard.press('KeyJ');
    thrown = true;
    await burst('delivery', 12);
  }
  await page.waitForTimeout(200);
}
await page.keyboard.up('ArrowLeft');
await page.keyboard.up('ArrowRight');

// 2) Runner spray: build speed, then a hard handbrake slide.
await page.waitForTimeout(1500);
await page.keyboard.down('Space');
await page.keyboard.down('ArrowRight');
await burst('spray', 6);
await page.keyboard.up('ArrowRight');
await page.keyboard.up('Space');

// 3) Hop landing: tap W, capture the touchdown.
await page.keyboard.press('KeyW');
await burst('landing', 9);

await page.keyboard.up('ArrowUp');
const counts = await page.evaluate(() => window.__THREE_GAME_DIAGNOSTICS__.renderer);
console.log(JSON.stringify({ errors, thrown, renderer: counts }));
await browser.close();
