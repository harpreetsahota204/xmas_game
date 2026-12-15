import * as THREE from 'three';
import { InputController } from '../core/InputController';
import { Loop } from '../core/Loop';
import { QA_ENABLED } from '../core/qa';
import { createRenderer, resizeRenderer } from '../core/Renderer';
import { DEFAULT_SLEIGH_TUNING, Sleigh, type DriveIntent } from '../entities/Sleigh';
import type { SleighModels } from '../entities/SleighModels';
import { Throwables, type MovingTarget } from '../entities/Throwables';
import { CartoonNoirPipeline } from '../render/CartoonNoirPipeline';
import { toonifyScene } from '../render/ToonMaterials';
import { ChaseCamera } from '../systems/ChaseCamera';
import { DebugTools, type DebugTuning } from '../systems/DebugTools';
import { Hud, type HudShiftState } from '../systems/Hud';
import { Minimap, type MinimapMarker } from '../systems/Minimap';
import { MusicPlayer } from '../systems/MusicPlayer';
import type { PhysicsWorld } from '../systems/PhysicsWorld';
import { SoundEffects } from '../systems/SoundEffects';
import { StuntTracker } from '../systems/StuntTracker';
import { disposeObject3D } from '../utils/dispose';
import { createSeededRandom } from '../utils/random';
import { SleighVfx } from '../vfx/SleighVfx';
import { DeliveryRoute, type DeliveryHouse } from '../world/DeliveryRoute';
import { GUIDE_LIGHTS_ENABLED, GuideLights, MOBILE_GUIDE_LIGHTS_TUNING } from '../world/GuideLights';
import { BadSantaRig } from '../world/BadSantaRig';
import { DEFAULT_DOORSTEP_KIDS_OPTIONS, DoorstepKids } from '../world/DoorstepKids';
import type { CityLayout } from '../city/CityLayout';
import type { GameMap } from '../world/MapData';
import type { PackModels } from '../world/PackModels';
import type { PropKit } from '../world/PropKit';
import { Snowfall } from '../world/Snowfall';
import { StreetDressing, type DressingLandmarks, type DressingStats } from '../world/StreetDressing';
import { BuildingLights } from '../world/BuildingLights';
import { ShopWindows } from '../world/ShopWindows';
import { NeonSigns } from '../world/NeonSigns';
import { planNeonSigns } from '../world/NeonSignsPlan';
import { ShopChainSigns } from '../world/ShopChainSigns';
import { buildWorld, type WorldBuild } from '../world/WorldBuilder';
import { BAD_SANTA_TUNING, BadSantaChase, type ChaseTarget } from './BadSantaChase';
import { createChaseWorld } from './ChaseObstacles';
import { boundaryWalls, installEdgeHaze, worldBounds } from '../render/EdgeHaze';
import { RunState, type Household, type ThrowItem } from './RunState';

declare global {
  interface Window {
    /** QA only: teleport the sleigh to (x, z) facing `heading` (rad, clockwise from north). */
    __THREE_GAME_TELEPORT__?: (x: number, z: number, heading: number) => void;
    /** QA only: the shift's delivery list (targets, home boxes, delivered/locked flags). */
    __THREE_GAME_ROUTE__?: () => unknown;
    /** QA only: doorstep kids (see DoorstepKids.positions). */
    __THREE_GAME_KIDS__?: () => unknown;
    /** QA only: aim the camera (use while paused for a screenshot). */
    __THREE_GAME_CAMERA__?: (eye: [number, number, number], target: [number, number, number]) => void;
    /** QA only: land a right (or wrong) delivery on route house `index`. */
    __THREE_GAME_DELIVER__?: (index: number, correct: boolean) => void;
    /** QA only: Bad Santa's chase state; `start` brings him in now (if he isn't about). */
    __THREE_GAME_BAD_SANTA__?: (start?: boolean) => unknown;
    /** QA only: dressing prop counts and set-piece anchor points. */
    __THREE_GAME_HUMBUG__?: () => { text: string; building: number | null; x: number; y: number; z: number; normal: [number, number]; spawn: boolean }[];
    __THREE_GAME_DRESSING__?: () => { stats: DressingStats; landmarks: DressingLandmarks; mallSanta: [number, number] };
  }
}

/**
 * Night haze, close to the navy sky horizon (WorldBuilder's dome) so distant
 * blocks dissolve into the dark like a painted backdrop.
 */
const FOG_COLOR = 0x18223d;
const FOG_NEAR = 90;
const FOG_FAR = 600;

/** Warm lantern riding with the sleigh (colour, candela, reach in metres). */
const SLEIGH_GLOW_COLOR = 0xffc27a;
// 9: in the deep-night grade the lantern pool is the sleigh's own warm island
// of light. (At 12 under the old bright moon a wall beside the sleigh lit
// past the bloom threshold and washed flat gold; the dim moon leaves headroom.)
const SLEIGH_GLOW_INTENSITY = 9;
const SLEIGH_GLOW_DISTANCE = 26;

/** Offset of the moon light from the sleigh, keeping its shadow camera local. */
const MOON_OFFSET = new THREE.Vector3(60, 90, 40);

/** How far above the rig the rooftop probe starts (m): small steps up count as ground. */
const ROOF_PROBE_LIFT = 0.5;

/** Wall normals steeper than this (|n.y|) are roofs/floors, not walls to bounce off. */
const MAX_WALL_NORMAL_Y = 0.7;
/** Minimum seconds between announcements (stunt or bounce popup + sound). */
const ANNOUNCE_COOLDOWN_SECONDS = 2;

/**
 * Coal at Bad Santa. A coal throw goes at him instead of a house when he is
 * on the street within the range (m), and either within the priority range
 * (he's on you) or no house is in the aim lock. His hit cylinder (radius,
 * top in m) is generous: he is a big target on a snowmobile. Each hit pays
 * Spirit and points; the drive-off hit pays the bigger reward.
 */
const COAL_AT_BAD_SANTA_RANGE = 45;
const COAL_AT_BAD_SANTA_PRIORITY = 25;
const BAD_SANTA_HIT_RADIUS = 1.7;
const BAD_SANTA_HIT_TOP = 2.8;
const BAD_SANTA_AIM_HEIGHT = 1.3;
const COAL_HIT_SPIRIT = 0.05;
const COAL_HIT_SCORE = 150;
const DRIVE_OFF_SPIRIT = 0.12;
const DRIVE_OFF_SCORE = 500;
/** Wall impacts below this speed (m/s) thud quietly with no popup. */
const BOUNCE_ANNOUNCE_SPEED = 9;
/** Camera trauma per m/s of impact speed (a 25 m/s hit ≈ full shake). */
const TRAUMA_PER_IMPACT_SPEED = 1 / 25;
/** Mobile-tier multiplier on prop view distances and fog range. */
const MOBILE_VIEW_SCALE = 0.55;
/**
 * Mobile quality tier (touch-first or narrow screens): no moon shadows, no
 * bloom, shorter view distances and a 1.5 DPR cap. Every shadowed mesh is drawn up to 3x per frame (colour,
 * ink prepass, shadow map), so dropping shadows is the biggest triangle and
 * fill-rate lever for phones (canvas-inspector mobile budget: 300k tris).
 */
const MOBILE_TIER =
  window.matchMedia('(pointer: coarse)').matches || window.matchMedia('(max-width: 760px)').matches;
/** View-distance multiplier for this device (MOBILE_VIEW_SCALE on the mobile tier, else 1). */
const VIEW_SCALE = MOBILE_TIER ? MOBILE_VIEW_SCALE : 1;

