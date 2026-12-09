/**
 * M1 HUD: speed, drift state, and a status line.
 *
 * Pure DOM readouts owned by the Game class — no rendering, no game state.
 * The element contract (#speed-value, #drift-chip, #status-line) lives in
 * index.html.
 */

/** km/h conversion for display. */
const MS_TO_KMH = 3.6;

export class Hud {
  private readonly speedValue = this.getElement('#speed-value');
  private readonly driftChip = this.getElement('#drift-chip');
  private readonly statusLine = this.getElement('#status-line');

  /**
   * Refreshes the readouts.
   *
   * @param speedMetresPerSecond - Sleigh horizontal speed.
   * @param drifting - Whether the drift is engaged.
   * @param airborne - Whether the sleigh is off the ground.
   */
  update(speedMetresPerSecond: number, drifting: boolean, airborne: boolean): void {
    this.speedValue.textContent = String(Math.round(speedMetresPerSecond * MS_TO_KMH));
    this.driftChip.classList.toggle('active', drifting);
    this.statusLine.textContent = airborne
      ? 'Airborne'
      : drifting
        ? 'Drifting'
        : 'Free drive — M1 slice';
  }

  /** Replaces the status line text (used for boot and error states). */
  setStatus(text: string): void {
    this.statusLine.textContent = text;
  }

  private getElement(selector: string): HTMLElement {
    const element = document.querySelector<HTMLElement>(selector);
    if (!element) throw new Error(`Missing HUD element: ${selector}`);
    return element;
  }
}
