import type { NeonLayout, PlacedNeonSign } from '../city/CityLayout';
import { createPlanContext, facadeRuns, facesStreet, runPoint, type FacadeRun, type PlanContext } from './BuildingLightsPlan';
import type { GameMap } from './MapData';
import { hash01, pointInPolygon } from './MapSpatial';

/**
 * Where the rooftop neon signs stand. The word comes from the city pack
 * (`neonSigns` in city.json; Winnipeg's is "HUMBUG", a local joke), built
 * like a 1930s rooftop sign: a dark board on an iron frame, the word in red
 * neon tube letters. Drawing: NeonSigns.ts.
 *
 * Scattered (`auto`) signs stand on a flat roof just behind a straight front
 * wall, facing out over the street. One is chosen where the chase camera
 * sees the whole sign from the spawn; the rest are spread over the
 * district. Every choice is a deterministic hash of the map. Pinned
 * (`placed`) signs stand exactly where the pack says: on the roof of the
 * building there, or on their own posts on open ground.
 *
 * The letters are hand-bent tubes in a 4 × 6 grid ({@link neonStrokes}),
 * covering A–Z, 0–9, space and basic punctuation.
 *
 * Coordinates: local metres, +x east, +z south, y up (as MapData).
 */

// =============================================================================
// Tuning
// =============================================================================

/** Scattered signs in the district when the pack gives no count, the spawn sign included. */
const SIGN_COUNT = 3;
/** Minimum distance between two signs (m). */
const MIN_SPACING = 450;
/** Spacing (m) past which a farther building is no longer preferred. */
const SPREAD_CAP = 800;
/** Signs stay this far inside the building extent (m): the edge sinks into haze. */
const EDGE_MARGIN = 220;
/** Building heights a sign may stand on (m): taller and it leaves the chase camera's view. */
const MIN_BUILDING_HEIGHT = 10;
const MAX_BUILDING_HEIGHT = 36;
/** Letter grid unit (m): a letter is 4 × 6 units. Larger on wider walls, within these limits. */
const UNIT_MIN = 0.3;
const UNIT_MAX = 0.5;
/** The board may take at most this share of its wall segment. */
const MAX_WALL_SHARE = 0.85;
/** Board margin round the word (grid units). */
const BOARD_PAD = 1.4;
/** Legs: clearance from the roof to the board's lower edge (m). */
export const SIGN_LEGS = 0.6;
/** Board set back from the front wall (m), and how much roof its raking stays need behind it (m). */
const SETBACK = 0.8;
export const STAY_DEPTH = 1.4;
/** A pinned sign on open ground stands this high on its posts (m): a billboard, clear of a parked car. */
const GROUND_LEGS = 2.4;
/** A pinned sign's board is at most this wide (m); short words get the full letter unit. */
const PLACED_MAX_WIDTH = 14;

/**
 * Spawn sign: the whole sign must sit in the chase camera's first frame
 * (camera ~6.5 m behind and 2.6 m above the sleigh, 50° vertical FOV tipped
 * ~8° down, 16:9): its top under this elevation and both ends within this
 * angle of the heading (rad), at most this far away (m).
 */
const CAMERA_BACK = 6.5;
const CAMERA_HEIGHT = 2.6;
const SPAWN_MAX_ELEVATION = Math.tan((13 * Math.PI) / 180);
const SPAWN_MAX_ANGLE = 0.55;
const SPAWN_MAX_DISTANCE = 360;
/** Spawn sign must face the camera at least this much (cosine). */
const SPAWN_MIN_FACING = 0.35;
/** Sight-line sample spacing (m). */
const SIGHT_STEP = 1.5;
const SALT = 0x4b06;

// =============================================================================
// Stroke font
// =============================================================================

/** One neon tube: a polyline in letter grid units (x right, y up). */
export type Stroke = [number, number][];

/** A character: its tubes, and how wide it is in grid units (letters are 4). */
interface Glyph {
  width: number;
  strokes: Stroke[];
}

