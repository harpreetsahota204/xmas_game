import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { OpticalClinic } from './OpticalClinicsPlan';

/**
 * The Academy Optical clinics' signs (placement: OpticalClinicsPlan.ts; the
 * optical interiors behind their glass: ShopWindows).
 *
 * Each clinic gets a period shopfront:
 * - a painted fascia board over the windows, "ACADEMY OPTICAL" in gilt deco
 *   capitals on bottle green, framed by a red neon tube and lit by gooseneck
 *   lamps;
 * - the optician's classic projecting sign on a wrought-iron bracket: a
 *   double-sided "ACADEMY / OPTICAL" board with a giant pair of spectacles
 *   hanging under it, neon-rimmed lenses painted with cartoon eyes;
 * - on one-storey blocks, a rooftop sign on an iron frame: the name in
 *   cream capitals on a dark board, ringed in red neon, read against the
 *   sky from down the street.
 *
 * Draw cost: two draw calls for every clinic in the city. All signs merge
 * into one cel-shaded, inked mesh (boards, mouldings, ironwork, lamp shades;
 * vertex colours) and one unlit mesh (the lettered faces, lenses, lamp bulbs
 * and neon) that takes no ink, so the pass never draws lines through the
 * lettering or swallows the thin tubes. The unlit faces stay under the 1.05
 * bloom threshold; only the neon cores and bulbs are deliberately over it.
 *
 * Usage (Game): construct with the planned clinics, add {@link group} to the
 * scene before `toonifyScene`, and keep {@link inkExcluded} out of the ink pass.
 */

// =============================================================================
// Tuning
// =============================================================================

/** Fascia board depth (m) and its cap / sill mouldings. */
const BOARD_DEPTH = 0.12;
const CAP_HEIGHT = 0.07;
/** Neon tube on the fascia: inset from the board edge, radius (m). */
const NEON_INSET = 0.07;
const NEON_RADIUS = 0.022;
/** Neon colours (linear HDR; the max channel over 1.05 is what blooms). */
const NEON_RED = new THREE.Color(2.3, 0.42, 0.3);
const NEON_TEAL = new THREE.Color(0.3, 1.75, 1.95);
/** Gooseneck lamp bulbs (warm, just over the bloom threshold). */
const BULB = new THREE.Color(1.5, 1.2, 0.8);
/** Lettered faces: texel × this (unlit; the painted gilt peaks ~0.85 linear, under the bloom threshold). */
const FACE_LIGHT = new THREE.Color(1, 1, 1);
/** Lens glass under the neon rims. */
const LENS_LIGHT = new THREE.Color(0.95, 0.95, 0.95);

/** Blade sign size over the base geometry below (the plan's BLADE_DROP is this × 1.42 m). */
const BLADE_SIZE = 1.3;
/** Blade sign geometry at scale 1 (m, in the bracket frame: z out from the wall, y up from the bracket bar). */
const BRACKET_REACH = 1.95;
const BOARD = { z: 1.05, width: 1.1, height: 0.5, thickness: 0.07, top: -0.12 } as const;
const LENS_RADIUS = 0.32;
const LENS_GAP = 0.2;
const LENS_TUBE = 0.034;

/** Toon vertex colours (sRGB hex, converted to linear). */
const COLOR = {
  board: 0x1f3a33,
  boardEdge: 0x16291f,
  cream: 0xe9dcc0,
  brass: 0xc9a24a,
  iron: 0x1d1b1a,
  shade: 0x2f4a3a,
} as const;

// =============================================================================
// Sign atlas (runtime canvas; no imagery)
// =============================================================================

/** A UV rectangle in the atlas (0..1, v up). */
interface UvRect {
  u: number;
  v: number;
  w: number;
  h: number;
}

const ATLAS_WIDTH = 2048;
const ATLAS_HEIGHT = 1536;
/**
 * Left half: one fascia per clinic, stacked. Right half: the blade board,
 * the lens, a white swatch (neon, bulbs) and the rooftop panels, stacked.
 */
