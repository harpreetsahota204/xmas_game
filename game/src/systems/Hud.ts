import type { DeliveryResult, Household, RunSummary, ThrowItem } from '../game/RunState';
import { SpiritBar } from '../ui/SpiritBar';
import { stuntTier, TIER_NAMES, type BankedStunt, type StuntTracker } from './StuntTracker';

/**
 * The game's interface: gameplay HUD, event banners, loading, pause and the
 * end-of-shift results screen. 1930s title-card styling lives in
 * styles.css; the element contract (ids) lives in index.html.
 *
 * Zones (threejs-game-ui-designer): objective top-left (shift clock,
 * deliveries left, nearest-house arrow), score + combo top-right, Christmas
 * Spirit bottom-left, throw keys bottom-centre, speed bottom-right, short
 * banners centre-top. Numbers use tabular figures in fixed-width slots so
 * nothing shifts as values change.
 *
 * Reads game state passed in by Game each frame (single source of truth);
 * owns no game rules. Text writes are skipped when a value is unchanged.
 */

/** km/h conversion for display. */
const MS_TO_KMH = 3.6;
/** How long a banner stays visible, in ms. */
const BANNER_MS = 1400;
/** A perfect-streak banner holds longer: it carries a second line and is the rarer beat. */
const STREAK_BANNER_MS = 2200;
/** How long a clock tag (+6s, −3s, +15s) stays up, in ms. */
const CLOCK_TAG_MS = 1500;
/** The gold streak tag lands just after the per-delivery tag, so the two read as "+6, then +15 more". */
const STREAK_TAG_DELAY_MS = 220;
/** Clock pulse on a perfect streak, in ms. */
const CLOCK_PULSE_MS = 650;
/** Circumference of the clock ring (r = 18 in the SVG viewBox). */
const CLOCK_CIRCUMFERENCE = 2 * Math.PI * 18;

/**
 * Speed gauge geometry (SVG viewBox units, centre 70,70). The dial sweeps
 * 240° from -120° (0 km/h, lower left) to +120° (max, lower right). Ground
 * top speed is ~79 km/h; Santa-magic flight reaches ~151 km/h, so the dial
 * runs to 160 with a gold "magic" zone from 80 — speed you only get by
 * spending Christmas Spirit.
 */
const GAUGE_CENTER = 70;
const GAUGE_MAX_KMH = 160;
const GAUGE_REDLINE_KMH = 80;
const GAUGE_SWEEP_DEG = 240;
const GAUGE_START_DEG = -120;
/** Cog: teeth count and radii; spins with speed for a steampunk feel. */
const COG_TEETH = 14;
const COG_OUTER = 64;
const COG_INNER = 57;
/** Cog spin (degrees per second) per km/h. */
const COG_DEG_PER_KMH_S = 4;
const SVG_NS = 'http://www.w3.org/2000/svg';

/** Per-frame vehicle state the HUD displays. */
export interface HudVehicleState {
  speed: number;
  sliding: boolean;
  airborne: boolean;
  gliding: boolean;
  /** Christmas Spirit 0..1 (also the glide fuel). */
  magic: number;
}

/** Per-frame shift state (optional: without it the HUD hides the shift readouts). */
export interface HudShiftState {
  timeLeft: number;
  shiftSeconds: number;
  score: number;
  comboMultiplier: number;
  niceLeft: number;
  naughtyLeft: number;
  /**
   * The house the guide lights lead to (else the nearest undelivered one),
   * relative to the sleigh's heading: bearing (rad, 0 = ahead, + = right)
   * and distance (m).
   */
  nearest: { bearing: number; distance: number } | null;
  throwReady: boolean;
  /** Aim lock: the item the locked house wants (its key glows), or null when no throw would be guided. */
  throwLock: ThrowItem | null;
}

