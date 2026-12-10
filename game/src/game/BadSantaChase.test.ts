import { describe, expect, it } from 'vitest';
import { BAD_SANTA_TUNING, BadSantaChase, type ChaseTarget } from './BadSantaChase';

const MAX = 22; // the sleigh's default top ground speed (m/s)
const target = (x: number, z: number, altitude = 0): ChaseTarget => ({ x, z, altitude, maxSpeed: MAX });

/** Runs the chase for `seconds` at 60 Hz against a target moved by `move(t)`; returns the events seen. */
function run(chase: BadSantaChase, seconds: number, move: (t: number) => ChaseTarget): string[] {
  const events: string[] = [];
  const dt = 1 / 60;
  for (let t = 0; t < seconds; t += dt) {
    const event = chase.update(dt, move(t));
    if (event !== 'none') events.push(event);
  }
  return events;
}

describe('BadSantaChase', () => {
  it('only starts on a landing after enough airtime', () => {
    const chase = new BadSantaChase(BAD_SANTA_TUNING, 7);
    expect(chase.onLanding(1.2, 0, 0, 0)).toBe(false);
    expect(chase.phase).toBe('idle');
    expect(chase.onLanding(1.5, 0, 0, 0)).toBe(true);
    expect(chase.phase).toBe('chasing');
  });

  it('spawns 60–90 m behind the sleigh, facing it', () => {
    for (let seed = 1; seed < 20; seed++) {
      const chase = new BadSantaChase(BAD_SANTA_TUNING, seed);
      // Heading 0: forward is (0, -1), so behind is +z.
      chase.onLanding(2, 100, 50, 0);
      const d = Math.hypot(chase.x - 100, chase.z - 50);
      expect(d).toBeGreaterThanOrEqual(60);
      expect(d).toBeLessThanOrEqual(90);
      expect(chase.z).toBeGreaterThan(50);
      // Facing the sleigh: forward (sin yaw, cos yaw) points at it.
      const fx = Math.sin(chase.yaw);
      const fz = Math.cos(chase.yaw);
      expect((fx * (100 - chase.x) + fz * (50 - chase.z)) / d).toBeGreaterThan(0.99);
    }
  });

  it('is deterministic per seed', () => {
    const a = new BadSantaChase(BAD_SANTA_TUNING, 42);
    const b = new BadSantaChase(BAD_SANTA_TUNING, 42);
    a.onLanding(2, 0, 0, 1);
    b.onLanding(2, 0, 0, 1);
    expect([a.x, a.z]).toEqual([b.x, b.z]);
  });

  it('respects the cooldown after a chase ends', () => {
    const chase = new BadSantaChase(BAD_SANTA_TUNING, 3);
    chase.onLanding(2, 0, 0, 0);
    // Sleigh driving away at full speed: never caught, never 200 m clear, so the chase times out.
    const events = run(chase, BAD_SANTA_TUNING.maxChaseSeconds + 0.05, (t) => target(0, -MAX * t));
    expect(events[0]).toBe('timeout');
    expect(chase.onLanding(3, 0, 0, 0)).toBe(false); // still leaving
    run(chase, BAD_SANTA_TUNING.leaveSeconds + 0.1, () => target(0, -150));
    expect(chase.phase).toBe('idle');
    expect(chase.onLanding(3, 0, 0, 0)).toBe(false); // cooling down
    run(chase, BAD_SANTA_TUNING.cooldown, () => target(0, -150));
    expect(chase.onLanding(3, 0, 0, 0)).toBe(true);
  });

  it('catches a parked sleigh and then peels away', () => {
    const chase = new BadSantaChase(BAD_SANTA_TUNING, 5);
    chase.onLanding(2, 0, 0, 0);
    const events = run(chase, 15, () => target(0, 0));
    expect(events[0]).toBe('caught');
    expect(chase.cooldownLeft).toBeGreaterThan(0);
    expect(events).toContain('gone');
  });

  it('never catches a sleigh driving away at full speed', () => {
    const chase = new BadSantaChase(BAD_SANTA_TUNING, 9);
    chase.onLanding(2, 0, 0, 0); // spawns behind (+z); sleigh drives toward -z
    const events = run(chase, BAD_SANTA_TUNING.maxChaseSeconds + 1, (t) => target(0, -MAX * t));
    expect(events).not.toContain('caught');
    expect(chase.maxChaseSpeed(MAX)).toBeLessThan(MAX);
  });

  it('gives up when the sleigh gets 200 m away', () => {
    const chase = new BadSantaChase(BAD_SANTA_TUNING, 11);
    chase.onLanding(2, 0, 0, 0);
    const events = run(chase, 1, () => target(0, -400));
    expect(events[0]).toBe('escaped');
  });

  it('gives up after the sleigh flies high for 3 s', () => {
    const chase = new BadSantaChase(BAD_SANTA_TUNING, 13);
    chase.onLanding(2, 0, 0, 0);
    // Hovering 12 m up right above him: no catch (too high), escape after 3 s.
    const events = run(chase, 3.5, () => target(chase.x, chase.z, 12));
    expect(events[0]).toBe('escaped');
  });

  it('steers round a wall instead of driving through it', () => {
    // A wall across x in [-20, 20] at z in [-2, 2]; sleigh beyond it.
    const blocked = (x: number, z: number, r: number): boolean => Math.abs(x) < 20 + r && Math.abs(z) < 2 + r;
    const chase = new BadSantaChase(BAD_SANTA_TUNING, 17, blocked);
    chase.onLanding(2, 0, -30, 0); // heading 0: behind is +z → spawns at z ≈ +30..+60, beyond the wall
    let crossedInside = false;
    for (let i = 0; i < 60 * 15; i++) {
      chase.update(1 / 60, target(0, -30));
      if (blocked(chase.x, chase.z, 0)) crossedInside = true;
      if (chase.phase !== 'chasing') break;
    }
    expect(crossedInside).toBe(false);
  });

  it('reset clears the chase and the cooldown', () => {
    const chase = new BadSantaChase(BAD_SANTA_TUNING, 19);
    chase.onLanding(2, 0, 0, 0);
    run(chase, 1, () => target(0, -400));
    expect(chase.cooldownLeft).toBeGreaterThan(0);
    chase.reset(20);
    expect(chase.phase).toBe('idle');
    expect(chase.cooldownLeft).toBe(0);
    expect(chase.onLanding(2, 0, 0, 0)).toBe(true);
  });
});
