import * as THREE from 'three';
import type { RiggedModel } from '../world/PropKit';

/**
 * A park yeti: one rigged, animated `yeti.glb` (a SkinnedMesh, not
 * instanced) that walks a slow loop around a clearing in a park. Several
 * walk the map (StreetDressing clones the rig per yeti). Bumping one with
 * the sleigh is harmless: it hops and spins round, then walks on.
 *
 * Source facts (measured): faces +Z, feet at y = 0, 2.4 m tall; the
 * Meshy Auto-Rig `walk` clip is in place (hips drift < 2 cm) with a 1.0 s
 * cycle, so the entity moves the root along the path and the clip only
 * animates the limbs.
 *
 * Cost control: the mixer only runs, and the mesh only draws, while the
 * sleigh is within {@link YetiOptions.viewDistance}; beyond that the yeti
 * is hidden and frozen (it is a few pixels and fogged out there anyway).
 * Only the yetis near the sleigh animate (a few at most).
 *
 * The same entity walks the Old Market Square mall Santa (another rig with
 * a walk clip; see {@link YetiOptions.stride}).
 *
 * Strolling: {@link Yeti.stroll} switches a yeti from its loop to pacing a
 * straight stretch of sidewalk back and forth (the street wanderers, which
 * StreetDressing moves to new sidewalks near the sleigh as it drives on).
 */

/** A straight stretch a strolling yeti paces back and forth (m). */
export interface YetiStroll {
  ax: number;
  az: number;
  bx: number;
  bz: number;
}

/** A closed circular walking path on the ground. */
export interface YetiPath {
  /** Loop centre (m). */
  x: number;
  z: number;
  /** Loop radius (m). */
  radius: number;
  /** Starting angle on the loop (rad). */
  phase: number;
}

/** Tunables (defaults below). */
export interface YetiOptions {
  /** Uniform scale over the 2.4 m source (1.2 → a 2.9 m cartoon yeti). */
  scale: number;
  /** Sleigh distance (m) beyond which the yeti hides and its mixer pauses. */
  viewDistance: number;
  /**
   * Ground distance (m) one walk cycle covers at scale 1 (default: the
   * yeti's {@link STRIDE_PER_CYCLE}). Other rigs on this entity (the mall
   * Santa) pass their own so the feet stay planted.
   */
  stride?: number;
}

/**
 * Ground distance (m) one walk cycle covers at scale 1: two strides of a
 * 2.4 m biped with ~1 m legs. Matching it to the clip keeps feet planted.
 */
const STRIDE_PER_CYCLE = 1.45;

/**
 * Defaults. 180 m view distance: past ~1.5 blocks the 3 m yeti is a few
 * pixels tall, not worth its 10k skinned tris in three render passes.
 */
export const DEFAULT_YETI_OPTIONS: YetiOptions = { scale: 1.2, viewDistance: 180 };

/** Collision radius (m) of a walking yeti at scale 1.2. */
const YETI_RADIUS = 0.9;
/** Bump reaction: duration (s), spin (rad), hop height (m). */
const BUMP_SECONDS = 1.1;
const BUMP_SPIN = Math.PI * 2;
const BUMP_HOP = 0.7;

export class Yeti {
  /** Root to add to the scene (positioned and turned along the path). */
  readonly object = new THREE.Group();
  private readonly mixer: THREE.AnimationMixer;
  private readonly speed: number;
  private angle: number;
  /** Seconds left in a bump reaction (0 = walking). */
  private bumpTime = 0;
  private bumpDirection = 1;
  /** Sidewalk stretch being paced (null: walking the loop), distance along it (m) and direction (±1). */
  private line: YetiStroll | null = null;
  private lineLength = 0;
  private along = 0;
  private heading = 1;

  /**
   * @param model - Loaded rigged yeti; the entity takes ownership of its scene.
   * @param path - Loop to walk (angle increasing from +X toward +Z: clockwise seen from above, north up).
   * @param options - Scale and view distance.
   */
  constructor(model: RiggedModel, private readonly path: YetiPath, private readonly options: YetiOptions = DEFAULT_YETI_OPTIONS) {
    this.object.name = 'Yeti';
    this.object.add(model.scene);
    this.object.scale.setScalar(options.scale);
    model.scene.traverse((child) => {
      if (child instanceof THREE.Mesh) {
        child.castShadow = true;
        child.receiveShadow = true;
        // Skinned bounds follow the bind pose; the walk never leaves it far,
        // but culling must not clip a raised arm at the screen edge.
        child.frustumCulled = false;
      }
    });
    this.mixer = new THREE.AnimationMixer(model.scene);
    const walk = model.animations.find((clip) => clip.name === 'walk') ?? model.animations[0];
    const cycle = walk ? walk.duration : 1;
    if (walk) this.mixer.clipAction(walk).play();
    this.speed = ((options.stride ?? STRIDE_PER_CYCLE) * options.scale) / Math.max(cycle, 1e-3);
    this.angle = path.phase;
    this.place();
  }

