import * as THREE from 'three';
import { DEFAULT_FACADE_TUNING, FacadeStyle } from '../render/ToonMaterials';
import type { BuildingRecord, GameMap, RoadSegment } from './MapData';
import { hash01, PolygonIndex, RoadSurfaceIndex } from './MapSpatial';
import { buildingSeed, buildingSeed2, buildingStyle } from './WorldBuilder';

/**
 * Where the building Christmas lights and wreaths go (pure placement, no
 * rendering; BuildingLights.ts draws the result).
 *
 * The façades are painted in a fragment shader (render/ToonMaterials.ts), so
 * there is no geometry to hang decorations on. Instead this module re-derives
 * each wall's painted layout on the CPU: the same façade runs as
 * WorldBuilder's `fitWallUvs`, the same per-building dice (a float32 port of
 * the shader's `facadeHash`) and the same storey / bay / storefront maths.
 * That is what lets a bulb string scallop from pier to pier over the
 * storefronts, a wreath hang on the painted shop door, and a row of wreaths
 * sit in the first-floor windows instead of on blank brick.
 *
 * Every decision is a deterministic hash of the building index (MapSpatial's
 * `hash01`), so the city is decorated the same way on every load. Only walls
 * that face a street get decorations, and never where another building
 * stands against the wall.
 *
 * Coordinates: local metres, +x east, +z south, y up (as MapData).
 */

// =============================================================================
// Tuning (real-world reasoning for every number)
// =============================================================================

/**
 * Share of buildings per façade style that get light strings. Shops and
 * offices decorate most, homes nearly as much; brick warehouses less (many
 * are offices and lofts that only put up a wreath); garages and sheds almost
 * never. Leaving gaps is what makes it look lived-in rather than uniform.
 */
const LIGHTS_SHARE: Record<FacadeStyle, number> = {
  [FacadeStyle.Commercial]: 0.72,
  [FacadeStyle.Warehouse]: 0.5,
  [FacadeStyle.House]: 0.7,
  [FacadeStyle.Utility]: 0,
};
/** Share of buildings (with / without lights) that hang wreaths. */
const WREATH_SHARE_LIT = 0.65;
const WREATH_SHARE_UNLIT = 0.3;
/** Of the lit shop buildings, this share string bulbs over the storefronts. */
const SHOP_BAND_SHARE = 0.85;
/** Share of lit buildings outlining their roofline, low-rise / tall. */
const ROOFLINE_SHARE_LOW = 0.6;
const ROOFLINE_SHARE_TALL = 0.35;
/** Roofline strings above this height (m) count as tall (skyline outline). */
const TALL_BUILDING = 24;
/** No roofline strings above this height (m): a 0.3 m bulb is a sub-pixel speck at 60 m up. */
const ROOFLINE_MAX_HEIGHT = 60;
/** Share of shopfront bulb strings that chase (marquee style) instead of twinkling. */
const CHASE_SHARE = 0.2;
/**
 * Share of lit buildings (with upper floors, and no wreath row) that outline
 * a storey's windows in bulbs, every window or every other bay.
 */
const WINDOW_FRAME_SHARE = 0.3;
/** A roofline needs this much wall (m) above the shopfront string, or the two strings stack. */
const ROOFLINE_MIN_ABOVE_SHOP = 2.5;

/** Shop doors that get a wreath; shop windows (no door) that get one. */
const DOOR_WREATH_SHARE = 0.75;
const SHOP_WINDOW_WREATH_SHARE = 0.3;
/** Buildings (with upper floors) that hang a row of wreaths in their first-floor windows. */
const WINDOW_ROW_SHARE = 0.45;
/** Houses that hang a wreath in their front window. */
const HOUSE_WREATH_SHARE = 0.7;
/** Wreaths with a ring of warm mini lights. */
const LIT_WREATH_SHARE = 0.3;
/** Cap per façade run: a 60 m warehouse front with 24 window wreaths reads as wallpaper. */
const MAX_WREATHS_PER_RUN = 10;

/** A façade run must be this long (m) to decorate: shorter ones are curved-corner slivers. */
const MIN_RUN_LENGTH = 3;
/** A wall faces a street if road surface lies within this distance (m) in front of it. */
const ROAD_FACING_DISTANCE = 26;
/** Probe point distance in front of the wall (m), clear of the bulbs' own offset. */
const FACING_PROBE = 1;
/** Façade sample spacing (m) for the street-facing test. */
const FACING_SAMPLE_SPACING = 4;
/** Fraction of a run's samples that must face a street. */
const FACING_MIN_SHARE = 0.5;
/**
 * Road classes a decorated wall may face. Back lanes (service), paths and
 * grade-separated expressways are left out: nobody strings lights for a
 * loading dock or an overpass.
 */
const FACING_ROAD_CLASSES = new Set(['primary', 'secondary', 'tertiary', 'residential', 'unclassified', 'living_street', 'pedestrian', 'trunk', 'primary_link', 'secondary_link', 'tertiary_link']);
/** Anchors/wreaths are dropped where this point (m in front of the wall) is inside another building. */
const BLOCK_PROBE = 0.4;

