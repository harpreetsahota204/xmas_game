import type { ShopChainLayout } from '../city/CityLayout';
import { blockedAt, createPlanContext, runPoint, type PlanContext } from './BuildingLightsPlan';
import type { GameMap } from './MapData';
import { hash01 } from './MapSpatial';
import { segmentAt, storefrontKey, type Storefront } from './ShopWindowsPlan';

/**
 * Where the city pack's shop chains have their shops (pure placement;
 * ShopChainSigns.ts draws their signs, ShopWindows shows an optician's
 * interior behind a spectacles chain's glass). Winnipeg's one chain is
 * Academy Optical.
 *
 * A shop takes over one to three neighbouring painted storefront bays on a
 * street-facing wall: a painted fascia board with the name runs over their
 * glass, and a projecting iron bracket at one end hangs a double-sided name
 * board (and, for an optician, the trade's classic giant spectacles) out
 * over the pavement, so the shop reads from up and down the street, not
 * only head on.
 *
 * The first chain gets the spawn shop: a storefront the chase camera sees
 * on the first frame (ahead of the sleigh, facing it, inside a 16:9 frame).
 * A chain's other scattered shops are spread over the district at least its
 * `minSpacing` apart ({@link MIN_SPACING} by default), mixing one-storey shop
 * blocks with ground-floor shops under taller buildings. Pinned shops take
 * the storefront nearest their spot. Later chains keep off buildings an
 * earlier chain took. Every choice is a deterministic hash of the map, so
 * the shops are the same on every load.
 *
 * Coordinates: local metres, +x east, +z south, y up (as MapData).
 */

// =============================================================================
// Tuning
// =============================================================================

/** Default minimum distance between two shops of a chain (m); the pack's `auto.minSpacing` overrides it. */
export const MIN_SPACING = 200;
/** A pinned shop takes the best storefront within this distance of its spot (m). */
const PIN_REACH = 30;
/** Spacing (m) past which a farther candidate is no longer preferred: spreads shops without pushing them all to the map edge. */
const SPREAD_CAP = 520;
/** Shops stay this far inside the building extent (m): the map edge sinks into night haze. */
const EDGE_MARGIN = 260;
/** A shop's glass should span at least this much (m): enough frontage for a fascia that reads. */
const MIN_FRONTAGE = 5;
/** At most this many bays per shop. */
const MAX_BAYS = 3;
/** Fascia board: gap over the glass, tallest board, shortest usable board (m). */
const FASCIA_GAP = 0.1;
const FASCIA_MAX_HEIGHT = 1.3;
const FASCIA_MIN_HEIGHT = 0.55;
/** Fascia overhang past the glass on each side (m), over the piers. */
const FASCIA_OVERHANG = 0.12;
/** Fascia stand-off from the wall (m) to its back face. */
export const FASCIA_OFFSET = 0.03;
/** Blade sign bracket: distance along the wall past the fascia end (m), and full drop of the hanging sign (m). */
const BLADE_INSET = 0.35;
export const BLADE_DROP = 1.85;
/** Lowest edge of the hanging sign above the pavement (m): clear of a tall pedestrian and a delivery van mirror. */
const BLADE_CLEARANCE = 2.4;
/** The hanging sign may shrink to this scale on low buildings, never smaller. */
const BLADE_MIN_SCALE = 0.7;
/**
 * Spawn view: the chase camera at rest sits ~6.5 m behind and 2.6 m above
 * the sleigh with a 50° vertical FOV, so a 16:9 screen sees ±0.69 rad. The
 * spawn shop's fascia centre must sit comfortably inside that.
 */
const CAMERA_BACK = 6.5;
const SPAWN_AHEAD_MIN = 15;
const SPAWN_AHEAD_MAX = 60;
/** Preferred distance ahead (m): the name reads clearly and the shop fills a good part of the frame. */
const SPAWN_AHEAD_BEST = 30;
/** Largest angle off the camera axis (rad) for the fascia centre. */
const SPAWN_MAX_ANGLE = 0.62;
/** The fascia must face the camera at least this much (cosine of the viewing angle). */
const SPAWN_MIN_FACING = 0.35;
/**
 * Score bonus for a one-storey shop block: it reads as the shop itself,
 * and at Old Market Square the market stalls stand in front of the taller
 * blocks' shop floors (dressing the plan cannot see).
 */
