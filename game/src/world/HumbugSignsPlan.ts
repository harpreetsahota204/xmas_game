import { createPlanContext, blockedAt, facadeRuns, facesStreet, runPoint, type FacadeRun, type LightStrand, type PlanContext } from './BuildingLightsPlan';
import type { GameMap } from './MapData';
import { hash01 } from './MapSpatial';

const THREE_DEG = Math.PI / 180;

/**
 * "HUMBUG" spelled in red C9 bulbs high on a few downtown walls: a local
 * joke for Winnipeggers, lettered like a 1930s marquee sign bolted under
 * the parapet.
 *
 * Each sign is a set of straight bulb strings (LightStrand, no sag) tracing
 * a stroke font, so BuildingLights draws it in its existing bulb cloud and
 * it costs no extra draw calls. One sign is chosen where the chase camera
 * sees it from the spawn; the rest are spread over the district. Every
 * choice is a deterministic hash of the map.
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
/** Spacing (m) past which a farther wall is no longer preferred. */
const SPREAD_CAP = 800;
/** Signs stay this far inside the building extent (m): the edge sinks into haze. */
const EDGE_MARGIN = 220;
/** Building heights a sign may go on (m): lower and it sits on the shop band, higher and it leaves the chase camera's view. */
const MIN_BUILDING_HEIGHT = 13;
const MAX_BUILDING_HEIGHT = 42;
/** Letter grid unit (m): a letter is 4 × 6 units. Larger on wider walls, within these limits. */
const UNIT_MIN = 0.34;
const UNIT_MAX = 0.55;
/** The word may take at most this share of its wall segment. */
const MAX_WALL_SHARE = 0.85;
/** Sign top sits this far under the roof edge (m), clear of the roofline string. */
const TOP_DROP = 0.9;
/** Bulb strings stand this far off the wall (m). */
const WALL_OFFSET = 0.22;
/** Bulb radius (m) and pitch (m) along the strokes. */
const BULB_SIZE = 0.12;
const BULB_PITCH = 0.3;
/**
 * Spawn sign: the whole word must sit in the chase camera's first frame
 * (camera ~6.5 m behind and 2.6 m above the sleigh, 50° vertical FOV tipped
 * ~8° down, 16:9): its top under this elevation (tan) and both ends within
 * this angle of the heading (rad), at most this far away (m).
 */
const CAMERA_BACK = 6.5;
const CAMERA_HEIGHT = 2.6;
const SPAWN_MAX_ELEVATION = Math.tan(THREE_DEG * 13);
const SPAWN_MAX_ANGLE = 0.55;
const SPAWN_MAX_DISTANCE = 360;
/** Sight-line sample spacing (m). */
const SIGHT_STEP = 1.5;
/** Spawn sign must face the camera at least this much (cosine). */
const SPAWN_MIN_FACING = 0.35;
const SALT = 0x4b06;

// =============================================================================
// Stroke font
// =============================================================================

type Stroke = [number, number][];

/** Letters in a 4 × 6 grid (x right, y up), as bulb strokes. */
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
/** Word width in grid units. */
const WORD_UNITS = WORD.length * LETTER_WIDTH + (WORD.length - 1) * LETTER_GAP;

// =============================================================================
// Plan
// =============================================================================

/** One HUMBUG sign. */
export interface HumbugSign {
  building: number;
  /** Word centre on the wall (m). */
  x: number;
  y: number;
  z: number;
  /** Outward wall normal (unit, xz). */
  normal: [number, number];
  /** Letter height (m). */
  letterHeight: number;
  /** True for the sign placed in the first frame's view. */
  spawn: boolean;
  /** The bulb strokes, in world space. */
  strands: LightStrand[];
}

interface Candidate {
  building: number;
  x: number;
  y: number;
  z: number;
  normal: [number, number];
  unit: number;
}

/**
 * The best HUMBUG spot on one building: the widest straight wall segment
 * that holds the word (street-facing unless `anyWall`), or null.
 */
function candidateFor(building: GameMap['buildings'][number], index: number, context: PlanContext, anyWall: boolean, accept: (candidate: Candidate) => boolean = () => true): Candidate | null {
  if (building.footprint.length < 3 || building.height < MIN_BUILDING_HEIGHT || building.height > MAX_BUILDING_HEIGHT) return null;
  let best: Candidate | null = null;
  for (const run of facadeRuns(building.footprint)) {
    if (!anyWall && !facesStreet(run, context)) continue;
    for (let s = 0; s < run.normals.length; s++) {
      const length = run.along[s + 1] - run.along[s];
      const unit = Math.min(UNIT_MAX, (length * MAX_WALL_SHARE) / WORD_UNITS);
      if (unit < UNIT_MIN || (best && unit <= best.unit)) continue;
      const centre = run.along[s] + length / 2;
      if (!clearWall(run, centre, (WORD_UNITS * unit) / 2, context)) continue;
      const [x, z, nx, nz] = runPoint(run, centre, WALL_OFFSET);
      const y = building.height - TOP_DROP - (LETTER_HEIGHT * unit) / 2;
      const candidate: Candidate = { building: index, x, y, z, normal: [nx, nz], unit };
      if (accept(candidate)) best = candidate;
    }
  }
  return best;
}

