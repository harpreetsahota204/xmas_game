import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { GameMap } from './MapData';
import { pointInPolygon } from './MapSpatial';
import { humbugStrokes, planHumbugSigns } from './HumbugSignsPlan';

const map = JSON.parse(readFileSync('public/data/map.json', 'utf8')) as GameMap;
const signs = planHumbugSigns(map);

describe('planHumbugSigns', () => {
  it('places three signs, the first in view of the spawn, the others far apart', () => {
    expect(signs.length).toBe(3);
    expect(signs[0].spawn).toBe(true);
    expect(signs.filter((sign) => sign.spawn).length).toBe(1);
    for (let i = 0; i < signs.length; i++) {
      for (let j = i + 1; j < signs.length; j++) {
        expect(Math.hypot(signs[i].x - signs[j].x, signs[i].z - signs[j].z)).toBeGreaterThanOrEqual(450);
      }
    }
    const [sx, sz] = map.meta.spawn;
    const h = map.meta.spawnHeading;
    const ahead = (signs[0].x - sx) * Math.sin(h) - (signs[0].z - sz) * Math.cos(h);
    expect(ahead).toBeGreaterThan(0);
  });

  it('stands every sign on its roof, just behind the front wall, legs clear of the roof', () => {
    for (const sign of signs) {
      const building = map.buildings[sign.building];
      expect(sign.roof).toBe(building.height);
      expect(sign.y - sign.height / 2).toBeGreaterThan(building.height);
      expect(pointInPolygon(sign.x, sign.z, building.footprint)).toBe(true);
      // Just behind the wall: a couple of metres out along the facing is off the roof.
      expect(pointInPolygon(sign.x + sign.normal[0] * 2, sign.z + sign.normal[1] * 2, building.footprint)).toBe(false);
    }
  });

  it('lays HUMBUG out left to right inside the board', () => {
    for (const sign of signs) {
      const strokes = humbugStrokes(sign.unit);
      expect(strokes.length).toBe(9);
      const xs = strokes.flat().map(([x]) => x);
      const ys = strokes.flat().map(([, y]) => y);
      expect(Math.min(...xs)).toBeGreaterThan(-sign.width / 2);
      expect(Math.max(...xs)).toBeLessThan(sign.width / 2);
      expect(Math.min(...ys)).toBeGreaterThan(-sign.height / 2);
      expect(Math.max(...ys)).toBeLessThan(sign.height / 2);
      // H's first stroke is the leftmost.
      expect(strokes[0][0][0]).toBe(Math.min(...xs));
    }
  });

  it('leaves skipped buildings alone and is deterministic', () => {
    const skip = new Set(signs.map((sign) => sign.building));
    for (const sign of planHumbugSigns(map, skip)) expect(skip.has(sign.building)).toBe(false);
    expect(planHumbugSigns(map).map((sign) => sign.building)).toEqual(signs.map((sign) => sign.building));
  });
});
