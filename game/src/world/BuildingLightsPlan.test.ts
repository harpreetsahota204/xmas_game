import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { FacadeStyle } from '../render/ToonMaterials';
import {
  facadeHash,
  facadeLayout,
  facadeRuns,
  planBuildingLights,
  runCells,
  runPoint,
  strandBulbParams,
  strandPoint,
  type LightStrand,
} from './BuildingLightsPlan';
import { landmarkSuppressedBuildings } from './Landmarks';
import type { GameMap } from './MapData';
import { pointInPolygon, PolygonIndex } from './MapSpatial';

const map = JSON.parse(readFileSync('public/data/map.json', 'utf8')) as GameMap;

/** Wall quads of an extruded footprint, as WorldBuilder builds them: [ax, az, bx, bz] per quad. */
function extrudedWallQuads(footprint: [number, number][]): number[][] {
  const shape = new THREE.Shape();
  shape.moveTo(footprint[0][0], -footprint[0][1]);
  for (const [x, z] of footprint.slice(1)) shape.lineTo(x, -z);
  shape.closePath();
  const geometry = new THREE.ExtrudeGeometry(shape, { depth: 5, bevelEnabled: false, steps: 1 });
  geometry.rotateX(-Math.PI / 2);
  const position = geometry.attributes.position;
  const sides = geometry.groups.find((group) => group.materialIndex === 1);
  const quads: number[][] = [];
  if (!sides) return quads;
  for (let q = sides.start; q < sides.start + sides.count; q += 6) {
    quads.push([position.getX(q), position.getZ(q), position.getX(q + 1), position.getZ(q + 1)]);
  }
  return quads;
}

describe('facadeRuns', () => {
  it('walks the walls in the same order and direction as the extruded geometry', () => {
    // An L-shaped footprint (counter-clockwise on the ground) and a sample of real ones.
    const samples: [number, number][][] = [
      [[0, 0], [20, 0], [20, 10], [8, 10], [8, 24], [0, 24]],
      ...map.buildings.slice(0, 200).map((building) => building.footprint),
    ];
    for (const footprint of samples) {
      const quads = extrudedWallQuads(footprint);
      const runs = facadeRuns(footprint);
      const walked = runs.flatMap((run) => run.points.slice(0, -1).map((p, i) => [p[0], p[1], run.points[i + 1][0], run.points[i + 1][1]]));
      expect(walked.length).toBe(quads.length);
      // Same cyclic sequence of wall segments (runs start at a corner, quads at contour end).
      const start = quads.findIndex((quad) => Math.hypot(quad[0] - walked[0][0], quad[1] - walked[0][1]) < 1e-3 && Math.hypot(quad[2] - walked[0][2], quad[3] - walked[0][3]) < 1e-3);
      expect(start).toBeGreaterThanOrEqual(0);
      walked.forEach((segment, i) => {
        const quad = quads[(start + i) % quads.length];
        for (let k = 0; k < 4; k++) expect(segment[k]).toBeCloseTo(quad[k], 3);
      });
    }
  });

  it('gives every segment an outward normal and splits runs at real corners', () => {
    const square: [number, number][] = [[0, 0], [10, 0], [10, 10], [0, 10]];
    const runs = facadeRuns(square);
    expect(runs).toHaveLength(4);
    for (const run of runs) {
      expect(run.length).toBeCloseTo(10, 6);
      const [x, z] = runPoint(run, run.length / 2, 0.5);
      expect(pointInPolygon(x, z, square)).toBe(false);
      const [ix, iz] = runPoint(run, run.length / 2, -0.5);
      expect(pointInPolygon(ix, iz, square)).toBe(true);
    }
  });
});

describe('facade layout port', () => {
  it('hashes into [0, 1) deterministically', () => {
    for (let i = 0; i < 200; i++) {
      const value = facadeHash(i * 13.7, i % 9);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
      expect(facadeHash(i * 13.7, i % 9)).toBe(value);
    }
  });

  it('fits storeys under the cornice and a whole number of bays per wall', () => {
    const layout = facadeLayout(18, 0.37, FacadeStyle.Commercial);
    expect(layout.groundHeight).toBeGreaterThanOrEqual(3);
    expect(layout.upperFloors).toBeGreaterThanOrEqual(2);
    const top = layout.groundHeight + layout.upperFloors * layout.storey;
    expect(top).toBeCloseTo(18 - layout.corniceDepth - 0.3, 3);
    const cells = runCells(layout, 23);
    expect(cells.count).toBeGreaterThan(0);
    expect(cells.width * cells.count).toBeCloseTo(23, 3);
    expect(cells.windowHalfWidth).toBeGreaterThanOrEqual(0.45);
  });

  it('gives houses no shop floor and sheds no upper storeys', () => {
    expect(facadeLayout(7, 0.5, FacadeStyle.House).groundHeight).toBe(0);
    expect(facadeLayout(4, 0.5, FacadeStyle.Utility).upperFloors).toBe(0);
  });
});