const SPAWN_STANDALONE_BONUS = 0.25;

/** Hash salts. */
const SALT = { pick: 0x0c1f, blade: 0x0c20 } as const;

// =============================================================================
// Public types
// =============================================================================

/** Kind of shop: its own one-storey shop block, or the shop floor of a taller building. */
export type ChainShopKind = 'standalone' | 'ground-floor';

/** One chain shop and its signage. */
export interface ChainShop {
  /** Index of its chain in the layout's `shopChains`. */
  chain: number;
  building: number;
  runIndex: number;
  /** Storefront bays it occupies (consecutive, along the run). */
  bays: number[];
  kind: ChainShopKind;
  /** The shop the game starts in front of. */
  spawn: boolean;
  /** Fascia board centre on the wall face (m; y is the board centre). */
  fascia: { x: number; y: number; z: number; width: number; height: number };
  /** Outward wall normal at the shop (unit, xz) and the wall direction (unit, xz; increasing u). */
  normal: [number, number];
  along: [number, number];
  /** Blade sign bracket root on the wall (m) and the scale of the hanging sign (1: full {@link BLADE_DROP}). */
  blade: { x: number; y: number; z: number; scale: number };
}

// =============================================================================
// Candidates
// =============================================================================

/** A run of neighbouring glazed bays that could become a shop. */
interface Candidate extends ChainShop {
  /** Centre of the fascia (xz), for spacing. */
  cx: number;
  cz: number;
}

/** Storefronts grouped per façade run, in bay order. */
function groupRuns(storefronts: readonly Storefront[]): Storefront[][] {
  const runs = new Map<string, Storefront[]>();
  for (const front of storefronts) {
    const key = `${front.building}:${front.runIndex}`;
    const list = runs.get(key);
    if (list) list.push(front);
    else runs.set(key, [front]);
  }
  return [...runs.values()];
}

/**
 * Tries to make a shop out of `bays` (consecutive storefronts of one run):
 * every bay must be glazed, the fascia must fit over the glass on one flat
 * wall segment below the next storey, and the bracket must have wall to
 * hang from.
 */
function makeCandidate(bays: Storefront[], context: PlanContext): Candidate | null {
  const first = bays[0];
  const last = bays[bays.length - 1];
  if (bays.some((front) => front.spans.length === 0)) return null;
  const run = first.run;
  const u0 = first.centre - first.halfWidth - FASCIA_OVERHANG;
  const u1 = last.centre + last.halfWidth + FASCIA_OVERHANG;
  if (u0 < 0.05 || u1 > run.length - 0.05) return null;
  const segment = segmentAt(run, u0);
  if (segmentAt(run, u1) !== segment) return null;
  if (blockedAt(run, u0, context) || blockedAt(run, u1, context)) return null;

  // Fascia between the glass head and the next storey (or the cornice band).
  const bottom = first.glassTop + FASCIA_GAP;
  const ceiling = first.groundHeight - 0.08;
  const height = Math.min(FASCIA_MAX_HEIGHT, ceiling - bottom);
  if (height < FASCIA_MIN_HEIGHT) return null;

  // Bracket on the pier just past one end of the fascia (hash picks the end; the spawn pass may flip it).
  const side = hash01(first.building, first.runIndex * 64 + first.bay, SALT.blade) < 0.5 ? -1 : 1;
  const blade = bladeAt(run, side < 0 ? u0 - BLADE_INSET : u1 + BLADE_INSET, segment, bottom + height, first.height, context);
  if (!blade) return null;

  const [cx, cz, nx, nz] = runPoint(run, (u0 + u1) / 2, 0);
  const [ax, az] = runPoint(run, u0, 0);
  const [bx, bz] = runPoint(run, u1, 0);
  const width = Math.hypot(bx - ax, bz - az);
  const kind: ChainShopKind = first.upperFloors > 0 ? 'ground-floor' : 'standalone';
  return {
    chain: 0,
    building: first.building,
    runIndex: first.runIndex,
    bays: bays.map((front) => front.bay),
    kind,
    spawn: false,
    fascia: { x: cx, y: bottom + height / 2, z: cz, width, height },
    normal: [nx, nz],
    along: [(bx - ax) / width, (bz - az) / width],
    blade,
    cx,
    cz,
  };
}

