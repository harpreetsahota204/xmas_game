/**
 * End-to-end tests of `npm run new-city` (runNewCity) against a temporary
 * repo folder: offline builds from --from-raw, the download cache, the
 * starter city.json rules, and failure exits. Overpass is faked, so these
 * never touch the network or the real game/public/cities.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameMap } from '../../src/world/MapData';
import { runNewCity } from './new-city.mjs';
import { FixtureDump, ORIGIN, standardFixture } from './testFixture';

let root: string;
let output: string[];

/** Runs the command in the temp repo, capturing all output. */
function run(argv: string[], fetchImpl?: typeof fetch): Promise<number> {
  output = [];
  const capture = (line: string) => output.push(line);
  return runNewCity(argv, { repoRoot: root, cwd: root, env: {}, out: capture, err: capture, fetchImpl });
}

const ARGS = ['--slug', 'testville', '--name', 'Testville', '--region', 'Nowhere, Earth', '--center', `${ORIGIN.lat},${ORIGIN.lon}`, '--size', '400'];
const packDir = () => join(root, 'game', 'public', 'cities', 'testville');
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'new-city-'));
  writeFileSync(join(root, 'raw.json'), JSON.stringify(standardFixture()));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('new-city', () => {
  it('builds a pack offline from --from-raw', async () => {
    expect(await run([...ARGS, '--from-raw', 'raw.json'])).toBe(0);
    const map = readJson(join(packDir(), 'map.json')) as GameMap;
    expect(map.roads).toHaveLength(3);
    expect(map.meta.spawn).toEqual([-100, -60]);
    const city = readJson(join(packDir(), 'city.json'));
    expect(city).toMatchObject({ schemaVersion: 1, slug: 'testville', name: 'Testville', landmarks: [] });
    const text = output.join('\n');
    expect(text).toContain('Buildings   5 (1 slivers dropped)');
    expect(text).toContain('on Main Street, facing 90° (E)');
    // The dev server's real port (vite.config.ts), not Vite's usual 5173.
    expect(text).toContain('http://127.0.0.1:5188/?city=testville');
    expect(text).toContain('npm run check-city -- testville');
  });

  it('keeps an edited city.json unless --force', async () => {
    await run([...ARGS, '--from-raw', 'raw.json']);
    const cityPath = join(packDir(), 'city.json');
    writeFileSync(cityPath, '{"edited":true}\n');
    await run([...ARGS, '--from-raw', 'raw.json']);
    expect(readFileSync(cityPath, 'utf8')).toBe('{"edited":true}\n');
    expect(output.join('\n')).toContain('kept as it was');
    await run([...ARGS, '--from-raw', 'raw.json', '--force']);
    expect(readJson(cityPath).slug).toBe('testville');
  });

  it('downloads once, caches outside public/, and reuses the cache', async () => {
    const body = readFileSync(join(root, 'raw.json'), 'utf8');
    const fetchImpl = vi.fn(async () => new Response(body));
    expect(await run(ARGS, fetchImpl)).toBe(0);
    expect(readFileSync(join(root, 'map', 'data', 'testville', 'overpass_raw.json'), 'utf8')).toBe(body);
    expect(readJson(join(root, 'map', 'data', 'testville', 'slice.json')).bbox).toBeDefined();
    expect(await run(ARGS, fetchImpl)).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(output.join('\n')).toContain('cached');
    // A different area is a cache miss.
    expect(await run([...ARGS.slice(0, -1), '500'], fetchImpl)).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('counts the sea in the summary and prints water it had to leave out', async () => {
    const coast = standardFixture();
    coast.way({ natural: 'coastline' }, [[-300, 150], [300, 150]]);
    writeFileSync(join(root, 'coast.json'), JSON.stringify(coast));
    expect(await run([...ARGS, '--from-raw', 'coast.json'])).toBe(0);
    expect(output.join('\n')).toContain('Water       2 areas (1 sea)');
    const broken = standardFixture();
    broken.way({ natural: 'coastline' }, [[-300, 150], [0, 150]]);
    writeFileSync(join(root, 'broken.json'), JSON.stringify(broken));
    expect(await run([...ARGS, '--from-raw', 'broken.json'])).toBe(0);
    expect(output.join('\n')).toContain('Note: Sea left out: a coastline stops inside the map area');
  });

  it('fails clearly when the area has no streets', async () => {
    writeFileSync(join(root, 'empty.json'), JSON.stringify(new FixtureDump()));
    expect(await run([...ARGS, '--from-raw', 'empty.json'])).toBe(1);
    expect(output.join('\n')).toContain('No drivable streets');
    expect(existsSync(join(packDir(), 'map.json'))).toBe(false);
  });

  it('exits 2 with fix-it messages on bad arguments, and 1 on a missing dump', async () => {
    expect(await run(['--slug', 'Bad Slug'])).toBe(2);
    expect(output.join('\n')).toContain("Can't build the map yet");
    expect(await run([...ARGS, '--from-raw', 'missing.json'])).toBe(1);
    expect(output.join('\n')).toContain('--from-raw: no file at');
  });
});