export class Hud {
  private readonly hudRoot = this.getElement('#hud');
  private readonly speedValue = this.getElement('#speed-value');
  private readonly gaugeNeedle = this.getElement('#gauge-needle');
  private readonly gaugeCog = this.getElement('#gauge-cog');
  private readonly spiritBar = new SpiritBar(this.getElement('#spirit-bar') as HTMLCanvasElement);
  private readonly spiritMeter = this.getElement('#spirit-meter');
  private readonly stuntLive = this.getElement('#stunt-live');
  private readonly stuntBanked = this.getElement('#stunt-banked');
  private readonly clockBadge = this.getElement('.clock-badge');
  private readonly clockValue = this.getElement('#clock-value');
  private readonly clockTags = this.getElement('#clock-tags');
  private readonly clockArc = this.getElement('#clock-arc');
  private readonly niceLeft = this.getElement('#nice-left');
  private readonly naughtyLeft = this.getElement('#naughty-left');
  private readonly nearest = this.getElement('#nearest');
  private readonly nearestArrow = this.getElement('#nearest-arrow');
  private readonly nearestDistance = this.getElement('#nearest-distance');
  private readonly scoreValue = this.getElement('#score-value');
  private readonly comboBadge = this.getElement('#combo-badge');
  private readonly comboValue = this.getElement('#combo-value');
  private readonly throwGift = this.getElement('#throw-gift');
  private readonly throwCoal = this.getElement('#throw-coal');
  /** Phone throw buttons: they glow with the aim lock like the key plates. */
  private readonly touchGift = this.getElement('#touch-gift');
  private readonly touchCoal = this.getElement('#touch-coal');
  private readonly loadingScreen = this.getElement('#loading-screen');
  private readonly pauseScreen = this.getElement('#pause-screen');
  private readonly resultsScreen = this.getElement('#results-screen');
  private readonly spiritLoss = this.getElement('#spirit-loss');
  /** Clears the Spirit-loss flash once it has played (reduced motion has no animationend). */
  private spiritLossTimer = 0;
  private readonly pursuit = this.getElement('#pursuit');
  private readonly pursuitLabel = this.getElement('#pursuit-label');
  private readonly pursuitFill = this.getElement('#pursuit-fill');
  /** Last pursuit state and fill written (skips redundant DOM writes). */
  private pursuitState = 'off';
  private pursuitShare = -1;

  /** Tier shown on the live counter last frame (drives the tier-up pop). */
  private lastLiveTier = 0;
  /** Last written strings, to skip redundant DOM writes. */
  private readonly lastText = new Map<HTMLElement, string>();
  /** Score shown, eased toward the real score for a count-up. */
  private displayedScore = 0;
  /** Cog rotation (degrees), advanced by speed each frame. */
  private cogAngle = 0;
  private lastFrameTime = performance.now();

  constructor() {
    // The game is running once a Hud exists: drop the loading card.
    this.loadingScreen.hidden = true;
    this.hudRoot.classList.remove('shift-off');
    this.buildGauge();
  }

  /**
   * Refreshes every gameplay readout.
   *
   * @param vehicle - Sleigh state this frame.
   * @param stunts - Stunt tracker (live counter).
   * @param shift - Delivery-shift state, when a shift is running.
   */
  update(vehicle: HudVehicleState, stunts: StuntTracker, shift?: HudShiftState): void {
    const kmh = vehicle.speed * MS_TO_KMH;
    this.setText(this.speedValue, String(Math.round(kmh)));
    this.updateGauge(kmh);
    this.spiritBar.setLevel(vehicle.magic);
    this.spiritMeter.classList.toggle('gliding', vehicle.gliding);
    this.spiritMeter.classList.toggle('low', vehicle.magic < 0.15);
    this.updateLiveStunt(stunts);
    this.hudRoot.classList.toggle('shift-off', !shift);
    if (shift) this.updateShift(shift);
  }

  /** Shows the end-of-stunt banner (called by Game for announced stunts). */
  showBanked(stunt: BankedStunt): void {
    const label = stunt.kind === 'slide' ? `${Math.round(stunt.value)} m slide` : `${stunt.value.toFixed(1)} s air`;
    const rating = stunt.tier > 0 ? `${TIER_NAMES[stunt.tier]}! ` : '';
    this.banner(stunt.best ? `New best! ${rating}${label}` : `${rating}${label}`, `tier-${stunt.tier}`);
  }

  /** Flashes a "Bounce!" banner for a hard wall hit. */
  showBounce(): void {
    this.banner('Bounce!', 'bounce');
  }

