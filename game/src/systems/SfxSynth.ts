/**
 * Procedural Christmas sound effects synthesized with the Web Audio API — no
 * audio files, so they cost nothing to download.
 *
 * Two voices carry the festive read (playtest: generic chimes weren't
 * Christmassy enough):
 *
 * - **Sleigh bells**: a "shake" of several tiny bell strikes, each a burst of
 *   high-passed noise plus a few inharmonic high partials with a fast decay.
 *   Rings softly while the sleigh moves (rate follows speed) and accents
 *   bounces and stunts.
 * - **Jingle Bells melody** (James Lord Pierpont, 1857 — public domain) on a
 *   celesta-like bell voice. Better stunts play longer phrases of the tune;
 *   a new best plays the full "jingle all the way" line.
 *
 * The Game calls these from gameplay events; recorded or generated audio can
 * replace them later behind the same methods. Browsers block audio until a
 * user gesture, so the context is created lazily and resumed on the first key
 * or pointer press (see unlock()).
 */

/** Master volume (0..1); stunts and the ride jingle are frequent, so keep it gentle. */
const MASTER_GAIN = 0.35;

/** Note frequencies (Hz) used by the Jingle Bells phrases (C major, 5th octave). */
const NOTE = { C5: 523.25, D5: 587.33, E5: 659.25, G5: 783.99 } as const;

/** One melody note: pitch and duration in beats. */
type MelodyNote = readonly [frequency: number, beats: number];

/** "Jin-gle bells" — the opening three-note motif. */
const MOTIF: readonly MelodyNote[] = [
  [NOTE.E5, 0.5],
  [NOTE.E5, 0.5],
  [NOTE.E5, 1],
];
/** "Jin-gle all the way" — the resolving line. */
const ALL_THE_WAY: readonly MelodyNote[] = [
  [NOTE.E5, 0.5],
  [NOTE.G5, 0.5],
  [NOTE.C5, 0.75],
  [NOTE.D5, 0.25],
  [NOTE.E5, 1.5],
];

/**
 * Phrase per stunt tier: tier 0 is a two-note "jin-gle", tier 1 the motif,
 * tier 2 the motif twice, tier 3 the whole opening line.
 */
const TIER_PHRASES: readonly (readonly MelodyNote[])[] = [
  MOTIF.slice(0, 2),
  MOTIF,
  [...MOTIF, ...MOTIF],
  [...MOTIF, ...MOTIF, ...ALL_THE_WAY],
];

/** Melody tempo: seconds per beat (~200 bpm — brisk, like a sleigh ride). */
const BEAT_SECONDS = 0.3;

/** Ride jingle: shakes per second at top speed (roughly one per hoof-fall pair). */
const RIDE_SHAKES_PER_SECOND = 3.2;
/** Speed (m/s) below which the harness bells fall silent. */
const RIDE_MIN_SPEED = 2;
/** Speed (m/s) at which the ride jingle reaches its full rate and level. */
const RIDE_FULL_SPEED = 22;
/** Ride jingle level relative to stunt sounds — ambience, not a cue. */
const RIDE_LEVEL = 0.22;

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
      this.rideTimer = 1 / (RIDE_SHAKES_PER_SECOND * (0.5 + 0.5 * pace));
      this.shake(0, 2, RIDE_LEVEL * (0.4 + 0.6 * pace));
    }
  }

  /**
   * Plays a stunt-banked cue: a Jingle Bells phrase, longer for better
   * ratings, over a sleigh-bell shake.
   *
   * @param tier - Stunt rating 0..3.
   */
  stunt(tier: number): void {
    const phrase = TIER_PHRASES[Math.max(0, Math.min(tier, TIER_PHRASES.length - 1))];
    this.shake(0, 3 + tier * 2, 0.6);
    this.melody(phrase);
  }

  /** Plays the new-best cue: the full opening line with a long bell flourish. */
  best(): void {
    this.shake(0, 10, 0.8);
    this.melody(TIER_PHRASES[TIER_PHRASES.length - 1]);
  }

  /**
   * Plays a wall bounce: a soft snowbank thud plus a rattle of the harness
   * bells, both scaled by impact strength.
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
    osc.frequency.setValueAtTime(170, now);
    osc.frequency.exponentialRampToValueAtTime(55, now + 0.18);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.2 + 0.5 * strength, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.25);
    osc.connect(gain).connect(this.master);
    osc.start(now);
    osc.stop(now + 0.3);
    this.shake(0.01, 3 + Math.round(strength * 4), 0.35 + 0.5 * strength);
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

  /** Schedules a melody phrase on the celesta voice, starting now. */
  private melody(phrase: readonly MelodyNote[]): void {
    let time = 0;
    for (const [frequency, beats] of phrase) {
      this.celesta(frequency, time, Math.max(0.25, beats * BEAT_SECONDS * 1.4));
      time += beats * BEAT_SECONDS;
    }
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

  /**
   * One celesta-like note for the melody: a sine fundamental, a soft octave
   * and a bright 4th-harmonic "ping" that decays faster than the body.
   */
  private celesta(frequency: number, delaySeconds: number, decaySeconds: number): void {
    const ctx = this.context;
    if (!ctx || !this.master) return;
    const start = ctx.currentTime + delaySeconds;
    for (const [ratio, level, decay] of [
      [1, 0.32, decaySeconds],
      [2, 0.1, decaySeconds * 0.6],
      [4, 0.06, decaySeconds * 0.25],
    ] as const) {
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
