import GUI from 'lil-gui';

/**
 * Live-tuned rendering knobs, editable in the browser via `?debug` in the URL.
 *
 * M1 exposes only renderer-level tuning; the sleigh's handling constants are
 * exported from `entities/Sleigh.ts` (DEFAULT_SLEIGH_TUNING) and can be wired
 * in here when feel-tuning begins in earnest.
 */

/** Render-quality tuning shared by the renderer and this debug panel. */
export interface DebugTuning {
  /** ACES tone-mapping exposure. */
  exposure: number;
  /** Device-pixel-ratio cap (1–2); lowering it rescues weak GPUs. */
  maxDpr: number;
}

export class DebugTools {
  private gui: GUI | null = null;

  constructor(tuning: DebugTuning, onChange: () => void) {
    const enabled = new URLSearchParams(window.location.search).has('debug');
    if (!enabled) return;

    this.gui = new GUI({ title: 'Render tuning' });
    this.gui.add(tuning, 'exposure', 0.6, 1.8, 0.01).onChange(onChange);
    this.gui.add(tuning, 'maxDpr', 1, 2, 0.25).onChange(onChange);
  }

  setHidden(hidden: boolean): void {
    if (!this.gui) return;
    if (hidden) this.gui.hide();
    else this.gui.show();
  }

  dispose(): void {
    this.gui?.destroy();
    this.gui = null;
  }
}
