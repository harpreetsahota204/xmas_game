import * as THREE from 'three';
import type { RiggedModel } from '../world/PropKit';

/**
 * The park yeti: one rigged, animated `yeti.glb` (a SkinnedMesh, not
 * instanced) that walks a slow loop around a clearing in a downtown park.
 *
 * Source facts (measured): faces +Z, feet at y = 0, 2.4 m tall; the
 * Meshy Auto-Rig `walk` clip is in place (hips drift < 2 cm) with a 1.0 s
 * cycle, so the entity moves the root along the path and the clip only
 * animates the limbs.
 *
 * Cost control: the mixer only runs, and the mesh only draws, while the
 * sleigh is within {@link YetiOptions.viewDistance}; beyond that the yeti
 * is hidden and frozen (it is a few pixels and fogged out there anyway).
 * There is exactly one yeti, so at most one is ever at full detail.
 */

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

export class Yeti {
  /** Root to add to the scene (positioned and turned along the path). */
  readonly object = new THREE.Group();
  private readonly mixer: THREE.AnimationMixer;
  private readonly speed: number;
  private angle: number;

  /**
   * @param model - Loaded rigged yeti; the entity takes ownership of its scene.
   * @param path - Loop to walk (counter-clockwise seen from above).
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
    this.speed = (STRIDE_PER_CYCLE * options.scale) / Math.max(cycle, 1e-3);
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
    const near = Math.hypot(viewerX - this.path.x, viewerZ - this.path.z) < this.options.viewDistance;
    this.object.visible = near;
    if (!near || delta <= 0) return;
    this.angle += (this.speed / this.path.radius) * delta;
    this.place();
    this.mixer.update(delta);
  }

  /** Stops the animation; geometry and materials are freed with the scene graph. */
  dispose(): void {
    this.mixer.stopAllAction();
    this.mixer.uncacheRoot(this.mixer.getRoot());
  }

  /** Puts the yeti on the loop at the current angle, facing along it. */
  private place(): void {
    const { x, z, radius } = this.path;
    this.object.position.set(x + Math.cos(this.angle) * radius, 0, z + Math.sin(this.angle) * radius);
    // Tangent of increasing angle: d/dθ (cos θ, sin θ) = (-sin θ, cos θ);
    // model +Z faces (sin yaw, cos yaw), so yaw = atan2(-sin θ, cos θ).
    this.object.rotation.y = Math.atan2(-Math.sin(this.angle), Math.cos(this.angle));
  }
}
