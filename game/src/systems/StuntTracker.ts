/**
 * Tracks the sleigh's stunts — slides, airtime, and wall bounces — and turns
 * them into the on-screen "gameified" meters.
 *
 * The tracker is pure game state: it reads the vehicle's per-frame state from
 * the Game, and the Hud reads its results. It knows nothing about rendering
 * or physics. A stunt is "live" while it is happening (the HUD shows a
 * growing counter) and "banked" when it ends (the HUD flashes the final
 * value and the session best updates). M2 will feed banked stunts into the
 * score combo.
 */

/** Minimum slide length (m) worth banking; shorter wiggles are ignored. */
const MIN_BANKED_SLIDE_METRES = 8;
/** Minimum airtime (s) worth banking; filters out bumps and tiny hops. */
const MIN_BANKED_AIR_SECONDS = 0.9;
/** Wall impacts below this speed (m/s) are scrapes, not bounces. */
const MIN_BOUNCE_SPEED = 3;
/**
 * A stunt is announced as a "New best!" only when it beats the record by
 * this factor; smaller record bumps update the bests panel silently (playtest:
 * early in a session every slide edged out the last and spammed "New best").
 */
const NOTABLE_BEST_FACTOR = 1.2;

/** What the tracker needs from the vehicle each frame. */
export interface StuntInput {
  /** Horizontal speed in m/s. */
  speed: number;
  /** Whether the sleigh is sliding (slip angle over the vehicle's threshold). */
  sliding: boolean;
  /** Whether the sleigh is off the ground. */
  airborne: boolean;
}

/**
 * Rating thresholds per stunt kind (tier 1, 2, 3). Tier 0 = banked but
 * unrated. Tuned so a clean corner slide rates "Nice", a long handbrake
 * slide "Great", and a whole-block slide or ramp + glide "Santa-stic".
 */
const TIER_THRESHOLDS: Record<'slide' | 'air', readonly [number, number, number]> = {
  slide: [10, 25, 45], // metres
  air: [1, 2, 3.5], // seconds
};

/** Display names for tiers 1..3 (index 0 unused). */
export const TIER_NAMES = ['', 'Nice', 'Great', 'Santa-stic'] as const;

/** A finished stunt, reported once when it ends. */
export interface BankedStunt {
  kind: 'slide' | 'air';
  /** Metres for slides, seconds for air. */
  value: number;
  /** True when this stunt beat the session best by a notable margin (see NOTABLE_BEST_FACTOR). */
  best: boolean;
  /** Rating 0..3 (see TIER_THRESHOLDS); drives popup styling and sound. */
  tier: number;
}

/** Rates a stunt value against its kind's thresholds. */
export function stuntTier(kind: 'slide' | 'air', value: number): number {
  return TIER_THRESHOLDS[kind].filter((threshold) => value >= threshold).length;
}

export class StuntTracker {
  /** Current slide length in metres (0 when not sliding). */
  slideMetres = 0;
  /** Current airtime in seconds (0 when grounded). */
  airSeconds = 0;
  /** Session bests. */
  bestSlideMetres = 0;
  bestAirSeconds = 0;
  /** Wall bounces this session. */
  bounces = 0;

  /** Stunt that ended this frame, or null. Valid until the next update(). */
  banked: BankedStunt | null = null;

  /**
   * Advances live stunts by one frame and banks any that just ended.
   *
   * @param deltaSeconds - Frame time in seconds.
   * @param input - The vehicle's state this frame.
   */
  update(deltaSeconds: number, input: StuntInput): void {
    this.banked = null;

    // Slides accumulate distance travelled while sliding on the ground. A
    // slide that carries into a jump stays live (sliding off a ramp is cool).
    if (input.sliding && !input.airborne) {
      this.slideMetres += input.speed * deltaSeconds;
    } else if (!input.airborne && this.slideMetres > 0) {
      this.bankSlide();
    }

    if (input.airborne) {
      this.airSeconds += deltaSeconds;
    } else if (this.airSeconds > 0) {
      this.bankAir();
    }
  }

  /**
   * Records a wall impact.
   *
   * @param impactSpeed - Speed into the wall in m/s (from the vehicle).
   * @returns True if it counted as a bounce (fast enough to matter).
   */
  recordImpact(impactSpeed: number): boolean {
    if (impactSpeed < MIN_BOUNCE_SPEED) return false;
    this.bounces += 1;
    return true;
  }

  /** Clears all live stunts and session stats (run reset). */
  reset(): void {
    this.slideMetres = 0;
    this.airSeconds = 0;
    this.bestSlideMetres = 0;
    this.bestAirSeconds = 0;
    this.bounces = 0;
    this.banked = null;
  }

  private bankSlide(): void {
    const value = this.slideMetres;
    this.slideMetres = 0;
    if (value < MIN_BANKED_SLIDE_METRES) return;
    const best = value > this.bestSlideMetres * NOTABLE_BEST_FACTOR;
    this.bestSlideMetres = Math.max(this.bestSlideMetres, value);
    this.banked = { kind: 'slide', value, best, tier: stuntTier('slide', value) };
  }

  private bankAir(): void {
    const value = this.airSeconds;
    this.airSeconds = 0;
    if (value < MIN_BANKED_AIR_SECONDS) return;
    const best = value > this.bestAirSeconds * NOTABLE_BEST_FACTOR;
    this.bestAirSeconds = Math.max(this.bestAirSeconds, value);
    // Air outranks a slide banked the same frame (landing out of a slide).
    this.banked = { kind: 'air', value, best, tier: stuntTier('air', value) };
  }
}
