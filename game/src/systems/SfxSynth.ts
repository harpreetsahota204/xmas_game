/**
 * Procedural Christmas sound effects synthesized with the Web Audio API — no
 * audio files, so they cost nothing to download.
 *
 * Two voices carry the festive read (playtest: wanted a short jingle-bell
 * sound, not a tune, and nothing that gets annoying when repeated):
 *
 * - **Sleigh bells**: a "shake" of several tiny bell strikes, each a burst of
 *   high-passed noise plus a few inharmonic high partials with a fast decay.
 *   Rings gently while the sleigh moves (~50 BPM) and voices stunt cues.
 * - **Handbell**: a single tuned bell ring layered on bigger stunts, so a
 *   better stunt sounds richer rather than longer.
 *
 * The Game calls these from gameplay events; recorded or generated audio can
 * replace them later behind the same methods. Browsers block audio until a
 * user gesture, so the context is created lazily and resumed on the first key
 * or pointer press (see unlock()).
 */

/** Master volume (0..1); stunts and the ride jingle are frequent, so keep it gentle. */
const MASTER_GAIN = 0.35;

/** Handbell pitches (Hz): G5 and D6, a perfect fifth — bright but restful. */
const HANDBELL_LOW_HZ = 783.99;
const HANDBELL_HIGH_HZ = 1174.66;

/**
 * Handbell partials: tuned handbells ring a strong fundamental and a
 * prominent 3rd harmonic (the "twelfth"), with a faint high shimmer.
 */
const HANDBELL_PARTIALS: readonly (readonly [ratio: number, level: number, decay: number])[] = [
  [1, 0.3, 1.4],
  [3, 0.1, 0.6],
  [5.4, 0.03, 0.25],
];

/** Ride jingle: shakes per second at top speed — 50 BPM, a gentle sway (playtest). */
const RIDE_SHAKES_PER_SECOND = 50 / 60;
/** Speed (m/s) below which the harness bells fall silent. */
const RIDE_MIN_SPEED = 2;
/** Speed (m/s) at which the ride jingle reaches its full rate and level. */
const RIDE_FULL_SPEED = 22;
/** Ride jingle level relative to stunt sounds — ambience, not a cue. */
const RIDE_LEVEL = 0.16;

/** Sleigh-bell partial ratios (inharmonic, like small cast bells) and levels. */
const BELL_PARTIALS: readonly (readonly [ratio: number, level: number])[] = [
  [1, 0.5],
  [1.48, 0.3],
  [2.33, 0.22],
  [3.11, 0.12],
];

export class SfxSynth {
  private context: AudioContext | null = null;
  private master: GainNode | null = null;
  /** One second of white noise, generated once and reused for every bell strike. */
  private noise: AudioBuffer | null = null;
  /** Seconds until the next ride-jingle shake. */
  private rideTimer = 0;

  private readonly unlockHandler = (): void => this.unlock();

  constructor() {
    window.addEventListener('keydown', this.unlockHandler);
    window.addEventListener('pointerdown', this.unlockHandler);
  }

  /**
   * Advances the ride jingle: the harness bells shake at a rate and level
   * that follow speed, and fall silent when stopped or airborne.
   *
   * @param deltaSeconds - Frame time.
   * @param speed - Sleigh horizontal speed (m/s).
   * @param grounded - Whether the sleigh is on the ground.
   */
  update(deltaSeconds: number, speed: number, grounded: boolean): void {
    if (!this.context || !grounded || speed < RIDE_MIN_SPEED) {
      this.rideTimer = 0;
      return;
    }
    const pace = Math.min(speed / RIDE_FULL_SPEED, 1);
    this.rideTimer -= deltaSeconds;
    if (this.rideTimer <= 0) {
      this.rideTimer = 1 / (RIDE_SHAKES_PER_SECOND * (0.7 + 0.3 * pace));
      this.shake(0, 3, RIDE_LEVEL * (0.4 + 0.6 * pace));
    }
  }

  /**
   * Plays a stunt cue: one short sleigh-bell shake; tier 2 adds a handbell,
   * tier 3 a second handbell a fifth above. Richer, never longer.
   *
   * @param tier - Stunt rating 1..3 (the Game only announces rated stunts).
   */
  stunt(tier: number): void {
    this.shake(0, 5, 0.55);
    if (tier >= 2) this.handbell(HANDBELL_LOW_HZ, 0.02);
    if (tier >= 3) this.handbell(HANDBELL_HIGH_HZ, 0.16);
  }

