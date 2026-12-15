/**
 * Unit tests for shotFraming.mjs: where `npm run shot` stands the sleigh
 * and puts the camera, on a one-street map (an east-west road along z = 0).
 */
import { describe, expect, it } from 'vitest';
import { aerialCamera, headingTowards, nearestRoadPoint, planLandmarkShot, planPointShot, planSpawnShot } from './shotFraming.mjs';

const ROADS = [{ points: [[-200, 0], [200, 0]] as [number, number][] }];

describe('headingTowards and nearestRoadPoint', () => {
  it('uses the sleigh convention: clockwise from north (-z)', () => {
    expect(headingTowards(0, 0, 0, -10)).toBeCloseTo(0);
    expect(headingTowards(0, 0, 10, 0)).toBeCloseTo(Math.PI / 2);
  });

  it('drops a perpendicular onto the nearest road', () => {
    expect(nearestRoadPoint(ROADS, 50, -30)).toMatchObject({ x: 50, z: 0, distance: 30 });
    expect(nearestRoadPoint(ROADS, 50, -30)?.heading).toBeCloseTo(Math.PI / 2);
    expect(nearestRoadPoint([], 0, 0)).toBeNull();
  });
});

describe('planLandmarkShot', () => {
  // A 20 m block 40 m north of the road, its front facing the road (south, +z: yaw 0).
  const box = { min: [-10, 0, -50] as [number, number, number], max: [10, 20, -30] as [number, number, number] };

  it('stands the sleigh on the street in front of the façade, facing it', () => {
    const { sleigh } = planLandmarkShot({ x: 0, z: -40, yaw: 0, box, roads: ROADS, view: 'aerial' });
    expect(sleigh.x).toBeCloseTo(0);
    expect(sleigh.z).toBeCloseTo(0);
    expect(Math.cos(sleigh.heading)).toBeCloseTo(1); // north, toward the landmark
  });

  it('puts the aerial camera above and in front, looking at the landmark', () => {
    const { camera } = planLandmarkShot({ x: 0, z: -40, yaw: 0, box, roads: ROADS, view: 'aerial' });
    expect(camera?.target).toEqual([0, 7, -40]);
    expect(camera!.eye[1]).toBeGreaterThan(30);
    expect(camera!.eye[2]).toBeGreaterThan(-40); // on the front (south) side
  });

  it('pulls back further for bigger landmarks', () => {
    const near = aerialCamera([0, 0, 0], 20, 20, [0, 1]);
    const far = aerialCamera([0, 0, 0], 200, 60, [0, 1]);
    expect(Math.hypot(far.eye[0], far.eye[2])).toBeGreaterThan(Math.hypot(near.eye[0], near.eye[2]));
  });

  it('keeps the street camera at eye height, back along the street', () => {
    const { camera } = planLandmarkShot({ x: 0, z: -40, yaw: 0, box, roads: ROADS, view: 'street' });
    expect(camera!.eye[1]).toBeLessThan(6);
    expect(Math.abs(camera!.eye[0])).toBeGreaterThanOrEqual(14);
  });

  it('frames an unmeasured landmark at its origin', () => {
    const { camera } = planLandmarkShot({ x: 0, z: -40, yaw: 0, box: null, roads: ROADS, view: 'aerial' });
    expect(camera!.target[0]).toBe(0);
    expect(camera!.target[2]).toBe(-40);
  });
});

describe('planPointShot and planSpawnShot', () => {
  it('faces an off-road point, and looks down the street through an on-road one', () => {
    const off = planPointShot({ x: 30, z: -25, roads: ROADS, view: 'street' });
    expect(off.sleigh.x).toBeCloseTo(30);
    expect(off.sleigh.z).toBe(0);
    expect(off.camera?.target).toEqual([30, 2, -25]);
    const on = planPointShot({ x: 30, z: 0, roads: ROADS, view: 'street' });
    expect(on.camera!.target[0]).toBeCloseTo(55); // 25 m ahead, eastbound
  });

  it('keeps the game camera for a street view of the spawn', () => {
    expect(planSpawnShot({ spawn: [5, 0], heading: 0, view: 'street' })).toEqual({ sleigh: { x: 5, z: 0, heading: 0 }, camera: null });
    expect(planSpawnShot({ spawn: [5, 0], heading: 0, view: 'aerial' }).camera!.eye[1]).toBeGreaterThan(30);
  });
});