describe('strand sampling', () => {
  const strand: LightStrand = {
    anchors: [[0, 5, 0], [2, 5, 0], [4, 5, 0]],
    sags: [0.3, 0.2],
    palette: 'classic',
    phase: 0,
    chase: false,
    size: 0.13,
    tipUp: false,
    pitch: 0.5,
  };

  it('hangs scallops below the chord with the full sag at mid-span', () => {
    const out: [number, number, number] = [0, 0, 0];
    expect(strandPoint(strand, 0, 0, out)[1]).toBeCloseTo(5, 6);
    expect(strandPoint(strand, 0, 0.5, out)[1]).toBeCloseTo(4.7, 6);
    expect(strandPoint(strand, 1, 1, out)[0]).toBeCloseTo(4, 6);
  });

  it('pitches bulbs evenly and never on a clip', () => {
    const params = strandBulbParams(strand);
    expect(params).toHaveLength(2);
    for (const ts of params) {
      expect(ts.length).toBe(4);
      for (const t of ts) {
        expect(t).toBeGreaterThan(0);
        expect(t).toBeLessThan(1);
      }
    }
  });
});

describe('planBuildingLights', () => {
  const skip = landmarkSuppressedBuildings(map);
  const plan = planBuildingLights(map, { skip });

  it('decorates a share of the city, not every building', () => {
    expect(plan.decoratedBuildings).toBeGreaterThan(200);
    expect(plan.decoratedBuildings).toBeLessThan(map.buildings.length * 0.6);
    expect(plan.strands.length).toBeGreaterThan(300);
    expect(plan.wreaths.length).toBeGreaterThan(300);
  });

  it('is deterministic', () => {
    const again = planBuildingLights(map, { skip });
    expect(again.strands.length).toBe(plan.strands.length);
    expect(again.wreaths.length).toBe(plan.wreaths.length);
    expect(again.wreaths[17]).toEqual(plan.wreaths[17]);
  });

  it('keeps everything outside building footprints, on plausible heights', () => {
    const footprints = new PolygonIndex(map.buildings.map((building) => building.footprint), 64, 0);
    for (const wreath of plan.wreaths) {
      // A point just in front of the wreath is in the open.
      expect(footprints.blocked(wreath.x + Math.sin(wreath.yaw) * 0.3, wreath.z + Math.cos(wreath.yaw) * 0.3, 0)).toBe(false);
      expect(wreath.y).toBeGreaterThan(wreath.radius);
      expect(wreath.radius).toBeGreaterThan(0.3);
      expect(wreath.radius).toBeLessThan(0.5);
    }
    for (const strand of plan.strands) {
      expect(strand.sags).toHaveLength(strand.anchors.length - 1);
      for (const [x, y, z] of strand.anchors) {
        expect(footprints.blocked(x, z, 0)).toBe(false);
        expect(y).toBeGreaterThan(2.5);
      }
    }
  });

  it('mixes string kinds: shopfront swags, rooflines, eaves and window outlines', () => {
    const pitches = new Set(plan.strands.map((strand) => strand.pitch));
    expect(pitches.size).toBeGreaterThanOrEqual(3);
    expect(plan.strands.some((strand) => strand.tipUp && strand.sags.every((sag) => sag === 0))).toBe(true);
    expect(plan.strands.some((strand) => strand.chase)).toBe(true);
    expect(new Set(plan.strands.map((strand) => strand.palette)).size).toBe(3);
  });

  it('never decorates skipped buildings', () => {
    const everything = new Set(map.buildings.map((_, i) => i));
    const none = planBuildingLights(map, { skip: everything });
    expect(none.strands).toHaveLength(0);
    expect(none.wreaths).toHaveLength(0);
  });
});
