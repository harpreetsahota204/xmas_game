import { describe, expect, it } from 'vitest';
import { BAD_SANTA_TUNING, BadSantaChase, type BlockedTest, type ChaseTarget, type SightTest } from './BadSantaChase';

const T = BAD_SANTA_TUNING;
const MAX = 22; // the sleigh's default top ground speed (m/s)
const DT = 1 / 60;
const target = (x: number, z: number, altitude = 0, heading = 0): ChaseTarget => ({ x, z, altitude, heading, maxSpeed: MAX });

/** Runs the chase for `seconds` at 60 Hz against a target moved by `move(t)`; returns the events seen. */
function run(chase: BadSantaChase, seconds: number, move: (t: number) => ChaseTarget): string[] {
  const events: string[] = [];
  for (let t = 0; t < seconds; t += DT) {
    const event = chase.update(DT, move(t));
    if (event !== 'none') events.push(event);
  }
  return events;
}

/** A chase that has just arrived behind a sleigh parked at the origin facing -z (so he spawns at +z). */
function arrived(seed: number, blocked?: BlockedTest, sight?: SightTest): BadSantaChase {
  const chase = new BadSantaChase(T, seed, blocked, sight);
  expect(chase.arrive(target(0, 0))).toBe(true);
  return chase;
}