/** The item a household should get: gifts for nice homes, coal for naughty ones. */
function rightItemFor(household: Household): ThrowItem {
  return household === 'nice' ? 'gift' : 'coal';
}

/**
 * Game shell: one delivery shift through a real city, Winnipeg by default (M2; the city pack picks it).
 *
 * Owns the scene, the update order, and the integration of: the world
 * (WorldBuilder + StreetDressing), the articulated vehicle (Sleigh),
 * static-world collision and thrown bodies (PhysicsWorld, Throwables),
 * the shift rules (RunState) and route (DeliveryRoute + aim lock), the
 * doorstep kids (DoorstepKids), Bad Santa's chase (BadSantaChase +
 * BadSantaRig), stunts (StuntTracker), VFX (SleighVfx), the chase camera,
 * HUD + minimap, audio, snowfall, and the deterministic test hooks the QA
 * tooling uses.
 *
 * Flow: playing → (Esc) paused → playing; clock or cleared list → results
 * → (R / Enter / button) a new shift with a fresh seeded route.
 * Update order while playing: input intent → vehicle → throws → landing
 * tracking (landing puffs) → wall collisions → prop hits → ramp
 * pads → stunts → physics step → throw landings + run rules → moon follow
 * → dressing → kids → Bad Santa → ground dressing → camera → snow, VFX,
 * beacons, aim lock, guide lights, minimap → audio → HUD → diagnostics →
 * render.
 */
export class Game {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(50, 1, 0.5, 3000);
  private readonly input: InputController;
  private readonly sleigh: Sleigh;
  private readonly chaseCamera: ChaseCamera;
  private readonly hud = new Hud();
  private readonly stunts = new StuntTracker();
  private readonly sfx = new SoundEffects(import.meta.env.BASE_URL);
  private readonly music = new MusicPlayer(import.meta.env.BASE_URL);
  /** Elapsed time (s) before which no new popup/sound is announced. */
  private nextAnnounceAt = 0;
  // Mutable: the seed() test hook rebuilds snowfall from a fresh seed.
  private snow: Snowfall;
  private readonly world: WorldBuild;
  /** Festive street props, strung lights and lamp light pools. */
  private readonly dressing: StreetDressing;
  /** Christmas bulb strings and wreaths on the buildings' street fronts. */
  private readonly buildingLights: BuildingLights;
  private readonly shopWindows: ShopWindows;
  private readonly chainSigns: ShopChainSigns;
  private readonly neonSigns: NeonSigns;

  // ---- M2 delivery loop ----------------------------------------------------
  private readonly map: GameMap;
  /** This shift's houses + beacons (rebuilt with a new seed each shift). */
  private route: DeliveryRoute;
  /** A kid on each delivery doorstep: waits, then celebrates a right delivery. */
  private readonly kids: DoorstepKids;
  /** Bad Santa: hunts the sleigh like a patrol car all shift (simulation + its snowmobile rig). */
  private readonly badSanta: BadSantaChase;
  private readonly badSantaRig: BadSantaRig;
  /** The sleigh as the chase sees it, refreshed every frame. */
  /** Coal's aim at Bad Santa (refreshed in place by badSantaAim). */
  private readonly badSantaTarget: MovingTarget = { x: 0, z: 0, vx: 0, vz: 0, height: 0 };
  private readonly chaseTarget: ChaseTarget = { x: 0, z: 0, altitude: 0, heading: 0, maxSpeed: 0 };
  /** Gifts/coal in flight (Rapier bodies). */
  private readonly throwables: Throwables;
  /** Shift rules: clock, score, combo, outcome matrix. */
  private run: RunState;
  private readonly minimap: Minimap;
  private readonly vfx: SleighVfx;
  /** Christmas-light strand along the streets to the next house (null when disabled). */
  private readonly guideLights: GuideLights | null;
  /** Game flow: driving a shift, paused, or on the results screen. */
  private state: 'playing' | 'paused' | 'results' = 'playing';
  /** Route seed; advances each shift so every shift has a new list. */
  private routeSeed = 1;
  /** Elapsed time when the sleigh left the ground (-1 = grounded), for landing puffs. */
  private airStartedAt = -1;
  /** Reused minimap marker list (no per-frame allocation). */
  private readonly markers: MinimapMarker[] = [];
  private readonly scratchVelocity = new THREE.Vector3();
  private readonly scratchPoint = new THREE.Vector3();
  /** Shift HUD state, reused every frame. */
  private readonly shiftHud: HudShiftState = {
    timeLeft: 0, shiftSeconds: 0, score: 0, comboMultiplier: 1,
    niceLeft: 0, naughtyLeft: 0, nearest: null, throwReady: true, throwLock: null,
  };
  private readonly nearestHud = { bearing: 0, distance: 0 };
  private readonly loop = new Loop(
    (delta, elapsed) => this.update(delta, elapsed),
    () => this.render(),
  );

  private readonly tuning: DebugTuning = { exposure: 1.1, maxDpr: MOBILE_TIER ? 1.5 : 2 };
  private readonly debugTools: DebugTools;
  /** QA test hooks (see createTestHooks); exposed on window by main.ts. */
  readonly testHooks: ThreeGameTestHooks;
  private readonly pipeline: CartoonNoirPipeline;

  /** Warm point light parented to the sleigh so the streets glow as we pass. */
  private readonly sleighGlow = new THREE.PointLight(
    SLEIGH_GLOW_COLOR,
    SLEIGH_GLOW_INTENSITY,
    SLEIGH_GLOW_DISTANCE,
    2,
  );

  /** Spawn point from the map meta, reused by resetRun. */
  private readonly spawn: readonly [number, number];
  /** Spawn facing along the spawn street (radians, clockwise from north). */
  private readonly spawnHeading: number;

  /** Reused input vector — no per-frame allocation in the hot path. */
  private readonly moveVector = new THREE.Vector2();

  private frame = 0;
  private elapsed = 0;
  private pausedForScreenshot = false;
  private reducedMotion = false;
  // ALL gameplay randomness flows through this seeded generator (never
  // Math.random) so the seed() test hook keeps baselines reproducible.
  private rng = createSeededRandom(1);

