import * as THREE from 'three';
import { InputController } from '../core/InputController';
import { Loop } from '../core/Loop';
import { createRenderer, resizeRenderer } from '../core/Renderer';
import { DEFAULT_SLEIGH_TUNING, Sleigh, type DriveIntent } from '../entities/Sleigh';
import type { SleighModels } from '../entities/SleighModels';
import { CartoonNoirPipeline } from '../render/CartoonNoirPipeline';
import { toonifyScene } from '../render/ToonMaterials';
import { ChaseCamera } from '../systems/ChaseCamera';
import { DebugTools, type DebugTuning } from '../systems/DebugTools';
import { Hud } from '../systems/Hud';
import type { PhysicsWorld } from '../systems/PhysicsWorld';
import { SoundEffects } from '../systems/SoundEffects';
import { StuntTracker } from '../systems/StuntTracker';
import { disposeObject3D } from '../utils/dispose';
import { createSeededRandom } from '../utils/random';
import type { GameMap } from '../world/MapData';
import type { PropKit } from '../world/PropKit';
import { Snowfall } from '../world/Snowfall';
import { StreetDressing } from '../world/StreetDressing';
import { buildWorld, type WorldBuild } from '../world/WorldBuilder';

/**
 * Twilight haze, colour-matched to the sky horizon (WorldBuilder's dome) so
 * distant blocks dissolve into the sky like a painted backdrop.
 */
const FOG_COLOR = 0x45597c;
const FOG_NEAR = 120;
const FOG_FAR = 650;

/** Warm lantern riding with the sleigh (colour, candela, reach in metres). */
const SLEIGH_GLOW_COLOR = 0xffd9a0;
const SLEIGH_GLOW_INTENSITY = 12;
const SLEIGH_GLOW_DISTANCE = 24;

/** Offset of the moon light from the sleigh, keeping its shadow camera local. */
const MOON_OFFSET = new THREE.Vector3(60, 90, 40);

/** Wall normals steeper than this (|n.y|) are roofs/floors, not walls to bounce off. */
const MAX_WALL_NORMAL_Y = 0.7;
/** Minimum seconds between announcements (stunt or bounce popup + sound). */
const ANNOUNCE_COOLDOWN_SECONDS = 2;
/** Wall impacts below this speed (m/s) thud quietly with no popup. */
const BOUNCE_ANNOUNCE_SPEED = 9;
/** Camera trauma per m/s of impact speed (a 25 m/s hit ≈ full shake). */
const TRAUMA_PER_IMPACT_SPEED = 1 / 25;