const FASCIA_STACK = { x: 0, y: 0, w: 1024, h: 1536 };
const BLADE_REGION = { x: 1024, y: 0, w: 1024, h: 464 };
const LENS_REGION = { x: 1024, y: 480, w: 512, h: 512 };
const WHITE_REGION = { x: 1600, y: 600, w: 64, h: 64 };
const ROOF_STACK = { x: 1024, y: 1000, w: 1024, h: 536 };

function uvRect(r: PixelRect): UvRect {
  // Canvas y runs down; texture v runs up (flipY).
  return { u: r.x / ATLAS_WIDTH, v: 1 - (r.y + r.h) / ATLAS_HEIGHT, w: r.w / ATLAS_WIDTH, h: r.h / ATLAS_HEIGHT };
}

/** Deco display face: the period geometric sans where installed, then fallbacks. */
const DECO = 'Futura, "Century Gothic", "Avenir Next", "Trebuchet MS", "Helvetica Neue", Arial, sans-serif';

/** Largest font size (px) ≤ `size` at which `text` fits `width`. */
function fit(g: CanvasRenderingContext2D, text: string, weight: string, size: number, width: number, spacing = 0): number {
  for (let s = size; s > 8; s -= 2) {
    g.font = `${weight} ${s}px ${DECO}`;
    if (g.measureText(text).width + spacing * s * (text.length - 1) <= width) return s;
  }
  return 8;
}

/** Draws `text` centred at (x, y) with extra letter spacing (em), as hand-spaced sign capitals. */
function spaced(g: CanvasRenderingContext2D, text: string, x: number, size: number, spacing: number, paint: (char: string, cx: number) => void): void {
  const widths = [...text].map((char) => g.measureText(char).width);
  const total = widths.reduce((a, b) => a + b, 0) + spacing * size * (text.length - 1);
  let cx = x - total / 2;
  [...text].forEach((char, i) => {
    paint(char, cx + widths[i] / 2);
    cx += widths[i] + spacing * size;
  });
}

/** Gilt lettering: dark drop shadow, brown keyline, gold-leaf gradient, thin highlight. */
function gilt(g: CanvasRenderingContext2D, text: string, x: number, y: number, size: number, spacing: number): void {
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const leaf = g.createLinearGradient(0, y - size / 2, 0, y + size / 2);
  leaf.addColorStop(0, '#fbe7a6');
  leaf.addColorStop(0.45, '#e8bf5c');
  leaf.addColorStop(0.55, '#c8963a');
  leaf.addColorStop(1, '#efcf78');
  spaced(g, text, x, size, spacing, (char, cx) => {
    g.fillStyle = 'rgba(5,12,9,0.75)';
    g.fillText(char, cx + size * 0.05, y + size * 0.06);
    g.lineWidth = Math.max(2, size * 0.07);
    g.strokeStyle = '#3b2410';
    g.strokeText(char, cx, y);
    g.fillStyle = leaf;
    g.fillText(char, cx, y);
  });
}

/** A small cream spectacles glyph (the trade's mark), centred at (x, y). */
function spectaclesGlyph(g: CanvasRenderingContext2D, x: number, y: number, r: number): void {
  g.strokeStyle = '#efe2c2';
  g.lineWidth = r * 0.28;
  for (const s of [-1, 1]) {
    g.beginPath();
    g.arc(x + s * r * 1.25, y, r, 0, Math.PI * 2);
    g.stroke();
  }
  g.beginPath();
  g.arc(x, y + r * 0.15, r * 0.3, Math.PI * 1.1, Math.PI * 1.9);
  g.stroke();
}

/** Bottle-green board ground with a gooseneck wash at the top and a gold pinstripe. */
function boardGround(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): void {
  const wash = g.createLinearGradient(0, y, 0, y + h);
  wash.addColorStop(0, '#2f5a4b');
  wash.addColorStop(0.5, '#1f3d33');
  wash.addColorStop(1, '#152a23');
  g.fillStyle = wash;
  g.fillRect(x, y, w, h);
  const inset = Math.min(w, h) * 0.07;
  g.strokeStyle = '#d6ad55';
  g.lineWidth = Math.max(2, h * 0.025);
  g.strokeRect(x + inset, y + inset, w - 2 * inset, h - 2 * inset);
}

