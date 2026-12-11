/**
 * The rules of one delivery shift: clock, score, combo, the naughty/nice
 * outcome matrix, the end-of-run grade, and the local high score.
 *
 * Pure game state — no rendering, physics or DOM — so the rules can be unit
 * tested headless and tuned in one place (see DESIGN.md "Scoring",
 * "Naughty / nice", "Christmas Spirit meter", "Failure model").
 *
 * Christmas Spirit is ONE meter shared with the glide (user decision,
 * 2026-12-10): the vehicle owns the 0..1 level (recharge while driving,
 * drain while gliding — playtest-locked rates); RunState reports how much a
 * delivery adds or removes, and reads the level for the score multiplier.
 *
 * Owned by Game: created per run, fed delivery outcomes and frame time, read
 * by the HUD.
 */

/** What was thrown. */
export type ThrowItem = 'gift' | 'coal';
/** Who lives at the house. */
export type Household = 'nice' | 'naughty';

/** The four cells of DESIGN.md's outcome matrix. */
export type DeliveryOutcome = 'gift-nice' | 'coal-naughty' | 'gift-naughty' | 'coal-nice';

/** Everything the Game and HUD need to react to one delivery. */
export interface DeliveryResult {
  outcome: DeliveryOutcome;
  /** True for the two correct cells. */
  correct: boolean;
  /** Points added to the score (0 for mistakes). */
  points: number;
  /** Seconds added to the clock (negative = time lost); includes {@link streakBonus}. */
  timeDelta: number;
  /** Of `timeDelta`, the seconds a perfect streak earned (0 when this delivery didn't complete one). */
  streakBonus: number;
  /** Change to apply to the Christmas Spirit meter (-1..1 of the full bar). */
  spiritDelta: number;
  /** Combo count after this delivery (0 = broken). */
  combo: number;
}

/** Tunables for a shift; DESIGN.md "Open tunables" live here. */
export interface RunTuning {
  /** Shift length in seconds (DESIGN: ~2–3 min). */
  shiftSeconds: number;
  /** Base points per correct delivery. */
  basePoints: number;
  /** Coal pays more than gifts: it is the riskier read (DESIGN "Coal has to pay"). */
  coalPointsMultiplier: number;
  /** Combo multiplier gained per consecutive correct delivery. */
  comboStep: number;
  /** Combo multiplier cap. */
  comboMax: number;
  /** Score multiplier at full Spirit (scales linearly from 1 at empty). */
  spiritMultiplierMax: number;
  /** Seconds added for a correct delivery. */
  timeBonusSeconds: number;
  /** Correct deliveries in a row that complete a perfect streak (every multiple pays). */
  streakLength: number;
  /** Extra seconds for each completed perfect streak, on top of the per-delivery bonus. */
  streakBonusSeconds: number;
  /** Seconds lost for a wrong delivery (the "stumble"). */
  stumbleSeconds: number;
  /** Spirit gained for a correct delivery. */
  spiritGain: number;
  /** Spirit lost for gift-to-naughty (a shrug). */
  spiritLossMinor: number;
  /** Spirit lost for coal-to-nice (the sin). */
  spiritLossMajor: number;
  /** Points per remaining second when the list is cleared early. */
  pointsPerSecondLeft: number;
}

export const DEFAULT_RUN_TUNING: RunTuning = {
  shiftSeconds: 150, // 2.5 min — middle of DESIGN's 2–3 min shift
  basePoints: 100,
  coalPointsMultiplier: 1.5,
  comboStep: 0.25, // x1, x1.25, x1.5 … per streak step
  comboMax: 3,
  spiritMultiplierMax: 2,
  timeBonusSeconds: 6,
  // User request (2026-12-11): three perfect deliveries in a row buy 15 s.
  // Pays at combo 3, 6, 9 … so a long clean run keeps earning.
  streakLength: 3,
  streakBonusSeconds: 15,
  stumbleSeconds: 3,
  spiritGain: 0.18,
  spiritLossMinor: 0.1,
  spiritLossMajor: 0.35, // DESIGN: coal-to-nice is the worst mistake by design
  pointsPerSecondLeft: 10,
};

/** Grade bands by fraction of the list delivered correctly (DESIGN end-of-run grade). */
const GRADE_BANDS: readonly (readonly [minFraction: number, grade: string])[] = [
  [1, 'S'],
  [0.85, 'A'],
  [0.65, 'B'],
  [0.45, 'C'],
  [0, 'D'],
];

/** localStorage key for the high score (versioned so a rules change can reset it). */
const HIGH_SCORE_KEY = 'santa-sleigh-delivery:high-score:v1';

/** End-of-run summary for the results screen. */
export interface RunSummary {
  score: number;
  grade: string;
  delivered: number;
  correct: number;
  total: number;
  bestCombo: number;
  /** Christmas Spirit at the end of the shift, 0..100 %. */
  spiritPercent: number;
  highScore: number;
  newHighScore: boolean;
}

