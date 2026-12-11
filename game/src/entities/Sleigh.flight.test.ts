import { describe, expect, it } from 'vitest';
import { Sleigh, type DriveIntent } from './Sleigh';

/** Hold-to-climb magic flight and rooftop landing (playtest round 5). */
const DT = 1 / 60;
const idle: DriveIntent = { throttle: 0, steer: 0, drift: false, jumpPressed: false, jumpHeld: false };

function run(sleigh: Sleigh, seconds: number, intent: Partial<DriveIntent> = {}): void {
  for (let i = 0; i < Math.round(seconds / DT); i++) sleigh.update(DT, { ...idle, ...intent });
}

function hop(sleigh: Sleigh): void {
  sleigh.update(DT, { ...idle, jumpPressed: true, jumpHeld: true });
}

describe('Sleigh magic flight', () => {
  it('a tap hop is unchanged: lands within a second, never above 2.5 m', () => {
    const sleigh = new Sleigh();
    sleigh.reset(0, 0, 0);
    hop(sleigh);
    let peak = 0;
    for (let i = 0; i < 60 && sleigh.isAirborne; i++) {
      sleigh.update(DT, idle);
      peak = Math.max(peak, sleigh.position.y);
    }
    expect(sleigh.isAirborne).toBe(false);
    expect(peak).toBeLessThan(2.5);
  });

  it('holding the jump button climbs above the rooftops on one gauge, then hovers under the ceiling', () => {
    const sleigh = new Sleigh();
    sleigh.reset(0, 0, 0);
    hop(sleigh);
    run(sleigh, 6.5, { jumpHeld: true });
    expect(sleigh.position.y).toBeGreaterThan(55);
    // Cheap flight: well over half the gauge is spent, but some is left.
    expect(sleigh.magic).toBeGreaterThan(0.2);
    run(sleigh, 4, { jumpHeld: true });
    expect(sleigh.position.y).toBeLessThanOrEqual(sleigh.tuning.maxAltitude);
    expect(sleigh.magic).toBeLessThan(0.1);
  });

  it('letting go up high floats down gently instead of dropping', () => {
    const sleigh = new Sleigh();
    sleigh.reset(0, 0, 0);
    hop(sleigh);
    run(sleigh, 4, { jumpHeld: true });
    const top = sleigh.position.y;
    run(sleigh, 3);
    // ~5 m/s sink after easing out of the climb, far slower than free fall (24 m/s² drops > 100 m in 3 s).
    expect(top - sleigh.position.y).toBeGreaterThan(6);
    expect(top - sleigh.position.y).toBeLessThan(15);
    expect(sleigh.isAirborne).toBe(true);
  });

  it('lands on a roof, and driving off its edge goes airborne again', () => {
    const sleigh = new Sleigh();
    sleigh.reset(0, 0, 0);
    hop(sleigh);
    run(sleigh, 3, { jumpHeld: true });
    sleigh.setGroundHeight(15);
    // Float down onto the 15 m roof.
    for (let i = 0; i < 60 * 30 && sleigh.isAirborne; i++) sleigh.update(DT, idle);
    expect(sleigh.isAirborne).toBe(false);
    expect(sleigh.position.y).toBeCloseTo(15, 5);
    // The roof ends: the snow is 15 m below.
    sleigh.setGroundHeight(0);
    sleigh.update(DT, idle);
    expect(sleigh.isAirborne).toBe(true);
    for (let i = 0; i < 60 * 30 && sleigh.isAirborne; i++) sleigh.update(DT, idle);
    expect(sleigh.position.y).toBeCloseTo(0, 5);
  });
});

describe('Ramp launch', () => {
  it('a ramp at 22 m/s throws the rig ~13 m up and carries it 90+ m before touchdown', () => {
    const sleigh = new Sleigh();
    sleigh.reset(0, 0, 0);
    // Build speed straight ahead.
    run(sleigh, 6, { throttle: 1 });
    const speed = sleigh.speed;
    const start = sleigh.position.clone();
    sleigh.applyLift(14 + 0.5 * speed);
    sleigh.addForwardSpeed(8);
    let peak = 0;
    for (let i = 0; i < 60 * 20 && (i === 0 || sleigh.isAirborne); i++) {
      sleigh.update(DT, { ...idle, throttle: 1 });
      peak = Math.max(peak, sleigh.position.y);
    }
    expect(speed).toBeGreaterThan(18);
    expect(peak).toBeGreaterThan(10);
    expect(Math.hypot(sleigh.position.x - start.x, sleigh.position.z - start.z)).toBeGreaterThan(90);
  });

  it('pressing slide up high dives back to the street in a few seconds and touches down softly', () => {
    const sleigh = new Sleigh();
    sleigh.reset(0, 0, 0);
    hop(sleigh);
    run(sleigh, 7, { jumpHeld: true });
    expect(sleigh.position.y).toBeGreaterThan(55);
    let seconds = 0;
    let lastVy = 0;
    let previousY = sleigh.position.y;
    // Still holding the climb button too: the dive wins.
    while (sleigh.isAirborne && seconds < 6) {
      sleigh.update(DT, { ...idle, drift: true, jumpHeld: true });
      lastVy = (sleigh.position.y - previousY) / DT;
      previousY = sleigh.position.y;
      seconds += DT;
    }
    expect(sleigh.isAirborne).toBe(false);
    expect(seconds).toBeLessThan(3.5);
    // Flared: the last airborne step was slow, not a 40 m/s slam.
    expect(lastVy).toBeGreaterThan(-8);
  });

  it('a slide held through a ramp launch does not dive (needs a fresh press in the air)', () => {
    const held = new Sleigh();
    const free = new Sleigh();
    for (const sleigh of [held, free]) {
      sleigh.reset(0, 0, 0);
      sleigh.applyLift(25);
    }
    let heldPeak = 0;
    let freePeak = 0;
    for (let i = 0; i < 90; i++) {
      held.update(DT, { ...idle, drift: true });
      free.update(DT, idle);
      heldPeak = Math.max(heldPeak, held.position.y);
      freePeak = Math.max(freePeak, free.position.y);
    }
    expect(held.isDiving).toBe(false);
    expect(heldPeak).toBeCloseTo(freePeak, 1);
  });
});

