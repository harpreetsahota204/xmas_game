/**
 * Unit tests for the map pipeline (mapPipeline.mjs).
 *
 * Two kinds of check:
 * - Parity: rebuilt from the committed Winnipeg dump (map/data/), the
 *   pipeline must reproduce the shipped Winnipeg map.json byte for byte.
 *   This is what proves the Node port matches the Python original.
 * - Behaviour: a tiny hand-built Overpass fixture exercises each rule
 *   (road allowlist, link widths, names, height chain, slivers, areas,
 *   spawn choice, lake relations, the sea from coastlines) where a failure
 *   points straight at the broken rule.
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
    // The dump predates the relation and coastline query: no extra water.
    expect([stats.relationWaterAreas, stats.seaAreas, stats.warnings]).toEqual([0, 0, []]);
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

// ---------------------------------------------------------------------------
// Lakes from relations and the sea from the coastline
// ---------------------------------------------------------------------------
//
// The fixture map is the 400 m square BBOX, so its edges are x, z = +-200.
// Coastlines keep the land on their left: one heading east (+x) has the
// sea to its south (+z).

/** Unsigned area of an output ring, in m^2. */
function area(points: [number, number][]): number {
  let total = 0;
  points.forEach(([x1, z1], i) => {
    const [x2, z2] = points[(i + 1) % points.length];
    total += x1 * z2 - x2 * z1;
  });
  return Math.abs(total) / 2;
}

/** Builds a dump drawn by `draw` and returns its map and stats. */
function buildWater(draw: (dump: FixtureDump) => void) {
  const dump = new FixtureDump();
  draw(dump);
  return buildGameMap(dump, { bbox: BBOX });
}

describe('water from multipolygon relations', () => {
  it('stitches split and reversed outer members, and reports the island it cannot cut out', () => {
    const { map, stats } = buildWater((dump) => {
      const [nw, ne, se, sw] = dump.nodes([[-100, -100], [100, -100], [100, 100], [-100, 100]]);
      const top = dump.wayRefs({}, [nw, ne, se]);
      const bottomReversed = dump.wayRefs({}, [sw, se]);
      const west = dump.wayRefs({}, [sw, nw]);
      const island = dump.square({}, -20, -20, 40);
      dump.relation({ type: 'multipolygon', natural: 'water' }, [['outer', top], ['outer', west], ['inner', island], ['', bottomReversed]]);
    });
    expect(map.water).toHaveLength(1);
    expect(area(map.water[0].points)).toBe(40000);
    expect(stats.relationWaterAreas).toBe(1);
    expect(stats.warnings.join(' ')).toMatch(/1 island\(s\) inside lakes or the sea are drawn as water/);
  });

  it('clips a lake to the map, and fills the map when it lies inside one', () => {
    const overEdge = buildWater((dump) => {
      const lake = dump.square({}, -100, -100, 500);
      dump.relation({ type: 'multipolygon', water: 'lake' }, [['outer', lake]]);
    });
    expect(overEdge.map.water.map((w) => area(w.points))).toEqual([300 * 300]);
    const surrounding = buildWater((dump) => {
      const lake = dump.square({}, -1000, -1000, 2000);
      dump.relation({ type: 'multipolygon', waterway: 'riverbank' }, [['outer', lake]]);
    });
    expect(surrounding.map.water.map((w) => area(w.points))).toEqual([400 * 400]);
  });

  it('cuts out an island that crosses the map edge, and keeps a map on an island dry', () => {
    const crossing = buildWater((dump) => {
      const lake = dump.square({}, -1000, -1000, 2000);
      const island = dump.way({}, [[0, -100], [500, -100], [500, 100], [0, 100]], true);
      dump.relation({ type: 'multipolygon', natural: 'water' }, [['outer', lake], ['inner', island]]);
    });
    expect(crossing.map.water.map((w) => area(w.points))).toEqual([400 * 400 - 200 * 200]);
    expect(crossing.stats.warnings).toEqual([]);
    const onIsland = buildWater((dump) => {
      const lake = dump.square({}, -1000, -1000, 2000);
      const island = dump.square({}, -500, -500, 1000);
      dump.relation({ type: 'multipolygon', natural: 'water' }, [['outer', lake], ['inner', island]]);
    });
    expect(onIsland.map.water).toEqual([]);
  });

  it('skips non-water relations and does not draw a tagged water way twice', () => {
    const { map } = buildWater((dump) => {
      const pond = dump.square({ natural: 'water' }, 0, 0, 50);
      dump.relation({ type: 'multipolygon', natural: 'water' }, [['outer', pond]]);
      const wood = dump.square({}, -150, -150, 50);
      dump.relation({ type: 'multipolygon', natural: 'wood' }, [['outer', wood]]);
    });
    expect(map.water).toHaveLength(1);
  });
});

