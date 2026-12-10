/**
 * The Christmas Spirit meter: a straight peppermint bar with Christmas
 * trimmings, painted on a canvas (playtest round 4: "just make it a straight
 * bar, more Christmassy — doesn't need a candy cane shape").
 *
 * The bar is a horizontal tube painted as thin lanes along its length: each
 * lane's colour is a peppermint stripe of position plus a lane offset (so the
 * stripes run diagonally like a wrapped candy stick) and is shaded by its
 * place across the tube (cylindrical light, glossy highlight, darker
 * underside). Trimmings: a lumpy snow cap along the top, gold baubles at the
 * quarter marks, a holly sprig capping the left end, and a warm-black ink
 * outline to match the cartoon style.
 *
 * The full bar and a pale "sugar-glass" ghost are painted once per size;
 * each update composites the ghost, then the full bar masked to the filled
 * length, so it fills left to right. Repaints only when the level changes.
 *
 * Owned by Hud.
 */

/** Logical canvas size (CSS px at 1x); the meter scales with CSS width. */
const WIDTH = 250;
const HEIGHT = 40;
/** Tube radius and ink outline width (logical px). */
const RADIUS = 8;
const INK = 2.6;
/** Number of lanes across the tube (more = smoother shading). */
const LANES = 19;
/** Stripe period along the bar (logical px) and diagonal twist per px across. */
const STRIPE_PERIOD = 22;
const TWIST = 1.15;
/** Centreline samples per logical px. */
const SAMPLES_PER_PX = 3;
/** Repaint threshold on the 0..1 level. */
const LEVEL_EPSILON = 0.002;

const INK_COLOR = '#140e0a';
const RED: readonly [number, number, number] = [206, 31, 38];
const WHITE: readonly [number, number, number] = [255, 251, 244];

/** A sampled point on the centreline: position, unit normal, arc length. */
interface Sample {
  x: number;
  y: number;
  nx: number;
  ny: number;
  s: number;
}

export class SpiritBar {
  private readonly context: CanvasRenderingContext2D;
  private readonly full: HTMLCanvasElement;
  private readonly ghost: HTMLCanvasElement;
  private readonly work: HTMLCanvasElement;
  private readonly samples: Sample[];
  private readonly length: number;
  private scale = 0;
  private level = -1;

  /** @param canvas - The HUD canvas to draw into. */
  constructor(private readonly canvas: HTMLCanvasElement) {
    const context = canvas.getContext('2d');
    if (!context) throw new Error('SpiritBar: 2D canvas unavailable.');
    this.context = context;
    this.samples = sampleCentreline();
    this.length = this.samples[this.samples.length - 1].s;
    this.full = document.createElement('canvas');
    this.ghost = document.createElement('canvas');
    this.work = document.createElement('canvas');
  }

  /**
   * Sets the meter level and repaints if it changed.
   *
   * @param level - Christmas Spirit 0..1.
   */
  setLevel(level: number): void {
    const clamped = Math.min(1, Math.max(0, level));
    const resized = this.resizeIfNeeded();
    if (!resized && Math.abs(clamped - this.level) < LEVEL_EPSILON) return;
    this.level = clamped;
    this.compose();
  }

  /** Matches the canvas buffers to CSS size × DPR; repaints the bar images if so. */
  private resizeIfNeeded(): boolean {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssWidth = this.canvas.clientWidth || WIDTH;
    const scale = (cssWidth / WIDTH) * dpr;
    if (Math.abs(scale - this.scale) < 1e-3) return false;
    this.scale = scale;
    for (const target of [this.canvas, this.full, this.ghost, this.work]) {
      target.width = Math.round(WIDTH * scale);
      target.height = Math.round(HEIGHT * scale);
    }
    this.paintBar(this.full, false);
    this.paintBar(this.ghost, true);
    return true;
  }

