import * as THREE from 'three';

/**
 * Hand-lettered ghost-sign atlas for the façade shader.
 *
 * Exchange District brick walls still carry the faded painted adverts of the
 * 1900s–1930s grain-and-wholesale boom. The façade shader used to fake their
 * lettering with bars; this atlas gives each sign real words — fictional
 * period businesses (no real trademarks) drawn at runtime on a canvas, no
 * imagery.
 *
 * Packing: twelve signs in a 1024² texture, four rows of 1024×256 cells
 * (4:1, the sign's aspect), three signs per cell, one per colour channel.
 * Each channel is a three-level mask: 0 = bare brick, ~0.5 = background
 * paint, 1 = ink. The shader colours the levels per building, so the same
 * sign can be cream-on-brick or reversed on a dark ground. Filtering between
 * ink and bare brick passes through the background level, which reads as the
 * thin light outline sign painters put around letters.
 */

/** Signs in the atlas (rows × channels). */
export const GHOST_SIGN_COUNT = 12;
/** Rows of 4:1 cells in the atlas. */
export const GHOST_SIGN_ROWS = 4;
/** Width / height of every sign cell. */
export const GHOST_SIGN_ASPECT = 4;

const CELL_W = 1024;
const CELL_H = 256;
/** Grey levels of the three-level mask (background paint, ink). */
const PAINT = '#808080';
const INK = '#ffffff';

const BLOCK = '"Arial Black", "Helvetica Neue", Impact, sans-serif';
const SERIF = 'Georgia, "Times New Roman", serif';
// The game's festive face (main.ts loads it before the world builds) for the
// hand-painted slogans; serif falls in if it failed.
const SCRIPT = '"Mountains of Christmas", Georgia, serif';

/** One line of lettering. */
interface SignLine {
  text: string;
  /** Font family stack. */
  font: string;
  /** Cap height target in px (the font size; condensed to fit the width). */
  size: number;
  /** Baseline-centre y in px within the 256 px cell. */
  y: number;
  /** Reversed: drawn as background paint inside an ink band. */
  reversed?: boolean;
}

/** Layout families, so a street of signs does not repeat one composition. */
type SignKind =
  /** Full painted panel with an inked border rule. */
  | 'panel'
  /** Panel whose bottom third is an ink band with reversed lettering. */
  | 'band'
  /** No panel: shadowed block letters straight on the brick. */
  | 'bare'
  /** Panel with an ink roundel carrying the initial, text to its right. */
  | 'emblem';

interface SignSpec {
  kind: SignKind;
  lines: SignLine[];
  /** Initial for the 'emblem' roundel. */
  initial?: string;
}

/**
 * Twelve fictional Winnipeg businesses of the 1900s–1930s. Names are built
 * from local place words (Red River, Assiniboine, Fort Rouge, St. James,
 * Pembina) and trades the Exchange actually housed: flour, coal and ice,
 * furs, cigars, hardware, carriages.
 */
const SIGNS: readonly SignSpec[] = [
  {
    kind: 'panel',
    lines: [
      { text: 'RED RIVER FLOUR MILLS', font: BLOCK, size: 112, y: 104 },
      { text: 'BEST  FOR  BREAD  &  PASTRY', font: SERIF, size: 54, y: 196 },
    ],
  },
  {
    kind: 'band',
    lines: [
      { text: 'PRAIRIE GOLD', font: BLOCK, size: 120, y: 92 },
      { text: 'BAKING POWDER  ·  ALWAYS RISES', font: SERIF, size: 50, y: 206, reversed: true },
    ],
  },
  {
    kind: 'bare',
    lines: [
      { text: 'ASSINIBOINE COAL & ICE', font: BLOCK, size: 116, y: 100 },
      { text: 'FUEL  ·  ICE  ·  CORDWOOD  —  PHONE MAIN 1882', font: SERIF, size: 46, y: 200 },
    ],
  },
  {
    kind: 'emblem',
    initial: '★',
    lines: [
      { text: 'NORTHERN STAR TEA', font: BLOCK, size: 104, y: 100 },
      { text: 'The Cup That Warms', font: SCRIPT, size: 70, y: 194 },
    ],
  },
  {
    kind: 'band',
    lines: [
      { text: 'KEYSTONE HARDWARE CO.', font: BLOCK, size: 108, y: 94 },
      { text: 'WHOLESALE  ·  STOVES  ·  TINWARE', font: SERIF, size: 50, y: 206, reversed: true },
    ],
  },
  {
    kind: 'panel',
    lines: [
      { text: 'BOREAL FUR & HIDE CO.', font: BLOCK, size: 108, y: 102 },
      { text: 'RAW  FURS  BOUGHT  FOR  CASH', font: SERIF, size: 54, y: 196 },
    ],
  },
  {
    kind: 'emblem',
    initial: 'W',
    lines: [
      { text: 'WESTERN CIGAR FACTORY', font: BLOCK, size: 100, y: 100 },
      { text: 'Hand Rolled  —  5¢', font: SCRIPT, size: 72, y: 194 },
    ],
  },
  {
    kind: 'bare',
    lines: [
      { text: 'FORT ROUGE CREAMERY', font: BLOCK, size: 116, y: 100 },
      { text: 'PURE  MANITOBA  BUTTER  &  ICE CREAM', font: SERIF, size: 48, y: 200 },
    ],
  },
  {
    kind: 'band',
    lines: [
      { text: 'POLAR BEAR OVERCOATS', font: BLOCK, size: 110, y: 94 },
      { text: 'WARMEST  IN  THE  WEST', font: SERIF, size: 52, y: 206, reversed: true },
    ],
  },
  {
    kind: 'panel',
    lines: [
      { text: 'ST. JAMES CARRIAGE WORKS', font: BLOCK, size: 100, y: 102 },
      { text: 'Cutters & Sleighs Built to Order', font: SCRIPT, size: 66, y: 192 },
    ],
  },
  {
    kind: 'emblem',
    initial: 'H',
    lines: [
      { text: 'HARVEST SHEAF OATS', font: BLOCK, size: 106, y: 100 },
      { text: 'ROLLED  FRESH  IN  WINNIPEG', font: SERIF, size: 48, y: 196 },
    ],
  },
  {
    kind: 'bare',
    lines: [
      { text: 'PEMBINA BISCUIT CO.', font: BLOCK, size: 118, y: 100 },
      { text: 'SODAS  ·  GINGER SNAPS  ·  SHORTBREAD', font: SERIF, size: 48, y: 200 },
    ],
  },
];