/** Bulb string stand-off from the wall (m): clips on the trim, bulbs just clear of the brick. */
const STRING_OFFSET = 0.14;
/** Shopfront string: wire anchors this far above the storefront's top (m), on the string course. */
const SHOP_BAND_RAISE = 0.18;
/** A bay wider than this (m) gets a mid-bay anchor, so scallops stay ~1.5–2 m like real clip spacing. */
const SHOP_SPLIT_WIDTH = 3.4;
/** Scallop sag (m) per metre of span, and its cap: a drooping festive swag, not a sagging cable. */
const SAG_PER_METRE = 0.13;
const SHOP_MAX_SAG = 0.42;
const ROOF_MAX_SAG = 0.26;
/** Roofline clip spacing (m) and how far below the parapet top the wire runs. */
const ROOF_CLIP_SPACING = 1.7;
const ROOF_DROP = 0.06;
/** House eave clip spacing (m) and sag: gutter clips hold the string nearly straight. */
const EAVE_CLIP_SPACING = 1.0;
const EAVE_SAG = 0.06;
/** Strings stop this far (m) short of a run's corners. */
const RUN_END_MARGIN = 0.2;
/** Window-frame bulbs stand this far (m) outside the painted opening, clear of the sash frame. */
const FRAME_MARGIN = 0.12;
/**
 * Bulb pitch (m) per string kind: C9 strings come at 30–60 cm; the eaves'
 * clip-on bulbs a touch tighter, window outlines tighter still (mini C7s)
 * so a 1 m opening still gets a clean rectangle of light.
 */
const STRING_PITCH = 0.5;
const EAVE_PITCH = 0.45;
const FRAME_PITCH = 0.3;
/** Window-outline bulb radius (m): C7-sized, so the outline doesn't swamp the window. */
const FRAME_BULB_SIZE = 0.09;
/**
 * C9 bulb radius (m): StreetDressing's festoon bulbs (oversized vs a real
 * 3 cm C9 so they read at driving speed). Roofline bulbs grow with height so
 * a fourth-storey outline still reads from the street.
 */
const BULB_SIZE = 0.13;
const BULB_SIZE_PER_METRE_UP = 0.004;
const BULB_SIZE_MAX = 0.26;

/** Wreath radii (m, ring centreline; sprigs reach ~35 % further). Cartoon licence over a 0.6 m real wreath. */
const DOOR_WREATH_RADIUS = 0.4;
const SHOP_WREATH_RADIUS = 0.44;
const WINDOW_WREATH_MIN = 0.32;
const WINDOW_WREATH_MAX = 0.44;
/**
 * Wreath frame origin sits this far off the wall (m): the back ring's sprig
 * tips reach ~0.09 radii behind it, so the wreath hangs flush on its nail
 * without branches sinking into the brick.
 */
const WREATH_OFFSET = 0.05;

/** Hash salts (one per independent decision). */
const SALT = {
  lights: 0x51a1,
  wreaths: 0x51a2,
  shopBand: 0x51a3,
  roofline: 0x51a4,
  palette: 0x51a5,
  roofPalette: 0x51a6,
  chase: 0x51a7,
  door: 0x51a8,
  shopWindow: 0x51a9,
  windowRow: 0x51aa,
  rowPattern: 0x51ab,
  litWreath: 0x51ac,
  roll: 0x51ad,
  houseWreath: 0x51ae,
  windowFrames: 0x51af,
} as const;

// =============================================================================
// Public types
// =============================================================================

/** Bulb colour scheme of one string. */
export type BulbPalette = 'classic' | 'warm' | 'candy';

/** One string of bulbs on a façade: scallops (or straight clips) between wire anchors. */
export interface LightStrand {
  /** Wire attachment points `[x, y, z]` in order, already standing off the wall. */
  anchors: [number, number, number][];
  /** Mid-span drop (m) of each scallop, per span. */
  sags: number[];
  /** Colour scheme. */
  palette: BulbPalette;
  /** Colour sequence offset, so neighbouring strings don't start on the same colour. */
  phase: number;
  /** True for a marquee chase instead of the gentle twinkle. */
  chase: boolean;
  /** Bulb radius (m). */
  size: number;
  /** Bulbs stand up from gutter clips (true) or hang from the wire (false). */
  tipUp: boolean;
  /** Bulb pitch along the string (m, before the mobile spacing scale). */
  pitch: number;
}

/** One wreath on a façade. */
export interface WreathSpot {
  /** Ring centre (m). */
  x: number;
  y: number;
  z: number;
  /** Rotation about +Y so the wreath's +Z faces out of the wall: (sin yaw, cos yaw) is the wall normal. */
  yaw: number;
  /** Ring radius (m). */
  radius: number;
  /** Small roll (rad) about its own axis: hand-hung, never quite level. */
  roll: number;
  /** True if it carries a ring of warm mini lights. */
  lit: boolean;
}

/** Everything BuildingLights draws. */
export interface BuildingLightsPlan {
  strands: LightStrand[];
  wreaths: WreathSpot[];
  /** Buildings carrying at least one decoration. */
  decoratedBuildings: number;
}

// =============================================================================
// Façade layout (CPU port of the façade shader; keep in sync with ToonMaterials)
// =============================================================================

const f32 = Math.fround;

/** GLSL `fract` in float32. */
function fract32(x: number): number {
  return f32(x - Math.floor(x));
}