  /**
   * @param canvas - The game canvas.
   * @param city - The city pack resolved onto its map (CityLayout's `layoutCity`).
   * @param physics - Initialised static-world physics (Rapier); the Game
   *   registers the building colliders and owns stepping it.
   * @param models - Loaded hero models for the rig; the Sleigh takes ownership.
   * @param props - Loaded street-prop kit; the StreetDressing takes ownership.
   * @param packModels - The pack's own .glb landmarks and props, placed; the Game takes ownership.
   */
  constructor(
    private readonly canvas: HTMLCanvasElement,
    city: CityLayout,
    private readonly physics: PhysicsWorld,
    models: SleighModels,
    props: PropKit,
    private readonly packModels: PackModels,
  ) {
    const { map } = city;
    this.sleigh = new Sleigh(DEFAULT_SLEIGH_TUNING, models);
    this.renderer = createRenderer(canvas);
    if (MOBILE_TIER) this.renderer.shadowMap.enabled = false;
    this.renderer.toneMappingExposure = this.tuning.exposure;
    // Cartoon-noir frame: colour pass → normal/depth prepass → ink + grade.
    this.pipeline = new CartoonNoirPipeline(this.renderer, this.scene, this.camera, { bloomEnabled: !MOBILE_TIER });
    this.renderer.info.autoReset = false; // reset per frame in render()

    const stick = this.getElement('#touch-stick');
    const knob = this.getElement('#touch-knob');
    const driftButton = this.getElement('#dash-button');
    this.input = new InputController(stick, knob, driftButton);
    // Touch: gift / coal / hop buttons emit the same keys as the keyboard
    // (holding Hop glides, exactly like holding Shift).
    this.input.bindTouchKey(this.getElement('#touch-gift'), 'KeyJ');
    this.input.bindTouchKey(this.getElement('#touch-coal'), 'KeyK');
    this.input.bindTouchKey(this.getElement('#touch-hop'), 'KeyW');

    this.debugTools = new DebugTools(this.tuning, () => {
      this.renderer.toneMappingExposure = this.tuning.exposure;
      this.resize(true);
    });

    // World: the city's static geometry + lights + ramp pads.
    // Small OSM houses become instanced cottages fitted to their lots.
    // The world ends at the OSM extract's box: walls there, and haze fading
    // everything near and past it (patched into the fog chunks before any compile).
    const bounds = worldBounds(map);
    installEdgeHaze(bounds);
    this.world = buildWorld(city, props.houseFrame, { viewScale: VIEW_SCALE });
    this.scene.add(this.world.group);
    this.scene.add(packModels.group);
    this.scene.add(this.world.moonLight.target); // target must be in the graph to follow
    // Mobile pulls the fog in to match its shorter prop view distances, so
    // props fade into haze instead of popping.
    this.scene.fog = new THREE.Fog(FOG_COLOR, FOG_NEAR, FOG_FAR * VIEW_SCALE);
    this.spawn = map.meta.spawn;
    this.spawnHeading = map.meta.spawnHeading;

    // Street dressing: lamps, strung lights, drifts, park trees, set pieces.
    // Built before toonifyScene so its standard materials get cel-shaded.
    this.dressing = new StreetDressing(city, props, VIEW_SCALE, this.world.houseSites);
    this.scene.add(this.dressing.group);
    // Interior-mapped shop windows on every painted storefront (PBR, kept out of toon and ink);
    // it also plans the pack's chain shops (an optician's glass shows the optical rooms).
    this.shopWindows = new ShopWindows(map, VIEW_SCALE, this.world.houseSites, city.suppressed, city.shopChains);
    this.scene.add(this.shopWindows.group);
    this.pipeline.setEdgeExcluded(this.shopWindows.group, true);
    // Building lights and wreaths (bulbs are Points, which take no ink), kept off the chain signs.
    this.buildingLights = new BuildingLights(map, VIEW_SCALE, this.world.houseSites, city.suppressed, this.shopWindows.chainShops);
    this.scene.add(this.buildingLights.group);
    // Chain signs over their storefronts (lettering, lenses and neon take no ink).
    this.chainSigns = new ShopChainSigns(this.shopWindows.chainShops, city.shopChains);
    this.scene.add(this.chainSigns.group);
    for (const object of this.chainSigns.inkExcluded) this.pipeline.setEdgeExcluded(object, true);
    // The pack's rooftop neon signs, off landmarks, cottages and chain shops (the neon takes no ink).
    const signSkip = new Set(city.suppressed);
    for (const site of this.world.houseSites) if (site.buildingIndex >= 0) signSkip.add(site.buildingIndex);
    for (const shop of this.shopWindows.chainShops) signSkip.add(shop.building);
    this.neonSigns = new NeonSigns(planNeonSigns(map, city.neon, signSkip));
    this.scene.add(this.neonSigns.group);
    for (const object of this.neonSigns.inkExcluded) this.pipeline.setEdgeExcluded(object, true);

    // Delivery loop: route (houses + beacons), throwables, rules, minimap, VFX.
    this.map = map;
    this.route = new DeliveryRoute(map, this.routeSeed, {}, this.world.houseSites);
    this.scene.add(this.route.group);
    // Doorstep kids: one rig clone per route slot, all built now (cel-shaded with the scene below).
    this.kids = new DoorstepKids(props.kid, {
      count: this.route.tuning.count,
      viewDistance: DEFAULT_DOORSTEP_KIDS_OPTIONS.viewDistance * VIEW_SCALE,
    });
    this.kids.setRoute(this.route.houses);
    this.scene.add(this.kids.group);
    // Bad Santa's snowmobile (hidden until a chase; cel-shaded with the scene below).
    this.badSantaRig = new BadSantaRig(props.badSanta, props.models.snowmobile, BAD_SANTA_TUNING.maxBalls);
    this.scene.add(this.badSantaRig.group, this.badSantaRig.snowballs);
    toonifyScene(models.gift); // the gift template is cloned per throw, never in the scene itself
    this.throwables = new Throwables(physics, models.gift, this.route);
    this.scene.add(this.throwables.group);
    this.run = new RunState(this.route.houses.length);
    this.vfx = new SleighVfx(1, this.camera);
    this.scene.add(this.vfx.group);
    // Route guidance: Santa always knows the way (a light strand; its small bulbs take no ink).
    this.guideLights = GUIDE_LIGHTS_ENABLED ? new GuideLights(map, MOBILE_TIER ? MOBILE_GUIDE_LIGHTS_TUNING : {}) : null;
    if (this.guideLights) {
      this.guideLights.setRoute(this.route);
      this.scene.add(this.guideLights.group);
      for (const object of this.guideLights.inkExcluded) this.pipeline.setEdgeExcluded(object, true);
    }
    this.minimap = new Minimap(
      this.getElement('#minimap') as HTMLCanvasElement,
      this.getElement('#street-name'),
      map,
    );

    // Collision: buildings become one static Rapier trimesh built from the
    // exact rendered geometry.
    this.physics.addStaticMesh(this.world.buildingGeometry);
    // Cottages replaced their extruded houses: each gets a box collider.
    this.physics.addStaticBoxes(this.world.houseSites.map((site) => site.collider));
    this.physics.addStaticBoxes(this.world.landmarks.colliders);
    this.physics.addStaticBoxes(packModels.colliders);
    // Solid set pieces (market stalls/trees, stables, plows); small props are breakable instead.
    this.physics.addStaticBoxes(this.dressing.colliders);
    this.physics.addStaticBoxes(boundaryWalls(bounds));
    // Bad Santa steers round the same solids (2D: footprints + boxes) and can't see through them.
    const chaseWorld = createChaseWorld(map, [
      ...this.world.houseSites.map((site) => site.collider),
      ...this.world.landmarks.colliders,
      ...packModels.colliders,
      ...this.dressing.colliders,
    ]);
    this.badSanta = new BadSantaChase(BAD_SANTA_TUNING, this.routeSeed, chaseWorld.blocked, chaseWorld.sightClear);

    // Vehicle + camera. The lantern rides the sleigh body (sleighRoot), not
    // the rig's identity-transform group.
    this.sleigh.reset(this.spawn[0], this.spawn[1], this.spawnHeading);
    this.sleighGlow.position.set(0, 3.2, -1);
    this.sleigh.sleighRoot.add(this.sleighGlow);
    this.scene.add(this.sleigh.group);
    this.chaseCamera = new ChaseCamera(this.camera);
    // Spring arm: the camera pulls in front of buildings instead of clipping
    // into them (Rapier sphere sweep from the sleigh to the camera).
    this.chaseCamera.setOcclusionTest(
      (from, to, radius) => this.physics.sweepSphere(from, to, radius)?.fraction ?? null,
    );
    this.chaseCamera.snapTo(this.sleigh.position, this.sleigh.heading);

    // Ambience.
    this.snow = new Snowfall(1600, () => this.rng());
    this.scene.add(this.snow.object);

    // Style pass: every builder emits standard materials; convert the whole
    // assembled scene to cel shading once (façades are toon already).
    toonifyScene(this.scene);

    // The sky dome never takes ink: the skyline line comes from cleared depth.
    // (Snow is THREE.Points, which the pipeline skips automatically.)
    this.pipeline.setEdgeExcluded(this.world.sky, true);
    // Light-pool decals and glowing bulbs take no ink either.
    for (const object of this.dressing.edgeExcluded) this.pipeline.setEdgeExcluded(object, true);
    for (const object of this.world.landmarks.inkExcluded) this.pipeline.setEdgeExcluded(object, true);
    this.pipeline.setEdgeExcluded(this.world.rampLights, true);
    // Small VFX particles take no ink (it would swallow them; see SleighVfx).
    for (const object of this.vfx.inkExcluded) this.pipeline.setEdgeExcluded(object, true);
    // Bad Santa's headlamp beam and snowball streaks are see-through volumes: no ink.
    for (const object of this.badSantaRig.inkExcluded) this.pipeline.setEdgeExcluded(object, true);
    // Beacon light columns are additive volumes: no ink.
    for (const object of this.route.edgeExcluded) this.pipeline.setEdgeExcluded(object, true);

    // Flow controls: Esc/P pause, R restart (paused/results), Enter = another shift.
    window.addEventListener('keydown', this.onFlowKey);
    this.getElement('#mute-button').addEventListener('click', this.onToggleMute);
    this.getElement('#skip-button').addEventListener('click', this.onSkipTrack);
    // Music: random track per shift; credit card on each new track.
    this.music.onTrackStart = (track) => {
      this.hud.showNowPlaying(track.credit);
      this.hud.setMusicCredits(this.music.trackList.map((t) => t.credit));
    };
    this.hud.setMusicMuted(this.music.isMuted);
    this.music.startShift();
    this.getElement('#resume-button').addEventListener('click', this.onResume);
    this.getElement('#pause-restart-button').addEventListener('click', this.onRestart);
    this.getElement('#restart-button').addEventListener('click', this.onRestart);

    this.resize(true);
    this.updateHud();
    this.testHooks = this.createTestHooks();
    if (QA_ENABLED) {
      window.__THREE_GAME_SCENE_BREAKDOWN__ = () => this.sceneBreakdown();
      // QA captures: jump the sleigh to a map spot (x, z, heading rad) to frame a set piece.
      window.__THREE_GAME_TELEPORT__ = (x: number, z: number, heading: number) => {
        this.sleigh.reset(x, z, heading);
        this.chaseCamera.snapTo(this.sleigh.position, this.sleigh.heading);
        this.dressing.update(this.sleigh.position);
        this.buildingLights.update(this.sleigh.position);
        this.shopWindows.update(this.sleigh.position);
      };
      // QA: where the neon signs went (for screenshot probes; the hook keeps the name of Winnipeg's HUMBUG signs).
      window.__THREE_GAME_HUMBUG__ = () =>
        this.neonSigns.signs.map(({ text, building, x, y, z, normal, spawn }) => ({ text, building, x, y, z, normal, spawn }));
      window.__THREE_GAME_DRESSING__ = () => ({ stats: this.dressing.stats, landmarks: this.dressing.landmarks, mallSanta: this.dressing.mallSantaAt() });
      // QA: the shift's delivery list (doorstep targets, home boxes, delivered/locked flags) for scripted throw tests.
      window.__THREE_GAME_ROUTE__ = () =>
        this.route.houses.map((house) => ({
          household: house.household,
          delivered: house.delivered,
          target: [house.target.x, house.target.z],
          lot: house.lot,
          locked: house === this.route.lockedHouse,
        }));
      // QA: the doorstep kids (position, facing, waiting/celebrating/happy/sad).
      window.__THREE_GAME_KIDS__ = () => this.kids.positions();
      // QA: Bad Santa's state; `start` brings him in now (if he isn't about).
      window.__THREE_GAME_BAD_SANTA__ = (start?: boolean) => {
        const chase = this.badSanta;
        if (start && chase.arrive(this.refreshChaseTarget())) this.onBadSantaArrive();
        this.badSantaRig.update(chase, 0);
        return {
          phase: chase.phase,
          x: chase.x,
          z: chase.z,
          yaw: chase.yaw,
          speed: chase.speed,
          phaseTime: chase.phaseTime,
          hiddenTime: chase.hiddenTime,
          coalHits: chase.coalHits,
          stunLeft: chase.stunLeft,
          cooldown: chase.cooldownLeft,
          balls: chase.balls.filter((ball) => ball.active).length,
          // Items in the air (kind and centre), to check coal against him.
          thrown: (() => {
            const items: [string, number, number, number][] = [];
            this.throwables.forEachInFlight((item, p) => items.push([item, p.x, p.y, p.z]));
            return items;
          })(),
        };
      };
      // QA stills: while paused for a screenshot, place the camera (eye → target) to frame a prop the sleigh would hide.
      window.__THREE_GAME_CAMERA__ = (eye: [number, number, number], target: [number, number, number]) => {
        this.camera.position.set(eye[0], eye[1], eye[2]);
        this.camera.lookAt(target[0], target[1], target[2]);
        this.camera.updateMatrixWorld();
      };
      // QA: land a delivery on route house `index` (the right item, or the wrong one) without aiming a throw.
      window.__THREE_GAME_DELIVER__ = (index: number, correct: boolean) => {
        const house = this.route.houses[index];
        if (!house || house.delivered) return;
        const right = rightItemFor(house.household);
        const wrong: ThrowItem = right === 'gift' ? 'coal' : 'gift';
        this.resolveLanding(correct ? right : wrong, house, house.target);
      };
    }
    this.publishDiagnostics();
  }

