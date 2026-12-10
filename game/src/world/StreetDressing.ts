import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { disposeObject3D } from '../utils/dispose';
import type { GameMap, RoadSegment } from './MapData';
import type { PropKit, PropModel, PropPart } from './PropKit';

/**
 * Street dressing: lamp posts, strung lights, snow drifts, park pines,
 * snowmen, mailboxes, the Old Market Square Christmas market and The Forks
 * rink, placed deterministically from the real OSM map and drawn with
 * instancing.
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
 * drawn at y = 0.05 by WorldBuilder). Props are visual only (no collision).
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
/** Reference's muted festive bulb colours (linear, >1 so they glow in the HDR pass). */
const BULB_COLORS = [0xd8493a, 0x4f9a4f, 0xf2c14e, 0x76a8dc].map((hex) => new THREE.Color(hex).multiplyScalar(1.9));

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
  /** Mesh objects created (upper bound on colour-pass draw calls; most are culled). */
  drawCalls: number;
  /** Total instances across all instanced meshes. */
  instances: number;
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

  private readonly chunks: Chunk[] = [];
  private readonly chunkByKey = new Map<number, Chunk>();
  private readonly layers: PropLayer[] = [];
  private readonly lampLights: THREE.PointLight[] = [];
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
   * @param kit - Loaded prop kit; ownership passes to the dressing.
   */
  /**
   * @param map - Processed OSM slice.
   * @param kit - Loaded prop kit.
   * @param viewScale - Multiplier on all chunk view distances (1 = desktop;
   *   the Game passes ~0.55 on the mobile tier, with fog pulled in to match).
   */
  constructor(map: GameMap, kit: PropKit, private readonly viewScale = 1) {
    this.group.name = 'StreetDressing';
    const plan = planDressing(map, kit);
    const excluded: THREE.Object3D[] = [];
    const models = kit.models;

    // --- Props (instanced, chunked, near/far LOD) ------------------------------
    const addLayer = (model: PropModel, placements: Placement[], options: LayerOptions): void => {
      if (placements.length === 0) return;
      const layer = new PropLayer(
        model,
        placements,
        options,
        (x, z) => (options.detail ? this.chunkAt(x, z).detail : this.chunkAt(x, z).props),
        this.group,
      );
      this.layers.push(layer);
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
      drawCalls,
      instances,
    };
  }

  /**
   * Per-frame update: chunk visibility by distance, near/far LOD swaps and
   * the six warm PointLights. Allocation-free.
   *
   * @param sleighPosition - Current sleigh position (world space).
   */
  update(sleighPosition: THREE.Vector3): void {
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
  }

  /** Frees every geometry, material, texture and instance buffer the dressing owns. */
  dispose(): void {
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
  /** Whether instances cast moon shadows (lamps and trees yes; small props no). */
  castShadow: boolean;
  /** Full-detail instances drawn near the sleigh (0 = always full detail). */
  nearCount: number;
  /** Radius (m) within which instances may be drawn at full detail. */
  nearRadius: number;
  /** Small street furniture: chunks culled at DETAIL_VIEW_DISTANCE instead of the fog line. */
  detail: boolean;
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
 * Draws every placement of one prop.
 *
 * - **Far** (per chunk): one InstancedMesh per part — the proxy plus the
 *   glow parts for props with a proxy, every part otherwise.
 * - **Near** (global, `nearCount` slots): the full-detail non-glow parts for
 *   the instances nearest the sleigh. Their proxy slots in the chunk mesh
 *   are collapsed to a zero matrix while they are near, and restored when
 *   they leave, so no instance is ever drawn twice.
 *
 * Reselection happens only after the sleigh moves {@link LOD_RESELECT_DISTANCE}.
 */
class PropLayer {
  private readonly matrices: Float32Array;
  private readonly xs: Float32Array;
  private readonly zs: Float32Array;
  /** Chunk proxy mesh and slot of each instance (only for LOD layers). */
  private readonly proxyMesh: THREE.InstancedMesh[] = [];
  private readonly proxySlot: Int32Array;
  private readonly nearMeshes: THREE.InstancedMesh[] = [];
  private readonly nearRadius: number;
  /** 0 = far, 1 = near (see update for the transient 2 state). */
  private readonly inNear: Uint8Array;
  private readonly nearIds: Int32Array;
  private readonly bestIds: Int32Array;
  private readonly bestDistance: Float32Array;
  private nearCount = 0;
  private lastX = Infinity;
  private lastZ = Infinity;
  private readonly zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);
  private readonly scratch = new THREE.Matrix4();

  constructor(
    model: PropModel,
    placements: Placement[],
    options: LayerOptions,
    chunkGroupAt: (x: number, z: number) => THREE.Group,
    nearParent: THREE.Group,
  ) {
    const count = placements.length;
    this.matrices = new Float32Array(count * 16);
    this.xs = new Float32Array(count);
    this.zs = new Float32Array(count);
    this.proxySlot = new Int32Array(count);
    this.nearRadius = options.nearRadius;
    const lod = model.proxy !== null && options.nearCount > 0;
    this.inNear = new Uint8Array(lod ? count : 0);
    this.nearIds = new Int32Array(lod ? options.nearCount : 0);
    this.bestIds = new Int32Array(lod ? options.nearCount : 0);
    this.bestDistance = new Float32Array(lod ? options.nearCount : 0);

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

    // Far layer, bucketed by chunk.
    const farParts: PropPart[] = lod && model.proxy
      ? [model.proxy, ...model.parts.filter((part) => part.kind === 'glow')]
      : [...model.parts];
    const buckets = new Map<THREE.Group, number[]>();
    for (let i = 0; i < count; i++) {
      const group = chunkGroupAt(this.xs[i], this.zs[i]);
      const list = buckets.get(group) ?? [];
      list.push(i);
      buckets.set(group, list);
    }
    for (const [group, indices] of buckets) {
      for (const part of farParts) {
        const mesh = this.createMesh(part, indices.length, options.castShadow);
        indices.forEach((instance, slot) => {
          this.scratch.fromArray(this.matrices, instance * 16);
          mesh.setMatrixAt(slot, this.scratch);
          if (part.kind === 'proxy') {
            this.proxyMesh[instance] = mesh;
            this.proxySlot[instance] = slot;
          }
        });
        mesh.computeBoundingSphere();
        group.add(mesh);
      }
    }

    // Near layer: full-detail parts, filled by update().
    if (lod) {
      for (const part of model.parts) {
        if (part.kind === 'glow') continue; // glow parts are already in the far layer
        const mesh = this.createMesh(part, options.nearCount, options.castShadow);
        mesh.count = 0;
        mesh.name = `${model.id}-near`;
        this.nearMeshes.push(mesh);
        nearParent.add(mesh);
      }
    }
  }

  private createMesh(part: PropPart, count: number, castShadow: boolean): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(part.geometry, part.material, count);
    mesh.castShadow = castShadow && part.kind !== 'glow';
    mesh.receiveShadow = part.kind !== 'glow';
    return mesh;
  }

  /** Re-selects the near set around (x, z) and swaps LODs (allocation-free). */
  update(x: number, z: number): void {
    if (this.nearMeshes.length === 0) return;
    const dxLast = x - this.lastX;
    const dzLast = z - this.lastZ;
    if (dxLast * dxLast + dzLast * dzLast < LOD_RESELECT_DISTANCE * LOD_RESELECT_DISTANCE) return;
    this.lastX = x;
    this.lastZ = z;

    // Top-K nearest within the radius (linear scan: ≤ a few thousand points,
    // and only every LOD_RESELECT_DISTANCE metres of travel).
    const radius2 = this.nearRadius * this.nearRadius;
    let found = 0;
    for (let i = 0; i < this.xs.length; i++) {
      const dx = this.xs[i] - x;
      const dz = this.zs[i] - z;
      const d2 = dx * dx + dz * dz;
      if (d2 > radius2) continue;
      found = insertNearest(this.bestIds, this.bestDistance, found, i, d2);
    }

    // Diff against the previous set: newly near → hide proxy; mark kept = 2;
    // previously near and still 1 → no longer near → restore proxy.
    for (let j = 0; j < found; j++) {
      const id = this.bestIds[j];
      if (this.inNear[id] === 0) this.setProxyMatrix(id, this.zeroMatrix);
      this.inNear[id] = 2;
    }
    for (let j = 0; j < this.nearCount; j++) {
      const id = this.nearIds[j];
      if (this.inNear[id] === 1) {
        this.scratch.fromArray(this.matrices, id * 16);
        this.setProxyMatrix(id, this.scratch);
        this.inNear[id] = 0;
      }
    }
    for (let j = 0; j < found; j++) {
      const id = this.bestIds[j];
      this.inNear[id] = 1;
      this.nearIds[j] = id;
    }
    this.nearCount = found;

    for (const mesh of this.nearMeshes) {
      const array = mesh.instanceMatrix.array as Float32Array;
      for (let j = 0; j < found; j++) {
        const source = this.nearIds[j] * 16;
        const target = j * 16;
        for (let k = 0; k < 16; k++) array[target + k] = this.matrices[source + k];
      }
      mesh.count = found;
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere(); // keeps frustum culling valid for the moving set
    }
  }

  private setProxyMatrix(id: number, matrix: THREE.Matrix4): void {
    const mesh = this.proxyMesh[id];
    mesh.setMatrixAt(this.proxySlot[id], matrix);
    mesh.instanceMatrix.needsUpdate = true;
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
    },
    vertexShader: /* glsl */ `
      uniform float uFadeNear;
      uniform float uFadeFar;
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
        vColor *= 1.0 - smoothstep(uFadeNear, uFadeFar, -centre.z);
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
function planDressing(map: GameMap, kit: PropKit): DressingPlan {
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
  const parks = map.parks
    .map((park, id) => ({ id, points: park.points, area: polygonArea(park.points), centre: polygonCentroid(park.points) }))
    .sort((a, b) => fromSpawn(a.centre[0], a.centre[1]) - fromSpawn(b.centre[0], b.centre[1]));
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

  // ---- The Forks rink --------------------------------------------------------
  const rink: Placement = { x: RINK_POSITION.x, y: 0, z: RINK_POSITION.y, yaw: RINK_YAW, scale: RINK_SCALE };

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
  };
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

// =============================================================================
// Spatial indices (uniform grids — 2,604 buildings, so no O(n²))
// =============================================================================

/** Packs integer cell coordinates into one map key (valid for |i| < 32768). */
function cellKey(ix: number, iz: number): number {
  return (ix + 32768) * 65536 + (iz + 32768);
}

/** Uniform grid of items registered by bounding box. */
class CellGrid<T> {
  private readonly cells = new Map<number, T[]>();

  constructor(readonly cellSize: number) {}

  /** Registers `item` in every cell overlapping the box. */
  insertBox(minX: number, minZ: number, maxX: number, maxZ: number, item: T): void {
    const x0 = Math.floor(minX / this.cellSize);
    const x1 = Math.floor(maxX / this.cellSize);
    const z0 = Math.floor(minZ / this.cellSize);
    const z1 = Math.floor(maxZ / this.cellSize);
    for (let ix = x0; ix <= x1; ix++) {
      for (let iz = z0; iz <= z1; iz++) {
        const key = cellKey(ix, iz);
        const list = this.cells.get(key);
        if (list) list.push(item);
        else this.cells.set(key, [item]);
      }
    }
  }

  /** Items registered in the cell containing (x, z). */
  cellOf(x: number, z: number): readonly T[] | undefined {
    return this.cells.get(cellKey(Math.floor(x / this.cellSize), Math.floor(z / this.cellSize)));
  }

  /** Items registered in cell (ix, iz). */
  cellAt(ix: number, iz: number): readonly T[] | undefined {
    return this.cells.get(cellKey(ix, iz));
  }
}

/** Road centreline segments with half-widths, for "is this point on a road?" queries. */
class RoadSurfaceIndex {
  /** Largest clearance ever queried (m); segments are registered this far out. */
  private static readonly MAX_QUERY = 30;
  private readonly grid = new CellGrid<number>(32);
  private readonly segments: number[] = []; // ax, az, bx, bz, halfWidth per segment

  constructor(roads: RoadSegment[]) {
    for (const road of roads) {
      const half = road.width / 2;
      for (let i = 0; i + 1 < road.points.length; i++) {
        const [ax, az] = road.points[i];
        const [bx, bz] = road.points[i + 1];
        const id = this.segments.length / 5;
        this.segments.push(ax, az, bx, bz, half);
        const pad = half + RoadSurfaceIndex.MAX_QUERY;
        this.grid.insertBox(Math.min(ax, bx) - pad, Math.min(az, bz) - pad, Math.max(ax, bx) + pad, Math.max(az, bz) + pad, id);
      }
    }
  }

  /**
   * Distance (m) from (x, z) to the nearest road surface edge: negative on a
   * road, `Infinity` if no road is within {@link RoadSurfaceIndex.MAX_QUERY}.
   */
  surfaceDistance(x: number, z: number): number {
    const cell = this.grid.cellOf(x, z);
    if (!cell) return Infinity;
    let best = Infinity;
    for (const id of cell) {
      const o = id * 5;
      const distance = segmentDistance(x, z, this.segments[o], this.segments[o + 1], this.segments[o + 2], this.segments[o + 3]) - this.segments[o + 4];
      if (distance < best) best = distance;
    }
    return best;
  }
}

/** Polygons (building footprints, water) for inside / near-outline tests. */
class PolygonIndex {
  private readonly grid: CellGrid<number>;
  private readonly bounds: number[] = [];

  /**
   * @param polygons - Rings in local metres.
   * @param cellSize - Grid cell (m).
   * @param maxMargin - Largest margin ever queried (m); polygons are registered this far out.
   */
  constructor(private readonly polygons: [number, number][][], cellSize: number, maxMargin: number) {
    this.grid = new CellGrid<number>(cellSize);
    polygons.forEach((ring, id) => {
      const [minX, minZ, maxX, maxZ] = polygonBounds(ring);
      this.bounds.push(minX, minZ, maxX, maxZ);
      this.grid.insertBox(minX - maxMargin, minZ - maxMargin, maxX + maxMargin, maxZ + maxMargin, id);
    });
  }

  /** True if (x, z) is inside any polygon or within `margin` metres of its outline. */
  blocked(x: number, z: number, margin: number): boolean {
    return this.hit(x, z, margin) >= 0;
  }

  /** Index of a polygon containing (x, z) or within `margin` of it, else -1. */
  hit(x: number, z: number, margin: number): number {
    const cell = this.grid.cellOf(x, z);
    if (!cell) return -1;
    for (const id of cell) {
      const o = id * 4;
      if (x < this.bounds[o] - margin || x > this.bounds[o + 2] + margin) continue;
      if (z < this.bounds[o + 1] - margin || z > this.bounds[o + 3] + margin) continue;
      const ring = this.polygons[id];
      if (pointInPolygon(x, z, ring)) return id;
      if (margin > 0 && ringDistance(x, z, ring) < margin) return id;
    }
    return -1;
  }
}

/** Points with a fixed query radius ≤ cell size (3×3 neighbourhood search). */
class PointIndex {
  private readonly grid: CellGrid<number>;
  private readonly coords: number[] = [];

  constructor(cellSize: number) {
    this.grid = new CellGrid<number>(cellSize);
  }

  /** Stores a point; ids are assigned in insertion order (0, 1, 2…). */
  add(x: number, z: number): void {
    const id = this.coords.length / 2;
    this.coords.push(x, z);
    this.grid.insertBox(x, z, x, z, id);
  }

  /** True if any stored point lies within `radius` (≤ cell size) of (x, z). */
  hasWithin(x: number, z: number, radius: number): boolean {
    const ix = Math.floor(x / this.grid.cellSize);
    const iz = Math.floor(z / this.grid.cellSize);
    const r2 = radius * radius;
    for (let cx = ix - 1; cx <= ix + 1; cx++) {
      for (let cz = iz - 1; cz <= iz + 1; cz++) {
        const cell = this.grid.cellAt(cx, cz);
        if (!cell) continue;
        for (const id of cell) {
          const dx = this.coords[id * 2] - x;
          const dz = this.coords[id * 2 + 1] - z;
          if (dx * dx + dz * dz < r2) return true;
        }
      }
    }
    return false;
  }

  /** Id of the nearest stored point within `radius` (≤ cell size) of (x, z), or -1. */
  nearest(x: number, z: number, radius: number): number {
    const ix = Math.floor(x / this.grid.cellSize);
    const iz = Math.floor(z / this.grid.cellSize);
    let best = -1;
    let bestD2 = radius * radius;
    for (let cx = ix - 1; cx <= ix + 1; cx++) {
      for (let cz = iz - 1; cz <= iz + 1; cz++) {
        const cell = this.grid.cellAt(cx, cz);
        if (!cell) continue;
        for (const id of cell) {
          const dx = this.coords[id * 2] - x;
          const dz = this.coords[id * 2 + 1] - z;
          const d2 = dx * dx + dz * dz;
          if (d2 < bestD2) {
            bestD2 = d2;
            best = id;
          }
        }
      }
    }
    return best;
  }

  /** Visits every stored point with its id. */
  forEach(visit: (x: number, z: number, id: number) => void): void {
    for (let id = 0; id < this.coords.length / 2; id++) visit(this.coords[id * 2], this.coords[id * 2 + 1], id);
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

// =============================================================================
// Geometry helpers and deterministic hashing
// =============================================================================

/**
 * Deterministic hash of three integers to [0, 1) (integer avalanche mix).
 * Used instead of a sequential RNG so each placement decision depends only
 * on its own ids.
 */
function hash01(a: number, b: number, salt: number): number {
  let h = Math.imul(a | 0, 0x27d4eb2d) ^ Math.imul(b | 0, 0x165667b1) ^ Math.imul(salt | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function segmentDistance(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const lengthSq = dx * dx + dz * dz;
  let t = lengthSq > 0 ? ((px - ax) * dx + (pz - az) * dz) / lengthSq : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - ax - t * dx, pz - az - t * dz);
}

/** Even-odd point-in-polygon test (ring may be open or closed). */
function pointInPolygon(x: number, z: number, ring: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i];
    const [xj, zj] = ring[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/** Distance from (x, z) to the nearest edge of a ring. */
function ringDistance(x: number, z: number, ring: [number, number][]): number {
  let best = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const distance = segmentDistance(x, z, ring[j][0], ring[j][1], ring[i][0], ring[i][1]);
    if (distance < best) best = distance;
  }
  return best;
}

function polygonBounds(ring: [number, number][]): [number, number, number, number] {
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const [x, z] of ring) {
    minX = Math.min(minX, x);
    minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x);
    maxZ = Math.max(maxZ, z);
  }
  return [minX, minZ, maxX, maxZ];
}

/** Shoelace area (m²). */
function polygonArea(ring: [number, number][]): number {
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) sum += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  return Math.abs(sum) / 2;
}

/** Vertex-average centre (adequate for distance sorting). */
function polygonCentroid(ring: [number, number][]): [number, number] {
  let x = 0;
  let z = 0;
  for (const [px, pz] of ring) {
    x += px;
    z += pz;
  }
  return [x / ring.length, z / ring.length];
}
