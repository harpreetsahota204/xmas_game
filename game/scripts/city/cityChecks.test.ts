/**
 * Unit tests for cityChecks.ts, the static half of `npm run check-city`:
 * the shipped Winnipeg pack, and small fixture packs written to a temporary
 * cities folder (one map with a single east-west street through the origin).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GameMap } from '../../src/world/MapData';
import { GLB_WARN_BYTES, localPoint, runStaticChecks, type CheckItem } from './cityChecks';

const SHIPPED = fileURLToPath(new URL('../../public/cities/', import.meta.url));
/** Fixture origin; the map spans about ±220 m north-south and ±215 m east-west. */
const LAT = 50;
const LON = -97;

let dir: string;

/** A small map: one street along z = 0 (latitude 50) with a vertex every 20 m (the spawn snaps to vertices), no buildings. */
function fixtureMap(buildings = 0): GameMap {
  return {
    meta: { originLat: LAT, originLon: LON, south: LAT - 0.002, north: LAT + 0.002, west: LON - 0.003, east: LON + 0.003, spawn: [0, 0], spawnHeading: Math.PI / 2, attribution: 'test' },
    roads: [{ class: 'residential', width: 8, name: 'Main Street', points: Array.from({ length: 21 }, (_, i): [number, number] => [-200 + i * 20, 0]) }],
    buildings: Array.from({ length: buildings }, () => ({ height: 8, type: 'yes', footprint: [[150, 100], [151, 100], [151, 101], [150, 101]] as [number, number][] })),
    water: [],
    parks: [],
  };
}

/** Writes a pack folder: city.json (object or raw text) and, optionally, map.json. */
function writePack(slug: string, city: object | string, map: GameMap | null = fixtureMap()): void {
  mkdirSync(join(dir, slug), { recursive: true });
  writeFileSync(join(dir, slug, 'city.json'), typeof city === 'string' ? city : JSON.stringify(city));
  if (map) writeFileSync(join(dir, slug, 'map.json'), JSON.stringify(map));
}

/** A minimal valid pack. */
const pack = (slug: string, extra: object = {}) => ({ schemaVersion: 1, slug, name: 'Testville', region: 'Nowhere', ...extra });

/** Runs the checks on the fixture folder. */
const check = (slug: string) => runStaticChecks(dir, slug, 'cities');

/** The items of one status. */
const only = (items: CheckItem[], status: CheckItem['status']) => items.filter((item) => item.status === status);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'check-city-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the shipped Winnipeg pack', () => {
  it('passes every static check and resolves its landmarks', async () => {
    const result = await runStaticChecks(SHIPPED, 'winnipeg');
    expect(only(result.items, 'fail')).toEqual([]);
    expect(only(result.items, 'warn')).toEqual([]);
    expect(result.city?.layout.landmarks.map((landmark) => landmark.name)).toContain('Union Bank Tower');
  });
});

