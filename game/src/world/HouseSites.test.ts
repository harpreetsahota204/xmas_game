import { describe, expect, it } from 'vitest';
import { loadPackFromDisk } from '../city/testing';
import { findHouseSites, orientedBox, type HouseModelFrame } from './HouseSites';
import type { GameMap } from './MapData';

/** The clipped elf cottage at scale 1 (see PropKit's cottage clip). */
const FRAME: HouseModelFrame = { width: 8.1, depth: 9.6, ridgeHeight: 7.1 };

/** A rectangle footprint of `w` × `d` metres centred at (cx, cz), rotated by `angle`. */
function rect(cx: number, cz: number, w: number, d: number, angle: number): [number, number][] {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return [[-w / 2, -d / 2], [w / 2, -d / 2], [w / 2, d / 2], [-w / 2, d / 2]].map(
    ([x, z]) => [cx + x * c - z * s, cz + x * s + z * c] as [number, number],
  );
}

function syntheticMap(buildings: GameMap['buildings']): GameMap {
  return {
    meta: {
      originLat: 0, originLon: 0, south: 0, west: 0, north: 0, east: 0,
      spawn: [0, 0], spawnHeading: 0, attribution: '',
    },
    // An east-west residential street along z = 0, 9 m wide.
    roads: [{ class: 'residential', width: 9, name: 'Test St', points: [[-200, 0], [200, 0]] }],
    buildings,
    water: [],
    parks: [],
  };
}

describe('orientedBox', () => {
  it('recovers a rotated rectangle', () => {
    const box = orientedBox(rect(5, -7, 10, 16, 0.4));
    expect(box.x).toBeCloseTo(5, 5);
    expect(box.z).toBeCloseTo(-7, 5);
    expect(box.halfU).toBeCloseTo(8, 5);
    expect(box.halfV).toBeCloseTo(5, 5);
    // u runs along the 16 m side, which is the rectangle's local z (angle + 90°).
    expect(Math.abs(Math.cos(box.angle - (0.4 + Math.PI / 2)))).toBeCloseTo(1, 5);
  });
});

describe('findHouseSites', () => {
  it('turns a house lot into a cottage facing the street', () => {
    // 9 m wide, 14 m deep lot north of the street (z < 0), front ~6 m back.
    const map = syntheticMap([{ height: 8, type: 'house', footprint: rect(0, -17.5, 9, 14, 0) }]);
    const [site] = findHouseSites(map, FRAME);
    expect(site).toBeDefined();
    // Front (+Z model) faces the street at +z: yaw ≈ 0.
    expect(Math.sin(site.yaw)).toBeCloseTo(0, 5);
    expect(Math.cos(site.yaw)).toBeCloseTo(1, 5);
    // Width-limited fit: 9 m lot / 8.1 m cottage.
    expect(site.scale).toBeCloseTo(9 / 8.1, 5);
    expect(site.collider.height).toBeCloseTo(7.1 * site.scale, 5);
    expect(site.facesRoad).toBe(true);
  });

  it('leaves garages, big blocks and lots that would spill onto the road alone', () => {
    const map = syntheticMap([
      { height: 3, type: 'garage', footprint: rect(30, -12, 6, 6, 0) },
      { height: 20, type: 'apartments', footprint: rect(60, -25, 20, 30, 0) },
      // A house lot touching the kerb: a fitted cottage would sit on the road.
      { height: 8, type: 'house', footprint: rect(-60, -8.5, 6, 7.5, 0) },
    ]);
    expect(findHouseSites(map, FRAME, { infill: false })).toHaveLength(0);
  });

  it('adds infill homes on open frontage, facing the street, off the road', () => {
    // An empty street far from spawn: infill only (no OSM buildings at all).
    const map = syntheticMap([]);
    map.meta.spawn = [0, -1000];
    const sites = findHouseSites(map, FRAME);
    expect(sites.length).toBeGreaterThan(10);
    for (const site of sites) {
      expect(site.infill).toBe(true);
      expect(site.buildingIndex).toBe(-1);
      // Front faces the street: north-side homes face +z, south-side homes face -z.
      expect(Math.sign(Math.cos(site.yaw))).toBe(site.z < 0 ? 1 : -1);
      // Porch (front of the box) stays behind the 4.5 m road edge plus the front yard.
      expect(Math.abs(site.z) - site.collider.halfZ).toBeGreaterThan(4.5 + 3.5);
    }
    // No two homes overlap.
    for (let i = 0; i < sites.length; i++) {
      for (let j = i + 1; j < sites.length; j++) {
        expect(Math.hypot(sites[i].x - sites[j].x, sites[i].z - sites[j].z)).toBeGreaterThanOrEqual(13);
      }
    }
  });
});

describe('findHouseSites on the real Winnipeg map', () => {
  const { map, layout } = loadPackFromDisk('winnipeg');
  const sites = findHouseSites(map, FRAME, { keepOut: layout.homeKeepOuts });

  it('converts hundreds of houses, deterministically', () => {
    expect(sites.length).toBeGreaterThan(400);
    expect(findHouseSites(map, FRAME, { keepOut: layout.homeKeepOuts })).toEqual(sites);
  });

  it('keeps new infill homes out of the set pieces and landmark grounds', () => {
    for (const site of sites) {
      if (site.buildingIndex >= 0) continue;
      for (const [x, z, radius] of layout.homeKeepOuts) expect(Math.hypot(site.x - x, site.z - z)).toBeGreaterThanOrEqual(radius);
    }
  });

  it('keeps every cottage house-sized', () => {
    for (const site of sites) {
      expect(site.scale).toBeGreaterThanOrEqual(0.72);
      expect(site.scale).toBeLessThanOrEqual(1.2);
    }
  });
});