/** One clinic's fascia: name in big gilt capitals, a tagline, spectacles glyphs at the ends. */
function drawFascia(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): void {
  boardGround(g, x, y, w, h);
  const glyph = h * 0.14;
  const textWidth = w - h * 0.4 - glyph * 6;
  const size = fit(g, 'ACADEMY OPTICAL', '800', h * 0.5, textWidth, 0.08);
  gilt(g, 'ACADEMY OPTICAL', x + w / 2, y + h * 0.43, size, 0.08);
  const small = fit(g, 'EYES EXAMINED  ·  GLASSES FITTED', '600', h * 0.13, textWidth * 0.7, 0.12);
  g.fillStyle = '#efe2c2';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  spaced(g, 'EYES EXAMINED  ·  GLASSES FITTED', x + w / 2, small, 0.12, (char, cx) => g.fillText(char, cx, y + h * 0.78));
  for (const side of [-1, 1]) spectaclesGlyph(g, x + w / 2 + side * (w / 2 - h * 0.2 - glyph * 1.6), y + h * 0.45, glyph);
}

/** The blade board: "ACADEMY" over "OPTICAL", same board and gilt. */
function drawBlade(g: CanvasRenderingContext2D, r: PixelRect): void {
  boardGround(g, r.x, r.y, r.w, r.h);
  const size = fit(g, 'ACADEMY', '800', r.h * 0.36, r.w * 0.82, 0.1);
  gilt(g, 'ACADEMY', r.x + r.w / 2, r.y + r.h * 0.33, size, 0.1);
  gilt(g, 'OPTICAL', r.x + r.w / 2, r.y + r.h * 0.71, size, 0.1);
}

/**
 * The lens: pale glass with a 1930s cartoon eye (white, teal iris, pie-cut
 * pupil with a highlight), looking down at the street.
 */
function drawLens(g: CanvasRenderingContext2D, r: PixelRect): void {
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const R = r.w / 2;
  const glass = g.createRadialGradient(cx - R * 0.3, cy - R * 0.35, R * 0.1, cx, cy, R);
  glass.addColorStop(0, '#f4fbfb');
  glass.addColorStop(1, '#a9cfd6');
  g.fillStyle = glass;
  g.fillRect(r.x, r.y, r.w, r.h);
  // Eye white.
  g.fillStyle = '#fbf8ef';
  g.strokeStyle = '#1a1410';
  g.lineWidth = R * 0.045;
  g.beginPath();
  g.ellipse(cx, cy, R * 0.72, R * 0.5, 0, 0, Math.PI * 2);
  g.fill();
  g.stroke();
  // Iris and pie-cut pupil, glancing down.
  const ix = cx;
  const iy = cy + R * 0.1;
  g.fillStyle = '#2b7f86';
  g.beginPath();
  g.arc(ix, iy, R * 0.34, 0, Math.PI * 2);
  g.fill();
  g.stroke();
  g.fillStyle = '#0d0b0a';
  g.beginPath();
  g.moveTo(ix, iy);
  g.arc(ix, iy, R * 0.2, -Math.PI * 0.15, Math.PI * 1.6);
  g.closePath();
  g.fill();
  g.fillStyle = '#ffffff';
  g.beginPath();
  g.arc(ix - R * 0.1, iy - R * 0.11, R * 0.06, 0, Math.PI * 2);
  g.fill();
  // Upper lid line and lashes: a cartoon wink of character.
  g.lineWidth = R * 0.06;
  g.beginPath();
  g.ellipse(cx, cy + R * 0.02, R * 0.76, R * 0.56, 0, Math.PI * 1.08, Math.PI * 1.92);
  g.stroke();
  // Glass glint.
  g.strokeStyle = 'rgba(255,255,255,0.8)';
  g.lineWidth = R * 0.07;
  g.beginPath();
  g.arc(cx, cy, R * 0.84, Math.PI * 1.15, Math.PI * 1.4);
  g.stroke();
}

type PixelRect = { x: number; y: number; w: number; h: number };

