import * as THREE from 'three';

/**
 * Named, live-tunable constants for {@link ChaseCamera}.
 *
 * Smoothing values are exponential rates (1/s) used as `1 - exp(-rate * dt)`,
 * so behaviour is identical at any frame rate. Higher = snappier.
 */
export interface ChaseCameraTuning {
  /** Follow distance behind the target at rest (m). */
  minDistance: number;
  /** Follow distance at `speedForFullPull` (m). */
  maxDistance: number;
  /** Camera height above the target at rest (m). */
  minHeight: number;
  /** Camera height at `speedForFullPull` (m). */
  maxHeight: number;
  /** Speed (m/s) at which distance, height and FOV reach their max values. Match the sleigh's maxSpeed. */
  speedForFullPull: number;
  /** How far ahead of the target the camera aims (m). */
  lookAhead: number;
  /** Height of the aim point above the target origin (m). */
  lookHeight: number;
  /** Vertical field of view at rest (degrees). */
  minFov: number;
  /** Vertical field of view at `speedForFullPull` (degrees). */
  maxFov: number;
  /** Smoothing rate for the follow heading (1/s); lower = lazier swing around corners and drifts. */
  headingSmoothing: number;
  /** Smoothing rate for speed-driven distance/height/FOV (1/s). */
  speedSmoothing: number;
  /** Smoothing rate for camera position toward its ideal spot (1/s); creates slight lag at speed. */
  positionSmoothing: number;
  /** Smoothing rate for the aim point (1/s). */
  lookSmoothing: number;
  /** If the camera is ever farther than this from its ideal spot (m), it snaps instead of flying (teleports, respawns). */
  snapDistance: number;
}

/** Default chase-camera tuning for the M1 sleigh (max speed ~21 m/s). */
export const DEFAULT_CHASE_CAMERA_TUNING: ChaseCameraTuning = {
  // Playtest: the rig read as a tiny ink blob at 9-13 m. Closer and lower
  // makes Santa and Rudolph the hero of the frame, like the reference art.
  minDistance: 6.5,
  maxDistance: 9,
  minHeight: 2.6,
  maxHeight: 3.4,
  speedForFullPull: 21,
  lookAhead: 4,
  lookHeight: 1.2,
  minFov: 50,
  maxFov: 58,
  headingSmoothing: 4,
  speedSmoothing: 3,
  positionSmoothing: 10,
  lookSmoothing: 12,
  snapDistance: 60,
};

/** Skip projection-matrix rebuilds for FOV changes smaller than this (degrees). */
const FOV_EPSILON = 1e-3;

/** Extra FOV (degrees) at full Santa-magic boost speed. */
const BOOST_FOV = 9;
/** Speed above the full-pull speed (m/s) over which the boost FOV ramps in (21 → 42 m/s). */
const BOOST_SPEED_RANGE = 21;

/** Peak camera displacement at full trauma, in metres. */
const SHAKE_MAX_OFFSET = 0.6;
/** Shake noise frequency (rad/s base); ~25 reads as a sharp jolt, not a sway. */
const SHAKE_FREQUENCY = 25;

/**
 * Sphere sweep used for camera occlusion: returns the 0..1 fraction along
 * from→to where a sphere of `radius` first hits the world, or null if clear.
 */
export type OcclusionTest = (from: THREE.Vector3, to: THREE.Vector3, radius: number) => number | null;

/** Camera "thickness" for occlusion sweeps (m): keeps the near plane off walls. */
const OCCLUSION_RADIUS = 0.45;
/** Extra lift of the occlusion pivot above the look height (m). */
const OCCLUSION_PIVOT_LIFT = 0.5;
/** Shortest spring arm allowed when pulled in by a wall (m). */
const MIN_ARM_LENGTH = 2.5;

// Module-scoped scratch vectors: update() runs every frame and must not allocate.
const scratchPivot = new THREE.Vector3();
const scratchIdealPosition = new THREE.Vector3();
const scratchIdealLook = new THREE.Vector3();

/** Frame-rate-independent blend factor for an exponential smoothing rate. */
function smoothingAlpha(rate: number, dt: number): number {
  return 1 - Math.exp(-rate * dt);
}

/** Shortest signed angular difference `to - from`, in (-PI, PI]. */
function angleDelta(from: number, to: number): number {
  return THREE.MathUtils.euclideanModulo(to - from + Math.PI, Math.PI * 2) - Math.PI;
}

/**
 * Third-person chase camera that trails behind and above a target.
 *
 * Uses the sleigh's heading convention: 0 = -Z (north), clockwise positive,
 * so "behind" is `(-sin h, 0, cos h)`. The camera follows a smoothed copy of
 * the heading (so drifts and hard corners swing the view gently), pulls back
 * and widens FOV with speed, and aims slightly ahead of the target. There
 * are no bounds or arena assumptions; it works at any world position.
 */
