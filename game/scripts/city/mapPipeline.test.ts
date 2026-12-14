/**
 * Unit tests for the map pipeline (mapPipeline.mjs).
 *
 * Two kinds of check:
 * - Parity: rebuilt from the committed Winnipeg dump (map/data/), the
 *   pipeline must reproduce the shipped Winnipeg map.json byte for byte.
 *   This is what proves the Node port matches the Python original.
 * - Behaviour: a tiny hand-built Overpass fixture exercises each rule
 *   (road allowlist, link widths, names, height chain, slivers, areas,
 *   spawn choice) where a failure points straight at the broken rule.
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { GameMap } from '../../src/world/MapData';
import { buildGameMap, serializeGameMap, stableHeightVariation } from './mapPipeline.mjs';
import { BBOX, FixtureDump, ORIGIN, SCALE, standardFixture } from './testFixture';

/** Repo-relative path to an absolute one. */
const repoPath = (relative: string): string => fileURLToPath(new URL(`../../../${relative}`, import.meta.url));

/**
 * Winnipeg's build inputs: the committed dump and bbox, the Old Market
 * Square spawn anchor and the Red River rebuild the Python script hard-coded.
 */
const WINNIPEG = {
  raw: repoPath('map/data/slice_overpass_raw.json'),
  bbox: { south: 49.883, west: -97.148, north: 49.905, east: -97.118 },
  spawnAnchor: { lat: 49.8994, lon: -97.1382 },
  rivers: ['Red River'],
};

/**
 * The shipped Winnipeg map: its city-pack home, or the pre-city-pack path
 * on branches where the pack has not moved yet.
 */
function shippedWinnipegMap(): string {
  const candidates = ['game/public/cities/winnipeg/map.json', 'game/public/data/map.json'].map(repoPath);
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error(`No shipped Winnipeg map.json at ${candidates.join(' or ')}`);
  return readFileSync(found, 'utf8');
}

describe('Winnipeg parity with the Python pipeline', () => {
  it('rebuilds the shipped map.json byte for byte', () => {
    const dump = JSON.parse(readFileSync(WINNIPEG.raw, 'utf8'));
    const { bbox, spawnAnchor, rivers } = WINNIPEG;
    const { map, stats } = buildGameMap(dump, { bbox, spawnAnchor, rivers });
    const built = serializeGameMap(map);
    const shipped = shippedWinnipegMap();
    // Compare lengths and the first differing offset before the full
    // string, so a regression reports something readable.
    const firstDiff = [...built].findIndex((ch, i) => ch !== shipped[i]);
    expect({ length: built.length, firstDiff }).toEqual({ length: shipped.length, firstDiff: -1 });
    expect(built === shipped).toBe(true);
    expect(stats.buildingsDropped).toBe(10);
    // The Assiniboine's banks are mapped, so nothing is flagged as dry.
    expect(stats.unbuiltRivers).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Fixture (see testFixture.ts)
// ---------------------------------------------------------------------------

/** Builds the fixture map and returns it with its stats. */
function buildFixture(extra?: (dump: FixtureDump) => void) {
  const dump = standardFixture();
  extra?.(dump);
  return buildGameMap(dump, { bbox: BBOX });
}

describe('buildGameMap on a fixture', () => {
  const { map, stats } = buildFixture();

  it('keeps only drivable classes, narrows links and prefers English names', () => {
    expect(map.roads.map((r) => [r.class, r.width, r.name])).toEqual([
      ['residential', 6.5, ''],
      ['primary', 10.0, 'Main Street'],
      ['primary_link', 8.5, ''],
    ]);
    // The straight primary's middle vertex is simplified away.
    expect(map.roads[1].points).toEqual([[-100, -60], [100, -60]]);
  });

  it('resolves heights by tag, levels, type, hash, and clamps them', () => {
    const heights = map.buildings.map((b) => [b.type, b.height]);
    expect(heights).toEqual([
      ['office', 19.9],
      ['apartments', 7.8],
      ['house', 4.5],
      ['yes', 10 + stableHeightVariation(9001)],
      ['tower', 60.0],
    ]);
    expect(stats.buildingsDropped).toBe(1);
    // Rings are written open: the closing vertex is not repeated.
    expect(map.buildings[0].footprint).toHaveLength(4);
  });

  it('keeps water and allowlisted parks only', () => {
    expect(map.water).toHaveLength(1);
    expect(map.parks).toHaveLength(1);
  });

  it('spawns on the nearest named street, facing along it', () => {
    // The unnamed street is closer to the centre, but a named one wins; its
    // two ends tie on distance, and the first vertex in road order wins.
    expect(map.meta.spawn).toEqual([-100, -60]);
    expect(map.meta.spawnHeading).toBe(1.5708); // due east, in radians
    expect(stats.spawnHeadingDeg).toBeCloseTo(90, 3);
    expect(stats.spawnLatLon.lat).toBeCloseTo(ORIGIN.lat + 60 / SCALE.lat, 6);
  });

  it('falls back to any road when no street is named', () => {
    const dump = new FixtureDump();
    dump.way({ highway: 'residential' }, [[-50, 10], [50, 10]]);
    const { map: unnamed } = buildGameMap(dump, { bbox: BBOX });
    expect(unnamed.meta.spawn).toEqual([-50, 10]);
  });

  it('flags rivers mapped only as a centre line, and rebuilds them on request', () => {
    const withRiver = (dump: FixtureDump) => dump.way({ waterway: 'river', name: 'Test River' }, [[-300, 150], [-100, 150], [100, 150], [300, 150]]);
    expect(buildFixture(withRiver).stats.unbuiltRivers).toEqual(['Test River']);
    const dump = new FixtureDump();
    withRiver(dump);
    const rebuilt = buildGameMap(dump, { bbox: BBOX, rivers: ['Test River'] });
    expect(rebuilt.map.water).toHaveLength(1);
    expect(rebuilt.stats.unbuiltRivers).toEqual([]);
  });

  it('is deterministic and matches the GameMap shape the game loads', () => {
    const again = buildFixture().map;
    expect(serializeGameMap(again)).toBe(serializeGameMap(map));
    const parsed = JSON.parse(serializeGameMap(map)) as GameMap;
    expect(Object.keys(parsed)).toEqual(['meta', 'roads', 'buildings', 'water', 'parks']);
    expect(parsed.meta.originLat).toBe(50);
    expect(serializeGameMap(map).endsWith('}\n')).toBe(true);
  });
});
