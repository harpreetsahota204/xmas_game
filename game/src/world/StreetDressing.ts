import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';
import type { CollisionBody } from '../entities/Sleigh';
import { disposeObject3D } from '../utils/dispose';
import type { GameMap, RoadSegment } from './MapData';
import { DEFAULT_YETI_OPTIONS, Yeti, type YetiPath, type YetiStroll } from '../entities/Yeti';
import { BreakableProps, type BreakableKind, type BreakableLayer, type BreakStyle } from './BreakableProps';
import type { HouseCollider, HouseSite } from './HouseSites';
import type { CityLayout, PlacedLandmark, PlacedSetPiece } from '../city/CityLayout';
import { headingToYaw } from '../city/geo';
import { codeLandmark, type FestiveGroundsSpec } from '../city/ModelRegistry';
import { DEFAULT_YETI_RIDER_OPTIONS, RIDER_BUMP_SPEED_LOSS, YetiRiders, type RiderBump } from './YetiRiders';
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
import type { PropId, PropKit, PropModel, PropPart } from './PropKit';

/**
 * Street dressing: lamp posts, strung lights, snow drifts, park pines,
 * snowmen, mailboxes, the city pack's set pieces (Christmas markets with
 * their nutcracker guards, rinks, Santa's stable corners, ice fishing on the
 * river; Winnipeg's are Old Market Square and The Forks) and its kit props,
 * the North Pole signpost at spawn, park igloos and
 * snowmen, parked snowmobiles and plows, the cottages that stand on small
 * OSM house lots (plus infill homes), extra market clusters and stable
 * corners, wandering park yetis, snowmobile-riding yetis and the mall Santa
 * — placed deterministically from the real OSM map and drawn with
 * instancing (each yeti and the mall Santa is one SkinnedMesh). Set-piece
 * and prop positions come from the pack (city/CityLayout.ts); everything
 * else is found on the map.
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
 * off-screen chunks frustum-cull and chunks beyond the fog are hidden
 * (pooled layers instead share one map-wide mesh per part, re-packed around
 * the sleigh). High poly props (lamps, pines, drifts, snowmen, mailboxes)
 * render a few-dozen triangle proxy far away and full detail only for the
 * K instances nearest the sleigh (see {@link PropLayer}).
 *
 * Coordinates: local metres, +x east, +z south, ground at y = 0 (roads are
 * drawn by GroundDressing). Collision: set pieces (stalls, stables, market
 * trees, plows, festoon-anchor lamps) are static boxes in
 * {@link StreetDressing.colliders} and cottages collide through their
 * HouseSite box colliders, both registered with Rapier by the Game; small
 * props are breakable ({@link StreetDressing.collide}).
 */

// =============================================================================
// Tuning (real-world reasoning for every number)
// =============================================================================

/** Yaw of a set piece facing north, the pack's default heading. */
const NORTH_YAW = headingToYaw(0);
/** Chunk edge (m): ~a downtown block pair; small enough that off-screen chunks cull. */
const CHUNK_SIZE = 250;
/**
 * Draw radius (m) of the pooled far pine and cottage proxies: at night in
 * the 650 m fog a pine beyond ~500 m is gone; a cottage roof holds a little longer.
 */
const PINE_POOL_RADIUS = 500;
const COTTAGE_POOL_RADIUS = 600;
/** Far cottages' lit windows (m): panes are ~2 px beyond this; the warm dots fade into the fog. */
const COTTAGE_WINDOW_RADIUS = 220;
/** Chunks farther than this from the sleigh are hidden: the fog is opaque by 650 m. */
const PROP_VIEW_DISTANCE = 680;
/**
 * Draw radius (m) for the small street and yard figures (snowmen,
 * nutcrackers, yard/kerb trees): a 2 m figure is a few pixels past this,
 * and there are hundreds of them since the playtest asked for more.
 */
const FIGURE_POOL_RADIUS = 260;
/**
 * Figure LOD rings: full detail for the nearest FIGURE_NEAR_COUNT within
 * FIGURE_NEAR_RADIUS m, the ~1k-triangle lod1 for the next FIGURE_MID_COUNT
 * within FIGURE_MID_RADIUS m, proxies only beyond (a few pixels). Overflow
 * from the near slots lands in lod1, and the mid count exceeds the figures
 * normally in range, so a close figure is never a proxy (playtest: blobs
 * popping to detail right next to the sleigh).
 */
const FIGURE_NEAR_COUNT = 3;
const FIGURE_NEAR_RADIUS = 35;
const FIGURE_MID_COUNT = 40;
const FIGURE_MID_RADIUS = 150;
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
const SNOWMAN_PARK_RADIUS = 2200;
const SNOWMAN_CAP = 30;

/** Mailboxes at a random subset of downtown intersections. */
const MAILBOX_RADIUS = 600;
const MAILBOX_CHANCE = 0.3;
const MAILBOX_CAP = 45;
/** Mailbox distance from the intersection centre (m): on the corner sidewalk. */
const MAILBOX_CORNER_DISTANCE = 10;

/**
 * Christmas market set piece (a pack's `christmas-market`, centred on its
 * tree): Winnipeg's stands on the open lot beside the Old Market Square
 * spawn, ~25 m ahead-right of it, so the tree is in view as the player sets
 * off. With no heading the open side of the stall ring faces spawn.
 */
/** Centrepiece tree height (m): a 7 m civic tree. */
const MARKET_TREE_HEIGHT = 7;
/** Stall ring radius (m) and count: stalls (3.6 m wide) face the tree with walking room. */
const MARKET_STALL_RING = 9.5;
const MARKET_STALL_COUNT = 5;
/** Ice-star sculpture scale (source 1.66 m → ~3.3 m landmark) and distance from the tree (m). */
const MARKET_STAR_SCALE = 2;
const MARKET_STAR_RING = 6.2;
/**
 * More ice stars, one per park (nearest to spawn first, parks of at least
 * ICE_STAR_MIN_PARK_AREA m²), set back 4–25 m from the road so they're seen.
 */
const ICE_STAR_EXTRA = 30;
const ICE_STAR_MIN_PARK_AREA = 1000;
const ICE_STAR_SCALE = 1.6;
/**
 * Corner ice stars: up to CORNER_STAR_CAP within CORNER_STAR_RADIUS of spawn,
 * at CORNER_STAR_CHANCE of intersections, at least CORNER_STAR_SPACING from
 * any other star, CORNER_STAR_DISTANCE from the crossing and set back
 * CORNER_STAR_MIN_GAP..CORNER_STAR_MAX_GAP past the kerb (all m).
 */
const CORNER_STAR_CAP = 30;
const CORNER_STAR_RADIUS = 1400;
const CORNER_STAR_CHANCE = 0.5;
const CORNER_STAR_SPACING = 150;
const CORNER_STAR_DISTANCE = 12;
const CORNER_STAR_MIN_GAP = 3;
const CORNER_STAR_MAX_GAP = 8;
/**
 * Ice-star glow, soft and warm (playtest: "illuminate, but soft and warm"):
 * a halo billboard round the lantern (diameter per metre of star height,
 * colour kept mostly under the bloom threshold) and a warm pool on the snow
 * (radius per metre of star height, opacity).
 */
const STAR_HALO_PER_HEIGHT = 1.1;
const STAR_HALO_COLOR = new THREE.Color(0xffc27a).multiplyScalar(0.6);
const STAR_POOL_PER_HEIGHT = 1.5;
const STAR_POOL_COLOR = 0xffb35c;
const STAR_POOL_OPACITY = 0.32;
/** Reserved radius (m) around the market: lamps, drifts, mailboxes and trees keep out. */
const MARKET_RESERVED_RADIUS = 13;
/** The market tree's turn (rad): any will do for a round tree; this one shows its best side. */
const MARKET_TREE_YAW = 0.4;

/**
 * The pack's `rink` set pieces: Winnipeg's is on The Forks lawn, 31 m from
 * any building or road beside the Forks Market road so it is visible on the
 * drive in, its long axis along that road. The rink's heading is the way its
 * short side faces; with none it lies east–west.
 */
/** Rink scale: source 24 × 12 m → 30 × 15 m, a community-rink size. */
const RINK_SCALE = 1.25;
/** Reserved radius (m) around the rink for scatter props. */
const RINK_RESERVED_RADIUS = 22;
/** Rinks drawn at full detail (16.5k tris each) within this radius (m); the rest use the 2.7k-tri LOD1. */
const RINK_NEAR_COUNT = 2;
const RINK_NEAR_RADIUS = 160;

/**
 * Neighbourhood rinks: Winnipeg floods a rink in nearly every park. The
 * biggest parks near spawn get one each (≥ the min area, within the radius,
 * nearest first), at community scale (24 × 12 m), in view of a road
 * (5–40 m off it) and at least the spacing apart from every other rink.
 */
const PARK_RINK_CAP = 6;
const PARK_RINK_MIN_AREA = 5000;
const PARK_RINK_RADIUS = 1800;
const PARK_RINK_SCALE = 1;
const PARK_RINK_ROAD_GAP_MIN = 5;
const PARK_RINK_ROAD_GAP_MAX = 40;
/** Reserved radius (m) round a community rink: its 24 × 12 m boards plus the hut, lamps and benches. */
const PARK_RINK_RESERVED_RADIUS = 17;
/** Minimum distance (m) between rinks, so each neighbourhood has its own. */
const RINK_SPACING = 260;

/**
 * Rinks on the river ice, like the river trail rinks below The Forks: up to
 * the cap, at least the shore gap (m) from either bank and the bridge gap
 * from any road over the river, long axis along the river.
 */
const RIVER_RINK_CAP = 3;
const RIVER_RINK_SCALE = 1.15;
const RIVER_RINK_SHORE_GAP = 6;
const RIVER_RINK_BRIDGE_GAP = 40;

// ---- Cottages (real houses on small OSM lots; see HouseSites.ts) -----------

/**
 * Cottage LOD rings. Full detail (~4.6k tris, shadows) for the nearest 3
 * within 45 m — the houses beside the sleigh;
 * the ~1.3k-tri mid model for the next 30 within 160 m (no shadow pass:
 * mid houses are ≥ 1 block away, where the moon shadow is a few pixels;
 * playtest: 10 within 95 m left gable blobs popping in down the street);
 * the 16-tri gable proxy beyond, out to COTTAGE_POOL_RADIUS, its lit
 * windows (un-inked) only within COTTAGE_WINDOW_RADIUS.
 */
const COTTAGE_NEAR_COUNT = 3;
const COTTAGE_NEAR_RADIUS = 45;
const COTTAGE_MID_COUNT = 30;
const COTTAGE_MID_RADIUS = 160;

// ---- Santa's stable corner + ice fishing on the river -----------------------

/**
 * Clear radius (m) a stable corner needs: the stable (12 × 6 m) plus its hay
 * bales and display sleigh. A pack's `santa-stable` faces its heading, or the
 * nearest road when it has none (Winnipeg's stands beside The Forks rink).
 */
const STABLE_CLEAR_RADIUS = 10;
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
/**
 * Ice-fishing camps spread over the river ice within this distance (m) of a
 * pack's `ice-fishing` anchor (Winnipeg's is The Forks, the Red–Assiniboine
 * confluence); count cap per anchor, spacing (m) and clearance from the
 * riverbank and bridges (m).
 */
const FISHING_RADIUS = 2600;
const FISHING_COUNT = 30;
const FISHING_SPACING = 60;
/** Share of camps with a snowmobile parked beside the hole (how anglers get out on the ice). */
const FISHING_SNOWMOBILE_CHANCE = 0.4;
const FISHING_SHORE_GAP = 9;
const FISHING_BRIDGE_GAP = 10;
/** Kit scale: the 1.4 m source slab → a 2.1 m patch, readable from the bank. */
const FISHING_SCALE = 1.5;
/**
 * Snow-crusted ice patches (the flattened hex tile, 2 m across at scale 1)
 * on the river near each ice-fishing anchor, so it reads as ice and not a
 * flat blue: the field's centre in the anchor's frame (m; +Z its heading,
 * +X to its left: with the default heading north, 150 m west and 70 m south,
 * which puts Winnipeg's on the Assiniboine below The Forks) and reach (m),
 * count cap, spacing (m), scale range (3.2–5.6 m across), gaps (m) from the
 * bank, from bridges (roads over the river) and from the camps' ice blocks.
 */
const ICE_PATCH_OFFSET = new THREE.Vector2(150, -70);
const ICE_PATCH_RADIUS = 480;
const ICE_PATCH_CAP = 140;
const ICE_PATCH_SPACING = 9;
const ICE_PATCH_SCALE_MIN = 1.6;
const ICE_PATCH_SCALE_MAX = 2.8;
const ICE_PATCH_SHORE_GAP = 2.5;
const ICE_PATCH_BRIDGE_GAP = 6;
const ICE_PATCH_CAMP_GAP = 5;
/** Ice blocks cut from each hole, stacked 2.5–4.5 m away. */
const ICE_BLOCKS_PER_SPOT = 3;

/**
 * Ice blocks left on the roads (cut from the river for ice sculptures and
 * stacked at the kerb): little stacks of 2–3 just inside the kerb, which
 * the sleigh smashes through. Every spacing (m) along streets of these
 * classes within the radius (m) of spawn, a hashed chance; cluster cap.
 */
const ROAD_ICE_CLASSES = new Set(['residential', 'unclassified', 'tertiary', 'secondary']);
const ROAD_ICE_SPACING = 45;
const ROAD_ICE_CHANCE = 0.4;
const ROAD_ICE_RADIUS = 1800;
const ROAD_ICE_CAP = 70;
/** How far (m) inside the kerb the stack's centre sits: the blocks are ~1.3 m across. */
const ROAD_ICE_KERB_INSET = 1.1;

// ---- Old Market Square mall Santa, nutcrackers + spawn signpost --------------

/**
 * The mall Santa's stroll round the Old Market Square tree: loop radius (m)
 * between the tree skirt (~2.5 m) and the stall ring (fronts at ~8 m),
 * scale over the 1.78 m source (→ 1.87 m), walk stride per clip cycle at
 * scale 1 (m; hips at 0.95 m vs the yeti's 1.23 m and 1.45 m stride) and
 * view distance (m).
 */
const MALL_SANTA_LOOP = 5.4;
const MALL_SANTA_SCALE = 1.05;
const MALL_SANTA_STRIDE = 1.12;
const MALL_SANTA_VIEW = 160;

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
const IGLOO_PARK_RADIUS = 2000;
const IGLOO_CAP = 24;
/** Realistic snowmen (1.6 m): one per park, near a path or street so drivers see them. */
const REAL_SNOWMAN_MIN_PARK_AREA = 1200;
const REAL_SNOWMAN_PARK_RADIUS = 2000;
const REAL_SNOWMAN_CAP = 30;
/** Yeti loop: radius (m) and the clearance its park clearing needs (m). */
const YETI_LOOP_RADIUS = 8;
const YETI_CLEAR_RADIUS = 13;
/** Yeti parks must be at least this big (m²) and within this distance of spawn (m). */
const YETI_MIN_PARK_AREA = 2500;
const YETI_PARK_RADIUS = 1600;
/** Walking yetis (playtest: "a couple of yetis walking around here and there"), at least this far apart (m). */
const YETI_COUNT = 4;
const YETI_SPACING = 220;
/** Yetis riding snowmobiles round the streets (see YetiRiders). */
const RIDER_COUNT = 5;
/**
 * Street wanderers (playtest: "random yetis walking around"): a pool of
 * yetis that pace sidewalk stretches near the sleigh. One left more than the
 * recycle distance (m) behind moves to a free stretch in the ring (m) round
 * the sleigh, at least the gap (m) from the others, so a few are always
 * about while only the pool's rigs ever animate. Mobile gets half.
 */
const WANDERER_COUNT = 4;
const WANDER_RING_MIN = 45;
const WANDER_RING_MAX = 130;
const WANDER_RECYCLE = 170;
const WANDER_GAP = 40;
/** Seconds between re-placement checks. */
const WANDER_CHECK_SECONDS = 0.5;
/**
 * Sidewalk stretches the wanderers pace: one per station (m) per side on
 * streets of these classes within the radius (m) of spawn, the stretch
 * length (m), its offset outside the kerb (m), and the clearance from
 * junctions (m). Every sample along it must be off the road and clear of
 * buildings, water, lamps and parked vehicles.
 */
const STROLL_CLASSES = new Set(['residential', 'unclassified', 'tertiary', 'secondary', 'primary']);
const STROLL_STATION = 50;
const STROLL_RADIUS = 2200;
const STROLL_LENGTH = 24;
const STROLL_KERB_GAP = 2.4;
const STROLL_JUNCTION_GAP = 10;

// ---- More of everything (playtest round 5: "more trees, homes, sign posts…") --

/** Cottage jitter: ± yaw (rad) and up to this share smaller than the fitted lot. */
const COTTAGE_YAW_JITTER = 0.05;
const COTTAGE_SCALE_SHRINK = 0.05;
/**
 * Cottage wall paints (sRGB): muted 1930s festive colours — barn red,
 * cream, butter yellow, sage, powder blue, and the model's own fir green
 * (weighted double so the original still leads).
 */
