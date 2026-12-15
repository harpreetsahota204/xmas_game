import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// Registers the code-built landmarks (winnipeg/<id>) the way the game does at startup.
import '../cities';
import { PROP_IDS } from '../world/PropKit';
import { codeLandmark, parseModelRef } from './ModelRegistry';
import { CITY_PACK_LIMITS, validateCityPack } from './validateCityPack';

/** The smallest valid pack. */
const minimal = { schemaVersion: 1, slug: 'testville', name: 'Testville', region: 'Nowhere' };

/** Whether the engine can build `ref` (kit ids, registered code landmarks, any .glb). */
function isKnownModel(ref: string): boolean {
  const parsed = parseModelRef(ref);
  if (!parsed) return false;
  if (parsed.kind === 'kit') return (PROP_IDS as readonly string[]).includes(parsed.id);
  if (parsed.kind === 'code') return codeLandmark(parsed) !== undefined;
  return true;
}

describe('validateCityPack', () => {
  it('accepts a minimal pack and leaves absent lists absent', () => {
    const { pack, problems } = validateCityPack(minimal);
    expect(problems).toEqual([]);
    expect(pack).toEqual(minimal);
  });

  it('accepts the shipped Winnipeg pack with every model known', () => {
    const data = JSON.parse(readFileSync(new URL('../../public/cities/winnipeg/city.json', import.meta.url), 'utf8'));
    const { pack, problems } = validateCityPack(data, { isKnownModel });
    expect(problems).toEqual([]);
    expect(pack?.landmarks).toHaveLength(15);
    expect(pack?.setPieces).toHaveLength(4);
  });

  it('refuses a pack without a usable slug or name', () => {
    expect(validateCityPack({ ...minimal, slug: 'Not A Slug' }).pack).toBeNull();
    expect(validateCityPack({ ...minimal, name: '' }).pack).toBeNull();
    expect(validateCityPack('nope').pack).toBeNull();
  });

  it('reports unknown fields and a wrong schema version, keeping the rest', () => {
    const { pack, problems } = validateCityPack({ ...minimal, schemaVersion: 2, landmark: [] });
    expect(pack?.slug).toBe('testville');
    expect(problems.some((p) => p.includes('unknown field "landmark"'))).toBe(true);
    expect(problems.some((p) => p.includes('schemaVersion'))).toBe(true);
  });

  it('drops bad entries with readable problems and keeps the good ones', () => {
    const { pack, problems } = validateCityPack(
      {
        ...minimal,
        landmarks: [
          { name: 'Good', model: 'winnipeg/cmhr', lat: 49.89, lon: -97.13, heading: 90 },
          { name: 'No such model', model: 'winnipeg/nope', lat: 49.89, lon: -97.13 },
          { name: 'Bad lat', model: 'winnipeg/cmhr', lat: 'north', lon: -97.13 },
          { name: 'Too big', model: 'winnipeg/cmhr', lat: 49.89, lon: -97.13, scale: 50 },
        ],
        props: [
          { model: 'kit/xmas-tree', lat: 49.89, lon: -97.13 },
          { model: 'kit/christmas-tree', lat: 49.89, lon: -97.13 },
          { model: 'winnipeg/cmhr', lat: 49.89, lon: -97.13 },
        ],
        setPieces: [{ kind: 'rink', lat: 49.89, lon: -97.13 }, { kind: 'zoo', lat: 49.89, lon: -97.13 }],
      },
      { isKnownModel },
    );
    expect(pack?.landmarks?.map((l) => l.name)).toEqual(['Good']);
    expect(pack?.props?.map((p) => p.model)).toEqual(['kit/xmas-tree']);
    expect(pack?.setPieces?.map((s) => s.kind)).toEqual(['rink']);
    expect(problems.find((p) => p.includes('No such model'))).toContain('unknown model "winnipeg/nope"');
    expect(problems.some((p) => p.includes('Bad lat') && p.includes('"lat" and "lon"'))).toBe(true);
    expect(problems.some((p) => p.includes('Too big') && p.includes('"scale"'))).toBe(true);
    expect(problems.some((p) => p.includes('kit/christmas-tree'))).toBe(true);
    expect(problems.some((p) => p.includes('props take kit/<id> or glb:<file>.glb'))).toBe(true);
    expect(problems.some((p) => p.includes('"kind" must be one of'))).toBe(true);
  });

  it('upper-cases neon words, straightens curly quotes and refuses characters the font lacks', () => {
    const { pack, problems } = validateCityPack({
      ...minimal,
      neonSigns: {
        auto: { text: 'don’t', count: 4 },
        placed: [
          { text: 'eat here', lat: 49.89, lon: -97.13 },
          { text: 'café', lat: 49.89, lon: -97.13 },
          { text: 'THIS IS FAR TOO LONG', lat: 49.89, lon: -97.13 },
        ],
      },
    });
    expect(pack?.neonSigns?.auto).toEqual({ text: "DON'T", count: 4 });
    expect(pack?.neonSigns?.placed?.map((s) => s.text)).toEqual(['EAT HERE']);
    expect(problems).toHaveLength(2);
  });

  it('keeps shop chain fields and caps the number of chains', () => {
    const chain = (name: string) => ({ name, tagline: 'OPEN LATE', motif: 'none', auto: { count: 3 } });
    const many = Array.from({ length: CITY_PACK_LIMITS.chains + 2 }, (_, i) => chain(`SHOP ${i}`));
    const { pack, problems } = validateCityPack({ ...minimal, shopChains: many });
    expect(pack?.shopChains).toHaveLength(CITY_PACK_LIMITS.chains);
    expect(pack?.shopChains?.[0]).toEqual(chain('SHOP 0'));
    expect(problems.some((p) => p.includes('only the first'))).toBe(true);
    const bad = validateCityPack({ ...minimal, shopChains: [{ name: 'X', motif: 'pretzel' }, { tagline: 'no name' }] });
    expect(bad.pack?.shopChains).toEqual([]);
    expect(bad.problems).toHaveLength(2);
  });

  it('checks extends, map and spawn', () => {
    const { pack, problems } = validateCityPack({ ...minimal, extends: 'winnipeg', map: 'streets.json', spawn: { lat: 49.9, lon: -97.1, heading: 45 } });
    expect(problems).toEqual([]);
    expect(pack).toMatchObject({ extends: 'winnipeg', map: 'streets.json', spawn: { lat: 49.9, lon: -97.1, heading: 45 } });
    const bad = validateCityPack({ ...minimal, extends: 'testville', map: '../map.json' });
    expect(bad.pack?.extends).toBeUndefined();
    expect(bad.pack?.map).toBeUndefined();
    expect(bad.problems).toHaveLength(2);
  });
});
