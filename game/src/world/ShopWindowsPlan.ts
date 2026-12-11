import { FacadeStyle } from '../render/ToonMaterials';
import {
  blockedAt,
  createPlanContext,
  facadeLayout,
  facadeRuns,
  facesStreet,
  runCells,
  runPoint,
  shopGlassTop,
  shopHasDoor,
  shopIsLit,
  type FacadeRun,
} from './BuildingLightsPlan';
import type { GameMap } from './MapData';
import { buildingSeed, buildingSeed2, buildingStyle } from './WorldBuilder';

/**
 * Where the interior-mapped shop windows go (pure placement; ShopWindows.ts
 * draws them with three-fenestra).
 *
 * The storefronts are painted by the façade shader, so each pane here is laid
 * exactly over a painted sheet of shop glass, using the same CPU port of the
 * façade layout the building lights use (BuildingLightsPlan): bay grid, glass
 * box, centre mullion and recessed door. The painted ink frame, bulkhead and
 * door (with the transom light over it) stay visible around the pane.
 *
 * Every painted shop storey gets them (warehouse/commercial façades with a
 * street-level storefront, one-storey blocks and the shop floors under taller
 * blocks alike), on walls facing a street, never against a neighbouring building. Houses, sheds, landmarks and
 * cottages are left alone.
 *
 * Coordinates: local metres, +x east, +z south, y up (as MapData).
 */

// =============================================================================
// Tuning (real-world reasoning for every number)
// =============================================================================

/** Bulkhead (kick plate) height under the glass (m; shader: gBot). */
const GLASS_BOTTOM = 0.55;
/**
 * Centre mullion half-width (m; shader: bars). The pane runs the full glass
 * height over the painted transom bar: below it, the painted transom light
 * read as a flat glowing band capping a deep room.
 */
const BAR_HALF_WIDTH = 0.05;
/** Centre mullion on fronts whose glass half-width reaches this (m; shader: step(1.3, ghw)). */
const MULLION_MIN_HALF_WIDTH = 1.3;
/** Recessed door half-width plus its ink line (m; shader: 0.55 + 0.08). */
const DOOR_CLEAR = 0.63;
/** Panes narrower than this (m) are slivers beside a door: left painted. */
const MIN_PANE_WIDTH = 0.5;
/**
 * Plate glass wider than this (m) is drawn as several butt-joined panes, each
 * its own display: one room box stretched over a 7 m sheet smears the square
 * atlas cell 3-4x, while the side walls of neighbouring boxes read as
 * partitions between window displays.
 */
const MAX_PANE_WIDTH = 3.2;
/** Pane stand-off from the wall (m): clear of z-fighting, far too thin to read as a step. */
const PANE_OFFSET = 0.02;
/** A façade run must be this long (m): shorter ones are curved-corner slivers. */
const MIN_RUN_LENGTH = 3;

/**
 * Hash-seed contract of three-fenestra 0.3 (`imHash` seeds): the back-atlas
 * cell pick and the lit/unlit roll. The planner picks each shop's window id so
 * the GPU's rolls land where we want them (see {@link pickWindowId}).
 */
const CELL_SEED = 0;
const LIT_SEED = 3.71;
/** Library lit ratio the window ids are chosen against (any value works; ids are searched). */
export const SHOP_LIT_RATIO = 0.5;
/** Keep a hash this far from any threshold so GPU float rounding can't flip it. */
const HASH_MARGIN = 0.04;
/** Neighbouring displays along a run never repeat an interior within this many picks. */
const REPEAT_WINDOW = 3;

// =============================================================================
// Public types
// =============================================================================

/** One interior-mapped pane of shop glass. */
export interface ShopPane {
  /** Pane centre (m), stood just off the wall. */
  x: number;
  y: number;
  z: number;
  /** Rotation about +Y so the pane's +Z faces out of the wall: (sin yaw, cos yaw) is the wall normal. */
  yaw: number;
  /** Pane size (m). */
  width: number;
  height: number;
  /** Index of the building in `map.buildings` (the window id's x may be an alias of it). */
  building: number;
  /** three-fenestra window id: shared by the panes of one shopfront, so both show the same shop. */
  id: [number, number, number];
  /** The shop is lit (matches the façade shader's painted transom light). */
  lit: boolean;
  /** Back-atlas cell the GPU will pick for this id (0..cells-1; in the clinic atlas for clinic panes). */
  cell: number;
  /** An Academy Optical clinic pane (drawn with the clinic atlas). */
  clinic: boolean;
}

