/**
 * The Christmas Spirit meter, painted as a realistic candy cane on a canvas
 * (playtest round 4: "more like a real candy cane").
 *
 * The cane is a tube along a centreline (a straight shaft that curls up and
 * over into the crook). It is painted as many thin lanes running along the
 * tube: each lane's colour comes from a stripe function of arc length plus a
 * lane-dependent offset — so the stripes spiral and follow the hook's curve —
 * and each lane is shaded by its position across the tube (cylindrical
 * light, a glossy highlight band, darker edges). A warm-black ink outline
 * ties it to the cartoon style.
 *
 * Two images are painted once: the full cane, and a pale "sugar-glass" ghost
 * for the empty part. Each update composites the ghost, then the full cane
 * masked to the filled length (a dashed stroke along the same centreline),
 * so the meter fills from the bottom of the cane toward the crook. Repaints
 * only happen when the level changes noticeably.
 *
 * Owned by Hud.
 */

/** Logical canvas size (CSS px at 1x); the meter scales with CSS width. */
const WIDTH = 240;
const HEIGHT = 66;
/** Tube radius and ink outline width (logical px). */
const RADIUS = 8.5;
const INK = 2.6;
/** Number of lanes across the tube (more = smoother shading). */
const LANES = 19;
/** Stripe period along the cane (logical px) and spiral twist per px across. */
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

export class CandyCane {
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
    if (!context) throw new Error('CandyCane: 2D canvas unavailable.');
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

  /** Matches the canvas buffers to CSS size × DPR; repaints the cane images if so. */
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
    this.paintCane(this.full, false);
    this.paintCane(this.ghost, true);
    return true;
  }

  /** Ghost underneath, then the full cane masked to the filled arc length. */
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
    // Round caps keep the cane's rounded ends in the filled image (butt caps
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
   * Paints the whole cane: ink outline, then the shaded striped tube lane by
   * lane. The ghost variant is the same tube washed toward pale sugar-glass.
   */
  private paintCane(target: HTMLCanvasElement, ghost: boolean): void {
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

    // Sugar base with round caps, so both ends of the cane are rounded and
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
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  /** Traces the centreline as a path (logical px). */
  private traceCentreline(ctx: CanvasRenderingContext2D): void {
    ctx.beginPath();
    this.samples.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
  }
}

/**
 * Samples the cane's centreline: a straight shaft along the bottom, then the
 * crook — a semicircle rising up and over to the right — and a short drop.
 */
function sampleCentreline(): Sample[] {
  const shaftStart = { x: 14, y: 48 };
  const shaftEnd = { x: 178, y: 48 };
  const hookRadius = 20;
  const hookCentre = { x: shaftEnd.x + hookRadius, y: shaftEnd.y };
  const dropLength = 12;

  const points: { x: number; y: number }[] = [];
  const add = (x: number, y: number): void => {
    points.push({ x, y });
  };
  const shaftSteps = Math.ceil((shaftEnd.x - shaftStart.x) * SAMPLES_PER_PX);
  for (let i = 0; i <= shaftSteps; i++) add(shaftStart.x + ((shaftEnd.x - shaftStart.x) * i) / shaftSteps, shaftStart.y);
  // Crook: from angle π (left of centre) over the top to 0 (right of centre).
  const hookSteps = Math.ceil(Math.PI * hookRadius * SAMPLES_PER_PX);
  for (let i = 1; i <= hookSteps; i++) {
    const angle = Math.PI - (Math.PI * i) / hookSteps;
    add(hookCentre.x + Math.cos(angle) * hookRadius, hookCentre.y - Math.sin(angle) * hookRadius);
  }
  const dropSteps = Math.ceil(dropLength * SAMPLES_PER_PX);
  const end = points[points.length - 1];
  for (let i = 1; i <= dropSteps; i++) add(end.x, end.y + (dropLength * i) / dropSteps);

  // Arc length and left-hand normals (pointing to the tube's "top" side).
  const samples: Sample[] = [];
  let s = 0;
  points.forEach((p, i) => {
    const prev = points[Math.max(0, i - 1)];
    const next = points[Math.min(points.length - 1, i + 1)];
    const tx = next.x - prev.x;
    const ty = next.y - prev.y;
    const len = Math.hypot(tx, ty) || 1;
    if (i > 0) s += Math.hypot(p.x - prev.x, p.y - prev.y);
    samples.push({ x: p.x, y: p.y, nx: ty / len, ny: -tx / len, s });
  });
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
