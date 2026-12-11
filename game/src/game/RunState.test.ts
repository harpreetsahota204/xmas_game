import { describe, expect, it } from 'vitest';
import { RunState } from './RunState';

/** In-memory stand-in for localStorage. */
function memoryStorage(): Pick<Storage, 'getItem' | 'setItem'> {
  const map = new Map<string, string>();
  return { getItem: (key) => map.get(key) ?? null, setItem: (key, value) => void map.set(key, value) };
}

describe('RunState outcome matrix', () => {
  it('scores gift→nice at base points and starts a combo', () => {
    const run = new RunState(4);
    const result = run.deliver('gift', 'nice', 0);
    expect(result).toMatchObject({ correct: true, points: 100, combo: 1 });
  });

  it('pays coal→naughty 1.5x and applies the combo multiplier', () => {
    const run = new RunState(4);
    run.deliver('gift', 'nice', 0);
    expect(run.deliver('coal', 'naughty', 0).points).toBe(Math.round(100 * 1.5 * 1.25));
  });

  it('treats coal→nice as the worst mistake: big Spirit loss, combo broken, time lost', () => {
    const run = new RunState(4);
    run.deliver('gift', 'nice', 0);
    const before = run.timeLeft;
    const result = run.deliver('coal', 'nice', 0.5);
    expect(result).toMatchObject({ correct: false, points: 0, spiritDelta: -0.35, combo: 0 });
    expect(run.timeLeft).toBe(before - 3);
  });

  it('treats gift→naughty as a minor mistake', () => {
    expect(new RunState(4).deliver('gift', 'naughty', 1).spiritDelta).toBe(-0.1);
  });

  it('doubles points at full Christmas Spirit', () => {
    expect(new RunState(4).deliver('gift', 'nice', 1).points).toBe(200);
  });
});

describe('RunState perfect streak', () => {
  it('adds the streak bonus on the 3rd and 6th correct delivery in a row', () => {
    const run = new RunState(10);
    const results = Array.from({ length: 6 }, (_, i) => run.deliver(i % 2 ? 'coal' : 'gift', i % 2 ? 'naughty' : 'nice', 0));
    expect(results.map((r) => r.streakBonus)).toEqual([0, 0, 15, 0, 0, 15]);
    expect(results.map((r) => r.timeDelta)).toEqual([6, 6, 21, 6, 6, 21]);
    expect(run.timeLeft).toBe(300 + 6 * 6 + 2 * 15);
  });

  it('restarts the count after a mistake', () => {
    const run = new RunState(10);
    run.deliver('gift', 'nice', 0);
    run.deliver('gift', 'nice', 0);
    expect(run.deliver('coal', 'nice', 0)).toMatchObject({ streakBonus: 0, timeDelta: -3 });
    // 2 correct + 1 wrong + 1 correct is not a streak of three.
    expect(run.deliver('gift', 'nice', 0).streakBonus).toBe(0);
    run.deliver('gift', 'nice', 0);
    expect(run.deliver('gift', 'nice', 0).streakBonus).toBe(15);
  });

  it('follows the streak tunables', () => {
    const run = new RunState(10, { streakLength: 2, streakBonusSeconds: 10 });
    run.deliver('gift', 'nice', 0);
    expect(run.deliver('gift', 'nice', 0)).toMatchObject({ streakBonus: 10, timeDelta: 16 });
  });
});

describe('RunState shift', () => {
  it('ends when the clock runs out', () => {
    const run = new RunState(10);
    let ended = false;
    for (let frame = 0; frame < 400 * 60 && !ended; frame++) ended = run.tick(1 / 60);
    expect(ended).toBe(true);
    expect(run.timeLeft).toBe(0);
  });

  it('ends early when the list is cleared and banks leftover time', () => {
    const run = new RunState(1);
    run.deliver('gift', 'nice', 0);
    expect(run.finished).toBe(true);
    expect(run.score).toBeGreaterThan(100);
  });

  it('grades by correct fraction and records only higher scores', () => {
    const storage = memoryStorage();
    const run = new RunState(4);
    run.deliver('gift', 'nice', 0);
    run.deliver('coal', 'naughty', 0);
    run.deliver('coal', 'nice', 0);
    run.deliver('gift', 'naughty', 0);
    const summary = run.summarize(0.8, storage);
    expect(summary).toMatchObject({ grade: 'C', correct: 2, total: 4, spiritPercent: 80, newHighScore: true });
    expect(new RunState(4).summarize(0, storage).newHighScore).toBe(false);
  });
});