  /** Ghost underneath, then the full bar masked to the filled length. */
  private compose(): void {
    const ctx = this.context;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.drawImage(this.ghost, 0, 0);
    if (this.level <= 0) return;

    const work = this.work.getContext('2d');
    if (!work) return;
    work.globalCompositeOperation = 'source-over';
    work.clearRect(0, 0, this.work.width, this.work.height);
    work.drawImage(this.full, 0, 0);
    // Keep only the filled length: a dashed stroke along the centreline.
    work.globalCompositeOperation = 'destination-in';
    work.setTransform(this.scale, 0, 0, this.scale, 0, 0);
    work.lineWidth = (RADIUS + INK) * 2 + 2;
    // Round caps keep the bar's rounded ends in the filled image (butt caps
    // clipped them to the pale ghost) and give the fill a soft leading edge.
    work.lineCap = 'round';
    work.setLineDash([this.length * this.level, this.length * 2]);
    this.traceCentreline(work);
    work.stroke();
    work.setLineDash([]);
    work.setTransform(1, 0, 0, 1, 0, 0);
    work.globalCompositeOperation = 'source-over';
    ctx.drawImage(this.work, 0, 0);
  }

  /**
   * Paints the whole bar: ink outline, then the shaded striped tube lane by
   * lane. The ghost variant is the same tube washed toward pale sugar-glass.
   */
  private paintBar(target: HTMLCanvasElement, ghost: boolean): void {
    const ctx = target.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(this.scale, 0, 0, this.scale, 0, 0);
    ctx.clearRect(0, 0, WIDTH, HEIGHT);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // Ink outline: a fat stroke under the tube.
    ctx.strokeStyle = INK_COLOR;
    ctx.lineWidth = (RADIUS + INK) * 2;
    this.traceCentreline(ctx);
    ctx.stroke();

    // Sugar base with round caps, so both ends of the bar are rounded and
    // filled (the striped lanes below are butt-capped).
    ctx.strokeStyle = shadeColor(0, [0.82, 0], ghost);
    ctx.lineWidth = RADIUS * 2;
    this.traceCentreline(ctx);
    ctx.stroke();

    // Tube: lanes across the width, segments along the length.
    const laneWidth = (RADIUS * 2) / LANES;
    ctx.lineWidth = laneWidth + 0.6; // slight overlap so lanes never show seams
    ctx.lineCap = 'butt';
    for (let lane = 0; lane < LANES; lane++) {
      const u = ((lane + 0.5) / LANES) * 2 - 1; // -1 (top) .. 1 (bottom)
      const offset = u * RADIUS;
      const shade = laneShade(u);
      for (let i = 0; i < this.samples.length - 1; i++) {
        const a = this.samples[i];
        const b = this.samples[i + 1];
        const stripe = stripeColor(a.s + offset * TWIST);
        ctx.strokeStyle = shadeColor(stripe, shade, ghost);
        ctx.beginPath();
        ctx.moveTo(a.x + a.nx * offset, a.y + a.ny * offset);
        ctx.lineTo(b.x + b.nx * offset, b.y + b.ny * offset);
        ctx.stroke();
      }
    }
    this.paintTrimmings(ctx, ghost);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  /**
   * Christmas trimmings over the tube: a lumpy snow cap along the top, gold
   * baubles at the quarter marks, and a holly sprig capping the left end.
   * Painted into both images, desaturated in the ghost so the empty part
   * stays quiet.
   */
  private paintTrimmings(ctx: CanvasRenderingContext2D, ghost: boolean): void {
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = INK_COLOR;

    // Snow cap: overlapping soft lumps sitting on the top edge.
    ctx.fillStyle = ghost ? 'rgba(235, 240, 248, 0.55)' : '#fbfdff';
    ctx.beginPath();
    for (let x = BAR_START_X + 4; x <= BAR_END_X - 4; x += 9) {
      const lump = 3 + 1.6 * Math.abs(Math.sin(x * 0.37));
      ctx.moveTo(x + lump, BAR_Y - RADIUS + 1);
      ctx.arc(x, BAR_Y - RADIUS + 1, lump, 0, Math.PI, true);
    }
    ctx.fill();

    // Gold baubles at 25 / 50 / 75 %: quick reads of how much Spirit is left.
    for (const fraction of [0.25, 0.5, 0.75]) {
      const x = BAR_START_X + (BAR_END_X - BAR_START_X) * fraction;
      const y = BAR_Y + RADIUS + 2;
      ctx.fillStyle = ghost ? 'rgba(200, 190, 160, 0.6)' : '#e6b04a';
      ctx.beginPath();
      ctx.arc(x, y, 3.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = 'rgba(255, 255, 255, 0.8)';
      ctx.beginPath();
      ctx.arc(x - 1, y - 1.1, 0.9, 0, Math.PI * 2);
      ctx.fill();
    }

    // Holly sprig at the left end: two leaves and three berries.
    const hx = BAR_START_X - 6;
    const hy = BAR_Y;
    const leaf = (angle: number): void => {
      ctx.save();
      ctx.translate(hx, hy);
      ctx.rotate(angle);
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.bezierCurveTo(6, -7, 14, -6, 20, 0);
      ctx.bezierCurveTo(14, 6, 6, 7, 0, 0);
      ctx.fillStyle = ghost ? 'rgba(120, 140, 125, 0.7)' : '#2f6b4a';
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    };
    leaf(Math.PI * 0.8);
    leaf(Math.PI * 1.2);
    for (const [bx, by] of [[0, -3.5], [-3.5, 2.5], [3.5, 2.5]] as const) {
      ctx.fillStyle = ghost ? 'rgba(170, 120, 120, 0.7)' : '#d22f2f';
      ctx.beginPath();
      ctx.arc(hx + bx, hy + by, 3.4, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }

  /** Traces the centreline as a path (logical px). */
  private traceCentreline(ctx: CanvasRenderingContext2D): void {
    ctx.beginPath();
    this.samples.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
  }
}

/** The bar's straight centreline, inset so the holly sprig and caps fit. */
const BAR_START_X = 30;
const BAR_END_X = WIDTH - 12;
const BAR_Y = 24;

/** Samples the straight centreline with arc length and (upward) normals. */
function sampleCentreline(): Sample[] {
  const samples: Sample[] = [];
  const steps = Math.ceil((BAR_END_X - BAR_START_X) * SAMPLES_PER_PX);
  for (let i = 0; i <= steps; i++) {
    const x = BAR_START_X + ((BAR_END_X - BAR_START_X) * i) / steps;
    // Normal (0, -1) points up, so lane u = -1 is the top of the tube.
    samples.push({ x, y: BAR_Y, nx: 0, ny: -1, s: x - BAR_START_X });
  }
  return samples;
}

/**
 * Classic peppermint stripe along the (twisted) arc length: a broad red band,
 * white, a thin red pinstripe, white. Returns 1 for red, 0 for white.
 */
function stripeColor(arc: number): number {
  const t = (((arc / STRIPE_PERIOD) % 1) + 1) % 1;
  if (t < 0.38) return 1; // broad red band
  if (t > 0.62 && t < 0.7) return 1; // thin pinstripe
  return 0;
}

/**
 * Cylindrical shading across the tube for lane position u ∈ [-1, 1]
 * (top → bottom): brightest just above centre where the light hits, darker
 * toward both edges, darkest underneath. Returns [diffuse, specular].
 */
function laneShade(u: number): [number, number] {
  const facing = Math.sqrt(Math.max(0, 1 - u * u)); // cosine falloff toward the edges
  const lit = 0.55 + 0.45 * facing - 0.12 * Math.max(0, u); // underside slightly darker
  const gloss = Math.exp(-((u + 0.42) ** 2) / 0.012); // narrow highlight band near the top
  return [lit, gloss];
}

/** Mixes the stripe colour with shading (and the ghost wash) into a CSS colour. */
function shadeColor(red: number, [lit, gloss]: [number, number], ghost: boolean): string {
  const base = red ? RED : WHITE;
  let r = base[0] * lit + 255 * gloss * 0.85;
  let g = base[1] * lit + 255 * gloss * 0.85;
  let b = base[2] * lit + 255 * gloss * 0.85;
  if (ghost) {
    // Empty part: pale, cool sugar-glass — same form, drained of colour.
    const grey = (r + g + b) / 3;
    r = grey * 0.35 + 150;
    g = grey * 0.35 + 160;
    b = grey * 0.35 + 175;
    return `rgba(${Math.min(255, r) | 0},${Math.min(255, g) | 0},${Math.min(255, b) | 0},0.45)`;
  }
  return `rgb(${Math.min(255, r) | 0},${Math.min(255, g) | 0},${Math.min(255, b) | 0})`;
}
