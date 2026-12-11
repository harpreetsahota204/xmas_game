#!/usr/bin/env node
/**
 * Bakes the shop-window interiors and packs them into the runtime atlases.
 *
 * Drives the dev-only bake page (bake-shops.html, src/tools/bakeShopInteriors.ts)
 * in headless Chromium: renders each of the twenty rooms (sixteen shops and
 * the Academy Optical clinic's four) at 1024 px through the game's own toon +
 * cartoon-noir pipeline, saves the cells to
 * `assets/.cache/shops/cell-NN.png` (gitignored), composes them into the 4x5
 * `assets/.cache/shops/sheet.png`, then runs build-shop-atlas.mjs to write
 * `public/textures/shops/shop-interiors-{2048,1024}.webp`.
 *
 * Needs a dev server (`npm run dev`). The first run after editing a room can
 * fail while Vite reloads the page; run it again. Usage:
 *   node scripts/bake-shop-interiors.mjs [http://127.0.0.1:5188/]
 */
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import sharp from 'sharp';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const url = new URL('bake-shops.html', process.argv[2] ?? 'http://127.0.0.1:5188/').href;
const cacheDir = path.join(root, 'assets', '.cache', 'shops');
/** Bake size per cell (px): twice the desktop atlas cell, so packing supersamples the ink. */
const CELL = 1024;
const COLUMNS = 4;

await mkdir(cacheDir, { recursive: true });
const browser = await chromium.launch({ args: ['--use-angle=metal', '--enable-gpu'] });
const page = await browser.newPage({ viewport: { width: CELL, height: CELL } });
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(message.text());
});
await page.goto(url);
await page.waitForFunction(() => window.__SHOP_BAKE__?.ready, null, { timeout: 60000 });
const names = await page.evaluate(() => window.__SHOP_BAKE__.names);

const tiles = [];
for (let index = 0; index < names.length; index++) {
  const dataUrl = await page.evaluate(([i, size]) => window.__SHOP_BAKE__.render(i, size), [index, CELL]);
  const file = path.join(cacheDir, `cell-${String(index).padStart(2, '0')}.png`);
  await writeFile(file, Buffer.from(dataUrl.split(',')[1], 'base64'));
  tiles.push({ input: file, left: (index % COLUMNS) * CELL, top: Math.floor(index / COLUMNS) * CELL });
  console.log(`baked ${index}: ${names[index]}`);
}
await browser.close();
if (errors.length) {
  console.error('bake page errors:', errors);
  process.exit(1);
}

const sheet = path.join(cacheDir, 'sheet.png');
const rows = Math.ceil(names.length / COLUMNS);
await sharp({ create: { width: CELL * COLUMNS, height: CELL * rows, channels: 3, background: '#000' } }).composite(tiles).png().toFile(sheet);
console.log(`wrote ${path.relative(root, sheet)}`);
execFileSync(process.execPath, [path.join(root, 'scripts', 'build-shop-atlas.mjs'), sheet], { stdio: 'inherit' });
