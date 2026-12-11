/**
 * Bad Santa: a sooty workshop Santa on a snowmobile who hunts the sleigh like
 * a patrol car (playtest: "like a cop chasing you"). Pure simulation (no
 * rendering): Game feeds it the sleigh state and applies the effects of the
 * events it returns; BadSantaRig draws him and his snowballs. Deterministic:
 * the only randomness (where he appears) comes from a seeded generator.
 *
 * The ground/air trade-off is the point:
 * - **On the ground** he is as fast as the sleigh on a straight and catches
 *   it on contact (stolen Spirit), but buildings block his view, so corners
 *   and alleys are how you lose him.
 * - **In the air** he can't reach you, but you're in plain view from much
 *   further (buildings rarely block a sightline to the sky), so you can't
 *   lose him up there, and he pelts you with snowballs that knock Spirit
 *   (your flight fuel) out of you. Flying buys distance, not escape.
 *
 * Phases:
 * - **idle**: absent. Arrives `firstChaseDelay` s into a shift, then
 *   `cooldown` s after each chase ends, `spawnMin`–`spawnMax` m behind the
 *   sleigh (a spot that can see it, when there is one).
 * - **chasing**: has eyes on the sleigh: drives at it, throws at it when it
 *   is airborne and in range. Losing sight (out of `sightRange`, or a
 *   building between) switches to searching. For `dispatchSeconds` after he
 *   arrives he knows where you are regardless.
 * - **searching**: drives to where he last saw the sleigh, plus where it was
 *   heading. Seeing it again resumes the chase; `loseSeconds` unseen in a row
 *   on the ground and you've lost him (time in the air doesn't count).
 * - **leaving**: peels away for `leaveSeconds` (after a catch, losing him,
 *   or `maxChaseSeconds`), then gone.
 *
 * Landing after a flight (at least `throwMinAltitude` up) during a chase
 * gives him a fix on the sleigh for `landingTrackSeconds` (he watched it
 * come down), and if he is more than `regroupDistance` m away he cuts
 * through and reappears `regroupMin`–`regroupMax` m behind it (playtest:
 * "make sure he is on to us quickly once we land"). For `landingBoostSeconds`
 * after the landing he runs at up to `landingBoostShare` of the sleigh's top
 * ground speed, arriving from a shortcut already at that speed (playtest:
 * "let him close distance faster"), so the sleigh's leftover flight speed
 * doesn't carry it clear. Flying buys a breather, not an escape; losing him
 * happens on the ground.
 */