  /**
   * Shows delivery feedback. Correct deliveries celebrate with points;
   * coal-to-nice is the loudest, saddest banner on purpose (DESIGN: "the sin").
   * A delivery that completes a perfect streak leads with the streak bonus and
   * keeps the points as a second line: banners replace each other, so a
   * separate streak banner would wipe the delivery one.
   */
  showDelivery(result: DeliveryResult, item: ThrowItem, household: Household): void {
    this.popClock(result);
    if (result.correct) {
      const what = item === 'gift' ? 'Merry Christmas!' : 'Coal for you!';
      const combo = result.combo > 1 ? ` · combo ${result.combo}` : '';
      const line = `${what} +${result.points}${combo}`;
      if (result.streakBonus > 0) this.banner(`Perfect streak! +${result.streakBonus}s`, 'streak', line, STREAK_BANNER_MS);
      else this.banner(line, 'delivery-good');
    } else if (household === 'nice') {
      this.banner('Oh no — coal for a nice kid!', 'delivery-sin');
    } else {
      this.banner('Wasted a gift on a naughty kid', 'delivery-bad');
    }
  }

  /** Shows an alarm banner (Bad Santa's arrival and theft) in the loud delivery-sin style. */
  /**
   * Spirit knocked out: the meter jolts and flashes red and the amount
   * floats up off it ("-20%"), so the loss is felt, not just a shorter bar.
   *
   * @param amount - Spirit actually lost (0..1 of the full bar).
   */
  showSpiritLoss(amount: number): void {
    const percent = Math.round(amount * 100);
    this.spiritLoss.textContent = percent > 0 ? `\u2212${percent}%` : '';
    // Restart both animations even mid-play: drop the classes, force a reflow, re-add.
    this.spiritMeter.classList.remove('hurt');
    this.spiritLoss.classList.remove('show');
    void this.spiritMeter.offsetWidth;
    this.spiritMeter.classList.add('hurt');
    this.spiritLoss.classList.add('show');
    window.clearTimeout(this.spiritLossTimer);
    this.spiritLossTimer = window.setTimeout(() => {
      this.spiritMeter.classList.remove('hurt');
      this.spiritLoss.classList.remove('show');
    }, 1200);
  }

  /**
   * Bad Santa's pursuit badge: hidden when he's away, red "He sees you"
   * while he has eyes on the sleigh, amber "Stay hidden" with a bar filling
   * toward losing him while he searches.
   *
   * @param state - 'off', 'spotted' or 'searching'.
   * @param lostShare - While searching: how close to losing him (0..1).
   */
  setPursuit(state: 'off' | 'spotted' | 'searching', lostShare = 0): void {
    if (state !== this.pursuitState) {
      this.pursuitState = state;
      this.pursuit.dataset.state = state;
      this.setText(this.pursuitLabel, state === 'searching' ? 'Stay hidden' : 'He sees you');
    }
    const share = Math.round(Math.min(1, Math.max(0, lostShare)) * 100) / 100;
    if (share !== this.pursuitShare) {
      this.pursuitShare = share;
      this.pursuitFill.style.transform = `scaleX(${share})`;
    }
  }

  showAlert(text: string): void {
    this.banner(text, 'delivery-sin');
  }

  /** Shows a missed-throw nudge. */
  showMiss(): void {
    this.banner('Missed!', 'miss');
  }

  /** Flashes a throw key (pressed feedback). */
  flashThrow(item: ThrowItem): void {
    const key = item === 'gift' ? this.throwGift : this.throwCoal;
    key.animate([{ transform: 'translateY(3px) scale(0.94)' }, { transform: 'none' }], { duration: 160, easing: 'ease-out' });
  }

  /** Shows a "Now playing" credit card for a few seconds. */
  showNowPlaying(credit: string): void {
    const card = this.getElement('#now-playing');
    this.getElement('#now-playing-title').textContent = credit;
    card.hidden = false;
    card.getAnimations().forEach((animation) => animation.cancel());
    const animation = card.animate(
      [
        { opacity: 0, transform: 'translateX(20px)' },
        { opacity: 1, transform: 'none', offset: 0.08 },
        { opacity: 1, transform: 'none', offset: 0.85 },
        { opacity: 0, transform: 'none' },
      ],
      { duration: 5000, easing: 'ease-out' },
    );
    animation.onfinish = () => {
      card.hidden = true;
    };
  }

  /** Fills the pause screen's music credits (text only — values come from a file). */
  setMusicCredits(credits: readonly string[]): void {
    const list = this.getElement('#music-credit-list');
    list.replaceChildren(
      ...credits.map((credit) => {
        const item = document.createElement('li');
        item.textContent = credit;
        return item;
      }),
    );
  }

  /** Updates the mute button label. */
  setMusicMuted(muted: boolean): void {
    this.getElement('#mute-button').innerHTML = `${muted ? 'Music off' : 'Music on'} <kbd>M</kbd>`;
  }

