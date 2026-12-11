import * as THREE from 'three';
import { disposeObject3D } from '../utils/dispose';
import {
  createRearPanelDecal,
  GallopingRudolph,
  RUDOLPH_LANDMARKS,
  type RudolphPose,
  SLEIGH_LANDMARKS,
  SLEIGH_SCALE,
  SeatedSanta,
  fitToRig,
  type SleighModels,
} from './SleighModels';

/**
 * Santa's rig: Rudolph (the steered "tractor") pulling a free-sliding sleigh
 * (the "trailer") through a hitch, plus the models of both (see "Models" below).
 *
 * Simulation overview (all on flat ground, no physics engine):
 *
 * - **Rudolph** is a steered point with a heading and a horizontal velocity.
 *   Throttle drives his forward speed, steering sets his yaw rate, and a
 *   moderate lateral grip bleeds his sideways velocity (hooves on packed snow).
 * - **The sleigh** is a free point with its own velocity and very low lateral
 *   grip (runners on ice). It faces the hitch at all times.
 * - **The hitch** is a rigid tongue: a distance constraint between a point just
 *   behind Rudolph and the sleigh's centre, solved position-based (PBD). Each
 *   substep predicts both positions from their velocities, projects the
 *   constraint (plus a hitch-angle limit that makes jack-knifes impossible),
 *   and re-derives the velocities from the corrected positions. Deriving
 *   velocity from position is what keeps energy from exploding: the constraint
 *   can only ever remove relative motion along the tongue, never add it.
 * - **Vertical** motion is shared by the whole rig (Santa magic: Rudolph flies
 *   with the sleigh): hops, ramp lift, and a gauge-limited glide.
 *
 * All visual effects (roll, pitch, lean, runner lift, squash, wobble, gallop,
 * glide bob) are computed after the simulation and never feed back into it.
 *
 * Models: with {@link SleighModels} the rig shows the hero GLBs (fitted and
 * posed by `SleighModels.ts`); without them (headless harness, tests) it
 * builds procedural placeholders. The hero models' character motion (Rudolph's
 * gallop, Santa's bounce and lean) is stepped at 12 fps — the 1930s "on twos"
 * cadence — while the rig itself moves smoothly every frame.
 *
 * Conventions: forward is -Z, heading 0 points north (-Z) and increases
 * clockwise seen from above, so forward = (sin h, 0, -cos h),
 * right = (cos h, 0, sin h), and an actor's `rotation.y = -heading`.
 */

// =============================================================================
// Tuning
// =============================================================================

/**
 * Named, live-tunable constants for the articulated rig.
 *
 * Units: metres, seconds, radians, m/s, m/s², and 1/s for exponential rates
 * (a rate `k` removes `1 - e^(-k·t)` of a quantity over `t` seconds).
 * Mutate {@link Sleigh.tuning} fields directly to tune at runtime.
 */
export interface SleighTuning {
  // --- Rig geometry -----------------------------------------------------------
  /** Rigid tongue length from Rudolph's hitch point to the sleigh centre (m). */
  hitchLength: number;
  /** How far behind Rudolph's centre the hitch point sits (m). */
  hitchOffset: number;
  /**
   * Fraction (0..1) of every hitch correction applied to Rudolph; the rest
   * moves the sleigh. Acts like an inverse mass ratio: higher = the sleigh
   * tugs Rudolph around more.
   */
  hitchRudolphShare: number;
  /** Largest angle (rad) the tongue may make with Rudolph's backward axis; a hard anti-jack-knife stop. */
  maxHitchAngle: number;
  /** Rudolph's ground collision sphere radius (m). */
  rudolphRadius: number;
  /** The sleigh's ground collision sphere radius (m). */
  sleighRadius: number;

  // --- Rudolph: drive -----------------------------------------------------------
  /** Top forward speed (m/s). 22 m/s ≈ 79 km/h. */
  maxSpeed: number;
  /**
   * Rudolph's forward acceleration under full throttle (m/s²). The whole rig
   * accelerates at roughly `acceleration · (1 - hitchRudolphShare)` because
   * the hitch shares Rudolph's pull with the sleigh.
   */
  acceleration: number;
  /** Deceleration when throttle opposes the current motion (m/s²). */
  brakeDeceleration: number;
  /** Passive deceleration with no throttle, or above the throttle's target speed (m/s²). */
  coastDeceleration: number;
  /** Reverse acceleration under full reverse throttle (m/s²). */
  reverseAcceleration: number;
  /** Reverse top speed (m/s); kept low because pushing a trailer is inherently unstable. */
  reverseMaxSpeed: number;

  // --- Rudolph: steering and grip -------------------------------------------------
  /** Peak yaw rate at full steer (rad/s) before speed scaling. */
  maxYawRate: number;
  /** Speed (m/s) at which steering reaches full authority; below it, authority ramps in from zero. */
  steerFullAuthoritySpeed: number;
  /** Steering authority multiplier at `maxSpeed` (linear blend from 1 at rest). */
  highSpeedSteerScale: number;
  /** Rudolph's lateral grip: exponential decay rate of his sideways velocity (1/s). */
  rudolphGrip: number;
  /** Fraction (0..1) of the speed Rudolph's grip scrubs that is redirected along his nose instead of lost. */
  rudolphSlideSpeedRetention: number;
  /**
   * Steering authority multiplier while airborne without gliding. Santa's
   * magic makes the air *easier* to steer than the ground (playtest), so
   * this is ~1, not a penalty.
   */
  airSteerFactor: number;
  /**
   * Airborne "magic flight" grip (1/s): how quickly Rudolph's travel
   * direction swings to follow his nose in the air. Speed is fully kept, so
   * steering in the air changes the flight path instead of just spinning him.
   */
  airLateralGrip: number;
  /** Throttle authority in the air, as a fraction of ground acceleration (0..1). */
  airThrottleFactor: number;
  /**
   * Santa-magic flight speed (m/s): while gliding with throttle held the rig
   * accelerates past ground top speed up to this. The boost is the payoff for
   * spending Christmas Spirit (playtest round 4: "flying should be faster").
   */
  glideMaxSpeed: number;
  /** Forward acceleration while gliding with throttle (m/s²). */
  glideAcceleration: number;
  /**
   * Deceleration (m/s²) for speed above ground top speed after landing from
   * a boosted glide — gentler than the normal coast so the burst carries.
   */
  boostCoastDeceleration: number;
  /**
   * Airborne "magic tow" rate (1/s): how fast the sleigh is pulled into line
   * directly behind Rudolph while airborne. High = no trailing swing in the
   * air (playtest: the sleigh lagging the deer mid-air felt wrong).
   */
  airAlignRate: number;

  // --- Sleigh: runners --------------------------------------------------------------
  /** Sleigh runner lateral grip with no handbrake (1/s). Low = icy swing. */
  sleighGrip: number;
  /** Sleigh runner lateral grip while the handbrake (drift) is held (1/s). */
  sleighHandbrakeGrip: number;
  /** Fraction (0..1) of the speed the runners scrub sideways that is redirected forward (arcade slide). */
  sleighSlideSpeedRetention: number;
  /** Slide angle (rad) at which the "Santa magic" recovery grip starts ramping in. */
  slipRecoveryStart: number;
  /** Slide angle (rad) at which the recovery grip is fully applied. */
  slipRecoveryFull: number;
  /** Extra lateral grip (1/s) at and beyond `slipRecoveryFull`; prevents spins without a hard cap. */
  slipRecoveryGrip: number;
  /** Rolling drag of the runners along the sleigh's facing (m/s²). */
  runnerDrag: number;
  /** Extra longitudinal drag on the sleigh while the handbrake is held (m/s²). */
  handbrakeDrag: number;

  // --- Vertical: hop, gravity, glide ----------------------------------------------
  /** Gravity magnitude (m/s², downward). */
  gravity: number;
  /** Upward velocity of a tap hop (m/s). Airtime = 2 · hopImpulse / gravity. */
  hopImpulse: number;
  /** Magic needed to *start* a glide (0..1); stops flicker when the gauge is nearly empty. */
  glideMinMagicToStart: number;
  /** Magic drained per second of gliding (gauge units/s). Full-gauge glide = 1 / this. */
  glideDrainPerSecond: number;
  /** Steering authority multiplier while gliding (≥ 1 = magic makes gliding nimble). */
  glideSteerFactor: number;
  /**
   * Magic flight climb (playtest round 5, "hold to climb"): holding the jump
   * button in the air climbs at up to this speed (m/s) while Christmas Spirit
   * lasts, draining at `glideDrainPerSecond`. A full gauge reaches the ceiling.
   */
  climbSpeed: number;
  /** How quickly vertical speed eases toward the climb speed (1/s). */
  climbResponse: number;
  /** Ceiling (m, world height): the climb fades out over `climbCeilingBand` below it, so he hovers there. */
  maxAltitude: number;
  climbCeilingBand: number;
  /**
   * Above `highFlightHeight` over the ground, letting go floats him down at
   * `highDescentSpeed` (m/s) instead of dropping like a hop; no Spirit cost.
   */
  highFlightHeight: number;
  highDescentSpeed: number;
  /** How quickly the gentle descent takes over after letting go (1/s). */
  descentResponse: number;
  /**
   * Dive (playtest: "when flying high we need a quick way to come back down"):
   * pressing the slide button in the air dives at up to `diveSpeed` (m/s),
   * flaring near the ground to `diveFlareBase + diveFlarePerMetre · altitude`
   * so it ends in a soft landing, not a crash. Cancels the climb; no Spirit cost.
   */
  diveSpeed: number;
  diveFlareBase: number;
  diveFlarePerMetre: number;
  /** How quickly vertical speed eases into the dive (1/s). */
  diveResponse: number;
  /** Magic recharged per second while grounded (gauge units/s). */
  magicRechargePerSecond: number;

  // --- Santa speed: hold to go faster on the ground or in the air, paid in magic ---
  /** Top-speed multiplier while Santa speed is on (ground top speed and flight cap alike). */
  speedBoostFactor: number;
  /** Acceleration multiplier while Santa speed is on, so the kick is felt at once. */
  speedBoostAccelFactor: number;
  /** Magic drained per second of Santa speed (gauge units/s). Full gauge = 1 / this seconds. */
  speedBoostDrainPerSecond: number;
  /** Magic needed to *start* Santa speed (stops flicker on a nearly empty gauge). */
  speedBoostMinMagic: number;
  /** Recharge multiplier while the sleigh is sliding (style reward). */
  slideRechargeMultiplier: number;

  // --- Slide detection and camera ---------------------------------------------------
  /** Slide angle (rad) above which the sleigh counts as sliding. */
  slideAngleThreshold: number;
  /** Minimum sleigh speed (m/s) for a slide to count. */
  slideMinSpeed: number;
  /** Weight (0..1) of the sleigh's travel direction in the camera heading; the rest is Rudolph's heading. */
  cameraVelocityWeight: number;
  /** Speed (m/s) at which the travel direction reaches full camera weight. */
  cameraVelocityFullSpeed: number;
  /** Smoothing rate of the camera heading (1/s). */
  cameraHeadingSmoothing: number;

  // --- Collision response --------------------------------------------------------------
  /** Fraction (0..1) of into-wall speed returned as bounce (icy restitution). */
  wallRestitution: number;
  /**
   * Coulomb wall friction coefficient: along-wall speed lost is at most
   * `wallFriction × normal speed change`, so glancing hits and resting
   * contact (pushing along a wall) keep sliding instead of grinding to a halt.
   */
  wallFriction: number;
  /** Fraction (0..1) Rudolph's heading turns toward the wall tangent when he hits nose-first. */
  wallHeadingDeflect: number;

  // --- Visual: weight transfer (never affects the simulation) ---------------------
  /** Smoothing rate of the measured accelerations that drive roll/pitch (1/s). */
  accelSmoothing: number;
  /** Clamp on measured horizontal acceleration (m/s²) so collisions don't spike the visuals. */
  maxVisualAccel: number;
  /** Smoothing rate of all roll/pitch/lean angles (1/s). */
  poseSmoothing: number;
  /** Sleigh body roll outward per m/s² of lateral acceleration (rad per m/s²). */
  sleighRollPerLateralAccel: number;
  /** Maximum sleigh body roll on its runners (rad). */
  maxSleighBodyRoll: number;
  /** Pitch per m/s² of longitudinal acceleration, both actors (rad per m/s²); nose up on accel. */
  pitchPerAccel: number;
  /** Maximum acceleration pitch (rad). */
  maxPitch: number;
  /** Airborne nose-up pitch per m/s of vertical speed (rad per m/s). */
  airPitchPerVerticalSpeed: number;
  /** Slide angle (rad) where the sleigh starts lifting onto its outer runner. */
  runnerLiftStart: number;
  /** Slide angle (rad) where runner lift reaches its maximum. */
  runnerLiftFull: number;
  /** Maximum runner-lift roll (rad). */
  maxRunnerLift: number;
  /** Rudolph's lean into the turn per m/s² of lateral acceleration (rad per m/s²). */
  rudolphLeanPerLateralAccel: number;
  /** Maximum Rudolph lean (rad). */
  maxRudolphLean: number;
  /** Rudolph's head yaw toward the turn per rad/s of yaw rate (rad per rad/s). */
  headLeadPerYawRate: number;
  /** Extra head yaw per unit of steer input, so the head leads before the body turns (rad). */
  headLeadPerSteer: number;
  /** Maximum head yaw (rad). */
  maxHeadLead: number;
  /** Santa's counter-lean as a multiple of the sleigh's total roll (>1 = he leans past upright, into the turn). */
  santaCounterLean: number;