/**
 * The bracket root at `u` (m along the run), or null where the wall is
 * missing, bent or built against. Mounted just over the fascia's top edge,
 * lifted so the hanging sign clears the pavement where the wall allows.
 */
function bladeAt(
  run: Storefront['run'],
  u: number,
  segment: number,
  fasciaTop: number,
  buildingHeight: number,
  context: PlanContext,
): ChainShop['blade'] | null {
  if (u < 0.2 || u > run.length - 0.2 || segmentAt(run, u) !== segment || blockedAt(run, u, context)) return null;
  const top = buildingHeight - 0.35;
  const y = Math.min(Math.max(fasciaTop + 0.15, BLADE_CLEARANCE + BLADE_DROP), top);
  const scale = Math.min(1, (y - BLADE_CLEARANCE) / BLADE_DROP);
  if (scale < BLADE_MIN_SCALE || y < fasciaTop) return null;
  const [x, z] = runPoint(run, u, 0);
  return { x, y, z, scale };
}

/**
 * Every possible shop: on each glazed run, the shortest stretch of
 * neighbouring bays (up to {@link MAX_BAYS}) starting at each bay whose glass
 * makes {@link MIN_FRONTAGE}.
 */
function candidates(storefronts: readonly Storefront[], context: PlanContext): Candidate[] {
  const out: Candidate[] = [];
  for (const run of groupRuns(storefronts)) {
    for (let start = 0; start < run.length; start++) {
      for (let count = 1; count <= MAX_BAYS && start + count <= run.length; count++) {
        const bays = run.slice(start, start + count);
        if (bays[count - 1].bay - bays[0].bay !== count - 1) break;
        const frontage = bays[count - 1].centre + bays[count - 1].halfWidth - (bays[0].centre - bays[0].halfWidth);
        if (frontage < MIN_FRONTAGE && count < MAX_BAYS) continue;
        if (frontage < MIN_FRONTAGE) break;
        const candidate = makeCandidate(bays, context);
        if (candidate) out.push(candidate);
        break;
      }
    }
  }
  return out;
}

// =============================================================================
// Selection
// =============================================================================

/** Scores a candidate as the spawn shop (higher is better), or -Infinity where the first frame would not show it well. */
export function spawnScore(candidate: ChainShop, spawn: readonly [number, number], heading: number): number {
  const fx = Math.sin(heading);
  const fz = -Math.cos(heading);
  const camX = spawn[0] - fx * CAMERA_BACK;
  const camZ = spawn[1] - fz * CAMERA_BACK;
  const { x, z } = candidate.fascia;
  const ahead = (x - spawn[0]) * fx + (z - spawn[1]) * fz;
  if (ahead < SPAWN_AHEAD_MIN || ahead > SPAWN_AHEAD_MAX) return -Infinity;
  const dx = x - camX;
  const dz = z - camZ;
  const distance = Math.hypot(dx, dz);
  const angle = Math.abs(Math.atan2(dx * -fz + dz * fx, dx * fx + dz * fz));
  if (angle > SPAWN_MAX_ANGLE) return -Infinity;
  const facing = -(candidate.normal[0] * dx + candidate.normal[1] * dz) / distance;
  if (facing < SPAWN_MIN_FACING) return -Infinity;
  return facing - Math.abs(ahead - SPAWN_AHEAD_BEST) / 40 - angle * 0.5 + (candidate.kind === 'standalone' ? SPAWN_STANDALONE_BONUS : 0);
}

