/**
 * Sound effects: real sleigh-bell recordings played through the Web Audio API.
 *
 * Every bell sound is a studio recording from VSCO 2: Community Edition by
 * Versilian Studios (CC0), trimmed and normalized by `scripts/build-sounds.mjs`
 * into `public/sfx/` (see `assets/sounds.manifest.json`, credits in
 * docs/ASSETS.md). The wall-hit thud is still synthesized — it is a simple
 * low "bonk", not a bell.
 *
 * Repetition fatigue is handled two ways (playtest: repeated sounds get
 * annoying fast):
 * - **Round-robin**: cues with several recorded takes rotate through them,
 *   so the same hit never plays twice in a row.
 * - **Pitch/level variation**: each play nudges playback rate (±4%) and
 *   level, so even a single take never sounds machine-identical.
 *
 * Browsers block audio until a user gesture. The AudioContext is created
 * (suspended) and every take decoded while the page loads, off the input
 * path: creating it inside the first key press stalled that frame ~150 ms
 * (the round-5 "hitches"). The first key or pointer press only resumes it
 * (see unlock()); nothing is scheduled until it is running.
 *
 * Called by: Game (gameplay events + per-frame ride jingle).
 */

/** Cue ids, matching `assets/sounds.manifest.json`. */
type CueId = 'ride' | 'stunt1' | 'stunt2' | 'stunt3' | 'best' | 'rattle';

/** Master volume (0..1). */
const MASTER_GAIN = 0.6;

/**
 * Ride jingle: average shakes per second — 30 BPM, one every ~2 s (playtest
 * round 3: 50 BPM grew tiresome over a few minutes).
 */
const RIDE_SHAKES_PER_SECOND = 30 / 60;
/**
 * Random spread (±) on each interval between ride shakes, so the jingle
 * breathes like real harness bells instead of ticking like a metronome.
 */
const RIDE_INTERVAL_JITTER = 0.25;
/** Speed (m/s) below which the harness bells fall silent. */
const RIDE_MIN_SPEED = 2;
/** Speed (m/s) at which the ride jingle reaches its full level. */
const RIDE_FULL_SPEED = 22;
/** Ride jingle level relative to stunt cues — ambience, not a cue. */
const RIDE_LEVEL = 0.22;

/** Random playback-rate spread (±) applied to every play, against repetition fatigue. */
const PITCH_VARIATION = 0.04;

export class SoundEffects {
  private context: AudioContext | null = null;
  private master: GainNode | null = null;
  /** Encoded files per cue, fetched at construction (no context needed). */
  private readonly encoded = new Map<CueId, Promise<ArrayBuffer[]>>();
  /** Decoded takes per cue, filled after unlock(). */
  private readonly buffers = new Map<CueId, AudioBuffer[]>();
  /** Next take index per cue (round-robin). */
  private readonly nextTake = new Map<CueId, number>();
  /** Seconds until the next ride-jingle shake. */
  private rideTimer = 0;

  private readonly unlockHandler = (): void => this.unlock();

  /** @param baseUrl - Vite BASE_URL, so the game works under any hosting path. */
  constructor(private readonly baseUrl: string) {
    this.fetchCues();
    // After first paint, while the world finishes loading.
    window.setTimeout(() => this.createContext(), 0);
    window.addEventListener('keydown', this.unlockHandler);
    window.addEventListener('pointerdown', this.unlockHandler);
  }

  /**
   * Advances the ride jingle: one soft harness-bell shake about every 2 s while
   * moving on the ground, louder with speed; silent when stopped or airborne.
   *
   * @param deltaSeconds - Frame time.
   * @param speed - Sleigh horizontal speed (m/s).
   * @param grounded - Whether the sleigh is on the ground.
   */
  update(deltaSeconds: number, speed: number, grounded: boolean): void {
    if (!this.running || !grounded || speed < RIDE_MIN_SPEED) {
      this.rideTimer = 0;
      return;
    }
    this.rideTimer -= deltaSeconds;
    if (this.rideTimer <= 0) {
      // Ambience variation, not gameplay — no need for the seeded RNG.
      const jitter = 1 + (Math.random() * 2 - 1) * RIDE_INTERVAL_JITTER;
      this.rideTimer = jitter / RIDE_SHAKES_PER_SECOND;
      const pace = Math.min(speed / RIDE_FULL_SPEED, 1);
      this.play('ride', RIDE_LEVEL * (0.5 + 0.5 * pace));
    }
  }

