import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { GameMap } from './MapData';
import { DEFAULT_DELIVERY_ROUTE_TUNING, DeliveryRoute } from './DeliveryRoute';
import { findHouseSites } from './HouseSites';

const map = JSON.parse(readFileSync(new URL('../../public/cities/winnipeg/map.json', import.meta.url), 'utf8')) as GameMap;

describe('DeliveryRoute on the real Winnipeg map', () => {
  const route = new DeliveryRoute(map, 7);

  it('picks the full list of houses with the nice/naughty split', () => {
    expect(route.houses).toHaveLength(DEFAULT_DELIVERY_ROUTE_TUNING.count);
    expect(route.houses.filter((h) => h.household === 'nice')).toHaveLength(Math.round(DEFAULT_DELIVERY_ROUTE_TUNING.count * DEFAULT_DELIVERY_ROUTE_TUNING.niceFraction));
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
    expect(route.remaining).toBe(DEFAULT_DELIVERY_ROUTE_TUNING.count - 1);
  });
});

describe('DeliveryRoute with cottage homes (the in-game path)', () => {
  const homes = findHouseSites(map, { width: 8.1, depth: 9.6, ridgeHeight: 7.1 });
  const route = new DeliveryRoute(map, 7, {}, homes);
  const lots = new Set(homes.map((h) => `${h.collider.x},${h.collider.z}`));

  it('only ever lights up homes', () => {
    expect(route.houses).toHaveLength(DEFAULT_DELIVERY_ROUTE_TUNING.count);
    for (const house of route.houses) {
      expect(house.lot).not.toBeNull();
      expect(lots.has(`${house.lot!.x},${house.lot!.z}`)).toBe(true);
      // Beacon sits over the home, above its roof.
      expect(house.beaconPosition.x).toBeCloseTo(house.lot!.x);
      expect(house.beaconPosition.y).toBeGreaterThan(house.lot!.height);
    }
  });

  it('fits the full spaced-out list on every seed, first house near spawn', () => {
    const [sx, sz] = map.meta.spawn;
    // Downtown spawn has no home within firstHouseMaxDistance; the route then opens on the nearest one.
    const nearestHome = Math.min(...homes.map((h) => Math.hypot(h.collider.x - sx, h.collider.z - sz)));
    const firstLimit = Math.max(120, nearestHome) + 1e-6;
    for (let seed = 1; seed <= 20; seed++) {
      const shift = new DeliveryRoute(map, seed, {}, homes);
      expect(shift.houses, `seed ${seed}`).toHaveLength(DEFAULT_DELIVERY_ROUTE_TUNING.count);
      expect(shift.houses.filter((h) => h.household === 'nice'), `seed ${seed}`).toHaveLength(Math.round(DEFAULT_DELIVERY_ROUTE_TUNING.count * DEFAULT_DELIVERY_ROUTE_TUNING.niceFraction));
      const first = shift.houses[0].lot!;
      expect(Math.hypot(first.x - sx, first.z - sz), `seed ${seed}`).toBeLessThanOrEqual(firstLimit);
      for (const a of shift.houses) {
        for (const b of shift.houses) {
          if (a !== b) expect(a.target.distanceTo(b.target), `seed ${seed}`).toBeGreaterThanOrEqual(60);
        }
      }
    }
  });

  it('counts an item that hits the house itself (roof or wall), not just the doorstep', () => {
    const house = route.houses[1];
    const lot = house.lot!;
    expect(route.houseStruck(new THREE.Vector3(lot.x, lot.height - 0.5, lot.z), 0.3)).toBe(house);
    expect(route.houseStruck(new THREE.Vector3(lot.x, lot.height + 5, lot.z), 0.3)).toBeNull();
    expect(route.houseAt(new THREE.Vector3(lot.x + 40, 0, lot.z + 40))).toBeNull();
    // The doorstep target lies in front of the box, within hit radius of itself.
    expect(route.houseAt(house.target)).toBe(house);
  });
});

describe('DeliveryRoute aim lock', () => {
  const route = new DeliveryRoute(map, 7);
  const house = route.houses[0];
  const deg = THREE.MathUtils.degToRad;
  /** A sleigh origin `distance` m from the house, with the house `angle` off the forward direction. */
  function originFor(distance: number, angle: number): { origin: THREE.Vector3; forward: THREE.Vector3 } {
    const forward = new THREE.Vector3(1, 0, 0);
    const toHouse = new THREE.Vector3(Math.cos(angle), 0, Math.sin(angle));
    return { origin: house.target.clone().addScaledVector(toHouse, -distance), forward };
  }

  it('locks onto a house beside the street (60° off the travel direction), not just dead ahead', () => {
    const { origin, forward } = originFor(15, deg(60));
    expect(route.findAssistTarget(origin, forward, 45, deg(70))).toBe(house);
    expect(route.findAssistTarget(origin, forward, 45, deg(30))).toBeNull();
  });

  it('shows the reticle only on an undelivered locked house', () => {
    route.setLocked(house);
    const ring = route.group.getObjectByName('AimLock');
    expect(ring?.visible).toBe(true);
    expect(ring?.position.x).toBeCloseTo(house.target.x);
    route.setLocked(null);
    expect(ring?.visible).toBe(false);
  });
});