/** Stacks boards of the given aspect (height / width) down `area`, scaled to fit, keeping each board's aspect. */
function stack(area: PixelRect, aspects: readonly number[]): PixelRect[] {
  const heights = aspects.map((aspect) => area.w * aspect);
  const total = heights.reduce((a, b) => a + b, 0) + 6 * aspects.length;
  const scale = Math.min(1, area.h / Math.max(total, 1));
  let y = area.y;
  return heights.map((h) => {
    const region = { x: area.x, y: Math.floor(y), w: Math.floor(area.w * scale), h: Math.floor(h * scale) };
    y += h * scale + 6;
    return region;
  });
}

/** The rooftop panel: cream capitals with a painted red neon halo on a near-black board. */
function drawRoof(g: CanvasRenderingContext2D, r: PixelRect): void {
  g.fillStyle = '#1b1216';
  g.fillRect(r.x, r.y, r.w, r.h);
  g.strokeStyle = '#5a1712';
  g.lineWidth = Math.max(3, r.h * 0.04);
  g.strokeRect(r.x + r.h * 0.08, r.y + r.h * 0.08, r.w - r.h * 0.16, r.h - r.h * 0.16);
  const size = fit(g, 'ACADEMY OPTICAL', '800', r.h * 0.62, r.w - r.h * 0.5, 0.06);
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const y = r.y + r.h * 0.53;
  spaced(g, 'ACADEMY OPTICAL', r.x + r.w / 2, size, 0.06, (char, cx) => {
    g.shadowColor = '#ff3b2a';
    g.shadowBlur = size * 0.25;
    g.fillStyle = '#ffe9b8';
    g.fillText(char, cx, y);
    g.shadowBlur = 0;
    g.lineWidth = Math.max(2, size * 0.04);
    g.strokeStyle = '#c8321f';
    g.strokeText(char, cx, y);
  });
}

/** Paints the sign atlas, or returns null where there is no DOM (unit tests). */
function createSignAtlas(fascias: readonly PixelRect[], roofs: readonly PixelRect[]): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = ATLAS_WIDTH;
  canvas.height = ATLAS_HEIGHT;
  const g = canvas.getContext('2d');
  if (!g) return null;
  g.fillStyle = '#152a23';
  g.fillRect(0, 0, ATLAS_WIDTH, ATLAS_HEIGHT);
  for (const r of fascias) drawFascia(g, r.x, r.y, r.w, r.h);
  for (const r of roofs) drawRoof(g, r);
  drawBlade(g, BLADE_REGION);
  drawLens(g, LENS_REGION);
  g.fillStyle = '#ffffff';
  g.fillRect(WHITE_REGION.x, WHITE_REGION.y, WHITE_REGION.w, WHITE_REGION.h);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  return texture;
}

// =============================================================================
// Geometry
// =============================================================================

/** Collects transformed, coloured (and UV-remapped) pieces for one merged mesh. */
class Batch {
  private readonly parts: THREE.BufferGeometry[] = [];

  /**
   * @param geometry - A fresh indexed geometry (consumed).
   * @param matrix - Placement.
   * @param color - Linear vertex colour (may exceed 1 for neon).
   * @param uv - Atlas rectangle the geometry's 0..1 UVs map into (default: the white swatch).
   */
  add(geometry: THREE.BufferGeometry, matrix: THREE.Matrix4, color: THREE.Color, uv: UvRect = WHITE_UV): void {
    const g = geometry.applyMatrix4(matrix);
    const count = g.getAttribute('position').count;
    const colors = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) colors.set([color.r, color.g, color.b], i * 3);
    g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    const uvs = g.getAttribute('uv') as THREE.BufferAttribute;
    for (let i = 0; i < uvs.count; i++) uvs.setXY(i, uv.u + uvs.getX(i) * uv.w, uv.v + uvs.getY(i) * uv.h);
    this.parts.push(g);
  }

  build(): THREE.BufferGeometry {
    const merged = this.parts.length ? mergeGeometries(this.parts) : new THREE.BufferGeometry();
    for (const part of this.parts) part.dispose();
    return merged;
  }
}

const WHITE_UV = uvRect(WHITE_REGION);
const linear = (hex: number): THREE.Color => new THREE.Color(hex);