/** Options for {@link planShopWindows}. */
export interface ShopWindowsOptions {
  /** Building indices drawn by someone else (landmarks, cottages): never given windows. */
  skip?: ReadonlySet<number>;
  /** Back-atlas cell count (default 16: a 4×4 atlas). */
  cells?: number;
  /**
   * Storefront bays (see {@link storefrontKey}) that are Academy Optical
   * clinics: their panes are flagged `clinic`, always lit, and drawn with
   * the clinic's own atlas of {@link clinicCells} rooms.
   */
  clinicBays?: ReadonlySet<string>;
  /** Clinic atlas cell count (default 4: a 4×1 atlas). */
  clinicCells?: number;
}

/**
 * One painted storefront bay on a street-facing wall: where its glass is and
 * which parts of it can take an interior-mapped pane.
 */
export interface Storefront {
  building: number;
  /** Façade run index within the building (facadeRuns order) and the run itself. */
  runIndex: number;
  run: FacadeRun;
  /** Bay index along the run. */
  bay: number;
  /** Bay centre (m along the run) and bay width (m). */
  centre: number;
  bayWidth: number;
  /** Painted glass half-width (m; shader: ghw). */
  halfWidth: number;
  /** Storefront storey height and glass top (m above ground). */
  groundHeight: number;
  glassTop: number;
  /** Building height (m) and whether there are storeys above the shop. */
  height: number;
  upperFloors: number;
  /** Façade style (warehouse brick or commercial stone). */
  style: FacadeStyle;
  /** The shader paints this bay lit. */
  lit: boolean;
  /** The bay has a recessed door. */
  door: boolean;
  /** Pane spans `[u0, u1]` (m along the run) that lie flat on one wall segment, clear of neighbours. */
  spans: [number, number][];
}

/** Key of a storefront bay, shared by the clinic plan and the window plan. */
export function storefrontKey(building: number, runIndex: number, bay: number): string {
  return `${building}:${runIndex}:${bay}`;
}

// =============================================================================
// three-fenestra hash port
// =============================================================================

const f32 = Math.fround;

/** GLSL `fract` in float32. */
function fract32(x: number): number {
  return f32(x - Math.floor(x));
}

/**
 * Float32 port of three-fenestra's `imHash(vec3 p, float seed)`, so the CPU
 * knows which atlas cell and lit state the GPU will derive from a window id.
 * Rounds after every operation, as written; see {@link stableHash} for why
 * that alone does not predict the GPU.
 */
export function imHash(p: readonly [number, number, number], seed: number): number {
  return hashWith(p, seed, false, false);
}

/**
 * One way a GLSL compiler may evaluate `imHash`: `fold` pre-adds the
 * `vec3(0.1, 0.2, 0.3) + seed` constants, `fused` turns `p * k + c` into a
 * single-rounding fma. Metal (via ANGLE) does both for most ids.
 */
function hashWith(p: readonly [number, number, number], seed: number, fold: boolean, fused: boolean): number {
  const k = f32(0.3183099);
  // p = fract(p * 0.3183099 + vec3(0.1, 0.2, 0.3) + seed); p *= 17.0;
  const q = [0.1, 0.2, 0.3].map((offset, i) => {
    const c = fold ? f32(f32(offset) + f32(seed)) : f32(offset);
    let x = fused ? f32(p[i] * k + c) : f32(f32(f32(p[i]) * k) + c);
    if (!fold) x = f32(x + f32(seed));
    return f32(fract32(x) * 17);
  });
  const sum = f32(f32(q[0] + q[1]) + q[2]);
  return fract32(f32(f32(f32(q[0] * q[1]) * q[2]) * sum));
}

/**
 * Clinic atlas cells in the order a clinic's displays show them (atlas order:
 * exam room, frame showroom, exam room 2, dispensary): the frame wall first,
 * because it reads as "optician" from the street.
 */
const CLINIC_ROOM_ORDER = [1, 0, 3, 2];

/** Window id aliases tried per pane: 4 for x (building + k * stride) times 4 for y (bay + k * stride). */
const ID_ALIASES = 16;
const X_ALIAS_STRIDE = 4096;
const Y_ALIAS_STRIDE = 16384;

/** Largest spread between the evaluation orders for a hash still called stable. */
const STABLE_SPREAD = 0.002;

/**
 * The hash of `p`, or `null` when it depends on how the GPU compiles it.
 *
 * The hash multiplies values up to ~17 four times, so a one-ULP difference in
 * the first step (fma or constant folding) can move the result anywhere in
 * [0, 1). Measured on Metal: the plain float32 port matches the GPU for only
 * ~35% of ids. Ids whose four evaluation orders agree match it ~99% of the
 * time, so window ids are only picked from those.
 */
export function stableHash(p: readonly [number, number, number], seed: number): number | null {
  const values = [hashWith(p, seed, false, false), hashWith(p, seed, false, true), hashWith(p, seed, true, false), hashWith(p, seed, true, true)];
  return Math.max(...values) - Math.min(...values) < STABLE_SPREAD ? values[0] : null;
}