/**
 * Float32 port of the façade shader's `facadeHash` (Dave Hoskins' hash12),
 * so the CPU rolls the same per-building dice the GPU paints with. GPU
 * rounding can differ in the last bit, which only ever nudges a value that
 * sits right on a threshold.
 */
export function facadeHash(px: number, py: number): number {
  const k = f32(0.1031);
  let x = fract32(f32(f32(px) * k));
  let y = fract32(f32(f32(py) * k));
  let z = x;
  const c = f32(33.33);
  const dot = f32(f32(f32(x * f32(y + c)) + f32(y * f32(z + c))) + f32(z * f32(x + c)));
  x = f32(x + dot);
  y = f32(y + dot);
  z = f32(z + dot);
  return fract32(f32(f32(x + y) * z));
}

/** GLSL `mix`. */
function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Per-building façade layout, as the shader derives it (all heights in metres above ground). */
export interface FacadeLayout {
  style: FacadeStyle;
  /** The building seed as the shader sees it (float32 vertex attribute). */
  seed: number;
  height: number;
  /** Target bay width (m) before a wall fits a whole number of bays. */
  bayWidth: number;
  /** Windows per bay before squeezing. */
  groupTarget: number;
  /** Cornice/parapet band depth (m). */
  corniceDepth: number;
  /** Storefront storey height (m); 0 when the building has no shop floor. */
  groundHeight: number;
  /** Upper storeys and their (fitted) height. */
  upperFloors: number;
  storey: number;
  /** Window-head dice: arch shape (warehouses) / arched top floor (commercial). */
  archRoll: number;
  /** Ghost-sign dice (painted over the top storey of some warehouses). */
  ghostRoll: number;
  /** Awning dice: awning when < the façade tuning's awningFraction, else a sign board. */
  awningRoll: number;
}

/**
 * Re-derives a building's façade layout exactly as the façade shader does
 * (ToonMaterials, FACADE_FRAGMENT_BODY): storey height, bay rhythm, cornice
 * depth, storefront storey and the number of fitted upper storeys.
 *
 * @param height - Building height (m).
 * @param seed - Building seed in [0, 1) (WorldBuilder's `buildingSeed`).
 * @param style - Façade style id.
 */
export function facadeLayout(height: number, seed: number, style: FacadeStyle): FacadeLayout {
  const tuning = DEFAULT_FACADE_TUNING;
  const s32 = f32(seed);
  const bH = f32(height);
  const roll = (k: number): number => facadeHash(f32(s32 * 1000), k);
  const [r1, r2, r3, r4, r5, , r7, r8] = [1, 2, 3, 4, 5, 6, 7, 8].map(roll);
  const isWare = style === FacadeStyle.Warehouse ? 1 : 0;
  const isComm = style === FacadeStyle.Commercial ? 1 : 0;
  const isHouse = style === FacadeStyle.House ? 1 : 0;
  const isUtil = style === FacadeStyle.Utility ? 1 : 0;
  const hasShopStyle = isWare + isComm;

  const storeyT = mix(tuning.storeyHeightRange[0], tuning.storeyHeightRange[1], isWare * (0.45 + 0.55 * r1) + isComm * (0.15 + 0.5 * r1));
  const spacing = mix(
    tuning.windowSpacingRange[0],
    tuning.windowSpacingRange[1],
    isWare * 0.55 * r2 + isComm * (0.25 + 0.5 * r2) + (isHouse + isUtil) * (0.7 + 0.3 * r2),
  );
  const groupT = isWare * (r8 < 0.35 ? 3 : 2) + isComm * (r8 < 0.65 ? 2 : 1) + isHouse + isUtil;
  let corniceD = mix(tuning.corniceDepthRange[0], tuning.corniceDepthRange[1], isWare * (0.15 + 0.4 * r3) + isComm * (0.6 + 0.4 * r3));
  corniceD = Math.min(corniceD, 0.2 + 0.12 * bH);
  const wallTop = bH - corniceD - 0.3;
  let groundH = hasShopStyle * Math.min(storeyT + 0.5, wallTop);
  if (groundH < 3) groundH = 0;
  const upperSpan = wallTop - groundH;
  let nUp = upperSpan >= 2.6 ? Math.max(1, Math.floor(upperSpan / storeyT + 0.5)) : 0;
  if (isUtil) nUp = 0;
  const storey = nUp > 0 ? upperSpan / nUp : storeyT;
  return {
    style,
    seed: s32,
    height: bH,
    bayWidth: spacing * groupT,
    groupTarget: groupT,
    corniceDepth: corniceD,
    groundHeight: groundH,
    upperFloors: nUp,
    storey,
    archRoll: r4,
    ghostRoll: r5,
    awningRoll: r7,
  };
}

/** The bay grid one wall run gets (shader: nCells / cellW / group / hw). */
export interface RunCells {
  /** Whole bays fitted corner to corner (0: blank wall). */
  count: number;
  /** Bay width (m). */
  width: number;
  /** Windows per bay on this wall. */
  group: number;
  /** Window half-width (m). */
  windowHalfWidth: number;
  /** Window centre-to-centre pitch within a bay (m). */
  pitch: number;
}