const scratchMatrix = new THREE.Matrix4();
/** Local → world: `frame` × translate(x, y, z) × rotation. */
function at(frame: THREE.Matrix4, x: number, y: number, z: number, rotation?: THREE.Euler): THREE.Matrix4 {
  const local = new THREE.Matrix4().makeTranslation(x, y, z);
  if (rotation) local.multiply(scratchMatrix.makeRotationFromEuler(rotation));
  return frame.clone().multiply(local);
}

/** A rod (cylinder) between two local points. */
function rodMatrix(frame: THREE.Matrix4, a: THREE.Vector3, b: THREE.Vector3): { matrix: THREE.Matrix4; length: number } {
  const dir = b.clone().sub(a);
  const length = dir.length();
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
  const local = new THREE.Matrix4().compose(a.clone().add(b).multiplyScalar(0.5), q, new THREE.Vector3(1, 1, 1));
  return { matrix: frame.clone().multiply(local), length };
}

/**
 * Wall frame of a clinic: origin on the wall face at (x, 0, z), +y up, +z
 * the outward normal and +x to a passer-by's right as they face the shop,
 * so text laid out along +x reads correctly.
 */
function wallFrame(x: number, z: number, normal: [number, number]): THREE.Matrix4 {
  const [nx, nz] = normal;
  return new THREE.Matrix4().makeBasis(new THREE.Vector3(nz, 0, -nx), new THREE.Vector3(0, 1, 0), new THREE.Vector3(nx, 0, nz)).setPosition(x, 0, z);
}

/** A rounded-rectangle loop (local xy plane) for a neon tube. */
function roundedRectCurve(w: number, h: number, r: number): THREE.CurvePath<THREE.Vector3> {
  const path = new THREE.CurvePath<THREE.Vector3>();
  const x0 = -w / 2;
  const x1 = w / 2;
  const y0 = -h / 2;
  const y1 = h / 2;
  const line = (ax: number, ay: number, bx: number, by: number): void => {
    path.add(new THREE.LineCurve3(new THREE.Vector3(ax, ay, 0), new THREE.Vector3(bx, by, 0)));
  };
  const corner = (cx: number, cy: number, start: number): void => {
    const a = new THREE.Vector3(cx + r * Math.cos(start), cy + r * Math.sin(start), 0);
    const mid = new THREE.Vector3(cx + r * Math.SQRT2 * Math.cos(start + Math.PI / 4), cy + r * Math.SQRT2 * Math.sin(start + Math.PI / 4), 0);
    const b = new THREE.Vector3(cx + r * Math.cos(start + Math.PI / 2), cy + r * Math.sin(start + Math.PI / 2), 0);
    path.add(new THREE.QuadraticBezierCurve3(a, mid, b));
  };
  line(x0 + r, y0, x1 - r, y0);
  corner(x1 - r, y0 + r, -Math.PI / 2);
  line(x1, y0 + r, x1, y1 - r);
  corner(x1 - r, y1 - r, 0);
  line(x1 - r, y1, x0 + r, y1);
  corner(x0 + r, y1 - r, Math.PI / 2);
  line(x0, y1 - r, x0, y0 + r);
  corner(x0 + r, y0 + r, Math.PI);
  return path;
}