/**
 * Game shell: driving playground with the physics pass.
 *
 * Owns the scene, the update order, and the integration of the world
 * (WorldBuilder), the articulated vehicle (Sleigh), static-world collision
 * (PhysicsWorld, Rapier), stunt meters (StuntTracker), the chase camera,
 * the input adapter (InputController → DriveIntent), the HUD, snowfall, and
 * the deterministic test hooks the QA tooling relies on.
 *
 * Still a free-driving playground: no clock, scoring, or failure state —
 * those arrive in M2 per TECH.md. The update order each frame is fixed:
 * input intent → vehicle → wall collisions → ramp pads → stunts → physics
 * step → moon-light follow → camera → snow → HUD → diagnostics → render.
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
  /** Elapsed time (s) before which no new popup/sound is announced. */
  private nextAnnounceAt = 0;
  // Mutable: the seed() test hook rebuilds snowfall from a fresh seed.
  private snow: Snowfall;
  private readonly world: WorldBuild;
  /** Festive street props, strung lights and lamp light pools. */
  private readonly dressing: StreetDressing;
  private readonly loop = new Loop(
    (delta, elapsed) => this.update(delta, elapsed),
    () => this.render(),
  );

  private readonly tuning: DebugTuning = { exposure: 1.1, maxDpr: 2 };
  private readonly debugTools: DebugTools;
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
  private complete = false;
  private pausedForScreenshot = false;
  private reducedMotion = false;
  // ALL gameplay randomness flows through this seeded generator (never
  // Math.random) so the seed() test hook keeps baselines reproducible.
  private rng = createSeededRandom(1);

  /**
   * @param canvas - The game canvas.
   * @param map - Processed OSM slice.
   * @param physics - Initialised static-world physics (Rapier); the Game
   *   registers the building colliders and owns stepping it.
   * @param models - Loaded hero models for the rig; the Sleigh takes ownership.
   * @param props - Loaded street-prop kit; the StreetDressing takes ownership.
   */
  constructor(
    private readonly canvas: HTMLCanvasElement,
    map: GameMap,
    private readonly physics: PhysicsWorld,
    models: SleighModels,
    props: PropKit,
  ) {
    this.sleigh = new Sleigh(DEFAULT_SLEIGH_TUNING, models);
    this.renderer = createRenderer(canvas);
    this.renderer.toneMappingExposure = this.tuning.exposure;
    // Cartoon-noir frame: colour pass → normal/depth prepass → ink + grade.
    this.pipeline = new CartoonNoirPipeline(this.renderer, this.scene, this.camera);
    this.renderer.info.autoReset = false; // reset per frame in render()

    const stick = this.getElement('#touch-stick');
    const knob = this.getElement('#touch-knob');
    const driftButton = this.getElement('#dash-button');
    this.input = new InputController(stick, knob, driftButton);

    this.debugTools = new DebugTools(this.tuning, () => {
      this.renderer.toneMappingExposure = this.tuning.exposure;
      this.resize(true);
    });

    // World: static Winnipeg geometry + lights + ramp pads.
    this.world = buildWorld(map);
    this.scene.add(this.world.group);
    this.scene.add(this.world.moonLight.target); // target must be in the graph to follow
    this.scene.fog = new THREE.Fog(FOG_COLOR, FOG_NEAR, FOG_FAR);
    this.spawn = map.meta.spawn;
    this.spawnHeading = map.meta.spawnHeading;

    // Street dressing: lamps, strung lights, drifts, park trees, set pieces.
    // Built before toonifyScene so its standard materials get cel-shaded.
    this.dressing = new StreetDressing(map, props);
    this.scene.add(this.dressing.group);

    // Collision: buildings become one static Rapier trimesh built from the
    // exact rendered geometry.
    this.physics.addStaticMesh(this.world.buildingGeometry);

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

    this.resize(true);
    this.updateHud();
    this.installTestHooks();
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
    disposeObject3D(this.world.group);
    this.dressing.dispose();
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
    this.elapsed += delta;

    this.resize(false);

    // Fixed update order (see class doc).
    const intent = this.readIntent();
    this.sleigh.update(delta, intent);
    this.input.endFrame();

    this.resolveWallCollisions();
    this.updateRampPads();

    this.stunts.update(delta, {
      speed: this.sleigh.speed,
      sliding: this.sleigh.isSliding,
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
    this.updateMoonLight();
    // Near-detail LOD swaps + warm lamp lights follow the sleigh.
    this.dressing.update(this.sleigh.position);

    this.chaseCamera.update(delta, this.sleigh.position, this.sleigh.heading, this.sleigh.speed);

    // Reduced motion freezes ambience so screenshot baselines stay stable.
    const animDelta = this.reducedMotion ? 0 : delta;
    this.snow.update(animDelta, this.sleigh.position, this.elapsed);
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
      const announce = impact >= BOUNCE_ANNOUNCE_SPEED && this.elapsed >= this.nextAnnounceAt;
      this.sfx.bounce(strength, announce);
      if (announce) {
        this.hud.showBounce();
        this.nextAnnounceAt = this.elapsed + ANNOUNCE_COOLDOWN_SECONDS;
      }
    }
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
    );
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
   * Keyboard: W/S throttle, A/D steer, Space handbrake, Shift jump (tap =
   * hop, hold in the air = glide). Touch: stick drives, the button is the
   * handbrake (jump is keyboard-only for now).
   */
  private readIntent(): DriveIntent {
    const move = this.input.readMovement(this.moveVector);
    // Consume both edges every frame (no short-circuit) so a stale press on
    // the other Shift key can never fire a phantom jump later.
    const leftPressed = this.input.consumePress('ShiftLeft');
    const rightPressed = this.input.consumePress('ShiftRight');
    return {
      // The input vector's y axis is negative for forward.
      throttle: -move.y,
      steer: move.x,
      drift: this.input.isDashHeld(),
      jumpPressed: leftPressed || rightPressed,
      jumpHeld: this.input.isKeyHeld('ShiftLeft') || this.input.isKeyHeld('ShiftRight'),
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

  private installTestHooks(): void {
    // Deterministic hooks consumed by tests/visual-regression.template.ts and
    // bot playtests. Keep these real when evolving the game: silent no-op
    // hooks produce flaky screenshot baselines.
    window.__THREE_GAME_TEST_HOOKS__ = {
      seed: (value: number) => {
        this.rng = createSeededRandom(value);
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
        // M1 has no completion state; 'complete' just marks diagnostics so
        // the shared QA tooling can exercise its usual states.
        this.complete = name === 'complete';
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

  /** Restores the starting state: spawn, camera, clock, ramp cooldowns. */
  private resetRun(): void {
    this.elapsed = 0;
    this.nextAnnounceAt = 0;
    this.complete = false;
    this.sleigh.reset(this.spawn[0], this.spawn[1], this.spawnHeading);
    this.chaseCamera.snapTo(this.sleigh.position, this.sleigh.heading);
    for (const pad of this.world.ramps) pad.readyAt = 0;
    this.stunts.reset();
    this.updateHud();
  }

  private publishDiagnostics(): void {
    const info = this.renderer.info;
    window.__THREE_GAME_DIAGNOSTICS__ = {
      frame: this.frame,
      elapsed: this.elapsed,
      // M1 has no scoring; kept for the shared diagnostics contract.
      score: 0,
      targetScore: 0,
      complete: this.complete,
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