/** Fits the layout's bays to one wall run, as the shader does. */
export function runCells(layout: FacadeLayout, runLength: number): RunCells {
  const wallLen = f32(runLength);
  const count = Math.floor(wallLen / layout.bayWidth + 0.3);
  const width = wallLen / Math.max(count, 1);
  const isWare = layout.style === FacadeStyle.Warehouse;
  const isComm = layout.style === FacadeStyle.Commercial;
  const isHouse = layout.style === FacadeStyle.House;
  const group = Math.max(1, layout.groupTarget - (0.85 * layout.bayWidth >= width ? 1 : 0));
  const mull = isWare ? 0.4 : 0.3;
  const winFrac = (isWare ? 0.64 : 0) + (isComm ? (group >= 1.5 ? 0.6 : 0.42) : 0) + (isHouse ? 0.28 : 0);
  const windowHalfWidth = THREE.MathUtils.clamp((width * winFrac - (group - 1) * mull) / (2 * group), 0.45, isHouse ? 0.6 : 0.85);
  return { count, width, group, windowHalfWidth, pitch: 2 * windowHalfWidth + mull };
}

/** Window sill and head heights (m above the storey's floor), as painted (shader: ys / yTop). */
export function windowSpan(layout: FacadeLayout): [number, number] {
  const house = layout.style === FacadeStyle.House;
  return [layout.storey * (house ? 0.3 : 0.24), layout.storey * (house ? 0.76 : 0.84)];
}

/**
 * Arch rise (m) of the windows on upper storey `floor` (shader: rise):
 * warehouses 45 % segmental, 35 % round, 20 % flat; commercial blocks round
 * their top floor 35 % of the time.
 */
export function windowArchRise(layout: FacadeLayout, cells: RunCells, floor: number): number {
  const hw = cells.windowHalfWidth;
  const r4 = layout.archRoll;
  let rise = 0;
  if (layout.style === FacadeStyle.Warehouse) rise = r4 < 0.45 ? 0.38 * hw : r4 < 0.8 ? hw : 0;
  else if (layout.style === FacadeStyle.Commercial && floor >= layout.upperFloors - 1 && r4 <= 0.35) rise = hw;
  const [sill, head] = windowSpan(layout);
  return Math.min(rise, (head - sill) * 0.4);
}

/** Storefront glass top (m) for a shop storey of `groundHeight` (shader: gTop). */
function shopGlassTop(groundHeight: number): number {
  return 0.55 + Math.max(1.8, (groundHeight - 0.55) * 0.62);
}

/** True if the shader paints a recessed door in storefront bay `cell` of a run (shader: hasDoor). */
export function shopHasDoor(layout: FacadeLayout, cell: number, runLength: number): boolean {
  const s53 = f32(layout.seed * 53);
  return facadeHash(f32(cell + s53), f32(f32(runLength) + s53)) <= 0.3;
}

// =============================================================================
// Façade runs (CPU port of WorldBuilder's fitWallUvs wall walk)
// =============================================================================

/** Walls meeting at less than this turn (rad) are one façade run (WorldBuilder's FACADE_RUN_MAX_TURN). */
const FACADE_RUN_MAX_TURN = Math.PI / 6;

/** One continuous façade: wall corners in the shader's `u` order. */
export interface FacadeRun {
  /** Corner points `[x, z]`; `points[0]` is u = 0. */
  points: [number, number][];
  /** Cumulative u (m) at each point. */
  along: number[];
  /** Run length (m): the shader's `wallLen`. */
  length: number;
  /** Outward unit normal of each segment `[nx, nz]` (segment i runs points[i] → points[i + 1]). */
  normals: [number, number][];
}

/**
 * Splits a footprint into façade runs exactly as the extruded walls are laid
 * out: three's ExtrudeGeometry contour (shape space (x, -z), wound clockwise,
 * duplicate end dropped), its side walls emitted from the last contour point
 * backwards, then WorldBuilder's `fitWallUvs` grouping (runs break at turns
 * over 30°, starting from the first real corner). `u` therefore starts at the
 * same corner the shader measures from, which matters for per-bay dice.
 */