/** True if no building stands between the spawn camera and the shop's fascia. */
function inSight(candidate: Candidate, spawn: readonly [number, number], heading: number, context: PlanContext): boolean {
  const fx = Math.sin(heading);
  const fz = -Math.cos(heading);
  const camX = spawn[0] - fx * CAMERA_BACK;
  const camZ = spawn[1] - fz * CAMERA_BACK;
  // Stop short of the wall itself (the fascia's own building).
  const tx = candidate.cx + candidate.normal[0] * 1.5;
  const tz = candidate.cz + candidate.normal[1] * 1.5;
  const steps = Math.ceil(Math.hypot(tx - camX, tz - camZ) / 1.5);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    if (context.buildings.blocked(camX + (tx - camX) * t, camZ + (tz - camZ) * t, 0)) return false;
  }
  return true;
}

/**
 * Puts the blade bracket on the fascia end away from the spawn camera, if
 * there is wall for it: at the near end its board and spectacles hang in
 * front of the first letters of the fascia as seen from the start.
 */
function bladeAwayFromSpawn(candidate: Candidate, storefronts: readonly Storefront[], spawn: readonly [number, number], context: PlanContext): Candidate {
  const fronts = storefronts.filter((front) => front.building === candidate.building && front.runIndex === candidate.runIndex);
  const first = fronts.find((front) => front.bay === candidate.bays[0]);
  const last = fronts.find((front) => front.bay === candidate.bays[candidate.bays.length - 1]);
  if (!first || !last) return candidate;
  const run = first.run;
  const u0 = first.centre - first.halfWidth - FASCIA_OVERHANG;
  const u1 = last.centre + last.halfWidth + FASCIA_OVERHANG;
  const farEnd = (spawn[0] - candidate.cx) * candidate.along[0] + (spawn[1] - candidate.cz) * candidate.along[1] < 0;
  const top = candidate.fascia.y + candidate.fascia.height / 2;
  const blade = bladeAt(run, farEnd ? u1 + BLADE_INSET : u0 - BLADE_INSET, segmentAt(run, u0), top, first.height, context);
  return blade ? { ...candidate, blade } : candidate;
}

/** Inside the district, clear of the hazy edge. */
function inCore(candidate: Candidate, bounds: [number, number, number, number]): boolean {
  const [minX, minZ, maxX, maxZ] = bounds;
  return candidate.cx > minX + EDGE_MARGIN && candidate.cx < maxX - EDGE_MARGIN && candidate.cz > minZ + EDGE_MARGIN && candidate.cz < maxZ - EDGE_MARGIN;
}

/** Building extent [minX, minZ, maxX, maxZ] (m). */
function buildingBounds(map: GameMap): [number, number, number, number] {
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
  return [minX, minZ, maxX, maxZ];
}

/**
 * Plans every chain's shops.
 *
 * @param map - The processed OSM slice (spawn and heading come from its meta).
 * @param storefronts - ShopWindowsPlan's {@link planStorefronts} (landmarks and cottages already skipped).
 * @param chains - The pack's chains (CityLayout's `shopChains`).
 * @param onSkip - Told about each pinned shop with no usable storefront near it.
 * @returns The shops, chain by chain; the first is the spawn shop when one was found.
 */
