import { describe, expect, it } from 'vitest';
import { Sleigh, type DriveIntent } from './Sleigh';

/** Santa speed (Shift): faster on the ground and in the air, paid in magic. */
const DT = 1 / 60;
const idle: DriveIntent = { throttle: 0, steer: 0, drift: false, jumpPressed: false, jumpHeld: false };

function run(sleigh: Sleigh, seconds: number, intent: Partial<DriveIntent> = {}): void {
  for (let i = 0; i < Math.round(seconds / DT); i++) sleigh.update(DT, { ...idle, ...intent });
}

/** Ground speed (m/s) of a sleigh. */
function speed(sleigh: Sleigh): number {
  return Math.hypot(sleigh.velocityX, sleigh.velocityZ);
}

describe('Santa speed', () => {
  it('drives well past ground top speed and drains the gauge', () => {
    const sleigh = new Sleigh();
    sleigh.reset(0, 0, 0);
    run(sleigh, 5, { throttle: 1 });
    const cruise = speed(sleigh);
    expect(sleigh.magic).toBe(1);
    run(sleigh, 3, { throttle: 1, speedHeld: true });
    expect(sleigh.isSpeeding).toBe(true);
    expect(speed(sleigh)).toBeGreaterThan(cruise * 1.3);
    expect(sleigh.magic).toBeLessThan(0.7);
  });

  it('runs out with the gauge and does not recharge while held', () => {
    const sleigh = new Sleigh();
    sleigh.reset(0, 0, 0);
    run(sleigh, 8.6, { throttle: 1, speedHeld: true }); // ~8.3 s from a full gauge
    expect(sleigh.magic).toBeLessThan(sleigh.tuning.speedBoostMinMagic);
    expect(sleigh.isSpeeding).toBe(false);
    // Still holding on the empty gauge: it recharges as normal driving and never stutters back on.
    run(sleigh, 3, { throttle: 1, speedHeld: true });
    expect(sleigh.isSpeeding).toBe(false);
    expect(sleigh.magic).toBeGreaterThan(sleigh.tuning.speedBoostMinMagic);
    // A fresh press starts it again.
    run(sleigh, 0.1, { throttle: 1 });
    run(sleigh, 0.1, { throttle: 1, speedHeld: true });
    expect(sleigh.isSpeeding).toBe(true);
  });

  it('does nothing without throttle (no magic burned parked)', () => {
    const sleigh = new Sleigh();
    sleigh.reset(0, 0, 0);
    run(sleigh, 2, { speedHeld: true });
    expect(sleigh.isSpeeding).toBe(false);
    expect(sleigh.magic).toBe(1);
  });

  it('raises the flight cap too', () => {
    const fly = (boost: boolean): number => {
      const sleigh = new Sleigh();
      sleigh.reset(0, 0, 0);
      run(sleigh, 4, { throttle: 1 });
      sleigh.update(DT, { ...idle, throttle: 1, jumpPressed: true, jumpHeld: true });
      run(sleigh, 4, { throttle: 1, jumpHeld: true, speedHeld: boost });
      return speed(sleigh);
    };
    expect(fly(true)).toBeGreaterThan(fly(false) * 1.2);
  });
});