const COTTAGE_PAINTS = [0x2e5e45, 0x2e5e45, 0x9a4034, 0xd8c9a3, 0xd3b25c, 0x84966c, 0x7d9cb8, 0xa8645a];
/** Set-piece search: streets walked, station spacing (m), kerb gap (m), spawn distance window (m). */
const SETPIECE_CLASSES = new Set(['residential', 'unclassified', 'tertiary', 'secondary', 'primary']);
const SETPIECE_STATION = 30;
const SETPIECE_KERB_GAP = 3;
const SETPIECE_MIN_SPAWN = 200;
const SETPIECE_MAX_SPAWN = 1500;
/** Set pieces keep this far (m) from each other, from cottages (beyond their radius) and from landmarks. */
const SETPIECE_SPACING = 280;
const SETPIECE_HOME_GAP = 6;
const SETPIECE_LANDMARK_GAP = 45;
/** Extra Christmas market clusters: count, clear radius (m), tree height (m), stall bearings (rad from the road side). */
const MARKET_CLUSTER_CAP = 5;
const MARKET_CLEAR_RADIUS = 13;
const MARKET_CLUSTER_TREE_HEIGHT = 5.5;
const MARKET_CLUSTER_STALL_ANGLES = [1.15, -1.15, 2.4, -2.4];
/** Cluster nutcrackers: 0.4 m source × 7 = 2.8 m guards either side of the market's road opening. */
const MARKET_CLUSTER_NUTCRACKER_SCALE = 7;
/** Extra stable corners (with hay bales, a display sleigh and a sack). */
const EXTRA_STABLE_CAP = 3;
/** Gift sack scale: the 0.9 m source → a 1.1 m sack. */
const SACK_SCALE = 1.2;
/** Corner signposts: chance per intersection, cap, radius from spawn (m), distance from the crossing (m), scale (2.9 m). */
const SIGNPOST_CHANCE = 0.28;
const SIGNPOST_CAP = 48;
const SIGNPOST_RADIUS = 1400;
const SIGNPOST_CORNER_DISTANCE = 9.5;
const CORNER_SIGNPOST_SCALE = 1;
/** Verge pines along streets: classes, station spacing (m), acceptance, setback past the kerb (m) + jitter, caps. */
const VERGE_PINE_CLASSES = new Set(['residential', 'unclassified', 'tertiary', 'secondary']);
const VERGE_PINE_SPACING = 21;
const VERGE_PINE_ACCEPT = 0.3;
const VERGE_PINE_SETBACK = 4;
const VERGE_PINE_SETBACK_JITTER = 4;
const VERGE_PINE_MIN_SPAWN = 150;
const VERGE_PINE_MAX_SPAWN = 1500;
const VERGE_PINE_HOME_GAP = 7;
const VERGE_PINE_CAP = 450;
/**
 * Yard dressing per cottage (independent rolls, so a home can have both): a
 * decorated tree beside the porch, and a snowman or a nutcracker guard in
 * the front yard. Homes are dressed nearest-to-spawn first, so the caps cut
 * off on the map's outskirts, not round the delivery streets (playtest:
 * 0.12 / 0.07 odds and 160 / 120 caps left the delivery streets bare).
 */
const YARD_TREE_CHANCE = 0.35;
const YARD_TREE_HEIGHT = 2.9;
const YARD_TREE_CAP = 700;
const YARD_SNOWMAN_CHANCE = 0.3;
const YARD_NUTCRACKER_CHANCE = 0.12;
/** Front-yard figures (snowmen + nutcrackers) in all. */
const YARD_FIGURE_CAP = 700;
// ---- Festive grounds round the floodlit landmarks -----------------------------

/**
 * Festive grounds: open land round some landmarks is dressed as a winter
 * festival (playtest: "the empty area around it should have a lot of our
 * props"). Which landmarks, and how big, comes with the landmark model
 * (`festiveGrounds` in city/ModelRegistry.ts; Winnipeg's Hotel Fort Garry
 * and Legislature have them).
 */
/** Ordering jitter (fraction of the radius): 0 fills strictly inside-out, 1 is nearly uniform. */
const GROUNDS_JITTER = 0.45;
/** Candidate grid spacing (m) over the grounds. */
const GROUNDS_STEP = 4;
/** Set-piece spacing (m) inside one grounds (markets, rinks, homes keep this from each other). */
const GROUNDS_MARKET_SPACING = 45;
const GROUNDS_HOME_SPACING = 17;
/** Cottages stay out of the cone (cos of its half angle) in front of the landmark's facade. */
const GROUNDS_FRONT_COS = Math.cos((50 * Math.PI) / 180);
/** Scatter props keep this far (m) from each other and from any earlier prop. */
const GROUNDS_FILL_GAP = 5.5;
/** Scatter props keep this far (m) from the road edge (clear of the sidewalk and banks). */
const GROUNDS_ROAD_GAP = 4;
/**
 * Scatter mix (cumulative shares): decorated trees, nutcracker guards,
 * snowmen (cartoon and realistic), sacks of gifts, ice stars, igloos.
 */
const GROUNDS_FILL_MIX: readonly [GroundsFill, number][] = [
  ['tree', 0.3], ['nutcracker', 0.45], ['snowman', 0.6], ['real-snowman', 0.7], ['sack', 0.8], ['star', 0.9], ['igloo', 1],
];
type GroundsFill = 'tree' | 'nutcracker' | 'snowman' | 'real-snowman' | 'sack' | 'star' | 'igloo';
/** Igloos and ice stars keep this far (m) from any road. */
const GROUNDS_BULKY_ROAD_GAP = 12;
/** Clear radius (m) each scatter prop needs. */
const GROUNDS_FILL_RADIUS: Record<GroundsFill, number> = {
  tree: 1.6, nutcracker: 0.9, snowman: 0.9, 'real-snowman': 0.9, sack: 0.7, star: 2.4, igloo: 3.6,
};

/** Yard nutcracker height (m): a life-size guard, not the giant market ones. */
const YARD_NUTCRACKER_HEIGHT = 2;
/**
 * Kerbside figures along the streets round the shift area (downtown blocks
 * have no yards, so the yard dressing never reaches them): a decorated tree,
 * a nutcracker or a snowman on the sidewalk, at most one per side every
 * VERGE_FIGURE_SPACING m. Candidates nearest to spawn are placed first, so
 * the cap cuts off on the outskirts.
 */
const VERGE_FIGURE_CLASSES = new Set(['primary', 'secondary', 'tertiary', 'residential', 'unclassified']);
const VERGE_FIGURE_SPACING = 26;
const VERGE_FIGURE_ACCEPT = 0.45;
/** Distance (m) past the carriageway edge: on the sidewalk, clear of parked cars. */
const VERGE_FIGURE_SETBACK = 1.8;
const VERGE_FIGURE_RADIUS = 1400;
const VERGE_FIGURE_CAP = 900;
/** Mix: below the first share a tree, below the second a nutcracker, else a snowman. */
const VERGE_FIGURE_TREE_SHARE = 0.35;
const VERGE_FIGURE_NUTCRACKER_SHARE = 0.6;
/** Igloo villages: one igloo per this much park (m²), at most this many per park, this far apart (m). */
const IGLOO_AREA_PER = 15000;
const IGLOO_PER_PARK_MAX = 3;
const IGLOO_SPACING = 12;

// ---- Parked vehicles on residential kerbs ------------------------------------

/** Kerbside stations every this many metres along residential streets. */
const PARKED_SPACING = 55;
/** Chance a station gets a snowmobile / a plow, and global caps. */
const SNOWMOBILE_CHANCE = 0.3;
const PLOW_CHANCE = 0.07;
const SNOWMOBILE_CAP = 90;
const PLOW_CAP = 14;
/** Gap (m) between the road edge and the vehicle's street-side flank: parked at the kerb, off the lane. */
const PARKED_KERB_GAP = 0.35;
/** Streets that get parked vehicles. */
const PARKED_CLASSES = new Set(['residential', 'unclassified']);

/** Light pool decal radius (m): a 4.5 m lantern throws a ~6 m warm circle. */
const POOL_RADIUS = 5;
/** Pool height (m): above the road ribbon (0.05) to avoid z-fighting. */
const POOL_Y = 0.08;
/** Pool centre shift toward the street (m): lantern light spills onto the road. */
const POOL_STREET_SHIFT = 1;
/** Pool colour × opacity: warm sodium-gold, additive on cream snow. */
const POOL_COLOR = 0xffa040;
const POOL_OPACITY = 0.4; // playtest: 0.75 pools merged into an orange wash on dense streets

/** Lamp halo billboard diameter (m) and colour: the soft glow around the glass. */
const LAMP_HALO_SIZE = 2.3; // playtest: 3.4 m halos washed out the whole night scene
const LAMP_HALO_COLOR = new THREE.Color(0xffb85a).multiplyScalar(1.15); // only the core catches the bloom
/** Bulb halo diameter (m) and strength relative to the bulb colour. */
const BULB_HALO_SIZE = 0.75;
const BULB_HALO_STRENGTH = 0.9;
/** Halos fade out between these camera distances (m), ahead of the fog's far end. */
const HALO_FADE_NEAR = 200;
const HALO_FADE_FAR = 640;
/**
 * Halos also fade in over these camera distances (m): a gliding sleigh's
 * camera can pass right by a lamp head, where the old 3.4 m additive halo filled
 * the screen and the bloom turned the whole frame gold.
 */
const HALO_NEAR_HIDE = 2.5;
const HALO_NEAR_SHOW = 18;

/** Real light pool: the N lamps nearest the sleigh get a PointLight. */
const LAMP_LIGHT_COUNT = 6;
const LAMP_LIGHT_COLOR = 0xffc477;
/** Candela: ~0.7 lux on the snow under a 4 m head, ~1.2 on a wall 3 m away (playtest: 22 washed the scene out). */
const LAMP_LIGHT_INTENSITY = 11;
/** Light reach (m) with physical decay 2. */
const LAMP_LIGHT_DISTANCE = 18;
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
  /** Cottages: converted OSM house lots plus infill homes. */
  cottages: number;
  /** Of which infill homes on open land. */
  infillCottages: number;
  igloos: number;
  realSnowmen: number;
  nutcrackers: number;
  fishingKits: number;
  iceBlocks: number;
  /** Sidewalk stretches for the street-wandering yetis. */
  strolls: number;
  /** Of the ice blocks, the kerbside stacks, and the rinks (The Forks, river, parks). */
  roadIceBlocks: number;
  rinks: number;
  /** Snow-crusted hex ice patches on the rivers round The Forks. */
  icePatches: number;
  hayBales: number;
  snowmobiles: number;
  plows: number;
  stables: number;
  displaySleighs: number;
  /** Christmas market clusters beyond Old Market Square. */
  markets: number;
  /** Decorated trees (market clusters + yards; Old Market Square's not counted). */
  xmasTrees: number;
  sacks: number;
  signposts: number;
  /** Walking yetis and snowmobile riders. */
  yetis: number;
  riders: number;
  /** Breakable props by type. */
  breakable: Record<string, number>;
  /** Solid set-piece colliders (stalls, stables, …). */
  colliders: number;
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
  /** Centre of the first yeti's walking loop. */
  yeti: LandmarkSpot | null;
  nutcracker: LandmarkSpot | null;
  fishingKit: LandmarkSpot | null;
  igloo: LandmarkSpot | null;
  realSnowman: LandmarkSpot | null;
  snowmobile: LandmarkSpot | null;
  plow: LandmarkSpot | null;
  /** First extra market cluster / extra stable / corner signpost / yard tree / infill home. */
  market: LandmarkSpot | null;
  extraStable: LandmarkSpot | null;
  cornerSignpost: LandmarkSpot | null;
  yardTree: LandmarkSpot | null;
  infillHome: LandmarkSpot | null;
  /** Centre of the mall Santa's loop (the Old Market Square tree) and the first ice patch. */
  mallSanta: LandmarkSpot | null;
  icePatch: LandmarkSpot | null;
  /** Every ice star (market first, then the park stars, then the corner stars). */
  stars: LandmarkSpot[];
  /** Every rink (The Forks, the river, the parks) and the first kerbside ice-block stack. */
  rinks: LandmarkSpot[];
  roadIce: LandmarkSpot | null;
  /** Live snowmobile rider positions (updated every frame; QA captures read it). */
  riders: LandmarkSpot[];
  /** Live street-wandering yeti positions (updated every frame; empty until placed: x = z = 0). */
  wanderers: LandmarkSpot[];
}

/** One frame's collision outcome from {@link StreetDressing.collide}. */
export interface DressingHit {
  /** What was hit: smashed props (by burst style) or a harmless yeti bump. */
  effect: 'snow' | 'burst' | 'gifts' | 'bump';
  /** Fraction of the sleigh's speed to remove (0..1). */
  speedLoss: number;
  /** Unit ground normal from the prop/yeti toward the sleigh. */
  normalX: number;
  normalZ: number;
  /** Where it happened (prop foot) and the prop height (m). */
  x: number;
  z: number;
  height: number;
  /** 0..1 strength for shake and sound. */
  strength: number;
  /** Props broken this frame (0 for a bump). */
  count: number;
}

