/**
 * Bad Santa: a sooty workshop Santa on a snowmobile who turns up behind the
 * sleigh after a big landing and gives chase. Pure simulation (no
 * rendering): Game feeds it the sleigh state and applies the effects of the
 * events it returns; BadSantaRig draws it. Deterministic: the only
 * randomness (where he appears) comes from a seeded generator.
 *
 * Phases:
 * - **idle**: absent. A landing after ≥ `minAirtime` s of air starts a chase
 *   once `cooldown` s have passed since the last one.
 * - **chasing**: steers at the sleigh round obstacles at ~85 % of the
 *   sleigh's top ground speed (a little more when far behind, never enough
 *   to catch a sleigh at full speed). Ends on a catch, after
 *   `maxChaseSeconds`, when the sleigh is `escapeDistance` m away, or after
 *   it has flown `escapeAltitude` m up for `escapeAirSeconds`.
 * - **leaving**: peels away from the sleigh for `leaveSeconds`, then gone.
 */

/** Every tunable in one place (defaults: {@link BAD_SANTA_TUNING}). */
export interface BadSantaTuning {
  /** Airtime (s) a landing needs to summon him. */
  minAirtime: number;
  /** Seconds after a chase ends before another can start. */
  cooldown: number;
  /** Spawn distance range (m) behind the sleigh, and bearing spread (± rad) about straight behind. */
  spawnMin: number;
  spawnMax: number;
  spawnSpread: number;
  /** Chase speed as a share of the sleigh's top ground speed. */
  speedFraction: number;
  /** Rubber band: beyond `rubberBandStart` m the speed share rises linearly to `rubberBandMax` at `escapeDistance`. */
  rubberBandStart: number;
  rubberBandMax: number;
  /** Acceleration (m/s²) and turn rate (rad/s) of the snowmobile. */
  acceleration: number;
  turnRate: number;
  /** Chase ends after this long (s). */
  maxChaseSeconds: number;
  /** Chase ends when the sleigh is this far away (m). */
  escapeDistance: number;
  /** Chase ends after the sleigh has been this high (m above ground) for `escapeAirSeconds` s. */
  escapeAltitude: number;
  escapeAirSeconds: number;
  /** Catch distance (m, centre to centre) and the sleigh's max altitude (m) for a catch. */
  catchRadius: number;
  catchMaxAltitude: number;
  /** Catch effects: share of sleigh speed lost, Christmas Spirit stolen (0..1), camera trauma. */
  catchSpeedLoss: number;
  spiritSteal: number;
  catchTrauma: number;
  /** Peel-away after the chase: duration (s) and speed share. */
  leaveSeconds: number;
  leaveSpeedFraction: number;
  /** Obstacle probe: look-ahead distances (m) and clearance radius (m). */
  probeNear: number;
  probeFar: number;
  clearance: number;
}

export const BAD_SANTA_TUNING: BadSantaTuning = {
  minAirtime: 1.5,
  cooldown: 30,
  spawnMin: 60,
  spawnMax: 90,
  spawnSpread: 0.5,
  speedFraction: 0.85,
  rubberBandStart: 60,
  rubberBandMax: 0.95,
  acceleration: 9,
  turnRate: 2.4,
  maxChaseSeconds: 20,
  escapeDistance: 200,
  escapeAltitude: 10,
  escapeAirSeconds: 3,
  catchRadius: 2.5,
  catchMaxAltitude: 2,
  catchSpeedLoss: 0.15,
  spiritSteal: 0.1,
  catchTrauma: 0.45,
  leaveSeconds: 3,
  leaveSpeedFraction: 0.8,
  probeNear: 3,
  probeFar: 7,
  clearance: 1.2,
};

export type BadSantaPhase = 'idle' | 'chasing' | 'leaving';

/** What happened this update (Game applies the effects). */
export type BadSantaEvent = 'none' | 'caught' | 'timeout' | 'escaped' | 'gone';

/** The sleigh as the chase sees it. */
export interface ChaseTarget {
  x: number;
  z: number;
  /** Height above the ground (m). */
  altitude: number;
  /** Sleigh's top ground speed (m/s). */
  maxSpeed: number;
}

