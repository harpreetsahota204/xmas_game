import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DeliveryRoute } from './DeliveryRoute';
import type { GameMap, RoadSegment } from './MapData';
import { createRoadSnap, RoadGraph } from './RoadGraph';

const road = (points: [number, number][]): RoadSegment => ({ class: 'residential', width: 8, name: '', points });

/** Path polyline as [x, z] pairs, rounded for readable assertions. */
function pathPoints(graph: RoadGraph, toX: number, toZ: number): [number, number][] {
  const snap = createRoadSnap();
  graph.snap(toX, toZ, snap);
  const path = graph.createPath();
  expect(graph.writePath(snap, path)).toBe(true);
  const out: [number, number][] = [];
  for (let i = 0; i < path.count; i++) out.push([Math.round(path.points[i * 2]), Math.round(path.points[i * 2 + 1])]);
  return out;
}

function searchFrom(graph: RoadGraph, x: number, z: number, forwardX = 0, forwardZ = 0, penalty = 0): void {
  const from = createRoadSnap();
  expect(graph.snap(x, z, from)).toBe(true);
  graph.search(from, forwardX, forwardZ, penalty);
}

describe('RoadGraph on synthetic streets', () => {
  // A 3 x 3 block grid, 100 m blocks, built from shared-vertex polylines.
  const grid: RoadSegment[] = [];
  for (let i = 0; i <= 3; i++) {
    grid.push(road([[i * 100, 0], [i * 100, 100], [i * 100, 200], [i * 100, 300]]));
    grid.push(road([[0, i * 100], [100, i * 100], [200, i * 100], [300, i * 100]]));
  }
  const graph = new RoadGraph(grid);

  it('merges shared vertices into one connected network', () => {
    expect(graph.nodeCount).toBe(16);
    expect(graph.edgeCount).toBe(24);
    expect(graph.countComponents()).toBe(1);
  });

  it('snaps an off-road point to the nearest street', () => {
    const snap = createRoadSnap();
    graph.snap(152, 4, snap);
    expect(snap.x).toBeCloseTo(152);
    expect(snap.z).toBeCloseTo(0);
    expect(snap.distance).toBeCloseTo(4);
  });

  it('finds Manhattan-length shortest routes along the streets', () => {
    searchFrom(graph, 0, 50);
    const to = createRoadSnap();
    graph.snap(250, 300, to);
    expect(graph.costTo(to)).toBeCloseTo(250 + 250, 5); // any monotone route
  });

  it('writes a polyline that starts at the origin and ends at the destination', () => {
    searchFrom(graph, 50, 0);
    const points = pathPoints(graph, 300, 150);
    expect(points[0]).toEqual([50, 0]);
    expect(points[points.length - 1]).toEqual([300, 150]);
    // Every step runs along a street (axis-aligned).
    for (let i = 1; i < points.length; i++) {
      const [ax, az] = points[i - 1];
      const [bx, bz] = points[i];
      expect(ax === bx || az === bz).toBe(true);
    }
    const snap = createRoadSnap();
    graph.snap(300, 150, snap);
    expect(graph.costTo(snap)).toBeCloseTo(250 + 150);
  });

  it('reports the road width of every path segment', () => {
    const mixed = new RoadGraph([
      { class: 'primary', width: 20, name: '', points: [[0, 0], [100, 0]] },
      { class: 'residential', width: 7, name: '', points: [[100, 0], [100, 100]] },
    ]);
    const from = createRoadSnap();
    mixed.snap(10, 0, from);
    mixed.search(from);
    const to = createRoadSnap();
    mixed.snap(100, 60, to);
    const path = mixed.createPath();
    mixed.writePath(to, path);
    expect(path.count).toBe(3);
    expect(Array.from(path.widths.slice(0, 2))).toEqual([20, 7]);
  });

  it('drives straight along the origin edge when the destination shares it', () => {
    searchFrom(graph, 10, 0);
    expect(pathPoints(graph, 90, 0)).toEqual([[10, 0], [90, 0]]);
  });

  it('penalises setting off against the travel direction', () => {
    const to = createRoadSnap();
    graph.snap(0, 0, to);
    searchFrom(graph, 40, 0); // no heading: 40 m back
    expect(graph.costTo(to)).toBeCloseTo(40);
    searchFrom(graph, 40, 0, 1, 0, 80); // heading east: turning around costs 80 m more
    expect(graph.costTo(to)).toBeCloseTo(120);
    searchFrom(graph, 40, 0, -1, 0, 80); // heading west: no penalty
    expect(graph.costTo(to)).toBeCloseTo(40);
  });
});