/**
 * Builds and owns the festive street dressing.
 *
 * Usage (Game): construct before `toonifyScene`, add {@link group} to the
 * scene, register {@link edgeExcluded} with the ink pipeline and
 * {@link colliders} with the physics world, call {@link update} every frame
 * with the sleigh position, {@link collide} with the sleigh's collision
 * spheres, {@link resetProps} on a new shift, {@link dispose} on teardown.
 * Takes ownership of the kit's geometries and materials.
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
  /**
   * Solid set pieces (market stalls and trees, stables, display sleighs,
   * parked plows, festoon-anchor lamps) as static boxes for the physics
   * world: the sleigh bounces off these like buildings. Everything small is
   * breakable instead (see {@link collide}).
   */
  readonly colliders: readonly HouseCollider[];

  private readonly chunks: Chunk[] = [];
  private readonly chunkByKey = new Map<number, Chunk>();
  private readonly layers: PropLayer[] = [];
  private readonly lampLights: THREE.PointLight[] = [];
  /** Park yetis (one SkinnedMesh each, cloned rig). */
  private readonly yetis: Yeti[] = [];
  /** The street wanderers (also in {@link yetis}, for bumps and resets), their stretch index (-1 none) and the sidewalk stretches. */
  private readonly wanderers: Yeti[] = [];
  private readonly wanderStroll: number[] = [];
  private readonly strolls: readonly YetiStroll[];
  private wanderCheck = 0;
  private wanderPick = 0;
  /** The workshop Santa strolling round the first market's tree (scenery: not solid, not breakable); null with no market. */
  private readonly mallSanta: Yeti | null;
  /** Yetis riding snowmobiles round the streets. */
  private readonly riders: YetiRiders;
  /** Knock-over / burst-into-snow props. */
  private readonly breakables = new BreakableProps();
  /** Lamp head positions, xyz per lamp (light anchors). */
  private readonly lampHeads: Float32Array;
  private readonly lampGrid: CellGrid<number>;
  /** Per lamp: 1 while knocked over (dark: no halo, pool or light). */
  private readonly lampBroken: Uint8Array;
  /** Map-wide halo billboards (slot = lamp index). */
  private readonly lampHalos: THREE.InstancedMesh | null;
  /** Per lamp: its light-pool decal mesh, slot and matrix. */
  private readonly poolMeshes: (THREE.InstancedMesh | undefined)[] = [];
  private readonly poolSlots: Int32Array;
  private readonly poolMatrices: Float32Array;
  private readonly poolTexture: THREE.CanvasTexture;
  private lastChunkX = Infinity;
  private lastChunkZ = Infinity;
  // Scratch (no per-frame allocation).
  private readonly nearestLamp = new Int32Array(LAMP_LIGHT_COUNT);
  private readonly nearestDistance = new Float32Array(LAMP_LIGHT_COUNT);
  private readonly lampScratch = new THREE.Matrix4();
  private readonly bump: RiderBump = { x: 0, z: 0, normalX: 0, normalZ: 0 };
  private readonly hit: DressingHit = {
    effect: 'snow', speedLoss: 0, normalX: 0, normalZ: 0, x: 0, z: 0, height: 0, strength: 0, count: 0,
  };

  /**
   * @param city - The city pack laid out on its map: the map, the set
   *   pieces, the kit props and the landmarks (scatter keeps clear of them).
   * @param kit - Loaded prop kit; ownership of its GPU resources (and the
   *   yeti's scene) passes to the dressing.
   * @param viewScale - Multiplier on all chunk view distances and LOD rings
   *   (1 = desktop; the Game passes ~0.55 on the mobile tier, with fog
   *   pulled in to match).
   * @param houseSites - Cottage sites (converted OSM house lots WorldBuilder
   *   left out of the extruded buildings, plus infill homes); a cottage is
   *   instanced on each.
   */
  constructor(city: CityLayout, kit: PropKit, private readonly viewScale = 1, houseSites: readonly HouseSite[] = []) {
    this.group.name = 'StreetDressing';
    const { map } = city;
    const plan = planDressing(city, kit, houseSites);
    const excluded: THREE.Object3D[] = [];
    const models = kit.models;

    // --- Props (instanced, chunked, near/far LOD) ------------------------------
    const addLayer = (model: PropModel, placements: Placement[], options: LayerOptions): PropLayer | null => {
      if (placements.length === 0) return null;
      const poolRadius = options.poolRadius ?? (options.detail ? DETAIL_VIEW_DISTANCE : PROP_VIEW_DISTANCE);
      const layer = new PropLayer(
        model,
        placements,
        options,
        (x, z) => {
          if (options.pooled) return this.group;
          const chunk = this.chunkAt(x, z);
          return options.detail ? chunk.detail : chunk.props;
        },
        this.group,
        poolRadius * this.viewScale,
        (options.poolGlowRadius ?? poolRadius) * this.viewScale,
      );
      this.layers.push(layer);
      excluded.push(...layer.inkExcluded);
      return layer;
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
    // Most set-piece and scattered layers (trees, signposts, sacks, stables,
    // cottages, …) are pooled: one far mesh map-wide instead of one per chunk,
    // since their proxies are a few dozen triangles and draw calls, not
    // triangles, are the tighter budget. Pooled far meshes span the map, so
    // they never cull against the moon's shadow camera: they cast no shadow.
    const near = (count: number): number => Math.max(1, Math.round(count * this.viewScale));
    const lamps = addLayer(models['lamp-post'], plan.lamps, { castShadow: true, nearCount: near(10), nearRadius: 45 * this.viewScale, midCount: near(40), midRadius: 140 * this.viewScale, midCastShadow: false, detail: true });
    // Pines: 4k-tri model with shadows for the nearest few, the 900-tri lod1
    // (no shadow) a block out, lathe proxies beyond. Far proxies skip the
    // shadow pass and share one pooled mesh re-packed around the sleigh:
    // verge pines line most streets, so per-chunk meshes cost a call each.
    const pines = addLayer(models.pine, plan.pines, {
      castShadow: true,
      nearCount: near(4),
      nearRadius: 35 * this.viewScale,
      midCount: near(FIGURE_MID_COUNT),
      midRadius: FIGURE_MID_RADIUS * this.viewScale,
      midCastShadow: false,
      farCastShadow: false,
      pooled: true,
      poolRadius: PINE_POOL_RADIUS,
      detail: false,
    });
    const drifts = addLayer(models['snow-drift'], plan.drifts, { castShadow: false, nearCount: near(6), nearRadius: 30 * this.viewScale, detail: true });
    const snowmen = addLayer(models.snowman, plan.snowmen, { castShadow: false, nearCount: near(FIGURE_NEAR_COUNT), nearRadius: FIGURE_NEAR_RADIUS * this.viewScale, midCount: near(FIGURE_MID_COUNT), midRadius: FIGURE_MID_RADIUS * this.viewScale, midCastShadow: false, detail: true, pooled: true, poolRadius: FIGURE_POOL_RADIUS });
    const mailboxes = addLayer(models.mailbox, plan.mailboxes, { castShadow: false, nearCount: near(4), nearRadius: 35 * this.viewScale, midCount: near(12), midRadius: 120 * this.viewScale, midCastShadow: false, detail: true });
    addLayer(models['xmas-tree'], plan.marketTrees, { castShadow: true, nearCount: 0, nearRadius: 0, detail: false });
    // Stalls (7.6k tris each) skip the shadow pass: at night their moon
    // shadow is invisible under the warm market light anyway. With the
    // market clusters there are ~25, so beyond a block they draw as boxes.
    addLayer(models['market-stall'], plan.stalls, { castShadow: false, nearCount: near(6), nearRadius: 80 * this.viewScale, detail: false, pooled: true });
    addLayer(models['ice-star'], plan.stars, { castShadow: false, nearCount: 0, nearRadius: 0, detail: false });
    // Rinks: the nearest two at full detail, the rest as the LOD1 (the hut, boards and lamps still read).
    addLayer(models.rink, plan.rinks, { castShadow: false, nearCount: near(RINK_NEAR_COUNT), nearRadius: RINK_NEAR_RADIUS * this.viewScale, detail: false, farLod: true });

    // Cottages: three LOD rings (see COTTAGE_* constants). Far proxies sit
    // in the fog-distance chunks like the extruded houses they replace.
    // Each house gets its own wall paint (COTTAGE_PAINTS, hashed by position).
    const paint = new THREE.Color();
    const tints = new Float32Array(plan.cottages.length * 3);
    plan.cottages.forEach((cottage, index) => {
      const pick = Math.floor(hash01(Math.round(cottage.x * 4), Math.round(cottage.z * 4), 251) * COTTAGE_PAINTS.length);
      paint.setHex(COTTAGE_PAINTS[pick]); // sRGB hex → linear
      tints.set([paint.r, paint.g, paint.b], index * 3);
    });
    addLayer(models['elf-cottage'], plan.cottages, {
      castShadow: true,
      nearCount: near(COTTAGE_NEAR_COUNT),
      nearRadius: COTTAGE_NEAR_RADIUS * this.viewScale,
      midCount: near(COTTAGE_MID_COUNT),
      midRadius: COTTAGE_MID_RADIUS * this.viewScale,
      midCastShadow: false,
      farCastShadow: false,
      farGlowInk: false,
      // Proxies and lit windows: one pooled mesh each, re-packed around the sleigh.
      pooled: true,
      poolRadius: COTTAGE_POOL_RADIUS,
      poolGlowRadius: COTTAGE_WINDOW_RADIUS,
      detail: false,
      tints,
    });
    // Set pieces: few each, full detail near the sleigh, box/lathe proxies beyond.
    addLayer(models['reindeer-stable'], plan.stables, { castShadow: true, farCastShadow: false, nearCount: near(2), nearRadius: 90 * this.viewScale, detail: false, pooled: true });
    addLayer(models['display-sleigh'], plan.displaySleighs, { castShadow: false, nearCount: near(2), nearRadius: 70 * this.viewScale, detail: true, pooled: true });
    const hay = addLayer(models['hay-bale'], plan.hayBales, { castShadow: false, nearCount: near(6), nearRadius: 60 * this.viewScale, detail: true, pooled: true });
    // Mostly 2 m yard and kerbside guards now (a few giants at the markets): no
    // shadows, like the snowmen (4 shadowed out to 90 m cost ~70k tris).
    const nutcrackers = addLayer(models.nutcracker, plan.nutcrackers, { castShadow: false, nearCount: near(FIGURE_NEAR_COUNT), nearRadius: FIGURE_NEAR_RADIUS * this.viewScale, midCount: near(FIGURE_MID_COUNT), midRadius: FIGURE_MID_RADIUS * this.viewScale, midCastShadow: false, detail: false, pooled: true, poolRadius: FIGURE_POOL_RADIUS });
    const signposts = addLayer(models['north-pole-signpost'], plan.signposts, { castShadow: true, farCastShadow: false, nearCount: near(4), nearRadius: 50 * this.viewScale, detail: true, pooled: true });
    const trees = addLayer(models['xmas-tree'], plan.xmasTrees, { castShadow: true, farCastShadow: false, nearCount: near(FIGURE_NEAR_COUNT), nearRadius: FIGURE_NEAR_RADIUS * this.viewScale, midCount: near(FIGURE_MID_COUNT), midRadius: FIGURE_MID_RADIUS * this.viewScale, midCastShadow: false, detail: true, pooled: true, poolRadius: FIGURE_POOL_RADIUS });
    const sacks = addLayer(models.sack, plan.sacks, { castShadow: false, nearCount: near(3), nearRadius: 40 * this.viewScale, detail: true, pooled: true });
    // River camps: a handful of light props, full detail within the detail range.
    addLayer(models['ice-fishing-hole-kit'], plan.fishingKits, { castShadow: false, nearCount: 0, nearRadius: 0, detail: true });
    // Ice blocks: river camps and kerbside stacks; full detail near the sleigh, box proxies beyond.
    const iceBlocks = addLayer(models['ice-block'], plan.iceBlocks, { castShadow: false, nearCount: near(16), nearRadius: 70 * this.viewScale, detail: true, pooled: true });
    // Ice patches: flat 300-tri tiles near the sleigh, hexagonal lathe proxies
    // (one pooled mesh) out to the detail range. No collider, not breakable.
    addLayer(models['hex-tile'], plan.icePatches, { castShadow: false, nearCount: near(16), nearRadius: 70 * this.viewScale, detail: true, pooled: true, ink: false });
    // Park igloos (3k tris) swap to a dome proxy beyond a block.
    const igloos = addLayer(models['igloo-house'], plan.igloos, { castShadow: false, nearCount: near(3), nearRadius: 55 * this.viewScale, detail: false, pooled: true, farGlowInk: false });
    // Realistic snowmen and parked vehicles: dozens spread over the map, so
    // near-detail slots + box/lathe proxies like the other street furniture.
    // Pooled: their far proxies share one mesh map-wide (see LayerOptions.pooled).
    const realSnowmen = addLayer(models['realistic-snowman'], plan.realSnowmen, { castShadow: false, nearCount: near(FIGURE_NEAR_COUNT), nearRadius: FIGURE_NEAR_RADIUS * this.viewScale, midCount: near(FIGURE_MID_COUNT), midRadius: FIGURE_MID_RADIUS * this.viewScale, midCastShadow: false, detail: true, pooled: true, poolRadius: FIGURE_POOL_RADIUS, farGlowInk: false });
    const snowmobiles = addLayer(models.snowmobile, plan.snowmobiles, { castShadow: false, nearCount: near(4), nearRadius: 40 * this.viewScale, midCount: near(12), midRadius: 120 * this.viewScale, midCastShadow: false, detail: true, pooled: true, farGlowInk: false });
    addLayer(models['snow-plow'], plan.plows, { castShadow: false, nearCount: near(2), nearRadius: 50 * this.viewScale, detail: true, pooled: true, farGlowInk: false });
    // The pack's own kit props: solid scenery (not breakable), full detail near the sleigh.
    for (const [id, placements] of plan.packProps) {
      addLayer(models[id], placements, { castShadow: true, farCastShadow: false, nearCount: near(4), nearRadius: 60 * this.viewScale, detail: false, pooled: true });
    }

    // --- Breakable props (see BreakableProps): radius/height in each model's own units ---
    const kind = (model: PropModel, worldRadius: number, typicalScale: number, speedLoss: number, style: BreakStyle): BreakableKind =>
      ({ radius: worldRadius / typicalScale, height: model.size.y, speedLoss, style });
    const lampScale = plan.lamps[0]?.scale ?? 1;
    this.breakables.register('lamp-post', lamps, kind(models['lamp-post'], 0.35, lampScale, 0.12, 'topple'),
      (index) => !plan.anchorLamps.has(index), (index, broken) => this.setLampBroken(index, broken));
    this.breakables.register('pine', pines, kind(models.pine, 0.9, 1, 0.15, 'topple'));
    this.breakables.register('xmas-tree', trees, kind(models['xmas-tree'], 0.8, YARD_TREE_HEIGHT / models['xmas-tree'].size.y, 0.12, 'topple'),
      (index) => index >= plan.solidTrees);
    this.breakables.register('snow-drift', drifts, kind(models['snow-drift'], 1.1, 1, 0.06, 'burst'));
    this.breakables.register('snowman', snowmen, kind(models.snowman, 0.55, 1, 0.1, 'burst'));
    this.breakables.register('realistic-snowman', realSnowmen, kind(models['realistic-snowman'], 0.55, 1.15, 0.1, 'burst'));
    this.breakables.register('mailbox', mailboxes, kind(models.mailbox, 0.4, 1, 0.08, 'topple'));
    this.breakables.register('signpost', signposts, kind(models['north-pole-signpost'], 0.35, 1, 0.1, 'topple'));
    this.breakables.register('nutcracker', nutcrackers, kind(models.nutcracker, 0.45, NUTCRACKER_SCALE, 0.15, 'topple'));
    this.breakables.register('igloo', igloos, kind(models['igloo-house'], 2.7, 1, 0.3, 'burst'));
    this.breakables.register('snowmobile', snowmobiles, kind(models.snowmobile, 1.0, 1, 0.12, 'topple'));
    this.breakables.register('sack', sacks, kind(models.sack, 0.5, SACK_SCALE, 0.05, 'gifts'));
    this.breakables.register('hay-bale', hay, kind(models['hay-bale'], 0.8, 1, 0.1, 'burst'));
    this.breakables.register('ice-block', iceBlocks, kind(models['ice-block'], 0.6, 1, 0.08, 'burst'));
    this.breakables.build();
    this.group.add(this.breakables.group);

    // --- Yetis: walkers in the parks (cloned rig each), riders on the streets ---
    const yetiOptions = { ...DEFAULT_YETI_OPTIONS, viewDistance: DEFAULT_YETI_OPTIONS.viewDistance * this.viewScale };
    plan.yetiPaths.forEach((path, index) => {
      const rig = { scene: index === 0 ? kit.yeti.scene : cloneSkinned(kit.yeti.scene), animations: kit.yeti.animations };
      const yeti = new Yeti(rig, path, yetiOptions);
      this.yetis.push(yeti);
      this.group.add(yeti.object);
    });
    // Mall Santa: the walking-yeti entity on a loop round the first market's tree.
    const marketTree = plan.marketTrees[0];
    this.mallSanta = marketTree
      ? new Yeti(
          kit.workshopSanta,
          { x: marketTree.x, z: marketTree.z, radius: MALL_SANTA_LOOP, phase: 0 },
          { scale: MALL_SANTA_SCALE, viewDistance: MALL_SANTA_VIEW * this.viewScale, stride: MALL_SANTA_STRIDE },
        )
      : null;
    if (this.mallSanta) {
      this.mallSanta.object.name = 'MallSanta';
      this.group.add(this.mallSanta.object);
    }
    // Street wanderers: placed on sidewalks near the sleigh by updateWanderers().
    this.strolls = plan.strolls;
    const wandererCount = plan.strolls.length > 0 ? Math.max(1, Math.round(WANDERER_COUNT * Math.min(1, this.viewScale))) : 0;
    for (let i = 0; i < wandererCount; i++) {
      const yeti = new Yeti({ scene: cloneSkinned(kit.yeti.scene), animations: kit.yeti.animations }, { x: 0, z: 0, radius: 1, phase: 0 }, yetiOptions);
      yeti.object.name = 'StreetYeti';
      yeti.object.visible = false;
      this.wanderers.push(yeti);
      this.wanderStroll.push(-1);
      this.yetis.push(yeti);
      this.group.add(yeti.object);
    }
    this.riders = new YetiRiders(map, kit.riderYeti, models.snowmobile, {
      ...DEFAULT_YETI_RIDER_OPTIONS,
      count: RIDER_COUNT,
      viewDistance: DEFAULT_YETI_RIDER_OPTIONS.viewDistance * this.viewScale,
    });
    this.group.add(this.riders.group);

    // --- Glow halos: camera-facing additive billboards (lamps + bulbs) ------
    const haloMaterial = createHaloMaterial();
    const haloGeometry = new THREE.PlaneGeometry(1, 1);
    this.lampHeads = plan.lampHeads;
    this.lampBroken = new Uint8Array(plan.lamps.length);
    this.lampHalos = this.buildLampHalos(plan.lampHeads, haloGeometry, haloMaterial, excluded);

    // --- Strung lights: wires (merged per chunk) + bulbs (instanced per chunk) ---
    const bulbCount = this.buildSpans(plan.spans, haloGeometry, haloMaterial, excluded);

    // --- Fake light pools under every lamp -----------------------------------
    this.poolTexture = createPoolTexture();
    this.poolSlots = new Int32Array(plan.lamps.length);
    this.poolMatrices = new Float32Array(plan.lamps.length * 16);
    const starModel = models['ice-star'];
    const starPools = plan.stars.map((star) => ({ x: star.x, z: star.z, radius: STAR_POOL_PER_HEIGHT * starModel.size.y * star.scale }));
    this.buildPools(plan.lamps, plan.lampStreetDirs, starPools, excluded);
    this.buildStarHalos(plan.stars, starModel, haloGeometry, haloMaterial, excluded);

    // --- Real light pool: PointLights re-assigned to the nearest lamps -------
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

    // Bolted-down lamps (festoon anchors) are solid instead of breakable.
    const colliders = [...plan.colliders];
    for (const lamp of plan.anchorLamps) {
      colliders.push({ x: plan.lamps[lamp].x, z: plan.lamps[lamp].z, yaw: 0, halfX: 0.3, halfZ: 0.3, height: LAMP_HEIGHT });
    }
    this.colliders = colliders;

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
      infillCottages: houseSites.filter((site) => site.infill).length,
      igloos: plan.igloos.length,
      realSnowmen: plan.realSnowmen.length,
      nutcrackers: plan.nutcrackers.length,
      fishingKits: plan.fishingKits.length,
      iceBlocks: plan.iceBlocks.length,
      roadIceBlocks: plan.iceBlocks.length - plan.roadIceStart,
      rinks: plan.rinks.length,
      strolls: plan.strolls.length,
      icePatches: plan.icePatches.length,
      hayBales: plan.hayBales.length,
      snowmobiles: plan.snowmobiles.length,
      plows: plan.plows.length,
      stables: plan.stables.length,
      displaySleighs: plan.displaySleighs.length,
      markets: plan.markets.length,
      xmasTrees: plan.xmasTrees.length,
      sacks: plan.sacks.length,
      signposts: plan.signposts.length,
      yetis: this.yetis.length,
      riders: RIDER_COUNT,
      breakable: this.breakables.counts,
      colliders: colliders.length,
      drawCalls,
      instances,
    };
    const spot = (placement: Placement | null | undefined): LandmarkSpot | null =>
      placement ? { x: placement.x, z: placement.z, yaw: placement.yaw } : null;
    const infill = houseSites.find((site) => site.infill);
    this.landmarks = {
      stable: spot(plan.packStableCount > 0 ? plan.stables[0] : null),
      signpost: spot(plan.signposts[0]),
      yeti: plan.yetiPaths[0] ? { x: plan.yetiPaths[0].x, z: plan.yetiPaths[0].z, yaw: 0 } : null,
      nutcracker: spot(plan.nutcrackers[0]),
      fishingKit: spot(plan.fishingKits[0]),
      rinks: plan.rinks.map((rink) => ({ x: rink.x, z: rink.z, yaw: rink.yaw })),
      roadIce: spot(plan.iceBlocks[plan.roadIceStart]),
      igloo: spot(plan.igloos[0]),
      realSnowman: spot(plan.realSnowmen[0]),
      snowmobile: spot(plan.snowmobiles[0]),
      plow: spot(plan.plows[0]),
      market: spot(plan.markets[0]),
      extraStable: spot(plan.stables[plan.packStableCount]),
      cornerSignpost: spot(plan.signposts[1]),
      yardTree: spot(plan.xmasTrees[plan.solidTrees]),
      infillHome: infill ? { x: infill.x, z: infill.z, yaw: infill.yaw } : null,
      mallSanta: spot(plan.marketTrees[0]),
      icePatch: spot(plan.icePatches[0]),
      stars: plan.stars.map((star) => ({ x: star.x, z: star.z, yaw: star.yaw })),
      riders: Array.from({ length: RIDER_COUNT }, () => ({ x: 0, z: 0, yaw: 0 })),
      wanderers: this.wanderers.map(() => ({ x: 0, z: 0, yaw: 0 })),
    };
  }

  /**
   * Keeps the street wanderers near the sleigh: any without a stretch, or
   * left more than WANDER_RECYCLE m away, moves to a free sidewalk stretch
   * in the ring round the sleigh (scanning from a rolling offset so they
   * turn up in different places), clear of the other wanderers.
   */
  private updateWanderers(delta: number, x: number, z: number): void {
    if (this.wanderers.length === 0) return;
    this.wanderCheck -= delta;
    if (this.wanderCheck > 0) return;
    this.wanderCheck = WANDER_CHECK_SECONDS;
    const n = this.strolls.length;
    for (let w = 0; w < this.wanderers.length; w++) {
      const yeti = this.wanderers[w];
      if (this.wanderStroll[w] >= 0 && Math.hypot(yeti.x - x, yeti.z - z) <= WANDER_RECYCLE) continue;
      this.wanderPick = (this.wanderPick + 7919) % n;
      for (let k = 0; k < n; k++) {
        const index = (this.wanderPick + k) % n;
        const line = this.strolls[index];
        const mx = (line.ax + line.bx) / 2;
        const mz = (line.az + line.bz) / 2;
        const distance = Math.hypot(mx - x, mz - z);
        if (distance < WANDER_RING_MIN || distance > WANDER_RING_MAX || this.wanderStroll.includes(index)) continue;
        let crowded = false;
        for (let o = 0; o < this.wanderers.length && !crowded; o++) {
          crowded = o !== w && this.wanderStroll[o] >= 0 && Math.hypot(this.wanderers[o].x - mx, this.wanderers[o].z - mz) < WANDER_GAP;
        }
        if (crowded) continue;
        this.wanderStroll[w] = index;
        yeti.stroll(line, hash01(index, this.wanderPick, 261), hash01(index, this.wanderPick, 262) < 0.5 ? 1 : -1);
        break;
      }
    }
  }

  /**
   * Per-frame update: chunk visibility by distance, near/mid/far LOD swaps,
   * the six warm PointLights, the yetis (walkers and riders), the mall Santa
   * and breakable debris / respawns. Allocation-free.
   *
   * @param sleighPosition - Current sleigh position (world space).
   * @param delta - Animation time step (s); 0 freezes the yetis and debris (reduced motion, test states).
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
    this.updateWanderers(delta, x, z);
    for (let i = 0; i < this.yetis.length; i++) this.yetis[i].update(delta, x, z);
    this.mallSanta?.update(delta, x, z);
    this.riders.update(delta, x, z);
    const riders = this.landmarks.riders;
    for (let i = 0; i < riders.length; i++) {
      riders[i].x = this.riders.positions[i * 2];
      riders[i].z = this.riders.positions[i * 2 + 1];
    }
    const wanderers = this.landmarks.wanderers;
    for (let i = 0; i < wanderers.length; i++) {
      wanderers[i].x = this.wanderers[i].x;
      wanderers[i].z = this.wanderers[i].z;
      wanderers[i].yaw = this.wanderers[i].object.rotation.y;
    }
    this.breakables.update(delta, x, z);
  }

  /**
   * Tests the sleigh's collision spheres against breakable props (which
   * smash) and the yetis (a harmless bump: they hop and spin out).
   *
   * @param bodies - Sleigh collision spheres (`Sleigh.bodies`).
   * @param velocityX - Sleigh velocity x (m/s).
   * @param velocityZ - Sleigh velocity z (m/s).
   * @returns This frame's outcome (a reused object), or null when nothing was hit.
   */
  collide(bodies: readonly CollisionBody[], velocityX: number, velocityZ: number): DressingHit | null {
    const out = this.hit;
    const smash = this.breakables.collide(bodies, velocityX, velocityZ);
    if (smash) {
      out.effect = smash.effect;
      out.speedLoss = smash.speedLoss;
      out.normalX = smash.normalX;
      out.normalZ = smash.normalZ;
      out.x = smash.x;
      out.z = smash.z;
      out.height = smash.height;
      out.strength = smash.strength;
      out.count = smash.count;
      return out;
    }
    for (const body of bodies) {
      const bottom = body.position.y - body.radius;
      let bumped = this.riders.collide(body.position.x, body.position.z, bottom, body.radius, this.bump);
      if (!bumped) {
        for (const yeti of this.yetis) {
          if (!yeti.collide(body.position.x, body.position.z, bottom, body.radius)) continue;
          const dx = body.position.x - yeti.x;
          const dz = body.position.z - yeti.z;
          const length = Math.hypot(dx, dz) || 1;
          this.bump.x = yeti.x;
          this.bump.z = yeti.z;
          this.bump.normalX = dx / length;
          this.bump.normalZ = dz / length;
          bumped = true;
          break;
        }
      }
      if (!bumped) continue;
      out.effect = 'bump';
      out.speedLoss = RIDER_BUMP_SPEED_LOSS;
      out.normalX = this.bump.normalX;
      out.normalZ = this.bump.normalZ;
      out.x = this.bump.x;
      out.z = this.bump.z;
      out.height = 2.4;
      out.strength = Math.min(1, 0.3 + Math.hypot(velocityX, velocityZ) / 30);
      out.count = 0;
      return out;
    }
    return null;
  }

  /** Where the mall Santa is now (x, z), for QA captures; NaN when the city has no market. */
  mallSantaAt(): [number, number] {
    return this.mallSanta ? [this.mallSanta.x, this.mallSanta.z] : [NaN, NaN];
  }

  /** New shift: every knocked-over prop stands again, the yetis and the mall Santa start their rounds afresh. */
  resetProps(): void {
    this.breakables.reset();
    this.riders.reset();
    for (const yeti of this.yetis) yeti.reset();
    this.mallSanta?.reset();
  }

  /** Frees every geometry, material, texture and instance buffer the dressing owns. */
  dispose(): void {
    for (const yeti of this.yetis) yeti.dispose();
    this.mallSanta?.dispose();
    this.riders.dispose();
    this.breakables.dispose();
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
      appendTo(byChunk, this.chunkAt((span.ax + span.bx) / 2, (span.az + span.bz) / 2), span);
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

  /**
   * One map-wide InstancedMesh of warm halo billboards around the lamp
   * glass (slot = lamp index). A halo is 2 triangles and fades out with
   * camera distance in its shader (HALO_FADE_FAR, inside the fog), so one
   * draw call for all lamps beats one per chunk; a broken lamp's slot is
   * collapsed ({@link setLampBroken}).
   */
  private buildLampHalos(
    heads: Float32Array,
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    excluded: THREE.Object3D[],
  ): THREE.InstancedMesh | null {
    const count = heads.length / 3;
    if (count === 0) return null;
    const matrix = new THREE.Matrix4();
    const mesh = new THREE.InstancedMesh(geometry, material, count);
    mesh.name = 'LampHalos';
    for (let lamp = 0; lamp < count; lamp++) {
      mesh.setMatrixAt(lamp, this.haloMatrix(heads, lamp, matrix));
      mesh.setColorAt(lamp, LAMP_HALO_COLOR);
    }
    mesh.computeBoundingSphere();
    mesh.renderOrder = 2;
    this.group.add(mesh);
    excluded.push(mesh);
    return mesh;
  }

  /** Halo billboard matrix for one lamp head. */
  private haloMatrix(heads: Float32Array, lamp: number, out: THREE.Matrix4): THREE.Matrix4 {
    out.makeScale(LAMP_HALO_SIZE, LAMP_HALO_SIZE, LAMP_HALO_SIZE);
    return out.setPosition(heads[lamp * 3], heads[lamp * 3 + 1], heads[lamp * 3 + 2]);
  }

  /** A knocked-over lamp goes dark: halo and light pool hidden, no PointLight assigned. */
  private setLampBroken(lamp: number, broken: boolean): void {
    this.lampBroken[lamp] = broken ? 1 : 0;
    const matrix = this.lampScratch;
    if (this.lampHalos) {
      this.lampHalos.setMatrixAt(lamp, broken ? matrix.makeScale(0, 0, 0) : this.haloMatrix(this.lampHeads, lamp, matrix));
      this.lampHalos.instanceMatrix.needsUpdate = true;
    }
    const pool = this.poolMeshes[lamp];
    if (pool) {
      const slot = this.poolSlots[lamp];
      if (broken) matrix.makeScale(0, 0, 0);
      else matrix.fromArray(this.poolMatrices, lamp * 16);
      pool.setMatrixAt(slot, matrix);
      pool.instanceMatrix.needsUpdate = true;
    }
  }

  /**
   * Halo billboards round the ice stars' lanterns (all stars in one
   * InstancedMesh; it fades with distance in its shader). Their warm snow
   * pools are built with the lamp pools (see buildPools).
   */
  private buildStarHalos(
    stars: Placement[],
    model: PropModel,
    haloGeometry: THREE.BufferGeometry,
    haloMaterial: THREE.Material,
    excluded: THREE.Object3D[],
  ): void {
    if (stars.length === 0) return;
    const lanternY = model.glowBounds ? (model.glowBounds.min.y + model.glowBounds.max.y) / 2 : model.size.y * 0.5;
    const halos = new THREE.InstancedMesh(haloGeometry, haloMaterial, stars.length);
    halos.name = 'StarHalos';
    const matrix = new THREE.Matrix4();
    stars.forEach((star, index) => {
      const halo = STAR_HALO_PER_HEIGHT * model.size.y * star.scale;
      matrix.makeScale(halo, halo, halo).setPosition(star.x, lanternY * star.scale, star.z);
      halos.setMatrixAt(index, matrix);
      halos.setColorAt(index, STAR_HALO_COLOR);
    });
    halos.computeBoundingSphere();
    halos.renderOrder = 2;
    this.group.add(halos);
    excluded.push(halos);
  }

  /**
   * One InstancedMesh per chunk of soft additive warm discs on the ground:
   * one under each lamp, shifted toward its street, then one under each ice
   * star (sized per star). Each instance carries its colour × opacity, so
   * both kinds share a draw call per chunk.
   */
  private buildPools(
    lamps: Placement[],
    streetDirs: Float32Array,
    starPools: readonly { x: number; z: number; radius: number }[],
    excluded: THREE.Object3D[],
  ): void {
    const geometry = new THREE.PlaneGeometry(POOL_RADIUS * 2, POOL_RADIUS * 2);
    geometry.rotateX(-Math.PI / 2); // lie flat, facing up
    const material = new THREE.MeshBasicMaterial({
      map: this.poolTexture,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      // Fog would add fog-blue in additive blending; chunks beyond
      // POOL_VIEW_DISTANCE are hidden instead.
      fog: false,
    });
    // Additive: colour × opacity per instance equals the material's colour at that opacity.
    const lampColor = new THREE.Color(POOL_COLOR).multiplyScalar(POOL_OPACITY);
    const starColor = new THREE.Color(STAR_POOL_COLOR).multiplyScalar(STAR_POOL_OPACITY);
    const byChunk = new Map<Chunk, number[]>();
    const starsByChunk = new Map<Chunk, number[]>();
    lamps.forEach((lamp, index) => appendTo(byChunk, this.chunkAt(lamp.x, lamp.z), index));
    starPools.forEach((pool, index) => {
      const chunk = this.chunkAt(pool.x, pool.z);
      if (!byChunk.has(chunk)) byChunk.set(chunk, []);
      appendTo(starsByChunk, chunk, index);
    });
    const matrix = new THREE.Matrix4();
    for (const [chunk, indices] of byChunk) {
      const stars = starsByChunk.get(chunk) ?? [];
      const mesh = new THREE.InstancedMesh(geometry, material, indices.length + stars.length);
      mesh.name = 'LampPools';
      stars.forEach((starIndex, k) => {
        const pool = starPools[starIndex];
        const scale = pool.radius / POOL_RADIUS;
        matrix.makeScale(scale, 1, scale).setPosition(pool.x, POOL_Y, pool.z);
        mesh.setMatrixAt(indices.length + k, matrix);
        mesh.setColorAt(indices.length + k, starColor);
      });
      indices.forEach((lampIndex, slot) => {
        mesh.setColorAt(slot, lampColor);
        const lamp = lamps[lampIndex];
        const x = lamp.x + streetDirs[lampIndex * 2] * POOL_STREET_SHIFT;
        const z = lamp.z + streetDirs[lampIndex * 2 + 1] * POOL_STREET_SHIFT;
        matrix.makeTranslation(x, POOL_Y, z);
        mesh.setMatrixAt(slot, matrix);
        // Remembered so a knocked-over lamp's pool can be hidden and restored.
        this.poolMeshes[lampIndex] = mesh;
        this.poolSlots[lampIndex] = slot;
        matrix.toArray(this.poolMatrices, lampIndex * 16);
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
          if (this.lampBroken[lamp]) continue;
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
  /**
   * Small street furniture: chunks culled at DETAIL_VIEW_DISTANCE instead of
   * the fog line (pooled layers: the default {@link poolRadius}).
   */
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
   * would be a dozen. Glow parts are pooled too, within {@link poolGlowRadius}.
   */
  pooled?: boolean;
  /**
   * Radius (m, before viewScale) within which a pooled layer's far
   * instances are drawn (default: DETAIL_VIEW_DISTANCE for detail layers,
   * PROP_VIEW_DISTANCE otherwise).
   */
  poolRadius?: number;
  /** Radius (m, before viewScale) for a pooled layer's far glow parts (default: poolRadius). */
  poolGlowRadius?: number;
  /**
   * Whether far glow parts get ink outlines (default true). Off for lit
   * windows a block or more away: their outline is a sub-pixel smudge and
   * skipping the ink prepass saves a draw call per mesh.
   */
  farGlowInk?: boolean;
  /**
   * Whether the layer takes ink outlines at all (default true). Off for
   * flat ground decals (the river ice patches), whose bumpy tops would
   * otherwise ink as a scatter of black specks.
   */
  ink?: boolean;
  /**
   * Far instances draw the model's LOD1 parts instead of a proxy (set
   * pieces like the rink, whose flat footprint no lathe proxy captures).
   * Needs `nearCount > 0` and a model with LOD1; no mid ring.
   */
  farLod?: boolean;
  /**
   * Per-instance colours (linear RGB, 3 per placement) for the model's
   * {@link PropPart.tintable} parts (the cottage wall paint).
   */
  tints?: Float32Array;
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
  /**
   * Map-wide pooled set (one bucket): instead of fixed slots, its meshes are
   * re-packed with the far instances within the layer's pool radius on every
   * LOD reselect (see PropLayer.packPooled).
   */
  pooled: boolean;
  /** Pooled sets: squared draw radius (m²) around the sleigh. */
  radius2: number;
}

/** Spatial chunk: three groups with their own cull distances. */
interface Chunk {
  ix: number;
  iz: number;
  /** Unpooled set pieces (market tree, star, rink), festoons and bulb halos: culled at PROP_VIEW_DISTANCE. */
  props: THREE.Group;
  /** Unpooled street furniture (lamp posts, drifts, mailboxes, river camps): culled at DETAIL_VIEW_DISTANCE. */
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
 *   every part otherwise. Glow parts may skip the ink pass
 *   ({@link LayerOptions.farGlowInk}), exposed via {@link inkExcluded}.
 * - **Near** (global, `nearCount` slots): every full-detail part for the
 *   instances nearest the sleigh within `nearRadius`.
 * - **Mid** (global, `midCount` slots, props with a `lod` model): the LOD
 *   parts for the next-nearest instances within `midRadius`.
 *
 * An instance promoted to near or mid has its slot in every far mesh of
 * its chunk collapsed to a zero matrix, restored when it drops back (pooled
 * far meshes are re-packed without it instead), so no instance is ever drawn
 * twice. Reselection happens only after the sleigh moves
 * {@link LOD_RESELECT_DISTANCE}.
 */
class PropLayer implements BreakableLayer {
  private readonly matrices: Float32Array;
  private readonly xs: Float32Array;
  private readonly zs: Float32Array;
  private readonly scales: Float32Array;
  /** Per instance: 1 while broken (hidden at every LOD; see BreakableProps). */
  private readonly broken: Uint8Array;
  private readonly tints: Float32Array | null;
  /** Far meshes of each chunk bucket; an instance has the same slot in each of its bucket's meshes. */
  private readonly farSets: FarSet[] = [];
  /** Glow meshes that skip the ink prepass: near/mid always, far per LayerOptions.farGlowInk. */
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
    readonly model: PropModel,
    placements: Placement[],
    options: LayerOptions,
    chunkGroupAt: (x: number, z: number) => THREE.Group,
    nearParent: THREE.Group,
    poolRadius: number,
    poolGlowRadius: number,
  ) {
    const count = placements.length;
    this.matrices = new Float32Array(count * 16);
    this.xs = new Float32Array(count);
    this.zs = new Float32Array(count);
    this.scales = new Float32Array(count);
    this.broken = new Uint8Array(count);
    this.tints = options.tints ?? null;
    const farLod = options.farLod === true ? model.lod : null;
    const lod = (model.proxy !== null || farLod !== null) && options.nearCount > 0;
    const mid = lod && farLod === null && model.lod !== null && (options.midCount ?? 0) > 0;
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
      this.scales[index] = placement.scale;
    });

    // Far layer: body parts (proxy, or the full model) and glow parts each
    // bucketed by the group chunkGroupAt picks for an instance (its chunk's
    // props or detail group, or one map-wide bucket when pooled).
    const farParts = lod && farLod ? farLod : model.parts;
    const farGlow = (model.lod && mid ? model.lod : farParts).filter((part) => part.kind === 'glow');
    const farBody: PropPart[] = lod && !farLod && model.proxy ? [model.proxy] : farParts.filter((part) => part.kind !== 'glow');
    const farShadow = options.farCastShadow ?? options.castShadow;
    for (const [parts, glow] of [[farBody, false], [farGlow, true]] as const) {
      if (parts.length === 0) continue;
      const radius = glow ? poolGlowRadius : poolRadius;
      const set: FarSet = { bucket: new Int32Array(count), slot: new Int32Array(count), meshes: [], pooled: false, radius2: radius * radius };
      const buckets = new Map<THREE.Group, number[]>();
      for (let i = 0; i < count; i++) {
        appendTo(buckets, chunkGroupAt(this.xs[i], this.zs[i]), i);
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
          indices.forEach((instance, slot) => this.copyInstance(mesh, slot, instance));
          mesh.computeBoundingSphere();
          group.add(mesh);
          meshes.push(mesh);
          if (glow && options.farGlowInk === false) this.inkExcluded.push(mesh);
        }
        set.meshes.push(meshes);
        // One map-wide bucket of a layer with LOD tiers: re-packed by distance in update().
        if (group === nearParent && buckets.size === 1 && lod) set.pooled = true;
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
        // Light sources take no ink: a black outline swallows a bulb a few cm
        // across (playtest: the house lights read as black dots).
        if (part.kind === 'glow') this.inkExcluded.push(mesh);
        nearParent.add(mesh);
      }
    };
    if (lod) addTier(model.parts, this.nearCapacity, options.castShadow, 'near', this.nearMeshes);
    if (mid && model.lod) addTier(model.lod, this.midCapacity, options.midCastShadow ?? options.castShadow, 'mid', this.midMeshes);
    if (options.ink === false) {
      for (const set of this.farSets) for (const meshes of set.meshes) for (const mesh of meshes) if (!this.inkExcluded.includes(mesh)) this.inkExcluded.push(mesh);
      this.inkExcluded.push(...this.nearMeshes, ...this.midMeshes);
    }
  }

  private createMesh(part: PropPart, count: number, castShadow: boolean): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(part.geometry, part.material, count);
    mesh.castShadow = castShadow && part.kind !== 'glow';
    mesh.receiveShadow = part.kind !== 'glow';
    // Wall paint per instance (tintable parts only: on others it would tint the whole prop).
    if (part.tintable && this.tints) mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(count * 3), 3);
    return mesh;
  }

  // ---- BreakableLayer ---------------------------------------------------------

  get instanceCount(): number {
    return this.xs.length;
  }

  instanceX(index: number): number {
    return this.xs[index];
  }

  instanceZ(index: number): number {
    return this.zs[index];
  }

  instanceScale(index: number): number {
    return this.scales[index];
  }

  instanceMatrix(index: number, out: THREE.Matrix4): void {
    out.fromArray(this.matrices, index * 16);
  }

  /**
   * Hides (or restores) one instance at every level of detail. A broken
   * instance is skipped by near/mid selection, so the next update drops it
   * from those tiers too.
   */
  setBroken(index: number, broken: boolean): void {
    if (this.broken[index] === (broken ? 1 : 0)) return;
    this.broken[index] = broken ? 1 : 0;
    const promoted = this.promoted.length > 0 && this.promoted[index] !== 0;
    if (!promoted) {
      if (broken) this.setFarMatrix(index, this.zeroMatrix);
      else this.setFarMatrix(index, this.scratch.fromArray(this.matrices, index * 16));
    }
    // Force reselection on the next update (drops a broken near/mid instance at once).
    this.lastX = Infinity;
    this.lastZ = Infinity;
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
      if (this.broken[i]) continue;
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
        // Dropped back to far: show its far copy again (a broken one stays hidden).
        this.setFarMatrix(id, this.broken[id] ? this.zeroMatrix : this.scratch.fromArray(this.matrices, id * 16));
        this.promoted[id] = 0;
      }
    }
    this.promotedCount = 0;
    for (let j = 0; j < nearFound; j++) this.markPromoted(this.nearIds[j]);
    for (let j = 0; j < midFound; j++) this.markPromoted(this.midIds[j]);

    this.fillTier(this.nearMeshes, this.nearIds, nearFound);
    this.fillTier(this.midMeshes, this.midIds, midFound);
    for (let s = 0; s < this.farSets.length; s++) if (this.farSets[s].pooled) this.packPooled(this.farSets[s], x, z);
  }

  /**
   * Re-packs a pooled far set with the instances that are far (not
   * promoted), standing (not broken) and within the pool radius: a pooled
   * mesh spans the map, so without this every instance would be drawn
   * (colour + ink) from anywhere. Allocation-free; runs per LOD reselect.
   */
  private packPooled(set: FarSet, x: number, z: number): void {
    const meshes = set.meshes[0];
    let count = 0;
    for (let i = 0; i < this.xs.length; i++) {
      if (this.broken[i] || this.promoted[i] !== 0) continue;
      const dx = this.xs[i] - x;
      const dz = this.zs[i] - z;
      if (dx * dx + dz * dz > set.radius2) continue;
      for (let m = 0; m < meshes.length; m++) this.copyInstance(meshes[m], count, i);
      count++;
    }
    for (let m = 0; m < meshes.length; m++) {
      const mesh = meshes[m];
      mesh.count = count;
      mesh.visible = count > 0;
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.computeBoundingSphere();
    }
  }

  private markPromoted(id: number): void {
    this.promoted[id] = 1;
    this.promotedIds[this.promotedCount++] = id;
  }

  /** Copies the selected instances' matrices into one tier's meshes. */
  private fillTier(meshes: readonly THREE.InstancedMesh[], ids: Int32Array, count: number): void {
    for (const mesh of meshes) {
      for (let j = 0; j < count; j++) this.copyInstance(mesh, j, ids[j]);
      if (mesh.instanceColor && this.tints) mesh.instanceColor.needsUpdate = true;
      mesh.count = count;
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere(); // keeps frustum culling valid for the moving set
    }
  }

  /** Copies one instance's matrix (and wall tint, if the mesh is tinted) into `slot` of `mesh`. */
  private copyInstance(mesh: THREE.InstancedMesh, slot: number, instance: number): void {
    const array = mesh.instanceMatrix.array as Float32Array;
    for (let k = 0; k < 16; k++) array[slot * 16 + k] = this.matrices[instance * 16 + k];
    if (mesh.instanceColor && this.tints) {
      const colors = mesh.instanceColor.array as Float32Array;
      colors[slot * 3] = this.tints[instance * 3];
      colors[slot * 3 + 1] = this.tints[instance * 3 + 1];
      colors[slot * 3 + 2] = this.tints[instance * 3 + 2];
    }
  }

  /** Writes `matrix` into an instance's slot in every far (non-pooled) mesh of its chunk. */
  private setFarMatrix(id: number, matrix: THREE.Matrix4): void {
    for (let s = 0; s < this.farSets.length; s++) {
      const set = this.farSets[s];
      if (set.pooled) continue; // re-packed by update() (callers force a reselect)
      for (const mesh of set.meshes[set.bucket[id]]) {
        mesh.setMatrixAt(set.slot[id], matrix);
        mesh.instanceMatrix.needsUpdate = true;
      }
    }
  }
}