/** The O's rounded box, shared by O, Q and 0. */
const OVAL: Stroke = [[1.4, 0], [2.6, 0], [3.5, 0.25], [4, 1.2], [4, 4.8], [3.5, 5.75], [2.6, 6], [1.4, 6], [0.5, 5.75], [0, 4.8], [0, 1.2], [0.5, 0.25], [1.4, 0]];
/** The P's bowl and stem, shared with R. */
const P_BOWL: Stroke = [[0, 0], [0, 6], [2.8, 6], [3.6, 5.7], [4, 4.9], [4, 3.9], [3.6, 3.1], [2.8, 2.8], [0, 2.8]];
/** The 6's tube; the 9 is the same turned half round. */
const SIX: Stroke = [[3.8, 5.4], [3, 6], [1.4, 6], [0.5, 5.6], [0, 4.4], [0, 1.2], [0.5, 0.25], [1.4, 0], [2.6, 0], [3.5, 0.25], [4, 1.2], [4, 2.2], [3.5, 3.2], [2.6, 3.5], [1.4, 3.5], [0.4, 3], [0, 2.2]];
/** The 2's tube without its foot, shared with the question mark's hook. */
const HOOK: Stroke = [[0, 4.8], [0.5, 5.75], [1.4, 6], [2.6, 6], [3.5, 5.75], [4, 4.8], [3.8, 3.8]];

/** A dot: a short tube, since a point would have no direction to bend a tube along. */
function dot(x: number, y: number): Stroke {
  return [[x, y], [x, y + 0.45]];
}

/** A full-width (4-unit) character. */
function letter(...strokes: Stroke[]): Glyph {
  return { width: 4, strokes };
}

/**
 * The stroke font, bent the way a sign shop bends glass: straight runs and
 * a few chamfers for the curves. H, U, M, B and G are the original HUMBUG
 * letters, unchanged.
 */