export class ChaseCamera {
  /** Live-tunable constants. Mutate fields directly to tune at runtime. */
  readonly tuning: ChaseCameraTuning;

  private readonly camera: THREE.PerspectiveCamera;
  /** FOV the camera had before we took control, restored on dispose. */
  private readonly initialFov: number;
  private readonly lookPoint = new THREE.Vector3();
  private followHeading = 0;
  /** Smoothed 0..1 speed fraction driving distance, height and FOV. */
  private speedFraction = 0;
  /** Smoothed 0..1 share of the magic-boost speed range (extra FOV). */
  private boostFraction = 0;
  private initialized = false;
  /**
   * Screen-shake "trauma" 0..1 (Squirrel Eiserloh's model): impacts add
   * trauma, it decays linearly, and shake magnitude is trauma² so small
   * bumps barely register while big hits jolt.
   */
  private trauma = 0;
  /** Time accumulator driving the shake noise. */
  private shakeTime = 0;
  /** Shake offset applied last frame; removed before smoothing so it never feeds back. */
  private readonly shakeOffset = new THREE.Vector3();
  /** World occlusion query for the spring arm (null = no occlusion handling). */
  private occlusionTest: OcclusionTest | null = null;

  /**
   * @param camera Camera to drive. Its position, orientation and FOV are owned by this rig while in use.
   * @param tuning Optional overrides merged over {@link DEFAULT_CHASE_CAMERA_TUNING}.
   */
  constructor(camera: THREE.PerspectiveCamera, tuning: Partial<ChaseCameraTuning> = {}) {
    this.camera = camera;
    this.initialFov = camera.fov;
    this.tuning = { ...DEFAULT_CHASE_CAMERA_TUNING, ...tuning };
  }

  /** Teleport behind `position` facing `heading` with no smoothing (spawn, reset, respawn). */
  snapTo(position: THREE.Vector3, heading: number): void {
    this.followHeading = heading;
    this.speedFraction = 0;
    this.boostFraction = 0;
    this.trauma = 0;
    this.shakeOffset.set(0, 0, 0);
    this.computeIdeal(position, heading, scratchIdealPosition, scratchIdealLook);
    this.camera.position.copy(scratchIdealPosition);
    this.lookPoint.copy(scratchIdealLook);
    this.camera.lookAt(this.lookPoint);
    this.setFov(this.tuning.minFov);
    this.initialized = true;
  }

  /**
   * Advance the camera toward its ideal chase pose.
   *
   * @param deltaSeconds Frame time (s).
   * @param targetPosition Target origin (sleigh ground contact), world space.
   * @param targetHeading Target heading (rad, 0 = -Z, clockwise positive).
   * @param speed Target horizontal speed (m/s).
   */
  update(deltaSeconds: number, targetPosition: THREE.Vector3, targetHeading: number, speed: number): void {
    if (!this.initialized) {
      this.snapTo(targetPosition, targetHeading);
      return;
    }
    const t = this.tuning;
    const dt = Math.max(deltaSeconds, 0);

    // Stage 0: take last frame's shake back out, so smoothing sees the true pose.
    this.camera.position.sub(this.shakeOffset);

    // Stage 1: smooth the inputs that shape the ideal pose (heading wraps, so blend the shortest way round).
    this.followHeading += angleDelta(this.followHeading, targetHeading) * smoothingAlpha(t.headingSmoothing, dt);
    const targetFraction = THREE.MathUtils.clamp(Math.abs(speed) / t.speedForFullPull, 0, 1);
    this.speedFraction += (targetFraction - this.speedFraction) * smoothingAlpha(t.speedSmoothing, dt);

    // Stage 2: ideal pose from the smoothed inputs.
    this.computeIdeal(targetPosition, this.followHeading, scratchIdealPosition, scratchIdealLook);

    // Stage 3: chase the ideal pose, or snap if it jumped far away (teleport).
    if (this.camera.position.distanceToSquared(scratchIdealPosition) > t.snapDistance * t.snapDistance) {
      this.camera.position.copy(scratchIdealPosition);
      this.lookPoint.copy(scratchIdealLook);
    } else {
      this.camera.position.lerp(scratchIdealPosition, smoothingAlpha(t.positionSmoothing, dt));
      this.lookPoint.lerp(scratchIdealLook, smoothingAlpha(t.lookSmoothing, dt));
    }

    // Stage 3b: spring-arm occlusion. If a building sits between the target
    // and the camera, pull the camera in front of it immediately (a hard
    // clamp on the smoothed position); once clear, the Stage 3 lerp eases it
    // back out, so pull-in is instant and release is smooth.
    this.resolveOcclusion(targetPosition);
    this.camera.lookAt(this.lookPoint);

    // Stage 4: FOV kick with speed, plus a boost widening above ground top
    // speed (magic flight) so the extra speed is felt, not just read.
    const boost = THREE.MathUtils.clamp((Math.abs(speed) - t.speedForFullPull) / BOOST_SPEED_RANGE, 0, 1);
    this.boostFraction += (boost - this.boostFraction) * smoothingAlpha(t.speedSmoothing, dt);
    this.setFov(THREE.MathUtils.lerp(t.minFov, t.maxFov, this.speedFraction) + BOOST_FOV * this.boostFraction);

    // Stage 5: impact shake, layered on after aiming so the jolt reads as
    // the camera being knocked, not the target moving.
    this.applyShake(dt);
  }

