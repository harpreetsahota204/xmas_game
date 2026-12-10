import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { disposeObject3D } from '../utils/dispose';
import type { GameMap, RoadSegment } from './MapData';
import { DEFAULT_YETI_OPTIONS, Yeti, type YetiPath } from '../entities/Yeti';
import type { HouseSite } from './HouseSites';
import {
  CellGrid,
  cellKey,
  hash01,
  PointIndex,
  pointInPolygon,
  ringDistance,
  polygonArea,
  polygonBounds,
  polygonCentroid,
  PolygonIndex,
  RoadSurfaceIndex,
} from './MapSpatial';
import type { PropKit, PropModel, PropPart } from './PropKit';

/**
 * Street dressing: lamp posts, strung lights, snow drifts, park pines,
 * snowmen, mailboxes, the Old Market Square Christmas market (with its
 * nutcracker guards), The Forks rink with Santa's stable corner and ice
 * fishing on the river, the North Pole signpost at spawn, park igloos and
 * snowmen, parked snowmobiles and plows, the cottages that stand on small
 * OSM house lots, and a wandering park yeti — placed deterministically from
 * the real OSM map and drawn with instancing (the yeti is one SkinnedMesh).
 *
 * Art target: `docs/art/cartoon-noir-reference.jpg` — a narrow snowy street
 * dense with lamps, coloured bulbs strung across, warm pools of light on the
 * snow. The coziness comes from light, so every lamp gets three things:
 * emissive warm glass (visible from far away), a fake additive light pool on
 * the snow (cheap, everywhere), and — for the six lamps nearest the sleigh —
 * a real `PointLight` so the sleigh, walls and snow actually catch warm light.
 *
 * Determinism: every random choice comes from {@link hash01} of stable ids
 * (road index, station index, salt), never `Math.random`, so the layout is
 * identical on every load and one feature's tuning never reshuffles another.
 *
 * Draw cost: one `InstancedMesh` per prop part per 250 m chunk, so
 * off-screen chunks frustum-cull and chunks beyond the fog are hidden. High
 * poly props (lamps, pines, drifts, snowmen, mailboxes) render a few-dozen
 * triangle proxy in the chunks and full detail only for the K instances
 * nearest the sleigh (see {@link PropLayer}).
 *
 * Coordinates: local metres, +x east, +z south, ground at y = 0 (roads are
 * drawn by GroundDressing). Props are visual only (no collision);
 * cottages collide through their HouseSite box colliders, which the Game
 * registers with Rapier.
 */

// =============================================================================
// Tuning (real-world reasoning for every number)
// =============================================================================

/** Chunk edge (m): ~a downtown block pair; small enough that off-screen chunks cull. */
const CHUNK_SIZE = 250;
/** Chunks farther than this from the sleigh are hidden: the fog is opaque by 650 m. */
const PROP_VIEW_DISTANCE = 680;
/** Street furniture chunks hide beyond this (m): a 4.5 m post is ~10 px and half-fogged there. */
const DETAIL_VIEW_DISTANCE = 400;
/** Light pools fade into fog early; beyond this they'd only add faint discs on grey. */
const POOL_VIEW_DISTANCE = 380;
/** Chunk visibility is re-evaluated after the sleigh moves this far (m). */
const CHUNK_REFRESH_DISTANCE = 5;

/** Lamp post height (m): Exchange District ornamental posts are ~4–5 m. */
const LAMP_HEIGHT = 4.5;
/** Base lamp spacing along a street (m): Winnipeg downtown ornamental spacing ~26–32 m. */
const LAMP_SPACING = 29;
/** Per-road spacing jitter (± m) so parallel streets don't line up like a grid. */
const LAMP_SPACING_JITTER = 2.5;
/** Lamp set-back beyond the road edge (m): curb + furniture zone of the sidewalk. */
const LAMP_SETBACK = 1.2;
/** Full lamp density within this distance of spawn (m): the Exchange / downtown core. */
const DOWNTOWN_RADIUS = 700;
/** Beyond downtown keep every Nth station: outer streets are sparsely lit. */
const SPARSE_STATION_STRIDE = 3;
/** Minimum distance between lamps (m): dual carriageways and overlapping ways would double up. */
const LAMP_MIN_GAP = 9;
/** No lamps this close to an intersection centre (m): keeps crossings and turning paths open. */
const INTERSECTION_CLEARANCE = 6;
/** A lamp centre must sit this far off every road surface (m): the scaled base is ~0.85 m in radius. */
const LAMP_ROAD_CLEARANCE = 0.9;
/** A lamp centre must sit this far from any building wall (m). */
const LAMP_BUILDING_CLEARANCE = 0.8;
/** Road classes that never get kerb lamps: grade-separated expressways, bridges and their ramps. */
const UNLIT_CLASSES = new Set(['trunk', 'trunk_link', 'motorway', 'motorway_link']);

/** Strung lights only within this distance of spawn (m): the festive core around Old Market Square. */
const SPAN_RADIUS = 500;
/**
 * Streets that get strung lights. The brief names residential/tertiary/
 * secondary; primary is added because the spawn street (Main St area) is a
 * primary dual carriageway and the reference's signature must be in the
 * opening shot. Each carriageway is spanned separately (kerb to median).
 */
const SPAN_CLASSES = new Set(['residential', 'tertiary', 'secondary', 'primary', 'unclassified']);
/** A span partner lamp may sit this far (m) from the ideal mirrored kerb point. */
const SPAN_PARTNER_TOLERANCE = 4;
/** Festoon façade attachment height (m): top of the second storey (2 × 3.2 m). */
const FACADE_ATTACH_HEIGHT = 6.6;
/** How far behind a lamp (m) to look for a façade: sidewalk + setback. */
const FACADE_SEARCH_DISTANCE = 14;
/** Festoon low point never drops below this (m): chase camera rides at ≤3.4 m. */
const FESTOON_CLEARANCE = 4.6;
/** Longest festoon (m): kerb to kerb across a divided primary (~2 × 10 m + median). */
const SPAN_MAX_LENGTH = 32;
/** A lamp is in a median if road surface lies this far (m) behind it. */
const MEDIAN_PROBE = 3.5;
/** Max |cos| between span and street direction: spans cross within ~25° of square. */
const SPAN_MAX_SKEW = 0.42;
/** Mid-span sag of the catenary (m): a slack festive garland, not a taut cable. */
const SPAN_SAG = 1.2;
/** Bulb pitch along the wire (m): classic C9 strings are 30–60 cm. */
const BULB_SPACING = 0.6;
/** Bulb radius (m): oversized vs real C9 bulbs so they read at driving speed (cartoon licence). */
const BULB_RADIUS = 0.13;
/** Bulbs hang this far under the wire (m). */
const BULB_DROP = 0.09;
/** Wire radius (m): thin; the ink pass draws its cartoon line. */
const WIRE_RADIUS = 0.03;
/** Wire is attached this far above the lantern glass (m): the post's cap/finial. */
const WIRE_ATTACH_ABOVE_GLASS = 0.15;
/**
 * Reference's muted festive bulb colours (linear, >1 so they glow in the HDR
 * pass), each with its own gain: bloom keys on the brightest channel
 * (threshold 1.05), and the muted green's peak channel is low, so it needs
 * ~3.5x where the others bloom at 1.9x.
 */
const BULB_COLORS = (
  [
    [0xd8493a, 1.9],
    [0x4f9a4f, 3.5],
    [0xf2c14e, 1.9],
    [0x76a8dc, 1.9],
  ] as const
).map(([hex, gain]) => new THREE.Color(hex).multiplyScalar(gain));

/** Drift stations along each road (m): roughly one drift per 40 m of curb. */
const DRIFT_SPACING = 40;
/** Fraction of drift stations that get a drift downtown / beyond. */
const DRIFT_ACCEPT_DOWNTOWN = 0.75;
const DRIFT_ACCEPT_OUTER = 0.3;
/** Drift scale range: 0.6–1.2 of the 3.1 × 1.0 × 2.4 m source mound. */
const DRIFT_SCALE_MIN = 0.6;
const DRIFT_SCALE_MAX = 1.2;
/** Gap between road edge and the drift's near side (m): drifts sit on the curb, never in the lane. */
const DRIFT_CURB_GAP = 0.35;
/** Drift yaw jitter (± rad): plough windrows are roughly, not exactly, parallel to the curb. */
const DRIFT_YAW_JITTER = 0.25;
/** Minimum distance from a drift to a lamp (m), so mounds don't swallow lamp bases. */
const DRIFT_LAMP_GAP = 3.5;

/** Minimum pine spacing (m): Poisson-ish scatter, crowns (≈3.5 m wide) don't merge. */
const PINE_SPACING = 6;
/** One pine per this many m² of park: a snowy park, not a forest. */
const PINE_AREA_PER_TREE = 450;
/** Per-park and global pine caps: keeps the instance budget bounded on the 280,000 m² Forks site. */
const PINE_PER_PARK_MAX = 60;
const PINE_CAP = 450;
/** Pine scale range over the 5.8 m source (≈4.6–7.2 m trees). */
const PINE_SCALE_MIN = 0.8;
const PINE_SCALE_MAX = 1.25;
/** Pine trunks stay this far off roads / buildings (m): crown radius ≈ 2.2 m at max scale. */
const PINE_ROAD_CLEARANCE = 3;
const PINE_BUILDING_CLEARANCE = 2.5;

/** Snowmen: parks of at least this area (m²) within this distance of spawn get 1–2. */
const SNOWMAN_MIN_PARK_AREA = 1500;
const SNOWMAN_PARK_RADIUS = 1500;
const SNOWMAN_CAP = 14;

/** Mailboxes at a random subset of downtown intersections. */
const MAILBOX_RADIUS = 600;
const MAILBOX_CHANCE = 0.3;
const MAILBOX_CAP = 45;
/** Mailbox distance from the intersection centre (m): on the corner sidewalk. */
const MAILBOX_CORNER_DISTANCE = 10;

/**
 * Old Market Square set piece centre (local m). The map pipeline anchors
 * spawn on Old Market Square at local (-373, -601) (49.8994 N, 97.1382 W);
 * the OSM slice has no square polygon there, so a clearance search on the
 * map (distance to nearest building wall or road edge, 2 m grid) picked the
 * open lot right beside the anchor: (-363, -599) has ≥14 m clear in every
 * direction and sits ~25 m ahead-right of spawn, so the tree is in view as
 * the player sets off.
 */
const MARKET_CENTRE = new THREE.Vector2(-363, -599);
/** Centrepiece tree height (m): a 7 m civic tree. */
const MARKET_TREE_HEIGHT = 7;
/** Stall ring radius (m) and count: stalls (3.6 m wide) face the tree with walking room. */
const MARKET_STALL_RING = 9.5;
const MARKET_STALL_COUNT = 5;
/** Ice-star sculpture scale (source 1.66 m → ~3.3 m landmark) and distance from the tree (m). */
const MARKET_STAR_SCALE = 2;
const MARKET_STAR_RING = 6.2;
/** Reserved radius (m) around the market: lamps, drifts, mailboxes and trees keep out. */
const MARKET_RESERVED_RADIUS = 13;

/**
 * The Forks rink (local m). The Red–Assiniboine confluence is at about
 * (330, 890): the Assiniboine polygon's east tip meets the Forks park (the
 * 283,000 m² park polygon centred at (166, 614), bounded east by the Red).
 * Inside that park, a clearance search (≥15 m from the park edge, nearest to
 * the end of the Forks Market road loop at (330, 700)) found (340, 640): an
 * open lawn 31 m from any building or road, beside the market road so the
 * rink is visible on the drive in.
 */
const RINK_POSITION = new THREE.Vector2(340, 640);
/** Rink yaw: long axis parallel to the Forks Market road (heading ~15° south of east). */
const RINK_YAW = -0.255;
/** Rink scale: source 24 × 12 m → 30 × 15 m, a community-rink size. */
const RINK_SCALE = 1.25;
/** Reserved radius (m) around the rink for scatter props. */
const RINK_RESERVED_RADIUS = 22;

// ---- Cottages (real houses on small OSM lots; see HouseSites.ts) -----------

/**
 * Cottage LOD rings. Full detail (~4.6k tris, shadows) for the nearest 4
 * within 45 m — the houses beside the sleigh;
 * the ~1.3k-tri mid model for the next 16 within 110 m (no shadow pass:
 * mid houses are ≥ 1 block away, where the moon shadow is a few pixels);
 * the 16-tri gable proxy beyond, out to the fog, its lit windows (un-inked)
 * only within DETAIL_VIEW_DISTANCE.
 */
const COTTAGE_NEAR_COUNT = 4;
const COTTAGE_NEAR_RADIUS = 45;
const COTTAGE_MID_COUNT = 16;
const COTTAGE_MID_RADIUS = 110;

// ---- The Forks: Santa's stable corner + ice fishing on the river -----------

/**
 * Stable search rings (m from the rink centre): the stable (12 × 6 m) plus
 * its hay bales and display sleigh need a ~10 m clear radius on the Forks
 * lawn, beside the rink but outside its reserved circle.
 */