  /** Shows or hides the pause screen. */
  setPaused(paused: boolean): void {
    this.pauseScreen.hidden = !paused;
  }

  /**
   * Shows the end-of-shift results.
   *
   * @param summary - Run summary from RunState.
   * @param stunts - Session stunt bests.
   */
  showResults(summary: RunSummary, stunts: StuntTracker): void {
    this.setText(this.getElement('#result-grade'), summary.grade);
    this.setText(this.getElement('#result-score'), summary.score.toLocaleString());
    this.setText(this.getElement('#result-delivered'), `${summary.correct}/${summary.total}`);
    this.setText(this.getElement('#result-combo'), String(summary.bestCombo));
    this.setText(this.getElement('#result-spirit'), `${summary.spiritPercent}%`);
    this.setText(
      this.getElement('#result-stunts'),
      `${Math.round(stunts.bestSlideMetres)} m · ${stunts.bestAirSeconds.toFixed(1)} s`,
    );
    this.setText(this.getElement('#result-high'), summary.highScore.toLocaleString());
    this.getElement('#result-new-high').hidden = !summary.newHighScore;
    this.resultsScreen.dataset.grade = summary.grade;
    this.resultsScreen.hidden = false;
    this.getElement('#restart-button').focus();
  }

  /** Hides the results screen (new shift). */
  hideResults(): void {
    this.resultsScreen.hidden = true;
    this.displayedScore = 0;
  }

  private updateShift(shift: HudShiftState): void {
    // Clock: m:ss in a fixed slot; the ring drains; urgent styling under 20 s.
    const seconds = Math.ceil(shift.timeLeft);
    this.setText(this.clockValue, `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`);
    const fraction = Math.min(1, shift.timeLeft / shift.shiftSeconds);
    this.clockArc.style.strokeDashoffset = String(CLOCK_CIRCUMFERENCE * (1 - fraction));
    this.hudRoot.classList.toggle('urgent', shift.timeLeft < 20);

    this.setText(this.niceLeft, String(shift.niceLeft));
    this.setText(this.naughtyLeft, String(shift.naughtyLeft));

    // Nearest-house arrow: rotate by bearing; distance in metres.
    this.nearest.hidden = !shift.nearest;
    if (shift.nearest) {
      this.nearestArrow.style.transform = `rotate(${shift.nearest.bearing.toFixed(3)}rad)`;
      this.setText(this.nearestDistance, `${Math.round(shift.nearest.distance)} m`);
    }

    // Score counts up toward the real value (eased) — a small reward beat.
    this.displayedScore += (shift.score - this.displayedScore) * 0.2;
    if (Math.abs(shift.score - this.displayedScore) < 1) this.displayedScore = shift.score;
    this.setText(this.scoreValue, Math.round(this.displayedScore).toLocaleString());

    const combo = shift.comboMultiplier;
    this.setText(this.comboValue, combo.toFixed(combo % 1 === 0 ? 0 : 2).replace(/0$/, ''));
    this.comboBadge.dataset.active = String(combo > 1);

    this.throwGift.classList.toggle('cooling', !shift.throwReady);
    this.throwCoal.classList.toggle('cooling', !shift.throwReady);
    this.throwGift.classList.toggle('locked', shift.throwLock === 'gift');
    this.throwCoal.classList.toggle('locked', shift.throwLock === 'coal');
    this.touchGift.classList.toggle('locked', shift.throwLock === 'gift');
    this.touchCoal.classList.toggle('locked', shift.throwLock === 'coal');
  }

  /** Needle angle for a speed, clamped to the dial. */
  private gaugeAngle(kmh: number): number {
    return GAUGE_START_DEG + GAUGE_SWEEP_DEG * Math.min(1, Math.max(0, kmh / GAUGE_MAX_KMH));
  }

  /** Points the needle and spins the cog with speed. */
  private updateGauge(kmh: number): void {
    const now = performance.now();
    const dt = Math.min(0.1, (now - this.lastFrameTime) / 1000);
    this.lastFrameTime = now;
    this.gaugeNeedle.style.transform = `rotate(${this.gaugeAngle(kmh).toFixed(1)}deg)`;
    this.cogAngle = (this.cogAngle + kmh * COG_DEG_PER_KMH_S * dt) % 360;
    this.gaugeCog.style.transform = `rotate(${this.cogAngle.toFixed(1)}deg)`;
  }