/** The fascia board, its mouldings, neon border and gooseneck lamps. */
function addFascia(clinic: OpticalClinic, fasciaUv: UvRect, toon: Batch, glow: Batch): void {
  const { width: W, height: H, y } = clinic.fascia;
  const frame = wallFrame(clinic.fascia.x, clinic.fascia.z, clinic.normal);
  const zFront = 0.03 + BOARD_DEPTH;
  // Board body, a cream cap moulding over it and a brass sill bead under it.
  toon.add(new THREE.BoxGeometry(W, H, BOARD_DEPTH), at(frame, 0, y, 0.03 + BOARD_DEPTH / 2), linear(COLOR.boardEdge));
  toon.add(new THREE.BoxGeometry(W + 0.16, CAP_HEIGHT, BOARD_DEPTH + 0.1), at(frame, 0, y + H / 2 + CAP_HEIGHT / 2, 0.03 + (BOARD_DEPTH + 0.1) / 2), linear(COLOR.cream));
  toon.add(new THREE.BoxGeometry(W + 0.08, 0.04, BOARD_DEPTH + 0.04), at(frame, 0, y - H / 2 - 0.02, 0.03 + (BOARD_DEPTH + 0.04) / 2), linear(COLOR.brass));
  // Lettered face, just proud of the board (unlit, no ink).
  glow.add(new THREE.PlaneGeometry(W - 0.02, H - 0.02), at(frame, 0, y, zFront + 0.004), FACE_LIGHT, fasciaUv);
  // Red neon tube framing the lettering.
  const neon = new THREE.TubeGeometry(roundedRectCurve(W - 2 * NEON_INSET, H - 2 * NEON_INSET, 0.09), 96, NEON_RADIUS, 6, true);
  glow.add(neon, at(frame, 0, y, zFront + 0.035), NEON_RED);
  // Little glass standoffs holding the tube.
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
    toon.add(new THREE.CylinderGeometry(0.012, 0.012, 0.035, 5), at(frame, sx * (W / 2 - NEON_INSET), y + sy * (H / 2 - NEON_INSET), zFront + 0.018, new THREE.Euler(Math.PI / 2, 0, 0)), linear(COLOR.cream));
  }
  // Gooseneck lamps over the board: iron arm, green enamel shade, warm bulb.
  const lamps = W > 7 ? 3 : 2;
  for (let k = 0; k < lamps; k++) {
    const x = -W / 2 + ((k + 0.5) * W) / lamps;
    const top = y + H / 2 + CAP_HEIGHT;
    const reach = 0.55;
    const curve = new THREE.QuadraticBezierCurve3(
      new THREE.Vector3(0, 0, 0.05),
      new THREE.Vector3(0, 0.42, 0.05),
      new THREE.Vector3(0, 0.38, reach),
    );
    toon.add(new THREE.TubeGeometry(curve, 10, 0.03, 6, false), at(frame, x, top, 0.03), linear(COLOR.iron));
    toon.add(new THREE.CylinderGeometry(0.06, 0.06, 0.03, 10), at(frame, x, top + 0.015, 0.08), linear(COLOR.iron));
    // Enamel dish shade tilted toward the board, bulb peeking out under it.
    toon.add(new THREE.ConeGeometry(0.19, 0.16, 12, 1, true), at(frame, x, top + 0.3, 0.03 + reach + 0.02, new THREE.Euler(0.55, 0, 0)), linear(COLOR.shade));
    toon.add(new THREE.SphereGeometry(0.035, 6, 4), at(frame, x, top + 0.39, 0.03 + reach + 0.06), linear(COLOR.shade));
    glow.add(new THREE.SphereGeometry(0.06, 10, 6), at(frame, x, top + 0.24, 0.03 + reach - 0.01), BULB);
  }
}