  /**
   * Installs the world occlusion test used by the spring arm. Kept as a
   * callback so the camera stays physics-agnostic (the Game passes a Rapier
   * sphere sweep).
   *
   * @param test - Sweeps a sphere of `radius` from `from` to `to`; returns
   *   the 0..1 fraction of the path where it first hits, or null if clear.
   */
  setOcclusionTest(test: OcclusionTest | null): void {
    this.occlusionTest = test;
  }

  /** Pulls the camera in front of anything blocking its view of the target. */
  private resolveOcclusion(target: THREE.Vector3): void {
    if (!this.occlusionTest) return;
    // Pivot: just above the sleigh, the point the camera must always see.
    scratchPivot.set(target.x, target.y + this.tuning.lookHeight + OCCLUSION_PIVOT_LIFT, target.z);
    const fraction = this.occlusionTest(scratchPivot, this.camera.position, OCCLUSION_RADIUS);
    if (fraction === null) return;
    // Keep a minimum arm so the camera never ends up inside the rig itself.
    const distance = this.camera.position.distanceTo(scratchPivot);
    const safeFraction = Math.max(fraction, Math.min(1, MIN_ARM_LENGTH / Math.max(distance, 1e-3)));
    this.camera.position.sub(scratchPivot).multiplyScalar(safeFraction).add(scratchPivot);
  }

  /**
   * Adds impact shake.
   *
   * @param amount - Trauma to add, 0..1 (a 20 m/s wall hit ≈ 0.6).
   */
  addTrauma(amount: number): void {
    this.trauma = THREE.MathUtils.clamp(this.trauma + amount, 0, 1);
  }

  /** Decays trauma and writes this frame's shake offset onto the camera. */
  private applyShake(dt: number): void {
    // Trauma drains fully in ~0.7 s.
    this.trauma = Math.max(0, this.trauma - dt * 1.4);
    if (this.trauma <= 0) {
      this.shakeOffset.set(0, 0, 0);
      return;
    }
    this.shakeTime += dt;
    const magnitude = this.trauma * this.trauma * SHAKE_MAX_OFFSET;
    const time = this.shakeTime * SHAKE_FREQUENCY;
    // Incommensurate sine sums: smooth, non-repeating, allocation-free noise.
    this.shakeOffset.set(
      (Math.sin(time * 1.0) + Math.sin(time * 2.3 + 1.7)) * 0.5 * magnitude,
      (Math.sin(time * 1.3 + 0.4) + Math.sin(time * 2.9 + 2.1)) * 0.5 * magnitude,
      (Math.sin(time * 1.1 + 3.1) + Math.sin(time * 2.6 + 0.9)) * 0.5 * magnitude,
    );
    this.camera.position.add(this.shakeOffset);
  }

  /** Restore the camera's original FOV. The rig holds no GPU resources. */
  dispose(): void {
    this.setFov(this.initialFov);
    this.initialized = false;
  }

  /** Write the ideal camera position and aim point for a target pose into the out vectors. */
  private computeIdeal(target: THREE.Vector3, heading: number, outPosition: THREE.Vector3, outLook: THREE.Vector3): void {
    const t = this.tuning;
    const forwardX = Math.sin(heading);
    const forwardZ = -Math.cos(heading);
    const distance = THREE.MathUtils.lerp(t.minDistance, t.maxDistance, this.speedFraction);
    const height = THREE.MathUtils.lerp(t.minHeight, t.maxHeight, this.speedFraction);
    outPosition.set(target.x - forwardX * distance, target.y + height, target.z - forwardZ * distance);
    outLook.set(target.x + forwardX * t.lookAhead, target.y + t.lookHeight, target.z + forwardZ * t.lookAhead);
  }

  private setFov(fov: number): void {
    if (Math.abs(this.camera.fov - fov) < FOV_EPSILON) return;
    this.camera.fov = fov;
    this.camera.updateProjectionMatrix();
  }
}