/** True where the snowmobile can't drive (buildings, cottages, set pieces) within `radius` m of (x, z). */
export type BlockedTest = (x: number, z: number, radius: number) => boolean;

/** Bearing offsets (rad) tried, in order, when the straight line to the sleigh is blocked. */
const DETOURS = [0, 0.35, -0.35, 0.7, -0.7, 1.05, -1.05, 1.4, -1.4, 1.9, -1.9];
/** Spawn spots tried before giving up on a chase (all inside buildings). */
const SPAWN_TRIES = 8;

export class BadSantaChase {
  phase: BadSantaPhase = 'idle';
  /** Ground position (m) and facing (yaw: model +Z faces (sin yaw, cos yaw)). */
  x = 0;
  z = 0;
  yaw = 0;
  speed = 0;
  /** Seconds in the current chase / peel-away. */
  phaseTime = 0;
  /** Seconds before another chase may start. */
  cooldownLeft = 0;
  /** Seconds the sleigh has spent above `escapeAltitude` this chase. */
  highTime = 0;
  /** Yaw rate (rad/s) of the last update, for the rig's lean. */
  yawRate = 0;
  private rngState: number;

  constructor(
    readonly tuning: BadSantaTuning = BAD_SANTA_TUNING,
    seed = 1,
    private readonly blocked: BlockedTest = () => false,
  ) {
    this.rngState = seed >>> 0 || 1;
  }

  /** New shift: gone, no cooldown, re-seeded. */
  reset(seed: number): void {
    this.phase = 'idle';
    this.speed = 0;
    this.phaseTime = 0;
    this.cooldownLeft = 0;
    this.highTime = 0;
    this.yawRate = 0;
    this.rngState = seed >>> 0 || 1;
  }

  get active(): boolean {
    return this.phase !== 'idle';
  }

  /**
   * The sleigh touched down after `airtime` s in the air. Starts a chase
   * (spawning `spawnMin`–`spawnMax` m behind it, clear of obstacles) when
   * allowed.
   *
   * @param heading - Sleigh heading (rad; forward = (sin h, -cos h)).
   * @returns True if a chase started.
   */
  onLanding(airtime: number, sleighX: number, sleighZ: number, heading: number): boolean {
    const t = this.tuning;
    if (this.phase !== 'idle' || this.cooldownLeft > 0 || airtime < t.minAirtime) return false;
    // Behind the sleigh is -(sin h, -cos h).
    const back = Math.atan2(-Math.sin(heading), Math.cos(heading));
    for (let i = 0; i < SPAWN_TRIES; i++) {
      const bearing = back + (this.random() * 2 - 1) * t.spawnSpread;
      const distance = t.spawnMin + this.random() * (t.spawnMax - t.spawnMin);
      const x = sleighX + Math.sin(bearing) * distance;
      const z = sleighZ + Math.cos(bearing) * distance;
      if (this.blocked(x, z, t.clearance * 2)) continue;
      this.x = x;
      this.z = z;
      this.yaw = Math.atan2(sleighX - x, sleighZ - z);
      this.speed = 0;
      this.phase = 'chasing';
      this.phaseTime = 0;
      this.highTime = 0;
      return true;
    }
    return false;
  }

