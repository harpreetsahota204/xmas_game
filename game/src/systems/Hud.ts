import type { BankedStunt, StuntTracker } from './StuntTracker';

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
    const live =
      stunts.airSeconds > 0.2
        ? `Air ${stunts.airSeconds.toFixed(1)} s`
        : stunts.slideMetres > 2
          ? `Slide ${Math.round(stunts.slideMetres)} m`
          : '';
    this.setText(this.stuntLive, live);

    this.setText(this.bestSlide, `${Math.round(stunts.bestSlideMetres)} m`);
    this.setText(this.bestAir, `${stunts.bestAirSeconds.toFixed(1)} s`);
    this.setText(this.bounceCount, String(stunts.bounces));

    if (stunts.banked) this.showBanked(stunts.banked);
  }

  /** Flashes a "Bounce!" popup for a counted wall impact. */
  showBounce(): void {
    this.popup('Bounce!', false);
  }

  private showBanked(stunt: BankedStunt): void {
    const label =
      stunt.kind === 'slide'
        ? `${Math.round(stunt.value)} m slide`
        : `${stunt.value.toFixed(1)} s air`;
    this.popup(stunt.best ? `New best! ${label}` : label, stunt.best);
  }

  private popup(text: string, best: boolean): void {
    this.stuntBanked.textContent = text;
    this.stuntBanked.classList.toggle('best', best);
    this.stuntBanked.getAnimations().forEach((animation) => animation.cancel());
    // Pop in, hold, float up and fade — a quick title-card beat.
    this.stuntBanked.animate(
      [
        { opacity: 0, transform: 'translateX(-50%) scale(0.7)' },
        { opacity: 1, transform: 'translateX(-50%) scale(1.08)', offset: 0.12 },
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