describe('runStaticChecks on fixtures', () => {
  it('passes a minimal pack and snaps its spawn', async () => {
    writePack('testville', pack('testville', { spawn: { lat: LAT + 0.0001, lon: LON } }));
    const { items, city } = await check('testville');
    expect(only(items, 'fail')).toEqual([]);
    expect(items.find((item) => item.check === 'spawn')?.message).toBe('The spawn snaps to a road 11 m away.');
    expect(city?.layout.map.meta.spawn).toEqual([0, 0]);
  });

  it('names the packs that do exist when the folder is missing', async () => {
    writePack('testville', pack('testville'));
    const { items } = await check('testvile');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ status: 'fail', check: 'folder' });
    expect(items[0].fix).toContain('packs here: testville');
  });

  it('reports broken JSON and a missing map', async () => {
    writePack('broken', '{ "slug": "broken", }');
    expect((await check('broken')).items.at(-1)).toMatchObject({ status: 'fail', check: 'city-json' });
    writePack('nomap', pack('nomap'), null);
    const last = (await check('nomap')).items.at(-1);
    expect(last).toMatchObject({ status: 'fail', check: 'map' });
    expect(last?.fix).toContain('npm run new-city');
  });

  it('reports a bad field and an off-map landmark in a pack that extends another', async () => {
    writePack('base', pack('base', { landmarks: [{ name: 'Old Tower', model: 'winnipeg/union-bank-tower', lat: LAT, lon: LON }] }));
    writePack(
      'remix',
      pack('remix', {
        extends: 'base',
        landmarkz: [],
        landmarks: [
          { name: 'Far Away', model: 'winnipeg/cmhr', lat: LAT + 0.05, lon: LON },
          { name: 'Huge Tree', model: 'kit/xmas-tree', lat: LAT, lon: LON, scale: 50 },
        ],
      }),
      null,
    );
    const { items, city, bootEchoes } = await check('remix');
    const fails = only(items, 'fail');
    expect(fails.map((item) => item.check)).toEqual(['fields', 'fields', 'bounds']);
    expect(fails[0].message).toContain('unknown field "landmarkz"');
    expect(fails[1].message).toContain('"scale" must be a number from 0.05 to 20');
    expect(fails[2].message).toBe('Landmark "Far Away" at 50.05, -97 is about 5.3 km north of the map\'s edge, so the game skips it.');
    expect(fails[2].fix).toContain("This pack plays on base's map");
    // Inherited from the base, map included.
    expect(city?.layout.landmarks.map((landmark) => landmark.name)).toEqual(['Old Tower']);
    expect(bootEchoes).toContain('[city remix] cities/remix/city.json: unknown field "landmarkz" (ignored; check the spelling against CityPack.ts)');
  });

  it('fails an extends that names no pack', async () => {
    writePack('remix', pack('remix', { extends: 'nowhere' }), null);
    expect((await check('remix')).items.at(-1)).toMatchObject({ status: 'fail', check: 'extends' });
  });

  it('fails unknown models and an off-road spawn', async () => {
    writePack('testville', pack('testville', { spawn: { lat: LAT + 0.001, lon: LON }, landmarks: [{ name: 'Mystery', model: 'winnipeg/not-a-thing', lat: LAT, lon: LON }] }));
    const fails = only((await check('testville')).items, 'fail');
    expect(fails.map((item) => item.check)).toEqual(['models', 'spawn']);
    expect(fails[0].message).toBe('Landmark "Mystery": unknown model "winnipeg/not-a-thing", so the game skips it.');
    expect(fails[1].message).toContain('111 m from the nearest road');
  });

  it('checks that each .glb exists, is a .glb, and is light', async () => {
    const glb = (file: string) => ({ name: file, model: `glb:${file}`, lat: LAT, lon: LON });
    writePack('testville', pack('testville', { landmarks: [glb('ok.glb'), glb('fake.glb'), glb('big.glb'), glb('gone.glb')] }));
    mkdirSync(join(dir, 'testville', 'models'));
    writeFileSync(join(dir, 'testville', 'models', 'ok.glb'), Buffer.from('glTF\x02\x00\x00\x00'));
    writeFileSync(join(dir, 'testville', 'models', 'fake.glb'), '{"asset":{}}');
    writeFileSync(join(dir, 'testville', 'models', 'big.glb'), Buffer.concat([Buffer.from('glTF'), Buffer.alloc(GLB_WARN_BYTES)]));
    const { items, bootEchoes } = await check('testville');
    const glbs = items.filter((item) => item.check === 'glb').map((item) => [item.status, item.message.split(' ')[0]]);
    expect(glbs).toEqual([
      ['pass', 'cities/testville/models/ok.glb'],
      ['fail', 'cities/testville/models/fake.glb'],
      ['warn', 'cities/testville/models/big.glb'],
      ['fail', 'glb:gone.glb'],
    ]);
    expect(bootEchoes).toContain("[city] couldn't load glb:gone.glb (");
  });

  it('warns about a map heavier than the budget', async () => {
    writePack('testville', pack('testville'), fixtureMap(5300));
    expect((await check('testville')).items.find((item) => item.check === 'map-size')?.status).toBe('warn');
  });
});

describe('localPoint', () => {
  it('projects points on the map and refuses the rest', () => {
    const map = fixtureMap();
    expect(localPoint(map, { lat: LAT, lon: LON })).toEqual([0, -0]);
    expect(localPoint(map, { lat: LAT + 1, lon: LON })).toBeNull();
  });
});