const GLYPHS: Readonly<Record<string, Glyph>> = {
  A: letter([[0, 0], [0, 4.6], [0.5, 5.6], [1.4, 6], [2.6, 6], [3.5, 5.6], [4, 4.6], [4, 0]], [[0, 2.8], [4, 2.8]]),
  B: letter(
    [[0, 0], [0, 6], [2.7, 6], [3.5, 5.6], [3.7, 4.6], [3.4, 3.4], [2.6, 3.1], [0, 3.1]],
    [[2.6, 3.1], [3.6, 2.7], [4, 1.9], [3.8, 0.6], [3, 0], [0, 0]],
  ),
  C: letter([[4, 4.8], [3.5, 5.75], [2.6, 6], [1.4, 6], [0.5, 5.75], [0, 4.8], [0, 1.2], [0.5, 0.25], [1.4, 0], [2.6, 0], [3.5, 0.25], [4, 1.2]]),
  D: letter([[0, 0], [0, 6], [2.2, 6], [3.3, 5.6], [4, 4.6], [4, 1.4], [3.3, 0.4], [2.2, 0], [0, 0]]),
  E: letter([[4, 6], [0, 6], [0, 0], [4, 0]], [[0, 3.1], [3, 3.1]]),
  F: letter([[4, 6], [0, 6], [0, 0]], [[0, 3.1], [3, 3.1]]),
  G: letter([[4, 5.1], [3.4, 5.85], [2.5, 6], [1.5, 6], [0.5, 5.75], [0, 4.8], [0, 1.2], [0.5, 0.25], [1.5, 0], [2.6, 0], [3.5, 0.25], [4, 1.2], [4, 2.8], [2.3, 2.8]]),
  H: letter([[0, 0], [0, 6]], [[4, 0], [4, 6]], [[0, 3], [4, 3]]),
  I: { width: 0.6, strokes: [[[0.3, 0], [0.3, 6]]] },
  J: letter([[4, 6], [4, 1.2], [3.5, 0.25], [2.6, 0], [1.4, 0], [0.5, 0.25], [0, 1.2], [0, 1.8]]),
  K: letter([[0, 0], [0, 6]], [[4, 6], [0, 2.4]], [[1.3, 3.4], [4, 0]]),
  L: letter([[0, 6], [0, 0], [4, 0]]),
  M: letter([[0, 0], [0, 6], [2, 2.6], [4, 6], [4, 0]]),
  N: letter([[0, 0], [0, 6], [4, 0], [4, 6]]),
  O: letter(OVAL),
  P: letter(P_BOWL),
  Q: letter(OVAL, [[2.5, 1.5], [4, 0]]),
  R: letter(P_BOWL, [[2.2, 2.8], [4, 0]]),
  S: letter([[4, 4.9], [3.5, 5.75], [2.6, 6], [1.4, 6], [0.5, 5.75], [0, 4.8], [0.3, 3.7], [1.2, 3.2], [2.8, 2.8], [3.7, 2.3], [4, 1.2], [3.5, 0.25], [2.6, 0], [1.4, 0], [0.5, 0.25], [0, 1.1]]),
  T: letter([[0, 6], [4, 6]], [[2, 6], [2, 0]]),
  U: letter([[0, 6], [0, 1.2], [0.5, 0.25], [1.4, 0], [2.6, 0], [3.5, 0.25], [4, 1.2], [4, 6]]),
  V: letter([[0, 6], [2, 0], [4, 6]]),
  W: letter([[0, 6], [0.9, 0], [2, 3.6], [3.1, 0], [4, 6]]),
  X: letter([[0, 0], [4, 6]], [[0, 6], [4, 0]]),
  Y: letter([[0, 6], [2, 3], [4, 6]], [[2, 3], [2, 0]]),
  Z: letter([[0, 6], [4, 6], [0, 0], [4, 0]]),
  '0': letter(OVAL, [[0.7, 1], [3.3, 5]]),
  '1': letter([[0.9, 4.8], [2.2, 6], [2.2, 0]], [[0.9, 0], [3.5, 0]]),
  '2': letter([...HOOK, [0, 0], [4, 0]]),
  '3': letter(
    [[0, 5.4], [0.7, 6], [2.7, 6], [3.5, 5.6], [3.7, 4.6], [3.4, 3.4], [2.6, 3.1], [1.4, 3.1]],
    [[2.6, 3.1], [3.6, 2.7], [4, 1.9], [3.8, 0.6], [3, 0], [0.8, 0], [0, 0.6]],
  ),
  '4': letter([[3, 0], [3, 6], [0, 1.8], [4, 1.8]]),
  '5': letter([[4, 6], [0.4, 6], [0.1, 3.3], [2.6, 3.5], [3.6, 3.1], [4, 2], [3.8, 0.7], [3, 0], [0.8, 0], [0, 0.6]]),
  '6': letter(SIX),
  '7': letter([[0, 6], [4, 6], [1.4, 0]]),
  '8': letter(
    [[2, 3.3], [1, 3.6], [0.35, 4.3], [0.35, 5.3], [1.1, 6], [2.9, 6], [3.65, 5.3], [3.65, 4.3], [3, 3.6], [2, 3.3]],
    [[2, 3.3], [0.8, 2.9], [0, 2], [0, 1], [0.7, 0.15], [1.6, 0], [2.4, 0], [3.3, 0.15], [4, 1], [4, 2], [3.2, 2.9], [2, 3.3]],
  ),
  '9': letter(SIX.map(([x, y]): [number, number] => [4 - x, 6 - y])),
  ' ': { width: 2.4, strokes: [] },
  '.': { width: 0.6, strokes: [dot(0.3, 0)] },
  ',': { width: 0.6, strokes: [[[0.5, 0.5], [0.1, -0.8]]] },
  '!': { width: 0.6, strokes: [[[0.3, 6], [0.3, 1.8]], dot(0.3, 0)] },
  '?': letter([...HOOK, [2, 2.6], [2, 1.6]], dot(2, 0)),
  "'": { width: 0.6, strokes: [[[0.3, 6], [0.3, 4.4]]] },
  '"': { width: 1.6, strokes: [[[0.3, 6], [0.3, 4.4]], [[1.3, 6], [1.3, 4.4]]] },
  '&': letter([[4, 0], [0.9, 4.2], [0.7, 5.2], [1.3, 5.9], [2.3, 5.9], [2.9, 5.2], [2.7, 4.3], [0.4, 2.7], [0, 1.6], [0.3, 0.5], [1.2, 0], [2.4, 0.1], [3.4, 1], [4, 2.2]]),
  ':': { width: 0.6, strokes: [dot(0.3, 3.8), dot(0.3, 0)] },
  '/': { width: 3, strokes: [[[0, 0], [3, 6]]] },
  '#': letter([[1.1, 0.4], [1.5, 5.6]], [[2.5, 0.4], [2.9, 5.6]], [[0.2, 2], [3.8, 2]], [[0.4, 4], [4, 4]]),
  '+': letter([[2, 1], [2, 5]], [[0, 3], [4, 3]]),
  '(': { width: 1.6, strokes: [[[1.6, 6], [0.6, 4.6], [0.2, 3], [0.6, 1.4], [1.6, 0]]] },
  ')': { width: 1.6, strokes: [[[0, 6], [1, 4.6], [1.4, 3], [1, 1.4], [0, 0]]] },
  '-': { width: 3, strokes: [[[0.3, 3], [2.7, 3]]] },
};
const LETTER_HEIGHT = 6;
const LETTER_GAP = 1.6;

/**
 * True when the stroke font can draw every character of `text`.
 *
 * @param text - Upper-case sign text.
 */
