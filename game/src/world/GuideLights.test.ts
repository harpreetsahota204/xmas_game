import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { DEFAULT_GUIDE_LIGHTS_TUNING, GuideLights, type GuideLightsRider } from './GuideLights';
import { DeliveryRoute } from './DeliveryRoute';
import type { GameMap } from './MapData';
import { createRoadSnap, RoadGraph } from './RoadGraph';

const map = JSON.parse(readFileSync(new URL('../../public/cities/winnipeg/map.json', import.meta.url), 'utf8')) as GameMap;
const [sx, sz] = map.meta.spawn;

function rider(x: number, z: number): GuideLightsRider & { position: THREE.Vector3 } {
  return { position: new THREE.Vector3(x, 0, z), heading: map.meta.spawnHeading, velocityX: 0, velocityZ: 0 };
}

/** World positions of the drawn bulbs (non-zero-scale instances). */
function drawnBulbs(lights: GuideLights): THREE.Vector3[] {
  const mesh = lights.group.children.find((child) => child.name === 'guide-lights-bulbs') as THREE.InstancedMesh;
  const out: THREE.Vector3[] = [];
  const matrix = new THREE.Matrix4();
  for (let i = 0; i < mesh.count; i++) {
    mesh.getMatrixAt(i, matrix);
    // Hidden instances are zero-scale: their basis is all zeros.
    if (Math.abs(matrix.elements[0]) + Math.abs(matrix.elements[1]) + Math.abs(matrix.elements[2]) < 1e-6) continue;
    out.push(new THREE.Vector3().setFromMatrixPosition(matrix));
  }
  return out;
}

/** Horizontal distance from a point to a polyline. */
function distanceToPath(path: [number, number][], x: number, z: number): number {
  let nearest = Infinity;
  for (let i = 1; i < path.length; i++) {
    const [ax, az] = path[i - 1];
    const [bx, bz] = path[i];
    const abx = bx - ax;
    const abz = bz - az;
    const lengthSq = abx * abx + abz * abz || 1;
    const t = Math.min(1, Math.max(0, ((x - ax) * abx + (z - az) * abz) / lengthSq));
    nearest = Math.min(nearest, Math.hypot(ax + abx * t - x, az + abz * t - z));
  }
  return nearest;
}

describe('GuideLights on the real map', () => {
  it('leads to the undelivered house nearest by road', () => {
    const route = new DeliveryRoute(map, 7);
    const lights = new GuideLights(map);
    lights.setRoute(route);
    lights.update(1 / 60, 0, rider(sx, sz));
    expect(lights.target).not.toBeNull();

    // Independent check: price every house by road from spawn (no heading bias).
    const graph = new RoadGraph(map.roads);
    const from = createRoadSnap();
    graph.snap(sx, sz, from);
    graph.search(from);
    const snap = createRoadSnap();
    const costs = route.houses.map((house) => {
      graph.snap(house.target.x, house.target.z, snap);
      return graph.costTo(snap);
    });
    // Nearest by road, give or take the U-turn bias.
    expect(costs[lights.target!.index]).toBeLessThanOrEqual(Math.min(...costs) + DEFAULT_GUIDE_LIGHTS_TUNING.reversePenalty + 1);
    // The route really ends at the chosen house's kerb.
    const snapshot = lights.snapshot();
    const [ex, ez] = snapshot.path[snapshot.path.length - 1];
    expect(Math.hypot(ex - lights.target!.target.x, ez - lights.target!.target.z)).toBeLessThan(25);
    lights.dispose();
  });

  it('lays a strand of bulbs beside the route, on the street, ahead of the sleigh', () => {
    const route = new DeliveryRoute(map, 7);
    const lights = new GuideLights(map);
    lights.setRoute(route);
    lights.update(1 / 60, 0, rider(sx, sz));
    const bulbs = drawnBulbs(lights);
    const snapshot = lights.snapshot();
    expect(bulbs.length).toBeGreaterThan(20);
    expect(bulbs.length).toBe(snapshot.visible);
    const t = DEFAULT_GUIDE_LIGHTS_TUNING;
    for (const bulb of bulbs) {
      // Beside the centreline, within the kerb clamp (corners may sit closer).
      expect(distanceToPath(snapshot.path, bulb.x, bulb.z)).toBeLessThan(t.maxOffset + 0.05);
      expect(bulb.y).toBeLessThan(0.2); // lying in the snow, not floating
    }
    // Never farther ahead than the reach (plus the offset).
    for (const bulb of bulbs) expect(Math.hypot(bulb.x - sx, bulb.z - sz)).toBeLessThan(t.reach + t.maxOffset + 1);
    lights.dispose();
  });

  it('keeps bulbs fixed in the world while the sleigh drives and re-plans', () => {
    const route = new DeliveryRoute(map, 7);
    const lights = new GuideLights(map);
    lights.setRoute(route);
    const sleigh = rider(sx, sz);
    lights.update(1 / 60, 0, sleigh);
    const before = drawnBulbs(lights);
    // Drive 20 m along the route, re-planning on the way.
    const path = lights.snapshot().path;
    const [ax, az] = path[0];
    const next = path.find(([x, z]) => Math.hypot(x - ax, z - az) > 25)!;
    const length = Math.hypot(next[0] - ax, next[1] - az);
    for (let d = 0; d <= 20; d += 2) {
      sleigh.position.set(ax + ((next[0] - ax) * d) / length, 0, az + ((next[1] - az) * d) / length);
      lights.update(0.4, d, sleigh);
    }
    const after = drawnBulbs(lights);
    // Every bulb still drawn after the drive sat in the same place before
    // (only the far end extends and the near end retires).
    let matched = 0;
    for (const bulb of after) {
      if (before.some((b) => Math.hypot(b.x - bulb.x, b.z - bulb.z) < 0.05)) matched += 1;
    }
    expect(matched).toBeGreaterThan(after.length * 0.75);
    lights.dispose();
  });

  it('moves on to another house once the target is delivered, and goes dark when all are done', () => {
    const route = new DeliveryRoute(map, 7);
    const lights = new GuideLights(map);
    lights.setRoute(route);
    const sleigh = rider(sx, sz);
    lights.update(1 / 60, 0, sleigh);
    const first = lights.target!;
    route.markDelivered(first);
    lights.update(1 / 60, 0, sleigh);
    expect(lights.target).not.toBeNull();
    expect(lights.target).not.toBe(first);
    for (const house of route.houses) route.markDelivered(house);
    lights.update(1 / 60, 0, sleigh);
    expect(lights.target).toBeNull();
    expect(drawnBulbs(lights)).toHaveLength(0);
    lights.dispose();
  });
});
