#!/usr/bin/env node
/**
 * Packs the baked shop-interior sheet into the runtime back atlases for the
 * interior-mapped shop windows (src/world/ShopWindows.ts).
 *
 * Reads `assets/shop-interiors.manifest.json` and the 4x5 sheet written by
 * bake-shop-interiors.mjs (default `assets/.cache/shops/sheet.png`,
 * gitignored), then:
 *
 *   1. splits the sheet into equal cells and trims `cellInset` off every side
 *      (0 for the bake; a sheet with gutters between panels needs a little)
 *   2. squares each cell (centre crop) and resizes it to the atlas cell size
 *      less a 2 px edge-copied border, three-fenestra's insurance against
 *      mipmap bleed between neighbouring rooms
 *   3. writes each of the manifest's `atlases` (a run of sheet cells) at both
 *      widths: `public/textures/shops/shop-interiors-{2048,1024}.webp` (the
 *      sixteen shops, 4×4; 512 / 256 px cells) and
 *      `optical-interiors-{2048,1024}.webp` (the clinic's four rooms, 4×1).
 *      Files are named by width; cells stay square
 *
 * Uses sharp (installed with @gltf-transform/cli). Usage:
 *   node scripts/build-shop-atlas.mjs [path/to/sheet.png]
 */
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(await readFile(path.join(root, 'assets', 'shop-interiors.manifest.json'), 'utf8'));
const sheetPath = process.argv[2] ?? path.join(root, 'assets', '.cache', 'shops', 'sheet.png');
const outDir = path.join(root, 'public', 'textures', 'shops');
const [columns, rows] = manifest.grid;
/** Edge-copied border (px) inside every cell. */
const GUTTER = 2;
/** Atlas widths: desktop and mobile. */
const SIZES = [2048, 1024];

const sheet = sharp(sheetPath);
const { width, height } = await sheet.metadata();
const cellWidth = width / columns;
const cellHeight = height / rows;

/** Cell `index` (row-major) of the sheet as a square RGB buffer of `size` px, gutter included. */
async function cell(index, size) {
  const column = index % columns;
  const row = Math.floor(index / columns);
  const insetX = cellWidth * manifest.cellInset;
  const insetY = cellHeight * manifest.cellInset;
  const w = cellWidth - 2 * insetX;
  const h = cellHeight - 2 * insetY;
  const side = Math.floor(Math.min(w, h));
  const left = Math.round(column * cellWidth + insetX + (w - side) / 2);
  const top = Math.round(row * cellHeight + insetY + (h - side) / 2);
  return sharp(sheetPath)
    .extract({ left, top, width: side, height: side })
    .resize(size - 2 * GUTTER, size - 2 * GUTTER, { kernel: 'lanczos3' })
    .extend({ top: GUTTER, bottom: GUTTER, left: GUTTER, right: GUTTER, extendWith: 'copy' })
    .removeAlpha()
    .toBuffer();
}

await mkdir(outDir, { recursive: true });
for (const atlas of manifest.atlases) {
  const atlasRows = Math.ceil(atlas.count / atlas.columns);
  for (const size of SIZES) {
    const cellSize = size / atlas.columns;
    const tiles = [];
    for (let k = 0; k < atlas.count; k++) {
      tiles.push({ input: await cell(atlas.first + k, cellSize), left: (k % atlas.columns) * cellSize, top: Math.floor(k / atlas.columns) * cellSize });
    }
    const file = path.join(outDir, `${atlas.file}-${size}.webp`);
    await sharp({ create: { width: size, height: cellSize * atlasRows, channels: 3, background: '#000' } })
      .composite(tiles)
      .webp({ quality: 86, effort: 6 })
      .toFile(file);
    console.log(`wrote ${path.relative(root, file)}`);
  }
}