  // --- Visual: impacts, gait, glide --------------------------------------------------
  /** Landing squash duration (s). */
  squashDuration: number;
  /** Squash per m/s of landing speed (fraction of height). */
  squashPerImpactSpeed: number;
  /** Maximum squash (fraction of height removed at the peak). */
  maxSquash: number;
  /** Collision wobble amplitude per m/s of impact speed (rad per m/s). */
  wobblePerImpact: number;
  /** Maximum collision wobble amplitude (rad). */
  maxWobble: number;
  /** Collision wobble oscillation frequency (Hz). */
  wobbleFrequency: number;
  /** Collision wobble decay rate (1/s). */
  wobbleDecay: number;
  /** Gallop cycles per metre Rudolph travels (cycles/m). */
  gallopCyclesPerMetre: number;
  /** Gallop leg swing amplitude (rad). */
  gallopLegSwing: number;
  /** Glide bob amplitude (m). */
  glideBobAmplitude: number;
  /** Glide bob frequency (Hz). */
  glideBobFrequency: number;

  // --- Stability ---------------------------------------------------------------------
  /** Largest frame delta accepted (s); bigger deltas are clamped (tab switches, hitches). */
  maxStep: number;
  /** Target simulation substep (s); each frame is split into equal substeps no longer than this. */
  substep: number;
}

/** Degrees → radians, for readable defaults. */
const deg = THREE.MathUtils.degToRad;

/** Default tuning, measured against the feel targets with the headless harness. */
export const DEFAULT_SLEIGH_TUNING: SleighTuning = {
  hitchLength: 3.2,
  hitchOffset: 0.55, // just behind Rudolph's rump
  hitchRudolphShare: 0.3, // the sleigh is "heavier": it takes 70 % of every correction
  maxHitchAngle: deg(72),
  rudolphRadius: 0.65,
  sleighRadius: 1.05,

  maxSpeed: 22,
  acceleration: 9, // rig ≈ 9 · 0.7 ≈ 6.3 m/s² → ~3.5 s to top speed (measured)
  brakeDeceleration: 20,
  coastDeceleration: 3,
  reverseAcceleration: 6,
  reverseMaxSpeed: 5,

  maxYawRate: 2.1,
  steerFullAuthoritySpeed: 4,
  highSpeedSteerScale: 0.6, // 1.26 rad/s at top speed → ~17 m turn radius
  rudolphGrip: 7,
  rudolphSlideSpeedRetention: 0.9,
  airSteerFactor: 1.0, // playtest: magic makes the air easier to steer, not harder
  airLateralGrip: 6, // ~0.17 s for the flight path to follow Rudolph's nose
  airThrottleFactor: 0.5,
  glideMaxSpeed: 42, // ~151 km/h vs 79 km/h on the ground (playtest r4: 34 m/s 'not fast enough')
  glideAcceleration: 12, // ~1.7 s from ground top speed to full magic speed
  boostCoastDeceleration: 2, // 20 m/s of boost fades over ~10 s (r4: 3 m/s² 'fades too fast')
  airAlignRate: 40, // sleigh locks in line behind Rudolph within ~0.1 s of takeoff and tracks his turns

  sleighGrip: 2.6,
  sleighHandbrakeGrip: 0.7,
  sleighSlideSpeedRetention: 0.85,
  slipRecoveryStart: deg(35),
  slipRecoveryFull: deg(70),
  slipRecoveryGrip: 6,
  runnerDrag: 0.4,
  handbrakeDrag: 2,

  gravity: 24,
  hopImpulse: 9.6, // 2 · 9.6 / 24 = 0.8 s airtime, apex ≈ 1.9 m (playtests 1–2: smaller hops felt too small)
  glideMinMagicToStart: 0.05,
  glideDrainPerSecond: 0.1, // ~10 s of flight from a full gauge (playtests 1–2 found 2.5 s and 4 s short; round 6 asked for cheaper flight than 6.7 s)
  glideSteerFactor: 1.15,
  climbSpeed: 10, // 0 -> 60 m in ~6 s, about one full gauge
  climbResponse: 3,
  maxAltitude: 85, // above the tallest blocks (60 m) and level with the landmark spires
  climbCeilingBand: 12,
  highFlightHeight: 4, // well above a hop's 1.9 m apex: hops are unchanged
  highDescentSpeed: 5, // 60 m -> street in ~12 s of free flight
  descentResponse: 2.5, // ~0.4 s to turn a climb into the float-down
  diveSpeed: 40, // 85 m ceiling -> street in ~3 s
  diveFlareBase: 4, // touchdown at ~5 m/s
  diveFlarePerMetre: 2.5, // flare starts ~14 m up
  diveResponse: 5,
  // Playtest: losses (Bad Santa, mistakes) must sting, so half the old 0.08 (12.5 s).
  magicRechargePerSecond: 0.04, // 25 s to refill driving straight
  slideRechargeMultiplier: 2.5, // 10 s to refill while sliding

  speedBoostFactor: 1.45, // ground 22 -> 32 m/s (115 km/h); flight 42 -> 61 m/s
  speedBoostAccelFactor: 2.2,
  speedBoostDrainPerSecond: 0.12, // ~8 s of Santa speed from a full gauge; stacks with flight's drain
  speedBoostMinMagic: 0.05,

  slideAngleThreshold: deg(10),
  slideMinSpeed: 6,
  cameraVelocityWeight: 0.65,
  cameraVelocityFullSpeed: 4,
  cameraHeadingSmoothing: 5,

  wallRestitution: 0.45,
  wallFriction: 0.15,
  wallHeadingDeflect: 0.5,

  accelSmoothing: 8,
  maxVisualAccel: 30,
  poseSmoothing: 10,
  sleighRollPerLateralAccel: 0.012,
  maxSleighBodyRoll: deg(9),
  pitchPerAccel: 0.01,
  maxPitch: deg(6),
  airPitchPerVerticalSpeed: 0.015,
  runnerLiftStart: deg(28),
  runnerLiftFull: deg(55),
  maxRunnerLift: deg(16),
  rudolphLeanPerLateralAccel: 0.02,
  maxRudolphLean: deg(18),
  headLeadPerYawRate: 0.22,
  headLeadPerSteer: 0.18,
  maxHeadLead: deg(32),
  santaCounterLean: 1.4,

  squashDuration: 0.28,
  squashPerImpactSpeed: 0.03,
  maxSquash: 0.25,
  wobblePerImpact: 0.015,
  maxWobble: deg(16),
  wobbleFrequency: 3.5,
  wobbleDecay: 6,
  gallopCyclesPerMetre: 0.32,
  gallopLegSwing: 0.65,
  glideBobAmplitude: 0.14,
  glideBobFrequency: 0.7,

  maxStep: 0.1,
  substep: 1 / 120,
};

// =============================================================================
// Public types
// =============================================================================

/** Per-frame driving input, already mapped from devices by the caller. */
export interface DriveIntent {
  /** -1..1, positive = forward. */
  throttle: number;
  /** -1..1, positive = right. */
  steer: number;
  /**
   * Handbrake held: drops the sleigh's runner grip so it whips out wide. In
   * the air, a fresh press (released since takeoff) dives instead.
   */
  drift: boolean;
  /** Rising edge of the jump button this frame (the caller debounces). Hops when grounded. */
  jumpPressed: boolean;
  /** Jump button currently down. Held while airborne and descending = glide. */
  jumpHeld: boolean;
  /** Santa speed button held: faster on the ground or in the air, draining magic (optional: off). */
  speedHeld?: boolean;
}

/** A ground-contact collision proxy the physics layer sweeps against the world. */
export interface CollisionBody {
  /** Sphere centre in world space this frame (y = ground + radius + airborne height). */
  readonly position: THREE.Vector3;
  /** Sphere centre at the start of this frame's update. */
  readonly previous: THREE.Vector3;
  /** Sphere radius (m). */
  readonly radius: number;
}

// =============================================================================
// Helpers and scratch (no per-frame allocation)
// =============================================================================

/** Below this length (m or m/s) a vector is treated as zero for normalising. */
const EPSILON = 1e-6;
/** Below this speed (m/s) the sleigh's slide angle is reported as zero (direction is noise). */
const SLIDE_ANGLE_MIN_SPEED = 0.5;
/** Below this speed (m/s) visual accelerations are measured in the facing frame, not the travel frame. */
const TRAVEL_FRAME_MIN_SPEED = 1;
/** Runner half-track (m): lateral offset of each runner from the sleigh centre line. */
const RUNNER_HALF_TRACK = 0.45;
/** Speed (m/s) at which the gallop leg swing reaches full amplitude. */
const GALLOP_FULL_SWING_SPEED = 6;
/**
 * Rudolph's glide-bob phase lead over the sleigh (rad). Zero: the rig floats
 * as one piece (a lead made Rudolph bob out of step, which read as hopping).
 */
const GLIDE_BOB_PHASE_LEAD = 0;
/** Rate (1/s) at which glide visuals blend in and out. */
const GLIDE_BLEND_RATE = 4;
/** Rate (1/s) at which Rudolph's legs tuck/untuck between ground and air poses. */
const LEG_TUCK_RATE = 8;
/** Leg tuck angle (rad) during a plain (non-glide) jump. */
const LEG_TUCK_ANGLE = 0.9;

// --- Hero-model character animation (stepped "on twos") ---
/** Character pose step (s): poses update 12 times a second, the 1930s "on twos" cadence (DESIGN.md). */
const POSE_STEP = 1 / 12;
/**
 * Cap on the hero stag's gallop rate (Hz). Distance-driven gallop reaches 7 Hz at top speed,
 * which a 12 fps sampler would alias into a slow backward crawl; 2.4 Hz keeps ≥5 drawings per stride
 * (the clip's own cadence is 2 Hz).
 */
const MODEL_GALLOP_MAX_HZ = 2.4;
/** Hero stag walk cycles per metre: the 1.17 s clip covers ~1.6 m of stride at his 2.1 m size. */
const MODEL_WALK_CYCLES_PER_METRE = 0.6;
/** Speed band (m/s) over which the hero stag goes from standing to walking. */
const MODEL_WALK_BLEND: readonly [number, number] = [0.2, 1.2];
/** Speed band (m/s) over which the walk hands over to the gallop. */
const MODEL_GALLOP_BLEND: readonly [number, number] = [2.5, 5];
/** A grounded rig whose surface drops away by more than this (m) is airborne (drove off a roof). */
const ROOF_EDGE_DROP = 0.3;
/** Nose-up pitch (rad) of the hero stag in the air, on top of the leap pose. */
const MODEL_JUMP_PITCH = 0.06;
/**
 * Airborne gallop rate (Hz): Rudolph keeps running on thin air (playtest round 5:
 * "I want to see his legs still move even when flying"), a touch slower and
 * dreamier than his ground cap.
 */
const MODEL_AIR_GALLOP_HZ = 1.6;
/** Share of the leap pose mixed into the airborne gallop: stretches the stride so it reads as flight, not running in place. */
const MODEL_AIR_LEAP_SHARE = 0.3;
/** Rudolph's nose: emissive strength (well over the 1.05 bloom threshold) and its little red light on the snow. */
const NOSE_EMISSIVE_INTENSITY = 7;
const NOSE_LIGHT_INTENSITY = 2;
const NOSE_LIGHT_DISTANCE = 8;
/** Nose light offset (m): ahead of and below the nose, so it lands on the snow in front of him. */
const NOSE_LIGHT_LEAD = 1.2;
const NOSE_LIGHT_DROP = 0.7;
/** Santa's seat-bounce amplitude at speed (m). */
const SANTA_BOUNCE = 0.035;
/** Santa's seat-bounce rate (Hz): runner chatter, sampled on twos. */
const SANTA_BOUNCE_HZ = 2.5;
/** Speed (m/s) at which Santa's bounce reaches full amplitude. */
const SANTA_BOUNCE_FULL_SPEED = 12;

const TWO_PI = Math.PI * 2;

/** Output slots of `Sleigh.bounce` (module-scoped to avoid allocating a result object). */
let bounceX = 0;
let bounceZ = 0;

/** Output slots of {@link travelFrame}: unit forward of an actor's travel frame. */
let frameFX = 0;
let frameFZ = -1;

/**
 * Write the unit travel direction of velocity (vx, vz) to `frameFX/Z`,
 * falling back to the facing (fx, fz) when slower than {@link TRAVEL_FRAME_MIN_SPEED}
 * or moving backward relative to the facing (reversing keeps the facing frame).
 */
