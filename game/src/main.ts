import './styles.css';
import { loadSleighModels } from './entities/SleighModels';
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

/**
 * Boots the game: fetch the processed OSM slice, initialise physics and load
 * the rig's hero models (sleigh, Rudolph, Santa) and the street-prop kit in
 * parallel, then construct
 * and start the Game.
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
    ]);
    const game = new Game(gameCanvas, map, physics, models, props);
    game.start();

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