const STABLE_RINGS = [32, 38, 45, 53, 62];
const STABLE_CLEAR_RADIUS = 10;
/** The stable faces the nearest road but keeps this much lawn (m) in front of it. */
const STABLE_ROAD_GAP = 4;
/** Hay bales and the display sleigh, in the stable's frame (m; +Z = stable front). */
const STABLE_DRESSING: readonly { id: 'hay-bale' | 'display-sleigh'; x: number; z: number; yaw: number; scale: number }[] = [
  { id: 'hay-bale', x: -7.6, z: 2.4, yaw: 0.4, scale: 1 },
  { id: 'hay-bale', x: -7.9, z: 0.2, yaw: -0.3, scale: 0.9 },
  { id: 'hay-bale', x: 7.5, z: 2.1, yaw: 2.6, scale: 1 },
  { id: 'hay-bale', x: 5.1, z: 5.6, yaw: 1.2, scale: 0.85 },
  // Side-on in front of the stalls, so the gold scrollwork faces the road.
  { id: 'display-sleigh', x: -1.5, z: 6.2, yaw: Math.PI / 2, scale: 1.25 },
];
/** River ice sits on the water flats WorldBuilder draws at y = 0.03 (its WATER_Y). */
const RIVER_ICE_Y = 0.03;
/** Ice-fishing spots within this distance (m) of the Red–Assiniboine confluence at The Forks. */
const FISHING_CENTRE = new THREE.Vector2(330, 890);
const FISHING_RADIUS = 420;
/** Fishing spots: count, spacing (m) and clearance from the riverbank and bridges (m). */
const FISHING_COUNT = 8;
const FISHING_SPACING = 22;
const FISHING_SHORE_GAP = 9;
const FISHING_BRIDGE_GAP = 10;
/** Kit scale: the 1.4 m source slab → a 2.1 m patch, readable from the bank. */
const FISHING_SCALE = 1.5;
/** Ice blocks cut from each hole, stacked 2.5–4.5 m away. */
const ICE_BLOCKS_PER_SPOT = 3;

// ---- Old Market Square nutcrackers + spawn signpost --------------------------

/** Nutcracker statues: 0.4 m source × 8.5 = 3.4 m tall guards. */
const NUTCRACKER_SCALE = 8.5;
/**
 * Flanking spots: ±54° either side of the tree→spawn line, 4.6 m out —
 * clear of the tree skirt (~2.1 m), the star (6.2 m, on the line) and the
 * nearest stalls (9.5 m at ±36°), framing the tree for the arriving player.
 */
const NUTCRACKER_ANGLE = 0.95;
const NUTCRACKER_RING = 4.6;
/** North Pole signpost: 2.9 m source × 1.4 = a 4 m landmark on the spawn street's kerb. */
const SIGNPOST_SCALE = 1.4;
/** Signpost search window along the spawn street (m ahead of spawn): in the opening shot. */
const SIGNPOST_MIN_AHEAD = 16;
const SIGNPOST_MAX_AHEAD = 40;
/** Signpost post sits this far beyond the kerb (m): its arms (±1.2 m) stay over the sidewalk. */
const SIGNPOST_SETBACK = 1.8;
/** Min cosine between spawn heading and the street walked for the signpost (~45 degrees). */
const SIGNPOST_HEADING_COS = 0.7;

// ---- Parks: igloos, realistic snowmen, the yeti ------------------------------

/** Igloo houses (6 × 6 m with their snow apron): one per big park near the centre. */
const IGLOO_MIN_PARK_AREA = 4000;
const IGLOO_PARK_RADIUS = 1800;
const IGLOO_CAP = 8;
/** Realistic snowmen (1.6 m): one per park, near a path or street so drivers see them. */
const REAL_SNOWMAN_MIN_PARK_AREA = 1200;
const REAL_SNOWMAN_PARK_RADIUS = 2000;
const REAL_SNOWMAN_CAP = 14;
/** Yeti loop: radius (m) and the clearance its park clearing needs (m). */
const YETI_LOOP_RADIUS = 8;
const YETI_CLEAR_RADIUS = 13;
/** Yeti park must be at least this big (m²) and within this distance of spawn (m). */
const YETI_MIN_PARK_AREA = 2500;
const YETI_PARK_RADIUS = 1200;

// ---- Parked vehicles on residential kerbs ------------------------------------

/** Kerbside stations every this many metres along residential streets. */
const PARKED_SPACING = 55;
/** Chance a station gets a snowmobile / a plow, and global caps. */
const SNOWMOBILE_CHANCE = 0.22;
const PLOW_CHANCE = 0.07;
const SNOWMOBILE_CAP = 40;
const PLOW_CAP = 14;
/** Gap (m) between the road edge and the vehicle's street-side flank: parked at the kerb, off the lane. */
const PARKED_KERB_GAP = 0.35;
/** Streets that get parked vehicles. */
const PARKED_CLASSES = new Set(['residential', 'unclassified']);

/** Light pool decal radius (m): a 4.5 m lantern throws a ~6 m warm circle. */
const POOL_RADIUS = 6;
/** Pool height (m): above the road ribbon (0.05) to avoid z-fighting. */
const POOL_Y = 0.08;
/** Pool centre shift toward the street (m): lantern light spills onto the road. */
const POOL_STREET_SHIFT = 1;
/** Pool colour × opacity: warm sodium-gold, additive on cream snow. */
const POOL_COLOR = 0xffa040;
const POOL_OPACITY = 0.75;

/** Lamp halo billboard diameter (m) and colour: the soft glow around the glass. */
const LAMP_HALO_SIZE = 3.4;
const LAMP_HALO_COLOR = new THREE.Color(0xffb85a).multiplyScalar(2.2);
/** Bulb halo diameter (m) and strength relative to the bulb colour. */
const BULB_HALO_SIZE = 0.75;
const BULB_HALO_STRENGTH = 0.9;
/** Halos fade out between these camera distances (m), ahead of the fog's far end. */
const HALO_FADE_NEAR = 200;
const HALO_FADE_FAR = 640;
/**
 * Halos also fade in over these camera distances (m): a gliding sleigh's
 * camera can pass right by a lamp head, where a 3.4 m additive halo filled
 * the screen and the bloom turned the whole frame gold.
 */
const HALO_NEAR_HIDE = 2.5;
const HALO_NEAR_SHOW = 9;

/** Real light pool: the N lamps nearest the sleigh get a PointLight. */
const LAMP_LIGHT_COUNT = 6;
const LAMP_LIGHT_COLOR = 0xffc477;
/** Candela: ~1 lux on the snow under a 4 m head, ~2 on a wall 3 m away (moon key is 1.7). */
const LAMP_LIGHT_INTENSITY = 16;
/** Light reach (m) with physical decay 2. */
const LAMP_LIGHT_DISTANCE = 14;
/** Lights fade out between these sleigh distances (m) so reassignment never pops. */
const LAMP_LIGHT_FULL = 16;
const LAMP_LIGHT_FADE = 32;
/** Lamp lookup grid cell (m); the 3×3 neighbourhood covers > LAMP_LIGHT_FADE. */
const LAMP_GRID_CELL = 40;

/** Near-LOD reselection after the sleigh moves this far (m). */
const LOD_RESELECT_DISTANCE = 2.5;

// =============================================================================
// Public API
// =============================================================================

/** Placement counts and draw cost of the dressing. */
export interface DressingStats {
  lamps: number;
  spans: number;
  bulbs: number;
  drifts: number;
  pines: number;
  snowmen: number;
  mailboxes: number;
  stalls: number;
  /** Cottages standing on converted OSM house lots. */
  cottages: number;
  igloos: number;
  realSnowmen: number;
  nutcrackers: number;
  fishingKits: number;
  iceBlocks: number;
  hayBales: number;
  snowmobiles: number;
  plows: number;
  /** 1 if placed, else 0. */
  stable: number;
  displaySleigh: number;
  signpost: number;
  yeti: number;
  /** Mesh objects created (upper bound on colour-pass draw calls; most are culled). */
  drawCalls: number;
  /** Total instances across all instanced meshes. */
  instances: number;
}

/** A set-piece anchor: map position and facing (rad). */
export interface LandmarkSpot {
  x: number;
  z: number;
  yaw: number;
}

/** The first placement of each set piece / landmark prop (null when the map had no room). */
export interface DressingLandmarks {
  stable: LandmarkSpot | null;
  signpost: LandmarkSpot | null;
  /** Centre of the yeti's walking loop. */
  yeti: LandmarkSpot | null;
  nutcracker: LandmarkSpot | null;
  fishingKit: LandmarkSpot | null;
  igloo: LandmarkSpot | null;
  realSnowman: LandmarkSpot | null;
  snowmobile: LandmarkSpot | null;
  plow: LandmarkSpot | null;
}

/**
 * Builds and owns the festive street dressing.
 *
 * Usage (Game): construct before `toonifyScene`, add {@link group} to the
 * scene, register {@link edgeExcluded} with the ink pipeline, call
 * {@link update} every frame with the sleigh position, {@link dispose} on
 * teardown. Takes ownership of the kit's geometries and materials.
 */
export class StreetDressing {
  /** Root of everything the dressing draws (props, lights, decals). */
  readonly group = new THREE.Group();
  /** Objects that must not take ink outlines (pool decals, bulbs, halo billboards). */
  readonly edgeExcluded: readonly THREE.Object3D[];
  /** Placement counts and draw cost. */
  readonly stats: DressingStats;
  /** Where the set pieces landed (QA captures and tests frame shots with these). */
  readonly landmarks: DressingLandmarks;

  private readonly chunks: Chunk[] = [];
  private readonly chunkByKey = new Map<number, Chunk>();
  private readonly layers: PropLayer[] = [];
  private readonly lampLights: THREE.PointLight[] = [];
  /** The park yeti (one SkinnedMesh), or null if no park had a clearing. */
  private readonly yeti: Yeti | null;
  /** Lamp head positions, xyz per lamp (light anchors). */
  private readonly lampHeads: Float32Array;
  private readonly lampGrid: CellGrid<number>;
  private readonly poolTexture: THREE.CanvasTexture;
  private lastChunkX = Infinity;
  private lastChunkZ = Infinity;
  // Scratch for nearest-lamp selection (no per-frame allocation).
  private readonly nearestLamp = new Int32Array(LAMP_LIGHT_COUNT);
  private readonly nearestDistance = new Float32Array(LAMP_LIGHT_COUNT);