  start(): void {
    this.loop.start();
  }

  dispose(): void {
    this.loop.stop();
    this.input.dispose();
    this.debugTools.dispose();
    this.snow.dispose();
    this.sleigh.dispose();
    this.physics.dispose();
    this.sfx.dispose();
    this.world.groundDressing.dispose();
    this.world.landmarks.dispose();
    this.packModels.dispose();
    disposeObject3D(this.world.group);
    this.dressing.dispose();
    this.buildingLights.dispose();
    this.shopWindows.dispose();
    this.chainSigns.dispose();
    this.neonSigns.dispose();
    this.kids.dispose();
    this.badSantaRig.dispose();
    this.route.dispose();
    this.guideLights?.dispose();
    this.throwables.dispose();
    this.vfx.dispose();
    window.removeEventListener('keydown', this.onFlowKey);
    this.getElement('#mute-button').removeEventListener('click', this.onToggleMute);
    this.getElement('#skip-button').removeEventListener('click', this.onSkipTrack);
    this.music.dispose();
    this.getElement('#resume-button').removeEventListener('click', this.onResume);
    this.getElement('#pause-restart-button').removeEventListener('click', this.onRestart);
    this.getElement('#restart-button').removeEventListener('click', this.onRestart);
    this.pipeline.dispose();
    this.renderer.dispose();
    window.__THREE_GAME_DIAGNOSTICS__ = undefined;
    window.__THREE_GAME_TEST_HOOKS__ = undefined;
  }

