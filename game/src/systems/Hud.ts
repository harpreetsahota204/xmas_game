import { stuntTier, TIER_NAMES, type BankedStunt, type StuntTracker } from './StuntTracker';

/**
 * HUD: speed, magic gauge, status line, live stunt counter, banked-stunt
 * popup, and session bests.
 *
 * Pure DOM readouts owned by the Game class — no game state of its own. The
 * element contract (ids below) lives in index.html. Text nodes are only
 * written when their value changes, so per-frame updates stay cheap.
 */

/** km/h conversion for display. */
const MS_TO_KMH = 3.6;
/** How long a banked-stunt popup stays visible, in ms. */
const BANKED_POPUP_MS = 1400;

/** Per-frame vehicle state the HUD displays. */
export interface HudVehicleState {
  speed: number;
  sliding: boolean;
  airborne: boolean;
  gliding: boolean;
  /** Magic gauge, 0..1. */
  magic: number;
}

export class Hud {
  private readonly speedValue = this.getElement('#speed-value');
  private readonly magicFill = this.getElement('#magic-fill');
  private readonly magicMeter = this.getElement('#magic-meter');
  private readonly statusLine = this.getElement('#status-line');
  private readonly stuntLive = this.getElement('#stunt-live');
  private readonly stuntBanked = this.getElement('#stunt-banked');
  private readonly bestSlide = this.getElement('#best-slide');
  private readonly bestAir = this.getElement('#best-air');
  private readonly bounceCount = this.getElement('#bounce-count');

  /** Tier shown on the live counter last frame (drives the tier-up pop). */
  private lastLiveTier = 0;

  /** Last written strings, to skip redundant DOM writes. */
  private readonly lastText = new Map<HTMLElement, string>();

  /**
   * Refreshes every readout.
   *
   * @param vehicle - Sleigh state this frame.
   * @param stunts - The stunt tracker (live values, bests, banked stunt).
   */
  update(vehicle: HudVehicleState, stunts: StuntTracker): void {
    this.setText(this.speedValue, String(Math.round(vehicle.speed * MS_TO_KMH)));
    this.magicFill.style.transform = `scaleX(${vehicle.magic.toFixed(3)})`;
    this.magicMeter.classList.toggle('gliding', vehicle.gliding);

    this.setText(
      this.statusLine,
      vehicle.gliding ? 'Santa magic!' : vehicle.airborne ? 'Airborne' : vehicle.sliding ? 'Sliding' : 'Free drive',
    );

    // Live counter: airtime wins over a slide that carried into the jump.
    // It grows and changes colour as the stunt climbs through rating tiers,
    // so the player feels it building before it banks.
    const inAir = stunts.airSeconds > 0.2;
    const sliding = stunts.slideMetres > 2;
    const live = inAir
      ? `Air ${stunts.airSeconds.toFixed(1)} s`
      : sliding
        ? `Slide ${Math.round(stunts.slideMetres)} m`
        : '';
    this.setText(this.stuntLive, live);
    const liveTier = inAir
      ? stuntTier('air', stunts.airSeconds)
      : sliding
        ? stuntTier('slide', stunts.slideMetres)
        : 0;
    if (liveTier !== this.lastLiveTier) {
      this.stuntLive.dataset.tier = String(liveTier);
      // Tier-up pop: a quick overshoot scale so each new rating lands.
      if (liveTier > this.lastLiveTier) {
        this.stuntLive.animate(
          [
            { transform: 'translateX(-50%) scale(1)' },
            { transform: 'translateX(-50%) scale(1.35)' },
            { transform: 'translateX(-50%) scale(1)' },
          ],
          { duration: 260, easing: 'ease-out' },
        );
      }
      this.lastLiveTier = liveTier;
    }

    this.setText(this.bestSlide, `${Math.round(stunts.bestSlideMetres)} m`);
    this.setText(this.bestAir, `${stunts.bestAirSeconds.toFixed(1)} s`);
    this.setText(this.bounceCount, String(stunts.bounces));

  }

  /** Flashes a "Bounce!" popup for a counted wall impact. */
  showBounce(): void {
    this.popup('Bounce!', false);
  }

  /**
   * Shows the end-of-stunt popup. Called by the Game only for stunts it
   * decides to announce (rated, and outside the announcement cooldown).
   */
  showBanked(stunt: BankedStunt): void {
    const label =
      stunt.kind === 'slide'
        ? `${Math.round(stunt.value)} m slide`
        : `${stunt.value.toFixed(1)} s air`;
    const rating = stunt.tier > 0 ? `${TIER_NAMES[stunt.tier]}! ` : '';
    this.stuntBanked.dataset.tier = String(stunt.tier);
    this.popup(stunt.best ? `New best! ${rating}${label}` : `${rating}${label}`, stunt.best);
  }

  private popup(text: string, best: boolean): void {
    this.stuntBanked.textContent = text;
    this.stuntBanked.classList.toggle('best', best);
    this.stuntBanked.getAnimations().forEach((animation) => animation.cancel());
    // Pop in, hold, float up and fade — a quick title-card beat.
    this.stuntBanked.animate(
      [
        { opacity: 0, transform: 'translateX(-50%) scale(0.5) rotate(-4deg)' },
        { opacity: 1, transform: 'translateX(-50%) scale(1.25) rotate(2deg)', offset: 0.12 },
        { opacity: 1, transform: 'translateX(-50%) scale(1)', offset: 0.7 },
        { opacity: 0, transform: 'translateX(-50%) translateY(-14px) scale(1)' },
      ],
      { duration: BANKED_POPUP_MS, easing: 'ease-out' },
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
