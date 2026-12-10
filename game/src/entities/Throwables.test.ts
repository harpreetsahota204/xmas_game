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

describe('Throwables (Rapier, real map)', () => {
  let physics: PhysicsWorld;
  beforeAll(async () => {
    physics = await PhysicsWorld.create();
  });

  it('assisted throws land on a house roughly ahead', () => {
    const route = new DeliveryRoute(map, 7);
    const throwables = new Throwables(physics, new THREE.Group(), route);
    const house = route.houses[0];
    // Sleigh 20 m back from the target along +Z, travelling straight at it.
    const sleigh = house.target.clone().add(new THREE.Vector3(0, 0, 20));
    const velocity = new THREE.Vector3(0, 0, -15);
    expect(throwables.throw('gift', sleigh, velocity, 0)).toBe(house);
    const landings = simulate(physics, throwables, 3);
    expect(landings).toHaveLength(1);
    expect(landings[0].house).toBe(house);
    throwables.dispose();
  });

  it('throws facing away from every house fly free and can miss', () => {
    const route = new DeliveryRoute(map, 7);
    const throwables = new Throwables(physics, new THREE.Group(), route);
    const house = route.houses[0];
    const sleigh = house.target.clone().add(new THREE.Vector3(0, 0, 20));
    // Driving away from the house (+Z): outside the assist cone.
    const target = throwables.throw('coal', sleigh, new THREE.Vector3(0, 0, 15), Math.PI);
    expect(target).toBeNull();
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