  /** Builds the gauge's cog, tick marks, numerals and redline arc once. */
  private buildGauge(): void {
    const c = GAUGE_CENTER;
    const polar = (radius: number, degrees: number): [number, number] => {
      const radians = ((degrees - 90) * Math.PI) / 180; // 0° = 12 o'clock
      return [c + radius * Math.cos(radians), c + radius * Math.sin(radians)];
    };

    // Cog: alternating outer/inner points with flat-topped teeth.
    const points: string[] = [];
    const step = 360 / COG_TEETH;
    for (let i = 0; i < COG_TEETH; i++) {
      const a = i * step;
      for (const [r, offset] of [[COG_INNER, 0], [COG_OUTER, 0.18], [COG_OUTER, 0.5], [COG_INNER, 0.68]] as const) {
        const [x, y] = polar(r, a + offset * step);
        points.push(`${x.toFixed(1)},${y.toFixed(1)}`);
      }
    }
    this.gaugeCog.setAttribute('d', `M${points.join('L')}Z`);

    // Ticks every 10 km/h (major every 20, numerals every 40 so 0-160 stays legible).
    const ticks = this.getElement('#gauge-ticks');
    for (let kmh = 0; kmh <= GAUGE_MAX_KMH; kmh += 10) {
      const major = kmh % 20 === 0;
      const angle = this.gaugeAngle(kmh);
      const [x1, y1] = polar(major ? 34 : 37, angle);
      const [x2, y2] = polar(41, angle);
      const line = document.createElementNS(SVG_NS, 'line');
      line.setAttribute('x1', x1.toFixed(1));
      line.setAttribute('y1', y1.toFixed(1));
      line.setAttribute('x2', x2.toFixed(1));
      line.setAttribute('y2', y2.toFixed(1));
      line.setAttribute('stroke-width', major ? '2' : '1');
      ticks.append(line);
      if (kmh % 40 === 0) {
        const [tx, ty] = polar(26, angle);
        const label = document.createElementNS(SVG_NS, 'text');
        label.setAttribute('x', tx.toFixed(1));
        label.setAttribute('y', ty.toFixed(1));
        label.textContent = String(kmh);
        ticks.append(label);
      }
    }

    // Redline arc from GAUGE_REDLINE_KMH to the end of the dial.
    const [rx1, ry1] = polar(39, this.gaugeAngle(GAUGE_REDLINE_KMH));
    const [rx2, ry2] = polar(39, this.gaugeAngle(GAUGE_MAX_KMH));
    this.getElement('#gauge-redline').setAttribute('d', `M${rx1.toFixed(1)} ${ry1.toFixed(1)} A39 39 0 0 1 ${rx2.toFixed(1)} ${ry2.toFixed(1)}`);
    this.gaugeNeedle.style.transform = `rotate(${GAUGE_START_DEG}deg)`;
  }

  private updateLiveStunt(stunts: StuntTracker): void {
    // Airtime wins over a slide that carried into the jump; the counter grows
    // and warms as it climbs through rating tiers.
    const inAir = stunts.airSeconds > 0.2;
    const sliding = stunts.slideMetres > 2;
    const live = inAir ? `Air ${stunts.airSeconds.toFixed(1)} s` : sliding ? `Slide ${Math.round(stunts.slideMetres)} m` : '';
    this.setText(this.stuntLive, live);
    const tier = inAir ? stuntTier('air', stunts.airSeconds) : sliding ? stuntTier('slide', stunts.slideMetres) : 0;
    if (tier !== this.lastLiveTier) {
      this.stuntLive.dataset.tier = String(tier);
      if (tier > this.lastLiveTier) {
        this.stuntLive.animate(
          [{ transform: 'translateX(-50%) scale(1)' }, { transform: 'translateX(-50%) scale(1.3)' }, { transform: 'translateX(-50%) scale(1)' }],
          { duration: 260, easing: 'ease-out' },
        );
      }
      this.lastLiveTier = tier;
    }
  }