export function planShopChains(
  map: GameMap,
  storefronts: readonly Storefront[],
  chains: readonly ShopChainLayout[],
  onSkip: (message: string) => void = () => {},
): ChainShop[] {
  const context = createPlanContext(map);
  const all = candidates(storefronts, context);
  const bounds = buildingBounds(map);
  const pool = all.filter((candidate) => inCore(candidate, bounds));
  const { spawn, spawnHeading } = map.meta;
  const taken = new Set<number>();
  const shops: Candidate[] = [];

  chains.forEach((layout, chain) => {
    const own: Candidate[] = [];
    const claim = (candidate: Candidate): void => {
      own.push(candidate);
      taken.add(candidate.building);
    };
    // Earlier chains' buildings are off limits; within a chain, spacing keeps shops apart.
    const free = (candidate: Candidate): boolean => !taken.has(candidate.building);

    for (const [px, pz] of layout.placed) {
      let pin: Candidate | null = null;
      let pinDistance = PIN_REACH;
      for (const candidate of all) {
        const distance = Math.hypot(candidate.cx - px, candidate.cz - pz);
        if (distance <= pinDistance && free(candidate)) {
          pin = candidate;
          pinDistance = distance;
        }
      }
      if (pin) claim({ ...pin, chain });
      else onSkip(`shop "${layout.name}" at (${px.toFixed(0)}, ${pz.toFixed(0)}) has no free painted storefront within ${PIN_REACH} m, skipped`);
    }

    let picked = 0;
    if (chain === 0 && layout.autoCount > 0) {
      let best: Candidate | null = null;
      let bestScore = -Infinity;
      for (const candidate of all) {
        if (!free(candidate)) continue;
        const score = spawnScore(candidate, spawn, spawnHeading);
        if (score > bestScore && inSight(candidate, spawn, spawnHeading, context)) {
          best = candidate;
          bestScore = score;
        }
      }
      if (best) {
        claim({ ...bladeAwayFromSpawn(best, storefronts, spawn, context), chain, spawn: true });
        picked++;
      }
    }

    // Greedy spread: each pick is the candidate farthest from the chain's
    // shops so far (capped, so beyond SPREAD_CAP the hash decides),
    // alternating standalone shop blocks and ground-floor shops.
    while (picked < layout.autoCount) {
      const standalone = own.filter((shop) => shop.kind === 'standalone').length;
      const want: ChainShopKind = standalone * 2 <= own.length ? 'standalone' : 'ground-floor';
      let pick: Candidate | null = null;
      let pickScore = -Infinity;
      for (const candidate of pool) {
        if (!free(candidate)) continue;
        let spacing = Infinity;
        for (const shop of own) spacing = Math.min(spacing, Math.hypot(candidate.cx - shop.cx, candidate.cz - shop.cz));
        if (spacing < layout.minSpacing) continue;
        const score =
          Math.min(spacing, SPREAD_CAP) +
          160 * hash01(candidate.building, candidate.runIndex * 64 + candidate.bays[0], SALT.pick) +
          (candidate.kind === want ? 400 : 0);
        if (score > pickScore) {
          pick = candidate;
          pickScore = score;
        }
      }
      if (!pick) break;
      claim({ ...pick, chain });
      picked++;
    }
    // The spawn shop leads the list (Game and the QA hooks look for it first).
    own.sort((a, b) => Number(b.spawn) - Number(a.spawn));
    shops.push(...own);
  });
  return shops.map(({ cx: _cx, cz: _cz, ...shop }) => shop);
}

/** Storefront keys (ShopWindowsPlan's {@link storefrontKey}) of every chain shop bay. */
export function chainBayKeys(shops: readonly ChainShop[]): Set<string> {
  const keys = new Set<string>();
  for (const shop of shops) for (const bay of shop.bays) keys.add(storefrontKey(shop.building, shop.runIndex, bay));
  return keys;
}

/** Clearance (m) around a fascia board that festoon bulb strings must keep: along the wall, above and below, and out from it. */
const FASCIA_CLEAR = { along: 0.6, vertical: 0.7, out: 0.8 } as const;

/**
 * True if (x, y, z) lies on or just around a chain shop's fascia board: a bulb
 * string anchored there would hang across the lettering.
 */
export function nearChainFascia(x: number, y: number, z: number, shops: readonly ChainShop[]): boolean {
  for (const { fascia, normal, along } of shops) {
    const dx = x - fascia.x;
    const dz = z - fascia.z;
    const out = dx * normal[0] + dz * normal[1];
    const side = dx * along[0] + dz * along[1];
    if (
      Math.abs(side) <= fascia.width / 2 + FASCIA_CLEAR.along &&
      Math.abs(y - fascia.y) <= fascia.height / 2 + FASCIA_CLEAR.vertical &&
      out > -0.2 &&
      out < FASCIA_CLEAR.out
    ) {
      return true;
    }
  }
  return false;
}
