import * as THREE from 'three';

/**
 * Named, live-tunable constants for the sleigh's arcade driving model.
 *
 * All speeds are in m/s, accelerations in m/s², rates in 1/s unless noted.
 * The values are deliberately exposed so the lead can wire them to a debug
 * panel and tune feel at runtime (mutate `Sleigh.tuning` directly).
 */
export interface SleighTuning {
  /** Top forward speed (m/s). 21 m/s ≈ 75 km/h. */
  maxSpeed: number;
  /** Forward acceleration under full throttle (m/s²). maxSpeed / accel = 0→max time. */
  acceleration: number;
  /** Deceleration when throttle opposes current motion (m/s²). */
  brakeDeceleration: number;
  /** Passive deceleration with no throttle, and when above the throttle's target speed (m/s²). */
  coastDeceleration: number;
  /** Reverse acceleration under full reverse throttle (m/s²). */
  reverseAcceleration: number;
  /** Reverse top speed as a fraction of `maxSpeed`. */
  reverseSpeedFraction: number;

  /** Peak yaw rate at full steer (rad/s), before speed scaling. */
  maxYawRate: number;
  /** Speed (m/s) at which steering reaches full authority; below this it ramps in from zero. */
  steerFullAuthoritySpeed: number;
  /** Steering authority multiplier at `maxSpeed` (linearly blended from 1 at rest). */
  highSpeedSteerScale: number;

  /** Lateral grip when not drifting: exponential decay rate of sideways velocity (1/s). */
  normalGrip: number;
  /** Lateral grip while drifting (1/s). Lower = more slide; steady slip grows with yawRate / grip. */
  driftGrip: number;
  /** How fast grip blends toward its target value (1/s); drives smooth drift recovery. */
  gripBlendRate: number;
  /** Hard cap on slip angle between heading and velocity (radians). */
  maxSlipAngle: number;
  /** Minimum forward speed (m/s) to enter a drift. */
  driftEntrySpeed: number;
  /** Forward speed (m/s) below which an active drift ends (hysteresis below entry). */
  driftExitSpeed: number;
  /** Minimum |steer| needed to start a drift; also picks the drift direction. */
  driftSteerDeadzone: number;
  /** Fraction of yaw authority held in the drift direction with neutral steer (0..1). */
  driftSteerBase: number;
  /** Extra (or removed) yaw authority from steering with/against the drift (0..1). */
  driftSteerRange: number;
  /** Yaw rate multiplier while drifting, so powerslides turn tighter. */
  driftYawMultiplier: number;
  /** Top speed while drifting, as a fraction of `maxSpeed`; excess bleeds off at `coastDeceleration`. */
  driftTopSpeedFraction: number;

  /** Upward velocity applied on jump (m/s). Airtime = 2 * impulse / gravity. */
  jumpImpulse: number;
  /** Gravity magnitude (m/s², applied downward). */
  gravity: number;

  /** Landing squash duration (s). */
  squashDuration: number;
  /** Squash amount per m/s of landing impact speed. */
  squashPerImpactSpeed: number;
  /** Max squash amount (fraction of height removed at the squash peak). */
  maxSquash: number;

  /** Visual body roll per rad/s of yaw rate at max speed (radians). */
  leanPerYawRate: number;
  /** Max visual body roll (radians). */
  maxLean: number;
  /** Smoothing rate for visual roll (1/s). */
  leanSmoothing: number;

  /** Largest simulation step accepted (s); bigger frame deltas are clamped (tab switches, hitches). */
  maxStep: number;
}