function travelFrame(vx: number, vz: number, fx: number, fz: number): void {
  const speed = Math.hypot(vx, vz);
  if (speed > TRAVEL_FRAME_MIN_SPEED && vx * fx + vz * fz > 0) {
    frameFX = vx / speed;
    frameFZ = vz / speed;
  } else {
    frameFX = fx;
    frameFZ = fz;
  }
}

/** Reusable world-space anchor points for the harness straps. */
const scratchA = new THREE.Vector3();
const scratchB = new THREE.Vector3();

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

/** Wrap an angle to [-π, π). */
function wrapAngle(angle: number): number {
  return THREE.MathUtils.euclideanModulo(angle + Math.PI, TWO_PI) - Math.PI;
}

/** Clamp `value` to [-limit, limit]. */
function clampMagnitude(value: number, limit: number): number {
  return THREE.MathUtils.clamp(value, -limit, limit);
}

/** Frame-rate-independent exponential smoothing factor for `rate` (1/s) over `dt` (s). */
function smoothingFactor(rate: number, dt: number): number {
  return 1 - Math.exp(-rate * dt);
}

/** `value` if it is a finite number, else `fallback`. Guards against bad input. */
function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/** Heading (rad) of the horizontal direction (x, z) in the game's convention. */
function headingOf(x: number, z: number): number {
  return Math.atan2(x, -z);
}

// =============================================================================
// The rig
// =============================================================================

/**
 * The player's rig: Rudolph steering, the sleigh sliding behind on a rigid
 * hitch, a shared jump/glide state, and the models of both (hero GLBs or procedural placeholders).
 */
export class Sleigh {
  /** Live-tunable constants. Mutate fields directly to tune at runtime. */
  readonly tuning: SleighTuning;

  /**
   * Scene root with an identity transform. Contains both actor models and the
   * harness straps, all positioned in world space every frame. Do not move it.
   */
  readonly group = new THREE.Group();

  /**
   * The sleigh's ground point (x, airborne height, z). The camera, lantern,
   * snow and HUD follow this. Read-only by contract; mutated by the rig.
   */
  readonly position = new THREE.Vector3();

  /** Collision proxies: `[0]` = Rudolph, `[1]` = the sleigh. Updated every `update`. */
  readonly bodies: readonly CollisionBody[];

  /**
   * World-placed root of the sleigh model (yaw + position only, no roll), for
   * attaching lights or effects that should ride with the sleigh.
   */
  readonly sleighRoot: THREE.Group;

  /**
   * World-placed root of Rudolph's model (yaw + position only), for attaching
   * a nose light or hoof-spray effects.
   */
  readonly rudolphRoot: THREE.Group;

  /** True when the rig shows the loaded hero models rather than the procedural placeholders. */
  readonly usesHeroModels: boolean;