describe('RoadGraph junction repair', () => {
  it('joins roads that cross without a shared vertex', () => {
    const graph = new RoadGraph([road([[-100, 0], [100, 0]]), road([[0, -100], [0, 100]])]);
    expect(graph.countComponents()).toBe(1);
    searchFrom(graph, -100, 0);
    const to = createRoadSnap();
    graph.snap(0, 100, to);
    expect(graph.costTo(to)).toBeCloseTo(200);
  });

  it('joins a dangling T-junction end that stops short of the through road', () => {
    // Side street ends 2 m short of the main road; several T's on one long segment.
    const graph = new RoadGraph([
      road([[0, 0], [600, 0]]),
      road([[100, 2], [100, 100]]),
      road([[300, -2], [300, -100]]),
      road([[500, 2], [500, 100]]),
    ]);
    expect(graph.countComponents()).toBe(1);
    searchFrom(graph, 100, 100);
    const to = createRoadSnap();
    graph.snap(500, 100, to);
    // 98 + 2 connector + 400 along the main road + 2 + 98.
    expect(graph.costTo(to)).toBeCloseTo(600, 0);
  });

  it('does not join dead ends that are far from any road', () => {
    const graph = new RoadGraph([road([[0, 0], [100, 0]]), road([[0, 20], [100, 20]])]);
    expect(graph.countComponents()).toBe(2);
  });
});

describe('RoadGraph on the real Winnipeg map', () => {
  const map = JSON.parse(readFileSync(new URL('../../public/cities/winnipeg/map.json', import.meta.url), 'utf8')) as GameMap;
  const graph = new RoadGraph(map.roads);
  const route = new DeliveryRoute(map, 7);

  it('reaches every delivery house from spawn along the streets', () => {
    const [sx, sz] = map.meta.spawn;
    searchFrom(graph, sx, sz);
    const snap = createRoadSnap();
    for (const house of route.houses) {
      expect(graph.snap(house.target.x, house.target.z, snap)).toBe(true);
      expect(snap.distance).toBeLessThan(25);
      const cost = graph.costTo(snap);
      const straight = Math.hypot(house.target.x - sx, house.target.z - sz);
      expect(Number.isFinite(cost)).toBe(true);
      // Streets are a grid-ish network: never shorter than the crow flies,
      // never absurdly longer.
      expect(cost).toBeGreaterThan(straight - 30);
      expect(cost).toBeLessThan(straight * 2.2 + 100);
    }
  });

  it('writes contiguous paths whose length matches the search cost', () => {
    const [sx, sz] = map.meta.spawn;
    searchFrom(graph, sx, sz);
    const snap = createRoadSnap();
    const path = graph.createPath();
    for (const house of route.houses) {
      graph.snap(house.target.x, house.target.z, snap);
      expect(graph.writePath(snap, path)).toBe(true);
      expect(path.length).toBeCloseTo(graph.costTo(snap), 3);
      for (let i = 1; i < path.count; i++) {
        const step = Math.hypot(path.points[i * 2] - path.points[i * 2 - 2], path.points[i * 2 + 1] - path.points[i * 2 - 1]);
        expect(step).toBeLessThan(900); // longest OSM segment is ~850 m
      }
    }
  });
});