describe('BadSantaChase', () => {
  it('turns up a few seconds into the shift with no trigger needed', () => {
    const chase = new BadSantaChase(T, 7);
    const events = run(chase, T.firstChaseDelay - 0.2, () => target(0, 0));
    expect(events).toEqual([]);
    expect(chase.phase).toBe('idle');
    expect(run(chase, 0.4, () => target(0, 0))).toEqual(['arrived']);
    expect(chase.phase).toBe('chasing');
  });

  it('arrives 55–80 m behind the sleigh, facing it', () => {
    for (let seed = 1; seed < 20; seed++) {
      const chase = new BadSantaChase(T, seed);
      // Heading 0: forward is (0, -1), so behind is +z.
      chase.arrive(target(100, 50));
      const d = Math.hypot(chase.x - 100, chase.z - 50);
      expect(d).toBeGreaterThanOrEqual(T.spawnMin);
      expect(d).toBeLessThanOrEqual(T.spawnMax);
      expect(chase.z).toBeGreaterThan(50);
      const fx = Math.sin(chase.yaw);
      const fz = Math.cos(chase.yaw);
      expect((fx * (100 - chase.x) + fz * (50 - chase.z)) / d).toBeGreaterThan(0.99);
    }
  });

  it('prefers an arrival spot that can see the sleigh', () => {
    // Only spots east of the sleigh have a clear sightline.
    const sight: SightTest = (ax) => ax > 0;
    for (let seed = 1; seed < 10; seed++) {
      const chase = new BadSantaChase(T, seed, undefined, sight);
      chase.arrive(target(0, 0));
      expect(chase.x).toBeGreaterThan(0);
    }
  });

  it('is deterministic per seed', () => {
    const a = arrived(42);
    const b = arrived(42);
    expect([a.x, a.z]).toEqual([b.x, b.z]);
  });

  it('is lost after loseSeconds out of sight, and comes back after the cooldown', () => {
    let visible = true;
    const chase = arrived(3, undefined, () => visible);
    // Driving away at full speed on the ground: out of reach.
    let z = 0;
    run(chase, T.dispatchSeconds + 0.5, () => target(0, (z -= MAX * DT), 0));
    visible = false;
    const events = run(chase, T.loseSeconds + 0.5, () => target(0, (z -= MAX * DT), 0));
    expect(events).toEqual(['lost-sight', 'escaped']);
    run(chase, T.leaveSeconds + 0.1, () => target(0, -500));
    expect(chase.phase).toBe('idle');
    expect(run(chase, T.cooldown, () => target(0, -500))).toContain('arrived');
  });

  it('knows where the sleigh is for dispatchSeconds after arriving', () => {
    const chase = arrived(4, undefined, () => false);
    expect(run(chase, T.dispatchSeconds - 0.2, () => target(0, 0, 5))).toEqual([]);
    expect(chase.phase).toBe('chasing');
    expect(run(chase, 0.4, () => target(0, 0, 5))).toEqual(['lost-sight']);
  });

  it('picks the chase back up when he sees the sleigh again while searching', () => {
    let visible = true;
    const chase = arrived(6, undefined, () => visible);
    run(chase, T.dispatchSeconds + 0.2, () => target(0, 0, 5));
    visible = false;
    run(chase, 1, () => target(0, 0, 5));
    expect(chase.phase).toBe('searching');
    visible = true;
    expect(run(chase, 0.3, () => target(0, 0, 5))).toEqual(['spotted']);
    expect(chase.phase).toBe('chasing');
    expect(chase.hiddenTime).toBe(0);
  });

  it('searches toward where the sleigh was heading, not where it is', () => {
    let visible = true;
    const chase = arrived(8, undefined, () => visible);
    // Sleigh flies off along -x at 15 m/s (out of reach) while he watches.
    let x = 0;
    run(chase, T.dispatchSeconds + 0.5, () => target((x -= 15 * DT), 0, 5));
    visible = false;
    // He notices at his next look (sightInterval); the sleigh keeps going till then.
    run(chase, T.sightInterval + 0.05, () => target((x -= 15 * DT), 0, 5));
    expect(chase.phase).toBe('searching');
    const seenX = x;
    // Hidden, the sleigh doubles back along +x; he keeps going the way it was heading.
    run(chase, 2, () => target((x += 15 * DT), 0, 5));
    expect(chase.phase).toBe('searching');
    // He ends up nearer his guess (ahead along -x) than the sleigh's real spot.
    const guessX = seenX - 15 * T.predictSeconds;
    expect(Math.hypot(chase.x - guessX, chase.z)).toBeLessThan(Math.hypot(chase.x - x, chase.z));
  });

  it('cannot lose him in the air: he sees a high sleigh from much further away', () => {
    const chase = arrived(9);
    // 200 m off: out of sight on the ground, in plain view at 20 m up.
    expect(run(chase, T.dispatchSeconds + 0.5, () => target(0, -200, 20))).not.toContain('lost-sight');
    const ground = arrived(9);
    expect(run(ground, T.dispatchSeconds + 0.5, () => target(0, -200, 0))).toContain('lost-sight');
  });

  it('pelts an airborne sleigh with snowballs that hit when it flies straight', () => {
    const chase = arrived(10);
    // Hover 6 m up, 20 m ahead of him, drifting slowly: a sitting duck.
    let z = 0;
    const events = run(chase, 6, () => target(0, (z -= 2 * DT), 6));
    expect(events).not.toContain('caught');
    expect(events.filter((event) => event === 'hit').length).toBeGreaterThanOrEqual(2);
  });

  it('throws nothing at a sleigh on the ground', () => {
    const chase = arrived(11);
    let z = 0;
    run(chase, 5, () => target(0, (z -= MAX * DT), 0));
    expect(chase.balls.some((ball) => ball.active)).toBe(false);
  });

  it('catches a parked sleigh on the ground and then peels away', () => {
    const chase = arrived(5);
    const events = run(chase, 15, () => target(0, 0));
    expect(events[0]).toBe('caught');
    expect(chase.cooldownLeft).toBeGreaterThan(0);
    expect(events).toContain('gone');
  });

  it('never catches a sleigh driving away at full speed, and is never faster than it', () => {
    const chase = arrived(12); // behind at +z; the sleigh drives toward -z
    const events = run(chase, 20, (t) => target(0, -MAX * t));
    expect(events).not.toContain('caught');
    expect(chase.maxChaseSpeed(MAX)).toBeLessThanOrEqual(MAX);
  });

  it('steers round a wall instead of driving through it', () => {
    // A wall across x in [-20, 20] at z in [-2, 2]; sleigh beyond it.
    const blocked = (x: number, z: number, r: number): boolean => Math.abs(x) < 20 + r && Math.abs(z) < 2 + r;
    const chase = new BadSantaChase(T, 17, blocked);
    chase.arrive(target(0, -30)); // heading 0: behind is +z → spawns at z ≈ +25..+50, beyond the wall
    let crossedInside = false;
    for (let i = 0; i < 60 * 15; i++) {
      chase.update(DT, target(0, -30));
      if (blocked(chase.x, chase.z, 0)) crossedInside = true;
      if (chase.phase !== 'chasing' && chase.phase !== 'searching') break;
    }
    expect(crossedInside).toBe(false);
  });

  it('cuts through to 35–50 m behind when the sleigh lands far ahead of him', () => {
    const chase = arrived(21);
    // Fly off along -z at 40 m/s, 20 m up, for 5 s (well over 70 m ahead of him), then land.
    let z = 0;
    run(chase, 5, () => target(0, (z -= 40 * DT), 20));
    const ahead = Math.hypot(chase.x, chase.z - z);
    expect(ahead).toBeGreaterThan(T.regroupDistance);
    const events = run(chase, 0.1, () => target(0, z, 0));
    expect(events).toContain('regrouped');
    const d = Math.hypot(chase.x, chase.z - z);
    expect(d).toBeGreaterThanOrEqual(T.regroupMin);
    expect(d).toBeLessThanOrEqual(T.regroupMax);
    expect(chase.phase).toBe('chasing');
  });

  it('closes faster than the sleigh for a few seconds after it lands, then cruises', () => {
    const chase = arrived(25);
    let z = 0;
    run(chase, 5, () => target(0, (z -= 40 * DT), 20)); // fly off, then land and drive on at full speed
    run(chase, 0.1, () => target(0, (z -= MAX * DT), 0));
    expect(chase.speed).toBeGreaterThan(MAX); // a shortcut: arrives at boost speed
    const gapBefore = Math.hypot(chase.x, chase.z - z);
    run(chase, 2, () => target(0, (z -= MAX * DT), 0));
    expect(Math.hypot(chase.x, chase.z - z)).toBeLessThan(gapBefore - 8);
    run(chase, T.landingBoostSeconds, () => target(0, (z -= MAX * DT), 0));
    expect(chase.speed).toBeLessThanOrEqual(MAX + 1e-6);
  });

  it('has a fix on a landing spot even behind a wall, then needs to see it', () => {
    let visible = true;
    const chase = arrived(22, undefined, () => visible);
    run(chase, T.dispatchSeconds + 0.5, () => target(0, -20, 6)); // hovering in view
    visible = false;
    run(chase, 0.5, () => target(0, -20, 6));
    expect(chase.phase).toBe('searching');
    // Lands out of sight, near him: no shortcut, but he knows where it came down.
    expect(run(chase, 0.1, () => target(0, -20, 0))).toEqual(['spotted']);
    // Then drives off at full speed (out of reach), still unseen.
    let z = -20;
    expect(run(chase, T.landingTrackSeconds - 0.3, () => target(0, (z -= MAX * DT), 0))).toEqual([]);
    expect(run(chase, 0.6, () => target(0, (z -= MAX * DT), 0))).toContain('lost-sight');
  });

  it('cannot be lost from the sky: a long glide out of range ends in a regroup on landing', () => {
    const chase = arrived(24);
    let z = 0;
    // 300 m+ away and 15 m up for longer than loseSeconds: searching, never lost.
    const events = run(chase, T.loseSeconds + 6, () => target(0, (z -= 40 * DT), 15));
    expect(events).toContain('lost-sight');
    expect(events).not.toContain('escaped');
    expect(chase.phase).toBe('searching');
    expect(run(chase, 0.1, () => target(0, z, 0))).toContain('regrouped');
  });

  it('does not count a hop as a landing', () => {
    const chase = arrived(23);
    let z = 0;
    run(chase, 3, () => target(0, (z -= 40 * DT), 1.5)); // skimming under throwMinAltitude
    expect(run(chase, 0.1, () => target(0, z, 0))).not.toContain('regrouped');
  });

  it('reset clears the chase and brings him back firstChaseDelay s in', () => {
    const chase = arrived(19);
    run(chase, 1, () => target(0, 0, 5));
    chase.reset(20);
    expect(chase.phase).toBe('idle');
    expect(chase.cooldownLeft).toBe(T.firstChaseDelay);
    expect(chase.balls.some((ball) => ball.active)).toBe(false);
  });

  it('a coal hit spins him out: he stops, cannot catch, then resumes the chase', () => {
    const chase = arrived(3);
    expect(chase.hitWithCoal()).toBe('stunned');
    const start = { x: chase.x, z: chase.z };
    // Parked sleigh right on top of him: no catch while he spins.
    const events = run(chase, T.coalStunSeconds - 0.1, () => target(start.x, start.z));
    expect(events).not.toContain('caught');
    expect(Math.hypot(chase.x - start.x, chase.z - start.z)).toBeLessThan(0.01);
    expect(run(chase, 0.5, () => target(start.x, start.z))).toContain('caught');
  });

  it('the third coal hit of a chase drives him off; a new chase starts the count again', () => {
    const chase = arrived(4);
    expect(chase.hitWithCoal()).toBe('stunned');
    expect(chase.hitWithCoal()).toBe('stunned');
    expect(chase.hitWithCoal()).toBe('driven-off');
    expect(chase.phase).toBe('leaving');
    expect(chase.hittable).toBe(false);
    expect(chase.hitWithCoal()).toBe('none');
    let back = false;
    for (let t = 0; t < T.leaveSeconds + T.cooldown + 1 && !back; t += DT) back = chase.update(DT, target(0, 0)) === 'arrived';
    expect(back).toBe(true);
    expect(chase.coalHits).toBe(0);
  });
});