  private readonly rudolphBody: { position: THREE.Vector3; previous: THREE.Vector3; radius: number };
  private readonly sleighBody: { position: THREE.Vector3; previous: THREE.Vector3; radius: number };

  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];
  private readonly sleighModel: SleighModel;
  private readonly rudolphModel: RudolphModel;
  private readonly harness: HarnessModel;

  // --- Rudolph simulation state ---
  private rx = 0;
  private rz = 0;
  private rHeading = 0;
  private rvx = 0;
  private rvz = 0;
  /** Yaw rate applied in the last substep (rad/s). */
  private rYawRate = 0;

  // --- Sleigh simulation state ---
  private sx = 0;
  private sz = 0;
  private svx = 0;
  private svz = 0;
  /** Sleigh facing (unit, toward the hitch), refreshed by `refreshSleighFrame`. */
  private sfx = 0;
  private sfz = -1;
  /** Unsigned slide angle (rad) between sleigh facing and velocity. */
  private slideAngleRad = 0;
  /** Signed sleigh lateral velocity (m/s, + = sliding to its right). */
  private sleighLateralSpeed = 0;

  // --- Vertical / magic state ---
  private height = 0;
  private vy = 0;
  /** Height of the surface under the rig (0 = snow, else a roof); set by the Game each frame. */
  private groundY = 0;
  /** Set once the rig is high above the ground: letting go floats down instead of falling. Cleared on landing. */
  private highFlight = false;
  private grounded = true;
  private gliding = false;
  /** Santa speed active this frame (held, throttle forward, magic left). */
  private speeding = false;
  /** Santa speed ran the gauge dry: it stays off until the button is released. */
  private speedSpent = false;
  /** Diving this substep (slide button pressed fresh in the air). */
  private diving = false;
  /** Airborne with the slide button released since takeoff: a press now dives. */
  private diveArmed = false;
  private magicLevel = 1;

  // --- Camera ---
  private cameraHeading = 0;

  // --- Visual state ---
  private prevRvx = 0;
  private prevRvz = 0;
  private prevSvx = 0;
  private prevSvz = 0;
  /** Smoothed accelerations (m/s²) in each actor's travel frame: F = along velocity, L = to its right. */
  private rAccF = 0;
  private rAccL = 0;
  private sAccF = 0;
  private sAccL = 0;
  private sleighBodyRoll = 0;
  private sleighPitch = 0;
  private runnerLift = 0;
  private rudolphLean = 0;
  private rudolphPitch = 0;
  private headLead = 0;
  private squashTime = Number.POSITIVE_INFINITY;
  private squashAmount = 0;
  private sleighWobbleAmp = 0;
  private sleighWobbleTime = Number.POSITIVE_INFINITY;
  private rudolphWobbleAmp = 0;
  private rudolphWobbleTime = Number.POSITIVE_INFINITY;
  private gallopPhase = 0;
  private legTuck = 0;
  private glideBlend = 0;
  private glideClock = 0;
  // Hero-model character animation: smooth phases, sampled into stepped poses every POSE_STEP.
  private poseClock = 0;
  private modelGallopPhase = 0;
  private modelWalkPhase = 0;
  private modelIdleTime = 0;
  /** Hero stag pose, refilled on twos and handed to {@link GallopingRudolph.setPose}. */
  private readonly rudolphPose: RudolphPose = {
    gallopPhase: 0,
    walkPhase: 0,
    idleTime: 0,
    idle: 1,
    walk: 0,
    gallop: 0,
    flight: 0,
    headYaw: 0,
  };
  private santaBouncePhase = 0;
  private steppedGallopRock = 0;
  private steppedSantaBounce = 0;
  private steppedSantaLean = 0;

  /**
   * @param tuning Optional overrides merged over {@link DEFAULT_SLEIGH_TUNING}.
   * @param models Loaded hero models (see `loadSleighModels`). The rig takes ownership and
   *   disposes them; omit for the procedural placeholders (headless harness, tests).
   */
  constructor(tuning: Partial<SleighTuning> = {}, models?: SleighModels) {
    this.tuning = { ...DEFAULT_SLEIGH_TUNING, ...tuning };
    this.group.name = 'SantaRig';

    this.rudolphBody = { position: new THREE.Vector3(), previous: new THREE.Vector3(), radius: this.tuning.rudolphRadius };
    this.sleighBody = { position: new THREE.Vector3(), previous: new THREE.Vector3(), radius: this.tuning.sleighRadius };
    this.bodies = [this.rudolphBody, this.sleighBody];

    const kit = new ModelKit(this.geometries, this.materials);
    this.usesHeroModels = models !== undefined;
    this.sleighModel = models ? buildHeroSleighModel(kit, models.sleigh, models.santa) : buildSleighModel(kit);
    this.rudolphModel = models ? buildHeroRudolphModel(kit, models.rudolph, models.rudolphClips) : buildRudolphModel(kit);
    this.harness = buildHarness(kit, this.sleighModel, this.rudolphModel);
    this.sleighRoot = this.sleighModel.root;
    this.rudolphRoot = this.rudolphModel.root;
    this.group.add(this.sleighModel.root, this.rudolphModel.root, ...this.harness.straps);

    this.reset(0, 0, 0);
  }

  // ---------------------------------------------------------------------------
  // Read-only state
  // ---------------------------------------------------------------------------

  /**
   * Camera-follow heading (rad; 0 = -Z north, clockwise +). A smoothed blend
   * of the sleigh's direction of travel and Rudolph's heading, so slides
   * don't whip the camera but steering still reads immediately.
   */
  get heading(): number {
    return this.cameraHeading;
  }

  /** Sleigh body velocity x (m/s), horizontal. */
  get velocityX(): number {
    return this.svx;
  }

  /** Sleigh body velocity z (m/s), horizontal. */
  get velocityZ(): number {
    return this.svz;
  }

  /** Sleigh horizontal speed (m/s). */
  get speed(): number {
    return Math.hypot(this.svx, this.svz);
  }

  /** Unsigned sleigh slip angle (rad) between its facing and its velocity. */
  get slideAngle(): number {
    return this.slideAngleRad;
  }

  /** True when the slide angle exceeds the threshold at speed (drift-distance stats, recharge bonus). */
  get isSliding(): boolean {
    return (
      this.grounded &&
      this.slideAngleRad > this.tuning.slideAngleThreshold &&
      this.speed > this.tuning.slideMinSpeed
    );
  }

  /** True while off the ground (hop, ramp lift or glide). */
  get isAirborne(): boolean {
    return !this.grounded;
  }

  /** True while Santa speed is burning magic. */
  get isSpeeding(): boolean {
    return this.speeding;
  }

  /** True while the magic glide is active. */
  get isGliding(): boolean {
    return this.gliding;
  }

  /** True while diving down out of high flight (slide button in the air). */
  get isDiving(): boolean {
    return this.diving;
  }

  /** Magic gauge (0..1) spent by gliding. */
  get magic(): number {
    return this.magicLevel;
  }

  /**
   * Height of the solid surface under the rig (a roof, or 0 for the snow),
   * from the physics layer. Call before {@link update} each frame. Driving off
   * a roof edge makes the rig airborne; descending onto a roof lands on it.
   */
  setGroundHeight(y: number): void {
    this.groundY = Math.max(0, y);
  }

  /** Height of the rig above the surface under it (m). */
  get altitude(): number {
    return this.height - this.groundY;
  }

  /**
   * Adds (or removes, if negative) Christmas Spirit — the one meter that is
   * both the glide fuel and the score multiplier (user decision). Deliveries
   * call this; recharge and glide drain stay in the simulation.
   *
   * @param delta - Change as a fraction of the full meter (-1..1).
   */
  adjustMagic(delta: number): void {
    this.magicLevel = THREE.MathUtils.clamp(this.magicLevel + delta, 0, 1);
  }

  /**
   * Add forward speed to both actors along their travel direction (Rudolph's
   * heading when nearly stopped): the ramp launch kick.
   *
   * @param deltaSpeed - Speed to add (m/s).
   */
  addForwardSpeed(deltaSpeed: number): void {
    const speed = Math.hypot(this.svx, this.svz);
    const dx = speed > 1 ? this.svx / speed : Math.sin(this.rHeading);
    const dz = speed > 1 ? this.svz / speed : -Math.cos(this.rHeading);
    this.svx += dx * deltaSpeed;
    this.svz += dz * deltaSpeed;
    this.rvx += dx * deltaSpeed;
    this.rvz += dz * deltaSpeed;
  }

  /**
   * Knock off a share of the rig's horizontal speed (both actors) and give the
   * sleigh a small wobble: for smashing through small breakable props.
   *
   * @param fraction - Share of speed lost (clamped 0..1).
   * @param nx - World X of the hit normal (pointing from the prop to the sleigh), for the wobble side.
   * @param nz - World Z of the hit normal.
   */
  applySpeedLoss(fraction: number, nx = 0, nz = 0): void {
    const keep = 1 - THREE.MathUtils.clamp(fraction, 0, 1);
    this.svx *= keep;
    this.svz *= keep;
    this.rvx *= keep;
    this.rvz *= keep;
    // Wobble scales with the speed that was lost, like a wall hit.
    this.kickWobble(1, Math.hypot(this.svx, this.svz) * (1 - keep) / Math.max(keep, 0.05), nx, nz);
  }

  /**
   * Signed angle (rad) between Rudolph's backward axis and the tongue
   * (+ = sleigh swung out to Rudolph's right). Diagnostics/tuning aid.
   */
  get hitchAngle(): number {
    const bx = -Math.sin(this.rHeading);
    const bz = Math.cos(this.rHeading);
    // Tongue direction hitch → sleigh is the reverse of the sleigh facing.
    const ux = -this.sfx;
    const uz = -this.sfz;
    // atan2(b × u, b · u) is negative when the sleigh sits to Rudolph's right; negate so right = +.
    return -Math.atan2(bx * uz - bz * ux, bx * ux + bz * uz);
  }

  // ---------------------------------------------------------------------------
  // Commands
  // ---------------------------------------------------------------------------

  /**
   * Teleport the rig, clearing all motion and feedback state.
   *
   * @param x Sleigh x (m).
   * @param z Sleigh z (m).
   * @param heading Rig heading (rad); Rudolph is placed ahead of the sleigh along it.
   */
  reset(x: number, z: number, heading = 0): void {
    const t = this.tuning;
    const h = wrapAngle(finiteOr(heading, 0));
    const fx = Math.sin(h);
    const fz = -Math.cos(h);
    this.sx = finiteOr(x, 0);
    this.sz = finiteOr(z, 0);
    const reach = t.hitchLength + t.hitchOffset;
    this.rx = this.sx + fx * reach;
    this.rz = this.sz + fz * reach;
    this.rHeading = h;
    this.rvx = this.rvz = this.svx = this.svz = 0;
    this.rYawRate = 0;
    this.sfx = fx;
    this.sfz = fz;
    this.slideAngleRad = 0;
    this.sleighLateralSpeed = 0;

    this.height = 0;
    this.vy = 0;
    this.groundY = 0;
    this.highFlight = false;
    this.diving = false;
    this.diveArmed = false;
    this.grounded = true;
    this.gliding = false;
    this.speeding = false;
    this.speedSpent = false;
    this.magicLevel = 1;
    this.cameraHeading = h;

    this.prevRvx = this.prevRvz = this.prevSvx = this.prevSvz = 0;
    this.rAccF = this.rAccL = this.sAccF = this.sAccL = 0;
    this.sleighBodyRoll = this.sleighPitch = this.runnerLift = 0;
    this.rudolphLean = this.rudolphPitch = this.headLead = 0;
    this.squashTime = Number.POSITIVE_INFINITY;
    this.squashAmount = 0;
    this.sleighWobbleTime = this.rudolphWobbleTime = Number.POSITIVE_INFINITY;
    this.sleighWobbleAmp = this.rudolphWobbleAmp = 0;
    this.gallopPhase = 0;
    this.legTuck = 0;
    this.glideBlend = 0;
    this.glideClock = 0;
    this.poseClock = 0;
    this.modelGallopPhase = this.modelWalkPhase = this.modelIdleTime = this.santaBouncePhase = 0;
    this.steppedGallopRock = 0;
    this.steppedSantaBounce = this.steppedSantaLean = 0;

    this.syncBodies();
    this.rudolphBody.previous.copy(this.rudolphBody.position);
    this.sleighBody.previous.copy(this.sleighBody.position);
    this.syncModel();
  }

  /**
   * Launch the rig upward (ramp pads). Ignored while airborne so a pad can't
   * stack lift mid-flight.
   *
   * @param verticalVelocity Upward launch speed (m/s); airtime ≈ 2v / gravity.
   */
  applyLift(verticalVelocity: number): void {
    if (!this.grounded || !(verticalVelocity > 0) || !Number.isFinite(verticalVelocity)) return;
    this.vy = verticalVelocity;
    this.grounded = false;
  }

  /**
   * Advance the simulation by `deltaSeconds` using `intent`, then refresh the
   * collision bodies and the models.
   */
  update(deltaSeconds: number, intent: DriveIntent): void {
    const t = this.tuning;
    // `!(x > 0)` also rejects NaN.
    if (!(deltaSeconds > 0)) return;
    const dt = Math.min(deltaSeconds, t.maxStep);

    this.rudolphBody.previous.copy(this.rudolphBody.position);
    this.sleighBody.previous.copy(this.sleighBody.position);

    const throttle = THREE.MathUtils.clamp(finiteOr(intent.throttle, 0), -1, 1);
    const steer = THREE.MathUtils.clamp(finiteOr(intent.steer, 0), -1, 1);

    // Stage 1: hop. Only from the ground; a held button then becomes a glide after the apex.
    if (intent.jumpPressed && this.grounded) {
      this.vy = t.hopImpulse;
      this.grounded = false;
    }

    // Stage 1b: Santa speed. Starts with a little magic in the gauge, runs until it is empty.
    // Once it has run dry it needs a fresh press, so holding on an empty gauge never stutters on and off.
    if (intent.speedHeld !== true) this.speedSpent = false;
    const speedWanted = intent.speedHeld === true && throttle > 0 && !this.speedSpent;
    this.speeding = speedWanted && this.magicLevel >= (this.speeding ? EPSILON : t.speedBoostMinMagic);

    // Stage 2: fixed-size substeps keep the hitch constraint stiff and stable at any frame rate.
    const steps = Math.max(1, Math.ceil(dt / t.substep - 1e-9));
    const h = dt / steps;
    for (let i = 0; i < steps; i++) {
      this.step(h, throttle, steer, intent.drift, intent.jumpHeld);
    }

    // Stage 3: last-resort guard. Should never trigger; if it does, recover in place rather than propagate NaN.
    if (!this.isStateFinite()) {
      const safeX = Number.isFinite(this.position.x) ? this.position.x : 0;
      const safeZ = Number.isFinite(this.position.z) ? this.position.z : 0;
      this.reset(safeX, safeZ, Number.isFinite(this.cameraHeading) ? this.cameraHeading : 0);
      return;
    }

    // Stage 4: camera heading follows a blend of travel direction and Rudolph's heading.
    this.updateCameraHeading(dt);

    // Stage 5: visual-only weight transfer and animation, then push everything to the scene.
    this.updateVisualState(dt, steer);
    this.syncBodies();
    this.syncModel();
  }

  /**
   * Resolve a world hit reported by the physics layer after `update()`.
   *
   * @param index Body index: 0 = Rudolph, 1 = sleigh.
   * @param safeX Safe ground x (m) to move the body to.
   * @param safeZ Safe ground z (m).
   * @param normalX Wall normal x (unit, pointing away from the wall).
   * @param normalZ Wall normal z.
   * @returns Impact speed (m/s): the velocity component into the wall before the bounce.
   */
  resolveCollision(index: number, safeX: number, safeZ: number, normalX: number, normalZ: number): number {
    const t = this.tuning;
    if (!Number.isFinite(safeX) || !Number.isFinite(safeZ) || !Number.isFinite(normalX) || !Number.isFinite(normalZ)) {
      return 0;
    }
    const normalLength = Math.hypot(normalX, normalZ);
    if (normalLength < EPSILON) return 0;
    const nx = normalX / normalLength;
    const nz = normalZ / normalLength;

    let impact = 0;
    if (index === 0) {
      // --- Rudolph hit: place him, bounce him, turn his nose along the wall, drag the sleigh. ---
      this.rx = safeX;
      this.rz = safeZ;
      impact = this.bounce(this.rvx, this.rvz, nx, nz);
      this.rvx = bounceX;
      this.rvz = bounceZ;

      // Nose-first hits deflect the heading toward the wall tangent so he never grinds into it.
      const fx = Math.sin(this.rHeading);
      const fz = -Math.cos(this.rHeading);
      const into = fx * nx + fz * nz;
      if (into < 0) {
        let tx = fx - into * nx;
        let tz = fz - into * nz;
        const tangentLength = Math.hypot(tx, tz);
        if (tangentLength < EPSILON) {
          // Dead-on hit: pick the tangent on Rudolph's current right.
          tx = -nz;
          tz = nx;
        } else {
          tx /= tangentLength;
          tz /= tangentLength;
        }
        const target = headingOf(tx, tz);
        this.rHeading = wrapAngle(this.rHeading + wrapAngle(target - this.rHeading) * t.wallHeadingDeflect * -into);
      }

      // Articulation: Rudolph is pinned by the wall, so the sleigh takes the whole correction…
      this.solveHitch(0);
      // …and loses any velocity that would compress or stretch the rigid tongue relative to Rudolph.
      this.refreshSleighFrame();
      const ux = -this.sfx;
      const uz = -this.sfz;
      const relative = (this.svx - this.rvx) * ux + (this.svz - this.rvz) * uz;
      this.svx -= relative * ux;
      this.svz -= relative * uz;
      this.kickWobble(0, impact, nx, nz);
    } else if (index === 1) {
      // --- Sleigh hit: place it, bounce it, then restore the tongue length by sliding along the wall. ---
      this.sx = safeX;
      this.sz = safeZ;
      impact = this.bounce(this.svx, this.svz, nx, nz);
      this.svx = bounceX;
      this.svz = bounceZ;
      this.restoreTongueAlongWall(nx, nz);
      this.kickWobble(1, impact, nx, nz);
    } else {
      return 0;
    }

    this.refreshSleighFrame();
    this.syncBodies();
    this.syncModel();
    return impact;
  }

  /** Detach from the scene and release every geometry, material, texture and skeleton the rig created or was given. */
  dispose(): void {
    this.group.removeFromParent();
    this.rudolphModel.rig?.dispose();
    // Materials may have been swapped (e.g. toonified) after construction, so free what the meshes hold now
    // (plus their textures — the hero models' maps), then the kit's originals. Repeat dispose() calls are no-ops.
    this.group.traverse((object) => {
      if (object instanceof THREE.SkinnedMesh) object.skeleton.dispose();
    });
    disposeObject3D(this.group);
    for (const material of this.materials) material.dispose();
    for (const geometry of this.geometries) geometry.dispose();
    this.geometries.length = 0;
    this.materials.length = 0;
  }

  // ---------------------------------------------------------------------------
  // Simulation
  // ---------------------------------------------------------------------------

  /** One fixed substep of the full rig simulation. */
  private step(h: number, throttle: number, steer: number, handbrake: boolean, jumpHeld: boolean): void {
    const t = this.tuning;

    // Stage 0: pre-stabilise. Remove any residual hitch error left by teleports (collision pushes)
    // positionally, before this substep's motion, so it is never converted into velocity by Stage C.
    this.solveHitch(t.hitchRudolphShare);

    // Stage A: Rudolph's own forces (drive, grip, steering).
    this.stepRudolph(h, throttle, steer);

    // Stage B: the sleigh's own forces (runner grip and drag). Facing comes from the current hitch.
    this.refreshSleighFrame();
    this.stepSleighRunners(h, handbrake);

    // Stage C: PBD — predict positions, project the hitch, re-derive velocities from the corrected motion.
    const r0x = this.rx;
    const r0z = this.rz;
    const s0x = this.sx;
    const s0z = this.sz;
    this.rx += this.rvx * h;
    this.rz += this.rvz * h;
    this.sx += this.svx * h;
    this.sz += this.svz * h;
    this.solveHitch(t.hitchRudolphShare);
    this.rvx = (this.rx - r0x) / h;
    this.rvz = (this.rz - r0z) / h;
    this.svx = (this.sx - s0x) / h;
    this.svz = (this.sz - s0z) / h;
    this.refreshSleighFrame();

    // Stage C2: airborne "magic tow". In the air the sleigh flies in line
    // directly behind Rudolph instead of trailing on its own momentum: pull it
    // onto the line behind the hitch and give it Rudolph's velocity. Landing
    // therefore starts straight, and normal articulation resumes on the ground.
    if (!this.grounded) this.alignSleighBehindRudolph(h);

    // Stage D: vertical motion — hop/ramp ballistics or the magic glide.
    this.stepVertical(h, jumpHeld, handbrake);

    // Stage E: Santa speed burns magic; otherwise it recharges on the ground,
    // faster while sliding (style reward).
    if (this.speeding) {
      this.magicLevel = Math.max(0, this.magicLevel - t.speedBoostDrainPerSecond * h);
      if (this.magicLevel <= 0) {
        this.speeding = false;
        this.speedSpent = true;
      }
    } else if (this.grounded) {
      const rate = t.magicRechargePerSecond * (this.isSliding ? t.slideRechargeMultiplier : 1);
      this.magicLevel = Math.min(1, this.magicLevel + rate * h);
    }
  }

  /**
   * Rudolph's drive model for one substep: throttle on forward speed, grip on
   * sideways speed, then heading rotation. Velocity is modified in the
   * current heading before the heading turns, so his velocity lags his nose
   * slightly — that lag is what his grip bleeds off.
   */
  private stepRudolph(h: number, throttle: number, steer: number): void {
    const t = this.tuning;
    const sinH = Math.sin(this.rHeading);
    const cosH = Math.cos(this.rHeading);
    // Forward = (sin h, -cos h), right = (cos h, sin h).
    let vF = this.rvx * sinH - this.rvz * cosH;
    let vL = this.rvx * cosH + this.rvz * sinH;

    const boost = this.speeding ? t.speedBoostFactor : 1;
    const boostAccel = this.speeding ? t.speedBoostAccelFactor : 1;
    if (this.grounded) {
      // Longitudinal: choose a target speed from throttle, then approach it at the rate fitting the situation.
      const topSpeed = t.maxSpeed * boost;
      let target = 0;
      let rate = t.coastDeceleration;
      if (throttle > 0) {
        target = topSpeed * throttle;
        if (vF < 0) rate = t.brakeDeceleration;
        else if (vF < target) rate = t.acceleration * boostAccel;
      } else if (throttle < 0) {
        target = -t.reverseMaxSpeed * -throttle;
        if (vF > 0) rate = t.brakeDeceleration;
        else if (vF > target) rate = t.reverseAcceleration;
      }
      // Above ground top speed (a boosted glide's carry), bleed off gently
      // unless braking, so the magic burst lasts down the street.
      if (vF > topSpeed && throttle >= 0) rate = t.boostCoastDeceleration;
      vF = approach(vF, target, rate * h);

      // Lateral: hooves bleed sideways velocity; most of the scrubbed speed is redirected along the nose (arcade).
      const before = Math.hypot(vF, vL);
      vL *= Math.exp(-t.rudolphGrip * h);
      const after = Math.hypot(vF, vL);
      if (after > EPSILON && vF > 0) {
        const kept = after + (before - after) * t.rudolphSlideSpeedRetention;
        const scale = kept / after;
        vF *= scale;
        vL *= scale;
      }
      this.rvx = vF * sinH + vL * cosH;
      this.rvz = -vF * cosH + vL * sinH;
    } else {
      // Airborne "magic flight": the flight path swings to follow Rudolph's
      // nose with ALL speed kept (no scrub), so steering in the air actually
      // changes where you go; throttle keeps partial authority.
      const before = Math.hypot(vF, vL);
      vL *= Math.exp(-t.airLateralGrip * h);
      const after = Math.hypot(vF, vL);
      if (after > EPSILON && vF > 0) {
        const scale = before / after;
        vF *= scale;
        vL *= scale;
      }
      if (throttle > 0) {
        // Gliding is Santa-magic flight: faster than the ground allows. On
        // landing, the ground drive bleeds the extra speed off at the gentle
        // `boostCoastDeceleration`, so a glide carries a burst of speed into the street.
        const cap = (this.gliding ? t.glideMaxSpeed : t.maxSpeed) * boost;
        const accel = (this.gliding ? t.glideAcceleration : t.acceleration * t.airThrottleFactor) * boostAccel;
        if (vF < cap) vF = Math.min(cap, vF + accel * throttle * h);
      }
      this.rvx = vF * sinH + vL * cosH;
      this.rvz = -vF * cosH + vL * sinH;
    }

    // Steering: no authority at rest, full by `steerFullAuthoritySpeed`, tapering at top speed.
    const absF = Math.abs(vF);
    const lowSpeed = smoothstep(0, t.steerFullAuthoritySpeed, absF);
    const highSpeed = 1 - (1 - t.highSpeedSteerScale) * Math.min(absF / t.maxSpeed, 1);
    const air = this.grounded ? 1 : this.gliding ? t.glideSteerFactor : t.airSteerFactor;
    // Reversing flips steering, like any reversing vehicle.
    const direction = vF < 0 ? -1 : 1;
    this.rYawRate = steer * t.maxYawRate * lowSpeed * highSpeed * air * direction;
    this.rHeading = wrapAngle(this.rHeading + this.rYawRate * h);
  }

  /**
   * Sleigh runner forces for one substep: very low lateral grip (the slide),
   * a slide-angle-dependent recovery grip (the anti-spin "Santa magic"), and
   * light runner drag. Airborne, the runners do nothing.
   */
  private stepSleighRunners(h: number, handbrake: boolean): void {
    if (!this.grounded) return;
    const t = this.tuning;
    const fx = this.sfx;
    const fz = this.sfz;
    // Right of facing (fx, fz) is (-fz, fx).
    let vF = this.svx * fx + this.svz * fz;
    let vL = this.svx * -fz + this.svz * fx;

    // Grip: icy base (lower with handbrake) plus recovery grip that ramps in at large slide angles.
    const baseGrip = handbrake ? t.sleighHandbrakeGrip : t.sleighGrip;
    const recovery = t.slipRecoveryGrip * smoothstep(t.slipRecoveryStart, t.slipRecoveryFull, this.slideAngleRad);
    const before = Math.hypot(vF, vL);
    vL *= Math.exp(-(baseGrip + recovery) * h);
    const after = Math.hypot(vF, vL);
    if (after > EPSILON && vF > 0) {
      // Redirect most scrubbed speed forward: the sleigh slides, it doesn't scrub to a halt.
      const kept = after + (before - after) * t.sleighSlideSpeedRetention;
      const scale = kept / after;
      vF *= scale;
      vL *= scale;
    }

    // Longitudinal: light runner drag, plus handbrake drag. Drag never reverses the motion.
    const drag = t.runnerDrag + (handbrake ? t.handbrakeDrag : 0);
    vF = approach(vF, 0, drag * h);

    this.svx = vF * fx - vL * fz;
    this.svz = vF * fz + vL * fx;
  }

  /**
   * Project the rigid tongue: (1) distance hitch↔sleigh = `hitchLength`,
   * split by `rudolphShare`; (2) clamp the tongue's angle to Rudolph's
   * backward axis to `maxHitchAngle` (sleigh-only, so steering stays crisp).
   * Hitch rotation from Rudolph's heading is treated as fixed during the solve.
   */
  private solveHitch(rudolphShare: number): void {
    const t = this.tuning;
    const bx = -Math.sin(this.rHeading); // Rudolph's backward axis
    const bz = Math.cos(this.rHeading);

    // (1) Distance constraint. Moving Rudolph moves the hitch by the same amount.
    let hx = this.rx + bx * t.hitchOffset;
    let hz = this.rz + bz * t.hitchOffset;
    let dx = this.sx - hx;
    let dz = this.sz - hz;
    let dist = Math.hypot(dx, dz);
    if (dist < EPSILON) {
      // Degenerate overlap (only via teleports): push the sleigh straight back.
      dx = bx;
      dz = bz;
      dist = 1;
      this.sx = hx + bx * t.hitchLength;
      this.sz = hz + bz * t.hitchLength;
    } else {
      const error = dist - t.hitchLength;
      const nx = dx / dist;
      const nz = dz / dist;
      this.rx += nx * error * rudolphShare;
      this.rz += nz * error * rudolphShare;
      this.sx -= nx * error * (1 - rudolphShare);
      this.sz -= nz * error * (1 - rudolphShare);
    }

    // (2) Hitch-angle limit: rotate the sleigh about the hitch back inside the cone.
    hx = this.rx + bx * t.hitchOffset;
    hz = this.rz + bz * t.hitchOffset;
    dx = this.sx - hx;
    dz = this.sz - hz;
    dist = Math.hypot(dx, dz);
    if (dist < EPSILON) return;
    const ux = dx / dist;
    const uz = dz / dist;
    const angle = Math.atan2(bx * uz - bz * ux, bx * ux + bz * uz);
    if (Math.abs(angle) > t.maxHitchAngle) {
      const limited = Math.sign(angle) * t.maxHitchAngle;
      const c = Math.cos(limited);
      const s = Math.sin(limited);
      // Rotate b by `limited` in the same handedness atan2(cross, dot) measured.
      const rx = bx * c - bz * s;
      const rz = bx * s + bz * c;
      this.sx = hx + rx * dist;
      this.sz = hz + rz * dist;
    }
  }

  /**
   * Airborne tow: blends the sleigh toward the point `hitchLength` straight
   * behind the hitch (frame-rate independent) and matches Rudolph's velocity.
   */
  private alignSleighBehindRudolph(h: number): void {
    const t = this.tuning;
    const bx = -Math.sin(this.rHeading); // Rudolph's backward axis
    const bz = Math.cos(this.rHeading);
    const targetX = this.rx + bx * (t.hitchOffset + t.hitchLength);
    const targetZ = this.rz + bz * (t.hitchOffset + t.hitchLength);
    const alpha = 1 - Math.exp(-t.airAlignRate * h);
    this.sx += (targetX - this.sx) * alpha;
    this.sz += (targetZ - this.sz) * alpha;
    this.svx = this.rvx;
    this.svz = this.rvz;
    this.refreshSleighFrame();
  }

  /** Recompute sleigh facing (toward the hitch), lateral speed and slide angle. */
  private refreshSleighFrame(): void {
    const t = this.tuning;
    const hx = this.rx - Math.sin(this.rHeading) * t.hitchOffset;
    const hz = this.rz + Math.cos(this.rHeading) * t.hitchOffset;
    const dx = hx - this.sx;
    const dz = hz - this.sz;
    const dist = Math.hypot(dx, dz);
    if (dist > EPSILON) {
      this.sfx = dx / dist;
      this.sfz = dz / dist;
    }
    const vF = this.svx * this.sfx + this.svz * this.sfz;
    const vL = this.svx * -this.sfz + this.svz * this.sfx;
    this.sleighLateralSpeed = vL;
    this.slideAngleRad = Math.hypot(vF, vL) > SLIDE_ANGLE_MIN_SPEED ? Math.abs(Math.atan2(vL, vF)) : 0;
  }

  /**
   * Vertical motion for one substep.
   *
   * - **Hop**: ballistic under full gravity (unchanged from the playtested hop).
   * - **Magic flight** (`gliding`): hold the jump button in the air (from the
   *   hop's apex on) and Rudolph climbs at up to `climbSpeed` while Christmas
   *   Spirit lasts, easing to a hover under `maxAltitude`.
   * - **Float down**: once high (`highFlightHeight` over the ground), letting
   *   go eases into a gentle `highDescentSpeed` sink instead of dropping.
   *
   * The ground is `groundY` (a roof or the snow), so he lands on rooftops; a
   * grounded rig whose surface falls away (driving off a roof) goes airborne.
   */
  private stepVertical(h: number, jumpHeld: boolean, diveHeld: boolean): void {
    const t = this.tuning;
    // A dive needs a fresh press in the air: a slide held through a ramp
    // launch (to land drifting) must not cut the jump short.
    if (this.grounded || !diveHeld) this.diveArmed = !this.grounded;
    if (this.grounded) {
      if (this.height > this.groundY + ROOF_EDGE_DROP) {
        // Drove off a roof edge: airborne, starting level.
        this.grounded = false;
        this.vy = 0;
      } else {
        this.height = this.groundY; // follow small steps up/down while driving
        return;
      }
    }

    // Flight state machine: start on held + at/after the apex + enough magic; stop on release or empty gauge.
    // Diving overrides the climb.
    this.diving = this.diveArmed && diveHeld;
    if (this.gliding) {
      if (!jumpHeld || this.magicLevel <= 0 || this.diving) this.gliding = false;
    } else if (jumpHeld && !this.diving && this.vy <= 0 && this.magicLevel >= t.glideMinMagicToStart) {
      this.gliding = true;
    }
    const altitude = this.height - this.groundY;
    if (altitude > t.highFlightHeight) this.highFlight = true;

    if (this.diving) {
      // Swoop down, flaring near the ground into a soft touchdown.
      const sink = Math.min(t.diveSpeed, t.diveFlareBase + t.diveFlarePerMetre * Math.max(0, altitude));
      this.vy += (-sink - this.vy) * smoothingFactor(t.diveResponse, h);
    } else if (this.gliding) {
      this.magicLevel = Math.max(0, this.magicLevel - t.glideDrainPerSecond * h);
      // Climb, fading to a hover in the band under the ceiling.
      const headroom = THREE.MathUtils.clamp((t.maxAltitude - this.height) / t.climbCeilingBand, 0, 1);
      this.vy += (t.climbSpeed * headroom - this.vy) * smoothingFactor(t.climbResponse, h);
    } else if (this.highFlight && this.vy <= 0) {
      // Let go up high: float down gently (no Spirit cost) rather than plummet. Rising (a ramp launch,
      // or coasting up after a climb) stays ballistic so launches keep their full height.
      this.vy += (-t.highDescentSpeed - this.vy) * smoothingFactor(t.descentResponse, h);
    } else {
      this.vy -= t.gravity * h;
    }

    this.height += this.vy * h;
    if (this.height <= this.groundY && this.vy <= 0) this.land();
  }

  /** Touch down: clamp to the ground and start a landing squash scaled by impact speed. */
  private land(): void {
    const t = this.tuning;
    const impactSpeed = Math.max(0, -this.vy);
    this.height = this.groundY;
    this.vy = 0;
    this.grounded = true;
    this.gliding = false;
    this.highFlight = false;
    this.diving = false;
    this.squashAmount = Math.min(t.maxSquash, impactSpeed * t.squashPerImpactSpeed);
    this.squashTime = 0;
  }

  /** Smoothly steer the camera heading toward the travel/heading blend. */
  private updateCameraHeading(dt: number): void {
    const t = this.tuning;
    let target = this.rHeading;
    const speed = this.speed;
    const fx = Math.sin(this.rHeading);
    const fz = -Math.cos(this.rHeading);
    // Only trust the travel direction when moving forward; reversing would flip the camera.
    if (speed > EPSILON && this.svx * fx + this.svz * fz > 0) {
      const weight = t.cameraVelocityWeight * smoothstep(0, t.cameraVelocityFullSpeed, speed);
      target = this.rHeading + wrapAngle(headingOf(this.svx, this.svz) - this.rHeading) * weight;
    }
    this.cameraHeading = wrapAngle(
      this.cameraHeading + wrapAngle(target - this.cameraHeading) * smoothingFactor(t.cameraHeadingSmoothing, dt),
    );
  }

  /**
   * Reflect (vx, vz) off a wall with normal (nx, nz): icy restitution on the
   * normal component, light friction on the tangent. Writes the result to
   * the module-scoped `bounceX/Z` (no allocation) and returns the impact speed.
   */
  private bounce(vx: number, vz: number, nx: number, nz: number): number {
    const t = this.tuning;
    const vn = vx * nx + vz * nz;
    if (vn >= 0) {
      // Already moving away: positional fix only.
      bounceX = vx;
      bounceZ = vz;
      return 0;
    }
    let tx = vx - vn * nx;
    let tz = vz - vn * nz;
    // Coulomb friction: tangential loss bounded by the normal impulse (−vn · (1 + e)).
    const tangentSpeed = Math.hypot(tx, tz);
    if (tangentSpeed > EPSILON) {
      const loss = Math.min(tangentSpeed, t.wallFriction * -vn * (1 + t.wallRestitution));
      const keep = (tangentSpeed - loss) / tangentSpeed;
      tx *= keep;
      tz *= keep;
    }
    bounceX = tx - vn * t.wallRestitution * nx;
    bounceZ = tz - vn * t.wallRestitution * nz;
    return -vn;
  }

  /**
   * After the sleigh is pushed out of a wall, restore the tongue length by
   * sliding the sleigh along the wall tangent (so it doesn't re-enter the
   * wall). If no point on the tangent line is at `hitchLength` from the
   * hitch, slide to the closest point and drag Rudolph by the remainder.
   */
  private restoreTongueAlongWall(nx: number, nz: number): void {
    const t = this.tuning;
    const tx = -nz;
    const tz = nx;
    const hx = this.rx - Math.sin(this.rHeading) * t.hitchOffset;
    const hz = this.rz + Math.cos(this.rHeading) * t.hitchOffset;
    const dx = this.sx - hx;
    const dz = this.sz - hz;
    // Solve |d + s·t|² = L² → s² + 2(d·t)s + (|d|² − L²) = 0.
    const dt = dx * tx + dz * tz;
    const c = dx * dx + dz * dz - t.hitchLength * t.hitchLength;
    const disc = dt * dt - c;
    if (disc >= 0) {
      const root = Math.sqrt(disc);
      const s1 = -dt + root;
      const s2 = -dt - root;
      const s = Math.abs(s1) < Math.abs(s2) ? s1 : s2;
      this.sx += tx * s;
      this.sz += tz * s;
    } else {
      // Closest approach on the tangent line, then Rudolph is pulled toward the sleigh by what's left.
      this.sx += tx * -dt;
      this.sz += tz * -dt;
      const ex = this.sx - hx;
      const ez = this.sz - hz;
      const dist = Math.hypot(ex, ez);
      if (dist > EPSILON) {
        const error = dist - t.hitchLength;
        this.rx += (ex / dist) * error;
        this.rz += (ez / dist) * error;
      }
    }
  }

  /** True if every simulation scalar is finite. */
  private isStateFinite(): boolean {
    const sum =
      this.rx + this.rz + this.rHeading + this.rvx + this.rvz +
      this.sx + this.sz + this.svx + this.svz + this.height + this.vy + this.magicLevel + this.cameraHeading;
    return Number.isFinite(sum);
  }

  // ---------------------------------------------------------------------------
  // Visuals (never feed back into the simulation)
  // ---------------------------------------------------------------------------

  /** Start a decaying collision wobble on actor `index`, tipping away from the wall. */
  private kickWobble(index: number, impact: number, nx: number, nz: number): void {
    const t = this.tuning;
    if (impact <= 0) return;
    // Which side was hit, in the actor's frame: + = wall normal points to the actor's right.
    const rightX = index === 0 ? Math.cos(this.rHeading) : -this.sfz;
    const rightZ = index === 0 ? Math.sin(this.rHeading) : this.sfx;
    const side = nx * rightX + nz * rightZ >= 0 ? 1 : -1;
    const amp = Math.min(t.maxWobble, impact * t.wobblePerImpact) * side;
    if (index === 0) {
      this.rudolphWobbleAmp = amp;
      this.rudolphWobbleTime = 0;
    } else {
      this.sleighWobbleAmp = amp;
      this.sleighWobbleTime = 0;
    }
  }

  /** Decaying sine wobble angle (rad) at `time` seconds after an impact of amplitude `amp`. */
  private wobbleAngle(amp: number, time: number): number {
    const t = this.tuning;
    if (!Number.isFinite(time)) return 0;
    return amp * Math.exp(-t.wobbleDecay * time) * Math.sin(TWO_PI * t.wobbleFrequency * time);
  }

  /**
   * Advance every visual-only quantity: measured accelerations → smoothed
   * roll/pitch/lean targets, runner lift, head lead, squash, wobble timers,
   * gallop phase and glide bob. All smoothing is exponential in `dt`.
   */
  private updateVisualState(dt: number, steer: number): void {
    const t = this.tuning;
    const accelK = smoothingFactor(t.accelSmoothing, dt);
    const poseK = smoothingFactor(t.poseSmoothing, dt);
    const maxA = t.maxVisualAccel;

    // Measured accelerations from this frame's velocity change (zeroed in the air), split in each actor's
    // *travel* frame: F = speed change (pitch), L = centripetal, + = toward the right (roll/lean).
    // The travel frame matters for the sleigh: in a slide its facing is rotated inward, so projecting on
    // the facing would leak cornering into pitch.
    const inv = 1 / dt;
    const rax = (this.rvx - this.prevRvx) * inv;
    const raz = (this.rvz - this.prevRvz) * inv;
    const sax = (this.svx - this.prevSvx) * inv;
    const saz = (this.svz - this.prevSvz) * inv;
    this.prevRvx = this.rvx;
    this.prevRvz = this.rvz;
    this.prevSvx = this.svx;
    this.prevSvz = this.svz;
    const g = this.grounded ? 1 : 0;
    travelFrame(this.rvx, this.rvz, Math.sin(this.rHeading), -Math.cos(this.rHeading));
    this.rAccF += (clampMagnitude((rax * frameFX + raz * frameFZ) * g, maxA) - this.rAccF) * accelK;
    this.rAccL += (clampMagnitude((rax * -frameFZ + raz * frameFX) * g, maxA) - this.rAccL) * accelK;
    travelFrame(this.svx, this.svz, this.sfx, this.sfz);
    this.sAccF += (clampMagnitude((sax * frameFX + saz * frameFZ) * g, maxA) - this.sAccF) * accelK;
    this.sAccL += (clampMagnitude((sax * -frameFZ + saz * frameFX) * g, maxA) - this.sAccL) * accelK;

    // Sleigh body rolls outward (+aL = accelerating right → top tips left = +Z rotation) and pitches nose-up on accel.
    const bodyRollTarget = THREE.MathUtils.clamp(this.sAccL * t.sleighRollPerLateralAccel, -t.maxSleighBodyRoll, t.maxSleighBodyRoll);
    this.sleighBodyRoll += (bodyRollTarget - this.sleighBodyRoll) * poseK;
    const airPitch = this.grounded ? 0 : this.vy * t.airPitchPerVerticalSpeed;
    const sleighPitchTarget = THREE.MathUtils.clamp(this.sAccF * t.pitchPerAccel + airPitch, -t.maxPitch, t.maxPitch);
    this.sleighPitch += (sleighPitchTarget - this.sleighPitch) * poseK;

    // Runner lift on extreme slides: tips toward the slide direction (sliding right → right runner down → −Z).
    const liftAmount = this.grounded
      ? smoothstep(t.runnerLiftStart, t.runnerLiftFull, this.slideAngleRad) * t.maxRunnerLift
      : 0;
    const liftTarget = -Math.sign(this.sleighLateralSpeed) * liftAmount;
    this.runnerLift += (liftTarget - this.runnerLift) * poseK;

    // Rudolph leans into the turn (+aL → top tips right → −Z) and pitches with his own acceleration.
    const leanTarget = THREE.MathUtils.clamp(-this.rAccL * t.rudolphLeanPerLateralAccel, -t.maxRudolphLean, t.maxRudolphLean);
    this.rudolphLean += (leanTarget - this.rudolphLean) * poseK;
    const rudolphPitchTarget = THREE.MathUtils.clamp(this.rAccF * t.pitchPerAccel + airPitch, -t.maxPitch, t.maxPitch);
    this.rudolphPitch += (rudolphPitchTarget - this.rudolphPitch) * poseK;

    // Head leads the turn: driven by steer (anticipation) and yaw rate (follow-through). Right = −Y rotation.
    const headTarget = THREE.MathUtils.clamp(
      -(this.rYawRate * t.headLeadPerYawRate + steer * t.headLeadPerSteer),
      -t.maxHeadLead,
      t.maxHeadLead,
    );
    this.headLead += (headTarget - this.headLead) * poseK;

    // Timers: squash, wobbles.
    if (this.squashTime < t.squashDuration) this.squashTime += dt;
    if (Number.isFinite(this.sleighWobbleTime)) this.sleighWobbleTime += dt;
    if (Number.isFinite(this.rudolphWobbleTime)) this.rudolphWobbleTime += dt;

    // Gait: gallop phase from distance travelled on the ground only. In the
    // air (hop, ramp or glide) Rudolph holds a steady flying pose with legs
    // tucked — playtest: galloping/paddling mid-air read as hopping.
    const rudolphSpeed = Math.hypot(this.rvx, this.rvz);
    if (this.grounded) {
      this.gallopPhase += rudolphSpeed * t.gallopCyclesPerMetre * TWO_PI * dt;
    }
    this.gallopPhase = THREE.MathUtils.euclideanModulo(this.gallopPhase, TWO_PI);
    const tuckTarget = this.grounded ? 0 : 1;
    this.legTuck += (tuckTarget - this.legTuck) * smoothingFactor(LEG_TUCK_RATE, dt);

    // Glide bob blends in/out so a glide starting or ending never pops.
    this.glideBlend += ((this.gliding ? 1 : 0) - this.glideBlend) * smoothingFactor(GLIDE_BLEND_RATE, dt);
    this.glideClock = THREE.MathUtils.euclideanModulo(this.glideClock + dt, 1000);

    if (this.usesHeroModels) this.updateSteppedPoses(dt, rudolphSpeed);
  }

  /**
   * Hero-model character animation "on twos": advance smooth phases every frame,
   * but only sample them into the applied poses every {@link POSE_STEP} (12 fps).
   */
  private updateSteppedPoses(dt: number, rudolphSpeed: number): void {
    const t = this.tuning;
    // Gallop phase: speed-driven on the ground but capped (see MODEL_GALLOP_MAX_HZ); a steady
    // MODEL_AIR_GALLOP_HZ in the air. The walk phase only advances on the ground.
    if (this.grounded) {
      this.modelGallopPhase += Math.min(rudolphSpeed * t.gallopCyclesPerMetre, MODEL_GALLOP_MAX_HZ) * TWO_PI * dt;
      this.modelWalkPhase = THREE.MathUtils.euclideanModulo(this.modelWalkPhase + rudolphSpeed * MODEL_WALK_CYCLES_PER_METRE * dt, 1);
    } else {
      this.modelGallopPhase += MODEL_AIR_GALLOP_HZ * TWO_PI * dt;
    }
    this.modelGallopPhase = THREE.MathUtils.euclideanModulo(this.modelGallopPhase, TWO_PI);
    this.modelIdleTime = THREE.MathUtils.euclideanModulo(this.modelIdleTime + dt, 1000);
    this.santaBouncePhase = THREE.MathUtils.euclideanModulo(this.santaBouncePhase + SANTA_BOUNCE_HZ * TWO_PI * dt, TWO_PI);

    this.poseClock += dt;
    if (this.poseClock < POSE_STEP) return;
    this.poseClock %= POSE_STEP;

    // Rudolph: idle → walk → gallop by speed on the ground; airborne (legTuck → 1)
    // he gallops on thin air, stretched toward the leap pose, nose up a touch.
    const rig = this.rudolphModel.rig;
    if (rig) {
      const pose = this.rudolphPose;
      const ground = 1 - this.legTuck;
      const gallop = THREE.MathUtils.smoothstep(rudolphSpeed, MODEL_GALLOP_BLEND[0], MODEL_GALLOP_BLEND[1]);
      const walk = THREE.MathUtils.smoothstep(rudolphSpeed, MODEL_WALK_BLEND[0], MODEL_WALK_BLEND[1]) * (1 - gallop);
      pose.gallop = gallop * ground + this.legTuck * (1 - MODEL_AIR_LEAP_SHARE);
      pose.walk = walk * ground;
      pose.idle = (1 - gallop - walk) * ground;
      pose.flight = this.legTuck * MODEL_AIR_LEAP_SHARE;
      pose.gallopPhase = this.modelGallopPhase / TWO_PI;
      pose.walkPhase = this.modelWalkPhase;
      pose.idleTime = this.modelIdleTime;
      pose.headYaw = this.headLead;
      rig.setPose(pose);
    }
    this.steppedGallopRock = MODEL_JUMP_PITCH * this.legTuck;

    // Santa: runner-chatter bounce on the ground, and the counter-lean into the turn through his spine.
    const bounceScale = this.grounded ? Math.min(this.speed / SANTA_BOUNCE_FULL_SPEED, 1) : 0;
    this.steppedSantaBounce = Math.abs(Math.sin(this.santaBouncePhase)) * SANTA_BOUNCE * bounceScale;
    const sleighWobble = this.wobbleAngle(this.sleighWobbleAmp, this.sleighWobbleTime);
    this.steppedSantaLean = -(this.sleighBodyRoll + this.runnerLift + sleighWobble) * t.santaCounterLean;
  }

  /** Push simulation state into the collision bodies and the public `position`. */
  private syncBodies(): void {
    this.position.set(this.sx, this.height, this.sz);
    this.rudolphBody.radius = this.tuning.rudolphRadius;
    this.sleighBody.radius = this.tuning.sleighRadius;
    this.rudolphBody.position.set(this.rx, this.tuning.rudolphRadius + this.height, this.rz);
    this.sleighBody.position.set(this.sx, this.tuning.sleighRadius + this.height, this.sz);
  }

  /** Apply the current simulation + visual state to the scene graph (no smoothing here). */
  private syncModel(): void {
    const t = this.tuning;
    const sm = this.sleighModel;
    const rm = this.rudolphModel;

    // Landing squash: decaying 3/4-period cosine (squash, overshoot into stretch, settle), volume-preserving.
    let scaleY = 1;
    if (this.squashTime < t.squashDuration) {
      const progress = Math.min(this.squashTime / t.squashDuration, 1);
      scaleY = 1 - this.squashAmount * (1 - progress) * Math.cos(progress * Math.PI * 1.5);
    }
    const scaleXZ = 1 / Math.sqrt(scaleY);

    const bobPhase = TWO_PI * t.glideBobFrequency * this.glideClock;
    const bobSleigh = Math.sin(bobPhase) * t.glideBobAmplitude * this.glideBlend;
    const bobRudolph = Math.sin(bobPhase + GLIDE_BOB_PHASE_LEAD) * t.glideBobAmplitude * this.glideBlend;

    // --- Sleigh ---
    sm.root.position.set(this.sx, this.height + bobSleigh, this.sz);
    sm.root.rotation.y = -headingOf(this.sfx, this.sfz);
    const sleighWobble = this.wobbleAngle(this.sleighWobbleAmp, this.sleighWobbleTime);
    const liftRoll = this.runnerLift + sleighWobble;
    sm.lift.rotation.set(this.sleighPitch, sleighWobble * 0.5, liftRoll);
    // Raise by the amount the lower runner would sink, so it stays on the snow and the other one lifts.
    sm.lift.position.y = sm.runnerHalfTrack * Math.sin(Math.abs(liftRoll));
    sm.lift.scale.set(scaleXZ, scaleY, scaleXZ);
    sm.body.rotation.z = this.sleighBodyRoll;
    if (sm.seatedSanta) {
      // The hero sleigh is one mesh (runners included) rolling about its ground centre: raise it by
      // what the low runner would sink, like the lift group does for runner lift.
      sm.body.position.y = sm.runnerHalfTrack * Math.sin(Math.abs(this.sleighBodyRoll));
      // Santa counter-leans through his spine (legs stay seated), on twos.
      sm.seatedSanta.setPose(this.steppedSantaLean, this.steppedSantaBounce);
    } else {
      // Santa counter-leans against the whole roll, ending up leaning into the turn.
      sm.santa.rotation.z = -(this.sleighBodyRoll + liftRoll) * t.santaCounterLean;
    }

    // --- Rudolph ---
    rm.root.position.set(this.rx, this.height + bobRudolph, this.rz);
    rm.root.rotation.y = -this.rHeading;
    const rudolphWobble = this.wobbleAngle(this.rudolphWobbleAmp, this.rudolphWobbleTime);
    // (The hero stag turns his head through the neck bone, on twos: see updateSteppedPoses.)
    rm.lean.rotation.set(this.rudolphPitch, rudolphWobble * 0.5, this.rudolphLean + rudolphWobble);
    rm.lean.scale.set(scaleXZ, scaleY, scaleXZ);
    if (rm.head) rm.head.rotation.y = this.headLead;
    if (rm.gait) {
      // Stepped flight pitch (12 fps samples from updateSteppedPoses); nose-up = +X rotation for a -Z-facing actor.
      rm.gait.rotation.x = this.steppedGallopRock;
    }
    const swing = t.gallopLegSwing * Math.max(Math.min(Math.hypot(this.rvx, this.rvz) / GALLOP_FULL_SWING_SPEED, 1), this.glideBlend);
    for (let i = 0; i < rm.legs.length; i++) {
      const leg = rm.legs[i];
      // Rotary gallop: fronts lead, backs trail half a cycle; small left/right offset.
      const offset = (i < 2 ? 0 : Math.PI) + (i % 2) * 0.6;
      const gait = Math.sin(this.gallopPhase + offset) * swing;
      // Jump tuck: front legs fold back under the chest, hind legs fold forward under the belly.
      const tuck = (i < 2 ? -1 : 1) * LEG_TUCK_ANGLE * this.legTuck;
      leg.rotation.x = gait * (1 - this.legTuck) + tuck;
    }

    // --- Harness: straps stretched between world-space anchors ---
    for (let i = 0; i < this.harness.straps.length; i++) {
      const pair = this.harness.anchors[i];
      pair[0].getWorldPosition(scratchA);
      pair[1].getWorldPosition(scratchB);
      stretchStrap(this.harness.straps[i], scratchA, scratchB);
    }
  }
}

