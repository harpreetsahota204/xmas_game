import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { GameMap } from './MapData';
import { DeliveryRoute } from './DeliveryRoute';

const map = JSON.parse(readFileSync(new URL('../../public/data/map.json', import.meta.url), 'utf8')) as GameMap;

describe('DeliveryRoute on the real Winnipeg map', () => {
  const route = new DeliveryRoute(map, 7);

  it('picks the full list of houses with the nice/naughty split', () => {
    expect(route.houses).toHaveLength(10);
    expect(route.houses.filter((h) => h.household === 'nice')).toHaveLength(6);
  });

  it('puts the first house near spawn and spaces the rest apart', () => {
    const [sx, sz] = map.meta.spawn;
    expect(Math.hypot(route.houses[0].target.x - sx, route.houses[0].target.z - sz)).toBeLessThan(140);
    for (const a of route.houses) {
      for (const b of route.houses) {
        if (a !== b) expect(a.target.distanceTo(b.target)).toBeGreaterThanOrEqual(60);
      }
    }
  });

  it('is deterministic per seed and varies across seeds', () => {
    const again = new DeliveryRoute(map, 7);
    expect(again.houses.map((h) => h.target.toArray())).toEqual(route.houses.map((h) => h.target.toArray()));
    const other = new DeliveryRoute(map, 8);
    expect(other.houses.map((h) => h.target.x)).not.toEqual(route.houses.map((h) => h.target.x));
  });

  it('finds assist targets only roughly ahead, and registers hits near targets', () => {
    const house = route.houses[0];
    const origin = house.target.clone().add(new THREE.Vector3(0, 0, 20));
    const towards = house.target.clone().sub(origin).normalize();
    expect(route.findAssistTarget(origin, towards, 40, 0.5)).toBe(house);
    expect(route.findAssistTarget(origin, towards.clone().negate(), 40, 0.5)).toBeNull();
    expect(route.houseAt(house.target.clone().add(new THREE.Vector3(2, 0, 0)))).toBe(house);
    route.markDelivered(house);
    expect(route.houseAt(house.target)).toBeNull();
    expect(route.remaining).toBe(9);
  });
});