export function facadeRuns(footprint: readonly [number, number][]): FacadeRun[] {
  const shape = new THREE.Shape();
  shape.moveTo(footprint[0][0], -footprint[0][1]);
  for (let i = 1; i < footprint.length; i++) shape.lineTo(footprint[i][0], -footprint[i][1]);
  shape.closePath();
  const contour = shape.extractPoints(12).shape;
  if (!THREE.ShapeUtils.isClockWise(contour)) contour.reverse();
  if (contour.length > 2 && contour[contour.length - 1].equals(contour[0])) contour.pop();
  const n = contour.length;
  if (n < 3) return [];

  // Wall quads in emission order: quad q runs contour[n-1-q] → contour[n-2-q].
  const corners: [number, number][] = [];
  for (let q = 0; q < n; q++) {
    const point = contour[n - 1 - q];
    corners.push([point.x, -point.y]);
  }
  const quadEnd = (q: number): [number, number] => corners[(q + 1) % n];
  const angles = corners.map((a, q) => Math.atan2(quadEnd(q)[1] - a[1], quadEnd(q)[0] - a[0]));
  const isCorner = (q: number): boolean => {
    const prev = angles[(q + n - 1) % n];
    return Math.abs(Math.atan2(Math.sin(angles[q] - prev), Math.cos(angles[q] - prev))) > FACADE_RUN_MAX_TURN;
  };
  // Signed area in traversal order picks the outward side of every segment.
  let area = 0;
  for (let q = 0; q < n; q++) area += corners[q][0] * quadEnd(q)[1] - quadEnd(q)[0] * corners[q][1];
  const outward = area > 0 ? 1 : -1;

  let first = 0;
  while (first < n && !isCorner(first)) first++;
  if (first === n) first = 0;

  const runs: FacadeRun[] = [];
  let runStart = 0;
  while (runStart < n) {
    let runEnd = runStart + 1;
    while (runEnd < n && !isCorner((first + runEnd) % n)) runEnd++;
    const points: [number, number][] = [];
    const along: number[] = [];
    const normals: [number, number][] = [];
    let u = 0;
    for (let r = runStart; r < runEnd; r++) {
      const q = (first + r) % n;
      const [ax, az] = corners[q];
      const [bx, bz] = quadEnd(q);
      const length = Math.hypot(bx - ax, bz - az);
      points.push([ax, az]);
      along.push(u);
      normals.push(length > 0 ? [(outward * (bz - az)) / length, (-outward * (bx - ax)) / length] : [0, 0]);
      u += length;
    }
    points.push(quadEnd((first + runEnd - 1) % n));
    along.push(u);
    runs.push({ points, along, length: u, normals });
    runStart = runEnd;
  }
  return runs;
}

/** A point on a run's wall at `u` metres, stood `offset` metres out: `[x, z, nx, nz]`. */
export function runPoint(run: FacadeRun, u: number, offset: number): [number, number, number, number] {
  let i = 0;
  while (i < run.normals.length - 1 && u > run.along[i + 1]) i++;
  const span = run.along[i + 1] - run.along[i];
  const t = span > 0 ? THREE.MathUtils.clamp((u - run.along[i]) / span, 0, 1) : 0;
  const [ax, az] = run.points[i];
  const [bx, bz] = run.points[i + 1];
  const [nx, nz] = run.normals[i];
  return [ax + (bx - ax) * t + nx * offset, az + (bz - az) * t + nz * offset, nx, nz];
}

// =============================================================================
// Placement
// =============================================================================

/** Options for {@link planBuildingLights}. */
export interface BuildingLightsOptions {
  /** Building indices drawn by someone else (landmarks, cottages): never decorated. */
  skip?: ReadonlySet<number>;
}

/** Shared spatial context for the placement pass. */
interface PlanContext {
  roads: RoadSurfaceIndex;
  buildings: PolygonIndex;
  nearest: [number, number];
}

/**
 * Plans every building decoration in the district.
 *
 * @param map - The processed OSM slice.
 * @param options - Buildings to leave alone.
 * @returns Light strings and wreaths in world coordinates.
 */
export function planBuildingLights(map: GameMap, options: BuildingLightsOptions = {}): BuildingLightsPlan {
  const skip = options.skip ?? new Set<number>();
  const facingRoads: RoadSegment[] = map.roads.filter((road) => FACING_ROAD_CLASSES.has(road.class));
  const context: PlanContext = {
    roads: new RoadSurfaceIndex(facingRoads),
    buildings: new PolygonIndex(map.buildings.map((building) => building.footprint), 64, BLOCK_PROBE + FACING_PROBE),
    nearest: [0, 0],
  };
  const plan: BuildingLightsPlan = { strands: [], wreaths: [], decoratedBuildings: 0 };
  map.buildings.forEach((building, index) => {
    if (skip.has(index)) return;
    const before = plan.strands.length + plan.wreaths.length;
    decorateBuilding(building, index, context, plan);
    if (plan.strands.length + plan.wreaths.length > before) plan.decoratedBuildings++;
  });
  return plan;
}

