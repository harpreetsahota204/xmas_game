import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CityPack } from './CityPack';
import { CityLoadError, loadCity, resolveCitySlug } from './loadCity';
import { mergeCityPacks } from './mergeCityPacks';

const base: CityPack = {
  schemaVersion: 1,
  slug: 'base',
  name: 'Base City',
  region: 'Base Region',
  spawn: { lat: 1, lon: 2, heading: 90 },
  sky: { aurora: true },
  landmarks: [{ name: 'Base Hall', model: 'base/hall', lat: 1, lon: 2 }],
  setPieces: [{ kind: 'rink', lat: 1, lon: 2 }],
  neonSigns: { auto: { text: 'BASE' }, placed: [{ text: 'A', lat: 1, lon: 2 }] },
  shopChains: [{ name: 'BASE MART' }],
};

describe('mergeCityPacks', () => {
  const child: CityPack = {
    schemaVersion: 1,
    slug: 'child',
    name: 'Child Town',
    region: 'Child Region',
    extends: 'base',
    sky: { aurora: false },
    landmarks: [{ name: 'Child Diner', model: 'glb:diner.glb', lat: 3, lon: 4 }],
    props: [{ model: 'kit/snowman', lat: 3, lon: 4 }],
    neonSigns: { placed: [{ text: 'B', lat: 3, lon: 4 }] },
    shopChains: [{ name: 'CHILD CO', motif: 'none' }],
  };
  const merged = mergeCityPacks(base, child);

  it('overrides scalars with the child', () => {
    expect(merged).toMatchObject({ slug: 'child', name: 'Child Town', region: 'Child Region', extends: 'base' });
    expect(merged.sky).toEqual({ aurora: false });
  });

  it('inherits what the child leaves out', () => {
    expect(merged.spawn).toEqual(base.spawn);
    expect(merged.setPieces).toEqual(base.setPieces);
    expect(merged.neonSigns?.auto).toEqual({ text: 'BASE' });
    // The map is the loader's call (see below); the merge never invents one.
    expect(merged.map).toBeUndefined();
  });

  it('appends lists, base entries first', () => {
    expect(merged.landmarks?.map((l) => l.name)).toEqual(['Base Hall', 'Child Diner']);
    expect(merged.props?.map((p) => p.model)).toEqual(['kit/snowman']);
    expect(merged.neonSigns?.placed?.map((s) => s.text)).toEqual(['A', 'B']);
    expect(merged.shopChains?.map((c) => c.name)).toEqual(['BASE MART', 'CHILD CO']);
  });

  it('lets the child replace the scattered neon word and the spawn', () => {
    const own = mergeCityPacks(base, { ...child, spawn: { lat: 5, lon: 6 }, neonSigns: { auto: { text: 'MINE', count: 2 } } });
    expect(own.spawn).toEqual({ lat: 5, lon: 6 });
    expect(own.neonSigns).toEqual({ auto: { text: 'MINE', count: 2 }, placed: [{ text: 'A', lat: 1, lon: 2 }] });
  });

  it('leaves lists neither pack has absent', () => {
    const bare = mergeCityPacks({ schemaVersion: 1, slug: 'a', name: 'A', region: 'R' }, { schemaVersion: 1, slug: 'b', name: 'B', region: 'R', extends: 'a' });
    expect(bare).toEqual({ schemaVersion: 1, slug: 'b', name: 'B', region: 'R', extends: 'a' });
  });
});

/** Serves `files` (paths under /game/) as fetch responses; anything else is a 404. */
function serve(files: Record<string, unknown>): string[] {
  const requested: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    requested.push(url);
    const path = url.replace(/^\/game\//, '');
    if (!(path in files)) return new Response('not found', { status: 404, statusText: 'Not Found' });
    return new Response(JSON.stringify(files[path]), { status: 200 });
  });
  return requested;
}

const winnipegMap = JSON.parse(readFileSync(new URL('../../public/cities/winnipeg/map.json', import.meta.url), 'utf8'));
const tinyMap = { meta: { ...winnipegMap.meta }, roads: [], buildings: [], water: [], parks: [] };
const pack = (fields: Record<string, unknown>) => ({ schemaVersion: 1, region: 'R', ...fields });

describe('loadCity', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('picks ?city= first, else the index default, under the base URL', async () => {
    const requested = serve({ 'cities/index.json': { default: 'winnipeg' } });
    expect(await resolveCitySlug('?city=st-johns', '/game/')).toBe('st-johns');
    expect(requested).toEqual([]);
    expect(await resolveCitySlug('', '/game/')).toBe('winnipeg');
    expect(requested).toEqual(['/game/cities/index.json']);
    await expect(resolveCitySlug('?city=../../etc', '/game/')).rejects.toBeInstanceOf(CityLoadError);
  });

  it('inherits the base map and models through extends, and reports a second level', async () => {
    const requested = serve({
      'cities/base/city.json': pack({ slug: 'base', name: 'Base', extends: 'granny', props: [{ model: 'glb:tree.glb', lat: 49.89, lon: -97.13 }] }),
      'cities/base/map.json': tinyMap,
      'cities/child/city.json': pack({
        slug: 'child',
        name: 'Child',
        extends: 'base',
        landmarks: [{ name: 'Diner', model: 'glb:diner.glb', lat: 49.89, lon: -97.13 }],
      }),
    });
    const city = await loadCity('?city=child', '/game/');
    expect(city.pack.name).toBe('Child');
    expect(city.pack.props).toHaveLength(1);
    expect(city.pack.landmarks).toHaveLength(1);
    expect(requested).toContain('/game/cities/base/map.json');
    expect(city.map.meta.originLat).toBe(tinyMap.meta.originLat);
    // Each pack's models resolve in its own folder.
    expect(city.modelUrls.get('glb:tree.glb')).toBe('/game/cities/base/models/tree.glb');
    expect(city.modelUrls.get('glb:diner.glb')).toBe('/game/cities/child/models/diner.glb');
    expect(city.problems.some((p) => p.includes('one level only'))).toBe(true);
  });

  it('uses the child map when the child names one', async () => {
    serve({
      'cities/base/city.json': pack({ slug: 'base', name: 'Base' }),
      'cities/child/city.json': pack({ slug: 'child', name: 'Child', extends: 'base', map: 'mine.json' }),
      'cities/child/mine.json': tinyMap,
    });
    const city = await loadCity('?city=child', '/game/');
    expect(city.pack.map).toBe('mine.json');
  });

  it('explains an unknown city, a broken pack and a missing map in words for the loading screen', async () => {
    serve({
      'cities/broken/city.json': { slug: 'broken' },
      'cities/nomap/city.json': pack({ slug: 'nomap', name: 'No Map' }),
    });
    await expect(loadCity('?city=nowhere', '/game/')).rejects.toThrow('No city pack called "nowhere"');
    await expect(loadCity('?city=broken', '/game/')).rejects.toThrow('cities/broken/city.json can\'t be used');
    await expect(loadCity('?city=nomap', '/game/')).rejects.toThrow("Couldn't load the map for No Map");
  });
});
