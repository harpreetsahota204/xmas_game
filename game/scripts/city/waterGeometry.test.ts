/**
 * Unit tests for waterGeometry.mjs on bare points and node ids: joining
 * ways, and the clip-and-walk that closes water along the map edge in the
 * cases that are awkward to draw as an Overpass fixture (many crossings, a
 * bay that leaves the map and comes back, a shore that cuts a corner).
 * End-to-end water behaviour lives in mapPipeline.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { WaterGeometryError, clipWaterToRect, joinCoastline, signedArea, stitchRings } from './waterGeometry.mjs';

type Point = [number, number];

/** A 400 m map centred on the origin. */
const RECT = { minX: -200, minZ: -200, maxX: 200, maxZ: 200 };

/** The areas of the water polygons for some open coastline chains. */
const seaAreas = (...chains: Point[][]): number[] => clipWaterToRect([], chains, RECT).polygons.map((p) => signedArea(p));

describe('clipWaterToRect', () => {
  it('closes each inlet separately when a coastline crosses the edge six times', () => {
    // Heading east with the sea to the south, dipping out of the south edge
    // twice around two land strips.
    const chain: Point[] = [
      [-300, 0], [-150, 0], [-150, 300], [-100, 300], [-100, 0],
      [50, 0], [50, 300], [100, 300], [100, 0], [300, 0],
    ];
    expect(seaAreas(chain)).toEqual([50 * 200, 150 * 200, 100 * 200]);
  });

  it('joins pieces into one region across a bay that runs off the map', () => {
    const chain: Point[] = [[-300, 0], [-100, 0], [-100, -300], [100, -300], [100, 0], [300, 0]];
    expect(seaAreas(chain)).toEqual([400 * 200 + 200 * 200]);
  });

  it('handles a shore cutting a corner, from either side', () => {
    const cut: Point[] = [[0, -300], [300, 0]];
    expect(seaAreas(cut)).toEqual([400 * 400 - 5000]);
    expect(seaAreas([...cut].reverse())).toEqual([5000]);
  });

  it('always returns clockwise (water-inside) polygons', () => {
    const island: Point[] = [[-50, -50], [-50, 50], [50, 50], [50, -50]];
    const { polygons, islands } = clipWaterToRect([island], [], RECT);
    expect(polygons.every((p) => signedArea(p) > 0)).toBe(true);
    expect(islands).toEqual([island]);
  });

  it('throws a WaterGeometryError rather than guess on contradictory shores', () => {
    const lagoon: Point[] = [[-150, -150], [-100, -150], [-100, -100], [-150, -100]];
    const island: Point[] = [[50, 50], [50, 100], [100, 100], [100, 50]];
    expect(() => clipWaterToRect([lagoon, island], [], RECT)).toThrow(WaterGeometryError);
  });
});

describe('joining ways', () => {
  it('stitches multipolygon members in any order and direction', () => {
    const { rings, unclosed } = stitchRings([
      { id: 1, nodes: [1, 2, 3] },
      { id: 2, nodes: [1, 4] },
      { id: 3, nodes: [4, 3] },
    ]);
    expect(rings).toEqual([{ nodes: [1, 2, 3, 4, 1], wayIds: [1, 3, 2] }]);
    expect(unclosed).toBe(0);
    expect(stitchRings([{ id: 1, nodes: [1, 2, 3] }]).unclosed).toBe(1);
  });

  it('joins coastline ways head to tail only, since their direction means something', () => {
    expect(joinCoastline([{ id: 2, nodes: [2, 3] }, { id: 1, nodes: [1, 2] }])).toEqual({ closed: [], open: [[1, 2, 3]] });
    expect(joinCoastline([{ id: 1, nodes: [1, 2] }, { id: 2, nodes: [3, 2] }]).open).toHaveLength(2);
    expect(joinCoastline([{ id: 1, nodes: [1, 2, 3] }, { id: 2, nodes: [3, 4, 1] }]).closed).toEqual([[1, 2, 3, 4, 1]]);
  });
});