export function neonCanDraw(text: string): boolean {
  return [...text].every((char) => char in GLYPHS);
}

/** Width of `text` in grid units: its characters plus the gaps between them. */
function wordUnits(text: string): number {
  const chars = [...text];
  return chars.reduce((sum, char) => sum + GLYPHS[char].width, 0) + (chars.length - 1) * LETTER_GAP;
}

/** Board width in grid units for `text`. */
function boardUnitsWide(text: string): number {
  return wordUnits(text) + 2 * BOARD_PAD;
}
const BOARD_UNITS_H = LETTER_HEIGHT + 2 * BOARD_PAD;

/**
 * The word's tube strokes in sign-local metres: origin at the board centre,
 * x to the right of someone facing the sign, y up.
 *
 * @param text - The sign's word; every character must be drawable ({@link neonCanDraw}).
 * @param unit - Letter grid unit (m).
 * @returns One polyline per tube, left to right.
 */
export function neonStrokes(text: string, unit: number): Stroke[] {
  const left = -(wordUnits(text) * unit) / 2;
  const bottom = -(LETTER_HEIGHT * unit) / 2;
  const strokes: Stroke[] = [];
  let advance = 0;
  for (const char of text) {
    const glyph = GLYPHS[char];
    const x0 = left + advance * unit;
    for (const stroke of glyph.strokes) strokes.push(stroke.map(([gx, gy]) => [x0 + gx * unit, bottom + gy * unit]));
    advance += glyph.width + LETTER_GAP;
  }
  return strokes;
}

// =============================================================================
// Plan
// =============================================================================

/** One neon sign. */
export interface NeonSign {
  /** The word on the board. */
  text: string;
  /** Building whose roof it stands on, or null for a pinned sign on open ground. */
  building: number | null;
  /** Board front-face centre (m): on the roof, set back from the front wall. */
  x: number;
  y: number;
  z: number;
  /** Facing (unit, xz): the front wall's outward normal. */
  normal: [number, number];
  /** Board size (m). */
  width: number;
  height: number;
  /** Height the legs stand on (m): the roof, or 0 on open ground. */
  roof: number;
  /** Letter grid unit (m); letters are 6 units tall. */
  unit: number;
  /** True for the sign placed in the first frame's view. */
  spawn: boolean;
}

type Candidate = Omit<NeonSign, 'spawn' | 'building'> & { building: number };

/**
 * The best spot for `text` on one building: behind the widest straight wall
 * segment (street-facing unless `anyWall`) whose roof holds the sign and
 * its stays, or null.
 */
function candidateFor(
  text: string,
  building: GameMap['buildings'][number],
  index: number,
  context: PlanContext,
  anyWall: boolean,
  accept: (candidate: Candidate) => boolean = () => true,
): Candidate | null {
  if (building.footprint.length < 3 || building.height < MIN_BUILDING_HEIGHT || building.height > MAX_BUILDING_HEIGHT) return null;
  const boardUnitsW = boardUnitsWide(text);
  let best: Candidate | null = null;
  for (const run of facadeRuns(building.footprint)) {
    if (!anyWall && !facesStreet(run, context)) continue;
    for (let s = 0; s < run.normals.length; s++) {
      const length = run.along[s + 1] - run.along[s];
      const unit = Math.min(UNIT_MAX, (length * MAX_WALL_SHARE) / boardUnitsW);
      if (unit < UNIT_MIN || (best && unit <= best.unit)) continue;
      const centre = run.along[s] + length / 2;
      const width = boardUnitsW * unit;
      if (!roofUnder(run, centre, width / 2, building.footprint)) continue;
      const [x, z, nx, nz] = runPoint(run, centre, -SETBACK);
      const height = BOARD_UNITS_H * unit;
      const candidate: Candidate = { text, building: index, x, y: building.height + SIGN_LEGS + height / 2, z, normal: [nx, nz], width, height, roof: building.height, unit };
      if (accept(candidate)) best = candidate;
    }
  }
  return best;
}

/** True if the roof is under both legs and both stays (the footprint holds them). */
function roofUnder(run: FacadeRun, centre: number, half: number, footprint: [number, number][]): boolean {
  for (const du of [-half, 0, half]) {
    for (const depth of [SETBACK, SETBACK + STAY_DEPTH]) {
      const [x, z] = runPoint(run, centre + du, -depth);
      if (!pointInPolygon(x, z, footprint)) return false;
    }
  }
  return true;
}