  private update(delta: number, _elapsed: number): void {
    this.frame += 1;
    if (this.pausedForScreenshot) {
      this.publishDiagnostics();
      return;
    }
    this.resize(false);
    // Paused or on the results screen: the world holds still but keeps rendering.
    if (this.state !== 'playing') {
      this.input.endFrame();
      this.publishDiagnostics();
      return;
    }
    this.elapsed += delta;

    // Fixed update order (see class doc).
    const intent = this.readIntent();
    // Rooftops are ground for the flying rig (playtest round 5: "land on roofs"): the higher surface
    // under either actor, probed from just above the rig so a step up or a roof it settles onto counts.
    const probeY = this.sleigh.position.y + ROOF_PROBE_LIFT;
    const rudolphAt = this.sleigh.rudolphRoot.position;
    this.sleigh.setGroundHeight(
      Math.max(
        this.physics.groundHeightBelow(this.sleigh.position.x, this.sleigh.position.z, probeY),
        this.physics.groundHeightBelow(rudolphAt.x, rudolphAt.z, probeY),
      ),
    );
    this.sleigh.update(delta, intent);
    // Throws read their own keys before the frame's press edges are cleared.
    // A / D throw (J / K kept as aliases). Both edges consumed every frame so a stale one never fires later.
    const giftPressed = [this.input.consumePress('KeyA'), this.input.consumePress('KeyJ')].some(Boolean);
    const coalPressed = [this.input.consumePress('KeyD'), this.input.consumePress('KeyK')].some(Boolean);
    if (giftPressed) this.throwItem('gift');
    if (coalPressed) this.throwItem('coal');
    this.input.endFrame();
    this.trackLanding();

    this.resolveWallCollisions();
    this.resolvePropHits();
    this.updateRampPads();

    this.stunts.update(delta, {
      speed: this.sleigh.speed,
      // Only handbrake drifts count as slides (playtest round 4): ordinary
      // cornering also swings the sleigh past the slip threshold.
      sliding: this.sleigh.isSliding && intent.drift,
      airborne: this.sleigh.isAirborne,
    });
    // Announce only rated stunts (Nice and up), outside the cooldown, so
    // feedback stays special (playtest: popups and sounds were too frequent).
    // Unrated stunts still update the live counter and bests panel silently.
    const banked = this.stunts.banked;
    if (banked && banked.tier >= 1 && this.elapsed >= this.nextAnnounceAt) {
      this.hud.showBanked(banked);
      if (banked.best) this.sfx.best();
      else this.sfx.stunt(banked.tier);
      this.nextAnnounceAt = this.elapsed + ANNOUNCE_COOLDOWN_SECONDS;
    }
    this.physics.step(delta);
    for (const landing of this.throwables.update(delta)) this.resolveLanding(landing.item, landing.house, landing.point);
    if (this.run.tick(delta) || (this.run.finished && this.state === 'playing')) this.finishShift();
    this.updateMoonLight();
    // Reduced motion freezes ambience so screenshot baselines stay stable.
    const animDelta = this.reducedMotion ? 0 : delta;
    // Near-detail LOD swaps + warm lamp lights follow the sleigh; the yeti walks.
    this.dressing.update(this.sleigh.position, animDelta);
    this.buildingLights.update(this.sleigh.position, animDelta);
    this.shopWindows.update(this.sleigh.position);
    this.kids.update(animDelta, this.sleigh.position.x, this.sleigh.position.z);
    this.updateBadSanta(delta);
    this.world.groundDressing.update(this.sleigh.position);

    this.chaseCamera.update(delta, this.sleigh.position, this.sleigh.heading, this.sleigh.speed);

    this.snow.update(animDelta, this.sleigh.position, this.elapsed);
    this.vfx.update(animDelta, {
      position: this.sleigh.position,
      velocityX: this.sleigh.velocityX,
      velocityZ: this.sleigh.velocityZ,
      speed: this.sleigh.speed,
      slideAngle: this.sleigh.slideAngle,
      grounded: !this.sleigh.isAirborne,
      gliding: this.sleigh.isGliding,
    }, this.throwables);
    this.route.update(animDelta, this.elapsed);
    // Aim lock: ring the doorstep a throw released now would be guided to.
    this.scratchVelocity.set(this.sleigh.velocityX, 0, this.sleigh.velocityZ);
    this.route.setLocked(this.throwables.aimTarget(this.sleigh.position, this.scratchVelocity, this.sleigh.heading));
    this.guideLights?.update(delta, this.elapsed, this.sleigh, !this.reducedMotion);
    this.updateMinimap(delta);
    // Harness bells jingle with speed while on the ground.
    this.sfx.update(delta, this.sleigh.speed, !this.sleigh.isAirborne);

    this.updateHud();
    this.publishDiagnostics();
  }

  /**
   * Sweeps each of the rig's collision spheres (Rudolph, sleigh) along this
   * frame's motion against the buildings, bouncing off walls, then pushes out
   * anything still overlapping (e.g. landing inside a building after a glide).
   * Counted bounces feed the stunt meter, the HUD popup and camera shake.
   */
  private resolveWallCollisions(): void {
    for (let index = 0; index < this.sleigh.bodies.length; index++) {
      const body = this.sleigh.bodies[index];

      // Stage 1: continuous sweep — catches walls even at 22 m/s.
      const hit = this.physics.sweepSphere(body.previous, body.position, body.radius);
      if (hit) this.bounce(index, hit.safePosition.x, hit.safePosition.z, hit.normal);

      // Stage 2: residual overlap (start-inside cases, tight alleys).
      const overlap = this.physics.penetration(body.position, body.radius);
      if (overlap) {
        this.bounce(
          index,
          body.position.x + overlap.normal.x * overlap.depth,
          body.position.z + overlap.normal.z * overlap.depth,
          overlap.normal,
        );
      }
    }
  }

  /**
   * Applies one wall contact: flattens the normal to the ground plane (the
   * sleigh bounces off walls, not roofs), resolves it on the vehicle, and
   * routes the impact into stunts, HUD and camera shake.
   */
  private bounce(index: number, safeX: number, safeZ: number, normal: THREE.Vector3): void {
    if (Math.abs(normal.y) > MAX_WALL_NORMAL_Y) return; // roof or floor contact
    const length = Math.hypot(normal.x, normal.z);
    if (length < 1e-6) return;
    const impact = this.sleigh.resolveCollision(index, safeX, safeZ, normal.x / length, normal.z / length);
    if (this.stunts.recordImpact(impact)) {
      const strength = Math.min(0.85, impact * TRAUMA_PER_IMPACT_SPEED);
      // Every counted bounce shakes the camera and thuds; only hard hits
      // outside the cooldown get the popup and bell rattle.
      this.chaseCamera.addTrauma(strength);
      this.vfx.wallHit(this.scratchPoint.set(safeX, 0, safeZ), normal.x / length, normal.z / length, strength);
      const announce = impact >= BOUNCE_ANNOUNCE_SPEED && this.elapsed >= this.nextAnnounceAt;
      this.sfx.bounce(strength, announce);
      if (announce) {
        this.hud.showBounce();
        this.nextAnnounceAt = this.elapsed + ANNOUNCE_COOLDOWN_SECONDS;
      }
    }
  }

  /**
   * Small props smash (knocked over / burst into snow) and yetis get a
   * harmless bump: a little speed loss and wobble, a puff, a thud and a
   * touch of shake. No Spirit cost (playtest round 5).
   */
  private resolvePropHits(): void {
    const hit = this.dressing.collide(this.sleigh.bodies, this.sleigh.velocityX, this.sleigh.velocityZ);
    if (!hit) return;
    this.sleigh.applySpeedLoss(hit.speedLoss, hit.normalX, hit.normalZ);
    this.chaseCamera.addTrauma(0.1 + 0.2 * hit.strength);
    this.sfx.bounce(0.25 + 0.4 * hit.strength, false);
    const point = this.scratchPoint.set(hit.x, 0, hit.z);
    // Snow flies on, away from the sleigh.
    this.vfx.wallHit(point, -hit.normalX, -hit.normalZ, hit.strength);
    if (hit.effect === 'burst') this.vfx.landing(point, 0.4 + 0.25 * hit.height);
    else if (hit.effect === 'gifts') this.vfx.delivery(point, 'gift');
  }

