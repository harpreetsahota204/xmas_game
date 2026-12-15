import './theme.css';
import './styles.css';
import { loadSleighModels } from './entities/SleighModels';
import { QA_ENABLED } from './core/qa';
import { Game } from './game/Game';
import { loadGameMap } from './world/MapData';
import { loadPropKit } from './world/PropKit';

const canvas = document.querySelector<HTMLCanvasElement>('#game-canvas');

if (!canvas) {
  throw new Error('Missing #game-canvas element.');
}

// Capture the narrowed type: narrowing does not flow into the boot closure.
const gameCanvas: HTMLCanvasElement = canvas;

const statusLine = document.querySelector<HTMLElement>('#status-line');

/** Resolves with the Game once boot finishes (QA hooks wait on it). */
let resolveGame: (game: Game) => void = () => undefined;
const gameReady = new Promise<Game>((resolve) => {
  resolveGame = resolve;
});

// QA hooks are installed synchronously at startup — before the async boot —
// because QA tools probe for them as soon as the page loads. Each method
// waits for the Game, then delegates to its real hooks (the hook contract
// allows async methods).
if (QA_ENABLED) {
  window.__THREE_GAME_TEST_HOOKS__ = {
    seed: async (value) => (await gameReady).testHooks.seed(value),
    setState: async (name) => (await gameReady).testHooks.setState(name),
    setPausedForScreenshot: async (paused) => (await gameReady).testHooks.setPausedForScreenshot(paused),
    setReducedMotion: async (enabled) => (await gameReady).testHooks.setReducedMotion(enabled),
    hideDebugUi: async (hidden) => (await gameReady).testHooks.hideDebugUi(hidden),
  };
}

/**
 * Waits for both weights of the game font (declared in styles.css). A
 * failed or blocked font only costs the look: text falls back, boot goes on.
 */
async function loadFestiveFont(): Promise<void> {
  try {
    await Promise.all([
      document.fonts.load('400 16px "Mountains of Christmas"'),
      document.fonts.load('700 16px "Mountains of Christmas"'),
    ]);
  } catch (error) {
    console.warn('Festive font failed to load; using the fallback face.', error);
  }
}

/**
 * Boots the game: fetch the processed OSM slice, initialise physics and load
 * the rig's hero models (sleigh, Rudolph, Santa, plus the gift), the
 * street-prop kit and the festive font in parallel, then construct and start
 * the Game.
 *
 * PhysicsWorld is loaded with a dynamic import so Rapier (~1.6 MB gzipped,
 * WASM inlined) lands in its own chunk and downloads alongside map.json
 * instead of blocking the main bundle's parse. The HUD ships a
 * "Loading Winnipeg…" state in index.html that either the Game or a failure
 * message replaces.
 */
async function boot(): Promise<void> {
  try {
    // BASE_URL-relative so the game works under any static-hosting base path.
    const [map, physics, models, props] = await Promise.all([
      loadGameMap(`${import.meta.env.BASE_URL}data/map.json`),
      import('./systems/PhysicsWorld').then(({ PhysicsWorld }) => PhysicsWorld.create()),
      loadSleighModels(import.meta.env.BASE_URL),
      // Street props (lamps, trees, market stalls…) for the festive dressing.
      loadPropKit(import.meta.env.BASE_URL),
      // The festive face must be ready before canvases draw text with it (landmark signs).
      loadFestiveFont(),
    ]);
    const game = new Game(gameCanvas, map, physics, models, props);
    game.start();
    resolveGame(game);

    if (import.meta.hot) {
      import.meta.hot.dispose(() => {
        game.dispose();
      });
    }
  } catch (error) {
    console.error('Failed to start Santa Sleigh Delivery:', error);
    if (statusLine) {
      statusLine.textContent = 'Failed to load — see console.';
    }
  }
}

void boot();
