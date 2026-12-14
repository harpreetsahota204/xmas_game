import { createPlanContext, facadeRuns, facesStreet, runPoint, type FacadeRun, type PlanContext } from './BuildingLightsPlan';
import type { GameMap } from './MapData';
import { hash01, pointInPolygon } from './MapSpatial';

/**
 * Where the "HUMBUG" rooftop neon signs stand: a local joke for
 * Winnipeggers, built like a 1930s rooftop sign (a dark board on an iron
 * frame, the word in red neon tube letters). Drawing: HumbugSigns.ts.
 *
 * Each sign stands on a flat roof just behind a straight front wall, facing
 * out over the street. One is chosen where the chase camera sees the whole
 * sign from the spawn; the rest are spread over the district. Every choice
 * is a deterministic hash of the map.
 *
 * Coordinates: local metres, +x east, +z south, y up (as MapData).
 */

// =============================================================================
// Tuning
// =============================================================================

/** Signs in the district, the spawn sign included. */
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

/** Letters in a 4 × 6 grid, as neon tube strokes. */
const GLYPHS: Record<string, Stroke[]> = {
  H: [
    [[0, 0], [0, 6]],
    [[4, 0], [4, 6]],
    [[0, 3], [4, 3]],
  ],
  U: [[[0, 6], [0, 1.2], [0.5, 0.25], [1.4, 0], [2.6, 0], [3.5, 0.25], [4, 1.2], [4, 6]]],
  M: [[[0, 0], [0, 6], [2, 2.6], [4, 6], [4, 0]]],
  B: [
    [[0, 0], [0, 6], [2.7, 6], [3.5, 5.6], [3.7, 4.6], [3.4, 3.4], [2.6, 3.1], [0, 3.1]],
    [[2.6, 3.1], [3.6, 2.7], [4, 1.9], [3.8, 0.6], [3, 0], [0, 0]],
  ],
  G: [[[4, 5.1], [3.4, 5.85], [2.5, 6], [1.5, 6], [0.5, 5.75], [0, 4.8], [0, 1.2], [0.5, 0.25], [1.5, 0], [2.6, 0], [3.5, 0.25], [4, 1.2], [4, 2.8], [2.3, 2.8]]],
};
const WORD = 'HUMBUG';
const LETTER_WIDTH = 4;
const LETTER_HEIGHT = 6;
const LETTER_GAP = 1.6;
/** Word size in grid units. */
const WORD_UNITS = WORD.length * LETTER_WIDTH + (WORD.length - 1) * LETTER_GAP;
const BOARD_UNITS_W = WORD_UNITS + 2 * BOARD_PAD;
const BOARD_UNITS_H = LETTER_HEIGHT + 2 * BOARD_PAD;

/**
 * The word's tube strokes in sign-local metres: origin at the board centre,
 * x to the right of someone facing the sign, y up.
 */
export function humbugStrokes(unit: number): Stroke[] {
  const left = -(WORD_UNITS * unit) / 2;
  const bottom = -(LETTER_HEIGHT * unit) / 2;
  const strokes: Stroke[] = [];
  [...WORD].forEach((letter, i) => {
    const x0 = left + i * (LETTER_WIDTH + LETTER_GAP) * unit;
    for (const stroke of GLYPHS[letter]) strokes.push(stroke.map(([gx, gy]) => [x0 + gx * unit, bottom + gy * unit]));
  });
  return strokes;
}

// =============================================================================
// Plan
// =============================================================================

/** One HUMBUG rooftop sign. */
export interface HumbugSign {
  building: number;
  /** Board front-face centre (m): on the roof, set back from the front wall. */
  x: number;
  y: number;
  z: number;
  /** Facing (unit, xz): the front wall's outward normal. */
  normal: [number, number];
  /** Board size (m). */
  width: number;
  height: number;
  /** Roof height the legs stand on (m). */
  roof: number;
  /** Letter grid unit (m); letters are 6 units tall. */
  unit: number;
  /** True for the sign placed in the first frame's view. */
  spawn: boolean;
}

type Candidate = Omit<HumbugSign, 'spawn'>;

/**
 * The best HUMBUG spot on one building: behind the widest straight wall
 * segment (street-facing unless `anyWall`) whose roof holds the sign and
 * its stays, or null.
 */
function candidateFor(
  building: GameMap['buildings'][number],
  index: number,
  context: PlanContext,
  anyWall: boolean,
  accept: (candidate: Candidate) => boolean = () => true,
): Candidate | null {
  if (building.footprint.length < 3 || building.height < MIN_BUILDING_HEIGHT || building.height > MAX_BUILDING_HEIGHT) return null;
  let best: Candidate | null = null;
  for (const run of facadeRuns(building.footprint)) {
    if (!anyWall && !facesStreet(run, context)) continue;
    for (let s = 0; s < run.normals.length; s++) {
      const length = run.along[s + 1] - run.along[s];
      const unit = Math.min(UNIT_MAX, (length * MAX_WALL_SHARE) / BOARD_UNITS_W);
      if (unit < UNIT_MIN || (best && unit <= best.unit)) continue;
      const centre = run.along[s] + length / 2;
      const width = BOARD_UNITS_W * unit;
      if (!roofUnder(run, centre, width / 2, building.footprint)) continue;
      const [x, z, nx, nz] = runPoint(run, centre, -SETBACK);
      const height = BOARD_UNITS_H * unit;
      const candidate: Candidate = { building: index, x, y: building.height + SIGN_LEGS + height / 2, z, normal: [nx, nz], width, height, roof: building.height, unit };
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

/**
 * Plans the HUMBUG signs.
 *
 * @param map - The processed OSM slice (spawn and heading from its meta).
 * @param skip - Buildings that must keep their own look (landmarks, cottages, clinics).
 * @returns The signs, spawn sign first.
 */
export function planHumbugSigns(map: GameMap, skip: ReadonlySet<number> = new Set()): HumbugSign[] {
  const context = createPlanContext(map);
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
    const candidate = candidateFor(building, index, context, false);
    if (candidate && inCore(candidate)) all.push(candidate);
  });

  // The spawn sign: on any wall the first frame sees whole, read over the rooftops.
  const chosen: HumbugSign[] = [];
  const { spawn, spawnHeading } = map.meta;
  const inView = (candidate: Candidate): boolean => spawnScore(candidate, spawn, spawnHeading) > -Infinity;
  let best: Candidate | null = null;
  let bestScore = -Infinity;
  map.buildings.forEach((building, index) => {
    if (skip.has(index)) return;
    const candidate = candidateFor(building, index, context, true, inView);
    if (!candidate) return;
    const score = spawnScore(candidate, spawn, spawnHeading);
    if (score > bestScore && inSight(candidate, map, context, spawn, spawnHeading)) {
      best = candidate;
      bestScore = score;
    }
  });
  if (best) chosen.push({ ...(best as Candidate), spawn: true });

  while (chosen.length < SIGN_COUNT) {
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
