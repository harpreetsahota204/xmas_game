import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { PhysicsWorld } from '../systems/PhysicsWorld';
import type { GameMap } from '../world/MapData';
import { DeliveryRoute } from '../world/DeliveryRoute';
import { Throwables, type ThrowLanding } from './Throwables';

const map = JSON.parse(readFileSync(new URL('../../public/cities/winnipeg/map.json', import.meta.url), 'utf8')) as GameMap;

/** Steps physics + throwables for `seconds`, collecting landings. */
function simulate(physics: PhysicsWorld, throwables: Throwables, seconds: number): ThrowLanding[] {
  const landings: ThrowLanding[] = [];
  for (let frame = 0; frame < seconds * 60; frame++) {
    physics.step(1 / 60);
    landings.push(...throwables.update(1 / 60).map((l) => ({ ...l })));
  }
  return landings;
}

/** Throws a gift at `house` from `distance` m back along +Z, driving toward it at `speed`. */
function throwFrom(physics: PhysicsWorld, distance: number, speed: number): ThrowLanding[] {
  const route = new DeliveryRoute(map, 7);
  const throwables = new Throwables(physics, new THREE.Group(), route);
  const house = route.houses[0];
  const sleigh = house.target.clone().add(new THREE.Vector3(0, 0, distance));
  throwables.throw('gift', sleigh, new THREE.Vector3(0, 0, -speed), 0);
  const landings = simulate(physics, throwables, 4).map((l) => ({ ...l, house: l.house === house ? l.house : null }));
  throwables.dispose();
  return landings;
}

describe('Throwables (Rapier, real map)', () => {
  let physics: PhysicsWorld;
  beforeAll(async () => {
    physics = await PhysicsWorld.create();
  });

  it('guided throws: any release in the near window hits at speed, long shots still miss', () => {
    // Sweep release distances while driving at 15 m/s toward the house.
    const hits = [];
    for (let distance = 6; distance <= 100; distance += 4) {
      if (throwFrom(physics, distance, 15)[0]?.house) hits.push(distance);
    }
    // Playtest r6 ('still too hard, can we guide it more'): with rangeAssist 0.9 and drag-compensated
    // aim, a locked house is hit from close in out to ~58 m at 15 m/s (r5 at 0.75 needed a 16-40 m lead)...
    expect(hits).toContain(10);
    expect(hits).toContain(30);
    expect(Math.max(...hits)).toBeGreaterThanOrEqual(50);
    // ...but range still matters: lobs from much further out land short of the doorstep.
    expect(Math.max(...hits)).toBeLessThan(70);
    // 24 full Rapier throw simulations on the real map: ~2.5 s idle, past the default 5 s on a busy machine.
  }, 30_000);

  it('throws facing away from every house fly free and miss', () => {
    const route = new DeliveryRoute(map, 7);
    const throwables = new Throwables(physics, new THREE.Group(), route);
    const house = route.houses[0];
    const sleigh = house.target.clone().add(new THREE.Vector3(0, 0, 20));
    // Driving away from the house (+Z): outside the assist cone.
    expect(throwables.throw('coal', sleigh, new THREE.Vector3(0, 0, 15), Math.PI)).toBeNull();
    const landings = simulate(physics, throwables, 4);
    expect(landings).toHaveLength(1);
    expect(landings[0].house).not.toBe(house);
    throwables.dispose();
  });

  it('respects the throw cooldown', () => {
    const route = new DeliveryRoute(map, 7);
    const throwables = new Throwables(physics, new THREE.Group(), route);
    const sleigh = route.houses[0].target.clone().add(new THREE.Vector3(0, 0, 20));
    throwables.throw('gift', sleigh, new THREE.Vector3(0, 0, -15), 0);
    expect(throwables.ready).toBe(false);
    simulate(physics, throwables, 0.5);
    expect(throwables.ready).toBe(true);
    throwables.dispose();
  });
});