  /** Pushes vehicle + stunt state to the HUD. */
  private updateHud(): void {
    this.hud.update(
      {
        speed: this.sleigh.speed,
        sliding: this.sleigh.isSliding,
        airborne: this.sleigh.isAirborne,
        gliding: this.sleigh.isGliding,
        magic: this.sleigh.magic,
      },
      this.stunts,
      this.collectShiftHud(),
    );
  }

  /** Fills the reused shift-HUD state from the run, route and throwables. */
  private collectShiftHud(): HudShiftState {
    const hud = this.shiftHud;
    hud.timeLeft = this.run.timeLeft;
    hud.shiftSeconds = this.run.tuning.shiftSeconds;
    hud.score = this.run.score;
    hud.comboMultiplier = this.run.comboMultiplier;
    hud.throwReady = this.throwables.ready;
    const locked = this.route.lockedHouse;
    hud.throwLock = locked ? rightItemFor(locked.household) : null;
    hud.niceLeft = 0;
    hud.naughtyLeft = 0;
    let nearestDistance = Infinity;
    for (const house of this.route.houses) {
      if (house.delivered) continue;
      if (house.household === 'nice') hud.niceLeft += 1;
      else hud.naughtyLeft += 1;
      const dx = house.target.x - this.sleigh.position.x;
      const dz = house.target.z - this.sleigh.position.z;
      const distance = Math.hypot(dx, dz);
      if (distance < nearestDistance) {
        nearestDistance = distance;
        // Bearing relative to the sleigh's heading (0 = ahead, + = right),
        // matching the heading-up minimap.
        const bearing = Math.atan2(dx, -dz) - this.sleigh.heading;
        this.nearestHud.bearing = Math.atan2(Math.sin(bearing), Math.cos(bearing));
        this.nearestHud.distance = distance;
      }
    }
    // The arrow points where the guide lights lead (nearest house by road).
    const trailTarget = this.guideLights?.target;
    if (trailTarget && !trailTarget.delivered) {
      const dx = trailTarget.target.x - this.sleigh.position.x;
      const dz = trailTarget.target.z - this.sleigh.position.z;
      const bearing = Math.atan2(dx, -dz) - this.sleigh.heading;
      this.nearestHud.bearing = Math.atan2(Math.sin(bearing), Math.cos(bearing));
      this.nearestHud.distance = Math.hypot(dx, dz);
    }
    hud.nearest = Number.isFinite(nearestDistance) ? this.nearestHud : null;
    return hud;
  }

  /** Feeds the minimap the sleigh pose, the undelivered houses and Bad Santa (while he is about). */
  private updateMinimap(delta: number): void {
    let count = 0;
    for (const house of this.route.houses) {
      if (house.delivered) continue;
      const marker = this.markers[count] ?? (this.markers[count] = { x: 0, z: 0, household: 'nice' });
      marker.x = house.target.x;
      marker.z = house.target.z;
      marker.household = house.household;
      marker.threat = false;
      count += 1;
    }
    if (this.badSanta.active) {
      const marker = this.markers[count] ?? (this.markers[count] = { x: 0, z: 0, household: 'naughty' });
      marker.x = this.badSanta.x;
      marker.z = this.badSanta.z;
      marker.household = 'naughty';
      marker.threat = true;
      count += 1;
    }
    this.markers.length = count;
    this.minimap.update(delta, this.sleigh.position.x, this.sleigh.position.z, this.sleigh.heading, this.markers);
  }

  /** Throws a gift (A) or coal (D) from Santa's seat; coal goes at Bad Santa when he's in range (see COAL_AT_BAD_SANTA_RANGE). */
  private throwItem(item: ThrowItem): void {
    if (!this.throwables.ready) return;
    this.scratchVelocity.set(this.sleigh.velocityX, 0, this.sleigh.velocityZ);
    const moving = item === 'coal' ? this.badSantaAim() : null;
    this.throwables.throw(item, this.sleigh.position, this.scratchVelocity, this.sleigh.heading, moving);
    // Anticipation flash at Santa's hand, where the throw starts.
    this.vfx.release(this.scratchPoint.copy(this.sleigh.position).setY(this.sleigh.position.y + this.throwables.tuning.releaseHeight), item);
    this.hud.flashThrow(item);
  }

  /**
   * Applies one landed throw: scores it against the outcome matrix, moves
   * Christmas Spirit, retires the beacon, sets the doorstep kid reacting and
   * plays the matching feedback.
   * Misses only get a quiet nudge (and respect the announcement cooldown).
   */
  private resolveLanding(item: ThrowItem, house: DeliveryHouse | null, point: THREE.Vector3): void {
    if (!house) {
      if (this.elapsed >= this.nextAnnounceAt) {
        this.hud.showMiss();
        this.nextAnnounceAt = this.elapsed + 1;
      }
      return;
    }
    const result = this.run.deliver(item, house.household, this.sleigh.magic);
    if (result.spiritDelta < 0) this.loseSpirit(-result.spiritDelta);
    else this.sleigh.adjustMagic(result.spiritDelta);
    this.route.markDelivered(house);
    this.kids.react(house, result.correct);
    // Delivery feedback always shows (it is the core loop), and resets the
    // stunt-announcement cooldown so a stunt banner can't stomp on it.
    this.hud.showDelivery(result, item, house.household);
    this.nextAnnounceAt = this.elapsed + ANNOUNCE_COOLDOWN_SECONDS;
    if (result.correct) {
      this.vfx.delivery(point, item);
      // A perfect streak gets the fullest bell shake: the bonus must be heard, not just seen.
      if (result.streakBonus > 0) this.sfx.best();
      else this.sfx.stunt(result.combo >= 3 ? 3 : 2);
    } else {
      this.vfx.delivery(point, 'wrong');
      this.sfx.bounce(result.outcome === 'coal-nice' ? 0.8 : 0.4, false);
      if (result.outcome === 'coal-nice') this.chaseCamera.addTrauma(0.35);
    }
  }

  /** Spawns a landing puff when the sleigh touches down, sized by airtime. */
  private trackLanding(): void {
    if (this.sleigh.isAirborne) {
      if (this.airStartedAt < 0) this.airStartedAt = this.elapsed;
    } else if (this.airStartedAt >= 0) {
      const airtime = this.elapsed - this.airStartedAt;
      this.airStartedAt = -1;
      if (airtime > 0.25) this.vfx.landing(this.sleigh.position, airtime);
    }
  }

  /** Bad Santa as a coal target (his position and velocity), or null if he isn't the one to hit. */
  private badSantaAim(): MovingTarget | null {
    const chase = this.badSanta;
    if (!chase.hittable) return null;
    const distance = Math.hypot(chase.x - this.sleigh.position.x, chase.z - this.sleigh.position.z);
    if (distance > COAL_AT_BAD_SANTA_RANGE) return null;
    if (distance > COAL_AT_BAD_SANTA_PRIORITY && this.throwables.aimTarget(this.sleigh.position, this.scratchVelocity, this.sleigh.heading)) return null;
    const aim = this.badSantaTarget;
    aim.x = chase.x;
    aim.z = chase.z;
    aim.vx = Math.sin(chase.yaw) * chase.speed;
    aim.vz = Math.cos(chase.yaw) * chase.speed;
    aim.height = BAD_SANTA_AIM_HEIGHT;
    return aim;
  }

