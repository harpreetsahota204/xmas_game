import { describe, expect, it } from 'vitest';
import type { NeonLayout } from '../city/CityLayout';
import { loadPackFromDisk } from '../city/testing';
import { NEON_TEXT_PATTERN } from '../city/validateCityPack';
import { pointInPolygon } from './MapSpatial';
import { neonCanDraw, neonStrokes, planNeonSigns } from './NeonSignsPlan';

// Winnipeg facts (the HUMBUG signs): load its pack explicitly, whatever the default city is.
const { map, layout } = loadPackFromDisk('winnipeg');
const signs = planNeonSigns(map, layout.neon);

describe('planNeonSigns', () => {
  it('places three HUMBUG signs, the first in view of the spawn, the others far apart', () => {
    expect(signs.length).toBe(3);
    expect(signs.every((sign) => sign.text === 'HUMBUG')).toBe(true);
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
      expect(sign.building).not.toBeNull();
      const building = map.buildings[sign.building as number];
      expect(sign.roof).toBe(building.height);
      expect(sign.y - sign.height / 2).toBeGreaterThan(building.height);
      expect(pointInPolygon(sign.x, sign.z, building.footprint)).toBe(true);
      // Just behind the wall: a couple of metres out along the facing is off the roof.
      expect(pointInPolygon(sign.x + sign.normal[0] * 2, sign.z + sign.normal[1] * 2, building.footprint)).toBe(false);
    }
  });

  it('lays HUMBUG out left to right inside the board', () => {
    for (const sign of signs) {
      const strokes = neonStrokes(sign.text, sign.unit);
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
    const skip = new Set(signs.map((sign) => sign.building as number));
    for (const sign of planNeonSigns(map, layout.neon, skip)) expect(skip.has(sign.building as number)).toBe(false);
    expect(planNeonSigns(map, layout.neon).map((sign) => sign.building)).toEqual(signs.map((sign) => sign.building));
  });

  it('scatters the pack word and count, and none without an auto word', () => {
    const two = planNeonSigns(map, { autoText: 'OK', autoCount: 2, placed: [] });
    expect(two.map((sign) => sign.text)).toEqual(['OK', 'OK']);
    // A shorter word makes a narrower board, so the letter unit may grow on the same wall.
    expect(two[0].width).toBeLessThan(signs[0].width);
    expect(planNeonSigns(map, { autoText: null, autoCount: undefined, placed: [] })).toEqual([]);
  });

  it('stands a pinned sign on the roof under it, or on posts on open ground', () => {
    const building = map.buildings[signs[1].building as number];
    const neon: NeonLayout = {
      autoText: null,
      autoCount: undefined,
      placed: [
        { text: 'EAT', x: signs[1].x, z: signs[1].z, normal: null },
        { text: 'HI 5', x: map.meta.spawn[0], z: map.meta.spawn[1], normal: [1, 0] },
      ],
    };
    const [roof, ground] = planNeonSigns(map, neon);
    expect(roof.building).toBe(signs[1].building);
    expect(roof.roof).toBe(building.height);
    // No heading: it faces out of the nearest wall.
    expect(pointInPolygon(roof.x + roof.normal[0] * 3, roof.z + roof.normal[1] * 3, building.footprint)).toBe(false);
    expect(ground.building).toBeNull();
    expect(ground.roof).toBe(0);
    expect(ground.y - ground.height / 2).toBeGreaterThan(2);
    expect(ground.normal).toEqual([1, 0]);
  });
});

describe('neon stroke font', () => {
  it('draws every character a pack may ask for', () => {
    const allowed = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .,!?\'"&:/#+()-'];
    for (const char of allowed) expect(NEON_TEXT_PATTERN.test(char), char).toBe(true);
    expect(neonCanDraw(allowed.join(''))).toBe(true);
    expect(neonCanDraw('é')).toBe(false);
  });

  it('keeps every tube inside the letter box (one unit of slack for the comma tail)', () => {
    for (const char of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789&?#+') {
      const points = neonStrokes(char, 1).flat();
      const ys = points.map(([, y]) => y);
      expect(Math.min(...ys), char).toBeGreaterThanOrEqual(-3 - 1e-9);
      expect(Math.max(...ys), char).toBeLessThanOrEqual(3 + 1e-9);
    }
  });

  it('centres a word on the board', () => {
    const xs = neonStrokes('HUMBUG', 0.4).flat().map(([x]) => x);
    expect(Math.min(...xs)).toBeCloseTo(-Math.max(...xs), 9);
  });
});
