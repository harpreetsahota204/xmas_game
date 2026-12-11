/**
 * Captures gameplay frames of the running dev server for visual review.
 *
 * Drives the real game with keyboard input (no test hooks) so the shots show
 * what a player sees: spawn, driving, and a drift. Usage:
 *   node scripts/capture-drive.mjs [outDir] [url]
 */
import { chromium } from '@playwright/test';
import { mkdir } from 'node:fs/promises';

const outDir = process.argv[2] ?? 'artifacts/captures';
const url = process.argv[3] ?? 'http://127.0.0.1:5188/';

await mkdir(outDir, { recursive: true });
const browser = await chromium.launch({ channel: 'chromium' });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(message.text());
});

await page.goto(url);
await page.waitForFunction(() => (window.__THREE_GAME_DIAGNOSTICS__?.frame ?? 0) > 30);
await page.screenshot({ path: `${outDir}/01-spawn.png` });

// Accelerate down the street.
await page.keyboard.down('ArrowUp');
await page.waitForTimeout(2500);
await page.screenshot({ path: `${outDir}/02-driving.png` });

// Drift: hold Space while steering right.
await page.keyboard.down('Space');
await page.keyboard.down('ArrowRight');
await page.waitForTimeout(900);
await page.screenshot({ path: `${outDir}/03-drifting.png` });
await page.keyboard.up('ArrowRight');
await page.keyboard.up('Space');

// Hop, then keep W held to glide on Santa magic.
await page.keyboard.down('KeyW');
await page.waitForTimeout(700);
await page.screenshot({ path: `${outDir}/04-glide.png` });
await page.keyboard.up('KeyW');

// Steer hard into the buildings to exercise wall bounces.
await page.keyboard.down('ArrowLeft');
await page.waitForTimeout(2500);
await page.screenshot({ path: `${outDir}/05-wall.png` });
await page.keyboard.up('ArrowLeft');
await page.keyboard.up('ArrowUp');

const hud = await page.evaluate(() => ({
  bests: document.querySelector('#bests')?.textContent?.replace(/\s+/g, ' ').trim(),
  status: document.querySelector('#status-line')?.textContent,
}));
console.log(JSON.stringify(hud));

const diagnostics = await page.evaluate(() => window.__THREE_GAME_DIAGNOSTICS__);
console.log(JSON.stringify({ errors, renderer: diagnostics?.renderer, player: diagnostics?.player }, null, 2));
await browser.close();
