import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { facadeLayout } from './BuildingLightsPlan';
import { landmarkSuppressedBuildings } from './Landmarks';
import type { GameMap } from './MapData';
import { ringDistance } from './MapSpatial';
import { bayPaneSpans, imHash, hasStorefront, pickWindowId, planShopWindows, SHOP_LIT_RATIO } from './ShopWindowsPlan';
import { buildingSeed, buildingSeed2, buildingStyle } from './WorldBuilder';

const map = JSON.parse(readFileSync('public/data/map.json', 'utf8')) as GameMap;
const skip = landmarkSuppressedBuildings(map);
const panes = planShopWindows(map, { skip });

describe('bayPaneSpans', () => {
  it('flanks a recessed door, clear of the door and its ink line', () => {
    const spans = bayPaneSpans(10, 2, true);
    expect(spans).toEqual([
      [8, 10 - 0.63],
      [10 + 0.63, 12],
    ]);
  });

  it('splits wide fronts at the centre mullion and keeps narrow ones whole', () => {
    expect(bayPaneSpans(5, 1.5, false)).toEqual([
      [3.5, 4.95],
      [5.05, 6.5],
    ]);
    expect(bayPaneSpans(5, 1, false)).toEqual([[4, 6]]);
  });

  it('leaves slivers beside a door painted', () => {
    expect(bayPaneSpans(5, 0.9, true)).toEqual([]);
  });
});

describe('pickWindowId', () => {
  it('picks ids whose GPU lit roll and atlas cell are what the plan says, clear of thresholds', () => {
    for (let bay = 0; bay < 200; bay++) {
      const lit = bay % 3 !== 0;
      const { id, cell } = pickWindowId(42, bay, lit, 16, []);
      const hLit = imHash(id, 3.71);
      expect(hLit < SHOP_LIT_RATIO).toBe(lit);
      expect(Math.abs(hLit - SHOP_LIT_RATIO)).toBeGreaterThan(0.03);
      expect(Math.floor(imHash(id, 0) * 16)).toBe(cell);
    }
  });

  it('keeps to a cell range (the clinics\' row of a 4×5 atlas, or the shops\' rows), with the GPU agreeing', () => {
    for (let bay = 0; bay < 200; bay++) {
      const clinic = pickWindowId(42, bay, true, 20, [], [16, 20]);
      expect(clinic.cell).toBeGreaterThanOrEqual(16);
      expect(Math.floor(imHash(clinic.id, 0) * 20)).toBe(clinic.cell);
      expect(imHash(clinic.id, 3.71)).toBeLessThan(SHOP_LIT_RATIO - 0.03);
      const shop = pickWindowId(42, bay, bay % 2 === 0, 20, [], [0, 16]);
      expect(shop.cell).toBeLessThan(16);
      expect(Math.floor(imHash(shop.id, 0) * 20)).toBe(shop.cell);
    }
  });

  it('avoids the interiors of the neighbouring shops', () => {
    for (let bay = 0; bay < 100; bay++) {
      const avoid = [bay % 16, (bay + 5) % 16, (bay + 11) % 16];
      expect(avoid).not.toContain(pickWindowId(7, bay, true, 16, avoid).cell);
    }
  });
});

describe('planShopWindows', () => {
  it('finds shop windows on hundreds of storefront blocks', () => {
    expect(panes.length).toBeGreaterThan(1000);
    expect(new Set(panes.map((pane) => pane.id[0])).size).toBeGreaterThan(200);
  });

  it('only glazes storefront blocks, never landmarks', () => {
    for (const building of new Set(panes.map((pane) => pane.id[0]))) {
      expect(skip.has(building)).toBe(false);
      const record = map.buildings[building];
      const seed = buildingSeed(building);
      const style = buildingStyle(record, buildingSeed2(seed));
      const layout = facadeLayout(record.height, seed, style);
      expect(hasStorefront(style, layout.groundHeight)).toBe(true);
    }
  });

  it('lays every pane flat on its own wall, inside the storefront storey', () => {
    for (const pane of panes) {
      const footprint = map.buildings[pane.id[0]].footprint;
      // Both ends of the pane sit just off the wall, not floating or buried.
      const along = [Math.cos(pane.yaw), -Math.sin(pane.yaw)];
      for (const side of [-0.5, 0.5]) {
        const x = pane.x + along[0] * pane.width * side;
        const z = pane.z + along[1] * pane.width * side;
        expect(ringDistance(x, z, footprint)).toBeLessThan(0.05);
      }
      expect(pane.width).toBeGreaterThanOrEqual(0.5);
      expect(pane.width).toBeLessThanOrEqual(3.2 + 1e-6);
      expect(pane.y - pane.height / 2).toBeCloseTo(0.55, 5);
      expect(pane.y + pane.height / 2).toBeLessThan(map.buildings[pane.id[0]].height);
    }
  });

  it('never overlaps two panes', () => {
    const byWall = new Map<string, typeof panes>();
    for (const pane of panes) {
      const key = `${pane.id[0]}:${pane.yaw.toFixed(3)}`;
      const list = byWall.get(key) ?? [];
      list.push(pane);
      byWall.set(key, list);
    }
    for (const list of byWall.values()) {
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const gap = Math.hypot(list[i].x - list[j].x, list[i].z - list[j].z);
          expect(gap).toBeGreaterThan((list[i].width + list[j].width) / 2 - 1e-3);
        }
      }
    }
  });

  it('lights most shops (the façade shader’s 65 %) and spreads the interiors over the atlas', () => {
    const lit = panes.filter((pane) => pane.lit).length / panes.length;
    expect(lit).toBeGreaterThan(0.55);
    expect(lit).toBeLessThan(0.75);
    const perCell = new Array<number>(16).fill(0);
    for (const pane of panes) perCell[pane.cell]++;
    expect(Math.min(...perCell)).toBeGreaterThan(panes.length / 32);
  });

  it('is deterministic', () => {
    expect(planShopWindows(map, { skip })).toEqual(panes);
  });
});