/** Plans one building's strings and wreaths into `plan`. */
function decorateBuilding(building: BuildingRecord, index: number, context: PlanContext, plan: BuildingLightsPlan): void {
  if (building.footprint.length < 3 || building.height < 2.6) return;
  const seed = buildingSeed(index);
  const style = buildingStyle(building, buildingSeed2(seed));
  if (style === FacadeStyle.Utility) return;
  const lights = hash01(index, 0, SALT.lights) < LIGHTS_SHARE[style];
  const wreaths = hash01(index, 0, SALT.wreaths) < (lights ? WREATH_SHARE_LIT : WREATH_SHARE_UNLIT);
  if (!lights && !wreaths) return;

  const layout = facadeLayout(building.height, seed, style);
  const palette = pickPalette(hash01(index, 0, SALT.palette), style === FacadeStyle.House);
  const roofPalette: BulbPalette = hash01(index, 0, SALT.roofPalette) < 0.3 ? 'warm' : palette;
  const shopBand = lights && layout.groundHeight > 0 && hash01(index, 0, SALT.shopBand) < SHOP_BAND_SHARE;
  const roofline =
    lights &&
    style !== FacadeStyle.House &&
    layout.height <= ROOFLINE_MAX_HEIGHT &&
    layout.height - layout.groundHeight >= ROOFLINE_MIN_ABOVE_SHOP &&
    hash01(index, 0, SALT.roofline) < (layout.height > TALL_BUILDING ? ROOFLINE_SHARE_TALL : ROOFLINE_SHARE_LOW);
  const eaves = lights && style === FacadeStyle.House;
  const windowRow = wreaths && style !== FacadeStyle.House && layout.upperFloors >= 1 && hash01(index, 0, SALT.windowRow) < WINDOW_ROW_SHARE;
  const rowEveryOther = hash01(index, 0, SALT.rowPattern) < 0.5;
  const windowFrames =
    lights && !windowRow && style !== FacadeStyle.House && layout.upperFloors >= 1 && hash01(index, 0, SALT.windowFrames) < WINDOW_FRAME_SHARE;
  const chase = hash01(index, 0, SALT.chase) < CHASE_SHARE;

  facadeRuns(building.footprint).forEach((run, runIndex) => {
    if (run.length < MIN_RUN_LENGTH || !facesStreet(run, context)) return;
    const cells = runCells(layout, run.length);
    const phase = (index * 7 + runIndex * 3) % 5;
    if (shopBand && cells.count > 0) {
      const strand = shopBandStrand(run, cells, layout, context, palette, phase, chase);
      plan.strands.push(...strand);
    }
    if (roofline) {
      const y = layout.height - ROOF_DROP;
      const size = Math.min(BULB_SIZE_MAX, BULB_SIZE + Math.max(0, layout.height - 8) * BULB_SIZE_PER_METRE_UP);
      plan.strands.push(...clipStrand(run, y, ROOF_CLIP_SPACING, ROOF_MAX_SAG, context, { palette: roofPalette, phase, chase: false, size, tipUp: false, pitch: STRING_PITCH }));
    }
    if (eaves) {
      const y = layout.height - layout.corniceDepth + 0.04;
      const style: StrandStyle = { palette, phase, chase: false, size: BULB_SIZE * 0.92, tipUp: true, pitch: EAVE_PITCH };
      plan.strands.push(...clipStrand(run, y, EAVE_CLIP_SPACING, EAVE_SAG, context, style));
    }
    if (windowFrames && cells.count > 0) {
      const style: StrandStyle = { palette: roofPalette, phase, chase: false, size: FRAME_BULB_SIZE, tipUp: true, pitch: FRAME_PITCH };
      plan.strands.push(...windowFrameStrands(run, cells, layout, rowEveryOther, context, style));
    }
    if (wreaths) {
      const spots: WreathSpot[] = [];
      if (layout.groundHeight > 0 && cells.count > 0) shopWreaths(run, cells, layout, index, runIndex, context, spots);
      if (windowRow && cells.count > 0) windowRowWreaths(run, cells, layout, rowEveryOther, context, spots);
      if (style === FacadeStyle.House && cells.count > 0 && hash01(index, runIndex, SALT.houseWreath) < HOUSE_WREATH_SHARE) {
        houseWreath(run, cells, layout, context, spots);
      }
      spots.slice(0, MAX_WREATHS_PER_RUN).forEach((spot, k) => {
        spot.roll = (hash01(index, runIndex * 64 + k, SALT.roll) - 0.5) * 0.14;
        spot.lit = hash01(index, runIndex * 64 + k, SALT.litWreath) < LIT_WREATH_SHARE;
        plan.wreaths.push(spot);
      });
    }
  });
}

/** Weighted palette pick: classic C9 multicolour most, warm white next, red-and-white candy least. */
function pickPalette(roll: number, house: boolean): BulbPalette {
  const classic = house ? 0.72 : 0.55;
  const warm = house ? 0.86 : 0.85;
  return roll < classic ? 'classic' : roll < warm ? 'warm' : 'candy';
}

/**
 * True if most of the run looks onto a street: probe points just in front of
 * the wall must be outside every building (no party wall) and have a road
 * surface within {@link ROAD_FACING_DISTANCE} roughly straight ahead.
 */
function facesStreet(run: FacadeRun, context: PlanContext): boolean {
  const samples = Math.max(2, Math.round(run.length / FACING_SAMPLE_SPACING));
  let facing = 0;
  for (let i = 0; i < samples; i++) {
    const u = ((i + 0.5) / samples) * run.length;
    const [x, z, nx, nz] = runPoint(run, u, FACING_PROBE);
    if (context.buildings.blocked(x, z, 0)) continue;
    const { distance } = context.roads.nearest(x, z, context.nearest);
    if (distance > ROAD_FACING_DISTANCE) continue;
    const dx = context.nearest[0] - x;
    const dz = context.nearest[1] - z;
    const reach = Math.hypot(dx, dz);
    // On the road already, or the road lies ahead (within ~50° of the normal).
    if (distance <= 0 || dx * nx + dz * nz >= 0.64 * reach) facing++;
  }
  return facing >= FACING_MIN_SHARE * samples;
}

/**
 * True if the wall at `u` has a building in front of it: probed at the
 * string's own stand-off (overlapping OSM footprints) and `BLOCK_PROBE` out
 * (a neighbour built against the wall).
 */
function blockedAt(run: FacadeRun, u: number, context: PlanContext): boolean {
  for (const offset of [STRING_OFFSET, BLOCK_PROBE]) {
    const [x, z] = runPoint(run, u, offset);
    if (context.buildings.blocked(x, z, 0)) return true;
  }
  return false;
}

