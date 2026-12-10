/**
 * Procedural sound effects synthesized with the Web Audio API — no audio
 * files, so they cost nothing to download.
 *
 * Placeholder-quality but on-theme: sleigh-bell-ish chimes for stunts, a
 * soft thud for wall bounces, a little fanfare for new bests. The Game calls
 * these from gameplay events; real recorded/generated audio can replace
 * them later behind the same methods.
 *
 * Browsers block audio until a user gesture, so the context is created
 * lazily and resumed on the first key or pointer press (see unlock()).
 */

/** Master volume (0..1); stunts are frequent, so keep it gentle. */
const MASTER_GAIN = 0.35;
/** Pentatonic steps (semitones) — any subset sounds consonant, like bells. */
const PENTATONIC = [0, 2, 4, 7, 9, 12, 14, 16];
/** Base note for chimes: C6, bright and bell-like. */
const CHIME_BASE_HZ = 1046.5;

export class SfxSynth {
  private context: AudioContext | null = null;
  private master: GainNode | null = null;

  private readonly unlockHandler = (): void => this.unlock();

  constructor() {
    window.addEventListener('keydown', this.unlockHandler);
    window.addEventListener('pointerdown', this.unlockHandler);
  }

  /** Creates/resumes the audio context inside a user gesture. */
  private unlock(): void {
    if (!this.context) {
      this.context = new AudioContext();
      this.master = this.context.createGain();
      this.master.gain.value = MASTER_GAIN;
      this.master.connect(this.context.destination);
    }
    if (this.context.state === 'suspended') void this.context.resume();
  }

  /**
   * Plays a stunt-banked chime: a rising arpeggio, longer and higher for
   * better ratings.
   *
   * @param tier - Stunt rating 0..3.
   */
  stunt(tier: number): void {
    const notes = 2 + tier; // 2..5 notes
    for (let i = 0; i < notes; i++) {
      this.bell(CHIME_BASE_HZ * semitone(PENTATONIC[i + tier]), i * 0.07, 0.35);
    }
  }

  /** Plays the new-best fanfare: a bright major arpeggio with a held top. */
  best(): void {
    [0, 4, 7, 12].forEach((step, i) => this.bell(CHIME_BASE_HZ * semitone(step), i * 0.09, i === 3 ? 0.9 : 0.3));
  }

  /**
   * Plays a wall-bounce thud: a short pitch-dropping sine, louder for harder
   * hits, like a sleigh bonking a snowbank.
   *
   * @param strength - 0..1 impact strength.
   */
  bounce(strength: number): void {
    const ctx = this.context;
    if (!ctx || !this.master) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(180, now);
    osc.frequency.exponentialRampToValueAtTime(55, now + 0.18);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.25 + 0.6 * strength, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.25);
    osc.connect(gain).connect(this.master);
    osc.start(now);
    osc.stop(now + 0.3);
  }

  /** Removes listeners and closes the audio context. */
  dispose(): void {
    window.removeEventListener('keydown', this.unlockHandler);
    window.removeEventListener('pointerdown', this.unlockHandler);
    void this.context?.close();
    this.context = null;
    this.master = null;
  }

  /**
   * One bell strike: a sine fundamental plus an inharmonic partial (2.76x,
   * the classic bell overtone) with a fast attack and exponential decay.
   */
  private bell(frequency: number, delaySeconds: number, decaySeconds: number): void {
    const ctx = this.context;
    if (!ctx || !this.master) return;
    const start = ctx.currentTime + delaySeconds;
    for (const [ratio, level] of [[1, 0.35], [2.76, 0.12]] as const) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = frequency * ratio;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(level, start + 0.005);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + decaySeconds);
      osc.connect(gain).connect(this.master);
      osc.start(start);
      osc.stop(start + decaySeconds + 0.05);
    }
  }
}

/** Frequency ratio for a number of equal-tempered semitones. */
function semitone(steps: number): number {
  return 2 ** (steps / 12);
}
