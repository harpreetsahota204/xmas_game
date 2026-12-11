import { describe, expect, it } from 'vitest';
import type { GameMap } from '../world/MapData';
import { createChaseWorld } from './ChaseObstacles';

/** One 10 m tall building, 20 m square, centred on the origin. */
const map = {
  meta: {},
  roads: [],
  water: [],
  parks: [],
  buildings: [{ height: 10, type: 'yes', footprint: [[-10, -10], [10, -10], [10, 10], [-10, 10]] }],
} as unknown as GameMap;

describe('createChaseWorld', () => {
  const world = createChaseWorld(map, [{ x: 40, z: 0, halfX: 3, halfZ: 3, height: 4, yaw: 0 }]);

  it('blocks driving into a building or a box', () => {
    expect(world.blocked(0, 0, 0)).toBe(true);
    expect(world.blocked(40, 0, 0)).toBe(true);
    expect(world.blocked(0, 30, 0)).toBe(false);
  });

  it('a building blocks a sightline at street level but not one over its roof', () => {
    expect(world.sightClear(-30, 1.8, 0, 30, 1, 0)).toBe(false);
    expect(world.sightClear(-30, 1.8, 0, 30, 25, 0)).toBe(true);
    expect(world.sightClear(-30, 1.8, 30, 30, 1, 30)).toBe(true); // passes beside it
  });

  it('a box blocks by its own height', () => {
    expect(world.sightClear(30, 1.8, -20, 50, 1, 20)).toBe(false);
    expect(world.sightClear(30, 6, -20, 50, 6, 20)).toBe(true);
  });
});