/** True if nothing is built against the wall over the word's span. */
function clearWall(run: FacadeRun, centre: number, half: number, context: PlanContext): boolean {
  for (let u = centre - half; u <= centre + half; u += 2) if (blockedAt(run, u, context)) return false;
  return !blockedAt(run, centre + half, context);
}

/** The word's bulb strokes for a placed sign. */
function signStrands(candidate: Candidate): LightStrand[] {
  const { unit, normal } = candidate;
  // Letters read left to right for someone facing the wall: their right is (nz, -nx).
  const rx = normal[1];
  const rz = -normal[0];
  const left = -(WORD_UNITS * unit) / 2;
  const bottom = candidate.y - (LETTER_HEIGHT * unit) / 2;
  const strands: LightStrand[] = [];
  [...WORD].forEach((letter, i) => {
    const x0 = left + i * (LETTER_WIDTH + LETTER_GAP) * unit;
    for (const stroke of GLYPHS[letter]) {
      const anchors = stroke.map(([gx, gy]): [number, number, number] => {
        const across = x0 + gx * unit;
        return [candidate.x + rx * across, bottom + gy * unit, candidate.z + rz * across];
      });
      strands.push({
        anchors,
        sags: anchors.slice(1).map(() => 0),
        palette: 'red',
        phase: 0,
        chase: false,
        size: BULB_SIZE,
        tipUp: true,
        pitch: BULB_PITCH,
      });
    }
  });
  return strands;
}

/** Spawn-view score (higher is better), or -Infinity where the first frame would not show the whole word. */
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
  const top = candidate.y + (LETTER_HEIGHT * candidate.unit) / 2;
  if (top - CAMERA_HEIGHT > distance * SPAWN_MAX_ELEVATION) return -Infinity;
  // Both ends of the word inside the frame.
  const half = (WORD_UNITS * candidate.unit) / 2;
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
  const apparent = (WORD_UNITS * candidate.unit) / distance;
  return apparent * 4 + facing - worst;
}

/**
 * True if the spawn camera sees both ends and the middle of the word over
 * every building in between (each sight line is tested against the
 * building heights under it).
 */
function inSight(candidate: Candidate, map: GameMap, context: PlanContext, spawn: readonly [number, number], heading: number): boolean {
  const camX = spawn[0] - Math.sin(heading) * CAMERA_BACK;
  const camZ = spawn[1] + Math.cos(heading) * CAMERA_BACK;
  const half = (WORD_UNITS * candidate.unit) / 2;
  for (const side of [-1, 0, 1]) {
    // Aim at the word's middle height, just in front of the wall.
    const tx = candidate.x + candidate.normal[1] * half * side + candidate.normal[0] * 0.5;
    const tz = candidate.z - candidate.normal[0] * half * side + candidate.normal[1] * 0.5;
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

  // The spawn sign: any wall the first frame sees whole, read over the rooftops.
  const chosen: { candidate: Candidate; spawn: boolean }[] = [];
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
  if (best) chosen.push({ candidate: best, spawn: true });

  while (chosen.length < SIGN_COUNT) {
    let pick: Candidate | null = null;
    let pickScore = -Infinity;
    for (const candidate of all) {
      let spacing = Infinity;
      for (const { candidate: other } of chosen) spacing = Math.min(spacing, Math.hypot(candidate.x - other.x, candidate.z - other.z));
      if (spacing < MIN_SPACING) continue;
      const score = Math.min(spacing, SPREAD_CAP) + 250 * hash01(candidate.building, 0, SALT) + 400 * candidate.unit;
      if (score > pickScore) {
        pick = candidate;
        pickScore = score;
      }
    }
    if (!pick) break;
    chosen.push({ candidate: pick, spawn: false });
  }

  return chosen.map(({ candidate, spawn: isSpawn }) => ({
    building: candidate.building,
    x: candidate.x,
    y: candidate.y,
    z: candidate.z,
    normal: candidate.normal,
    letterHeight: LETTER_HEIGHT * candidate.unit,
    spawn: isSpawn,
    strands: signStrands(candidate),
  }));
}