/**
 * Picks a window id whose GPU rolls give the wanted lit state and an atlas
 * cell not used by the previous shops on the run, keeping every roll clear
 * of its threshold. Ids are small integers (building, bay, attempt) so
 * float32 keeps plenty of fractional precision in the hash.
 *
 * Only ids with a {@link stableHash} for both rolls are used, so the GPU
 * agrees with the plan for nearly every pane; a rare miss shows another room
 * of the same atlas, which is why the clinics get an atlas of their own
 * instead of a reserved cell range.
 *
 * @returns The id and its atlas cell.
 */
export function pickWindowId(building: number, bay: number, lit: boolean, cells: number, avoid: readonly number[]): { id: [number, number, number]; cell: number } {
  let fallback: { id: [number, number, number]; cell: number } | null = null;
  // A hash component that rounds differently under fma stays unstable for every
  // attempt, so x and y also step through aliases of the building and bay.
  for (let n = 0; n < ID_ALIASES * 256; n++) {
    const alias = n >> 8;
    const id: [number, number, number] = [building + X_ALIAS_STRIDE * (alias & 3), bay + Y_ALIAS_STRIDE * (alias >> 2), n & 255];
    const hLit = stableHash(id, LIT_SEED);
    const hCell = stableHash(id, CELL_SEED);
    if (hLit === null || hCell === null) continue;
    if (Math.abs(hLit - SHOP_LIT_RATIO) < HASH_MARGIN || hLit < HASH_MARGIN || hLit > 1 - HASH_MARGIN) continue;
    if (hLit < SHOP_LIT_RATIO !== lit) continue;
    const scaled = hCell * cells;
    const edge = scaled - Math.floor(scaled);
    if (edge < HASH_MARGIN || edge > 1 - HASH_MARGIN) continue;
    const cell = Math.floor(scaled);
    fallback ??= { id, cell };
    if (!avoid.includes(cell)) return { id, cell };
  }
  // The search always finds a stable lit/unlit match in practice; a repeat cell is the only compromise.
  return fallback ?? { id: [building, bay, 0], cell: Math.floor(imHash([building, bay, 0], CELL_SEED) * cells) };
}

// =============================================================================
// Placement
// =============================================================================

/**
 * True if the façade shader paints a shop storey at street level: any
 * commercial or warehouse façade with a storefront, whatever sits above it
 * (playtest: "I only see the inside of one building … I want this all over").
 */
export function hasStorefront(style: FacadeStyle, groundHeight: number): boolean {
  return (style === FacadeStyle.Commercial || style === FacadeStyle.Warehouse) && groundHeight > 0;
}

/**
 * Pane spans `[u0, u1]` (m along the run) of one storefront bay: either side
 * of a recessed door or centre mullion, else the whole sheet of glass.
 *
 * @param centre - Bay centre (m along the run).
 * @param halfWidth - Painted glass half-width (shader: ghw).
 * @param door - The bay has a recessed door.
 */
export function bayPaneSpans(centre: number, halfWidth: number, door: boolean): [number, number][] {
  const inner = door ? DOOR_CLEAR : halfWidth >= MULLION_MIN_HALF_WIDTH ? BAR_HALF_WIDTH : -1;
  if (inner < 0) return [[centre - halfWidth, centre + halfWidth]];
  if (halfWidth - inner < MIN_PANE_WIDTH) return [];
  return [
    [centre - halfWidth, centre - inner],
    [centre + inner, centre + halfWidth],
  ];
}

/** Index of the run segment containing `u`. */
export function segmentAt(run: FacadeRun, u: number): number {
  let i = 0;
  while (i < run.normals.length - 1 && u > run.along[i + 1]) i++;
  return i;
}

/**
 * Lists every painted storefront bay on a street-facing wall, in building,
 * run and bay order, with the parts of its glass that can take a pane.
 *
 * @param map - The processed OSM slice.
 * @param skip - Building indices drawn by someone else (landmarks, cottages).
 */