/** Style fields shared by every strand of one call. */
type StrandStyle = Pick<LightStrand, 'palette' | 'phase' | 'chase' | 'size' | 'tipUp' | 'pitch'>;

/**
 * Turns wall anchors `[u, y]` (m along the run, m above ground) into strands,
 * breaking the string at anchors that sit against another building.
 *
 * @param sagFor - Sag (m) for a span of the given length.
 */
function strandsFromAnchors(run: FacadeRun, anchors: [number, number][], sagFor: (span: number) => number, context: PlanContext, style: StrandStyle): LightStrand[] {
  const strands: LightStrand[] = [];
  let current: LightStrand | null = null;
  for (const [u, y] of anchors) {
    if (blockedAt(run, u, context)) {
      current = null;
      continue;
    }
    const [x, z] = runPoint(run, u, STRING_OFFSET);
    if (!current) {
      current = { ...style, anchors: [], sags: [] };
      strands.push(current);
    } else {
      const [px, py, pz] = current.anchors[current.anchors.length - 1];
      current.sags.push(sagFor(Math.hypot(x - px, y - py, z - pz)));
    }
    current.anchors.push([x, y, z]);
  }
  return strands.filter((strand) => strand.anchors.length >= 2);
}

/**
 * Shopfront string: one scallop per storefront bay, anchored on the piers
 * just above the storefront storey (two scallops on wide bays), so the
 * swags frame each shop window and awning like the real thing.
 */
function shopBandStrand(run: FacadeRun, cells: RunCells, layout: FacadeLayout, context: PlanContext, palette: BulbPalette, phase: number, chase: boolean): LightStrand[] {
  const split = cells.width > SHOP_SPLIT_WIDTH ? 2 : 1;
  const us: number[] = [];
  for (let k = 0; k <= cells.count * split; k++) {
    us.push(THREE.MathUtils.clamp((k * cells.width) / split, RUN_END_MARGIN, run.length - RUN_END_MARGIN));
  }
  const sagFor = (span: number): number => Math.min(SHOP_MAX_SAG, SAG_PER_METRE * span);
  const y = layout.groundHeight + SHOP_BAND_RAISE;
  const style: StrandStyle = { palette, phase, chase, size: BULB_SIZE, tipUp: false, pitch: STRING_PITCH };
  return strandsFromAnchors(run, us.map((u) => [u, y]), sagFor, context, style);
}

/**
 * Evenly clipped string along a run (rooflines, house eaves): clips about
 * every `spacing` metres plus one at every bend of the run, so the wire never
 * cuts through a corner.
 */
function clipStrand(run: FacadeRun, y: number, spacing: number, maxSag: number, context: PlanContext, style: StrandStyle): LightStrand[] {
  const start = RUN_END_MARGIN;
  const end = run.length - RUN_END_MARGIN;
  const count = Math.max(1, Math.round((end - start) / spacing));
  const us = new Set<number>();
  for (let k = 0; k <= count; k++) us.add(start + ((end - start) * k) / count);
  for (let i = 1; i < run.along.length - 1; i++) us.add(run.along[i]);
  const sorted = [...us].sort((a, b) => a - b).filter((u, i, all) => i === 0 || u - all[i - 1] > 0.3);
  const sagFor = (span: number): number => Math.min(maxSag, SAG_PER_METRE * span);
  return strandsFromAnchors(run, sorted.map((u) => [u, y]), sagFor, context, style);
}

/** A wreath on the wall at `u`, `y`, unless another building stands there. */
function wreathAt(run: FacadeRun, u: number, y: number, radius: number, context: PlanContext): WreathSpot | null {
  if (u < radius + 0.15 || u > run.length - radius - 0.15 || blockedAt(run, u, context)) return null;
  const [x, z, nx, nz] = runPoint(run, u, WREATH_OFFSET);
  return { x, y, z, yaw: Math.atan2(nx, nz), radius, roll: 0, lit: false };
}

/**
 * Storefront wreaths: on most painted shop doors (centred on the door, a
 * hand's width under its head) and in some shop windows (hung under the
 * transom bar).
 */
function shopWreaths(run: FacadeRun, cells: RunCells, layout: FacadeLayout, index: number, runIndex: number, context: PlanContext, out: WreathSpot[]): void {
  const doorTop = shopGlassTop(layout.groundHeight) - 0.45;
  for (let cell = 0; cell < cells.count; cell++) {
    const u = (cell + 0.5) * cells.width;
    const roll = hash01(index, runIndex * 256 + cell, SALT.door);
    let spot: WreathSpot | null = null;
    if (shopHasDoor(layout, cell, run.length)) {
      if (roll < DOOR_WREATH_SHARE) spot = wreathAt(run, u, doorTop - 0.62, DOOR_WREATH_RADIUS, context);
    } else if (hash01(index, runIndex * 256 + cell, SALT.shopWindow) < SHOP_WINDOW_WREATH_SHARE) {
      spot = wreathAt(run, u, doorTop - 0.66, SHOP_WREATH_RADIUS, context);
    }
    if (spot) out.push(spot);
  }
}

/** Window centre offsets (m from the bay centre) of a bay's grouped windows (shader: side / qx). */
function windowOffsets(cells: RunCells): number[] {
  const offsets: number[] = [];
  for (let side = 0; side < cells.group; side++) offsets.push((side - (cells.group - 1) * 0.5) * cells.pitch);
  return offsets;
}