/** Default tuning hitting the M1 feel targets (see TECH.md / M1 brief). */
export const DEFAULT_SLEIGH_TUNING: SleighTuning = {
  maxSpeed: 21,
  acceleration: 6, // 21 / 6 = 3.5 s from rest to top speed
  brakeDeceleration: 18,
  coastDeceleration: 4,
  reverseAcceleration: 5,
  reverseSpeedFraction: 0.3,

  maxYawRate: 2.0,
  steerFullAuthoritySpeed: 5,
  highSpeedSteerScale: 0.75,

  normalGrip: 18, // full steer at top speed: ~5.5° slip (measured)
  driftGrip: 5.5, // measured steady slip: ~23° steering into drift, ~13° neutral, ~4° counter-steer
  gripBlendRate: 5,
  maxSlipAngle: THREE.MathUtils.degToRad(25),
  driftEntrySpeed: 6,
  driftExitSpeed: 4.5,
  driftSteerDeadzone: 0.2,
  driftSteerBase: 0.6,
  driftSteerRange: 0.4,
  driftYawMultiplier: 1.2,
  driftTopSpeedFraction: 0.88, // drifting at top speed bleeds to ~18.5 m/s over ~0.6 s

  jumpImpulse: 7,
  gravity: 22,

  squashDuration: 0.28,
  squashPerImpactSpeed: 0.03,
  maxSquash: 0.25,

  leanPerYawRate: 0.08,
  maxLean: 0.14,
  leanSmoothing: 8,

  maxStep: 0.1,
};

/** Per-frame driving input, already mapped from devices by the caller. */
export interface DriveIntent {
  /** -1..1, positive = forward. */
  throttle: number;
  /** -1..1, positive = right. */
  steer: number;
  /** Handbrake-style drift held. */
  drift: boolean;
  /** Rising-edge jump request; the caller debounces. */
  jump: boolean;
}

/** Below this horizontal speed (m/s) the sleigh is treated as stationary for rescaling math. */
const SPEED_EPSILON = 1e-4;

/** Move `value` toward `target` by at most `maxDelta`, never overshooting. */
function approach(value: number, target: number, maxDelta: number): number {
  if (value < target) return Math.min(value + maxDelta, target);
  return Math.max(value - maxDelta, target);
}

/** Hermite smoothstep of `x` across [edge0, edge1]. */
function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = THREE.MathUtils.clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * The player's sleigh: arcade kinematic vehicle plus its procedural model.
 *
 * Physics is a custom kinematic model on flat ground (y = 0): heading, a
 * world-space horizontal velocity that is re-decomposed into forward/lateral
 * components each step, and a vertical velocity for jumps. Lateral grip is an
 * exponential decay on sideways velocity; drift lowers it so the velocity lags
 * the heading and the sleigh slides.
 *
 * Conventions: forward is -Z, heading 0 points north (-Z) and increases
 * clockwise seen from above, so forward = (sin h, 0, -cos h) and
 * `group.rotation.y = -heading`.
 */
export class Sleigh {
  /** Model root; forward is -Z; origin at ground contact. Position/yaw are driven by `update`. */
  readonly group = new THREE.Group();

  /** Live-tunable constants. Mutate fields directly to tune at runtime. */
  readonly tuning: SleighTuning;