let sharedAtlas: THREE.Texture | null = null;

/**
 * Returns the shared ghost-sign atlas (drawn once). Without a DOM (unit
 * tests) it is a 1×1 blank texture, which the shader reads as "no paint".
 */
export function getGhostSignAtlas(): THREE.Texture {
  if (sharedAtlas) return sharedAtlas;
  sharedAtlas = drawAtlas() ?? blankTexture();
  return sharedAtlas;
}

function blankTexture(): THREE.Texture {
  const texture = new THREE.DataTexture(new Uint8Array(4), 1, 1);
  texture.needsUpdate = true;
  return texture;
}

/** Paints every sign on its own grey canvas, then packs them into channels. */
function drawAtlas(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const cell = document.createElement('canvas');
  cell.width = CELL_W;
  cell.height = CELL_H;
  const ctx = cell.getContext('2d', { willReadFrequently: true });
  const atlas = document.createElement('canvas');
  atlas.width = CELL_W;
  atlas.height = CELL_H * GHOST_SIGN_ROWS;
  const out = atlas.getContext('2d');
  if (!ctx || !out) return null;

  const packed = out.createImageData(atlas.width, atlas.height);
  for (let i = 0; i < GHOST_SIGN_COUNT; i++) {
    drawSign(ctx, SIGNS[i]);
    const grey = ctx.getImageData(0, 0, CELL_W, CELL_H).data;
    const row = Math.floor(i / 3);
    const channel = i % 3;
    const base = row * CELL_H * CELL_W * 4;
    for (let p = 0; p < CELL_W * CELL_H; p++) packed.data[base + p * 4 + channel] = grey[p * 4];
  }
  for (let p = 3; p < packed.data.length; p += 4) packed.data[p] = 255;
  out.putImageData(packed, 0, 0);

  const texture = new THREE.CanvasTexture(atlas);
  // Masks, not colours: no sRGB decode, so 0.5 stays 0.5 in the shader.
  texture.colorSpace = THREE.NoColorSpace;
  texture.anisotropy = 4;
  return texture;
}

/** Draws one sign as a grey mask (black = brick, grey = paint, white = ink). */
function drawSign(ctx: CanvasRenderingContext2D, sign: SignSpec): void {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, CELL_W, CELL_H);
  // 10 px clear margin so mip levels never bleed a neighbour's paint in.
  const x0 = 10;
  const y0 = 10;
  const w = CELL_W - 20;
  const h = CELL_H - 20;
  let textLeft = x0 + 40;
  let textRight = x0 + w - 40;

  if (sign.kind !== 'bare') {
    ctx.fillStyle = PAINT;
    ctx.fillRect(x0, y0, w, h);
    // Inked border rule 14 px in, the sign painter's frame.
    ctx.strokeStyle = INK;
    ctx.lineWidth = 7;
    ctx.strokeRect(x0 + 14, y0 + 14, w - 28, h - 28);
  }
  if (sign.kind === 'band') {
    ctx.fillStyle = INK;
    ctx.fillRect(x0 + 14, y0 + h * 0.66, w - 28, h * 0.34 - 14);
  }
  if (sign.kind === 'emblem') {
    // Ink roundel at the left with the initial reversed out in paint.
    const r = h * 0.4;
    const cx = x0 + 28 + r;
    const cy = y0 + h / 2;
    ctx.fillStyle = INK;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = PAINT;
    ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.arc(cx, cy, r - 10, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = PAINT;
    letter(ctx, sign.initial ?? '', cx, cy + 4, r * 1.3, SERIF, r * 1.3);
    textLeft = cx + r + 24;
  }

  for (const line of sign.lines) {
    const cx = (textLeft + textRight) / 2;
    const maxW = textRight - textLeft;
    if (sign.kind === 'bare' && line.font === BLOCK) {
      // Shadowed block letters: a paint drop-shadow down-right, ink on top.
      ctx.fillStyle = PAINT;
      letter(ctx, line.text, cx + 7, line.y + 7, maxW, line.font, line.size);
    }
    ctx.fillStyle = line.reversed ? PAINT : INK;
    letter(ctx, line.text, cx, line.y, maxW, line.font, line.size);
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}

/**
 * Fills one centred line, condensing it horizontally (down to 62%, the tall
 * narrow gothic of painted wall signs) before shrinking the size to fit.
 */
function letter(ctx: CanvasRenderingContext2D, text: string, cx: number, cy: number, maxW: number, family: string, size: number): void {
  let px = size;
  ctx.font = `bold ${px}px ${family}`;
  let width = ctx.measureText(text).width;
  while (width * 0.62 > maxW && px > 10) {
    px -= 2;
    ctx.font = `bold ${px}px ${family}`;
    width = ctx.measureText(text).width;
  }
  const squeeze = Math.min(1, maxW / Math.max(width, 1));
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.setTransform(squeeze, 0, 0, 1, cx, cy);
  ctx.fillText(text, 0, 0);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}