/** Every tunable in one place (defaults: {@link BAD_SANTA_TUNING}). */
export interface BadSantaTuning {
  /** Seconds into a shift before he first turns up. */
  firstChaseDelay: number;
  /** Seconds after a chase ends before he turns up again. */
  cooldown: number;
  /** Spawn distance range (m) behind the sleigh, and bearing spread (± rad) about straight behind. */
  spawnMin: number;
  spawnMax: number;
  spawnSpread: number;
  /** Seconds after arriving that he knows where the sleigh is without seeing it. */
  dispatchSeconds: number;
  /** After the sleigh lands from a flight: seconds he knows where it is, and the regroup rule (see module doc). */
  landingTrackSeconds: number;
  regroupDistance: number;
  regroupMin: number;
  regroupMax: number;
  landingBoostSeconds: number;
  landingBoostShare: number;
  /** Chase speed as a share of the sleigh's top ground speed. */
  speedFraction: number;
  /**
   * Rubber band while he can see the sleigh: from `rubberBandStart` m away
   * the speed share rises linearly to `rubberBandMax` at `rubberBandEnd` m.
   * At most 1: never faster than the sleigh at full speed (outside the
   * landing boost).
   */
  rubberBandStart: number;
  rubberBandEnd: number;
  rubberBandMax: number;
  /** Acceleration (m/s²) and turn rate (rad/s) of the snowmobile. */
  acceleration: number;
  turnRate: number;
  /** How far (m) he can see a sleigh on the ground, and one at or above `skyAltitude` m. */
  sightRange: number;
  skySightRange: number;
  skyAltitude: number;
  /** His eye height (m) for sightlines, and how often (s) he looks. */
  eyeHeight: number;
  sightInterval: number;
  /** Unseen this long (s) in a row, on the ground, and he has lost you. */
  loseSeconds: number;
  /** Searching: speed share, and how far ahead (s) of the last sighting he guesses you went. */
  searchSpeedFraction: number;
  predictSeconds: number;
  /** He gives up after this long (s) in one chase. */
  maxChaseSeconds: number;
  /** Catch distance (m, centre to centre) and the sleigh's max altitude (m) for a catch. */
  catchRadius: number;
  catchMaxAltitude: number;
  /** Catch effects: share of sleigh speed lost, Christmas Spirit stolen (0..1), camera trauma. */
  catchSpeedLoss: number;
  spiritSteal: number;
  catchTrauma: number;
  /** Snowballs: thrown at a sleigh at least `throwMinAltitude` m up and within `throwRange` m, every `throwInterval` s. */
  throwMinAltitude: number;
  throwRange: number;
  throwInterval: number;
  /** Snowball flight speed (m/s), arc height (m), hit radius (m), and how many can be in the air at once. */
  throwSpeed: number;
  throwArc: number;
  hitRadius: number;
  maxBalls: number;
  /** Snowball hit: Spirit knocked out (0..1) and camera trauma. */
  hitSpiritSteal: number;
  hitTrauma: number;
  /** Coal hit: seconds he spins out (no driving, throwing or catching) and hits that drive him off. */
  coalStunSeconds: number;
  coalHitsToDriveOff: number;
  /** Coal hit: how far round (rad) he spins over the stun. */
  coalSpin: number;
  /** Peel-away after the chase: duration (s) and speed share. */
  leaveSeconds: number;
  leaveSpeedFraction: number;
  /** Obstacle probe: look-ahead distances (m) and clearance radius (m). */
  probeNear: number;
  probeFar: number;
  clearance: number;
}

export const BAD_SANTA_TUNING: BadSantaTuning = {
  firstChaseDelay: 4,
  cooldown: 12,
  spawnMin: 55,
  spawnMax: 80,
  spawnSpread: 0.6,
  dispatchSeconds: 3,
  landingTrackSeconds: 2.5,
  regroupDistance: 70,
  regroupMin: 35,
  regroupMax: 50,
  landingBoostSeconds: 4,
  landingBoostShare: 1.3,
  speedFraction: 0.92,
  rubberBandStart: 30,
  rubberBandEnd: 90,
  rubberBandMax: 1,
  acceleration: 11,
  turnRate: 2.6,
  sightRange: 110,
  skySightRange: 240,
  skyAltitude: 6,
  eyeHeight: 1.8,
  sightInterval: 0.1,
  loseSeconds: 4,
  searchSpeedFraction: 0.85,
  predictSeconds: 1.5,
  maxChaseSeconds: 60,
  catchRadius: 2.5,
  catchMaxAltitude: 2,
  catchSpeedLoss: 0.2,
  spiritSteal: 0.2, // playtest: a catch must sting (coal-to-nice costs 0.35)
  catchTrauma: 0.45,
  throwMinAltitude: 2.5,
  throwRange: 45,
  throwInterval: 1.4,
  throwSpeed: 28,
  throwArc: 3,
  hitRadius: 2.2,
  maxBalls: 3,
  hitSpiritSteal: 0.06,
  hitTrauma: 0.25,
  coalStunSeconds: 2.5, // ~55 m of breathing room at top speed
  coalHitsToDriveOff: 3,
  coalSpin: Math.PI * 4,
  leaveSeconds: 3,
  leaveSpeedFraction: 0.8,
  probeNear: 3,
  probeFar: 7,
  clearance: 1.2,
};