/** Appends `value` to the list stored under `key`, creating the list on first use. */
function appendTo<K, V>(lists: Map<K, V[]>, key: K, value: V): void {
  const list = lists.get(key);
  if (list) list.push(value);
  else lists.set(key, [value]);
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
  /** Centrepiece trees of the pack's Christmas markets (the mall Santa strolls round the first). */
  marketTrees: Placement[];
  stalls: Placement[];
  /** Ice-star sculptures: the market star (if it fits) first, then the park and corner stars. */
  stars: Placement[];
  /** Rinks: The Forks lawn first, then the rinks on the river ice, then the park rinks. */
  rinks: Placement[];
  /** Cottages on converted house lots and infill homes (HouseSites). */
  cottages: Placement[];
  /** How many of {@link stables} are the pack's own stable corners (they come first). */
  packStableCount: number;
  /** Every stable: the pack's stable corners first, then the extra stable corners. */
  stables: Placement[];
  hayBales: Placement[];
  displaySleighs: Placement[];
  /** Decorated trees: market-cluster centrepieces first ({@link solidTrees} of them), then yard trees. */
  xmasTrees: Placement[];
  solidTrees: number;
  /** Centres of the extra Christmas market clusters. */
  markets: Placement[];
  /** Gift sacks at stables and markets. */
  sacks: Placement[];
  /** Signposts: the North Pole one on the spawn street first, then corner signposts. */
  signposts: Placement[];
  /** Ice-fishing spots and cut ice blocks on the frozen river near The Forks. */
  fishingKits: Placement[];
  iceBlocks: Placement[];
  /** Index of the first kerbside ice block in {@link iceBlocks} (the river camps' come first). */
  roadIceStart: number;
  /** Snow-crusted hex ice patches on the rivers round The Forks. */
  icePatches: Placement[];
  /** Nutcracker guards: those flanking the Old Market Square tree first, then the market clusters' pairs. */
  nutcrackers: Placement[];
  igloos: Placement[];
  realSnowmen: Placement[];
  snowmobiles: Placement[];
  plows: Placement[];
  /** Sidewalk stretches the street-wandering yetis pace. */
  strolls: YetiStroll[];
  /** The yetis' walking loops in parks. */
  yetiPaths: YetiPath[];
  /** Lamp indices whose lamp top anchors a festoon: bolted down (solid), never knocked over. */
  anchorLamps: Set<number>;
  /** Solid set-piece colliders (stalls, stables, display sleighs, plows, market trees, pack props; the constructor adds anchor lamps). */
  colliders: HouseCollider[];
  /** The pack's kit props (and kit-model landmarks), by kit id. */
  packProps: Map<PropId, PackPropPlacement[]>;
}

