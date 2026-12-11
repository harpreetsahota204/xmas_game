/**
 * Background music: one random track per shift, another random one when it
 * ends, never the same track twice in a row.
 *
 * Tracks are listed in `public/music/index.json` (built by
 * scripts/build-music.mjs) and streamed with a single HTMLAudioElement —
 * only the playing track downloads, and nothing is decoded up front.
 * Browsers block audio until a user gesture, so playback starts on the
 * first key or pointer press. Mute (M) persists in localStorage.
 *
 * Owned by Game: `startShift()` on each new shift, `setPaused()` with the
 * pause screen, `toggleMute()` on M, `skip()` on N. `onTrackStart` reports each new track
 * so the HUD can show a "Now playing" credit.
 */

/** One entry of public/music/index.json. */
export interface MusicTrack {
  id: string;
  file: string;
  title: string;
  artist: string;
  credit: string;
}

/** Music level under the SFX (0..1): ambience, not foreground. */
const MUSIC_VOLUME = 0.32;
/** localStorage key for the mute preference. */
const MUTE_KEY = 'santa-sleigh-delivery:music-muted:v1';

export class MusicPlayer {
  /** Called whenever a new track starts playing. */
  onTrackStart: ((track: MusicTrack) => void) | null = null;

  private readonly audio = new Audio();
  private tracks: MusicTrack[] = [];
  private current: MusicTrack | null = null;
  private unlocked = false;
  private paused = false;
  private muted = false;
  /** A shift asked for music before the first gesture; start on unlock. */
  private pendingStart = false;

  private readonly unlockHandler = (): void => this.unlock();
  private readonly endedHandler = (): void => this.playRandom();

  /** @param baseUrl - Vite BASE_URL, so the game works under any hosting path. */
  constructor(private readonly baseUrl: string) {
    this.audio.preload = 'none';
    this.audio.volume = MUSIC_VOLUME;
    this.audio.addEventListener('ended', this.endedHandler);
    try {
      this.muted = window.localStorage.getItem(MUTE_KEY) === '1';
    } catch {
      // Storage unavailable (private mode / sandbox): default to unmuted.
    }
    void fetch(`${baseUrl}music/index.json`)
      .then((response) => (response.ok ? (response.json() as Promise<MusicTrack[]>) : []))
      .then((tracks) => {
        this.tracks = tracks;
        if (this.pendingStart && this.unlocked) this.playRandom();
      })
      .catch((error: unknown) => console.warn('Music list failed to load:', error));
    window.addEventListener('keydown', this.unlockHandler);
    window.addEventListener('pointerdown', this.unlockHandler);
  }

  /** The full track list, for the credits screen. */
  get trackList(): readonly MusicTrack[] {
    return this.tracks;
  }

  get isMuted(): boolean {
    return this.muted;
  }

  /** A new shift starts: pick a fresh random track. */
  startShift(): void {
    this.pendingStart = true;
    if (this.unlocked) this.playRandom();
  }

  /**
   * Skips to another random track (never the current one). Works while
   * muted or paused too — the new track simply waits until playback resumes.
   */
  skip(): void {
    if (!this.unlocked) return;
    this.playRandom();
  }

  /** Pauses/resumes with the game's pause screen. */
  setPaused(paused: boolean): void {
    this.paused = paused;
    this.sync();
  }

  /** Toggles mute (persisted). @returns The new muted state. */
  toggleMute(): boolean {
    this.muted = !this.muted;
    try {
      window.localStorage.setItem(MUTE_KEY, this.muted ? '1' : '0');
    } catch {
      // Storage unavailable: the toggle still applies for this session.
    }
    this.sync();
    return this.muted;
  }

  /** Stops playback and removes listeners. */
  dispose(): void {
    this.audio.pause();
    this.audio.removeEventListener('ended', this.endedHandler);
    this.audio.removeAttribute('src');
    window.removeEventListener('keydown', this.unlockHandler);
    window.removeEventListener('pointerdown', this.unlockHandler);
  }

  /** First user gesture: playback is now allowed. */
  private unlock(): void {
    if (this.unlocked) return;
    this.unlocked = true;
    window.removeEventListener('keydown', this.unlockHandler);
    window.removeEventListener('pointerdown', this.unlockHandler);
    if (this.pendingStart) this.playRandom();
  }

  /** Starts a random track other than the current one. */
  private playRandom(): void {
    if (this.tracks.length === 0) return;
    const choices = this.tracks.length > 1 ? this.tracks.filter((t) => t !== this.current) : this.tracks;
    // Ambience choice, not gameplay — no need for the seeded RNG.
    this.current = choices[Math.floor(Math.random() * choices.length)];
    this.audio.src = `${this.baseUrl}music/${this.current.file}`;
    this.onTrackStart?.(this.current);
    this.sync();
  }

  /** Applies play/pause from the paused and muted flags. */
  private sync(): void {
    if (!this.current || !this.unlocked) return;
    if (this.paused || this.muted) {
      this.audio.pause();
    } else {
      this.audio.play().catch(() => {
        // Autoplay refused (no gesture yet in this tab): the next unlock retries.
      });
    }
  }
}