describe('the sea from coastline ways', () => {
  it('fills the water side of a coastline crossing the map once, joining its split ways', () => {
    const { map, stats } = buildWater((dump) => {
      const [west, middle, east] = dump.nodes([[-300, 50], [0, 50], [300, 50]]);
      // Out of order in the file, so the chain must grow backwards too.
      dump.wayRefs({ natural: 'coastline' }, [middle, east]);
      dump.wayRefs({ natural: 'coastline' }, [west, middle]);
    });
    expect(map.water.map((w) => w.points)).toEqual([[[-200, 50], [200, 50], [200, 200], [-200, 200]]]);
    expect([stats.seaAreas, stats.warnings]).toEqual([1, []]);
    // Drawn the other way, the land is to the south and the sea to the north.
    const flipped = buildWater((dump) => dump.way({ natural: 'coastline' }, [[300, 50], [-300, 50]]));
    expect(flipped.map.water.map((w) => area(w.points))).toEqual([400 * 250]);
  });

  it('builds one sea polygon per side of a peninsula that crosses the map edge twice', () => {
    const { map } = buildWater((dump) =>
      dump.way({ natural: 'coastline' }, [[-300, -100], [-100, -100], [-100, 300], [100, 300], [100, -100], [300, -100]]),
    );
    expect(map.water.map((w) => w.points)).toEqual([
      [[-200, -100], [-100, -100], [-100, 200], [-200, 200]],
      [[100, 200], [100, -100], [200, -100], [200, 200]],
    ]);
  });

  it('leaves an island in the sea as water and says so', () => {
    const { map, stats } = buildWater((dump) => {
      dump.way({ natural: 'coastline' }, [[-300, 50], [300, 50]]);
      // Land on the left: anticlockwise on a north-up map.
      dump.way({ natural: 'coastline' }, [[-50, 100], [-50, 150], [50, 150], [50, 100]], true);
    });
    expect(map.water.map((w) => area(w.points))).toEqual([400 * 150]);
    expect(stats.warnings.join(' ')).toMatch(/1 island\(s\)/);
    // A 5 m rock is not worth a warning.
    const rock = buildWater((dump) => {
      dump.way({ natural: 'coastline' }, [[-300, 50], [300, 50]]);
      dump.way({ natural: 'coastline' }, [[0, 100], [0, 105], [5, 105], [5, 100]], true);
    });
    expect([rock.map.water.length, rock.stats.warnings]).toEqual([1, []]);
  });

  it('fills the whole map when its only coastline is an island inside it', () => {
    const { map, stats } = buildWater((dump) =>
      dump.way({ natural: 'coastline' }, [[-50, -50], [-50, 50], [50, 50], [50, -50]], true),
    );
    expect(map.water.map((w) => w.points)).toEqual([[[-200, -200], [200, -200], [200, 200], [-200, 200]]]);
    expect(stats.seaAreas).toBe(1);
  });

  it('draws a closed water-inside coastline ring as it is, and no sea without a coastline', () => {
    const lagoon = buildWater((dump) => dump.way({ natural: 'coastline' }, [[-50, -50], [50, -50], [50, 50], [-50, 50]], true));
    expect(lagoon.map.water.map((w) => area(w.points))).toEqual([100 * 100]);
    expect(buildWater((dump) => dump.way({ highway: 'residential' }, [[-50, 0], [50, 0]])).map.water).toEqual([]);
  });

  it('skips the sea with a warning, never a crash, on broken coastline data', () => {
    const cases: [string, (dump: FixtureDump) => void, RegExp][] = [
      ['stops inside the map', (d) => d.way({ natural: 'coastline' }, [[-300, 50], [0, 50]]), /stops inside the map/],
      [
        'two shores disagree',
        (d) => {
          d.way({ natural: 'coastline' }, [[-300, -50], [300, -50]]);
          d.way({ natural: 'coastline' }, [[-300, 50], [300, 50]]);
        },
        /opposite sides/,
      ],
      ['a node is missing', (d) => d.wayRefs({ natural: 'coastline' }, [d.node(-300, 0), 999999, d.node(300, 0)]), /missing/],
    ];
    for (const [, draw, message] of cases) {
      const { map, stats } = buildWater(draw);
      expect(map.water).toEqual([]);
      expect(stats.warnings.join(' ')).toMatch(message);
    }
    // Too short to mean anything: ignored quietly.
    const stub = buildWater((d) => {
      d.wayRefs({ natural: 'coastline' }, []);
      d.wayRefs({ natural: 'coastline' }, [d.node(0, 0)]);
    });
    expect([stub.map.water, stub.stats.warnings]).toEqual([[], []]);
  });

  it('leaves out a lake whose outline has a gap, with a warning', () => {
    const { map, stats } = buildWater((dump) => {
      const [a, b, c] = dump.nodes([[-100, -100], [100, -100], [100, 100]]);
      const open = dump.wayRefs({}, [a, b, c]);
      dump.relation({ type: 'multipolygon', natural: 'water' }, [['outer', open], ['outer', 424242]]);
    });
    expect(map.water).toEqual([]);
    expect(stats.warnings.join(' ')).toMatch(/do not join into a closed ring/);
  });

  it('is deterministic', () => {
    const draw = (dump: FixtureDump) => {
      dump.way({ natural: 'coastline' }, [[-300, -100], [-100, -100], [-100, 300], [100, 300], [100, -100], [300, -100]]);
      const lake = dump.square({}, -150, -180, 60);
      dump.relation({ type: 'multipolygon', natural: 'water' }, [['outer', lake]]);
    };
    expect(serializeGameMap(buildWater(draw).map)).toBe(serializeGameMap(buildWater(draw).map));
  });
});