export function planStorefronts(map: GameMap, skip: ReadonlySet<number> = new Set()): Storefront[] {
  const context = createPlanContext(map);
  const storefronts: Storefront[] = [];
  map.buildings.forEach((building, index) => {
    if (skip.has(index) || building.footprint.length < 3) return;
    const seed = buildingSeed(index);
    const style = buildingStyle(building, buildingSeed2(seed));
    const layout = facadeLayout(building.height, seed, style);
    if (!hasStorefront(style, layout.groundHeight)) return;
    // Shader: piers 0.45 m (brick) / 0.3 m (stone) either side, glass at least 0.6 m half-width.
    const pier = style === FacadeStyle.Warehouse ? 0.45 : 0.3;
    const glassTop = shopGlassTop(layout.groundHeight);
    facadeRuns(building.footprint).forEach((run, runIndex) => {
      if (run.length < MIN_RUN_LENGTH || !facesStreet(run, context)) return;
      const bays = runCells(layout, run.length);
      const halfWidth = Math.max(bays.width * 0.5 - pier, 0.6);
      for (let bay = 0; bay < bays.count; bay++) {
        const centre = (bay + 0.5) * bays.width;
        const door = shopHasDoor(layout, bay, run.length);
        const spans = bayPaneSpans(centre, halfWidth, door).filter(([u0, u1]) => {
          // A pane must lie flat on one wall segment and clear of any neighbour.
          if (u0 < 0 || u1 > run.length || segmentAt(run, u0 + 1e-3) !== segmentAt(run, u1 - 1e-3)) return false;
          return !blockedAt(run, u0 + 0.05, context) && !blockedAt(run, u1 - 0.05, context);
        });
        storefronts.push({
          building: index,
          runIndex,
          run,
          bay,
          centre,
          bayWidth: bays.width,
          halfWidth,
          groundHeight: layout.groundHeight,
          glassTop,
          height: building.height,
          upperFloors: layout.upperFloors,
          style,
          lit: shopIsLit(layout, bay, run.length),
          door,
          spans,
        });
      }
    });
  });
  return storefronts;
}

/**
 * Plans every interior-mapped shop pane in the district.
 *
 * @param map - The processed OSM slice.
 * @param options - Buildings to leave alone, the atlas size and the clinic bays.
 * @param storefronts - {@link planStorefronts} output, if the caller already has it.
 * @returns Panes in world coordinates, grouped by building and run.
 */
export function planShopWindows(map: GameMap, options: ShopWindowsOptions = {}, storefronts?: readonly Storefront[]): ShopPane[] {
  const cells = options.cells ?? 16;
  const clinicBays = options.clinicBays ?? new Set<string>();
  const clinicCells = options.clinicCells ?? 4;
  const panes: ShopPane[] = [];
  // Recent shop picks on this run, and how many clinic displays it has had.
  let recent: number[] = [];
  let clinicDisplays = 0;
  let lastRun = '';
  for (const front of storefronts ?? planStorefronts(map, options.skip)) {
    const runKey = `${front.building}:${front.runIndex}`;
    if (runKey !== lastRun) {
      recent = [];
      // Most clinics have two displays: odd buildings open on the showroom and an
      // exam room, even ones on the dispensary and the second exam room.
      clinicDisplays = (front.building & 1) === 1 ? 0 : 2;
      lastRun = runKey;
    }
    if (front.spans.length === 0) continue;
    const clinic = clinicBays.has(storefrontKey(front.building, front.runIndex, front.bay));
    // Clinics keep their lamps on all night (their material lights every pane).
    const lit = clinic || front.lit;
    const y = (GLASS_BOTTOM + front.glassTop) * 0.5;
    const paneHeight = front.glassTop - GLASS_BOTTOM;
    // Displays are numbered outward from the door / mullion, so both sides of a shopfront match.
    const displays = new Map<number, { id: [number, number, number]; cell: number }>();
    for (const [u0, u1] of front.spans) {
      const sections = Math.ceil((u1 - u0) / MAX_PANE_WIDTH - 1e-6);
      const width = (u1 - u0) / sections;
      const outward = u1 <= front.centre + 1e-6 ? -1 : 1;
      for (let k = 0; k < sections; k++) {
        const display = outward > 0 ? k : sections - 1 - k;
        let pick = displays.get(display);
        if (!pick) {
          const bayId = front.runIndex * 256 + front.bay * 8 + display;
          if (clinic) {
            // Clinic displays deal the rooms out in a set order, so every clinic shows its showroom first.
            const want = CLINIC_ROOM_ORDER[clinicDisplays++ % CLINIC_ROOM_ORDER.length] % clinicCells;
            const others = Array.from({ length: clinicCells }, (_, cell) => cell).filter((cell) => cell !== want);
            pick = pickWindowId(front.building, bayId, lit, clinicCells, others);
          } else {
            pick = pickWindowId(front.building, bayId, lit, cells, recent);
            recent.push(pick.cell);
            if (recent.length > REPEAT_WINDOW) recent.shift();
          }
          displays.set(display, pick);
        }
        const [x, z, nx, nz] = runPoint(front.run, u0 + (k + 0.5) * width, PANE_OFFSET);
        panes.push({ building: front.building, x, y, z, yaw: Math.atan2(nx, nz), width, height: paneHeight, id: pick.id, lit, cell: pick.cell, clinic });
      }
    }
  }
  return panes;
}