  /**
   * Plays a stunt cue; better ratings use fuller recordings.
   *
   * @param tier - Stunt rating 1..3 (the Game only announces rated stunts).
   */
  stunt(tier: number): void {
    this.play(tier >= 3 ? 'stunt3' : tier === 2 ? 'stunt2' : 'stunt1', 1);
  }

  /** Plays the notable-new-best cue: the longest, fullest bell shake. */
  best(): void {
    this.play('best', 1);
  }

  /**
   * Plays a wall bounce: a synthesized snowbank thud scaled by strength,
   * plus a recorded bell rattle for announced (hard) hits.
   *
   * @param strength - 0..1 impact strength.
   * @param rattle - Whether to add the bell rattle.
   */
  bounce(strength: number, rattle: boolean): void {
    const ctx = this.running;
    if (!ctx || !this.master) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(170, now);
    osc.frequency.exponentialRampToValueAtTime(55, now + 0.18);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.15 + 0.35 * strength, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.25);
    osc.connect(gain).connect(this.master);
    osc.start(now);
    osc.stop(now + 0.3);
    if (rattle) this.play('rattle', 0.5 + 0.5 * strength);
  }

  /** Removes listeners and closes the audio context. */
  dispose(): void {
    window.removeEventListener('keydown', this.unlockHandler);
    window.removeEventListener('pointerdown', this.unlockHandler);
    void this.context?.close();
    this.context = null;
    this.master = null;
    this.buffers.clear();
  }

  /** Fetches the cue index and every take's encoded bytes (no decoding yet). */
  private fetchCues(): void {
    const index = fetch(`${this.baseUrl}sfx/index.json`).then(
      (response) => response.json() as Promise<Record<CueId, string[]>>,
    );
    for (const cue of ['ride', 'stunt1', 'stunt2', 'stunt3', 'best', 'rattle'] as const) {
      this.encoded.set(
        cue,
        index.then((files) =>
          Promise.all(
            (files[cue] ?? []).map((file) =>
              fetch(`${this.baseUrl}sfx/${file}`).then((response) => response.arrayBuffer()),
            ),
          ),
        ),
      );
    }
  }

  /** The context, only once a gesture has let it run (sounds scheduled on a suspended context would all fire at once on resume). */
  private get running(): AudioContext | null {
    return this.context?.state === 'running' ? this.context : null;
  }

  /** Resumes the audio context inside a user gesture. */
  private unlock(): void {
    this.createContext();
    if (this.context?.state === 'suspended') void this.context.resume();
  }

  /** Creates the (suspended) audio context once and decodes every take into it. */
  private createContext(): void {
    if (!this.context) {
      this.context = new AudioContext();
      this.master = this.context.createGain();
      this.master.gain.value = MASTER_GAIN;
      this.master.connect(this.context.destination);
      const context = this.context;
      for (const [cue, pending] of this.encoded) {
        pending
          .then((files) => Promise.all(files.map((bytes) => context.decodeAudioData(bytes))))
          .then((decoded) => this.buffers.set(cue, decoded))
          .catch((error: unknown) => console.warn(`Sound cue "${cue}" failed to load:`, error));
      }
    }
  }

  /**
   * Plays the next take of a cue (round-robin) with slight random pitch.
   * Silently skips cues that are not decoded yet (first moments after unlock).
   */
  private play(cue: CueId, level: number): void {
    const ctx = this.running;
    const takes = this.buffers.get(cue);
    if (!ctx || !this.master || !takes || takes.length === 0) return;
    const index = this.nextTake.get(cue) ?? 0;
    this.nextTake.set(cue, (index + 1) % takes.length);

    const source = ctx.createBufferSource();
    source.buffer = takes[index];
    // Ambience variation, not gameplay — no need for the seeded RNG.
    source.playbackRate.value = 1 + (Math.random() * 2 - 1) * PITCH_VARIATION;
    const gain = ctx.createGain();
    gain.gain.value = level;
    source.connect(gain).connect(this.master);
    source.start();
  }
}