/** The projecting bracket, the double-sided name board and the giant spectacles. */
function addBlade(clinic: OpticalClinic, toon: Batch, glow: Batch): void {
  const s = clinic.blade.scale * BLADE_SIZE;
  const frame = wallFrame(clinic.blade.x, clinic.blade.z, clinic.normal).multiply(new THREE.Matrix4().makeTranslation(0, clinic.blade.y, 0)).multiply(new THREE.Matrix4().makeScale(s, s, s));
  const iron = linear(COLOR.iron);
  const brass = linear(COLOR.brass);
  const v = (x: number, y: number, z: number): THREE.Vector3 => new THREE.Vector3(x, y, z);
  const rod = (a: THREE.Vector3, b: THREE.Vector3, r: number, color: THREE.Color, sides = 6): void => {
    const { matrix, length } = rodMatrix(frame, a, b);
    toon.add(new THREE.CylinderGeometry(r, r, length, sides), matrix, color);
  };
  // Wall plate, top bar with a finial, diagonal brace and a scroll.
  toon.add(new THREE.BoxGeometry(0.14, 0.75, 0.04), at(frame, 0, -0.28, 0.02), iron);
  toon.add(new THREE.BoxGeometry(0.05, 0.05, BRACKET_REACH), at(frame, 0, 0, BRACKET_REACH / 2 + 0.02), iron);
  toon.add(new THREE.SphereGeometry(0.055, 8, 6), at(frame, 0, 0, BRACKET_REACH + 0.04), brass);
  rod(v(0, -0.6, 0.04), v(0, -0.03, 1.05), 0.022, iron);
  toon.add(new THREE.TorusGeometry(0.13, 0.016, 5, 14, Math.PI * 1.5), at(frame, 0, -0.16, 0.42, new THREE.Euler(0, Math.PI / 2, 0)), iron);
  toon.add(new THREE.TorusGeometry(0.08, 0.014, 5, 12, Math.PI * 1.5), at(frame, 0, -0.1, 1.38, new THREE.Euler(0, Math.PI / 2, Math.PI)), iron);
  // Rings holding the board.
  const boardTop = BOARD.top;
  for (const dz of [-BOARD.width / 2 + 0.08, BOARD.width / 2 - 0.08]) rod(v(0, 0, BOARD.z + dz), v(0, boardTop, BOARD.z + dz), 0.01, iron, 4);
  // Name board: body, cream frame bead, lettered faces both sides.
  const by = boardTop - BOARD.height / 2;
  toon.add(new THREE.BoxGeometry(BOARD.thickness, BOARD.height + 0.06, BOARD.width + 0.06), at(frame, 0, by, BOARD.z), linear(COLOR.cream));
  const bladeUv = uvRect(BLADE_REGION);
  for (const side of [-1, 1]) {
    // PlaneGeometry faces +z; turn it to face ±x (its +x then runs toward the reader's right).
    glow.add(new THREE.PlaneGeometry(BOARD.width, BOARD.height), at(frame, side * (BOARD.thickness / 2 + 0.004), by, BOARD.z, new THREE.Euler(0, (side * Math.PI) / 2, 0)), FACE_LIGHT, bladeUv);
  }
  // Spectacles under the board: two short hangers, neon rims, painted lenses, brass bridge and temples.
  const lensY = boardTop - BOARD.height - 0.1 - LENS_RADIUS;
  const lensUv = uvRect(LENS_REGION);
  const centres = [BOARD.z - (LENS_RADIUS + LENS_GAP / 2), BOARD.z + (LENS_RADIUS + LENS_GAP / 2)];
  for (const z of centres) {
    rod(v(0, boardTop - BOARD.height - 0.03, z), v(0, lensY + LENS_RADIUS, z), 0.008, iron, 4);
    glow.add(new THREE.TorusGeometry(LENS_RADIUS, LENS_TUBE, 6, 40), at(frame, 0, lensY, z, new THREE.Euler(0, Math.PI / 2, 0)), NEON_TEAL);
    toon.add(new THREE.TorusGeometry(LENS_RADIUS + LENS_TUBE * 0.6, 0.02, 4, 40), at(frame, 0, lensY, z, new THREE.Euler(0, Math.PI / 2, 0)), brass);
    for (const side of [-1, 1]) {
      glow.add(new THREE.CircleGeometry(LENS_RADIUS - LENS_TUBE * 0.5, 28), at(frame, side * 0.012, lensY, z, new THREE.Euler(0, (side * Math.PI) / 2, 0)), LENS_LIGHT, lensUv);
    }
  }
  // Bridge (an arch between the lenses) and stub temples folded back.
  toon.add(new THREE.TorusGeometry(LENS_GAP / 2 + 0.02, 0.026, 5, 12, Math.PI), at(frame, 0, lensY + 0.05, BOARD.z, new THREE.Euler(0, Math.PI / 2, 0)), brass);
  for (const z of [centres[0] - LENS_RADIUS - 0.02, centres[1] + LENS_RADIUS + 0.02]) {
    toon.add(new THREE.BoxGeometry(0.03, 0.04, 0.06), at(frame, 0, lensY + 0.08, z), brass);
  }
}