  /** Coal in the air that reached Bad Santa: he spins out, or is driven off on the last hit. */
  private checkCoalOnBadSanta(): void {
    const chase = this.badSanta;
    if (!chase.hittable) return;
    const point = this.throwables.strikeInFlight('coal', chase.x, chase.z, BAD_SANTA_HIT_RADIUS, BAD_SANTA_HIT_TOP);
    if (!point) return;
    const event = chase.hitWithCoal();
    if (event === 'none') return;
    this.vfx.delivery(point, 'coal');
    this.chaseCamera.addTrauma(0.15);
    this.sfx.bounce(0.8, true);
    const drivenOff = event === 'driven-off';
    this.sleigh.adjustMagic(drivenOff ? DRIVE_OFF_SPIRIT : COAL_HIT_SPIRIT);
    this.run.score += drivenOff ? DRIVE_OFF_SCORE : COAL_HIT_SCORE;
    const left = chase.tuning.coalHitsToDriveOff - chase.coalHits;
    this.announce(drivenOff ? 'Bad Santa ran off! +500' : `Bullseye! +150 (${left} more)`);
  }

  /** He arrived: banner (held clear of stunt banners for a moment). */
  private onBadSantaArrive(): void {
    this.announce('BAD SANTA!');
  }

  /** A chase banner, held clear of stunt banners for a moment. */
  private announce(text: string): void {
    this.hud.showAlert(text);
    this.nextAnnounceAt = this.elapsed + ANNOUNCE_COOLDOWN_SECONDS;
  }

  /** Takes `amount` (0..1) of Christmas Spirit and shows what was actually lost on the meter. */
  private loseSpirit(amount: number): void {
    const before = this.sleigh.magic;
    this.sleigh.adjustMagic(-amount);
    this.hud.showSpiritLoss(before - this.sleigh.magic);
  }

  /** The sleigh as the chase sees it (refreshed in place). */
  private refreshChaseTarget(): ChaseTarget {
    const target = this.chaseTarget;
    target.x = this.sleigh.position.x;
    target.z = this.sleigh.position.z;
    target.altitude = this.sleigh.altitude;
    target.heading = this.sleigh.heading;
    target.maxSpeed = this.sleigh.tuning.maxSpeed;
    return target;
  }

  /**
   * Steps Bad Santa's chase and applies its events: a catch (speed loss,
   * a thud, stolen Spirit, combo back to x1), a snowball hit (Spirit knocked
   * out, a jolt) and the arrival / spotted / regroup / lost-him banners.
   */
  private updateBadSanta(delta: number): void {
    const target = this.refreshChaseTarget();
    const chase = this.badSanta;
    const t = chase.tuning;
    this.checkCoalOnBadSanta();
    const event = chase.update(delta, target);
    if (event === 'caught') {
      const dx = target.x - chase.x;
      const dz = target.z - chase.z;
      const length = Math.hypot(dx, dz) || 1;
      this.sleigh.applySpeedLoss(t.catchSpeedLoss, dx / length, dz / length);
      this.chaseCamera.addTrauma(t.catchTrauma);
      this.sfx.bounce(0.9, false);
      this.loseSpirit(t.spiritSteal);
      this.run.combo = 0;
      this.announce('BAD SANTA stole your Spirit!');
    } else if (event === 'hit') {
      this.chaseCamera.addTrauma(t.hitTrauma);
      this.sfx.bounce(0.5, false);
      this.loseSpirit(t.hitSpiritSteal);
      if (this.elapsed >= this.nextAnnounceAt) this.announce('SNOWBALL!');
    } else if (event === 'arrived') {
      this.onBadSantaArrive();
    } else if (event === 'regrouped') {
      this.announce("He's on you!");
    } else if (event === 'spotted') {
      if (this.elapsed >= this.nextAnnounceAt) this.announce('SPOTTED!');
    } else if (event === 'escaped') {
      this.announce('Lost him!');
    } else if (event === 'timeout') {
      this.announce('Bad Santa gave up');
    }
    this.hud.setPursuit(chase.phase === 'chasing' ? 'spotted' : chase.phase === 'searching' ? 'searching' : 'off', chase.hiddenTime / t.loseSeconds);
    this.badSantaRig.update(chase, this.reducedMotion ? 0 : delta);
  }

  /** Ends the shift: results screen with grade, score and high score. */
  private finishShift(): void {
    if (this.state === 'results') return;
    this.run.finished = true;
    this.state = 'results';
    let storage: Pick<Storage, 'getItem' | 'setItem'> | null = null;
    try {
      storage = window.localStorage;
    } catch {
      // Private mode / sandboxed frames may throw; the run still summarizes.
    }
    const summary = this.run.summarize(this.sleigh.magic, storage);
    this.hud.showResults(summary, this.stunts);
    if (summary.newHighScore || summary.grade === 'S' || summary.grade === 'A') this.sfx.best();
  }

  /** Esc/P toggles pause; R restarts from pause or results; Enter starts another shift from results. */
  private readonly onFlowKey = (event: KeyboardEvent): void => {
    if (event.repeat) return;
    if (event.code === 'Escape' || event.code === 'KeyP') {
      if (this.state === 'playing') this.setPaused(true);
      else if (this.state === 'paused') this.setPaused(false);
    } else if (event.code === 'KeyR' && this.state !== 'playing') {
      this.resetRun();
    } else if (event.code === 'Enter' && this.state === 'results') {
      this.resetRun();
    } else if (event.code === 'KeyM') {
      this.onToggleMute();
    } else if (event.code === 'KeyN') {
      this.onSkipTrack();
    }
  };

  private readonly onSkipTrack = (): void => this.music.skip();

  private readonly onToggleMute = (): void => {
    this.hud.setMusicMuted(this.music.toggleMute());
  };

  private readonly onResume = (): void => this.setPaused(false);
  private readonly onRestart = (): void => this.resetRun();

  private setPaused(paused: boolean): void {
    this.state = paused ? 'paused' : 'playing';
    this.hud.setPaused(paused);
    this.music.setPaused(paused);
  }

  private render(): void {
    // The pipeline issues several renderer.render() calls per frame; reset
    // the stats once per frame (autoReset is off) so diagnostics report the
    // whole frame, not just the final composite.
    this.renderer.info.reset();
    // Reduced motion freezes the film grain so screenshot baselines are stable.
    this.pipeline.render(this.reducedMotion ? 0 : this.elapsed);
  }

  /**
   * Syncs the canvas buffer and the pipeline's render targets to the
   * displayed size. Targets are only reallocated when the size changed.
   *
   * @param force - Resize the pipeline even if the canvas did not change
   *   (first frame, or after the DPR cap is retuned).
   */
  private resize(force: boolean): void {
    const changed = resizeRenderer(this.renderer, this.camera, this.tuning.maxDpr);
    if (!changed && !force) return;
    this.pipeline.setSize(
      this.canvas.clientWidth,
      this.canvas.clientHeight,
      this.renderer.getPixelRatio(),
    );
  }