/** Spawn-view score (higher is better), or -Infinity where the first frame would not show the whole sign. */
function spawnScore(candidate: Candidate, spawn: readonly [number, number], heading: number): number {
  const fx = Math.sin(heading);
  const fz = -Math.cos(heading);
  const camX = spawn[0] - fx * CAMERA_BACK;
  const camZ = spawn[1] - fz * CAMERA_BACK;
  const dx = candidate.x - camX;
  const dz = candidate.z - camZ;
  const distance = Math.hypot(dx, dz);
  if (distance > SPAWN_MAX_DISTANCE) return -Infinity;
  const facing = -(candidate.normal[0] * dx + candidate.normal[1] * dz) / distance;
  if (facing < SPAWN_MIN_FACING) return -Infinity;
  const top = candidate.y + candidate.height / 2;
  if (top - CAMERA_HEIGHT > distance * SPAWN_MAX_ELEVATION) return -Infinity;
  // Both ends of the board inside the frame.
  const half = candidate.width / 2;
  let worst = 0;
  for (const side of [-1, 1]) {
    const ex = dx + candidate.normal[1] * half * side;
    const ez = dz - candidate.normal[0] * half * side;
    const ahead = ex * fx + ez * fz;
    if (ahead <= 0) return -Infinity;
    worst = Math.max(worst, Math.abs(Math.atan2(ex * -fz + ez * fx, ahead)));
  }
  if (worst > SPAWN_MAX_ANGLE) return -Infinity;
  // Big on screen, square on, near the middle of the frame.
  return (candidate.width / distance) * 4 + facing - worst;
}

/**
 * True if the spawn camera sees both ends and the middle of the board over
 * every building in between (each sight line is tested against the
 * building heights under it).
 */
function inSight(candidate: Candidate, map: GameMap, context: PlanContext, spawn: readonly [number, number], heading: number): boolean {
  const camX = spawn[0] - Math.sin(heading) * CAMERA_BACK;
  const camZ = spawn[1] + Math.cos(heading) * CAMERA_BACK;
  const half = candidate.width / 2;
  for (const side of [-1, 0, 1]) {
    const tx = candidate.x + candidate.normal[1] * half * side;
    const tz = candidate.z - candidate.normal[0] * half * side;
    const steps = Math.ceil(Math.hypot(tx - camX, tz - camZ) / SIGHT_STEP);
    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      const y = CAMERA_HEIGHT + (candidate.y - CAMERA_HEIGHT) * t;
      let hidden = false;
      context.buildings.forEachHit(camX + (tx - camX) * t, camZ + (tz - camZ) * t, 0, (id) => {
        if (id !== candidate.building && map.buildings[id].height > y) hidden = true;
      });
      if (hidden) return false;
    }
  }
  return true;
}

/** Scatters `count` signs reading `text`: the spawn sign first, the rest spread over the district. */
function scatterSigns(text: string, count: number, map: GameMap, context: PlanContext, skip: ReadonlySet<number>): NeonSign[] {
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const building of map.buildings) {
    for (const [x, z] of building.footprint) {
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minZ = Math.min(minZ, z);
      maxZ = Math.max(maxZ, z);
    }
  }
  const inCore = (candidate: Candidate): boolean =>
    candidate.x > minX + EDGE_MARGIN && candidate.x < maxX - EDGE_MARGIN && candidate.z > minZ + EDGE_MARGIN && candidate.z < maxZ - EDGE_MARGIN;
  const all: Candidate[] = [];
  map.buildings.forEach((building, index) => {
    if (skip.has(index)) return;
    const candidate = candidateFor(text, building, index, context, false);
    if (candidate && inCore(candidate)) all.push(candidate);
  });

  // The spawn sign: on any wall the first frame sees whole, read over the rooftops.
  const chosen: NeonSign[] = [];
  const { spawn, spawnHeading } = map.meta;
  const inView = (candidate: Candidate): boolean => spawnScore(candidate, spawn, spawnHeading) > -Infinity;
  let best: Candidate | null = null;
  let bestScore = -Infinity;
  if (count > 0) {
    map.buildings.forEach((building, index) => {
      if (skip.has(index)) return;
      const candidate = candidateFor(text, building, index, context, true, inView);
      if (!candidate) return;
      const score = spawnScore(candidate, spawn, spawnHeading);
      if (score > bestScore && inSight(candidate, map, context, spawn, spawnHeading)) {
        best = candidate;
        bestScore = score;
      }
    });
  }
  if (best) chosen.push({ ...(best as Candidate), spawn: true });

  while (chosen.length < count) {
    let pick: Candidate | null = null;
    let pickScore = -Infinity;
    for (const candidate of all) {
      let spacing = Infinity;
      for (const other of chosen) spacing = Math.min(spacing, Math.hypot(candidate.x - other.x, candidate.z - other.z));
      if (spacing < MIN_SPACING) continue;
      const score = Math.min(spacing, SPREAD_CAP) + 250 * hash01(candidate.building, 0, SALT) + 400 * candidate.unit;
      if (score > pickScore) {
        pick = candidate;
        pickScore = score;
      }
    }
    if (!pick) break;
    chosen.push({ ...pick, spawn: false });
  }
  return chosen;
}

