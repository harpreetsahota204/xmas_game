import { describe, expect, it } from 'vitest';
import type { CityPack } from './CityPack';
import { layoutCity } from './CityLayout';
import { unprojectLocal } from './geo';
import { loadPackFromDisk } from './testing';

const { pack: winnipeg, map, layout } = loadPackFromDisk('winnipeg');
const at = (x: number, z: number) => unprojectLocal(map.meta, x, z);
const bare: CityPack = { schemaVersion: 1, slug: 'test', name: 'Test', region: 'R' };
const outside = { lat: map.meta.north + 0.01, lon: map.meta.east + 0.01 };

describe('layoutCity on the Winnipeg pack', () => {
  it('places every landmark and set piece with no warnings', () => {
    expect(layout.warnings).toEqual([]);
    expect(layout.landmarks).toHaveLength(15);
    expect(layout.setPieces.map((piece) => piece.kind)).toEqual(['christmas-market', 'rink', 'santa-stable', 'ice-fishing']);
    expect(layout.aurora).toBe(true);
  });

  it('snaps the pack spawn back onto the pipeline spawn vertex exactly', () => {
    expect(layout.map.meta.spawn).toEqual([-390, -592.4]);
    expect(layout.map.meta.spawnHeading).toBe(0.4971);
  });

  it('puts the set pieces back where the engine used to hard-code them', () => {
    const piece = (kind: string) => layout.setPieces.find((p) => p.kind === kind)!;
    for (const [kind, x, z] of [['christmas-market', -363, -599], ['rink', 340, 640], ['ice-fishing', 330, 890]] as const) {
      expect(piece(kind).x).toBeCloseTo(x, 6);
      expect(piece(kind).z).toBeCloseTo(z, 6);
    }
    expect(piece('christmas-market').yaw).toBeNull();
  });

  it('keeps infill homes off every set piece that needs room, and off landmark grounds', () => {
    expect(layout.homeKeepOuts).toHaveLength(3 + 15);
    expect(layout.homeKeepOuts.map(([, , radius]) => radius).sort((a, b) => a - b).slice(0, 3)).toEqual([25, 30, 75]);
  });

  it('carries the neon word and Academy Optical through', () => {
    expect(layout.neon).toEqual({ autoText: 'HUMBUG', autoCount: undefined, placed: [] });
    expect(layout.shopChains).toEqual([
      { name: 'ACADEMY OPTICAL', tagline: 'EYES EXAMINED  ·  GLASSES FITTED', motif: 'spectacles', autoCount: 12, minSpacing: 200, placed: [] },
    ]);
  });
});