  /**
   * Shows where a delivery's seconds went, at the shift clock: a small tag
   * for the per-delivery bonus (green) or stumble (red) and, when a perfect
   * streak paid out, a bigger gold tag plus a gold pulse of the clock. The
   * clock's own jump is too small to notice mid-drive.
   */
  private popClock(result: DeliveryResult): void {
    const still = prefersReducedMotion();
    // Only this delivery's tags: a leftover from a quick previous delivery would make the row ambiguous.
    this.clockTags.replaceChildren();
    const base = result.timeDelta - result.streakBonus;
    if (base !== 0) this.clockTag(`${base > 0 ? '+' : '−'}${Math.abs(base)}s`, base > 0 ? 'gain' : 'loss', 0, still);
    if (result.streakBonus <= 0) return;
    this.clockTag(`+${result.streakBonus}s`, 'streak', STREAK_TAG_DELAY_MS, still);
    // Literal colours: --ink and --gold-bright (keyframe values don't take var() everywhere).
    const rest = '3px 3px 0 #140e0a';
    const glow = '3px 3px 0 #140e0a, 0 0 0 4px #ffd27a, 0 0 22px 8px rgba(255, 210, 122, 0.85)';
    this.clockBadge.animate(
      still
        ? [{ boxShadow: rest }, { boxShadow: glow, offset: 0.3 }, { boxShadow: rest }]
        : [
            { transform: 'scale(1)', boxShadow: rest },
            { transform: 'scale(1.22)', boxShadow: glow, offset: 0.3 },
            { transform: 'scale(1)', boxShadow: rest },
          ],
      { duration: CLOCK_PULSE_MS, delay: STREAK_TAG_DELAY_MS, easing: 'ease-out' },
    );
  }

  /**
   * Spawns one clock tag under the clock that pops in, rises over the
   * clock's lower edge and fades, then removes itself.
   *
   * @param text - Tag text, e.g. "+6s".
   * @param kind - 'gain', 'loss' or 'streak' (styles.css colours it).
   * @param delay - Start delay (ms).
   * @param still - Reduced motion: fade only, no pop or rise.
   */
  private clockTag(text: string, kind: string, delay: number, still: boolean): void {
    const tag = document.createElement('span');
    tag.className = 'clock-tag';
    tag.dataset.kind = kind;
    tag.textContent = text;
    this.clockTags.append(tag);
    const frames: Keyframe[] = still
      ? [{ opacity: 0 }, { opacity: 1, offset: 0.1 }, { opacity: 1, offset: 0.75 }, { opacity: 0 }]
      : [
          { opacity: 0, transform: 'translateY(6px) scale(0.5)' },
          { opacity: 1, transform: 'translateY(0) scale(1.2)', offset: 0.12 },
          { opacity: 1, transform: 'translateY(-4px) scale(1)', offset: 0.7 },
          { opacity: 0, transform: 'translateY(-16px) scale(1)' },
        ];
    // 'backwards' holds the invisible first frame through the delay.
    const animation = tag.animate(frames, { duration: CLOCK_TAG_MS, delay, easing: 'ease-out', fill: 'backwards' });
    animation.onfinish = () => tag.remove();
  }

  /**
   * One centre-top banner at a time: pop in, hold, float up and fade.
   *
   * @param text - Headline.
   * @param kind - Style hook (styles.css `#stunt-banked[data-kind]`).
   * @param detail - Optional smaller second line.
   * @param duration - Visible time (ms).
   */
  private banner(text: string, kind: string, detail = '', duration = BANNER_MS): void {
    this.stuntBanked.textContent = text;
    this.stuntBanked.dataset.kind = kind;
    if (detail) {
      const line = document.createElement('small');
      line.className = 'banner-detail';
      line.textContent = detail;
      this.stuntBanked.append(line);
    }
    this.stuntBanked.getAnimations().forEach((animation) => animation.cancel());
    this.stuntBanked.animate(
      [
        { opacity: 0, transform: 'translateX(-50%) scale(0.5) rotate(-4deg)' },
        { opacity: 1, transform: 'translateX(-50%) scale(1.15) rotate(2deg)', offset: 0.12 },
        { opacity: 1, transform: 'translateX(-50%) scale(1)', offset: 0.7 },
        { opacity: 0, transform: 'translateX(-50%) translateY(-14px) scale(1)' },
      ],
      { duration, easing: 'ease-out' },
    );
  }

  private setText(element: HTMLElement, text: string): void {
    if (this.lastText.get(element) === text) return;
    this.lastText.set(element, text);
    element.textContent = text;
  }

  private getElement(selector: string): HTMLElement {
    const element = document.querySelector<HTMLElement>(selector);
    if (!element) throw new Error(`Missing HUD element: ${selector}`);
    return element;
  }
}

/** The OS "reduce motion" setting, read per event so a change applies without a reload. */
function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}