  /**
   * Adapts the generic InputController into the vehicle's DriveIntent.
   * Keyboard: arrows drive and steer, W jump (tap = hop, hold in the air =
   * fly), S handbrake on the ground / dive in the air (↓ dives too; Space kept as an
   * alias), Shift Santa speed (faster anywhere, drains Spirit). Touch: stick
   * drives, Hop and Slide buttons.
   */
  private readIntent(): DriveIntent {
    const move = this.input.readMovement(this.moveVector);
    const jumpPressed = this.input.consumePress('KeyW');
    // In the air, ↓ is "take me down": it dives (like S) instead of reversing.
    const diveDown = this.sleigh.isAirborne && move.y > 0.5;
    return {
      // The input vector's y axis is negative for forward.
      throttle: diveDown ? 0 : -move.y,
      steer: move.x,
      drift: this.input.isDashHeld() || diveDown,
      jumpPressed,
      jumpHeld: this.input.isKeyHeld('KeyW'),
      speedHeld: this.input.isKeyHeld('ShiftLeft') || this.input.isKeyHeld('ShiftRight'),
    };
  }

  /** Triggers jump pads under a grounded sleigh, with per-pad cooldowns. */
  private updateRampPads(): void {
    if (this.sleigh.isAirborne) return;
    for (const pad of this.world.ramps) {
      if (this.elapsed < pad.readyAt) continue;
      const deltaX = this.sleigh.position.x - pad.center.x;
      const deltaZ = this.sleigh.position.z - pad.center.z;
      const radiusSquared = pad.radius * pad.radius;
      if (deltaX * deltaX + deltaZ * deltaZ <= radiusSquared) {
        this.sleigh.applyLift(pad.liftBase + pad.liftPerSpeed * this.sleigh.speed);
        this.sleigh.addForwardSpeed(pad.launchBoost);
        pad.readyAt = this.elapsed + pad.cooldownSeconds;
      }
    }
  }

  /** Keeps the moon's shadow volume centred on the sleigh, not the district. */
  private updateMoonLight(): void {
    const position = this.sleigh.position;
    this.world.moonLight.position.copy(position).add(MOON_OFFSET);
    this.world.moonLight.target.position.set(position.x, 0, position.z);
  }

  /**
   * Deterministic hooks consumed by the canvas inspector, visual regression
   * and bot playtests. main.ts exposes them on window (when QA is enabled)
   * through a proxy that waits for boot. Keep them real when evolving the
   * game: silent no-op hooks produce flaky screenshot baselines.
   */
  private createTestHooks(): ThreeGameTestHooks {
    return {
      seed: (value: number) => {
        this.rng = createSeededRandom(value);
        this.vfx.reset(value);
        // Rebuild the snowfield from the new seed so ambience baselines are
        // reproducible too.
        this.scene.remove(this.snow.object);
        this.snow.dispose();
        const replacement = new Snowfall(1600, () => this.rng());
        this.snow = replacement;
        this.scene.add(replacement.object);
      },
      setState: (name: string) => {
        if (name !== 'active-play' && name !== 'complete') {
          throw new Error(`Unknown test state: ${name}`);
        }
        this.resetRun();
        // 'complete' is the real end-of-shift results screen.
        if (name === 'complete') this.finishShift();
        this.render();
        this.publishDiagnostics();
        return { state: name };
      },
      setPausedForScreenshot: (paused: boolean) => {
        this.pausedForScreenshot = paused;
      },
      setReducedMotion: (enabled: boolean) => {
        this.reducedMotion = enabled;
        this.render();
        this.publishDiagnostics();
      },
      hideDebugUi: (hidden: boolean) => {
        this.debugTools.setHidden(hidden);
      },
    };
  }

  /**
   * Starts a new shift: fresh seeded route and rules, spawn, camera, clock,
   * ramp cooldowns, stunts, VFX, knocked-over props, doorstep kids and Bad
   * Santa (gone; back a few seconds into the shift); closes pause/results.
   */
  private resetRun(): void {
    this.elapsed = 0;
    this.nextAnnounceAt = 0;
    this.airStartedAt = -1;

    // New route for the new shift (swap beacons + their ink exclusions).
    for (const object of this.route.edgeExcluded) this.pipeline.setEdgeExcluded(object, false);
    this.scene.remove(this.route.group);
    this.route.dispose();
    this.routeSeed += 1;
    this.route = new DeliveryRoute(this.map, this.routeSeed, {}, this.world.houseSites);
    toonifyScene(this.route.group);
    this.scene.add(this.route.group);
    for (const object of this.route.edgeExcluded) this.pipeline.setEdgeExcluded(object, true);
    this.throwables.setRoute(this.route);
    this.guideLights?.setRoute(this.route);
    this.kids.setRoute(this.route.houses);
    this.run = new RunState(this.route.houses.length);
    this.vfx.reset(this.routeSeed);
    this.state = 'playing';
    this.hud.setPaused(false);
    this.music.setPaused(false);
    this.music.startShift(); // a new shift gets a new random track
    this.hud.hideResults();
    // Run the position-driven systems once now: screenshot/test states may
    // freeze the update loop before its first frame, and these decide what
    // is drawn (dressing chunk culling + LOD, kids, Bad Santa's rig, minimap).
    this.dressing.resetProps(); // knocked-over props stand again, yetis restart
    this.dressing.update(this.sleigh.position);
    this.kids.update(0, this.sleigh.position.x, this.sleigh.position.z);
    this.badSanta.reset(this.routeSeed); // gone; arrives firstChaseDelay s into the shift
    this.badSantaRig.update(this.badSanta, 0);
    this.hud.setPursuit('off');
    this.updateMinimap(0);
    this.sleigh.reset(this.spawn[0], this.spawn[1], this.spawnHeading);
    this.chaseCamera.snapTo(this.sleigh.position, this.sleigh.heading);
    for (const pad of this.world.ramps) pad.readyAt = 0;
    this.stunts.reset();
    this.updateHud();
  }

  /**
   * QA profiling: triangles each visible mesh costs per render pass, largest
   * first (frustum culling not applied — an upper bound per pass).
   */
  private sceneBreakdown(): ThreeGameSceneCostRow[] {
    const rows: ThreeGameSceneCostRow[] = [];
    this.scene.traverseVisible((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      const geometry = object.geometry as THREE.BufferGeometry;
      const tris = (geometry.index ? geometry.index.count : geometry.attributes.position.count) / 3;
      const instances = object instanceof THREE.InstancedMesh ? object.count : 1;
      let path = object.name || object.type;
      for (let p = object.parent; p && p !== this.scene; p = p.parent) if (p.name) path = `${p.name}/${path}`;
      rows.push({ name: path, triangles: Math.round(tris * instances), instances });
    });
    return rows.sort((a, b) => b.triangles - a.triangles);
  }

  private publishDiagnostics(): void {
    if (!QA_ENABLED) return;
    const info = this.renderer.info;
    window.__THREE_GAME_DIAGNOSTICS__ = {
      frame: this.frame,
      elapsed: this.elapsed,
      score: this.run.score,
      targetScore: this.run.total,
      complete: this.state === 'results',
      player: {
        position: {
          x: this.sleigh.position.x,
          y: this.sleigh.position.y,
          z: this.sleigh.position.z,
        },
        speed: this.sleigh.speed,
      },
      renderer: {
        calls: info.render.calls,
        triangles: info.render.triangles,
        geometries: info.memory.geometries,
        textures: info.memory.textures,
      },
      canvas: {
        clientWidth: this.canvas.clientWidth,
        clientHeight: this.canvas.clientHeight,
        width: this.canvas.width,
        height: this.canvas.height,
        dpr: Math.min(window.devicePixelRatio || 1, this.tuning.maxDpr),
      },
    };
  }

  private getElement(selector: string): HTMLElement {
    const element = document.querySelector<HTMLElement>(selector);
    if (!element) throw new Error(`Missing element: ${selector}`);
    return element;
  }
}