  /**
   * @param map - Processed OSM slice.
   * @param kit - Loaded prop kit; ownership of its GPU resources (and the
   *   yeti's scene) passes to the dressing.
   * @param viewScale - Multiplier on all chunk view distances and LOD rings
   *   (1 = desktop; the Game passes ~0.55 on the mobile tier, with fog
   *   pulled in to match).
   * @param houseSites - OSM house lots WorldBuilder left out of the extruded
   *   buildings; a cottage is instanced on each.
   */
  constructor(map: GameMap, kit: PropKit, private readonly viewScale = 1, houseSites: readonly HouseSite[] = []) {
    this.group.name = 'StreetDressing';
    const plan = planDressing(map, kit, houseSites);
    const excluded: THREE.Object3D[] = [];
    const models = kit.models;

    // --- Props (instanced, chunked, near/far LOD) ------------------------------
    const addLayer = (model: PropModel, placements: Placement[], options: LayerOptions): void => {
      if (placements.length === 0) return;
      const layer = new PropLayer(
        model,
        placements,
        options,
        (x, z, glow) => {
          const chunk = this.chunkAt(x, z);
          if (glow && options.farGlowDetail) return chunk.detail;
          if (options.pooled) return this.group;
          return options.detail ? chunk.detail : chunk.props;
        },
        this.group,
      );
      this.layers.push(layer);
      excluded.push(...layer.inkExcluded);
    };
    // Near-detail budgets: every full-detail instance is drawn up to three
    // times (colour, ink prepass, moon shadow), so a 3,432-tri lamp costs
    // ~10k tris. Counts are sized so the dressing stays under ~300k tris
    // per frame on the densest downtown street (measured at spawn).
    // Street furniture is a "detail" layer: beyond DETAIL_VIEW_DISTANCE a
    // lamp post is a few fogged pixels, and its halo (drawn to the fog
    // line) carries the read. Trees and set pieces stay visible to the fog.
    // Full-detail slot counts scale with the view tier (phones keep the
    // nearest few at full detail; the rest draw as cheap proxies).
    const near = (count: number): number => Math.max(1, Math.round(count * this.viewScale));
    addLayer(models['lamp-post'], plan.lamps, { castShadow: true, nearCount: near(10), nearRadius: 45 * this.viewScale, detail: true });
    addLayer(models.pine, plan.pines, { castShadow: true, nearCount: near(10), nearRadius: 50 * this.viewScale, detail: false });
    addLayer(models['snow-drift'], plan.drifts, { castShadow: false, nearCount: near(6), nearRadius: 30 * this.viewScale, detail: true });
    addLayer(models.snowman, plan.snowmen, { castShadow: false, nearCount: near(4), nearRadius: 40 * this.viewScale, detail: true });
    addLayer(models.mailbox, plan.mailboxes, { castShadow: false, nearCount: near(4), nearRadius: 35 * this.viewScale, detail: true });
    addLayer(models['xmas-tree'], [plan.marketTree], { castShadow: true, nearCount: 0, nearRadius: 0, detail: false });
    // Stalls (7.6k tris each) skip the shadow pass: at night their moon
    // shadow is invisible under the warm market light anyway.
    addLayer(models['market-stall'], plan.stalls, { castShadow: false, nearCount: 0, nearRadius: 0, detail: false });
    addLayer(models['ice-star'], plan.star ? [plan.star] : [], { castShadow: false, nearCount: 0, nearRadius: 0, detail: false });
    addLayer(models.rink, [plan.rink], { castShadow: false, nearCount: 0, nearRadius: 0, detail: false });

    // Cottages: three LOD rings (see COTTAGE_* constants). Far proxies sit
    // in the fog-distance chunks like the extruded houses they replace.
    addLayer(models['elf-cottage'], plan.cottages, {
      castShadow: true,
      nearCount: near(COTTAGE_NEAR_COUNT),
      nearRadius: COTTAGE_NEAR_RADIUS * this.viewScale,
      midCount: near(COTTAGE_MID_COUNT),
      midRadius: COTTAGE_MID_RADIUS * this.viewScale,
      midCastShadow: false,
      farCastShadow: false,
      farGlowDetail: true,
      farGlowInk: false,
      detail: false,
    });
    // Set pieces (one or two each, always full detail; chunk-culled).
    const single = (placement: Placement | null): Placement[] => (placement ? [placement] : []);
    addLayer(models['reindeer-stable'], single(plan.stable), { castShadow: true, nearCount: 0, nearRadius: 0, detail: false });
    addLayer(models['display-sleigh'], single(plan.displaySleigh), { castShadow: false, nearCount: 0, nearRadius: 0, detail: true });
    addLayer(models['hay-bale'], plan.hayBales, { castShadow: false, nearCount: 0, nearRadius: 0, detail: true });
    addLayer(models.nutcracker, plan.nutcrackers, { castShadow: true, nearCount: 2, nearRadius: 90 * this.viewScale, detail: false });
    addLayer(models['north-pole-signpost'], single(plan.signpost), { castShadow: true, nearCount: 0, nearRadius: 0, detail: true });
    // River camps: a handful of light props, full detail within the detail range.
    addLayer(models['ice-fishing-hole-kit'], plan.fishingKits, { castShadow: false, nearCount: 0, nearRadius: 0, detail: true });
    addLayer(models['ice-block'], plan.iceBlocks, { castShadow: false, nearCount: 0, nearRadius: 0, detail: true });
    // Park igloos (3k tris) swap to a dome proxy beyond a block.
    addLayer(models['igloo-house'], plan.igloos, { castShadow: false, nearCount: near(3), nearRadius: 80 * this.viewScale, detail: false, pooled: true, farGlowInk: false });
    // Realistic snowmen and parked vehicles: dozens spread over the map, so
    // near-detail slots + box/lathe proxies like the other street furniture.
    // Pooled: their far proxies share one mesh map-wide (see LayerOptions.pooled).
    addLayer(models['realistic-snowman'], plan.realSnowmen, { castShadow: false, nearCount: near(3), nearRadius: 45 * this.viewScale, detail: true, pooled: true, farGlowInk: false });
    addLayer(models.snowmobile, plan.snowmobiles, { castShadow: false, nearCount: near(4), nearRadius: 40 * this.viewScale, detail: true, pooled: true, farGlowInk: false });
    addLayer(models['snow-plow'], plan.plows, { castShadow: false, nearCount: near(2), nearRadius: 50 * this.viewScale, detail: true, pooled: true, farGlowInk: false });

    // The yeti: one animated SkinnedMesh walking its park loop.
    this.yeti = plan.yetiPath ? new Yeti(kit.yeti, plan.yetiPath, { ...DEFAULT_YETI_OPTIONS, viewDistance: DEFAULT_YETI_OPTIONS.viewDistance * this.viewScale }) : null;
    if (this.yeti) this.group.add(this.yeti.object);

    // --- Glow halos: camera-facing additive billboards (lamps + bulbs) ------
    const haloMaterial = createHaloMaterial();
    const haloGeometry = new THREE.PlaneGeometry(1, 1);
    this.buildLampHalos(plan.lampHeads, haloGeometry, haloMaterial, excluded);

    // --- Strung lights: wires (merged per chunk) + bulbs (instanced per chunk) ---
    const bulbCount = this.buildSpans(plan.spans, haloGeometry, haloMaterial, excluded);

    // --- Fake light pools under every lamp -----------------------------------
    this.poolTexture = createPoolTexture();
    this.buildPools(plan.lamps, plan.lampStreetDirs, excluded);

    // --- Real light pool: PointLights re-assigned to the nearest lamps -------
    this.lampHeads = plan.lampHeads;
    this.lampGrid = new CellGrid<number>(LAMP_GRID_CELL);
    for (let i = 0; i < plan.lamps.length; i++) {
      const x = plan.lampHeads[i * 3];
      const z = plan.lampHeads[i * 3 + 2];
      this.lampGrid.insertBox(x, z, x, z, i);
    }
    for (let i = 0; i < LAMP_LIGHT_COUNT; i++) {
      const light = new THREE.PointLight(LAMP_LIGHT_COLOR, 0, LAMP_LIGHT_DISTANCE, 2);
      light.name = `LampLight${i}`;
      // Lights are never hidden: toggling visibility changes the light count
      // and recompiles every shader. Unused lights get intensity 0 instead.
      this.lampLights.push(light);
      this.group.add(light);
    }

    for (const chunk of this.chunks) {
      this.group.add(chunk.props, chunk.detail, chunk.glow);
    }

    this.edgeExcluded = excluded;
    let drawCalls = 0;
    let instances = 0;
    this.group.traverse((object) => {
      if (object instanceof THREE.InstancedMesh) {
        drawCalls++;
        instances += object.count;
      } else if (object instanceof THREE.Mesh) {
        drawCalls++;
      }
    });
    this.stats = {
      lamps: plan.lamps.length,
      spans: plan.spans.length,
      bulbs: bulbCount,
      drifts: plan.drifts.length,
      pines: plan.pines.length,
      snowmen: plan.snowmen.length,
      mailboxes: plan.mailboxes.length,
      stalls: plan.stalls.length,
      cottages: plan.cottages.length,
      igloos: plan.igloos.length,
      realSnowmen: plan.realSnowmen.length,
      nutcrackers: plan.nutcrackers.length,
      fishingKits: plan.fishingKits.length,
      iceBlocks: plan.iceBlocks.length,
      hayBales: plan.hayBales.length,
      snowmobiles: plan.snowmobiles.length,
      plows: plan.plows.length,
      stable: plan.stable ? 1 : 0,
      displaySleigh: plan.displaySleigh ? 1 : 0,
      signpost: plan.signpost ? 1 : 0,
      yeti: this.yeti ? 1 : 0,
      drawCalls,
      instances,
    };
    const spot = (placement: Placement | null | undefined): LandmarkSpot | null =>
      placement ? { x: placement.x, z: placement.z, yaw: placement.yaw } : null;
    this.landmarks = {
      stable: spot(plan.stable),
      signpost: spot(plan.signpost),
      yeti: plan.yetiPath ? { x: plan.yetiPath.x, z: plan.yetiPath.z, yaw: 0 } : null,
      nutcracker: spot(plan.nutcrackers[0]),
      fishingKit: spot(plan.fishingKits[0]),
      igloo: spot(plan.igloos[0]),
      realSnowman: spot(plan.realSnowmen[0]),
      snowmobile: spot(plan.snowmobiles[0]),
      plow: spot(plan.plows[0]),
    };
  }

  /**
   * Per-frame update: chunk visibility by distance, near/mid/far LOD swaps,
   * the six warm PointLights and the yeti's walk. Allocation-free.
   *
   * @param sleighPosition - Current sleigh position (world space).
   * @param delta - Animation time step (s); 0 freezes the yeti (reduced motion, test states).
   */
  update(sleighPosition: THREE.Vector3, delta = 0): void {
    const x = sleighPosition.x;
    const z = sleighPosition.z;

    // Chunk visibility (hide what the fog fully hides anyway).
    const dxLast = x - this.lastChunkX;
    const dzLast = z - this.lastChunkZ;
    if (dxLast * dxLast + dzLast * dzLast > CHUNK_REFRESH_DISTANCE * CHUNK_REFRESH_DISTANCE) {
      this.lastChunkX = x;
      this.lastChunkZ = z;
      for (let i = 0; i < this.chunks.length; i++) {
        const chunk = this.chunks[i];
        // Distance from the sleigh to the chunk's square footprint.
        const minX = chunk.ix * CHUNK_SIZE;
        const minZ = chunk.iz * CHUNK_SIZE;
        const ox = Math.max(minX - x, 0, x - (minX + CHUNK_SIZE));
        const oz = Math.max(minZ - z, 0, z - (minZ + CHUNK_SIZE));
        const distance = Math.hypot(ox, oz);
        chunk.props.visible = distance < PROP_VIEW_DISTANCE * this.viewScale;
        chunk.detail.visible = distance < DETAIL_VIEW_DISTANCE * this.viewScale;
        chunk.glow.visible = distance < POOL_VIEW_DISTANCE * this.viewScale;
      }
    }

    for (let i = 0; i < this.layers.length; i++) this.layers[i].update(x, z);
    this.updateLampLights(x, z);
    this.yeti?.update(delta, x, z);
  }

  /** Frees every geometry, material, texture and instance buffer the dressing owns. */
  dispose(): void {
    this.yeti?.dispose();
    this.group.traverse((object) => {
      if (object instanceof THREE.InstancedMesh) object.dispose();
      if (object instanceof THREE.PointLight) object.dispose();
    });
    disposeObject3D(this.group);
    this.poolTexture.dispose();
    this.group.clear();
    this.layers.length = 0;
    this.chunks.length = 0;
    this.chunkByKey.clear();
  }

  /** Chunk containing a world position, created on first use. */
  private chunkAt(x: number, z: number): Chunk {
    const ix = Math.floor(x / CHUNK_SIZE);
    const iz = Math.floor(z / CHUNK_SIZE);
    const key = cellKey(ix, iz);
    let chunk = this.chunkByKey.get(key);
    if (!chunk) {
      chunk = { ix, iz, props: new THREE.Group(), detail: new THREE.Group(), glow: new THREE.Group() };
      chunk.detail.name = `DressingDetail(${ix},${iz})`;
      chunk.props.name = `DressingChunk(${ix},${iz})`;
      chunk.glow.name = `DressingPools(${ix},${iz})`;
      this.chunkByKey.set(key, chunk);
      this.chunks.push(chunk);
    }
    return chunk;
  }

  /**
   * Builds the strung lights: per chunk, one merged mesh of thin wire tubes
   * and one InstancedMesh of glowing bulbs coloured through `instanceColor`.
   *
   * @returns Total bulb count.
   */
  private buildSpans(
    spans: Span[],
    haloGeometry: THREE.BufferGeometry,
    haloMaterial: THREE.Material,
    excluded: THREE.Object3D[],
  ): number {
    const wireMaterial = new THREE.MeshStandardMaterial({ color: 0x1d1a18, roughness: 0.9 });
    // Unlit (toonify leaves MeshBasicMaterial alone): bulbs are light sources.
    const bulbMaterial = new THREE.MeshBasicMaterial({ color: 0xffffff });
    // An icosahedron is a round enough blob for an unlit 11 cm bulb (20 tris).
    const bulbGeometry = new THREE.IcosahedronGeometry(BULB_RADIUS, 0);

    const byChunk = new Map<Chunk, Span[]>();
    for (const span of spans) {
      const chunk = this.chunkAt((span.ax + span.bx) / 2, (span.az + span.bz) / 2);
      const list = byChunk.get(chunk) ?? [];
      list.push(span);
      byChunk.set(chunk, list);
    }

    const point = new THREE.Vector3();
    const matrix = new THREE.Matrix4();
    const haloScale = new THREE.Vector3(BULB_HALO_SIZE, BULB_HALO_SIZE, BULB_HALO_SIZE);
    const haloColor = new THREE.Color();
    let total = 0;
    for (const [chunk, list] of byChunk) {
      const tubes: THREE.BufferGeometry[] = [];
      let bulbs = 0;
      for (const span of list) bulbs += bulbCountFor(span);
      const bulbMesh = new THREE.InstancedMesh(bulbGeometry, bulbMaterial, bulbs);
      bulbMesh.name = 'StringBulbs';
      const haloMesh = new THREE.InstancedMesh(haloGeometry, haloMaterial, bulbs);
      haloMesh.name = 'StringBulbHalos';
      let slot = 0;
      for (const span of list) {
        // Wire: catenary approximated by a parabola (sag ≪ span length).
        const curvePoints: THREE.Vector3[] = [];
        for (let i = 0; i <= 8; i++) curvePoints.push(spanPoint(span, i / 8, 0, new THREE.Vector3()));
        const tube = new THREE.TubeGeometry(new THREE.CatmullRomCurve3(curvePoints), 12, WIRE_RADIUS, 3, false);
        tube.deleteAttribute('uv');
        tubes.push(tube);
        // Bulbs: evenly pitched, colour sequence offset per span.
        const count = bulbCountFor(span);
        for (let i = 0; i < count; i++) {
          spanPoint(span, (i + 0.5) / count, BULB_DROP, point);
          const color = BULB_COLORS[(i + span.colorPhase) % BULB_COLORS.length];
          matrix.makeTranslation(point.x, point.y, point.z);
          bulbMesh.setMatrixAt(slot, matrix);
          bulbMesh.setColorAt(slot, color);
          matrix.scale(haloScale);
          haloMesh.setMatrixAt(slot, matrix);
          haloMesh.setColorAt(slot, haloColor.copy(color).multiplyScalar(BULB_HALO_STRENGTH));
          slot++;
        }
      }
      bulbMesh.computeBoundingSphere();
      haloMesh.computeBoundingSphere();
      haloMesh.renderOrder = 2;
      chunk.props.add(bulbMesh, haloMesh);
      // Bulbs and halos take no ink: a black outline would swallow an 11 cm
      // light, and a halo is a camera-facing quad, not a surface.
      excluded.push(bulbMesh, haloMesh);
      total += bulbs;

      const wires = mergeGeometries(tubes, false);
      for (const tube of tubes) tube.dispose();
      if (wires) {
        const wireMesh = new THREE.Mesh(wires, wireMaterial);
        wireMesh.name = 'StringWires';
        chunk.props.add(wireMesh);
      }
    }
    if (byChunk.size === 0) {
      wireMaterial.dispose();
      bulbMaterial.dispose();
      bulbGeometry.dispose();
    }
    return total;
  }

