import { Minimap, type MinimapMarker } from '../systems/Minimap';
import { DeliveryRoute } from '../world/DeliveryRoute';
import { loadGameMap } from '../world/MapData';

/**
 * Dev tool: renders the minimap at several real spots (spawn facing down
 * the street, facing east, and near a few delivery houses) so map styling,
 * rotation, markers and street lookup can be checked without playing.
 * Open http://127.0.0.1:5188/minimap-preview.html while `npm run dev` runs.
 * Publishes the street names found on `window.__MINIMAP_PREVIEW__`.
 */

declare global {
  interface Window {
    __MINIMAP_PREVIEW__?: { ready: boolean; streets: string[] };
  }
}

async function main(): Promise<void> {
  const map = await loadGameMap(`${import.meta.env.BASE_URL}data/map.json`);
  const route = new DeliveryRoute(map, 7);
  const markers: MinimapMarker[] = route.houses.map((h) => ({ x: h.target.x, z: h.target.z, household: h.household }));
  const [sx, sz] = map.meta.spawn;
  const views = [
    { label: 'Spawn, facing down the street', x: sx, z: sz, heading: map.meta.spawnHeading },
    { label: 'Spawn, facing east', x: sx, z: sz, heading: Math.PI / 2 },
    ...route.houses.slice(0, 3).map((h, i) => ({ label: `Near house ${i + 1} (${h.household})`, x: h.target.x + 15, z: h.target.z + 15, heading: 0 })),
  ];
  const streets: string[] = [];
  for (const view of views) {
    const figure = document.createElement('figure');
    const street = document.createElement('div');
    street.className = 'street';
    const canvas = document.createElement('canvas');
    const caption = document.createElement('figcaption');
    caption.textContent = view.label;
    figure.append(street, canvas, caption);
    document.body.append(figure);
    const minimap = new Minimap(canvas, street, map);
    minimap.update(1, view.x, view.z, view.heading, markers);
    streets.push(minimap.street);
  }
  window.__MINIMAP_PREVIEW__ = { ready: true, streets };
}

main().catch((error: unknown) => console.error('Minimap preview failed:', error));