export class RunState {
  readonly tuning: RunTuning;
  /** Seconds left in the shift. */
  timeLeft: number;
  score = 0;
  /** Consecutive correct deliveries. */
  combo = 0;
  bestCombo = 0;
  delivered = 0;
  correct = 0;
  /** True once the clock hits zero or the list is cleared. */
  finished = false;

  /**
   * @param total - Number of houses on this shift's list.
   * @param tuning - Optional overrides.
   */
  constructor(
    readonly total: number,
    tuning: Partial<RunTuning> = {},
  ) {
    this.tuning = { ...DEFAULT_RUN_TUNING, ...tuning };
    this.timeLeft = this.tuning.shiftSeconds;
  }

  /** Current combo multiplier (x1 with no streak). */
  get comboMultiplier(): number {
    return Math.min(this.tuning.comboMax, 1 + Math.max(0, this.combo - 1) * this.tuning.comboStep);
  }

  /**
   * Advances the shift clock.
   *
   * @param deltaSeconds - Frame time.
   * @returns True on the frame the shift ends.
   */
  tick(deltaSeconds: number): boolean {
    if (this.finished) return false;
    this.timeLeft = Math.max(0, this.timeLeft - deltaSeconds);
    if (this.timeLeft === 0) {
      this.finished = true;
      return true;
    }
    return false;
  }

  /**
   * Scores one delivery against the outcome matrix.
   *
   * @param item - What was thrown.
   * @param household - Who lives there.
   * @param spirit - Current Christmas Spirit level 0..1 (score multiplier).
   * @returns What happened, for the Game, Spirit meter and HUD to apply.
   */
  deliver(item: ThrowItem, household: Household, spirit: number): DeliveryResult {
    const t = this.tuning;
    const outcome: DeliveryOutcome = `${item}-${household}`;
    const correct = outcome === 'gift-nice' || outcome === 'coal-naughty';
    this.delivered += 1;

    if (!correct) {
      this.combo = 0;
      this.timeLeft = Math.max(0, this.timeLeft - t.stumbleSeconds);
      const spiritDelta = outcome === 'coal-nice' ? -t.spiritLossMajor : -t.spiritLossMinor;
      this.checkCleared();
      return { outcome, correct, points: 0, timeDelta: -t.stumbleSeconds, streakBonus: 0, spiritDelta, combo: 0 };
    }

    this.correct += 1;
    this.combo += 1;
    this.bestCombo = Math.max(this.bestCombo, this.combo);
    const itemMultiplier = item === 'coal' ? t.coalPointsMultiplier : 1;
    const spiritMultiplier = 1 + (t.spiritMultiplierMax - 1) * clamp01(spirit);
    const points = Math.round(t.basePoints * itemMultiplier * this.comboMultiplier * spiritMultiplier);
    this.score += points;
    // The streak rides on the combo, so anything that breaks the combo (a
    // wrong item, Bad Santa's catch) also restarts the count toward the bonus.
    const streakBonus = this.combo % t.streakLength === 0 ? t.streakBonusSeconds : 0;
    const timeDelta = t.timeBonusSeconds + streakBonus;
    this.timeLeft += timeDelta;
    this.checkCleared();
    return { outcome, correct, points, timeDelta, streakBonus, spiritDelta: t.spiritGain, combo: this.combo };
  }

  /**
   * Builds the end-of-run summary and records the high score.
   *
   * @param spirit - Christmas Spirit level 0..1 at the end of the shift.
   * @param storage - Persistence (localStorage in the browser; injectable for tests).
   */
  summarize(spirit: number, storage: Pick<Storage, 'getItem' | 'setItem'> | null): RunSummary {
    const fraction = this.total > 0 ? this.correct / this.total : 0;
    const grade = GRADE_BANDS.find(([min]) => fraction >= min)?.[1] ?? 'D';
    const previous = Number(storage?.getItem(HIGH_SCORE_KEY) ?? 0) || 0;
    const newHighScore = this.score > previous;
    if (newHighScore) storage?.setItem(HIGH_SCORE_KEY, String(this.score));
    return {
      score: this.score,
      grade,
      delivered: this.delivered,
      correct: this.correct,
      total: this.total,
      bestCombo: this.bestCombo,
      spiritPercent: Math.round(clamp01(spirit) * 100),
      highScore: Math.max(previous, this.score),
      newHighScore,
    };
  }

  /** Clearing the whole list ends the shift early and banks leftover time. */
  private checkCleared(): void {
    if (this.delivered < this.total || this.finished) return;
    this.score += Math.round(this.timeLeft * this.tuning.pointsPerSecondLeft);
    this.finished = true;
  }
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}
