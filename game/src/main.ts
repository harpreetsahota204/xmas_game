import './styles.css';
import { Game } from './game/Game';
import { loadGameMap } from './world/MapData';

const canvas = document.querySelector<HTMLCanvasElement>('#game-canvas');

if (!canvas) {
  throw new Error('Missing #game-canvas element.');
}

// Capture the narrowed type: narrowing does not flow into the boot closure.
const gameCanvas: HTMLCanvasElement = canvas;

const statusLine = document.querySelector<HTMLElement>('#status-line');

/**
 * Boots the game: fetch the processed OSM slice, then construct and start the
 * Game. Map loading is async, so the HUD ships a "Loading Winnipeg…" state in
 * index.html that either the Game or a failure message replaces.
 */
async function boot(): Promise<void> {
  try {
    // BASE_URL-relative so the game works under any static-hosting base path.
    const map = await loadGameMap(`${import.meta.env.BASE_URL}data/map.json`);
    const game = new Game(gameCanvas, map);
    game.start();

    if (import.meta.hot) {
      import.meta.hot.dispose(() => {
        game.dispose();
      });
    }
  } catch (error) {
    console.error('Failed to start Santa Sleigh Delivery:', error);
    if (statusLine) {
      statusLine.textContent = 'Failed to load map data — see console.';
    }
  }
}

void boot();