// =============================================================================
// Procedural placeholder models (one function per actor; hero models replace these)
// =============================================================================

/** Tracks every geometry/material created so the rig can dispose them. */
class ModelKit {
  constructor(
    private readonly geometries: THREE.BufferGeometry[],
    private readonly materials: THREE.Material[],
  ) {}

  /** Register a geometry for disposal and return it. */
  geometry<T extends THREE.BufferGeometry>(geometry: T): T {
    this.geometries.push(geometry);
    return geometry;
  }

  /** Create a tracked MeshStandardMaterial (the toon pass converts these automatically). */
  material(params: THREE.MeshStandardMaterialParameters): THREE.MeshStandardMaterial {
    const material = new THREE.MeshStandardMaterial(params);
    this.materials.push(material);
    return material;
  }

  /** Create a shadow-casting mesh at (x, y, z) under `parent`. */
  mesh(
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

  /** Create an empty marker object (harness anchor) at (x, y, z) under `parent`. */
  anchor(parent: THREE.Object3D, x: number, y: number, z: number, name: string): THREE.Object3D {
    const anchor = new THREE.Object3D();
    anchor.name = name;
    anchor.position.set(x, y, z);
    parent.add(anchor);
    return anchor;
  }
}

/** Animated parts of the sleigh model. Local -Z is forward; origin = ground point at the sleigh centre. */
interface SleighModel {
  /** World placement: position + yaw. */
  root: THREE.Group;
  /** Whole-sleigh pitch, runner-lift roll, wobble and squash (runners included). */
  lift: THREE.Group;
  /** Tub + Santa + sack: rolls on the runners ("suspension"). */
  body: THREE.Group;
  /** Santa's counter-lean pivot (at the seat). */
  santa: THREE.Group;
  /** Front corners of the tub where the harness traces attach: [left, right]. */
  traceAnchors: readonly [THREE.Object3D, THREE.Object3D];
  /** Santa's hands where the reins start: [left, right]. */
  reinAnchors: readonly [THREE.Object3D, THREE.Object3D];
  /** Lateral offset (m) of each runner from the centre line; the roll pivots' sink compensation. */
  runnerHalfTrack: number;
  /** The posed hero Santa (bone-driven lean/bounce), or null for the placeholder (group lean). */
  seatedSanta: SeatedSanta | null;
}

/**
 * Build the sleigh placeholder: tub, trim, seat back, prow, runners with
 * curls, posts, gift sack, and Santa (22 meshes).
 */
function buildSleighModel(kit: ModelKit): SleighModel {
  const red = kit.material({ color: '#b3202a', roughness: 0.45, metalness: 0.1 });
  const wood = kit.material({ color: '#5a3820', roughness: 0.8 });
  const gold = kit.material({ color: '#d4a640', roughness: 0.35, metalness: 0.6 });
  const cream = kit.material({ color: '#f2e9d8', roughness: 0.9 });
  const skin = kit.material({ color: '#f1c7a5', roughness: 0.7 });
  const black = kit.material({ color: '#1c1a18', roughness: 0.6 });
  const sackCloth = kit.material({ color: '#a8875a', roughness: 0.95 });

  const root = new THREE.Group();
  root.name = 'sleigh';
  const lift = new THREE.Group();
  lift.name = 'sleighLift';
  root.add(lift);
  const body = new THREE.Group();
  body.name = 'sleighBody';
  // Body rolls about the runner-top height, like a tub on springs.
  body.position.y = 0.45;
  lift.add(body);
  const by = -0.45; // offset to author body parts in ground-relative heights

  // Chassis: runners, curls, posts (8 meshes) — stay planted when the body rolls.
  const runnerLength = 2.2;
  const runnerZ = -0.05;
  const runnerFrontZ = runnerZ - runnerLength / 2;
  const runnerY = 0.06;
  const curlRadius = 0.22;
  const runnerGeometry = kit.geometry(new THREE.BoxGeometry(0.06, 0.06, runnerLength));
  // Half torus rotated so the arc runs from the runner tip forward and up over the top.
  const curlGeometry = kit.geometry(
    new THREE.TorusGeometry(curlRadius, 0.03, 6, 12, Math.PI).rotateZ(-Math.PI / 2).rotateY(Math.PI / 2),
  );
  const postGeometry = kit.geometry(new THREE.BoxGeometry(0.06, 0.4, 0.06));
  for (const side of [-1, 1]) {
    const x = RUNNER_HALF_TRACK * side;
    kit.mesh(lift, runnerGeometry, gold, x, runnerY, runnerZ, 'runner');
    kit.mesh(lift, curlGeometry, gold, x, runnerY + curlRadius, runnerFrontZ, 'runnerCurl');
    for (const zOffset of [-0.55, 0.55]) kit.mesh(lift, postGeometry, wood, x, 0.28, runnerZ + zOffset, 'post');
  }

  // Tub, trim, seat back, prow, sack (5 meshes).
  kit.mesh(body, kit.geometry(new THREE.BoxGeometry(1.1, 0.5, 1.7)), red, 0, 0.6 + by, 0, 'tub');
  kit.mesh(body, kit.geometry(new THREE.BoxGeometry(1.14, 0.08, 1.74)), gold, 0, 0.86 + by, 0, 'trim');
  kit.mesh(body, kit.geometry(new THREE.BoxGeometry(1.1, 0.75, 0.14)), red, 0, 0.98 + by, 0.8, 'seatBack');
  const prow = kit.mesh(body, kit.geometry(new THREE.BoxGeometry(1.1, 0.12, 0.5)), red, 0, 0.88 + by, -0.9, 'prow');
  prow.rotation.x = 0.5; // tilted up like a sleigh prow
  const sack = kit.mesh(body, kit.geometry(new THREE.SphereGeometry(0.36, 12, 10)), sackCloth, 0.15, 1.12 + by, 0.6, 'giftSack');
  sack.scale.set(1, 1.15, 0.9);

  // Santa (9 meshes), pivoting at the seat so his counter-lean reads from the hips.
  const santa = new THREE.Group();
  santa.name = 'santa';
  santa.position.set(0, 0.85 + by, 0.15);
  body.add(santa);
  const sy = -0.85; // author Santa in ground-relative heights
  const torso = kit.mesh(santa, kit.geometry(new THREE.SphereGeometry(0.34, 14, 12)), red, 0, 1.15 + sy, 0, 'torso');
  torso.scale.y = 1.1;
  kit.mesh(santa, kit.geometry(new THREE.CylinderGeometry(0.335, 0.335, 0.08, 14)), black, 0, 1.08 + sy, 0, 'belt');
  kit.mesh(santa, kit.geometry(new THREE.SphereGeometry(0.19, 14, 12)), skin, 0, 1.6 + sy, 0, 'head');
  const beard = kit.mesh(santa, kit.geometry(new THREE.SphereGeometry(0.16, 12, 10)), cream, 0, 1.5 + sy, -0.09, 'beard');
  beard.scale.set(1, 1.1, 0.7);
  kit.mesh(santa, kit.geometry(new THREE.ConeGeometry(0.2, 0.42, 14)), red, 0, 1.9 + sy, 0, 'hat');
  kit.mesh(santa, kit.geometry(new THREE.CylinderGeometry(0.21, 0.21, 0.07, 14)), cream, 0, 1.71 + sy, 0, 'hatBrim');
  kit.mesh(santa, kit.geometry(new THREE.SphereGeometry(0.06, 8, 6)), cream, 0, 2.12 + sy, 0, 'pompom');
  const armGeometry = kit.geometry(new THREE.CapsuleGeometry(0.08, 0.32, 4, 8));
  for (const side of [-1, 1]) {
    const arm = kit.mesh(santa, armGeometry, red, 0.3 * side, 1.18 + sy, -0.18, 'arm');
    arm.rotation.x = -1.1; // reaching forward-down to hold the reins
  }

  const traceAnchors = [
    kit.anchor(body, -0.5, 0.55 + by, -0.85, 'traceAnchorL'),
    kit.anchor(body, 0.5, 0.55 + by, -0.85, 'traceAnchorR'),
  ] as const;
  const reinAnchors = [
    kit.anchor(santa, -0.3, 1.02 + sy, -0.38, 'reinAnchorL'),
    kit.anchor(santa, 0.3, 1.02 + sy, -0.38, 'reinAnchorR'),
  ] as const;

  return { root, lift, body, santa, traceAnchors, reinAnchors, runnerHalfTrack: RUNNER_HALF_TRACK, seatedSanta: null };
}

/** Animated parts of Rudolph's model. Local -Z is forward; origin = ground point under his centre. */
interface RudolphModel {
  /** World placement: position + yaw. */
  root: THREE.Group;
  /** Lean, pitch, wobble and squash. */
  lean: THREE.Group;
  /** Neck + head pivot (at the shoulders), yawed to lead the turn; null on the hero stag (its neck bone turns). */
  head: THREE.Group | null;
  /** Hip/shoulder pivots: [front-left, front-right, back-left, back-right]; empty on the hero stag. */
  legs: readonly THREE.Group[];
  /** Hero stag only: stepped flight-pitch pivot under `lean`; null for the placeholder (leg swing instead). */
  gait: THREE.Group | null;
  /** Hero stag only: the rigged, animated model (gallop/walk/idle/leap clips). */
  rig: GallopingRudolph | null;
  /** Harness attachment at his flanks: [left, right]. */
  traceAnchors: readonly [THREE.Object3D, THREE.Object3D];
  /** Rein attachment at his head: [left, right]. */
  reinAnchors: readonly [THREE.Object3D, THREE.Object3D];
}

/**
 * Build Rudolph's placeholder: body, neck, head, glowing nose, antlers, four
 * hinged legs, tail (11 meshes).
 */
function buildRudolphModel(kit: ModelKit): RudolphModel {
  const fur = kit.material({ color: '#7a5232', roughness: 0.85 });
  const cream = kit.material({ color: '#f2e9d8', roughness: 0.9 });
  const antlerMat = kit.material({ color: '#d8c7a3', roughness: 0.7 });
  // Emissive intensity > 1 so the post-process bloom picks the nose up at night.
  const noseMat = kit.material({ color: '#ff2a2a', emissive: '#ff1a1a', emissiveIntensity: 3, roughness: 0.3 });

  const root = new THREE.Group();
  root.name = 'rudolph';
  const lean = new THREE.Group();
  lean.name = 'rudolphLean';
  root.add(lean);

  const body = kit.mesh(lean, kit.geometry(new THREE.CapsuleGeometry(0.24, 0.75, 4, 10)), fur, 0, 0.85, 0, 'deerBody');
  body.rotation.x = Math.PI / 2;
  kit.mesh(lean, kit.geometry(new THREE.SphereGeometry(0.07, 8, 6)), cream, 0, 0.95, 0.47, 'tail');

  // Head group pivots at the shoulders; children authored relative to it.
  const head = new THREE.Group();
  head.name = 'rudolphHead';
  head.position.set(0, 1.0, -0.35);
  lean.add(head);
  const neck = kit.mesh(head, kit.geometry(new THREE.CapsuleGeometry(0.11, 0.3, 4, 8)), fur, 0, 0.1, -0.1, 'neck');
  neck.rotation.x = -0.6; // top of neck tilted forward
  const deerHead = kit.mesh(head, kit.geometry(new THREE.SphereGeometry(0.17, 12, 10)), fur, 0, 0.32, -0.27, 'deerHead');
  deerHead.scale.z = 1.3;
  const nose = kit.mesh(head, kit.geometry(new THREE.SphereGeometry(0.07, 10, 8)), noseMat, 0, 0.3, -0.49, 'nose');
  nose.castShadow = false; // a glowing light source shouldn't cast a shadow blob
  const antlerGeometry = kit.geometry(new THREE.ConeGeometry(0.035, 0.38, 6));
  for (const side of [-1, 1]) {
    const antler = kit.mesh(head, antlerGeometry, antlerMat, 0.09 * side, 0.56, -0.2, 'antler');
    antler.rotation.z = -0.4 * side; // splay outward
  }

  // Legs hang from hip pivots so the gallop swings them from the top.
  const legGeometry = kit.geometry(new THREE.CylinderGeometry(0.05, 0.045, 0.6, 6));
  const legs: THREE.Group[] = [];
  for (const [x, z] of [[-0.13, -0.3], [0.13, -0.3], [-0.13, 0.3], [0.13, 0.3]] as const) {
    const hip = new THREE.Group();
    hip.name = 'hip';
    hip.position.set(x, 0.62, z);
    lean.add(hip);
    kit.mesh(hip, legGeometry, fur, 0, -0.3, 0, 'leg');
    legs.push(hip);
  }

  const traceAnchors = [
    kit.anchor(lean, -0.22, 0.8, 0.15, 'traceAnchorL'),
    kit.anchor(lean, 0.22, 0.8, 0.15, 'traceAnchorR'),
  ] as const;
  const reinAnchors = [
    kit.anchor(head, -0.12, 0.3, -0.2, 'reinAnchorL'),
    kit.anchor(head, 0.12, 0.3, -0.2, 'reinAnchorR'),
  ] as const;

  return { root, lean, head, legs, gait: null, rig: null, traceAnchors, reinAnchors };
}

// =============================================================================
// Hero models (loaded GLBs, fitted and posed by SleighModels.ts)
// =============================================================================

/**
 * Wrap the loaded sleigh and Santa in the {@link SleighModel} hierarchy.
 *
 * The sleigh is a single mesh (runners included), so it rides in `body` and
 * rolls with it; `body` pivots at the ground centre (see `syncModel`). Santa
 * sits at the seat: the `santa` group sits at the seat-back/cushion corner.
 */
function buildHeroSleighModel(kit: ModelKit, sleighSource: THREE.Object3D, santaSource: THREE.Object3D): SleighModel {
  const root = new THREE.Group();
  root.name = 'sleigh';
  const lift = new THREE.Group();
  lift.name = 'sleighLift';
  root.add(lift);
  const body = new THREE.Group();
  body.name = 'sleighBody';
  lift.add(body);

  // 3.0 m long, facing -Z, runners on y = 0 (SLEIGH_SCALE = 3.0 / 2.32 source length).
  const sleighMesh = fitToRig(sleighSource, SLEIGH_SCALE);
  sleighMesh.name = 'sleighModel';
  body.add(sleighMesh);
  // The rear panel faces the chase camera all shift: paint it like a 1930s coach panel.
  body.add(createRearPanelDecal());

  // Seat-back/cushion corner: cushion top 0.905 m, back face 0.32 m forward of the sleigh centre.
  const santa = new THREE.Group();
  santa.name = 'santa';
  santa.position.set(0, SLEIGH_LANDMARKS.seatY, SLEIGH_LANDMARKS.seatBackZ);
  body.add(santa);
  const seated = new SeatedSanta(santaSource);
  seated.object.position.copy(SeatedSanta.hipsOffsetFromSeat);
  santa.add(seated.object);

  const trace = SLEIGH_LANDMARKS.traceAnchor;
  const traceAnchors = [
    kit.anchor(body, -trace.x, trace.y, trace.z, 'traceAnchorL'),
    kit.anchor(body, trace.x, trace.y, trace.z, 'traceAnchorR'),
  ] as const;

  return {
    root,
    lift,
    body,
    santa,
    traceAnchors,
    reinAnchors: seated.hands,
    runnerHalfTrack: SLEIGH_LANDMARKS.runnerHalfTrack,
    seatedSanta: seated,
  };
}

/**
 * Wrap the loaded, rigged stag in the {@link RudolphModel} hierarchy and give
 * him his glowing red nose. Nose and reins ride the head bone, the traces the
 * chest bone, so the harness follows the gallop.
 */
function buildHeroRudolphModel(kit: ModelKit, source: THREE.Object3D, clips: readonly THREE.AnimationClip[]): RudolphModel {
  const root = new THREE.Group();
  root.name = 'rudolph';
  const lean = new THREE.Group();
  lean.name = 'rudolphLean';
  root.add(lean);
  const gait = new THREE.Group();
  gait.name = 'rudolphGait';
  lean.add(gait);

  const rig = new GallopingRudolph(source, clips);
  gait.add(rig.object);

  // The nose: emissive intensity > 1 so the post-process bloom picks it up at night.
  const noseMat = kit.material({ color: '#ff2a2a', emissive: '#ff1a1a', emissiveIntensity: NOSE_EMISSIVE_INTENSITY, roughness: 0.3 });
  const nose = kit.mesh(rig.object, kit.geometry(new THREE.SphereGeometry(RUDOLPH_LANDMARKS.noseRadius, 14, 10)), noseMat, 0, 0, 0, 'nose');
  nose.castShadow = false; // a glowing light source shouldn't cast a shadow blob
  rig.attach(rig.head, nose, RUDOLPH_LANDMARKS.noseTip);
  // A small red light so the nose actually lights the way at night (no shadows: cheap). It sits ahead
  // of and below the nose: at the nose itself it flooded his own head pink.
  const noseLight = new THREE.PointLight(0xff3a24, NOSE_LIGHT_INTENSITY, NOSE_LIGHT_DISTANCE, 2);
  noseLight.name = 'noseLight';
  const tipAhead = RUDOLPH_LANDMARKS.noseTip;
  noseLight.position.set(tipAhead.x, tipAhead.y - NOSE_LIGHT_DROP, tipAhead.z - NOSE_LIGHT_LEAD);
  rig.object.add(noseLight);

  const trace = RUDOLPH_LANDMARKS.traceAnchor;
  const traceAnchors = [
    kit.anchor(rig.object, 0, 0, 0, 'traceAnchorL'),
    kit.anchor(rig.object, 0, 0, 0, 'traceAnchorR'),
  ] as const;
  rig.attach(rig.chest, traceAnchors[0], scratchA.set(-trace.x, trace.y, trace.z));
  rig.attach(rig.chest, traceAnchors[1], scratchA.set(trace.x, trace.y, trace.z));
  const rein = RUDOLPH_LANDMARKS.reinCentre;
  const spacing = RUDOLPH_LANDMARKS.reinHalfSpacing;
  const reinAnchors = [
    kit.anchor(rig.object, 0, 0, 0, 'reinAnchorL'),
    kit.anchor(rig.object, 0, 0, 0, 'reinAnchorR'),
  ] as const;
  rig.attach(rig.head, reinAnchors[0], scratchA.set(rein.x - spacing, rein.y, rein.z));
  rig.attach(rig.head, reinAnchors[1], scratchA.set(rein.x + spacing, rein.y, rein.z));

  return { root, lean, head: null, legs: [], gait, rig, traceAnchors, reinAnchors };
}

/** World-space straps between the two actors. */
interface HarnessModel {
  /** [traceL, traceR, reinL, reinR], direct children of the identity rig group. */
  straps: readonly THREE.Mesh[];
  /** The (from, to) anchor pair for each strap, in `straps` order (built once: no per-frame allocation). */
  anchors: readonly (readonly [THREE.Object3D, THREE.Object3D])[];
}

/** Build the harness: two leather traces (sleigh tub → Rudolph's flanks) and two reins (Santa's hands → Rudolph's head), 4 meshes. */
function buildHarness(kit: ModelKit, sleigh: SleighModel, rudolph: RudolphModel): HarnessModel {
  const leather = kit.material({ color: '#3b2414', roughness: 0.7 });
  const rein = kit.material({ color: '#6b1a14', roughness: 0.6 });
  // Unit-length along +Z; stretched by scale.z and aimed with lookAt each frame.
  const traceGeometry = kit.geometry(new THREE.BoxGeometry(0.06, 0.035, 1));
  const reinGeometry = kit.geometry(new THREE.BoxGeometry(0.025, 0.025, 1));
  const group = new THREE.Group(); // temporary parent for kit.mesh; straps are re-parented by the rig
  const straps = [
    kit.mesh(group, traceGeometry, leather, 0, 0, 0, 'traceL'),
    kit.mesh(group, traceGeometry, leather, 0, 0, 0, 'traceR'),
    kit.mesh(group, reinGeometry, rein, 0, 0, 0, 'reinL'),
    kit.mesh(group, reinGeometry, rein, 0, 0, 0, 'reinR'),
  ];
  for (const strap of straps) group.remove(strap);
  return {
    straps,
    anchors: [
      [sleigh.traceAnchors[0], rudolph.traceAnchors[0]],
      [sleigh.traceAnchors[1], rudolph.traceAnchors[1]],
      [sleigh.reinAnchors[0], rudolph.reinAnchors[0]],
      [sleigh.reinAnchors[1], rudolph.reinAnchors[1]],
    ],
  };
}

/** Position, aim and stretch a unit +Z strap so it spans world points `a` → `b` (parent must be identity). */
function stretchStrap(strap: THREE.Mesh, a: THREE.Vector3, b: THREE.Vector3): void {
  const length = a.distanceTo(b);
  strap.position.addVectors(a, b).multiplyScalar(0.5);
  strap.scale.set(1, 1, Math.max(length, 1e-3));
  if (length > EPSILON) strap.lookAt(b); // Object3D.lookAt points local +Z at the target
}
