import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { GameMap } from './MapData';
import { pointInPolygon } from './MapSpatial';
import { planHumbugSigns } from './HumbugSignsPlan';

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

  it('hangs every sign just under the roof, outside the wall, all red bulbs', () => {
    for (const sign of signs) {
      const building = map.buildings[sign.building];
      expect(sign.y + sign.letterHeight / 2).toBeLessThan(building.height);
      expect(sign.y - sign.letterHeight / 2).toBeGreaterThan(building.height * 0.45);
      expect(pointInPolygon(sign.x, sign.z, building.footprint)).toBe(false);
      expect(sign.strands.length).toBe(9);
      for (const strand of sign.strands) {
        expect(strand.palette).toBe('red');
        expect(strand.sags.length).toBe(strand.anchors.length - 1);
      }
    }
  });

  it('reads left to right for someone facing the wall', () => {
    for (const sign of signs) {
      // First stroke of H is the leftmost; the viewer's right is (nz, -nx).
      const [hx, , hz] = sign.strands[0].anchors[0];
      const across = (hx - sign.x) * sign.normal[1] - (hz - sign.z) * sign.normal[0];
      expect(across).toBeLessThan(0);
    }
  });

  it('leaves skipped buildings alone and is deterministic', () => {
    const skip = new Set(signs.map((sign) => sign.building));
    for (const sign of planHumbugSigns(map, skip)) expect(skip.has(sign.building)).toBe(false);
    expect(planHumbugSigns(map).map((sign) => sign.building)).toEqual(signs.map((sign) => sign.building));
  });
});