/** Outward normal (unit, xz) of the footprint wall nearest (x, z). */
function nearestWallNormal(footprint: [number, number][], x: number, z: number): [number, number] {
  let best: [number, number] = [0, -1];
  let bestDistance = Infinity;
  for (let i = 0; i < footprint.length; i++) {
    const [ax, az] = footprint[i];
    const [bx, bz] = footprint[(i + 1) % footprint.length];
    const dx = bx - ax;
    const dz = bz - az;
    const length = Math.hypot(dx, dz);
    if (length < 1e-6) continue;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (length * length)));
    const distance = Math.hypot(ax + t * dx - x, az + t * dz - z);
    if (distance >= bestDistance) continue;
    bestDistance = distance;
    // Either perpendicular; keep the one that steps off the footprint (winding varies by building).
    const nx = -dz / length;
    const nz = dx / length;
    const outside = !pointInPolygon(ax + dx / 2 + nx * 0.5, az + dz / 2 + nz * 0.5, footprint);
    best = outside ? [nx, nz] : [-nx, -nz];
  }
  return best;
}

/**
 * Stands one pinned sign: on the roof of the (non-skipped) building under
 * it, else on its own posts. It faces the pack's heading, else out of the
 * nearest wall (on a roof) or towards the nearest road, else the spawn.
 */
function pinSign(placed: PlacedNeonSign, map: GameMap, context: PlanContext, skip: ReadonlySet<number>): NeonSign {
  const { text, x, z } = placed;
  let building: number | null = null;
  context.buildings.forEachHit(x, z, 0, (id) => {
    if (building === null && !skip.has(id) && map.buildings[id].footprint.length >= 3 && pointInPolygon(x, z, map.buildings[id].footprint)) building = id;
  });
  const footprint = building === null ? null : map.buildings[building].footprint;
  let normal = placed.normal;
  if (!normal && footprint) normal = nearestWallNormal(footprint, x, z);
  if (!normal) {
    const { distance } = context.roads.nearest(x, z, context.nearest);
    const dx = context.nearest[0] - x;
    const dz = context.nearest[1] - z;
    const reach = Math.hypot(dx, dz);
    if (Number.isFinite(distance) && reach > 0.5) normal = [dx / reach, dz / reach];
  }
  if (!normal) {
    const [sx, sz] = map.meta.spawn;
    const reach = Math.hypot(sx - x, sz - z);
    normal = reach > 0.5 ? [(sx - x) / reach, (sz - z) / reach] : [0, -1];
  }
  const boardUnitsW = boardUnitsWide(text);
  const unit = Math.min(UNIT_MAX, PLACED_MAX_WIDTH / boardUnitsW);
  const height = BOARD_UNITS_H * unit;
  const roof = building === null ? 0 : map.buildings[building].height;
  const legs = building === null ? GROUND_LEGS : SIGN_LEGS;
  return { text, building, x, y: roof + legs + height / 2, z, normal, width: boardUnitsW * unit, height, roof, unit, spawn: false };
}

/**
 * Plans the city's neon signs.
 *
 * @param map - The processed OSM slice (spawn and heading from its meta).
 * @param neon - The pack's signs: the word to scatter (and how many), plus any pinned ones.
 * @param skip - Buildings that must keep their own look (landmarks, cottages, shop chains).
 * @returns The signs: scattered ones first (spawn sign leading), then pinned ones.
 */
export function planNeonSigns(map: GameMap, neon: NeonLayout, skip: ReadonlySet<number> = new Set()): NeonSign[] {
  const context = createPlanContext(map);
  const signs = neon.autoText === null ? [] : scatterSigns(neon.autoText, neon.autoCount ?? SIGN_COUNT, map, context, skip);
  for (const placed of neon.placed) signs.push(pinSign(placed, map, context, skip));
  return signs;
}