export type BadSantaPhase = 'idle' | 'chasing' | 'searching' | 'leaving';

/**
 * What happened this update (Game applies the effects): he arrived, saw the
 * sleigh again, lost sight of it, cut through to catch up after a landing,
 * caught it, hit it with a snowball, was knocked spinning or driven off by
 * coal ({@link BadSantaChase.hitWithCoal}), was lost, gave up, or finished leaving.
 */
export type BadSantaEvent =
  | 'none'
  | 'arrived'
  | 'spotted'
  | 'lost-sight'
  | 'regrouped'
  | 'caught'
  | 'hit'
  | 'stunned'
  | 'driven-off'
  | 'escaped'
  | 'timeout'
  | 'gone';

/** The sleigh as the chase sees it. */
export interface ChaseTarget {
  x: number;
  z: number;
  /** Height above the ground (m). */
  altitude: number;
  /** Heading (rad; forward = (sin h, -cos h)): where "behind" is when he arrives. */
  heading: number;
  /** Sleigh's top ground speed (m/s). */
  maxSpeed: number;
}

/** True where the snowmobile can't drive (buildings, cottages, set pieces) within `radius` m of (x, z). */
export type BlockedTest = (x: number, z: number, radius: number) => boolean;

/** True if nothing solid stands between (ax, ay, az) and (bx, by, bz) (heights in m above the ground). */
export type SightTest = (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => boolean;

/** A snowball in flight: a straight line from start to end over `duration` s, lifted by an arc. */
export interface Snowball {
  active: boolean;
  x: number;
  y: number;
  z: number;
  startX: number;
  startY: number;
  startZ: number;
  endX: number;
  endY: number;
  endZ: number;
  time: number;
  duration: number;
}

/** Bearing offsets (rad) tried, in order, when the straight line to the goal is blocked. */
const DETOURS = [0, 0.35, -0.35, 0.7, -0.7, 1.05, -1.05, 1.4, -1.4, 1.9, -1.9];
/** Spawn spots tried before giving up on an arrival (all inside buildings). */
const SPAWN_TRIES = 8;
/** Searching: within this distance (m) of his guess he slows to a crawl, looking about. */
const SEARCH_ARRIVE = 4;
/** Target velocity smoothing rate (1/s) and clamp (m/s; QA teleports would spike it). */
const VELOCITY_RATE = 8;
const VELOCITY_CLAMP = 60;
/** Where on the sleigh (m above its ground point) sightlines and snowballs aim. */
const SLEIGH_AIM_HEIGHT = 0.9;
/** Snowball release height (m): his throwing hand. */
const THROW_HEIGHT = 2;

export class BadSantaChase {
  phase: BadSantaPhase = 'idle';
  /** Ground position (m) and facing (yaw: model +Z faces (sin yaw, cos yaw)). */
  x = 0;
  z = 0;
  yaw = 0;
  speed = 0;
  /** Seconds in the current phase. */
  phaseTime = 0;
  /** Seconds in the current chase (chasing + searching). */
  chaseTime = 0;
  /** Seconds before he turns up (counts down while idle and leaving). */
  cooldownLeft: number;
  /** Seconds unseen in a row while searching (`loseSeconds` loses him). */
  hiddenTime = 0;
  /** Yaw rate (rad/s) of the last update, for the rig's lean. */
  yawRate = 0;
  /** Snowball pool (`maxBalls`); inactive ones are hidden. */
  readonly balls: Snowball[];
  /** Where he last saw the sleigh and its velocity then (m, m/s). */
  private seenX = 0;
  private seenZ = 0;
  private seenVX = 0;
  private seenVZ = 0;
  /** Sleigh velocity estimate (m/s; altitude rate as vy) and last position. */
  private vx = 0;
  private vy = 0;
  private vz = 0;
  private lastX = Number.NaN;
  private lastZ = 0;
  private lastAltitude = 0;
  private sightTimer = 0;
  private sees = false;
  /** Seconds left in which he knows where the sleigh is without seeing it (arrival dispatch, landing fix). */
  private trackLeft = 0;
  /** The sleigh has flown at least `throwMinAltitude` up since it last touched down. */
  private flew = false;
  /** Seconds left of the post-landing speed boost. */
  private boostLeft = 0;
  /** Seconds left spinning out from a coal hit, and coal hits this chase. */
  stunLeft = 0;
  coalHits = 0;
  private throwTimer = 0;
  private rngState: number;

  constructor(
    readonly tuning: BadSantaTuning = BAD_SANTA_TUNING,
    seed = 1,
    private readonly blocked: BlockedTest = () => false,
    private readonly sightClear: SightTest = () => true,
  ) {
    this.rngState = seed >>> 0 || 1;
    this.cooldownLeft = tuning.firstChaseDelay;
    this.balls = Array.from({ length: tuning.maxBalls }, () => ({
      active: false,
      x: 0,
      y: 0,
      z: 0,
      startX: 0,
      startY: 0,
      startZ: 0,
      endX: 0,
      endY: 0,
      endZ: 0,
      time: 0,
      duration: 1,
    }));
  }

  /** New shift: gone, arriving `firstChaseDelay` s in, re-seeded. */
  reset(seed: number): void {
    this.stunLeft = 0;
    this.coalHits = 0;
    this.phase = 'idle';
    this.speed = 0;
    this.phaseTime = 0;
    this.chaseTime = 0;
    this.cooldownLeft = this.tuning.firstChaseDelay;
    this.hiddenTime = 0;
    this.yawRate = 0;
    this.sees = false;
    this.trackLeft = 0;
    this.flew = false;
    this.boostLeft = 0;
    this.lastX = Number.NaN;
    this.vx = this.vy = this.vz = 0;
    for (const ball of this.balls) ball.active = false;
    this.rngState = seed >>> 0 || 1;
  }

  get active(): boolean {
    return this.phase !== 'idle';
  }

  /** True while he has eyes on the sleigh (chasing, not searching). */
  get spotted(): boolean {
    return this.phase === 'chasing';
  }

  /**
   * Brings him in now, `spawnMin`–`spawnMax` m behind the sleigh on a clear
   * spot, preferring one that can see it. Ignores the cooldown (Game's
   * update brings him in when it runs out; QA calls this directly).
   *
   * @returns True if he arrived (false while already about, or every spot was blocked).
   */
  arrive(target: ChaseTarget): boolean {
    if (this.phase !== 'idle') return false;
    if (!this.spawnBehind(target, this.tuning.spawnMin, this.tuning.spawnMax)) return false;
    this.stunLeft = 0;
    this.coalHits = 0;
    this.phase = 'chasing';
    this.phaseTime = 0;
    this.chaseTime = 0;
    this.hiddenTime = 0;
    this.trackLeft = this.tuning.dispatchSeconds;
    this.throwTimer = this.tuning.throwInterval;
    return true;
  }

  /**
   * Puts him `min`–`max` m behind the sleigh on a clear spot, preferring one
   * that can see it, facing it and stopped.
   *
   * @returns False (and he stays put) if every spot tried was blocked.
   */
  private spawnBehind(target: ChaseTarget, min: number, max: number): boolean {
    const t = this.tuning;
    // Behind the sleigh is -(sin h, -cos h).
    const back = Math.atan2(-Math.sin(target.heading), Math.cos(target.heading));
    let fallback = false;
    let fallbackX = 0;
    let fallbackZ = 0;
    for (let i = 0; i < SPAWN_TRIES; i++) {
      const bearing = back + (this.random() * 2 - 1) * t.spawnSpread;
      const distance = min + this.random() * (max - min);
      const x = target.x + Math.sin(bearing) * distance;
      const z = target.z + Math.cos(bearing) * distance;
      if (this.blocked(x, z, t.clearance * 2)) continue;
      if (this.sightClear(x, t.eyeHeight, z, target.x, target.altitude + SLEIGH_AIM_HEIGHT, target.z)) {
        this.place(x, z, target);
        return true;
      }
      if (!fallback) {
        fallback = true;
        fallbackX = x;
        fallbackZ = z;
      }
    }
    if (!fallback) return false;
    this.place(fallbackX, fallbackZ, target);
    return true;
  }

  /**
   * Advances the chase one step (allocation-free).
   *
   * @param delta - Step (s).
   * @param target - The sleigh.
   * @returns The event this step (an ending or catch first, then a snowball hit, then sighting changes).
   */
  update(delta: number, target: ChaseTarget): BadSantaEvent {
    if (delta <= 0) return 'none';
    this.trackVelocity(delta, target);
    const hit = this.updateBalls(delta, target);
    const event = this.updatePhase(delta, target);
    if (event === 'caught' || event === 'escaped' || event === 'timeout' || event === 'gone') return event;
    return hit ? 'hit' : event;
  }

  /** True while he can be hit with coal (on the street, chasing or searching). */
  get hittable(): boolean {
    return this.phase === 'chasing' || this.phase === 'searching';
  }

  /**
   * A lump of coal hit him: he spins out for `coalStunSeconds` (no driving,
   * snowballs or catching), and the `coalHitsToDriveOff`-th hit of a chase
   * sends him packing.
   *
   * @returns 'stunned', 'driven-off', or 'none' if he wasn't hittable.
   */
  hitWithCoal(): BadSantaEvent {
    if (!this.hittable) return 'none';
    this.coalHits++;
    this.speed = 0;
    if (this.coalHits >= this.tuning.coalHitsToDriveOff) {
      this.stunLeft = 0;
      this.end('escaped');
      return 'driven-off';
    }
    this.stunLeft = this.tuning.coalStunSeconds;
    return 'stunned';
  }

  /** Cruising speed cap for a target (m/s): the rubber band's top, never above the sleigh's top speed (the landing boost aside). */
  maxChaseSpeed(maxSpeed: number): number {
    return maxSpeed * Math.min(1, Math.max(this.tuning.speedFraction, this.tuning.rubberBandMax));
  }

  private updatePhase(delta: number, target: ChaseTarget): BadSantaEvent {
    const t = this.tuning;
    if (this.phase === 'idle') {
      this.cooldownLeft = Math.max(0, this.cooldownLeft - delta);
      return this.cooldownLeft === 0 && this.arrive(target) ? 'arrived' : 'none';
    }
    this.phaseTime += delta;
    const dx = target.x - this.x;
    const dz = target.z - this.z;
    const distance = Math.hypot(dx, dz);

    if (this.phase === 'leaving') {
      this.cooldownLeft = Math.max(0, this.cooldownLeft - delta);
      // Peel away from the sleigh, then vanish (or at once if already far).
      this.drive(delta, Math.atan2(-dx, -dz), target.maxSpeed * t.leaveSpeedFraction);
      if (this.phaseTime >= t.leaveSeconds || distance > t.skySightRange) {
        this.phase = 'idle';
        this.speed = 0;
        return 'gone';
      }
      return 'none';
    }

    // Chasing or searching.
    this.chaseTime += delta;
    if (this.stunLeft > 0) {
      // Spinning out from a coal hit: the spin eases off as the stun runs out; he still watches the sleigh.
      const t0 = this.stunLeft / t.coalStunSeconds;
      this.stunLeft = Math.max(0, this.stunLeft - delta);
      this.yawRate = (2 * t.coalSpin * t0) / t.coalStunSeconds;
      this.yaw = wrapAngle(this.yaw + this.yawRate * delta);
      this.speed = 0;
      return 'none';
    }
    if (distance <= t.catchRadius && target.altitude <= t.catchMaxAltitude) return this.end('caught');
    if (this.chaseTime >= t.maxChaseSeconds) return this.end('timeout');
    this.trackLeft = Math.max(0, this.trackLeft - delta);
    this.boostLeft = Math.max(0, this.boostLeft - delta);
    if (this.landed(target)) {
      // He watched it come down: a fix on the spot, a burst of speed, and a shortcut if he fell far behind.
      this.trackLeft = t.landingTrackSeconds;
      this.boostLeft = t.landingBoostSeconds;
      const regroup = distance > t.regroupDistance && this.spawnBehind(target, t.regroupMin, t.regroupMax);
      if (regroup) this.speed = target.maxSpeed * t.landingBoostShare;
      if (regroup || this.phase === 'searching') {
        this.sees = true;
        this.sightTimer = t.sightInterval;
        this.setPhase('chasing', 'spotted');
        return regroup ? 'regrouped' : 'spotted';
      }
    }
    this.sightTimer -= delta;
    if (this.sightTimer <= 0) {
      this.sightTimer = t.sightInterval;
      this.sees = this.trackLeft > 0 || this.canSee(target, distance);
    }
    if (this.sees) {
      this.seenX = target.x;
      this.seenZ = target.z;
      this.seenVX = this.vx;
      this.seenVZ = this.vz;
    }

    if (this.phase === 'searching') {
      if (this.sees) return this.setPhase('chasing', 'spotted');
      // Only the ground hides you: the clock to losing him runs while the sleigh is down.
      if (target.altitude < t.throwMinAltitude) this.hiddenTime += delta;
      if (this.hiddenTime >= t.loseSeconds) return this.end('escaped');
      // Head for where the sleigh was going when he last saw it.
      const goalX = this.seenX + this.seenVX * t.predictSeconds;
      const goalZ = this.seenZ + this.seenVZ * t.predictSeconds;
      const gx = goalX - this.x;
      const gz = goalZ - this.z;
      const near = Math.hypot(gx, gz) < SEARCH_ARRIVE;
      this.drive(delta, Math.atan2(gx, gz), target.maxSpeed * t.searchSpeedFraction * (near ? 0.3 : 1));
      return 'none';
    }

    // Chasing.
    if (!this.sees) return this.setPhase('searching', 'lost-sight');
    const band = clamp01((distance - t.rubberBandStart) / (t.rubberBandEnd - t.rubberBandStart));
    const cruise = Math.min(1, t.speedFraction + (t.rubberBandMax - t.speedFraction) * band);
    const share = this.boostLeft > 0 ? Math.max(cruise, t.landingBoostShare) : cruise;
    this.drive(delta, Math.atan2(dx, dz), target.maxSpeed * share);
    this.throwTimer -= delta;
    if (this.throwTimer <= 0 && target.altitude >= t.throwMinAltitude && distance <= t.throwRange) {
      if (this.throwAt(target, distance)) this.throwTimer = t.throwInterval;
    }
    return 'none';
  }

  /** True on the step the sleigh touches down after flying at least `throwMinAltitude` up. */
  private landed(target: ChaseTarget): boolean {
    const t = this.tuning;
    if (target.altitude >= t.throwMinAltitude) this.flew = true;
    if (!this.flew || target.altitude > t.catchMaxAltitude) return false;
    this.flew = false;
    return true;
  }

  /** In range for the sleigh's altitude, and no building in the way. */
  private canSee(target: ChaseTarget, distance: number): boolean {
    const t = this.tuning;
    const sky = clamp01(target.altitude / t.skyAltitude);
    const range = t.sightRange + (t.skySightRange - t.sightRange) * sky;
    if (distance > range) return false;
    return this.sightClear(this.x, t.eyeHeight, this.z, target.x, target.altitude + SLEIGH_AIM_HEIGHT, target.z);
  }

  /** Lobs a snowball at where the sleigh will be when it lands (constant-velocity lead). */
  private throwAt(target: ChaseTarget, distance: number): boolean {
    const t = this.tuning;
    let ball: Snowball | null = null;
    for (const candidate of this.balls) if (!candidate.active) ball ??= candidate;
    if (!ball) return false;
    // Two passes: flight time to the target, then to where it will be by then.
    let duration = distance / t.throwSpeed;
    let aimX = target.x + this.vx * duration;
    let aimZ = target.z + this.vz * duration;
    duration = Math.hypot(aimX - this.x, aimZ - this.z) / t.throwSpeed;
    aimX = target.x + this.vx * duration;
    aimZ = target.z + this.vz * duration;
    ball.active = true;
    ball.time = 0;
    ball.duration = Math.max(0.15, duration);
    ball.startX = ball.x = this.x;
    ball.startY = ball.y = THROW_HEIGHT;
    ball.startZ = ball.z = this.z;
    ball.endX = aimX;
    ball.endY = Math.max(0, target.altitude + this.vy * duration) + SLEIGH_AIM_HEIGHT;
    ball.endZ = aimZ;
    return true;
  }

  /** Moves the snowballs; true if one hit the sleigh this step (it is spent). */
  private updateBalls(delta: number, target: ChaseTarget): boolean {
    const t = this.tuning;
    let hit = false;
    for (const ball of this.balls) {
      if (!ball.active) continue;
      ball.time += delta;
      const s = Math.min(1, ball.time / ball.duration);
      ball.x = ball.startX + (ball.endX - ball.startX) * s;
      ball.y = ball.startY + (ball.endY - ball.startY) * s + t.throwArc * 4 * s * (1 - s);
      ball.z = ball.startZ + (ball.endZ - ball.startZ) * s;
      const dy = ball.y - (target.altitude + SLEIGH_AIM_HEIGHT);
      if (!hit && Math.hypot(ball.x - target.x, dy, ball.z - target.z) <= t.hitRadius) {
        hit = true;
        ball.active = false;
      } else if (s >= 1) {
        ball.active = false;
      }
    }
    return hit;
  }

  /** Smoothed sleigh velocity from its position step to step. */
  private trackVelocity(delta: number, target: ChaseTarget): void {
    if (Number.isNaN(this.lastX)) {
      this.lastX = target.x;
      this.lastZ = target.z;
      this.lastAltitude = target.altitude;
      return;
    }
    const k = Math.min(1, delta * VELOCITY_RATE);
    const rawX = (target.x - this.lastX) / delta;
    const rawY = (target.altitude - this.lastAltitude) / delta;
    const rawZ = (target.z - this.lastZ) / delta;
    const fast = Math.hypot(rawX, rawY, rawZ) > VELOCITY_CLAMP;
    this.vx = fast ? 0 : this.vx + (rawX - this.vx) * k;
    this.vy = fast ? 0 : this.vy + (rawY - this.vy) * k;
    this.vz = fast ? 0 : this.vz + (rawZ - this.vz) * k;
    this.lastX = target.x;
    this.lastZ = target.z;
    this.lastAltitude = target.altitude;
  }

  /** Stands him at (x, z) facing the sleigh, stopped, with eyes on it. */
  private place(x: number, z: number, target: ChaseTarget): void {
    this.x = x;
    this.z = z;
    this.yaw = Math.atan2(target.x - x, target.z - z);
    this.speed = 0;
    this.sees = true;
    this.sightTimer = 0;
    this.seenX = target.x;
    this.seenZ = target.z;
  }

  private setPhase(phase: 'chasing' | 'searching', event: BadSantaEvent): BadSantaEvent {
    this.phase = phase;
    this.phaseTime = 0;
    this.hiddenTime = 0;
    return event;
  }

  private end(event: 'caught' | 'timeout' | 'escaped'): BadSantaEvent {
    this.phase = 'leaving';
    this.phaseTime = 0;
    this.hiddenTime = 0;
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

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** Wraps an angle to (-π, π]. */
function wrapAngle(angle: number): number {
  let a = angle % (Math.PI * 2);
  if (a > Math.PI) a -= Math.PI * 2;
  if (a <= -Math.PI) a += Math.PI * 2;
  return a;
}