  /** Visual child of `group` that receives squash/stretch and lean without touching the root transform. */
  private readonly model = new THREE.Group();
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];

  // --- Simulation state ---
  private posX = 0;
  private posY = 0;
  private posZ = 0;
  private headingRad = 0;
  /** World-space horizontal velocity (m/s). */
  private velX = 0;
  private velZ = 0;
  /** Vertical velocity (m/s), positive up. */
  private velY = 0;
  private grounded = true;
  private drifting = false;
  /** Drift direction locked at entry: +1 right, -1 left. */
  private driftDirection = 1;
  /** Current lateral grip (1/s), blended toward normal/drift targets. */
  private grip: number;
  /** Yaw rate applied last step (rad/s); feeds visual lean. */
  private yawRate = 0;

  // --- Visual feedback state ---
  /** Seconds since landing; >= squashDuration means no squash active. */
  private squashTime = Number.POSITIVE_INFINITY;
  private squashAmount = 0;
  private lean = 0;

  /**
   * @param tuning Optional overrides merged over {@link DEFAULT_SLEIGH_TUNING}.
   */
  constructor(tuning: Partial<SleighTuning> = {}) {
    this.tuning = { ...DEFAULT_SLEIGH_TUNING, ...tuning };
    this.grip = this.tuning.normalGrip;
    this.group.name = 'Sleigh';
    this.model.name = 'SleighModel';
    this.group.add(this.model);
    this.buildModel();
    this.syncTransform();
  }

  /** Horizontal speed, m/s. */
  get speed(): number {
    return Math.hypot(this.velX, this.velZ);
  }

  /** True while a powerslide is active. */
  get isDrifting(): boolean {
    return this.drifting;
  }

  /** True while off the ground (jump or ramp lift). */
  get isAirborne(): boolean {
    return !this.grounded;
  }

  /** Radians; 0 = -Z (north); clockwise positive (seen from above). */
  get heading(): number {
    return this.headingRad;
  }

  /** Teleport to (x, 0, z) facing `heading`, clearing all motion and feedback state. */
  reset(x: number, z: number, heading = 0): void {
    this.posX = x;
    this.posY = 0;
    this.posZ = z;
    this.headingRad = heading;
    this.velX = 0;
    this.velY = 0;
    this.velZ = 0;
    this.grounded = true;
    this.drifting = false;
    this.driftDirection = 1;
    this.grip = this.tuning.normalGrip;
    this.yawRate = 0;
    this.squashTime = Number.POSITIVE_INFINITY;
    this.squashAmount = 0;
    this.lean = 0;
    this.syncTransform();
  }

  /** Add vertical velocity directly (ramp pads call this while grounded). Positive values launch the sleigh. */
  applyLift(verticalVelocity: number): void {
    this.velY += verticalVelocity;
    if (this.velY > 0) this.grounded = false;
  }

  /** Advance the simulation by `deltaSeconds` using `intent`, then sync the model transform. */
  update(deltaSeconds: number, intent: DriveIntent): void {
    const t = this.tuning;
    const dt = Math.min(Math.max(deltaSeconds, 0), t.maxStep);
    if (dt === 0) return;

    // Stage 1: jump. Only from the ground; the caller handles rising-edge debouncing.
    if (intent.jump && this.grounded) {
      this.velY = t.jumpImpulse;
      this.grounded = false;
    }

    // Stage 2: ground handling. Airborne = no throttle/steer/grip; momentum and drift state are preserved.
    if (this.grounded) {
      this.updateGroundHandling(dt, intent);
    } else {
      this.yawRate = 0;
    }

    // Stage 3: integrate position.
    this.posX += this.velX * dt;
    this.posZ += this.velZ * dt;
    if (!this.grounded) {
      this.velY -= t.gravity * dt;
      this.posY += this.velY * dt;
      if (this.posY <= 0) this.land();
    }

    // Stage 4: visual feedback (squash, lean) and transform sync.
    this.updateVisuals(dt);
    this.syncTransform();
  }

  /** Release all GPU resources owned by the model and detach it from its parent. */
  dispose(): void {
    this.group.removeFromParent();
    for (const geometry of this.geometries) geometry.dispose();
    for (const material of this.materials) material.dispose();
    this.geometries.length = 0;
    this.materials.length = 0;
  }

  /**
   * Throttle, drift, grip and steering for one grounded step.
   *
   * Velocity is decomposed into forward/lateral in the *current* heading,
   * modified, recomposed in that same heading, and only then is the heading
   * rotated. That ordering is what makes the velocity lag the nose: next
   * step the rotated heading sees part of the old forward velocity as
   * lateral, which grip then bleeds off (fast normally, slowly when drifting).
   */
  private updateGroundHandling(dt: number, intent: DriveIntent): void {
    const t = this.tuning;
    const throttle = THREE.MathUtils.clamp(intent.throttle, -1, 1);
    const steer = THREE.MathUtils.clamp(intent.steer, -1, 1);

    const sinH = Math.sin(this.headingRad);
    const cosH = Math.cos(this.headingRad);
    // Forward = (sin h, -cos h), right = (cos h, sin h) in world XZ.
    let vF = this.velX * sinH - this.velZ * cosH;
    let vL = this.velX * cosH + this.velZ * sinH;

    // Drift state machine: enter on held drift + steer above entry speed; leave on release or when too slow.
    if (this.drifting) {
      if (!intent.drift || vF < t.driftExitSpeed) this.drifting = false;
    } else if (intent.drift && Math.abs(steer) >= t.driftSteerDeadzone && vF >= t.driftEntrySpeed) {
      this.drifting = true;
      this.driftDirection = Math.sign(steer);
    }

    // Longitudinal: pick a target speed from throttle, then approach it at the rate that fits the situation.
    let targetSpeed = 0;
    let rate = t.coastDeceleration;
    if (throttle > 0) {
      targetSpeed = t.maxSpeed * throttle;
      if (this.drifting) targetSpeed = Math.min(targetSpeed, t.maxSpeed * t.driftTopSpeedFraction);
      if (vF < 0) rate = t.brakeDeceleration;
      else if (vF < targetSpeed) rate = t.acceleration;
    } else if (throttle < 0) {
      targetSpeed = -t.maxSpeed * t.reverseSpeedFraction * -throttle;
      if (vF > 0) rate = t.brakeDeceleration;
      else if (vF > targetSpeed) rate = t.reverseAcceleration;
    }
    // Throttle acts on total horizontal speed (signed by travel direction), not just vF, so a
    // slide's lateral component can't push the sleigh past maxSpeed.
    const speedNow = Math.hypot(vF, vL);
    const signedSpeed = vF < 0 ? -speedNow : speedNow;
    const newSpeed = approach(signedSpeed, targetSpeed, rate * dt);
    if (speedNow < SPEED_EPSILON || Math.sign(newSpeed) !== Math.sign(signedSpeed)) {
      // Starting from rest or braking through zero: restart cleanly along the nose.
      vF = newSpeed;
      vL = 0;
    } else {
      const scale = Math.abs(newSpeed) / speedNow;
      vF *= scale;
      vL *= scale;
    }

    // Lateral grip: blend toward the target grip (smooth drift recovery), then decay sideways velocity.
    const targetGrip = this.drifting ? t.driftGrip : t.normalGrip;
    this.grip += (targetGrip - this.grip) * (1 - Math.exp(-t.gripBlendRate * dt));
    const speedBefore = Math.hypot(vF, vL);
    vL *= Math.exp(-this.grip * dt);
    // Arcade choice: grip redirects velocity toward the nose rather than scrubbing it, so
    // cornering and drifting keep their speed. Drift loses speed only via driftTopSpeedFraction.
    const speedAfter = Math.hypot(vF, vL);
    if (speedAfter > SPEED_EPSILON) {
      const restore = speedBefore / speedAfter;
      vF *= restore;
      vL *= restore;
    }
    // Hard slip cap keeps powerslides from becoming spins.
    const maxLateral = Math.tan(t.maxSlipAngle) * Math.abs(vF);
    vL = THREE.MathUtils.clamp(vL, -maxLateral, maxLateral);

    this.velX = vF * sinH + vL * cosH;
    this.velZ = -vF * cosH + vL * sinH;

    // Steering. While drifting, the drift direction is locked and steer only tightens
    // (with the drift) or widens (counter-steer) the arc, Mario-Kart style.
    let steerInput = steer;
    if (this.drifting) {
      const relative = steer * this.driftDirection; // +1 = steering into the drift
      steerInput = this.driftDirection * (t.driftSteerBase + t.driftSteerRange * relative);
    }
    const absSpeed = Math.abs(vF);
    const lowSpeedFactor = smoothstep(0, t.steerFullAuthoritySpeed, absSpeed);
    const highSpeedFactor = 1 - (1 - t.highSpeedSteerScale) * Math.min(absSpeed / t.maxSpeed, 1);
    const driftFactor = this.drifting ? t.driftYawMultiplier : 1;
    // Reversing flips steering so the nose swings the way a reversing vehicle would.
    const direction = vF < 0 ? -1 : 1;
    this.yawRate = steerInput * t.maxYawRate * lowSpeedFactor * highSpeedFactor * driftFactor * direction;
    this.headingRad = THREE.MathUtils.euclideanModulo(this.headingRad + this.yawRate * dt + Math.PI, Math.PI * 2) - Math.PI;
  }

  /** Touch down: clamp to the ground and kick off a squash scaled by impact speed. */
  private land(): void {
    const impactSpeed = -this.velY;
    this.posY = 0;
    this.velY = 0;
    this.grounded = true;
    this.squashAmount = Math.min(this.tuning.maxSquash, impactSpeed * this.tuning.squashPerImpactSpeed);
    this.squashTime = 0;
  }

  /** Landing squash-and-stretch and turn lean on the inner model group. */
  private updateVisuals(dt: number): void {
    const t = this.tuning;

    let scaleY = 1;
    if (this.squashTime < t.squashDuration) {
      this.squashTime += dt;
      const progress = Math.min(this.squashTime / t.squashDuration, 1);
      // Decaying 3/4-period cosine: full squash at contact, overshoot into a small stretch, settle at 1.
      scaleY = 1 - this.squashAmount * (1 - progress) * Math.cos(progress * Math.PI * 1.5);
    }
    // Preserve volume: widen as it squashes.
    const scaleXZ = 1 / Math.sqrt(scaleY);
    this.model.scale.set(scaleXZ, scaleY, scaleXZ);

    // Lean into turns, scaled by speed. Negative roll about Z drops the right side (viewed from behind).
    const speedFactor = Math.min(this.speed / t.maxSpeed, 1);
    const targetLean = THREE.MathUtils.clamp(-this.yawRate * speedFactor * t.leanPerYawRate, -t.maxLean, t.maxLean);
    this.lean += (targetLean - this.lean) * (1 - Math.exp(-t.leanSmoothing * dt));
    this.model.rotation.z = this.lean;
  }

  /** Push simulation state into the root group's transform. */
  private syncTransform(): void {
    this.group.position.set(this.posX, this.posY, this.posZ);
    // Three.js +Y rotation is counter-clockwise from above; our heading is clockwise.
    this.group.rotation.y = -this.headingRad;
  }

  // ---------------------------------------------------------------------------
  // Procedural model (35 meshes). Built once; local -Z is forward.
  // ---------------------------------------------------------------------------

  private trackGeometry<T extends THREE.BufferGeometry>(geometry: T): T {
    this.geometries.push(geometry);
    return geometry;
  }

  private makeMaterial(params: THREE.MeshStandardMaterialParameters): THREE.MeshStandardMaterial {
    const material = new THREE.MeshStandardMaterial(params);
    this.materials.push(material);
    return material;
  }

  /** Create a shadow-casting mesh, place it, and add it to `parent`. */
  private addMesh(
    parent: THREE.Object3D,
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    x: number,
    y: number,
    z: number,
    name: string,
  ): THREE.Mesh {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = name;
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  }

  /** Thin cylinder spanning two points (build-time only; allocates). */
  private addStrap(parent: THREE.Object3D, from: THREE.Vector3, to: THREE.Vector3, radius: number, material: THREE.Material, name: string): void {
    const span = new THREE.Vector3().subVectors(to, from);
    const geometry = this.trackGeometry(new THREE.CylinderGeometry(radius, radius, span.length(), 5));
    const mid = new THREE.Vector3().addVectors(from, to).multiplyScalar(0.5);
    const mesh = this.addMesh(parent, geometry, material, mid.x, mid.y, mid.z, name);
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), span.normalize());
  }

  private buildModel(): void {
    const red = this.makeMaterial({ color: '#b3202a', roughness: 0.45, metalness: 0.1 });
    const wood = this.makeMaterial({ color: '#5a3820', roughness: 0.8 });
    const gold = this.makeMaterial({ color: '#d4a640', roughness: 0.35, metalness: 0.6 });
    const cream = this.makeMaterial({ color: '#f2e9d8', roughness: 0.9 });
    const skin = this.makeMaterial({ color: '#f1c7a5', roughness: 0.7 });
    const black = this.makeMaterial({ color: '#1c1a18', roughness: 0.6 });
    const sackCloth = this.makeMaterial({ color: '#a8875a', roughness: 0.95 });
    const fur = this.makeMaterial({ color: '#7a5232', roughness: 0.85 });
    const antlerMat = this.makeMaterial({ color: '#d8c7a3', roughness: 0.7 });
    const leather = this.makeMaterial({ color: '#3b2414', roughness: 0.7 });
    // Emissive intensity > 1 so the post-process bloom picks the nose up at night.
    const nose = this.makeMaterial({ color: '#ff2a2a', emissive: '#ff1a1a', emissiveIntensity: 3, roughness: 0.3 });

    // --- Body: tub, trim, seat back, dash, runners, posts, gift sack (14 meshes) ---
    const body = new THREE.Group();
    body.name = 'body';
    this.model.add(body);

    const runnerHalfX = 0.45;
    const runnerZ = 0.3; // runner centre along Z
    const runnerLength = 2.2;
    const runnerFrontZ = runnerZ - runnerLength / 2;
    const runnerY = 0.06;

    this.addMesh(body, this.trackGeometry(new THREE.BoxGeometry(1.1, 0.5, 1.7)), red, 0, 0.6, 0.35, 'tub');
    this.addMesh(body, this.trackGeometry(new THREE.BoxGeometry(1.14, 0.08, 1.74)), gold, 0, 0.86, 0.35, 'trim');
    this.addMesh(body, this.trackGeometry(new THREE.BoxGeometry(1.1, 0.75, 0.14)), red, 0, 0.98, 1.15, 'seatBack');
    const dash = this.addMesh(body, this.trackGeometry(new THREE.BoxGeometry(1.1, 0.12, 0.5)), red, 0, 0.88, -0.55, 'dash');
    dash.rotation.x = 0.5; // tilted up toward the front like a sleigh prow

    const runnerGeometry = this.trackGeometry(new THREE.BoxGeometry(0.06, 0.06, runnerLength));
    const curlRadius = 0.22;
    // Half torus rotated so the arc runs from the runner tip, forward, and up over the top.
    const curlGeometry = this.trackGeometry(
      new THREE.TorusGeometry(curlRadius, 0.03, 6, 12, Math.PI).rotateZ(-Math.PI / 2).rotateY(Math.PI / 2),
    );
    const postGeometry = this.trackGeometry(new THREE.BoxGeometry(0.06, 0.4, 0.06));
    for (const side of [-1, 1]) {
      const x = runnerHalfX * side;
      this.addMesh(body, runnerGeometry, gold, x, runnerY, runnerZ, 'runner');
      this.addMesh(body, curlGeometry, gold, x, runnerY + curlRadius, runnerFrontZ, 'runnerCurl');
      for (const zOffset of [-0.55, 0.55]) {
        this.addMesh(body, postGeometry, wood, x, 0.28, runnerZ + zOffset, 'post');
      }
    }

    const sack = this.addMesh(body, this.trackGeometry(new THREE.SphereGeometry(0.36, 12, 10)), sackCloth, 0.15, 1.12, 0.95, 'giftSack');
    sack.scale.set(1, 1.15, 0.9);

    // --- Santa: torso, belt, head, beard, hat, brim, pompom, arms (9 meshes) ---
    const santa = new THREE.Group();
    santa.name = 'santa';
    santa.position.set(0, 0, 0.5);
    this.model.add(santa);

    const torso = this.addMesh(santa, this.trackGeometry(new THREE.SphereGeometry(0.34, 14, 12)), red, 0, 1.15, 0, 'torso');
    torso.scale.y = 1.1;
    this.addMesh(santa, this.trackGeometry(new THREE.CylinderGeometry(0.335, 0.335, 0.08, 14)), black, 0, 1.08, 0, 'belt');
    this.addMesh(santa, this.trackGeometry(new THREE.SphereGeometry(0.19, 14, 12)), skin, 0, 1.6, 0, 'head');
    const beard = this.addMesh(santa, this.trackGeometry(new THREE.SphereGeometry(0.16, 12, 10)), cream, 0, 1.5, -0.09, 'beard');
    beard.scale.set(1, 1.1, 0.7);
    this.addMesh(santa, this.trackGeometry(new THREE.ConeGeometry(0.2, 0.42, 14)), red, 0, 1.9, 0, 'hat');
    this.addMesh(santa, this.trackGeometry(new THREE.CylinderGeometry(0.21, 0.21, 0.07, 14)), cream, 0, 1.71, 0, 'hatBrim');
    this.addMesh(santa, this.trackGeometry(new THREE.SphereGeometry(0.06, 8, 6)), cream, 0, 2.12, 0, 'pompom');
    const armGeometry = this.trackGeometry(new THREE.CapsuleGeometry(0.08, 0.32, 4, 8));
    for (const side of [-1, 1]) {
      const arm = this.addMesh(santa, armGeometry, red, 0.3 * side, 1.18, -0.18, 'arm');
      arm.rotation.x = -1.1; // reaching forward-down to hold the reins
    }

    // --- Reindeer: body, neck, head, nose, antlers, legs, tail (12 meshes) ---
    const reindeer = new THREE.Group();
    reindeer.name = 'reindeer';
    reindeer.position.set(0, 0, -2.0);
    this.model.add(reindeer);

    const deerBody = this.addMesh(reindeer, this.trackGeometry(new THREE.CapsuleGeometry(0.24, 0.75, 4, 10)), fur, 0, 0.85, 0, 'deerBody');
    deerBody.rotation.x = Math.PI / 2;
    const neck = this.addMesh(reindeer, this.trackGeometry(new THREE.CapsuleGeometry(0.11, 0.3, 4, 8)), fur, 0, 1.1, -0.45, 'neck');
    neck.rotation.x = -0.6; // top of neck tilted forward
    const deerHead = this.addMesh(reindeer, this.trackGeometry(new THREE.SphereGeometry(0.17, 12, 10)), fur, 0, 1.32, -0.62, 'deerHead');
    deerHead.scale.z = 1.3;
    const noseMesh = this.addMesh(reindeer, this.trackGeometry(new THREE.SphereGeometry(0.07, 10, 8)), nose, 0, 1.3, -0.84, 'nose');
    noseMesh.castShadow = false; // a glowing light source shouldn't cast a shadow blob
    const antlerGeometry = this.trackGeometry(new THREE.ConeGeometry(0.035, 0.38, 6));
    for (const side of [-1, 1]) {
      const antler = this.addMesh(reindeer, antlerGeometry, antlerMat, 0.09 * side, 1.56, -0.55, 'antler');
      antler.rotation.z = -0.4 * side; // splay outward
    }
    const legGeometry = this.trackGeometry(new THREE.CylinderGeometry(0.05, 0.045, 0.6, 6));
    for (const [x, z] of [[-0.13, -0.3], [0.13, -0.3], [-0.13, 0.3], [0.13, 0.3]] as const) {
      this.addMesh(reindeer, legGeometry, fur, x, 0.3, z, 'leg');
    }
    this.addMesh(reindeer, this.trackGeometry(new THREE.SphereGeometry(0.07, 8, 6)), cream, 0, 0.95, 0.47, 'tail');

    // --- Reins: Santa's hands to the reindeer's flanks (2 meshes; sleigh-local coordinates) ---
    for (const side of [-1, 1]) {
      this.addStrap(
        body,
        new THREE.Vector3(0.3 * side, 1.02, 0.12),
        new THREE.Vector3(0.2 * side, 0.92, -1.75),
        0.015,
        leather,
        'rein',
      );
    }
  }
}