describe('layoutCity with odd packs', () => {
  it('skips (with a warning) anything outside the map instead of crashing', () => {
    const odd = layoutCity(
      {
        ...bare,
        spawn: { ...outside, heading: 0 },
        landmarks: [{ name: 'Far Hall', model: 'winnipeg/cmhr', ...outside }],
        props: [{ model: 'kit/snowman', ...outside }],
        setPieces: [{ kind: 'rink', ...outside }],
        neonSigns: { placed: [{ text: 'FAR', ...outside }] },
        shopChains: [{ name: 'FAR MART', placed: [outside] }],
      },
      map,
    );
    expect(odd.warnings).toHaveLength(6);
    expect(odd.warnings.every((w) => w.includes('outside the map'))).toBe(true);
    expect(odd.landmarks).toEqual([]);
    expect(odd.props).toEqual([]);
    expect(odd.setPieces).toEqual([]);
    expect(odd.neon.placed).toEqual([]);
    expect(odd.shopChains[0].placed).toEqual([]);
    // Spawn falls back to the map's own.
    expect(odd.map.meta.spawn).toEqual(map.meta.spawn);
  });

  it('skips unknown models and code landmarks used as props', () => {
    const odd = layoutCity(
      {
        ...bare,
        landmarks: [{ name: 'Ghost', model: 'atlantis/palace', ...at(0, 0) }],
        props: [{ model: 'kit/unicorn', ...at(0, 0) }, { model: 'winnipeg/cmhr', ...at(0, 0) }, { model: 'kit/snowman', ...at(5, 5), scale: 2, heading: 90 }],
      },
      map,
    );
    expect(odd.warnings).toHaveLength(3);
    expect(odd.props).toHaveLength(1);
    expect(odd.props[0]).toMatchObject({ model: 'kit/snowman', scale: 2, ref: { kind: 'kit', id: 'snowman' } });
    expect(odd.props[0].x).toBeCloseTo(5, 6);
  });

  it('reuses a Winnipeg landmark anywhere, replacing the building under it', () => {
    const lot = map.buildings.findIndex((b) => b.height > 10 && b.footprint.length >= 4 && !layout.suppressed.has(map.buildings.indexOf(b)));
    const [cx, cz] = map.buildings[lot].footprint.reduce(([sx, sz], [x, z], _i, all) => [sx + x / all.length, sz + z / all.length], [0, 0]);
    const reused = layoutCity({ ...bare, landmarks: [{ name: 'Second Tower', model: 'winnipeg/union-bank-tower', ...at(cx, cz), heading: 45, scale: 0.5 }] }, map);
    expect(reused.warnings).toEqual([]);
    expect(reused.landmarks[0].scale).toBe(0.5);
    expect(reused.suppressed.has(lot)).toBe(true);
  });

  it('defaults: aurora on, no neon, a chain with neither auto nor placed scatters 12', () => {
    const plain = layoutCity({ ...bare, shopChains: [{ name: 'PLAIN' }, { name: 'PINNED', placed: [at(0, 0)] }] }, map);
    expect(plain.aurora).toBe(true);
    expect(plain.neon.autoText).toBeNull();
    expect(plain.shopChains.map((c) => [c.autoCount, c.motif, c.tagline])).toEqual([[12, 'none', ''], [0, 'none', '']]);
    expect(layoutCity({ ...bare, sky: { aurora: false } }, map).aurora).toBe(false);
  });

  it('faces a pinned neon sign along its heading', () => {
    const signs = layoutCity({ ...bare, neonSigns: { placed: [{ text: 'E', ...at(0, 0), heading: 90 }, { text: 'N', ...at(0, 0) }] } }, map).neon.placed;
    expect(signs[0].normal![0]).toBeCloseTo(1, 12);
    expect(signs[0].normal![1]).toBeCloseTo(0, 12);
    expect(signs[1].normal).toBeNull();
  });

  it('snaps a spawn near a road onto it, faces it along the road, and warns about one far from roads', () => {
    const [sx, sz] = map.meta.spawn;
    const near = layoutCity({ ...bare, spawn: at(sx + 3, sz - 2) }, map);
    expect(near.warnings).toEqual([]);
    expect(near.map.meta.spawn).toEqual([sx, sz]);
    expect(Number.isFinite(near.map.meta.spawnHeading)).toBe(true);
    // Find a spot at least 40 m from every road vertex.
    const vertices = map.roads.flatMap((road) => road.points);
    let far: [number, number] | null = null;
    for (let x = -1000; x <= 1000 && !far; x += 50) {
      for (let z = -1000; z <= 1000 && !far; z += 50) {
        if (vertices.every(([vx, vz]) => Math.hypot(vx - x, vz - z) > 40)) far = [x, z];
      }
    }
    expect(far).not.toBeNull();
    const off = layoutCity({ ...bare, spawn: at(far![0], far![1]) }, map);
    expect(off.warnings[0]).toContain('from the nearest road');
    expect(off.map.meta.spawn[0]).toBeCloseTo(far![0], 6);
  });

  it('leaves the input map alone', () => {
    const before = JSON.stringify(map.meta);
    layoutCity({ ...winnipeg, spawn: at(0, 0) }, map);
    expect(JSON.stringify(map.meta)).toBe(before);
  });
});