  /** One InstancedMesh per chunk of warm halo billboards around the lamp glass. */
  private buildLampHalos(
    heads: Float32Array,
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    excluded: THREE.Object3D[],
  ): void {
    const byChunk = new Map<Chunk, number[]>();
    for (let i = 0; i < heads.length / 3; i++) {
      const chunk = this.chunkAt(heads[i * 3], heads[i * 3 + 2]);
      const list = byChunk.get(chunk) ?? [];
      list.push(i);
      byChunk.set(chunk, list);
    }
    const matrix = new THREE.Matrix4();
    for (const [chunk, indices] of byChunk) {
      const mesh = new THREE.InstancedMesh(geometry, material, indices.length);
      mesh.name = 'LampHalos';
      indices.forEach((lamp, slot) => {
        matrix.makeScale(LAMP_HALO_SIZE, LAMP_HALO_SIZE, LAMP_HALO_SIZE);
        matrix.setPosition(heads[lamp * 3], heads[lamp * 3 + 1], heads[lamp * 3 + 2]);
        mesh.setMatrixAt(slot, matrix);
        mesh.setColorAt(slot, LAMP_HALO_COLOR);
      });
      mesh.computeBoundingSphere();
      mesh.renderOrder = 2;
      chunk.props.add(mesh);
      excluded.push(mesh);
    }
  }

  /**
   * One InstancedMesh per chunk of soft additive warm discs on the ground,
   * centred under each lamp and shifted toward its street.
   */
  private buildPools(lamps: Placement[], streetDirs: Float32Array, excluded: THREE.Object3D[]): void {
    const geometry = new THREE.PlaneGeometry(POOL_RADIUS * 2, POOL_RADIUS * 2);
    geometry.rotateX(-Math.PI / 2); // lie flat, facing up
    const material = new THREE.MeshBasicMaterial({
      map: this.poolTexture,
      color: POOL_COLOR,
      transparent: true,
      opacity: POOL_OPACITY,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      // Fog would add fog-blue in additive blending; chunks beyond
      // POOL_VIEW_DISTANCE are hidden instead.
      fog: false,
    });
    const byChunk = new Map<Chunk, number[]>();
    lamps.forEach((lamp, index) => {
      const chunk = this.chunkAt(lamp.x, lamp.z);
      const list = byChunk.get(chunk) ?? [];
      list.push(index);
      byChunk.set(chunk, list);
    });
    const matrix = new THREE.Matrix4();
    for (const [chunk, indices] of byChunk) {
      const mesh = new THREE.InstancedMesh(geometry, material, indices.length);
      mesh.name = 'LampPools';
      indices.forEach((lampIndex, slot) => {
        const lamp = lamps[lampIndex];
        const x = lamp.x + streetDirs[lampIndex * 2] * POOL_STREET_SHIFT;
        const z = lamp.z + streetDirs[lampIndex * 2 + 1] * POOL_STREET_SHIFT;
        matrix.makeTranslation(x, POOL_Y, z);
        mesh.setMatrixAt(slot, matrix);
      });
      mesh.computeBoundingSphere();
      // Decals draw after the opaque world; they never cast or take shadows.
      mesh.renderOrder = 1;
      chunk.glow.add(mesh);
      excluded.push(mesh);
    }
  }

  /**
   * Moves the PointLight pool onto the lamps nearest the sleigh, fading
   * each light by distance so reassignment is invisible.
   */
  private updateLampLights(x: number, z: number): void {
    let found = 0;
    const ix = Math.floor(x / LAMP_GRID_CELL);
    const iz = Math.floor(z / LAMP_GRID_CELL);
    for (let cz = iz - 1; cz <= iz + 1; cz++) {
      for (let cx = ix - 1; cx <= ix + 1; cx++) {
        const cell = this.lampGrid.cellAt(cx, cz);
        if (!cell) continue;
        for (let k = 0; k < cell.length; k++) {
          const lamp = cell[k];
          const dx = this.lampHeads[lamp * 3] - x;
          const dz = this.lampHeads[lamp * 3 + 2] - z;
          const d2 = dx * dx + dz * dz;
          found = insertNearest(this.nearestLamp, this.nearestDistance, found, lamp, d2);
        }
      }
    }
    for (let i = 0; i < LAMP_LIGHT_COUNT; i++) {
      const light = this.lampLights[i];
      if (i >= found) {
        light.intensity = 0;
        continue;
      }
      const lamp = this.nearestLamp[i];
      light.position.set(this.lampHeads[lamp * 3], this.lampHeads[lamp * 3 + 1], this.lampHeads[lamp * 3 + 2]);
      const distance = Math.sqrt(this.nearestDistance[i]);
      const fade = THREE.MathUtils.clamp((LAMP_LIGHT_FADE - distance) / (LAMP_LIGHT_FADE - LAMP_LIGHT_FULL), 0, 1);
      light.intensity = LAMP_LIGHT_INTENSITY * fade;
    }
  }
}

// =============================================================================
// Instanced prop layer with near/far LOD
// =============================================================================

/** One placed instance: ground position, yaw (rad, +Z model front) and uniform scale. */
interface Placement {
  x: number;
  y: number;
  z: number;
  yaw: number;
  scale: number;
}

/** Per-layer draw options. */
interface LayerOptions {
  /** Whether full-detail (near) instances cast moon shadows (lamps and trees yes; small props no). */
  castShadow: boolean;
  /** Full-detail instances drawn near the sleigh (0 = always full detail). */
  nearCount: number;
  /** Radius (m) within which instances may be drawn at full detail. */
  nearRadius: number;
  /** Small street furniture: chunks culled at DETAIL_VIEW_DISTANCE instead of the fog line. */
  detail: boolean;
  /**
   * Mid-detail slots (the model's `lod` parts) for the instances nearest
   * the sleigh after the near set, within {@link midRadius} (default 0).
   */
  midCount?: number;
  /** Radius (m) of the mid ring (≥ nearRadius). */
  midRadius?: number;
  /** Shadow casting of mid instances (default: castShadow). */
  midCastShadow?: boolean;
  /** Shadow casting of far chunk instances (default: castShadow). */
  farCastShadow?: boolean;
  /**
   * Pool the far body parts (proxies) map-wide: one mesh per part for the
   * whole map instead of one per chunk, trading chunk culling (cheap for
   * proxies of a few to a few dozen tris) for one draw call where there
   * would be a dozen. Glow parts follow {@link farGlowDetail}.
   */
  pooled?: boolean;
  /**
   * Put far glow parts in the chunk's detail group (culled at
   * DETAIL_VIEW_DISTANCE): lit windows beyond that are sub-pixel specks,
   * so the proxies carry the silhouette alone out to the fog.
   */
  farGlowDetail?: boolean;
  /**
   * Whether far glow parts get ink outlines (default true). Off for lit
   * windows a block or more away: their outline is a sub-pixel smudge and
   * skipping the ink prepass saves a draw call per mesh.
   */
  farGlowInk?: boolean;
}

/**
 * One family of far meshes (body or glow parts) of a {@link PropLayer}: the
 * instances are split into buckets (one per parent group), each drawn by one
 * InstancedMesh per part.
 */
interface FarSet {
  /** Per instance: index into {@link meshes}. */
  bucket: Int32Array;
  /** Per instance: its slot within the bucket's meshes. */
  slot: Int32Array;
  /** Per bucket: one mesh per part. */
  meshes: THREE.InstancedMesh[][];
}

/** Spatial chunk: three groups with their own cull distances. */
interface Chunk {
  ix: number;
  iz: number;
  /** Trees, set pieces, festoons, halos: culled at PROP_VIEW_DISTANCE. */
  props: THREE.Group;
  /** Lamp posts, drifts, mailboxes, snowmen: culled at DETAIL_VIEW_DISTANCE. */
  detail: THREE.Group;
  /** Light-pool decals: culled at POOL_VIEW_DISTANCE. */
  glow: THREE.Group;
}

/**
 * Draws every placement of one prop at up to three levels of detail.
 *
 * - **Far** (per chunk, or map-wide when pooled): one InstancedMesh per
 *   part — the proxy plus the glow parts (of the mid model if there is
 *   one, so far cottages keep their lit windows) for props with a proxy;
 *   every part otherwise. Glow parts may live in a nearer-culled group
 *   ({@link LayerOptions.farGlowDetail}) and skip the ink pass
 *   ({@link LayerOptions.farGlowInk}), exposed via {@link inkExcluded}.
 * - **Near** (global, `nearCount` slots): every full-detail part for the
 *   instances nearest the sleigh within `nearRadius`.
 * - **Mid** (global, `midCount` slots, props with a `lod` model): the LOD
 *   parts for the next-nearest instances within `midRadius`.
 *
 * An instance promoted to near or mid has its slot in every far mesh of
 * its chunk collapsed to a zero matrix, restored when it drops back, so no
 * instance is ever drawn twice. Reselection happens only after the sleigh
 * moves {@link LOD_RESELECT_DISTANCE}.
 */
