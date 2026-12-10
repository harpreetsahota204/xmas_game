import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { PhysicsWorld } from '../systems/PhysicsWorld';
import type { GameMap } from '../world/MapData';
import { DeliveryRoute } from '../world/DeliveryRoute';
import { Throwables, type ThrowLanding } from './Throwables';

const map = JSON.parse(readFileSync(new URL('../../public/data/map.json', import.meta.url), 'utf8')) as GameMap;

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

  it('timing matters: only releases at the right lead distance hit at speed', () => {
    // Sweep release distances while driving at 15 m/s toward the house.
    const hits = [];
    for (let distance = 6; distance <= 60; distance += 2) {
      if (throwFrom(physics, distance, 15)[0]?.house) hits.push(distance);
    }
    // Some window hits (the throw is fair)...
    expect(hits.length).toBeGreaterThan(0);
    // ...but it is a window, not 'anywhere ahead' (the throw is a skill). Playtest r5 widened it
    // (rangeAssist 0.75): ~26 m of the 6-60 m sweep at 15 m/s.
    expect(hits.length).toBeLessThan(16);
    // At 15 m/s the window sits well ahead of the house: the player must lead.
    expect(Math.min(...hits)).toBeGreaterThan(15);
    // 28 full Rapier throw simulations on the real map: ~2.6 s idle, past the default 5 s on a busy machine.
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