/** A circle that scatter props keep out of (set pieces). */
interface Reserved {
  x: number;
  z: number;
  radius: number;
}

/**
 * Plans every placement: the pack's set pieces and kit props where the pack
 * put them, everything else from the map (see the tuning constants for the rules).
 */
function planDressing(city: CityLayout, kit: PropKit, houseSites: readonly HouseSite[]): DressingPlan {
  const { map } = city;
  const [spawnX, spawnZ] = map.meta.spawn;
  const roadIndex = new RoadSurfaceIndex(map.roads);
  const buildings = new PolygonIndex(map.buildings.map((building) => building.footprint), 20, 3);
  const water = new PolygonIndex(map.water.map((area) => area.points), 50, 1);
  const intersections = findIntersections(map.roads);
  const piecesOf = (kind: PlacedSetPiece['kind']): PlacedSetPiece[] => city.setPieces.filter((piece) => piece.kind === kind);
  const squareMarkets = piecesOf('christmas-market');
  const packRinks = piecesOf('rink');
  const reserved: Reserved[] = [
    ...squareMarkets.map((market) => ({ x: market.x, z: market.z, radius: MARKET_RESERVED_RADIUS })),
    ...packRinks.map((rink) => ({ x: rink.x, z: rink.z, radius: RINK_RESERVED_RADIUS })),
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
  /** Yaw that turns a prop's front (+Z) toward the nearest road, else the fallback. */
  const faceRoad = (x: number, z: number, fallback: number): number => {
    const road = roadIndex.nearest(x, z, nearestRoad);
    return Number.isFinite(road.distance) ? Math.atan2(nearestRoad[0] - x, nearestRoad[1] - z) : fallback;
  };
  // The pack's stable corners face their heading, else the nearest road.
  const packStables: Placement[] = piecesOf('santa-stable').map((piece) => ({
    x: piece.x, y: 0, z: piece.z, yaw: piece.yaw ?? faceRoad(piece.x, piece.z, 0), scale: 1,
  }));
  for (const stable of packStables) reserved.push({ x: stable.x, z: stable.z, radius: STABLE_CLEAR_RADIUS });
  // The pack's kit props: scatter keeps out of their footprint.
  const packProps = planPackProps(city, kit);
  for (const placements of packProps.values()) {
    for (const placement of placements) reserved.push({ x: placement.x, z: placement.z, radius: placement.radius });
  }
  const yetiPaths = planYetiPaths(parks, roadIndex, discClear, fromSpawn);
  for (const path of yetiPaths) reserved.push({ x: path.x, z: path.z, radius: YETI_CLEAR_RADIUS });

  // ---- Extra set pieces in open land: market clusters and stable corners -----
  const homes = new PointIndex(SETPIECE_HOME_GAP + MARKET_CLEAR_RADIUS);
  for (const site of houseSites) homes.add(site.x, site.z);
  const landmarkSpots: readonly PlacedLandmark[] = city.landmarks;
  const nearLandmark = (x: number, z: number, radius: number): boolean =>
    landmarkSpots.some((spot) => Math.hypot(x - spot.x, z - spot.z) < radius);
  const setPieceSpots: { x: number; z: number }[] = [
    ...squareMarkets.map((market) => ({ x: market.x, z: market.z })),
    ...packRinks.map((rink) => ({ x: rink.x, z: rink.z })),
  ];
  const findClearings = (radius: number, cap: number, salt: number): Placement[] => {
    const candidates: { x: number; z: number; yaw: number; key: number }[] = [];
    map.roads.forEach((road, roadId) => {
      if (!SETPIECE_CLASSES.has(road.class)) return;
      walkRoad(road, SETPIECE_STATION / 2, SETPIECE_STATION, (x, z, tx, tz, station) => {
        for (const side of [1, -1]) {
          const nx = -tz * side;
          const nz = tx * side;
          const offset = road.width / 2 + SETPIECE_KERB_GAP + radius;
          const cx = x + nx * offset;
          const cz = z + nz * offset;
          const distance = fromSpawn(cx, cz);
          if (distance < SETPIECE_MIN_SPAWN || distance > SETPIECE_MAX_SPAWN) continue;
          if (roadIndex.surfaceDistance(cx, cz) < radius + 0.5) continue;
          if (inReserved(cx, cz, radius) || homes.hasWithin(cx, cz, radius + SETPIECE_HOME_GAP)) continue;
          if (nearLandmark(cx, cz, radius + SETPIECE_LANDMARK_GAP) || !discClear(cx, cz, radius)) continue;
          candidates.push({ x: cx, z: cz, yaw: Math.atan2(-nx, -nz), key: hash01(roadId, station * 2 + (side > 0 ? 0 : 1), salt) });
        }
      });
    });
    candidates.sort((a, b) => a.key - b.key);
    const chosen: Placement[] = [];
    for (const candidate of candidates) {
      if (chosen.length >= cap) break;
      if (setPieceSpots.some((spot) => Math.hypot(spot.x - candidate.x, spot.z - candidate.z) < SETPIECE_SPACING)) continue;
      // Re-check against set pieces reserved since the scan (markets before stables).
      if (inReserved(candidate.x, candidate.z, radius)) continue;
      setPieceSpots.push(candidate);
      reserved.push({ x: candidate.x, z: candidate.z, radius });
      chosen.push({ x: candidate.x, y: 0, z: candidate.z, yaw: candidate.yaw, scale: 1 });
    }
    return chosen;
  };
  setPieceSpots.push(...packStables);
  const markets = findClearings(MARKET_CLEAR_RADIUS, MARKET_CLUSTER_CAP, 161);
  const extraStables = findClearings(STABLE_CLEAR_RADIUS + 1, EXTRA_STABLE_CAP, 162);

  // ---- Festive grounds (landmarks whose model brings them): sites + candidate grids
  const grounds = landmarkSpots.flatMap((spot) => {
    const ground: FestiveGroundsSpec | undefined = spot.ref.kind === 'code' ? codeLandmark(spot.ref)?.festiveGrounds : undefined;
    if (!ground) return [];
    // Open points on a grid over the grounds, nearest the landmark first
    // (with hashed jitter), so the festival crowds round it rather than thinning out.
    const points: [number, number, number][] = [];
    for (let gx = -ground.radius; gx <= ground.radius; gx += GROUNDS_STEP) {
      for (let gz = -ground.radius; gz <= ground.radius; gz += GROUNDS_STEP) {
        const reach = Math.hypot(gx, gz);
        if (reach > ground.radius || reach < ground.core) continue;
        const x = spot.x + gx;
        const z = spot.z + gz;
        if (roadIndex.surfaceDistance(x, z) < GROUNDS_ROAD_GAP || buildings.blocked(x, z, 1.5) || water.blocked(x, z, 1)) continue;
        points.push([x, z, reach / ground.radius + hash01(Math.round(x), Math.round(z), 271) * GROUNDS_JITTER]);
      }
    }
    points.sort((a, b) => a[2] - b[2]);
    return [{ ...ground, spot, points }];
  });
  /** True if a disc of `radius` at (x, z) fits in the grounds: off roads, buildings, water, reserved zones and the landmark core. */
  const groundsFits = (ground: (typeof grounds)[number], x: number, z: number, radius: number): boolean =>
    Math.hypot(x - ground.spot.x, z - ground.spot.z) >= ground.core + radius &&
    roadIndex.surfaceDistance(x, z) >= radius + 1.5 && discClear(x, z, radius) && !inReserved(x, z, radius) &&
    !homes.hasWithin(x, z, Math.min(radius + SETPIECE_HOME_GAP, SETPIECE_HOME_GAP + MARKET_CLEAR_RADIUS));
  // Market clusters join `markets`, so they get the usual tree, stalls, festoons and guards.
  for (const ground of grounds) {
    const placed: Placement[] = [];
    for (const [x, z] of ground.points) {
      if (placed.length >= ground.markets) break;
      if (placed.some((other) => Math.hypot(other.x - x, other.z - z) < GROUNDS_MARKET_SPACING)) continue;
      if (!groundsFits(ground, x, z, MARKET_CLEAR_RADIUS)) continue;
      const market = { x, y: 0, z, yaw: faceRoad(x, z, 0), scale: 1 };
      placed.push(market);
      markets.push(market);
      reserved.push({ x, z, radius: MARKET_CLEAR_RADIUS });
    }
  }

  // ---- Rinks: The Forks lawn, the river ice, then the neighbourhood parks ------
  /** Distance (m) from (x, z) to the edge of the river it is on, or -1 if on land. */
  const onRiver = (x: number, z: number): number => {
    const id = water.hit(x, z, 0);
    return id < 0 ? -1 : ringDistance(x, z, map.water[id].points);
  };
  const rinkSize = kit.models.rink.size;
  /** Corners and side midpoints of a rink's footprint (padded by `pad` m), in world space. */
  const rinkOutline = (x: number, z: number, yaw: number, scale: number, pad: number): [number, number][] => {
    const halfX = (rinkSize.x / 2) * scale + pad;
    const halfZ = (rinkSize.z / 2) * scale + pad;
    const cos = Math.cos(yaw);
    const sin = Math.sin(yaw);
    const points: [number, number][] = [];
    for (const [lx, lz] of [[1, 1], [1, -1], [-1, 1], [-1, -1], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
      points.push([x + lx * halfX * cos + lz * halfZ * sin, z - lx * halfX * sin + lz * halfZ * cos]);
    }
    return points;
  };
  /** A grid of points (≤ 5 m apart) over a rink's footprint padded by `pad` m, in world space. */
  const rinkGrid = (x: number, z: number, yaw: number, scale: number, pad: number): [number, number][] => {
    const halfX = (rinkSize.x / 2) * scale + pad;
    const halfZ = (rinkSize.z / 2) * scale + pad;
    const stepsX = Math.ceil((2 * halfX) / 5);
    const stepsZ = Math.ceil((2 * halfZ) / 5);
    const cos = Math.cos(yaw);
    const sin = Math.sin(yaw);
    const points: [number, number][] = [];
    for (let i = 0; i <= stepsX; i++) {
      for (let j = 0; j <= stepsZ; j++) {
        const lx = -halfX + (2 * halfX * i) / stepsX;
        const lz = -halfZ + (2 * halfZ * j) / stepsZ;
        points.push([x + lx * cos + lz * sin, z - lx * sin + lz * cos]);
      }
    }
    return points;
  };
  const rinks: Placement[] = packRinks.map((rink) => ({ x: rink.x, y: 0, z: rink.z, yaw: rink.yaw ?? NORTH_YAW, scale: RINK_SCALE }));
  const rinkClear = (x: number, z: number): boolean =>
    rinks.every((other) => Math.hypot(other.x - x, other.z - z) >= RINK_SPACING);

  // River rinks: dart over the rivers' bounds, nearest spawn first; the long
  // axis takes whichever of 12 headings leaves the most ice to either bank.
  const riverCandidates: Placement[] = [];
  const [waterMinX, waterMinZ, waterMaxX, waterMaxZ] = map.water.reduce(
    (box, area) => {
      const [minX, minZ, maxX, maxZ] = polygonBounds(area.points);
      return [Math.min(box[0], minX), Math.min(box[1], minZ), Math.max(box[2], maxX), Math.max(box[3], maxZ)];
    },
    [Infinity, Infinity, -Infinity, -Infinity],
  );
  for (let attempt = 0; attempt < 4000 && map.water.length > 0; attempt++) {
    const x = waterMinX + hash01(attempt, 0, 121) * (waterMaxX - waterMinX);
    const z = waterMinZ + hash01(attempt, 0, 122) * (waterMaxZ - waterMinZ);
    if (onRiver(x, z) < rinkSize.z / 2 + RIVER_RINK_SHORE_GAP) continue;
    if (roadIndex.surfaceDistance(x, z) < RIVER_RINK_BRIDGE_GAP) continue;
    let bestYaw = 0;
    let bestGap = -Infinity;
    for (let k = 0; k < 12; k++) {
      const yaw = (k / 12) * Math.PI;
      const gap = Math.min(...rinkOutline(x, z, yaw, RIVER_RINK_SCALE, 0).map(([px, pz]) => onRiver(px, pz)));
      if (gap > bestGap) {
        bestGap = gap;
        bestYaw = yaw;
      }
    }
    if (bestGap < RIVER_RINK_SHORE_GAP) continue;
    // Open ice: no landmark looming over the boards, and no building (rail-bridge
    // counterweights and piers are thin OSM footprints over the water) anywhere
    // in a 5 m grid over the rink plus 12 m.
    if (nearLandmark(x, z, SETPIECE_LANDMARK_GAP) || rinkGrid(x, z, bestYaw, RIVER_RINK_SCALE, 12).some(([px, pz]) => buildings.blocked(px, pz, 2.5))) continue;
    riverCandidates.push({ x, y: RIVER_ICE_Y, z, yaw: bestYaw, scale: RIVER_RINK_SCALE });
  }
  riverCandidates.sort((a, b) => fromSpawn(a.x, a.z) - fromSpawn(b.x, b.z));
  for (const candidate of riverCandidates) {
    if (rinks.length > RIVER_RINK_CAP) break;
    if (!rinkClear(candidate.x, candidate.z)) continue;
    rinks.push(candidate);
    reserved.push({ x: candidate.x, z: candidate.z, radius: PARK_RINK_RESERVED_RADIUS * RIVER_RINK_SCALE });
  }

  // Park rinks: per park, the clear spot nearest its road (so it is seen from the street).
  let parkRinks = 0;
  for (const park of parks) {
    if (parkRinks >= PARK_RINK_CAP) break;
    if (park.area < PARK_RINK_MIN_AREA || fromSpawn(park.centre[0], park.centre[1]) > PARK_RINK_RADIUS) continue;
    const [minX, minZ, maxX, maxZ] = polygonBounds(park.points);
    let best: Placement | null = null;
    let bestGap = Infinity;
    for (let attempt = 0; attempt < 120; attempt++) {
      const x = minX + hash01(park.id, attempt, 123) * (maxX - minX);
      const z = minZ + hash01(park.id, attempt, 124) * (maxZ - minZ);
      if (!pointInPolygon(x, z, park.points)) continue;
      const roadGap = roadIndex.surfaceDistance(x, z);
      if (roadGap < PARK_RINK_ROAD_GAP_MIN + rinkSize.z / 2 || roadGap > PARK_RINK_ROAD_GAP_MAX || roadGap >= bestGap) continue;
      if (!rinkClear(x, z) || inReserved(x, z, PARK_RINK_RESERVED_RADIUS)) continue;
      if (homes.hasWithin(x, z, PARK_RINK_RESERVED_RADIUS + 4) || nearLandmark(x, z, PARK_RINK_RESERVED_RADIUS + SETPIECE_LANDMARK_GAP)) continue;
      // Boards parallel to the street: the rink's +Z (its short side) faces the road.
      const yaw = faceRoad(x, z, 0);
      const fits = rinkOutline(x, z, yaw, PARK_RINK_SCALE, 2).every(([px, pz]) =>
        pointInPolygon(px, pz, park.points) && roadIndex.surfaceDistance(px, pz) > 1.5 &&
        !buildings.blocked(px, pz, 1) && !water.blocked(px, pz, 1));
      if (!fits || !discClear(x, z, 6)) continue;
      bestGap = roadGap;
      best = { x, y: 0, z, yaw, scale: PARK_RINK_SCALE };
    }
    if (!best) continue;
    rinks.push(best);
    reserved.push({ x: best.x, z: best.z, radius: PARK_RINK_RESERVED_RADIUS });
    setPieceSpots.push(best);
    parkRinks++;
  }
  // Grounds rinks: the first open spots where the whole rink (+4 m) fits.
  for (const ground of grounds) {
    let placed = 0;
    for (const [x, z] of ground.points) {
      if (placed >= ground.rinks) break;
      if (!groundsFits(ground, x, z, 8)) continue;
      const yaw = faceRoad(x, z, 0);
      const fits = rinkGrid(x, z, yaw, 1, 4).every(([px, pz]) =>
        roadIndex.surfaceDistance(px, pz) > 2 && !buildings.blocked(px, pz, 1) && !water.blocked(px, pz, 1) &&
        !inReserved(px, pz, 0) && Math.hypot(px - ground.spot.x, pz - ground.spot.z) > ground.core);
      if (!fits) continue;
      rinks.push({ x, y: 0, z, yaw, scale: 1 });
      reserved.push({ x, z, radius: PARK_RINK_RESERVED_RADIUS });
      placed++;
    }
  }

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
  const anchorLamps = new Set<number>();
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
    // A lamp whose top holds the wire is bolted down (never knocked over).
    if (!a) anchorLamps.add(anchor);
    if (!b) anchorLamps.add(partner);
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
  // Verge and vacant-lot pines along the streets (playtest: "more trees").
  let vergePines = 0;
  map.roads.forEach((road, roadId) => {
    if (!VERGE_PINE_CLASSES.has(road.class)) return;
    walkRoad(road, VERGE_PINE_SPACING / 2, VERGE_PINE_SPACING, (x, z, tx, tz, station) => {
      for (const side of [1, -1]) {
        if (vergePines >= VERGE_PINE_CAP) return;
        const salt = station * 2 + (side > 0 ? 0 : 1);
        if (hash01(roadId, salt, 221) > VERGE_PINE_ACCEPT) continue;
        const offset = road.width / 2 + VERGE_PINE_SETBACK + hash01(roadId, salt, 222) * VERGE_PINE_SETBACK_JITTER;
        const px = x - tz * side * offset;
        const pz = z + tx * side * offset;
        const distance = fromSpawn(px, pz);
        if (distance < VERGE_PINE_MIN_SPAWN || distance > VERGE_PINE_MAX_SPAWN) continue;
        if (roadIndex.surfaceDistance(px, pz) < PINE_ROAD_CLEARANCE) continue;
        if (buildings.blocked(px, pz, PINE_BUILDING_CLEARANCE) || water.blocked(px, pz, 1)) continue;
        if (inReserved(px, pz, 3) || homes.hasWithin(px, pz, VERGE_PINE_HOME_GAP) || pinePoints.hasWithin(px, pz, PINE_SPACING)) continue;
        if (lampPoints.hasWithin(px, pz, 3) || nearLandmark(px, pz, 45)) continue;
        pinePoints.add(px, pz);
        const scale = PINE_SCALE_MIN + hash01(roadId, salt, 223) * (PINE_SCALE_MAX - PINE_SCALE_MIN);
        pines.push({ x: px, y: 0, z: pz, yaw: hash01(roadId, salt, 224) * Math.PI * 2, scale });
        vergePines++;
      }
    });
  });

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
  const igloos: Placement[] = [];
  for (const park of parks) {
    if (igloos.length >= IGLOO_CAP) break;
    if (park.area < IGLOO_MIN_PARK_AREA || fromSpawn(park.centre[0], park.centre[1]) > IGLOO_PARK_RADIUS) continue;
    const [minX, minZ, maxX, maxZ] = polygonBounds(park.points);
    // Big parks get a little igloo village (one per IGLOO_AREA_PER of park).
    const wanted = Math.min(IGLOO_PER_PARK_MAX, 1 + Math.floor(park.area / IGLOO_AREA_PER), IGLOO_CAP - igloos.length);
    let placedIgloos = 0;
    for (let attempt = 0; attempt < 80 * wanted && placedIgloos < wanted; attempt++) {
      const x = minX + hash01(park.id, attempt, 71) * (maxX - minX);
      const z = minZ + hash01(park.id, attempt, 72) * (maxZ - minZ);
      // The igloo and its snow apron are ~6 m across: 4 m inside the park
      // edge, 5–35 m from a road (clear of it, but in view), no pine within 5.5 m.
      if (!pointInPolygon(x, z, park.points) || ringDistance(x, z, park.points) < 4) continue;
      const roadGap = roadIndex.surfaceDistance(x, z);
      if (roadGap < 5 || roadGap > 35) continue;
      if (pinePoints.hasWithin(x, z, 5.5) || inReserved(x, z, 4) || !discClear(x, z, 4)) continue;
      if (igloos.some((other) => Math.hypot(other.x - x, other.z - z) < IGLOO_SPACING)) continue;
      pinePoints.add(x, z);
      igloos.push({ x, y: 0, z, yaw: faceRoad(x, z, hash01(park.id, attempt, 73) * Math.PI * 2), scale: 1 });
      placedIgloos++;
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

  // ---- The pack's Christmas markets (Winnipeg's: Old Market Square) -----------
  const treeModel = kit.models['xmas-tree'];
  const stallModel = kit.models['market-stall'];
  const stalls: Placement[] = [];
  const stallHalfDiagonal = Math.hypot(stallModel.size.x, stallModel.size.z) / 2;
  const treeTop = MARKET_TREE_HEIGHT * 0.86;
  const roofHeight = stallModel.size.y * 0.92;
  const marketTrees: Placement[] = [];
  const marketStars: Placement[] = [];
  const nutcrackers: Placement[] = [];
  for (const market of squareMarkets) {
    const { x: cx, z: cz } = market;
    marketTrees.push({ x: cx, y: 0, z: cz, yaw: MARKET_TREE_YAW, scale: MARKET_TREE_HEIGHT / treeModel.size.y });
    // Ring orientation: the first stall faces away from the front so the
    // open side of the ring (and the star) faces the arriving player, or
    // the pack's heading when it gives one.
    const front = market.yaw === null ? Math.atan2(spawnZ - cz, spawnX - cx) : Math.atan2(Math.cos(market.yaw), Math.sin(market.yaw));
    /** Yaw that turns a figure at (x, z) toward the arriving player (or along the heading). */
    const faceFront = (x: number, z: number): number => market.yaw ?? Math.atan2(spawnX - x, spawnZ - z);
    const ringStart = stalls.length;
    for (let k = 0; k < MARKET_STALL_COUNT; k++) {
      const angle = front + ((k + 0.5) * Math.PI * 2) / MARKET_STALL_COUNT;
      const x = cx + Math.cos(angle) * MARKET_STALL_RING;
      const z = cz + Math.sin(angle) * MARKET_STALL_RING;
      // Validate the stall footprint against the real map before committing.
      if (roadIndex.surfaceDistance(x, z) < stallHalfDiagonal + 0.5) continue;
      if (buildings.blocked(x, z, stallHalfDiagonal + 0.3)) continue;
      stalls.push({ x, y: 0, z, yaw: Math.atan2(cx - x, cz - z), scale: 1 });
    }
    // Star between the tree and the front, in the gap the ring leaves open there.
    const starX = cx + Math.cos(front) * MARKET_STAR_RING;
    const starZ = cz + Math.sin(front) * MARKET_STAR_RING;
    if (roadIndex.surfaceDistance(starX, starZ) > 1.5 && !buildings.blocked(starX, starZ, 1)) {
      marketStars.push({ x: starX, y: 0, z: starZ, yaw: faceFront(starX, starZ), scale: MARKET_STAR_SCALE });
    }
    // Festive strings radiating from the tree top to each stall roof.
    stalls.slice(ringStart).forEach((stall, k) => {
      spans.push({
        ax: cx, ay: treeTop, az: cz,
        bx: stall.x, by: roofHeight, bz: stall.z,
        sag: 0.5, colorPhase: k % BULB_COLORS.length,
      });
    });
    // Nutcracker guards either side of the tree, facing the front.
    for (const side of [-1, 1]) {
      const angle = front + side * NUTCRACKER_ANGLE;
      const x = cx + Math.cos(angle) * NUTCRACKER_RING;
      const z = cz + Math.sin(angle) * NUTCRACKER_RING;
      if (roadIndex.surfaceDistance(x, z) < 1.5 || buildings.blocked(x, z, 1)) continue;
      nutcrackers.push({ x, y: 0, z, yaw: faceFront(x, z), scale: NUTCRACKER_SCALE });
    }
  }

  // ---- North Pole signpost on the spawn street's kerb ------------------------
  const signpost = planSignpost(map, roadIndex, (x, z) =>
    !buildings.blocked(x, z, 1.2) && !water.blocked(x, z, 0) && !inReserved(x, z, 1.5) &&
    !lampPoints.hasWithin(x, z, 3) && !intersections.hasWithin(x, z, INTERSECTION_CLEARANCE));

  // ---- Corner signposts (playtest: "more … sign posts") ------------------------
  const signposts: Placement[] = signpost ? [signpost] : [];
  intersections.forEach((ix, iz, id) => {
    if (signposts.length >= SIGNPOST_CAP) return;
    if (fromSpawn(ix, iz) > SIGNPOST_RADIUS || hash01(id, 0, 191) > SIGNPOST_CHANCE) return;
    const startAngle = hash01(id, 0, 192) * Math.PI * 2;
    for (let k = 0; k < 8; k++) {
      const angle = startAngle + (k * Math.PI) / 4;
      const x = ix + Math.cos(angle) * SIGNPOST_CORNER_DISTANCE;
      const z = iz + Math.sin(angle) * SIGNPOST_CORNER_DISTANCE;
      const roadGap = roadIndex.surfaceDistance(x, z);
      if (roadGap < 1.4 || roadGap > 3.5) continue;
      if (buildings.blocked(x, z, 1.2) || water.blocked(x, z, 0) || inReserved(x, z, 1.5)) continue;
      if (lampPoints.hasWithin(x, z, 2.5) || homes.hasWithin(x, z, 6)) continue;
      if (mailboxes.some((mailbox) => Math.hypot(mailbox.x - x, mailbox.z - z) < 3)) continue;
      if (roadIndex.surfaceDistance(x + Math.cos(angle) * MEDIAN_PROBE, z + Math.sin(angle) * MEDIAN_PROBE) < 0) continue;
      // Arms toward the crossing, as a fingerpost would stand.
      signposts.push({ x, y: 0, z, yaw: Math.atan2(ix - x, iz - z), scale: CORNER_SIGNPOST_SCALE });
      break;
    }
  });

  // ---- Stable corners: hay bales, the display sleigh, a gift sack -------------
  const hayBales: Placement[] = [];
  const displaySleighs: Placement[] = [];
  const sacks: Placement[] = [];
  const colliders: HouseCollider[] = [];
  /** Solid box for a set piece, from its model's footprint (shrunk to the solid core). */
  const solid = (placement: Placement, size: THREE.Vector3, shrink: number): void => {
    colliders.push({
      x: placement.x, z: placement.z, yaw: placement.yaw,
      halfX: (size.x / 2) * placement.scale * shrink, halfZ: (size.z / 2) * placement.scale * shrink,
      height: size.y * placement.scale,
    });
  };
  /** Stable/market/house-site frame → world: R_y(yaw)·(x, 0, z) + origin. */
  const local = (origin: { x: number; z: number; yaw: number }, x: number, z: number): [number, number] => {
    const cos = Math.cos(origin.yaw);
    const sin = Math.sin(origin.yaw);
    return [origin.x + x * cos + z * sin, origin.z - x * sin + z * cos];
  };
  const stables: Placement[] = [...packStables, ...extraStables];
  stables.forEach((stablePlacement, stableIndex) => {
    for (const item of STABLE_DRESSING) {
      const [x, z] = local(stablePlacement, item.x, item.z);
      if (roadIndex.surfaceDistance(x, z) < 1.5 || !discClear(x, z, 1)) continue;
      const placement = { x, y: 0, z, yaw: stablePlacement.yaw + item.yaw, scale: item.scale };
      if (item.id === 'hay-bale') hayBales.push(placement);
      else displaySleighs.push(placement);
    }
    const [sx, sz] = local(stablePlacement, 3.2 + hash01(stableIndex, 0, 171), 5.4);
    if (roadIndex.surfaceDistance(sx, sz) > 1.5 && discClear(sx, sz, 0.6)) {
      sacks.push({ x: sx, y: 0, z: sz, yaw: hash01(stableIndex, 0, 172) * Math.PI * 2, scale: SACK_SCALE });
    }
  });
  for (const placement of stables) solid(placement, kit.models['reindeer-stable'].size, 0.92);
  for (const placement of displaySleighs) solid(placement, kit.models['display-sleigh'].size, 0.8);
  for (const [id, placements] of packProps) for (const placement of placements) solid(placement, kit.models[id].size, 0.9);

  // ---- Christmas market clusters: tree, stalls, festoons, nutcrackers, sacks ---
  const xmasTrees: Placement[] = [];
  const clusterTreeScale = MARKET_CLUSTER_TREE_HEIGHT / treeModel.size.y;
  markets.forEach((market, marketIndex) => {
    xmasTrees.push({ x: market.x, y: 0, z: market.z, yaw: hash01(marketIndex, 0, 181) * Math.PI * 2, scale: clusterTreeScale });
    colliders.push({ x: market.x, z: market.z, yaw: 0, halfX: 1.3, halfZ: 1.3, height: MARKET_CLUSTER_TREE_HEIGHT });
    const top = MARKET_CLUSTER_TREE_HEIGHT * 0.86;
    MARKET_CLUSTER_STALL_ANGLES.forEach((angle, k) => {
      // Angle 0 points at the road (market.yaw): the road side stays open.
      const [x, z] = local(market, Math.sin(angle) * MARKET_STALL_RING, Math.cos(angle) * MARKET_STALL_RING);
      if (roadIndex.surfaceDistance(x, z) < stallHalfDiagonal + 0.5 || buildings.blocked(x, z, stallHalfDiagonal + 0.3)) return;
      const stall = { x, y: 0, z, yaw: Math.atan2(market.x - x, market.z - z), scale: 1 };
      stalls.push(stall);
      spans.push({ ax: market.x, ay: top, az: market.z, bx: x, by: roofHeight, bz: z, sag: 0.5, colorPhase: (k + marketIndex) % BULB_COLORS.length });
    });
    for (const side of [-1, 1]) {
      const [x, z] = local(market, side * 3.4, 5.2);
      if (roadIndex.surfaceDistance(x, z) < 1.2 || buildings.blocked(x, z, 1)) continue;
      nutcrackers.push({ x, y: 0, z, yaw: market.yaw, scale: MARKET_CLUSTER_NUTCRACKER_SCALE });
    }
    const [sx, sz] = local(market, -2.6, 2.2);
    sacks.push({ x: sx, y: 0, z: sz, yaw: hash01(marketIndex, 0, 182) * Math.PI * 2, scale: SACK_SCALE });
  });
  for (const stall of stalls) solid(stall, stallModel.size, 0.85);
  // Park ice stars (the market star goes first; see ICE_STAR_EXTRA).
  const stars: Placement[] = [...marketStars];
  const starModel = kit.models['ice-star'];
  const parkStarStart = stars.length;
  for (const park of parks) {
    if (stars.length - parkStarStart >= ICE_STAR_EXTRA) break;
    if (park.area < ICE_STAR_MIN_PARK_AREA) continue;
    const [minX, minZ, maxX, maxZ] = polygonBounds(park.points);
    for (let attempt = 0; attempt < 60; attempt++) {
      const x = minX + hash01(park.id, attempt, 81) * (maxX - minX);
      const z = minZ + hash01(park.id, attempt, 82) * (maxZ - minZ);
      if (!pointInPolygon(x, z, park.points) || ringDistance(x, z, park.points) < 3) continue;
      const roadGap = roadIndex.surfaceDistance(x, z);
      if (roadGap < 4 || roadGap > 25) continue;
      if (pinePoints.hasWithin(x, z, 4) || inReserved(x, z, 4) || !discClear(x, z, 3) || nearLandmark(x, z, 25)) continue;
      pinePoints.add(x, z);
      const placement = { x, y: 0, z, yaw: faceRoad(x, z, 0), scale: ICE_STAR_SCALE };
      stars.push(placement);
      solid(placement, starModel.size, 0.6);
      break;
    }
  }
  // Corner ice stars: parks are mostly off the driving line (playtest: still
  // too rare), so more stand on street corners, CORNER_STAR_SPACING apart.
  const cornerStarStart = stars.length;
  intersections.forEach((ix, iz, id) => {
    if (stars.length - cornerStarStart >= CORNER_STAR_CAP) return;
    if (fromSpawn(ix, iz) > CORNER_STAR_RADIUS || hash01(id, 0, 193) > CORNER_STAR_CHANCE) return;
    if (stars.some((other) => Math.hypot(other.x - ix, other.z - iz) < CORNER_STAR_SPACING)) return;
    const startAngle = hash01(id, 0, 194) * Math.PI * 2;
    for (let k = 0; k < 8; k++) {
      const angle = startAngle + (k * Math.PI) / 4;
      const x = ix + Math.cos(angle) * CORNER_STAR_DISTANCE;
      const z = iz + Math.sin(angle) * CORNER_STAR_DISTANCE;
      const roadGap = roadIndex.surfaceDistance(x, z);
      if (roadGap < CORNER_STAR_MIN_GAP || roadGap > CORNER_STAR_MAX_GAP) continue;
      if (!discClear(x, z, 2.5) || inReserved(x, z, 3) || nearLandmark(x, z, 20)) continue;
      if (lampPoints.hasWithin(x, z, 3) || pinePoints.hasWithin(x, z, 3) || homes.hasWithin(x, z, 8)) continue;
      if ([...signposts, ...mailboxes].some((other) => Math.hypot(other.x - x, other.z - z) < 4)) continue;
      pinePoints.add(x, z);
      const placement = { x, y: 0, z, yaw: faceRoad(x, z, 0), scale: ICE_STAR_SCALE };
      stars.push(placement);
      solid(placement, starModel.size, 0.6);
      break;
    }
  });
  const solidTrees = xmasTrees.length;

  // ---- Ice fishing on the frozen river round each ice-fishing anchor -----------
  const fishingAnchors = piecesOf('ice-fishing');
  const fishingKits: Placement[] = [];
  const iceBlocks: Placement[] = [];
  const fishingPoints = new PointIndex(FISHING_SPACING);
  const campSnowmobiles: Placement[] = [];
  for (const anchor of fishingAnchors) {
    const camps = fishingKits.length;
    // Dart throwing over the disc: most darts land on land (the rivers are ~100 m bands), hence the many attempts.
    for (let attempt = 0; attempt < 8000 && fishingKits.length - camps < FISHING_COUNT; attempt++) {
      const angle = hash01(attempt, 0, 101) * Math.PI * 2;
      const reach = Math.sqrt(hash01(attempt, 0, 102)) * FISHING_RADIUS;
      const x = anchor.x + Math.cos(angle) * reach;
      const z = anchor.z + Math.sin(angle) * reach;
      if (onRiver(x, z) < FISHING_SHORE_GAP) continue;
      // Bridges are roads over the river: keep the camps out from under them.
      if (roadIndex.surfaceDistance(x, z) < FISHING_BRIDGE_GAP || fishingPoints.hasWithin(x, z, FISHING_SPACING)) continue;
      if (inReserved(x, z, 6)) continue; // the river rinks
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
      if (hash01(attempt, 0, 108) < FISHING_SNOWMOBILE_CHANCE) {
        // Parked on the far side of the hole from the blocks' first spot, nose out.
        const around = hash01(attempt, 0, 104) * Math.PI * 2 + Math.PI;
        const sx = x + Math.cos(around) * 4;
        const sz = z + Math.sin(around) * 4;
        if (onRiver(sx, sz) >= 2.5 && roadIndex.surfaceDistance(sx, sz) >= FISHING_BRIDGE_GAP) {
          campSnowmobiles.push({ x: sx, y: RIVER_ICE_Y, z: sz, yaw: around + Math.PI / 2, scale: 1 });
        }
      }
    }
  }

  // ---- Snow-crusted ice patches on the rivers near each ice-fishing anchor -------
  const icePatches: Placement[] = [];
  const patchPoints = new PointIndex(ICE_PATCH_SPACING);
  const campPoints = new PointIndex(ICE_PATCH_CAMP_GAP);
  for (const block of [...fishingKits, ...iceBlocks]) campPoints.add(block.x, block.z);
  for (const anchor of fishingAnchors) {
    const patches = icePatches.length;
    const [centreX, centreZ] = local({ x: anchor.x, z: anchor.z, yaw: anchor.yaw ?? NORTH_YAW }, ICE_PATCH_OFFSET.x, ICE_PATCH_OFFSET.y);
    // Dart throwing over the disc; most darts land on land (the river is a ~100 m band), hence the many attempts.
    for (let attempt = 0; attempt < ICE_PATCH_CAP * 40 && icePatches.length - patches < ICE_PATCH_CAP; attempt++) {
      const angle = hash01(attempt, 0, 111) * Math.PI * 2;
      const reach = Math.sqrt(hash01(attempt, 0, 112)) * ICE_PATCH_RADIUS;
      const x = centreX + Math.cos(angle) * reach;
      const z = centreZ + Math.sin(angle) * reach;
      const scale = ICE_PATCH_SCALE_MIN + hash01(attempt, 0, 113) * (ICE_PATCH_SCALE_MAX - ICE_PATCH_SCALE_MIN);
      // The whole tile on the ice (hex circumradius 1.15 m at scale 1).
      if (onRiver(x, z) < ICE_PATCH_SHORE_GAP + 1.15 * scale) continue;
      if (roadIndex.surfaceDistance(x, z) < ICE_PATCH_BRIDGE_GAP + 1.15 * scale) continue;
      if (inReserved(x, z, 4)) continue;
      if (patchPoints.hasWithin(x, z, ICE_PATCH_SPACING) || campPoints.hasWithin(x, z, ICE_PATCH_CAMP_GAP)) continue;
      patchPoints.add(x, z);
      icePatches.push({ x, y: RIVER_ICE_Y, z, yaw: hash01(attempt, 0, 114) * Math.PI * 2, scale });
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

  for (const plow of plows) solid(plow, kit.models['snow-plow'].size, 0.9);
  snowmobiles.push(...campSnowmobiles);

  // ---- Ice blocks stacked inside the kerb (smash-through) ----------------------
  const roadIceStart = iceBlocks.length;
  let roadIceStacks = 0;
  const roadIcePoints = new PointIndex(ROAD_ICE_SPACING);
  map.roads.forEach((road, roadId) => {
    if (!ROAD_ICE_CLASSES.has(road.class)) return;
    walkRoad(road, ROAD_ICE_SPACING / 2, ROAD_ICE_SPACING, (x, z, tx, tz, station) => {
      if (roadIceStacks >= ROAD_ICE_CAP || fromSpawn(x, z) > ROAD_ICE_RADIUS) return;
      if (hash01(roadId, station, 251) >= ROAD_ICE_CHANCE) return;
      const side = hash01(roadId, station, 252) < 0.5 ? 1 : -1;
      const nx = -tz * side;
      const nz = tx * side;
      const offset = road.width / 2 - ROAD_ICE_KERB_INSET;
      const cx = x + nx * offset;
      const cz = z + nz * offset;
      // A real kerb (just outside is off every road: not a median or a merge), not a junction or bridge.
      if (roadIndex.surfaceDistance(cx + nx * (ROAD_ICE_KERB_INSET + 1), cz + nz * (ROAD_ICE_KERB_INSET + 1)) <= 0) return;
      if (intersections.hasWithin(cx, cz, INTERSECTION_CLEARANCE + 8) || water.blocked(cx, cz, 2)) return;
      if (parkedPoints.hasWithin(cx, cz, 8) || roadIcePoints.hasWithin(cx, cz, ROAD_ICE_SPACING) || inReserved(cx, cz, 2)) return;
      roadIcePoints.add(cx, cz);
      roadIceStacks++;
      const count = 2 + (hash01(roadId, station, 253) < 0.5 ? 1 : 0);
      for (let b = 0; b < count; b++) {
        // In a row along the kerb, ~1.5 m apart, each turned a little.
        const along = (b - (count - 1) / 2) * 1.5;
        iceBlocks.push({
          x: cx + tx * along, y: 0, z: cz + tz * along,
          yaw: Math.atan2(tx, tz) + (hash01(roadId, station * 4 + b, 254) - 0.5) * 0.6,
          scale: 0.8 + hash01(roadId, station * 4 + b, 255) * 0.3,
        });
      }
    });
  });

  // ---- Sidewalk stretches for the street-wandering yetis ------------------------
  const strolls: YetiStroll[] = [];
  map.roads.forEach((road, roadId) => {
    if (!STROLL_CLASSES.has(road.class)) return;
    walkRoad(road, STROLL_STATION / 2, STROLL_STATION, (x, z, tx, tz, station) => {
      if (fromSpawn(x, z) > STROLL_RADIUS) return;
      const side = hash01(roadId, station, 263) < 0.5 ? 1 : -1;
      const nx = -tz * side;
      const nz = tx * side;
      const offset = road.width / 2 + STROLL_KERB_GAP;
      const half = STROLL_LENGTH / 2;
      const line = { ax: x + nx * offset - tx * half, az: z + nz * offset - tz * half, bx: x + nx * offset + tx * half, bz: z + nz * offset + tz * half };
      for (let k = 0; k <= 4; k++) {
        const px = line.ax + ((line.bx - line.ax) * k) / 4;
        const pz = line.az + ((line.bz - line.az) * k) / 4;
        if (roadIndex.surfaceDistance(px, pz) < 1 || buildings.blocked(px, pz, 1) || water.blocked(px, pz, 1)) return;
        if (intersections.hasWithin(px, pz, STROLL_JUNCTION_GAP) || lampPoints.hasWithin(px, pz, 1.5) || parkedPoints.hasWithin(px, pz, 4) || inReserved(px, pz, 2)) return;
        if (homes.hasWithin(px, pz, 5)) return; // not through a cottage's front yard
        // Nor through the street furniture: trees and stars (pinePoints), drifts, signposts and mailboxes.
        if (pinePoints.hasWithin(px, pz, 2.5) || driftPoints.hasWithin(px, pz, 2.5)) return;
        if ([...signposts, ...mailboxes].some((prop) => Math.abs(prop.x - px) < 2 && Math.abs(prop.z - pz) < 2)) return;
      }
      strolls.push(line);
    });
  });

  // ---- Cottages (converted lots + infill homes) and their yards ----------------
  // Small per-house jitter so rows of cottages don't read as copies: a few
  // degrees of yaw and up to 5 % smaller (never larger than the fitted lot).
  const cottages: Placement[] = houseSites.map((site, index) => ({
    x: site.x,
    y: 0,
    z: site.z,
    yaw: site.yaw + (hash01(index, 0, 231) * 2 - 1) * COTTAGE_YAW_JITTER,
    scale: site.scale * (1 - hash01(index, 0, 232) * COTTAGE_SCALE_SHRINK),
  }));
  // Yard dressing: a decorated tree beside some porches, a snowman or a
  // nutcracker guard in some front yards; nearest homes first (see YARD_TREE_CHANCE).
  const yardTreeScale = YARD_TREE_HEIGHT / treeModel.size.y;
  const yardNutcrackerScale = YARD_NUTCRACKER_HEIGHT / kit.models.nutcracker.size.y;
  const yardSpots = new PointIndex(4);
  let yardTrees = 0;
  let yardFigures = 0;
  // A yard spot (site frame: +X right of the front door, +Z out of it) if it is clear.
  const yardSpot = (site: HouseSite, lx: number, lz: number): [number, number] | null => {
    const [x, z] = local(site, lx, lz);
    if (roadIndex.surfaceDistance(x, z) < 1.6 || buildings.blocked(x, z, 0.8) || water.blocked(x, z, 0)) return null;
    if (lampPoints.hasWithin(x, z, 2) || driftPoints.hasWithin(x, z, 2.5) || yardSpots.hasWithin(x, z, 3) || inReserved(x, z, 1)) return null;
    // Clear of every other cottage (the house itself is at least half a width away by construction).
    const clash = houseSites.some((other) =>
      other !== site && Math.abs(other.x - x) <= 8 && Math.abs(other.z - z) <= 8 &&
      Math.hypot(other.x - x, other.z - z) < Math.max(other.collider.halfX, other.collider.halfZ) + 0.8);
    if (clash) return null;
    yardSpots.add(x, z);
    return [x, z];
  };
  const byDistance = houseSites.map((_, index) => index);
  byDistance.sort((a, b) => fromSpawn(houseSites[a].x, houseSites[a].z) - fromSpawn(houseSites[b].x, houseSites[b].z));
  for (const index of byDistance) {
    const site = houseSites[index];
    const side = hash01(index, 0, 242) < 0.5 ? -1 : 1;
    const box = site.collider;
    if (yardTrees < YARD_TREE_CAP && hash01(index, 0, 241) < YARD_TREE_CHANCE) {
      const spot = yardSpot(site, side * (box.halfX + 1.8), box.halfZ - 0.8);
      if (spot) {
        xmasTrees.push({ x: spot[0], y: 0, z: spot[1], yaw: hash01(index, 0, 243) * Math.PI * 2, scale: yardTreeScale });
        yardTrees++;
      }
    }
    const figure = hash01(index, 0, 245);
    if (yardFigures >= YARD_FIGURE_CAP || figure >= YARD_NUTCRACKER_CHANCE + YARD_SNOWMAN_CHANCE) continue;
    // Front yard, on the side away from the tree.
    const spot = yardSpot(site, -side * (box.halfX - 1.2), box.halfZ + 2.2);
    if (!spot) continue;
    const [x, z] = spot;
    const yaw = site.yaw + (hash01(index, 0, 244) - 0.5);
    if (figure < YARD_NUTCRACKER_CHANCE) {
      nutcrackers.push({ x, y: 0, z, yaw: site.yaw, scale: yardNutcrackerScale });
    } else if (index % 2 === 0) {
      // Alternate the two snowman models down the street.
      snowmen.push({ x, y: 0, z, yaw, scale: 1 });
    } else {
      realSnowmen.push({ x, y: 0, z, yaw, scale: 1.1 });
    }
    yardFigures++;
  }

  // Kerbside figures (see VERGE_FIGURE_CLASSES): gather candidates, then place nearest-first.
  const houseCentres = new PointIndex(8);
  for (const site of houseSites) houseCentres.add(site.x, site.z);
  const kerbCandidates: { x: number; z: number; yaw: number; roll: number; parity: number; distance: number }[] = [];
  map.roads.forEach((road, roadId) => {
    if (!VERGE_FIGURE_CLASSES.has(road.class)) return;
    walkRoad(road, VERGE_FIGURE_SPACING / 3, VERGE_FIGURE_SPACING, (x, z, tx, tz, station) => {
      for (const side of [1, -1]) {
        const salt = station * 2 + (side > 0 ? 0 : 1);
        if (hash01(roadId, salt, 251) > VERGE_FIGURE_ACCEPT) continue;
        const offset = road.width / 2 + VERGE_FIGURE_SETBACK;
        const px = x - tz * side * offset;
        const pz = z + tx * side * offset;
        const distance = fromSpawn(px, pz);
        if (distance > VERGE_FIGURE_RADIUS) continue;
        // Face the street: back toward the road centreline.
        kerbCandidates.push({ x: px, z: pz, yaw: Math.atan2(tz * side, -tx * side), roll: hash01(roadId, salt, 252), parity: station % 2, distance });
      }
    });
  });
  kerbCandidates.sort((a, b) => a.distance - b.distance);
  const kerbPoints = new PointIndex(VERGE_FIGURE_SPACING);
  let kerbFigures = 0;
  for (const { x, z, yaw, roll, parity } of kerbCandidates) {
    if (kerbFigures >= VERGE_FIGURE_CAP) break;
    if (kerbPoints.hasWithin(x, z, VERGE_FIGURE_SPACING * 0.6)) continue;
    if (roadIndex.surfaceDistance(x, z) < 1.2 || buildings.blocked(x, z, 0.8) || water.blocked(x, z, 0.5)) continue;
    if (inReserved(x, z, 2) || nearLandmark(x, z, 30) || houseCentres.hasWithin(x, z, 6)) continue;
    if (lampPoints.hasWithin(x, z, 2) || driftPoints.hasWithin(x, z, 2.5) || yardSpots.hasWithin(x, z, 3) || pinePoints.hasWithin(x, z, 2.5)) continue;
    kerbPoints.add(x, z);
    if (roll < VERGE_FIGURE_TREE_SHARE) xmasTrees.push({ x, y: 0, z, yaw, scale: yardTreeScale });
    else if (roll < VERGE_FIGURE_NUTCRACKER_SHARE) nutcrackers.push({ x, y: 0, z, yaw, scale: yardNutcrackerScale });
    else if (parity === 0) snowmen.push({ x, y: 0, z, yaw, scale: 1 });
    else realSnowmen.push({ x, y: 0, z, yaw, scale: 1.1 });
    kerbFigures++;
  }

  // ---- Festive grounds: cottages, then the scatter over what is left ---------
  if (grounds.length > 0) {
    // Everything already standing near the grounds, so the scatter keeps clear of it.
    const taken = new PointIndex(GROUNDS_FILL_GAP + 4);
    const near = (p: { x: number; z: number }): boolean =>
      grounds.some((ground) => Math.hypot(p.x - ground.spot.x, p.z - ground.spot.z) < ground.radius + 10);
    for (const list of [lamps, drifts, pines, snowmen, mailboxes, stalls, stars, hayBales, displaySleighs, xmasTrees, sacks,
      signposts, nutcrackers, igloos, realSnowmen, snowmobiles, plows, cottages, iceBlocks]) {
      for (const p of list) if (near(p)) taken.add(p.x, p.z);
    }
    for (const line of strolls) for (const [x, z] of [[line.ax, line.az], [line.bx, line.bz]] as const) if (near({ x, z })) taken.add(x, z);
    const cottageSize = kit.models['elf-cottage'].size;
    const cottageRadius = Math.hypot(cottageSize.x, cottageSize.z) / 2;
    const fillScale: Record<GroundsFill, number> = {
      tree: yardTreeScale, nutcracker: yardNutcrackerScale, snowman: 1, 'real-snowman': 1.1, sack: SACK_SCALE, star: ICE_STAR_SCALE, igloo: 1,
    };
    for (const ground of grounds) {
      const homesHere: Placement[] = [];
      for (const [x, z] of ground.points) {
        if (homesHere.length >= ground.homes) break;
        if (homesHere.some((other) => Math.hypot(other.x - x, other.z - z) < GROUNDS_HOME_SPACING)) continue;
        if (!groundsFits(ground, x, z, cottageRadius + 1) || taken.hasWithin(x, z, cottageRadius + 1.5)) continue;
        // No cottage on the front approach: the facade stays in view from its street.
        const fx = Math.sin(ground.spot.yaw);
        const fz = Math.cos(ground.spot.yaw);
        const away = Math.hypot(x - ground.spot.x, z - ground.spot.z);
        if (((x - ground.spot.x) * fx + (z - ground.spot.z) * fz) / away > GROUNDS_FRONT_COS) continue;
        const home = { x, y: 0, z, yaw: faceRoad(x, z, 0), scale: 1 };
        homesHere.push(home);
        cottages.push(home);
        solid(home, cottageSize, 0.9);
        reserved.push({ x, z, radius: cottageRadius });
      }
      let filled = 0;
      for (const [x, z] of ground.points) {
        if (filled >= ground.fill) break;
        const roll = hash01(Math.round(x * 4), Math.round(z * 4), 272);
        const kind = (GROUNDS_FILL_MIX.find(([, share]) => roll < share) ?? GROUNDS_FILL_MIX[0])[0];
        const radius = GROUNDS_FILL_RADIUS[kind];
        if (!groundsFits(ground, x, z, radius) || taken.hasWithin(x, z, GROUNDS_FILL_GAP + radius)) continue;
        // Bulky props stay off narrow verges and medians (Broadway's): they belong on open lawn.
        if ((kind === 'igloo' || kind === 'star') && roadIndex.surfaceDistance(x, z) < GROUNDS_BULKY_ROAD_GAP) continue;
        const placement = { x, y: 0, z, yaw: faceRoad(x, z, roll * Math.PI * 2), scale: fillScale[kind] };
        if (kind === 'tree') xmasTrees.push(placement);
        else if (kind === 'nutcracker') nutcrackers.push(placement);
        else if (kind === 'snowman') snowmen.push(placement);
        else if (kind === 'real-snowman') realSnowmen.push(placement);
        else if (kind === 'sack') sacks.push(placement);
        else if (kind === 'igloo') igloos.push(placement);
        else {
          stars.push(placement);
          solid(placement, kit.models['ice-star'].size, 0.6);
        }
        taken.add(x, z);
        filled++;
      }
    }
  }

  return {
    lamps,
    lampStreetDirs: Float32Array.from(streetDirs),
    lampHeads: Float32Array.from(heads),
    spans,
    drifts,
    pines,
    snowmen,
    mailboxes,
    marketTrees,
    stalls,
    stars,
    rinks,
    cottages,
    packStableCount: packStables.length,
    stables,
    hayBales,
    displaySleighs,
    xmasTrees,
    solidTrees,
    markets,
    sacks,
    signposts,
    fishingKits,
    iceBlocks,
    roadIceStart,
    icePatches,
    nutcrackers,
    igloos,
    realSnowmen,
    snowmobiles,
    plows,
    yetiPaths,
    strolls,
    anchorLamps,
    colliders,
    packProps,
  };
}

/** A kit prop the pack placed, with the clear radius (m) scatter props keep from it. */
interface PackPropPlacement extends Placement {
  radius: number;
}

/**
 * Size multiplier per kit prop, so a pack's `scale: 1` draws it at the size
 * the game itself uses (a few sources are not life-size: the nutcracker is
 * a 0.4 m figurine, the lamp post 3 m).
 */
function kitBaseScale(id: PropId, kit: PropKit): number {
  switch (id) {
    case 'lamp-post':
      return LAMP_HEIGHT / kit.models[id].size.y;
    case 'nutcracker':
      return YARD_NUTCRACKER_HEIGHT / kit.models[id].size.y;
    case 'ice-star':
      return ICE_STAR_SCALE;
    case 'rink':
      return RINK_SCALE;
    case 'ice-fishing-hole-kit':
      return FISHING_SCALE;
    case 'sack':
      return SACK_SCALE;
    case 'north-pole-signpost':
      return SIGNPOST_SCALE;
    default:
      return 1;
  }
}

/**
 * The pack's kit props and kit-model landmarks, grouped by kit id (one
 * instanced layer each). CityLayout has already checked the ids.
 */
function planPackProps(city: CityLayout, kit: PropKit): Map<PropId, PackPropPlacement[]> {
  const byId = new Map<PropId, PackPropPlacement[]>();
  for (const item of [...city.props, ...city.landmarks]) {
    if (item.ref.kind !== 'kit') continue;
    const id = item.ref.id as PropId;
    const scale = item.scale * kitBaseScale(id, kit);
    const size = kit.models[id].size;
    appendTo(byId, id, { x: item.x, y: 0, z: item.z, yaw: item.yaw, scale, radius: (Math.hypot(size.x, size.z) / 2) * scale });
  }
  return byId;
}

/**
 * Picks the yetis' loops: one per park, nearest parks to spawn first (within
 * {@link YETI_PARK_RADIUS}, at least {@link YETI_MIN_PARK_AREA}, loops at
 * least {@link YETI_SPACING} apart), each in a clearing whose whole loop
 * stays inside the park, off roads and out of buildings and water. Pines
 * are planted afterwards around the reserved loops.
 */
function planYetiPaths(
  parks: readonly { id: number; points: [number, number][]; area: number; centre: [number, number] }[],
  roadIndex: RoadSurfaceIndex,
  discClear: (x: number, z: number, radius: number) => boolean,
  fromSpawn: (x: number, z: number) => number,
): YetiPath[] {
  const reach = YETI_LOOP_RADIUS + 2.5; // loop + the yeti's half-width + a step
  const paths: YetiPath[] = [];
  for (const park of parks) {
    if (paths.length >= YETI_COUNT) break;
    if (park.area < YETI_MIN_PARK_AREA || fromSpawn(park.centre[0], park.centre[1]) > YETI_PARK_RADIUS) continue;
    const [minX, minZ, maxX, maxZ] = polygonBounds(park.points);
    for (let attempt = 0; attempt < 120; attempt++) {
      const x = minX + hash01(park.id, attempt, 111) * (maxX - minX);
      const z = minZ + hash01(park.id, attempt, 112) * (maxZ - minZ);
      if (!pointInPolygon(x, z, park.points) || ringDistance(x, z, park.points) < reach) continue;
      if (roadIndex.surfaceDistance(x, z) < reach || !discClear(x, z, reach)) continue;
      if (paths.some((path) => Math.hypot(path.x - x, path.z - z) < YETI_SPACING)) break; // this park is taken
      paths.push({ x, z, radius: YETI_LOOP_RADIUS, phase: hash01(park.id, attempt, 113) * Math.PI * 2 });
      break;
    }
  }
  return paths;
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
  // Cell size covers the largest radius queried (intersection clearance + 4 m
  // around parked vehicles; drift half-lengths are under 2 m).
  const index = new PointIndex(INTERSECTION_CLEARANCE + 4);
  for (const entry of owners.values()) {
    if (entry.roads.size >= 2) index.add(entry.x, entry.z);
  }
  return index;
}