class PropLayer {
  private readonly matrices: Float32Array;
  private readonly xs: Float32Array;
  private readonly zs: Float32Array;
  /** Far meshes of each chunk bucket; an instance has the same slot in each of its bucket's meshes. */
  private readonly farSets: FarSet[] = [];
  /** Far glow meshes that should skip the ink prepass (see LayerOptions.farGlowInk). */
  readonly inkExcluded: THREE.InstancedMesh[] = [];
  private readonly nearMeshes: THREE.InstancedMesh[] = [];
  private readonly midMeshes: THREE.InstancedMesh[] = [];
  private readonly nearCapacity: number;
  private readonly midCapacity: number;
  private readonly nearRadius2: number;
  private readonly selectRadius2: number;
  /** Per instance: 0 = far, 1 = promoted (near or mid); 2 transiently during update. */
  private readonly promoted: Uint8Array;
  private readonly promotedIds: Int32Array;
  private promotedCount = 0;
  private readonly nearIds: Int32Array;
  private readonly midIds: Int32Array;
  private readonly bestIds: Int32Array;
  private readonly bestDistance: Float32Array;
  private lastX = Infinity;
  private lastZ = Infinity;
  private readonly zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);
  private readonly scratch = new THREE.Matrix4();

  constructor(
    model: PropModel,
    placements: Placement[],
    options: LayerOptions,
    chunkGroupAt: (x: number, z: number, glow: boolean) => THREE.Group,
    nearParent: THREE.Group,
  ) {
    const count = placements.length;
    this.matrices = new Float32Array(count * 16);
    this.xs = new Float32Array(count);
    this.zs = new Float32Array(count);
    const lod = model.proxy !== null && options.nearCount > 0;
    const mid = lod && model.lod !== null && (options.midCount ?? 0) > 0;
    this.nearCapacity = lod ? options.nearCount : 0;
    this.midCapacity = mid ? options.midCount ?? 0 : 0;
    this.nearRadius2 = options.nearRadius * options.nearRadius;
    const selectRadius = mid ? Math.max(options.nearRadius, options.midRadius ?? 0) : options.nearRadius;
    this.selectRadius2 = selectRadius * selectRadius;
    const capacity = this.nearCapacity + this.midCapacity;
    this.promoted = new Uint8Array(lod ? count : 0);
    this.promotedIds = new Int32Array(capacity);
    this.nearIds = new Int32Array(this.nearCapacity);
    this.midIds = new Int32Array(this.midCapacity);
    this.bestIds = new Int32Array(capacity);
    this.bestDistance = new Float32Array(capacity);

    const position = new THREE.Vector3();
    const rotation = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    const up = new THREE.Vector3(0, 1, 0);
    placements.forEach((placement, index) => {
      position.set(placement.x, placement.y, placement.z);
      rotation.setFromAxisAngle(up, placement.yaw);
      scale.setScalar(placement.scale);
      this.scratch.compose(position, rotation, scale);
      this.scratch.toArray(this.matrices, index * 16);
      this.xs[index] = placement.x;
      this.zs[index] = placement.z;
    });

    // Far layer: body parts (proxy, or the full model) and glow parts each
    // bucketed by the group chunkGroupAt picks for them (chunk, detail
    // group, or one map-wide bucket when pooled).
    const farGlow = (model.lod && mid ? model.lod : model.parts).filter((part) => part.kind === 'glow');
    const farBody: PropPart[] = lod && model.proxy ? [model.proxy] : model.parts.filter((part) => part.kind !== 'glow');
    const farShadow = options.farCastShadow ?? options.castShadow;
    for (const [parts, glow] of [[farBody, false], [farGlow, true]] as const) {
      if (parts.length === 0) continue;
      const set: FarSet = { bucket: new Int32Array(count), slot: new Int32Array(count), meshes: [] };
      const buckets = new Map<THREE.Group, number[]>();
      for (let i = 0; i < count; i++) {
        const group = chunkGroupAt(this.xs[i], this.zs[i], glow);
        const list = buckets.get(group) ?? [];
        list.push(i);
        buckets.set(group, list);
      }
      for (const [group, indices] of buckets) {
        const bucket = set.meshes.length;
        indices.forEach((instance, slot) => {
          set.bucket[instance] = bucket;
          set.slot[instance] = slot;
        });
        const meshes: THREE.InstancedMesh[] = [];
        for (const part of parts) {
          const mesh = this.createMesh(part, indices.length, farShadow);
          mesh.name = `${model.id}-far`;
          indices.forEach((instance, slot) => {
            this.scratch.fromArray(this.matrices, instance * 16);
            mesh.setMatrixAt(slot, this.scratch);
          });
          mesh.computeBoundingSphere();
          group.add(mesh);
          meshes.push(mesh);
          if (glow && options.farGlowInk === false) this.inkExcluded.push(mesh);
        }
        set.meshes.push(meshes);
      }
      this.farSets.push(set);
    }

    // Near and mid layers: filled by update().
    const addTier = (parts: readonly PropPart[], slots: number, castShadow: boolean, tier: string, out: THREE.InstancedMesh[]): void => {
      for (const part of parts) {
        const mesh = this.createMesh(part, slots, castShadow);
        mesh.count = 0;
        mesh.name = `${model.id}-${tier}`;
        out.push(mesh);
        nearParent.add(mesh);
      }
    };
    if (lod) addTier(model.parts, this.nearCapacity, options.castShadow, 'near', this.nearMeshes);
    if (mid && model.lod) addTier(model.lod, this.midCapacity, options.midCastShadow ?? options.castShadow, 'mid', this.midMeshes);
  }

  private createMesh(part: PropPart, count: number, castShadow: boolean): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(part.geometry, part.material, count);
    mesh.castShadow = castShadow && part.kind !== 'glow';
    mesh.receiveShadow = part.kind !== 'glow';
    return mesh;
  }

  /** Re-selects the near and mid sets around (x, z) and swaps LODs (allocation-free). */
  update(x: number, z: number): void {
    if (this.nearMeshes.length === 0) return;
    const dxLast = x - this.lastX;
    const dzLast = z - this.lastZ;
    if (dxLast * dxLast + dzLast * dzLast < LOD_RESELECT_DISTANCE * LOD_RESELECT_DISTANCE) return;
    this.lastX = x;
    this.lastZ = z;

    // Top-K nearest within the selection radius (linear scan: ≤ a few
    // thousand points, and only every LOD_RESELECT_DISTANCE metres of travel).
    let found = 0;
    for (let i = 0; i < this.xs.length; i++) {
      const dx = this.xs[i] - x;
      const dz = this.zs[i] - z;
      const d2 = dx * dx + dz * dz;
      if (d2 > this.selectRadius2) continue;
      found = insertNearest(this.bestIds, this.bestDistance, found, i, d2);
    }

    // Split nearest-first into near (within nearRadius) then mid slots; the
    // rest stay far. Diff against the previous promotion: newly promoted →
    // hide its far copies; mark kept = 2; previously promoted and still 1 →
    // dropped back → restore its far copies.
    let nearFound = 0;
    let midFound = 0;
    for (let j = 0; j < found; j++) {
      const id = this.bestIds[j];
      if (nearFound < this.nearCapacity && this.bestDistance[j] <= this.nearRadius2) this.nearIds[nearFound++] = id;
      else if (midFound < this.midCapacity) this.midIds[midFound++] = id;
      else continue;
      if (this.promoted[id] === 0) this.setFarMatrix(id, this.zeroMatrix);
      this.promoted[id] = 2;
    }
    for (let j = 0; j < this.promotedCount; j++) {
      const id = this.promotedIds[j];
      if (this.promoted[id] === 1) {
        this.scratch.fromArray(this.matrices, id * 16);
        this.setFarMatrix(id, this.scratch);
        this.promoted[id] = 0;
      }
    }
    this.promotedCount = 0;
    for (let j = 0; j < nearFound; j++) this.markPromoted(this.nearIds[j]);
    for (let j = 0; j < midFound; j++) this.markPromoted(this.midIds[j]);

    this.fillTier(this.nearMeshes, this.nearIds, nearFound);
    this.fillTier(this.midMeshes, this.midIds, midFound);
  }

  private markPromoted(id: number): void {
    this.promoted[id] = 1;
    this.promotedIds[this.promotedCount++] = id;
  }

  /** Copies the selected instances' matrices into one tier's meshes. */
  private fillTier(meshes: readonly THREE.InstancedMesh[], ids: Int32Array, count: number): void {
    for (const mesh of meshes) {
      const array = mesh.instanceMatrix.array as Float32Array;
      for (let j = 0; j < count; j++) {
        const source = ids[j] * 16;
        const target = j * 16;
        for (let k = 0; k < 16; k++) array[target + k] = this.matrices[source + k];
      }
      mesh.count = count;
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere(); // keeps frustum culling valid for the moving set
    }
  }

  /** Writes `matrix` into an instance's slot in every far mesh of its chunk. */
  private setFarMatrix(id: number, matrix: THREE.Matrix4): void {
    for (let s = 0; s < this.farSets.length; s++) {
      const set = this.farSets[s];
      for (const mesh of set.meshes[set.bucket[id]]) {
        mesh.setMatrixAt(set.slot[id], matrix);
        mesh.instanceMatrix.needsUpdate = true;
      }
    }
  }
}

/**
 * Inserts (id, distance²) into a sorted top-K list.
 *
 * @returns The new list length.
 */
function insertNearest(ids: Int32Array, distances: Float32Array, length: number, id: number, d2: number): number {
  const capacity = ids.length;
  if (capacity === 0) return 0;
  if (length === capacity && d2 >= distances[length - 1]) return length;
  let i = length < capacity ? length : capacity - 1;
  while (i > 0 && distances[i - 1] > d2) {
    distances[i] = distances[i - 1];
    ids[i] = ids[i - 1];
    i--;
  }
  distances[i] = d2;
  ids[i] = id;
  return length < capacity ? length + 1 : length;
}

// =============================================================================
// Strung light spans
// =============================================================================

/** A sagging string of bulbs between two attachment points. */
interface Span {
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  sag: number;
  /** Colour sequence offset so neighbouring spans don't repeat in lockstep. */
  colorPhase: number;
}

function bulbCountFor(span: Span): number {
  const length = Math.hypot(span.bx - span.ax, span.bz - span.az);
  return Math.max(3, Math.round(length / BULB_SPACING));
}

/** Point at parameter t on the span's parabola, dropped by `drop` metres. */
function spanPoint(span: Span, t: number, drop: number, out: THREE.Vector3): THREE.Vector3 {
  return out.set(
    span.ax + (span.bx - span.ax) * t,
    span.ay + (span.by - span.ay) * t - 4 * span.sag * t * (1 - t) - drop,
    span.az + (span.bz - span.az) * t,
  );
}

/**
 * Additive, camera-facing glow billboard for instanced halos.
 *
 * Each instance's translation is the halo centre and its matrix scale the
 * diameter; the quad is expanded in view space so it always faces the
 * camera. Colour comes from `instanceColor` (HDR, so halos can bloom past
 * 1.0 in the linear colour pass). Halos fade out with camera distance
 * instead of fogging, because fog in additive blending would add fog-blue.
 */
function createHaloMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uFadeNear: { value: HALO_FADE_NEAR },
      uFadeFar: { value: HALO_FADE_FAR },
      uNearHide: { value: HALO_NEAR_HIDE },
      uNearShow: { value: HALO_NEAR_SHOW },
    },
    vertexShader: /* glsl */ `
      uniform float uFadeNear;
      uniform float uFadeFar;
      uniform float uNearHide;
      uniform float uNearShow;
      varying vec2 vUv;
      varying vec3 vColor;
      void main() {
        vUv = uv;
        #ifdef USE_INSTANCING_COLOR
          vColor = instanceColor;
        #else
          vColor = vec3(1.0);
        #endif
        #ifdef USE_INSTANCING
          vec4 centre = modelViewMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
          float size = length(instanceMatrix[0].xyz);
        #else
          vec4 centre = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
          float size = 1.0;
        #endif
        vColor *= (1.0 - smoothstep(uFadeNear, uFadeFar, -centre.z)) * smoothstep(uNearHide, uNearShow, -centre.z);
        // Pull the quad toward the camera by a fifth of its size so the glow
        // blooms over the lantern frame / bulb instead of hiding behind it.
        centre.xyz += normalize(-centre.xyz) * size * 0.2;
        centre.xy += position.xy * size;
        gl_Position = projectionMatrix * centre;
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vColor;
      void main() {
        float d = length(vUv - 0.5) * 2.0;
        // Soft falloff with a brighter core: lantern glow seen through cold air.
        float glow = pow(max(1.0 - d, 0.0), 1.7);
        gl_FragColor = vec4(vColor * glow, 1.0);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
}

/** Soft radial warm gradient for the light-pool decals (white; tinted by the material). */
function createPoolTexture(): THREE.CanvasTexture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  if (context) {
    const gradient = context.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    // Bright core, long soft falloff: lantern light on snow has no hard edge.
    gradient.addColorStop(0, 'rgba(255,255,255,1)');
    gradient.addColorStop(0.3, 'rgba(255,255,255,0.6)');
    gradient.addColorStop(0.65, 'rgba(255,255,255,0.18)');
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    context.fillStyle = gradient;
    context.fillRect(0, 0, size, size);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

// =============================================================================
// Placement planning (deterministic, map-driven)
// =============================================================================

/** Everything the dressing places, before any mesh is built. */
interface DressingPlan {
  lamps: Placement[];
  /** Unit direction from each lamp toward its street (x, z per lamp). */
  lampStreetDirs: Float32Array;
  /** Lamp head (lantern centre) positions, xyz per lamp. */
  lampHeads: Float32Array;
  spans: Span[];
  drifts: Placement[];
  pines: Placement[];
  snowmen: Placement[];
  mailboxes: Placement[];
  marketTree: Placement;
  stalls: Placement[];
  star: Placement | null;
  rink: Placement;
  /** Cottages on converted house lots (HouseSites). */
  cottages: Placement[];
  /** Santa's stable corner at The Forks (stable, hay bales, display sleigh). */
  stable: Placement | null;
  hayBales: Placement[];
  displaySleigh: Placement | null;
  /** Ice-fishing spots and cut ice blocks on the frozen river near The Forks. */
  fishingKits: Placement[];
  iceBlocks: Placement[];
  /** Nutcracker guards flanking the Old Market Square tree. */
  nutcrackers: Placement[];
  /** North Pole signpost on the spawn street. */
  signpost: Placement | null;
  igloos: Placement[];
  realSnowmen: Placement[];
  snowmobiles: Placement[];
  plows: Placement[];
  /** The yeti's walking loop in a downtown park. */
  yetiPath: YetiPath | null;
}

/** A circle that scatter props keep out of (set pieces). */
interface Reserved {
  x: number;
  z: number;
  radius: number;
}

/**
 * Plans every placement from the map (see the tuning constants for the rules).
 */
function planDressing(map: GameMap, kit: PropKit, houseSites: readonly HouseSite[]): DressingPlan {
  const [spawnX, spawnZ] = map.meta.spawn;
  const roadIndex = new RoadSurfaceIndex(map.roads);
  const buildings = new PolygonIndex(map.buildings.map((building) => building.footprint), 20, 3);
  const water = new PolygonIndex(map.water.map((area) => area.points), 50, 1);
  const intersections = findIntersections(map.roads);
  const reserved: Reserved[] = [
    { x: MARKET_CENTRE.x, z: MARKET_CENTRE.y, radius: MARKET_RESERVED_RADIUS },
    { x: RINK_POSITION.x, z: RINK_POSITION.y, radius: RINK_RESERVED_RADIUS },
  ];
  const inReserved = (x: number, z: number, pad: number): boolean =>
    reserved.some((zone) => Math.hypot(x - zone.x, z - zone.z) < zone.radius + pad);
  const fromSpawn = (x: number, z: number): number => Math.hypot(x - spawnX, z - spawnZ);
  const parks = map.parks
    .map((park, id) => ({ id, points: park.points, area: polygonArea(park.points), centre: polygonCentroid(park.points) }))
    .sort((a, b) => fromSpawn(a.centre[0], a.centre[1]) - fromSpawn(b.centre[0], b.centre[1]));

  // ---- Set-piece sites first, so street furniture and trees keep out -------
  /** True if a disc of `radius` at (x, z) is clear of buildings and water (probe ring + centre). */
  const discClear = (x: number, z: number, radius: number): boolean => {
    if (buildings.blocked(x, z, 1) || water.blocked(x, z, 1)) return false;
    for (let k = 0; k < 12; k++) {
      const angle = (k / 12) * Math.PI * 2;
      const px = x + Math.cos(angle) * radius;
      const pz = z + Math.sin(angle) * radius;
      if (buildings.blocked(px, pz, 0.5) || water.blocked(px, pz, 0.5)) return false;
    }
    return true;
  };
  const nearestRoad: [number, number] = [0, 0];
  const stable = planStable(roadIndex, discClear, nearestRoad);
  if (stable) reserved.push({ x: stable.x, z: stable.z, radius: STABLE_CLEAR_RADIUS });
  const yetiPath = planYetiPath(parks, roadIndex, discClear, fromSpawn);
  if (yetiPath) reserved.push({ x: yetiPath.x, z: yetiPath.z, radius: YETI_CLEAR_RADIUS });

  // ---- Lamps (+ strung light spans) ----------------------------------------
  const lampModel = kit.models['lamp-post'];
  const lampScale = LAMP_HEIGHT / lampModel.size.y;
  const glow = lampModel.glowBounds;
  // Lantern centre and wire attachment in the lamp's local frame (scaled).
  const glassCentre = glow ? glow.getCenter(new THREE.Vector3()).multiplyScalar(lampScale) : new THREE.Vector3(0, LAMP_HEIGHT * 0.88, 0);
  const attachHeight = (glow ? glow.max.y * lampScale : LAMP_HEIGHT * 0.92) + WIRE_ATTACH_ABOVE_GLASS;

  const lamps: Placement[] = [];
  const streetDirs: number[] = [];
  const heads: number[] = [];
  const lampPoints = new PointIndex(LAMP_MIN_GAP);
  const spans: Span[] = [];
  const spanStations: { roadId: number; station: number; x: number; z: number; nx: number; nz: number; offset: number; width: number }[] = [];

  /**
   * Tries to place one lamp at a kerb point, applying every lamp rule in
   * order (intersection, road surface, building, water, set-piece, median,
   * spacing). Lamp ids match `lampPoints` ids (both insertion-ordered).
   * @returns The new lamp's index, or -1 if a rule rejected the spot.
   */
  const tryLamp = (x: number, z: number, towardX: number, towardZ: number): number => {
    if (intersections.hasWithin(x, z, INTERSECTION_CLEARANCE)) return -1;
    if (roadIndex.surfaceDistance(x, z) < LAMP_ROAD_CLEARANCE) return -1;
    if (buildings.blocked(x, z, LAMP_BUILDING_CLEARANCE)) return -1;
    if (water.blocked(x, z, 0)) return -1;
    if (inReserved(x, z, 0)) return -1;
    // Medians: road surface just behind the lamp means it would stand between
    // two carriageways. Kerb-side lamps only, so the street vista stays open
    // down the middle like the reference (festoons then span kerb to kerb).
    if (roadIndex.surfaceDistance(x - towardX * MEDIAN_PROBE, z - towardZ * MEDIAN_PROBE) < 0) return -1;
    if (lampPoints.hasWithin(x, z, LAMP_MIN_GAP)) return -1;
    lampPoints.add(x, z);
    // Face the street: model +Z toward the road centreline.
    const yaw = Math.atan2(towardX, towardZ);
    lamps.push({ x, y: 0, z, yaw, scale: lampScale });
    streetDirs.push(towardX, towardZ);
    const cos = Math.cos(yaw);
    const sin = Math.sin(yaw);
    // R_y(yaw) applied to the lantern's local offset.
    heads.push(x + glassCentre.x * cos + glassCentre.z * sin, glassCentre.y, z - glassCentre.x * sin + glassCentre.z * cos);
    return lamps.length - 1;
  };

  map.roads.forEach((road, roadId) => {
    if (UNLIT_CLASSES.has(road.class)) return;
    const spacing = LAMP_SPACING + (hash01(roadId, 0, 11) * 2 - 1) * LAMP_SPACING_JITTER;
    // Start offset: clear of the way's first node (usually an intersection).
    const start = INTERSECTION_CLEARANCE + hash01(roadId, 0, 12) * spacing * 0.5;
    const offset = road.width / 2 + LAMP_SETBACK;
    // Festoons every 2nd or 3rd lamp pair, chosen per street; every 2nd in
    // the downtown core (≤250 m: the opening shot), 2nd or 3rd beyond.
    const spanStride = fromSpawn(road.points[0][0], road.points[0][1]) < 250 || hash01(roadId, 0, 13) < 0.5 ? 2 : 3;
    const spanPhase = Math.floor(hash01(roadId, 0, 14) * spanStride);
    walkRoad(road, start, spacing, (x, z, tx, tz, station) => {
      const distance = fromSpawn(x, z);
      if (distance > DOWNTOWN_RADIUS && station % SPARSE_STATION_STRIDE !== 0) return;
      // Left normal (-tz, tx); lamps on both sides, each facing the street.
      const nx = -tz;
      const nz = tx;
      tryLamp(x + nx * offset, z + nz * offset, -nx, -nz);
      tryLamp(x - nx * offset, z - nz * offset, nx, nz);
      if (distance < SPAN_RADIUS && SPAN_CLASSES.has(road.class) && station % spanStride === spanPhase) {
        spanStations.push({ roadId, station, x, z, nx, nz, offset, width: road.width });
      }
    });
  });

  // Spans are paired after every lamp exists, by position rather than by
  // station: on a dual carriageway the lamp facing this kerb stands across
  // both carriageways (median lamps are skipped), and on a street whose
  // ways were split the partner may belong to another way.
  const spanPairs = new Set<string>();
  const attachA = new THREE.Vector3();
  const attachB = new THREE.Vector3();
  /**
   * Attachment point for one end of a festoon: on the façade behind the lamp
   * (walking away from the street until a building is hit), at
   * FACADE_ATTACH_HEIGHT or just under the roofline; else the lamp top.
   * @returns true when a façade was found.
   */
  const facadeAttach = (lamp: number, out: THREE.Vector3): boolean => {
    const backX = -streetDirs[lamp * 2];
    const backZ = -streetDirs[lamp * 2 + 1];
    // 25 cm steps with a 15 cm margin: the tie-off lands 5–40 cm off the
    // wall, so the wire visibly meets the brickwork.
    for (let reach = 0.25; reach <= FACADE_SEARCH_DISTANCE; reach += 0.25) {
      const px = lamps[lamp].x + backX * reach;
      const pz = lamps[lamp].z + backZ * reach;
      const building = buildings.hit(px, pz, 0.15);
      if (building < 0) continue;
      const height = Math.min(FACADE_ATTACH_HEIGHT, map.buildings[building].height - 0.6);
      if (height < FESTOON_CLEARANCE + 0.8) break; // too low to hang from (a kiosk, a garage)
      out.set(px - backX * 0.1, height, pz - backZ * 0.1);
      return true;
    }
    out.set(heads[lamp * 3], attachHeight, heads[lamp * 3 + 2]);
    return false;
  };
  for (const { roadId, station, x, z, nx, nz, offset, width } of spanStations) {
    // Anchor on whichever kerb has a lamp here, then look straight across.
    let anchor = lampPoints.nearest(x + nx * offset, z + nz * offset, SPAN_PARTNER_TOLERANCE);
    let acrossX = -nx;
    let acrossZ = -nz;
    if (anchor < 0) {
      anchor = lampPoints.nearest(x - nx * offset, z - nz * offset, SPAN_PARTNER_TOLERANCE);
      acrossX = nx;
      acrossZ = nz;
    }
    if (anchor < 0) continue;
    const anchorX = lamps[anchor].x;
    const anchorZ = lamps[anchor].z;
    let partner = -1;
    for (let reach = width + 1; reach <= SPAN_MAX_LENGTH && partner < 0; reach += 1.5) {
      const candidate = lampPoints.nearest(anchorX + acrossX * reach, anchorZ + acrossZ * reach, SPAN_PARTNER_TOLERANCE);
      if (candidate >= 0 && candidate !== anchor) partner = candidate;
    }
    if (partner < 0) continue;
    // Must cross the street roughly square-on, like a real festoon.
    const dx = heads[partner * 3] - heads[anchor * 3];
    const dz = heads[partner * 3 + 2] - heads[anchor * 3 + 2];
    const length = Math.hypot(dx, dz);
    if (length < width || Math.abs((dx * nz - dz * nx) / length) > SPAN_MAX_SKEW) continue;
    // Never string a festoon through a building (lamps on parallel streets).
    let blocked = false;
    for (let k = 1; k < 6 && !blocked; k++) {
      blocked = buildings.blocked(heads[anchor * 3] + (dx * k) / 6, heads[anchor * 3 + 2] + (dz * k) / 6, 0);
    }
    if (blocked) continue;
    const key = anchor < partner ? `${anchor}:${partner}` : `${partner}:${anchor}`;
    if (spanPairs.has(key)) continue;
    // Festoons hang façade to façade, high over the road as in the
    // reference (and above the 2.6–3.4 m chase camera); a side with no
    // façade behind its lamp ties off to the lamp top instead. Streets with
    // no façade on either side get no festoon.
    const a = facadeAttach(anchor, attachA);
    const b = facadeAttach(partner, attachB);
    if (!a && !b) continue;
    spanPairs.add(key);
    const span: Span = {
      ax: attachA.x, ay: attachA.y, az: attachA.z,
      bx: attachB.x, by: attachB.y, bz: attachB.z,
      sag: 0,
      colorPhase: Math.floor(hash01(roadId, station, 15) * BULB_COLORS.length),
    };
    // Sag grows with span length but the low point never drops below the
    // clearance height (it would hit the camera); tied-to-lamp spans hang tauter.
    const spanLength = Math.hypot(span.bx - span.ax, span.bz - span.az);
    const wanted = SPAN_SAG * THREE.MathUtils.clamp(spanLength / 14, 0.6, 1.4);
    const lowestEnd = Math.min(span.ay, span.by);
    span.sag = Math.max(0.15, Math.min(wanted, lowestEnd - FESTOON_CLEARANCE + (Math.abs(span.ay - span.by) / 2)));
    spans.push(span);
  }

  // ---- Snow drifts along curbs ---------------------------------------------
  const driftModel = kit.models['snow-drift'];
  const drifts: Placement[] = [];
  map.roads.forEach((road, roadId) => {
    if (UNLIT_CLASSES.has(road.class)) return; // no curbs on expressway decks
    walkRoad(road, DRIFT_SPACING / 2, DRIFT_SPACING, (x, z, tx, tz, station) => {
      const accept = fromSpawn(x, z) < DOWNTOWN_RADIUS ? DRIFT_ACCEPT_DOWNTOWN : DRIFT_ACCEPT_OUTER;
      if (hash01(roadId, station, 21) > accept) return;
      const side = hash01(roadId, station, 22) < 0.5 ? 1 : -1;
      const scale = DRIFT_SCALE_MIN + hash01(roadId, station, 23) * (DRIFT_SCALE_MAX - DRIFT_SCALE_MIN);
      const halfDepth = (driftModel.size.z / 2) * scale;
      const halfLength = (driftModel.size.x / 2) * scale;
      const offset = road.width / 2 + DRIFT_CURB_GAP + halfDepth;
      const nx = -tz * side;
      const nz = tx * side;
      const cx = x + nx * offset;
      const cz = z + nz * offset;
      if (intersections.hasWithin(cx, cz, INTERSECTION_CLEARANCE + halfLength)) return;
      // Check the centre, both ends and the street-side face: never on any road.
      for (const [px, pz] of [
        [cx, cz],
        [cx + tx * halfLength, cz + tz * halfLength],
        [cx - tx * halfLength, cz - tz * halfLength],
        [cx - nx * halfDepth, cz - nz * halfDepth],
      ]) {
        if (roadIndex.surfaceDistance(px, pz) < 0.2) return;
        if (buildings.blocked(px, pz, 0.4)) return;
      }
      if (water.blocked(cx, cz, 0) || inReserved(cx, cz, halfLength)) return;
      // Not in a median: road just beyond the drift's back means it sits between carriageways.
      if (roadIndex.surfaceDistance(cx + nx * (halfDepth + MEDIAN_PROBE), cz + nz * (halfDepth + MEDIAN_PROBE)) < 0) return;
      if (lampPoints.hasWithin(cx, cz, DRIFT_LAMP_GAP)) return;
      const yaw = Math.atan2(-tz, tx) + (hash01(roadId, station, 24) * 2 - 1) * DRIFT_YAW_JITTER;
      drifts.push({ x: cx, y: 0, z: cz, yaw, scale });
    });
  });

  // ---- Parks: pines and snowmen --------------------------------------------
  const pines: Placement[] = [];
  const snowmen: Placement[] = [];
  const pinePoints = new PointIndex(PINE_SPACING);
  for (const park of parks) {
    if (pines.length >= PINE_CAP) break;
    const target = Math.min(PINE_PER_PARK_MAX, Math.floor(park.area / PINE_AREA_PER_TREE), PINE_CAP - pines.length);
    if (target <= 0) continue;
    const [minX, minZ, maxX, maxZ] = polygonBounds(park.points);
    let placed = 0;
    // Dart throwing: ~8 attempts per tree gives a Poisson-ish scatter.
    for (let attempt = 0; attempt < target * 8 && placed < target; attempt++) {
      const x = minX + hash01(park.id, attempt, 31) * (maxX - minX);
      const z = minZ + hash01(park.id, attempt, 32) * (maxZ - minZ);
      if (!pointInPolygon(x, z, park.points)) continue;
      if (pinePoints.hasWithin(x, z, PINE_SPACING)) continue;
      if (roadIndex.surfaceDistance(x, z) < PINE_ROAD_CLEARANCE) continue;
      if (buildings.blocked(x, z, PINE_BUILDING_CLEARANCE)) continue;
      if (water.blocked(x, z, 1) || inReserved(x, z, 3)) continue;
      pinePoints.add(x, z);
      const scale = PINE_SCALE_MIN + hash01(park.id, attempt, 33) * (PINE_SCALE_MAX - PINE_SCALE_MIN);
      pines.push({ x, y: 0, z, yaw: hash01(park.id, attempt, 34) * Math.PI * 2, scale });
      placed++;
    }
  }
  for (const park of parks) {
    if (snowmen.length >= SNOWMAN_CAP) break;
    if (park.area < SNOWMAN_MIN_PARK_AREA) continue;
    if (fromSpawn(park.centre[0], park.centre[1]) > SNOWMAN_PARK_RADIUS) continue;
    const wanted = park.area > 10000 ? 2 : 1;
    const [minX, minZ, maxX, maxZ] = polygonBounds(park.points);
    let placed = 0;
    for (let attempt = 0; attempt < 60 && placed < wanted; attempt++) {
      const x = minX + hash01(park.id, attempt, 41) * (maxX - minX);
      const z = minZ + hash01(park.id, attempt, 42) * (maxZ - minZ);
      if (!pointInPolygon(x, z, park.points)) continue;
      if (pinePoints.hasWithin(x, z, 3)) continue;
      const roadGap = roadIndex.surfaceDistance(x, z);
      // Near a path or street (2–25 m) so drivers actually see them.
      if (roadGap < 2 || roadGap > 25) continue;
      if (buildings.blocked(x, z, 1.5) || water.blocked(x, z, 1) || inReserved(x, z, 2)) continue;
      pinePoints.add(x, z);
      snowmen.push({ x, y: 0, z, yaw: hash01(park.id, attempt, 43) * Math.PI * 2, scale: 1 });
      placed++;
    }
  }

  // ---- Parks: igloo houses and realistic snowmen ------------------------------
  /** Yaw that turns a park prop's front (+Z) toward the nearest road, else a hashed angle. */
  const faceRoad = (x: number, z: number, fallback: number): number => {
    const road = roadIndex.nearest(x, z, nearestRoad);
    return Number.isFinite(road.distance) ? Math.atan2(nearestRoad[0] - x, nearestRoad[1] - z) : fallback;
  };
  const igloos: Placement[] = [];
  for (const park of parks) {
    if (igloos.length >= IGLOO_CAP) break;
    if (park.area < IGLOO_MIN_PARK_AREA || fromSpawn(park.centre[0], park.centre[1]) > IGLOO_PARK_RADIUS) continue;
    const [minX, minZ, maxX, maxZ] = polygonBounds(park.points);
    for (let attempt = 0; attempt < 80; attempt++) {
      const x = minX + hash01(park.id, attempt, 71) * (maxX - minX);
      const z = minZ + hash01(park.id, attempt, 72) * (maxZ - minZ);
      // The igloo and its snow apron are ~6 m across: 4 m inside the park
      // edge, 5–35 m from a road (clear of it, but in view), no pine within 5.5 m.
      if (!pointInPolygon(x, z, park.points) || ringDistance(x, z, park.points) < 4) continue;
      const roadGap = roadIndex.surfaceDistance(x, z);
      if (roadGap < 5 || roadGap > 35) continue;
      if (pinePoints.hasWithin(x, z, 5.5) || inReserved(x, z, 4) || !discClear(x, z, 4)) continue;
      pinePoints.add(x, z);
      igloos.push({ x, y: 0, z, yaw: faceRoad(x, z, hash01(park.id, attempt, 73) * Math.PI * 2), scale: 1 });
      break;
    }
  }
  const realSnowmen: Placement[] = [];
  for (const park of parks) {
    if (realSnowmen.length >= REAL_SNOWMAN_CAP) break;
    if (park.area < REAL_SNOWMAN_MIN_PARK_AREA || fromSpawn(park.centre[0], park.centre[1]) > REAL_SNOWMAN_PARK_RADIUS) continue;
    const [minX, minZ, maxX, maxZ] = polygonBounds(park.points);
    for (let attempt = 0; attempt < 60; attempt++) {
      const x = minX + hash01(park.id, attempt, 81) * (maxX - minX);
      const z = minZ + hash01(park.id, attempt, 82) * (maxZ - minZ);
      if (!pointInPolygon(x, z, park.points)) continue;
      // Near a path or street (2.5–20 m) so drivers see the face, never on it.
      const roadGap = roadIndex.surfaceDistance(x, z);
      if (roadGap < 2.5 || roadGap > 20) continue;
      if (pinePoints.hasWithin(x, z, 3) || inReserved(x, z, 2) || !discClear(x, z, 1.5)) continue;
      pinePoints.add(x, z);
      realSnowmen.push({ x, y: 0, z, yaw: faceRoad(x, z, 0), scale: 1.15 });
      break;
    }
  }

  // ---- Mailboxes at downtown corners ---------------------------------------
  const mailboxes: Placement[] = [];
  intersections.forEach((ix, iz, id) => {
    if (mailboxes.length >= MAILBOX_CAP) return;
    if (fromSpawn(ix, iz) > MAILBOX_RADIUS || hash01(id, 0, 51) > MAILBOX_CHANCE) return;
    const startAngle = hash01(id, 0, 52) * Math.PI * 2;
    for (let k = 0; k < 8; k++) {
      const angle = startAngle + (k * Math.PI) / 4;
      const x = ix + Math.cos(angle) * MAILBOX_CORNER_DISTANCE;
      const z = iz + Math.sin(angle) * MAILBOX_CORNER_DISTANCE;
      const roadGap = roadIndex.surfaceDistance(x, z);
      // On the sidewalk: off the road but within 3 m of it.
      if (roadGap < 0.8 || roadGap > 3) continue;
      if (buildings.blocked(x, z, 0.5) || water.blocked(x, z, 0) || inReserved(x, z, 1)) continue;
      if (lampPoints.hasWithin(x, z, 2.5)) continue;
      // Not in a median or traffic island: road just beyond it (away from the corner) rules it out.
      const awayX = Math.cos(angle);
      const awayZ = Math.sin(angle);
      if (roadIndex.surfaceDistance(x + awayX * MEDIAN_PROBE, z + awayZ * MEDIAN_PROBE) < 0) continue;
      mailboxes.push({ x, y: 0, z, yaw: Math.atan2(ix - x, iz - z), scale: 1 });
      break;
    }
  });

  // ---- Old Market Square set piece -----------------------------------------
  const treeModel = kit.models['xmas-tree'];
  const marketTree: Placement = {
    x: MARKET_CENTRE.x, y: 0, z: MARKET_CENTRE.y, yaw: 0.4, scale: MARKET_TREE_HEIGHT / treeModel.size.y,
  };
  const stallModel = kit.models['market-stall'];
  const stalls: Placement[] = [];
  const stallHalfDiagonal = Math.hypot(stallModel.size.x, stallModel.size.z) / 2;
  // Ring orientation: the first stall faces away from spawn so the open side
  // of the ring (and the star) faces the arriving player.
  const towardSpawn = Math.atan2(spawnZ - MARKET_CENTRE.y, spawnX - MARKET_CENTRE.x);
  const stallAngles: number[] = [];
  for (let k = 0; k < MARKET_STALL_COUNT; k++) {
    const angle = towardSpawn + ((k + 0.5) * Math.PI * 2) / MARKET_STALL_COUNT;
    const x = MARKET_CENTRE.x + Math.cos(angle) * MARKET_STALL_RING;
    const z = MARKET_CENTRE.y + Math.sin(angle) * MARKET_STALL_RING;
    // Validate the stall footprint against the real map before committing.
    if (roadIndex.surfaceDistance(x, z) < stallHalfDiagonal + 0.5) continue;
    if (buildings.blocked(x, z, stallHalfDiagonal + 0.3)) continue;
    stalls.push({ x, y: 0, z, yaw: Math.atan2(MARKET_CENTRE.x - x, MARKET_CENTRE.y - z), scale: 1 });
    stallAngles.push(angle);
  }
  // Star between the tree and spawn, in the gap the ring leaves open there.
  const starX = MARKET_CENTRE.x + Math.cos(towardSpawn) * MARKET_STAR_RING;
  const starZ = MARKET_CENTRE.y + Math.sin(towardSpawn) * MARKET_STAR_RING;
  const star: Placement | null =
    roadIndex.surfaceDistance(starX, starZ) > 1.5 && !buildings.blocked(starX, starZ, 1)
      ? { x: starX, y: 0, z: starZ, yaw: Math.atan2(spawnX - starX, spawnZ - starZ), scale: MARKET_STAR_SCALE }
      : null;
  // Festive strings radiating from the tree top to each stall roof.
  const treeTop = MARKET_TREE_HEIGHT * 0.86;
  const roofHeight = stallModel.size.y * 0.92;
  stalls.forEach((stall, k) => {
    spans.push({
      ax: MARKET_CENTRE.x, ay: treeTop, az: MARKET_CENTRE.y,
      bx: stall.x, by: roofHeight, bz: stall.z,
      sag: 0.5, colorPhase: k % BULB_COLORS.length,
    });
  });

  // Nutcracker guards either side of the tree, facing the arriving player.
  const nutcrackers: Placement[] = [];
  for (const side of [-1, 1]) {
    const angle = towardSpawn + side * NUTCRACKER_ANGLE;
    const x = MARKET_CENTRE.x + Math.cos(angle) * NUTCRACKER_RING;
    const z = MARKET_CENTRE.y + Math.sin(angle) * NUTCRACKER_RING;
    if (roadIndex.surfaceDistance(x, z) < 1.5 || buildings.blocked(x, z, 1)) continue;
    nutcrackers.push({ x, y: 0, z, yaw: Math.atan2(spawnX - x, spawnZ - z), scale: NUTCRACKER_SCALE });
  }

  // ---- North Pole signpost on the spawn street's kerb ------------------------
  const signpost = planSignpost(map, roadIndex, (x, z) =>
    !buildings.blocked(x, z, 1.2) && !water.blocked(x, z, 0) && !inReserved(x, z, 1.5) &&
    !lampPoints.hasWithin(x, z, 3) && !intersections.hasWithin(x, z, INTERSECTION_CLEARANCE));

  // ---- The Forks rink --------------------------------------------------------
  const rink: Placement = { x: RINK_POSITION.x, y: 0, z: RINK_POSITION.y, yaw: RINK_YAW, scale: RINK_SCALE };

  // ---- Santa's stable corner: hay bales and the display sleigh ----------------
  const hayBales: Placement[] = [];
  let displaySleigh: Placement | null = null;
  if (stable) {
    const cos = Math.cos(stable.yaw);
    const sin = Math.sin(stable.yaw);
    for (const item of STABLE_DRESSING) {
      // Stable frame → world: R_y(yaw)·(x, 0, z).
      const x = stable.x + item.x * cos + item.z * sin;
      const z = stable.z - item.x * sin + item.z * cos;
      if (roadIndex.surfaceDistance(x, z) < 1.5 || !discClear(x, z, 1)) continue;
      const placement = { x, y: 0, z, yaw: stable.yaw + item.yaw, scale: item.scale };
      if (item.id === 'hay-bale') hayBales.push(placement);
      else displaySleigh = placement;
    }
  }

  // ---- Ice fishing on the frozen river by The Forks ----------------------------
  const fishingKits: Placement[] = [];
  const iceBlocks: Placement[] = [];
  const fishingPoints = new PointIndex(FISHING_SPACING);
  /** Distance (m) from (x, z) to the bank of the river it is on, or -1 if on land. */
  const onRiver = (x: number, z: number): number => {
    const id = water.hit(x, z, 0);
    return id < 0 ? -1 : ringDistance(x, z, map.water[id].points);
  };
  for (let attempt = 0; attempt < 600 && fishingKits.length < FISHING_COUNT; attempt++) {
    const angle = hash01(attempt, 0, 101) * Math.PI * 2;
    const reach = Math.sqrt(hash01(attempt, 0, 102)) * FISHING_RADIUS;
    const x = FISHING_CENTRE.x + Math.cos(angle) * reach;
    const z = FISHING_CENTRE.y + Math.sin(angle) * reach;
    if (onRiver(x, z) < FISHING_SHORE_GAP) continue;
    // Bridges are roads over the river: keep the camps out from under them.
    if (roadIndex.surfaceDistance(x, z) < FISHING_BRIDGE_GAP || fishingPoints.hasWithin(x, z, FISHING_SPACING)) continue;
    fishingPoints.add(x, z);
    fishingKits.push({ x, y: RIVER_ICE_Y, z, yaw: hash01(attempt, 0, 103) * Math.PI * 2, scale: FISHING_SCALE });
    for (let b = 0; b < ICE_BLOCKS_PER_SPOT; b++) {
      const around = hash01(attempt, b, 104) * Math.PI * 2;
      const distance = 2.5 + hash01(attempt, b, 105) * 2;
      const bx = x + Math.cos(around) * distance;
      const bz = z + Math.sin(around) * distance;
      if (onRiver(bx, bz) < 2 || roadIndex.surfaceDistance(bx, bz) < FISHING_BRIDGE_GAP) continue;
      iceBlocks.push({ x: bx, y: RIVER_ICE_Y, z: bz, yaw: hash01(attempt, b, 106) * Math.PI, scale: 0.8 + hash01(attempt, b, 107) * 0.35 });
    }
  }

  // ---- Parked snowmobiles and plows on residential kerbs -----------------------
  const snowmobiles: Placement[] = [];
  const plows: Placement[] = [];
  const driftPoints = new PointIndex(10);
  for (const drift of drifts) driftPoints.add(drift.x, drift.z);
  const parkedPoints = new PointIndex(12);
  map.roads.forEach((road, roadId) => {
    if (!PARKED_CLASSES.has(road.class)) return;
    walkRoad(road, PARKED_SPACING / 2, PARKED_SPACING, (x, z, tx, tz, station) => {
      const roll = hash01(roadId, station, 91);
      const plow = roll < PLOW_CHANCE && plows.length < PLOW_CAP;
      if (!plow && (roll >= PLOW_CHANCE + SNOWMOBILE_CHANCE || snowmobiles.length >= SNOWMOBILE_CAP)) return;
      const size = kit.models[plow ? 'snow-plow' : 'snowmobile'].size;
      const halfWidth = size.x / 2;
      const halfLength = size.z / 2;
      // Side +1 = right of travel (-tz, tx); parked nose-first with the
      // traffic on their side of the street, as in right-hand-traffic Winnipeg.
      const side = hash01(roadId, station, 92) < 0.5 ? 1 : -1;
      const nx = -tz * side;
      const nz = tx * side;
      const offset = road.width / 2 + PARKED_KERB_GAP + halfWidth;
      const cx = x + nx * offset;
      const cz = z + nz * offset;
      if (intersections.hasWithin(cx, cz, INTERSECTION_CLEARANCE + 4)) return;
      // Corners and centre: off every road, out of buildings and the river.
      for (const [along, across] of [[0, 0], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        const px = cx + tx * halfLength * along + nx * halfWidth * across;
        const pz = cz + tz * halfLength * along + nz * halfWidth * across;
        if (roadIndex.surfaceDistance(px, pz) < 0.2 || buildings.blocked(px, pz, 0.4) || water.blocked(px, pz, 0)) return;
      }
      // Not in a median, not on top of a lamp, drift or another parked vehicle.
      if (roadIndex.surfaceDistance(cx + nx * (halfWidth + MEDIAN_PROBE), cz + nz * (halfWidth + MEDIAN_PROBE)) < 0) return;
      if (lampPoints.hasWithin(cx, cz, halfLength + 1) || driftPoints.hasWithin(cx, cz, halfLength + 2)) return;
      if (parkedPoints.hasWithin(cx, cz, 12) || inReserved(cx, cz, halfLength)) return;
      parkedPoints.add(cx, cz);
      (plow ? plows : snowmobiles).push({ x: cx, y: 0, z: cz, yaw: Math.atan2(tx * side, tz * side), scale: 1 });
    });
  });

  // ---- Cottages on converted house lots ----------------------------------------
  const cottages: Placement[] = houseSites.map((site) => ({ x: site.x, y: 0, z: site.z, yaw: site.yaw, scale: site.scale }));

  return {
    lamps,
    lampStreetDirs: Float32Array.from(streetDirs),
    lampHeads: Float32Array.from(heads),
    spans,
    drifts,
    pines,
    snowmen,
    mailboxes,
    marketTree,
    stalls,
    star,
    rink,
    cottages,
    stable,
    hayBales,
    displaySleigh,
    fishingKits,
    iceBlocks,
    nutcrackers,
    signpost,
    igloos,
    realSnowmen,
    snowmobiles,
    plows,
    yetiPath,
  };
}

/**
 * Finds Santa's stable spot beside The Forks rink: the first point on
 * {@link STABLE_RINGS} (searched inner ring first, 32 bearings each) with a
 * {@link STABLE_CLEAR_RADIUS} disc clear of buildings, water and the rink,
 * and its front lawn clear of the road; among a ring's valid spots the one
 * closest to a road wins, so the stable is seen on the drive in.
 *
 * @returns The stable placement (front toward the road), or null.
 */
function planStable(
  roadIndex: RoadSurfaceIndex,
  discClear: (x: number, z: number, radius: number) => boolean,
  nearest: [number, number],
): Placement | null {
  for (const ring of STABLE_RINGS) {
    let best: Placement | null = null;
    let bestGap = Infinity;
    for (let k = 0; k < 32; k++) {
      const angle = (k / 32) * Math.PI * 2;
      const x = RINK_POSITION.x + Math.cos(angle) * ring;
      const z = RINK_POSITION.y + Math.sin(angle) * ring;
      if (ring - STABLE_CLEAR_RADIUS < RINK_RESERVED_RADIUS - 6) continue; // rink boards ~15 × 7.5 m half-size
      const road = roadIndex.nearest(x, z, nearest);
      if (road.distance < STABLE_CLEAR_RADIUS + STABLE_ROAD_GAP || !discClear(x, z, STABLE_CLEAR_RADIUS)) continue;
      if (road.distance >= bestGap) continue;
      bestGap = road.distance;
      // Front (+Z) toward the road if one is in range, else toward the rink.
      const yaw = Number.isFinite(road.distance)
        ? Math.atan2(nearest[0] - x, nearest[1] - z)
        : Math.atan2(RINK_POSITION.x - x, RINK_POSITION.y - z);
      best = { x, y: 0, z, yaw, scale: 1 };
    }
    if (best) return best;
  }
  return null;
}

/**
 * Picks the yeti's loop: in the nearest park to spawn (within
 * {@link YETI_PARK_RADIUS}, at least {@link YETI_MIN_PARK_AREA}) that has a
 * clearing whose whole loop stays inside the park, off roads and out of
 * buildings and water. Pines are planted afterwards around the reserved loop.
 */
function planYetiPath(
  parks: readonly { id: number; points: [number, number][]; area: number; centre: [number, number] }[],
  roadIndex: RoadSurfaceIndex,
  discClear: (x: number, z: number, radius: number) => boolean,
  fromSpawn: (x: number, z: number) => number,
): YetiPath | null {
  const reach = YETI_LOOP_RADIUS + 2.5; // loop + the yeti's half-width + a step
  for (const park of parks) {
    if (park.area < YETI_MIN_PARK_AREA || fromSpawn(park.centre[0], park.centre[1]) > YETI_PARK_RADIUS) continue;
    const [minX, minZ, maxX, maxZ] = polygonBounds(park.points);
    for (let attempt = 0; attempt < 120; attempt++) {
      const x = minX + hash01(park.id, attempt, 111) * (maxX - minX);
      const z = minZ + hash01(park.id, attempt, 112) * (maxZ - minZ);
      if (!pointInPolygon(x, z, park.points) || ringDistance(x, z, park.points) < reach) continue;
      if (roadIndex.surfaceDistance(x, z) < reach || !discClear(x, z, reach)) continue;
      return { x, z, radius: YETI_LOOP_RADIUS, phase: hash01(park.id, attempt, 113) * Math.PI * 2 };
    }
  }
  return null;
}

/**
 * Finds the North Pole signpost's kerb spot on the spawn street: walking
 * {@link SIGNPOST_MIN_AHEAD}…{@link SIGNPOST_MAX_AHEAD} m ahead of spawn,
 * right kerb first (the chase camera frames it on the drive away), set
 * {@link SIGNPOST_SETBACK} m back from the road edge so it never stands in
 * a lane, and accepted by `clear` (buildings, lamps, set pieces…).
 *
 * @returns The signpost facing back toward spawn, or null.
 */
function planSignpost(
  map: GameMap,
  roadIndex: RoadSurfaceIndex,
  clear: (x: number, z: number) => boolean,
): Placement | null {
  const [spawnX, spawnZ] = map.meta.spawn;
  for (const road of map.roads) {
    const index = road.points.findIndex(([x, z]) => x === spawnX && z === spawnZ);
    if (index < 0) continue;
    // Walk the way the sleigh faces at spawn (forward = (sin h, -cos h)), so
    // the sign stands ahead of the opening camera, not behind it.
    const forwardX = Math.sin(map.meta.spawnHeading);
    const forwardZ = -Math.cos(map.meta.spawnHeading);
    // Cosine between the spawn heading and the direction to a neighbouring point.
    const ahead = (neighbour: number): number => {
      const point = road.points[neighbour];
      if (!point) return -1;
      const dx = point[0] - spawnX;
      const dz = point[1] - spawnZ;
      return (dx * forwardX + dz * forwardZ) / Math.max(Math.hypot(dx, dz), 1e-6);
    };
    const step = ahead(index + 1) >= ahead(index - 1) ? 1 : -1;
    // Spawn sits on several road ends; only the street the sleigh looks down
    // (within ~45 degrees of the heading) frames the sign in the opening shot.
    if (ahead(index + step) < SIGNPOST_HEADING_COS) continue;
    for (const side of [1, -1]) {
      let travelled = 0;
      for (let i = index; i + step >= 0 && i + step < road.points.length; i += step) {
        const [ax, az] = road.points[i];
        const [bx, bz] = road.points[i + step];
        const length = Math.hypot(bx - ax, bz - az);
        if (length < 1e-6) continue;
        const tx = (bx - ax) / length;
        const tz = (bz - az) / length;
        for (let along = Math.max(0, SIGNPOST_MIN_AHEAD - travelled); along <= length && travelled + along <= SIGNPOST_MAX_AHEAD; along += 2) {
          // Right of travel is (-tz, tx) in this x-east / z-south frame.
          const nx = -tz * side;
          const nz = tx * side;
          const offset = road.width / 2 + SIGNPOST_SETBACK;
          const x = ax + tx * along + nx * offset;
          const z = az + tz * along + nz * offset;
          if (roadIndex.surfaceDistance(x, z) < SIGNPOST_SETBACK - 0.3) continue;
          // Not in a median: road just beyond it means it sits between carriageways.
          if (roadIndex.surfaceDistance(x + nx * MEDIAN_PROBE, z + nz * MEDIAN_PROBE) < 0) continue;
          if (!clear(x, z)) continue;
          return { x, y: 0, z, yaw: Math.atan2(spawnX - x, spawnZ - z), scale: SIGNPOST_SCALE };
        }
        travelled += length;
        if (travelled > SIGNPOST_MAX_AHEAD) break;
      }
    }
  }
  return null;
}

/**
 * Walks a road polyline, calling `visit` every `spacing` metres from
 * `start` with the station point, the unit tangent and the station index.
 */
function walkRoad(
  road: RoadSegment,
  start: number,
  spacing: number,
  visit: (x: number, z: number, tx: number, tz: number, station: number) => void,
): void {
  const points = road.points;
  let travelled = 0;
  let next = start;
  let station = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const [ax, az] = points[i];
    const [bx, bz] = points[i + 1];
    const length = Math.hypot(bx - ax, bz - az);
    if (length < 1e-6) continue;
    const tx = (bx - ax) / length;
    const tz = (bz - az) / length;
    while (next <= travelled + length) {
      const along = next - travelled;
      visit(ax + tx * along, az + tz * along, tx, tz, station);
      station++;
      next += spacing;
    }
    travelled += length;
  }
}

/**
 * Intersection centres: polyline vertices shared by two or more roads (OSM
 * ways share their junction nodes), de-duplicated on a 0.5 m lattice.
 */
function findIntersections(roads: RoadSegment[]): PointIndex {
  const owners = new Map<string, { x: number; z: number; roads: Set<number> }>();
  roads.forEach((road, roadId) => {
    for (const [x, z] of road.points) {
      const key = `${Math.round(x * 2)},${Math.round(z * 2)}`;
      const entry = owners.get(key) ?? { x, z, roads: new Set<number>() };
      entry.roads.add(roadId);
      owners.set(key, entry);
    }
  });
  // Cell size covers the largest radius queried (intersection clearance + drift half-length).
  const index = new PointIndex(INTERSECTION_CLEARANCE + 4);
  for (const entry of owners.values()) {
    if (entry.roads.size >= 2) index.add(entry.x, entry.z);
  }
  return index;
}