/**
 * A row of wreaths hung in the first upper storey's windows (every window,
 * or every other bay), centred a little above the sash's meeting rail.
 */
function windowRowWreaths(run: FacadeRun, cells: RunCells, layout: FacadeLayout, everyOther: boolean, context: PlanContext, out: WreathSpot[]): void {
  const [sill, head] = windowSpan(layout);
  const y = layout.groundHeight + sill + (head - sill) * 0.56;
  const radius = THREE.MathUtils.clamp(cells.windowHalfWidth * 0.82, WINDOW_WREATH_MIN, WINDOW_WREATH_MAX);
  for (let cell = 0; cell < cells.count; cell++) {
    if (everyOther && cell % 2 === 1) continue;
    for (const offset of windowOffsets(cells)) {
      const spot = wreathAt(run, (cell + 0.5) * cells.width + offset, y, radius, context);
      if (spot) out.push(spot);
    }
  }
}

/**
 * Bulbs outlining the first upper storey's windows (every window, or every
 * other bay): a taut rectangle just outside each painted opening, its head
 * following the window's arch where it has one.
 */
function windowFrameStrands(run: FacadeRun, cells: RunCells, layout: FacadeLayout, everyOther: boolean, context: PlanContext, style: StrandStyle): LightStrand[] {
  const [sill, head] = windowSpan(layout);
  const bottom = layout.groundHeight + sill - FRAME_MARGIN;
  const rise = windowArchRise(layout, cells, 0);
  const spring = layout.groundHeight + head - rise;
  const half = cells.windowHalfWidth + FRAME_MARGIN;
  const strands: LightStrand[] = [];
  for (let cell = 0; cell < cells.count; cell++) {
    if (everyOther && cell % 2 === 1) continue;
    for (const offset of windowOffsets(cells)) {
      const u = (cell + 0.5) * cells.width + offset;
      if (u - half < RUN_END_MARGIN || u + half > run.length - RUN_END_MARGIN) continue;
      const anchors: [number, number][] = [[u - half, bottom], [u - half, spring]];
      if (rise > 0.01) {
        // Circular arch through both springing points with the painted rise (+ margin).
        const r = rise + FRAME_MARGIN;
        const radius = (half * half + r * r) / (2 * r);
        const centre = spring + r - radius;
        const sweep = Math.asin(Math.min(1, half / radius));
        for (let k = 1; k < 6; k++) {
          const angle = -sweep + (2 * sweep * k) / 6;
          anchors.push([u + Math.sin(angle) * radius, centre + Math.cos(angle) * radius]);
        }
      } else {
        anchors[1][1] += FRAME_MARGIN;
      }
      anchors.push([u + half, anchors[1][1]], [u + half, bottom], [u - half, bottom]);
      strands.push(...strandsFromAnchors(run, anchors, () => 0, context, style));
    }
  }
  return strands;
}

/** One wreath in a house's ground-floor window nearest the middle of the wall. */
function houseWreath(run: FacadeRun, cells: RunCells, layout: FacadeLayout, context: PlanContext, out: WreathSpot[]): void {
  const [sill, head] = windowSpan(layout);
  const y = sill + (head - sill) * 0.55;
  const cell = Math.floor(cells.count / 2);
  const radius = THREE.MathUtils.clamp(cells.windowHalfWidth * 0.8, WINDOW_WREATH_MIN, 0.4);
  const spot = wreathAt(run, (cell + 0.5) * cells.width, y, radius, context);
  if (spot) out.push(spot);
}

// =============================================================================
// Strand sampling (shared by the renderer and the tests)
// =============================================================================

/**
 * Point on a strand's span `span` at parameter `t` in [0, 1]: a parabola
 * hanging `sag` below the chord (a catenary with sag ≪ span looks the same).
 */
export function strandPoint(strand: LightStrand, span: number, t: number, out: [number, number, number]): [number, number, number] {
  const [ax, ay, az] = strand.anchors[span];
  const [bx, by, bz] = strand.anchors[span + 1];
  out[0] = ax + (bx - ax) * t;
  out[1] = ay + (by - ay) * t - strand.sags[span] * 4 * t * (1 - t);
  out[2] = az + (bz - az) * t;
  return out;
}

/**
 * Bulb parameters along a strand at roughly its pitch × `pitchScale`
 * metres: per span, the `t` values of its bulbs (evenly pitched, none on
 * the clips).
 */
export function strandBulbParams(strand: LightStrand, pitchScale = 1): number[][] {
  const spacing = strand.pitch * pitchScale;
  const params: number[][] = [];
  for (let span = 0; span < strand.sags.length; span++) {
    const [ax, ay, az] = strand.anchors[span];
    const [bx, by, bz] = strand.anchors[span + 1];
    const chord = Math.hypot(bx - ax, by - ay, bz - az);
    // Arc length of a shallow parabola: chord + 8/3 sag² / chord.
    const length = chord + (8 / 3) * (strand.sags[span] ** 2) / Math.max(chord, 1e-3);
    const count = Math.max(1, Math.round(length / spacing));
    const ts: number[] = [];
    for (let i = 0; i < count; i++) ts.push((i + 0.5) / count);
    params.push(ts);
  }
  return params;
}