/** The rooftop sign: iron legs and stays, the lettered panel in a cream frame, a red neon border. */
function addRoof(clinic: OpticalClinic, roofUv: UvRect, toon: Batch, glow: Batch): void {
  const roof = clinic.roof;
  if (!roof) return;
  const frame = wallFrame(roof.x, roof.z, clinic.normal);
  const { width: W, height: H, y } = roof;
  const bottom = y - H / 2;
  const base = bottom - 0.45;
  const iron = linear(COLOR.iron);
  // Panel and its frame.
  toon.add(new THREE.BoxGeometry(W + 0.12, H + 0.12, 0.1), at(frame, 0, y, 0), linear(COLOR.cream));
  toon.add(new THREE.BoxGeometry(W, H, 0.12), at(frame, 0, y, 0), linear(COLOR.iron));
  glow.add(new THREE.PlaneGeometry(W, H), at(frame, 0, y, 0.064), FACE_LIGHT.clone().multiplyScalar(0.95), roofUv);
  glow.add(new THREE.TubeGeometry(roundedRectCurve(W - 0.12, H - 0.12, 0.12), 96, 0.026, 6, true), at(frame, 0, y, 0.1), NEON_RED);
  // Legs down to the roof and raking stays behind them.
  const legs = Math.max(2, Math.round(W / 2.6) + 1);
  for (let k = 0; k < legs; k++) {
    const x = -W / 2 + 0.15 + (k * (W - 0.3)) / (legs - 1);
    toon.add(new THREE.BoxGeometry(0.07, y + H / 2 - base, 0.07), at(frame, x, (base + y + H / 2) / 2, -0.09), iron);
    const { matrix, length } = rodMatrix(frame, new THREE.Vector3(x, y, -0.1), new THREE.Vector3(x, base, -1.1));
    toon.add(new THREE.CylinderGeometry(0.025, 0.025, length, 5), matrix, iron);
  }
  // Cross bracing between the legs, under the panel.
  toon.add(new THREE.BoxGeometry(W - 0.2, 0.05, 0.05), at(frame, 0, (base + bottom) / 2, -0.09), iron);
}

// =============================================================================
// System
// =============================================================================

/** See the module comment. */
export class OpticalClinics {
  /** Both sign meshes; add to the scene (before toonifyScene). */
  readonly group = new THREE.Group();
  /** Objects the ink pass must skip (the unlit lettering, lenses and neon). */
  readonly inkExcluded: THREE.Object3D[];
  readonly clinics: readonly OpticalClinic[];
  private readonly atlas: THREE.CanvasTexture | null;

  constructor(clinics: readonly OpticalClinic[]) {
    this.clinics = clinics;
    const fascias = stack(FASCIA_STACK, clinics.map((clinic) => clinic.fascia.height / clinic.fascia.width));
    const roofed = clinics.filter((clinic) => clinic.roof);
    const roofs = stack(ROOF_STACK, roofed.map((clinic) => (clinic.roof ? clinic.roof.height / clinic.roof.width : 0)));
    this.atlas = createSignAtlas(fascias, roofs);
    const toon = new Batch();
    const glow = new Batch();
    clinics.forEach((clinic, i) => {
      addFascia(clinic, uvRect(fascias[i]), toon, glow);
      addBlade(clinic, toon, glow);
      const roof = roofed.indexOf(clinic);
      if (roof >= 0) addRoof(clinic, uvRect(roofs[roof]), toon, glow);
    });

    const boards = new THREE.Mesh(toon.build(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7 }));
    boards.name = 'OpticalClinicSigns';
    const lit = new THREE.Mesh(glow.build(), new THREE.MeshBasicMaterial({ vertexColors: true, map: this.atlas }));
    lit.name = 'OpticalClinicGlow';
    for (const m of [boards, lit]) {
      // One mesh spans the city; per-object culling would never cull it, so skip the test.
      m.frustumCulled = false;
      m.matrixAutoUpdate = false;
      m.updateMatrix();
    }
    this.group.name = 'OpticalClinics';
    this.group.add(boards, lit);
    this.inkExcluded = [lit];
  }

  dispose(): void {
    this.atlas?.dispose();
    this.group.traverse((object) => {
      if (object instanceof THREE.Mesh) {
        object.geometry.dispose();
        (object.material as THREE.Material).dispose();
      }
    });
  }
}