  /** Plays the new-best cue: a fuller shake with both handbells. */
  best(): void {
    this.shake(0, 7, 0.65);
    this.handbell(HANDBELL_LOW_HZ, 0.02);
    this.handbell(HANDBELL_HIGH_HZ, 0.16);
  }

  /**
   * Plays a wall bounce: a soft snowbank thud scaled by impact strength,
   * plus a rattle of the harness bells for announced (hard) hits.
   *
   * @param strength - 0..1 impact strength.
   * @param rattle - Whether to add the bell rattle (hard, announced hits).
   */
  bounce(strength: number, rattle: boolean): void {
    const ctx = this.context;
    if (!ctx || !this.master) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(170, now);
    osc.frequency.exponentialRampToValueAtTime(55, now + 0.18);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.2 + 0.5 * strength, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.25);
    osc.connect(gain).connect(this.master);
    osc.start(now);
    osc.stop(now + 0.3);
    if (rattle) this.shake(0.01, 3 + Math.round(strength * 3), 0.3 + 0.4 * strength);
  }

  /** Removes listeners and closes the audio context. */
  dispose(): void {
    window.removeEventListener('keydown', this.unlockHandler);
    window.removeEventListener('pointerdown', this.unlockHandler);
    void this.context?.close();
    this.context = null;
    this.master = null;
    this.noise = null;
  }

  /** Creates/resumes the audio context inside a user gesture. */
  private unlock(): void {
    if (!this.context) {
      this.context = new AudioContext();
      this.master = this.context.createGain();
      this.master.gain.value = MASTER_GAIN;
      this.master.connect(this.context.destination);
      // White noise for bell transients; ambience randomness, not gameplay,
      // so it does not route through the game's seeded RNG.
      const buffer = this.context.createBuffer(1, this.context.sampleRate, this.context.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
      this.noise = buffer;
    }
    if (this.context.state === 'suspended') void this.context.resume();
  }

  /**
   * A sleigh-bell "shake": `strikes` tiny bells struck in a quick, slightly
   * irregular cluster, like a strap of bells jostled once.
   */
  private shake(delaySeconds: number, strikes: number, level: number): void {
    for (let i = 0; i < strikes; i++) {
      // ~35 ms apart with jitter; each bell pitched slightly differently.
      const offset = delaySeconds + i * 0.035 + Math.random() * 0.02;
      const pitch = 2400 + Math.random() * 1600;
      this.sleighBell(pitch, offset, level * (0.7 + Math.random() * 0.3));
    }
  }

  /**
   * One sleigh-bell strike: a high-passed noise click (the clapper) plus a
   * few inharmonic partials ringing ~120 ms.
   */
  private sleighBell(frequency: number, delaySeconds: number, level: number): void {
    const ctx = this.context;
    if (!ctx || !this.master || !this.noise) return;
    const start = ctx.currentTime + delaySeconds;

    // Clapper transient: 15 ms of noise above 5 kHz.
    const click = ctx.createBufferSource();
    click.buffer = this.noise;
    const highPass = ctx.createBiquadFilter();
    highPass.type = 'highpass';
    highPass.frequency.value = 5000;
    const clickGain = ctx.createGain();
    clickGain.gain.setValueAtTime(level * 0.25, start);
    clickGain.gain.exponentialRampToValueAtTime(0.0001, start + 0.015);
    click.connect(highPass).connect(clickGain).connect(this.master);
    click.start(start, Math.random() * 0.9, 0.03);

    // Ring: inharmonic partials with fast exponential decay.
    for (const [ratio, partialLevel] of BELL_PARTIALS) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = frequency * ratio;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(level * partialLevel * 0.3, start + 0.002);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.12);
      osc.connect(gain).connect(this.master);
      osc.start(start);
      osc.stop(start + 0.15);
    }
  }

  /** One handbell ring: tuned partials (see HANDBELL_PARTIALS) with long decay. */
  private handbell(frequency: number, delaySeconds: number): void {
    const ctx = this.context;
    if (!ctx || !this.master) return;
    const start = ctx.currentTime + delaySeconds;
    for (const [ratio, level, decay] of HANDBELL_PARTIALS) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = frequency * ratio;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(level, start + 0.004);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + decay);
      osc.connect(gain).connect(this.master);
      osc.start(start);
      osc.stop(start + decay + 0.05);
    }
  }
}