  /**
   * Advances the walk and hides/pauses the yeti when the sleigh is far.
   *
   * @param delta - Frame time (s); 0 freezes the pose (reduced motion).
   * @param viewerX - Sleigh position x (m).
   * @param viewerZ - Sleigh position z (m).
   */
  update(delta: number, viewerX: number, viewerZ: number): void {
    const homeX = this.line ? this.object.position.x : this.path.x;
    const homeZ = this.line ? this.object.position.z : this.path.z;
    const near = Math.hypot(viewerX - homeX, viewerZ - homeZ) < this.options.viewDistance;
    this.object.visible = near;
    if (!near || delta <= 0) return;
    if (this.bumpTime > 0) {
      // Startled: stop walking, hop and spin once round.
      this.bumpTime = Math.max(0, this.bumpTime - delta);
      this.place();
      const t = 1 - this.bumpTime / BUMP_SECONDS;
      this.object.position.y = BUMP_HOP * Math.sin(Math.PI * Math.min(1, t * 1.6));
      this.object.rotation.y += this.bumpDirection * BUMP_SPIN * (1 - Math.cos(Math.PI * t)) * 0.5;
      this.mixer.update(delta * 2.5); // flailing legs
      return;
    }
    if (this.line) {
      // Pace the stretch; turn round at either end.
      this.along += this.heading * this.speed * delta;
      if (this.along >= this.lineLength || this.along <= 0) {
        this.along = Math.min(this.lineLength, Math.max(0, this.along));
        this.heading = -this.heading;
      }
    } else {
      this.angle += (this.speed / this.path.radius) * delta;
    }
    this.place();
    this.mixer.update(delta);
  }

  /**
   * Starts pacing a sidewalk stretch from a point along it (replacing the
   * loop or a previous stretch).
   *
   * @param line - The stretch (its ends must be walkable).
   * @param start - Share of the way along it to start (0..1).
   * @param heading - Initial direction: 1 toward b, -1 toward a.
   */
  stroll(line: YetiStroll, start: number, heading: 1 | -1): void {
    this.line = line;
    this.lineLength = Math.max(1e-3, Math.hypot(line.bx - line.ax, line.bz - line.az));
    this.along = Math.min(1, Math.max(0, start)) * this.lineLength;
    this.heading = heading;
    this.bumpTime = 0;
    this.place();
  }

  /** Current ground position x/z (m). */
  get x(): number {
    return this.object.position.x;
  }

  get z(): number {
    return this.object.position.z;
  }

  /**
   * Tests a collision sphere against the yeti; a hit startles it (hop and spin).
   *
   * @param x - Sphere centre x (m).
   * @param z - Sphere centre z (m).
   * @param bottom - Height of the sphere's lowest point (m).
   * @param radius - Sphere radius (m).
   * @returns True on a new bump.
   */
  collide(x: number, z: number, bottom: number, radius: number): boolean {
    if (!this.object.visible || this.bumpTime > 0 || bottom > 2.4 * this.options.scale) return false;
    const reach = radius + YETI_RADIUS * (this.options.scale / 1.2);
    const dx = x - this.object.position.x;
    const dz = z - this.object.position.z;
    if (dx * dx + dz * dz > reach * reach) return false;
    this.bumpTime = BUMP_SECONDS;
    this.bumpDirection = (dx * Math.cos(this.angle) + dz * Math.sin(this.angle)) >= 0 ? 1 : -1;
    return true;
  }

  /** Clears any bump reaction (new shift). */
  reset(): void {
    this.bumpTime = 0;
    this.place();
  }

  /** Stops the animation; geometry and materials are freed with the scene graph. */
  dispose(): void {
    this.mixer.stopAllAction();
    this.mixer.uncacheRoot(this.mixer.getRoot());
  }

  /** Puts the yeti on its stretch or loop, facing the way it walks. */
  private place(): void {
    if (this.line) {
      const { ax, az, bx, bz } = this.line;
      const s = this.along / this.lineLength;
      this.object.position.set(ax + (bx - ax) * s, 0, az + (bz - az) * s);
      this.object.rotation.y = Math.atan2((bx - ax) * this.heading, (bz - az) * this.heading);
      return;
    }
    const { x, z, radius } = this.path;
    this.object.position.set(x + Math.cos(this.angle) * radius, 0, z + Math.sin(this.angle) * radius);
    // Tangent of increasing angle: d/dθ (cos θ, sin θ) = (-sin θ, cos θ);
    // model +Z faces (sin yaw, cos yaw), so yaw = atan2(-sin θ, cos θ).
    this.object.rotation.y = Math.atan2(-Math.sin(this.angle), Math.cos(this.angle));
  }
}