  /**
   * Advances the chase one step (allocation-free).
   *
   * @param delta - Step (s).
   * @param target - The sleigh.
   * @returns The event this step (catch, end, or despawn).
   */
  update(delta: number, target: ChaseTarget): BadSantaEvent {
    const t = this.tuning;
    if (this.phase !== 'chasing') this.cooldownLeft = Math.max(0, this.cooldownLeft - delta);
    if (this.phase === 'idle' || delta <= 0) return 'none';
    this.phaseTime += delta;
    const dx = target.x - this.x;
    const dz = target.z - this.z;
    const distance = Math.hypot(dx, dz);

    if (this.phase === 'leaving') {
      // Peel away from the sleigh, then vanish (or at once if already far).
      this.drive(delta, Math.atan2(-dx, -dz), target.maxSpeed * t.leaveSpeedFraction);
      if (this.phaseTime >= t.leaveSeconds || distance > t.escapeDistance) {
        this.phase = 'idle';
        this.speed = 0;
        return 'gone';
      }
      return 'none';
    }

    // Chasing: end conditions first.
    if (target.altitude > t.escapeAltitude) this.highTime += delta;
    else this.highTime = 0;
    if (distance <= t.catchRadius && target.altitude <= t.catchMaxAltitude) return this.end('caught');
    if (this.phaseTime >= t.maxChaseSeconds) return this.end('timeout');
    if (distance > t.escapeDistance || this.highTime >= t.escapeAirSeconds) return this.end('escaped');

    // Rubber band: a little faster when far behind, capped below the sleigh's top speed.
    const band = Math.min(1, Math.max(0, (distance - t.rubberBandStart) / (t.escapeDistance - t.rubberBandStart)));
    const share = t.speedFraction + (t.rubberBandMax - t.speedFraction) * band;
    this.drive(delta, Math.atan2(dx, dz), target.maxSpeed * share);
    return 'none';
  }

  /** Chase speed cap for a target (m/s): the share at the escape distance. Always below the sleigh's top speed. */
  maxChaseSpeed(maxSpeed: number): number {
    return maxSpeed * Math.max(this.tuning.speedFraction, this.tuning.rubberBandMax);
  }

  private end(event: 'caught' | 'timeout' | 'escaped'): BadSantaEvent {
    this.phase = 'leaving';
    this.phaseTime = 0;
    this.highTime = 0;
    this.cooldownLeft = this.tuning.cooldown;
    return event;
  }

  /** Turns toward `desiredYaw` (detouring round blocked bearings) and moves at up to `topSpeed`. */
  private drive(delta: number, desiredYaw: number, topSpeed: number): void {
    const t = this.tuning;
    const goal = this.clearBearing(desiredYaw);
    const boxedIn = goal === null;
    const aim = goal ?? desiredYaw;
    const turn = wrapAngle(aim - this.yaw);
    const maxTurn = t.turnRate * delta;
    const step = Math.max(-maxTurn, Math.min(maxTurn, turn));
    this.yaw = wrapAngle(this.yaw + step);
    this.yawRate = step / delta;
    // Brake into sharp turns and when boxed in; otherwise accelerate to the cap.
    const wanted = boxedIn ? 0 : topSpeed * (Math.abs(turn) > 1.2 ? 0.5 : 1);
    const dv = wanted - this.speed;
    const maxDv = t.acceleration * delta * (dv < 0 ? 2 : 1);
    this.speed += Math.max(-maxDv, Math.min(maxDv, dv));
    const nx = this.x + Math.sin(this.yaw) * this.speed * delta;
    const nz = this.z + Math.cos(this.yaw) * this.speed * delta;
    // Never into a wall: stop short instead.
    if (this.blocked(nx, nz, t.clearance)) {
      this.speed *= 0.3;
      return;
    }
    this.x = nx;
    this.z = nz;
  }

  /** First bearing near `desired` whose look-ahead probes are clear, or null if boxed in. */
  private clearBearing(desired: number): number | null {
    const t = this.tuning;
    for (const offset of DETOURS) {
      const yaw = desired + offset;
      const sx = Math.sin(yaw);
      const sz = Math.cos(yaw);
      if (this.blocked(this.x + sx * t.probeNear, this.z + sz * t.probeNear, t.clearance)) continue;
      if (this.blocked(this.x + sx * t.probeFar, this.z + sz * t.probeFar, t.clearance)) continue;
      return yaw;
    }
    return null;
  }

  /** Mulberry32 step: [0, 1). */
  private random(): number {
    this.rngState = (this.rngState + 0x6d2b79f5) >>> 0;
    let r = this.rngState;
    r = Math.imul(r ^ (r >>> 15), r | 1);
    r ^= r + Math.imul(r ^ (r >>> 7), r | 61);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  }
}

/** Wraps an angle to (-π, π]. */
function wrapAngle(angle: number): number {
  let a = angle % (Math.PI * 2);
  if (a > Math.PI) a -= Math.PI * 2;
  if (a <= -Math.PI) a += Math.PI * 2;
  return a;
}
