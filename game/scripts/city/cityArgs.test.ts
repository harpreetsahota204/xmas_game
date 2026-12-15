/**
 * Unit tests for cityArgs.mjs: argument validation (and its fix-it
 * messages), slice geometry, the size budget, and the starter city.json.
 */
import { describe, expect, it } from 'vitest';
import { CITY_PACK_SCHEMA_VERSION as CONTRACT_VERSION, type CityPack } from '../../src/city/CityPack';
import viteConfig from '../../vite.config';
import {
  CITY_PACK_SCHEMA_VERSION,
  DEV_SERVER_PORT,
  SIZE_LIMITS,
  WINNIPEG_REFERENCE,
  bboxAround,
  bboxExtent,
  checkSizeBudget,
  compassPoint,
  isHeavyMap,
  parseNewCityArgs,
  starterCityPack,
} from './cityArgs.mjs';

const BASE = ['--slug', 'halifax', '--name', 'Halifax', '--region', 'Nova Scotia, Canada', '--center', '44.6476,-63.5728'];

/** Parses and returns the error list (empty on success). */
function errorsFor(argv: string[], env: Record<string, string> = {}): string[] {
  const result = parseNewCityArgs(argv, env);
  return result.ok ? [] : result.errors;
}

describe('parseNewCityArgs', () => {
  it('accepts the documented example with the default size', () => {
    const result = parseNewCityArgs(BASE);
    if (!result.ok) throw new Error(result.errors.join('\n'));
    const { options } = result;
    expect(options.slug).toBe('halifax');
    expect(options.center).toEqual({ lat: 44.6476, lon: -63.5728 });
    expect(options.extent.widthM).toBeCloseTo(SIZE_LIMITS.defaultM, 0);
    expect(options.extent.heightM).toBeCloseTo(SIZE_LIMITS.defaultM, 0);
    expect(options.spawn).toBeNull();
    expect(result.warnings).toEqual([]);
  });

  it('reads negative coordinates after an option', () => {
    const result = parseNewCityArgs([...BASE.slice(0, 6), '--center', '-33.8688,151.2093', '--spawn', '-33.869,151.209']);
    expect(result.ok && result.options.spawn).toEqual({ lat: -33.869, lon: 151.209 });
  });

  it('lists every missing field with an example', () => {
    const errors = errorsFor([]);
    expect(errors).toHaveLength(4);
    expect(errors.join('\n')).toMatch(/--slug halifax[\s\S]*--name "Halifax"[\s\S]*--region[\s\S]*--center 44\.6476,-63\.5728/);
  });

  it('suggests a valid slug', () => {
    expect(errorsFor(['--slug', 'Québec City', ...BASE.slice(2)])[0]).toContain('--slug quebec-city');
  });

  it('spots swapped latitude and longitude', () => {
    expect(errorsFor([...BASE.slice(0, 6), '--center', '-97.13,49.89'])[0]).toContain('try --center 49.89,-97.13');
  });

  it('explains a missing "--" after npm run', () => {
    expect(errorsFor(['halifax'], { npm_config_slug: 'true' })[0]).toContain('put "--" right after "npm run new-city"');
  });

  it('rewords unknown options', () => {
    expect(errorsFor([...BASE, '--sise', '100'])[0]).toBe('Unknown option --sise. Run "npm run new-city -- --help" to see the options.');
  });

  it('accepts sizes in metres or km and rejects tiny ones', () => {
    const km = parseNewCityArgs([...BASE, '--size', '1.5km']);
    expect(km.ok && Math.round(km.options.extent.widthM)).toBe(1500);
    expect(errorsFor([...BASE, '--size', '100'])[0]).toContain('too small');
    expect(errorsFor([...BASE, '--size', 'big'])[0]).toContain('--size 1500');
  });

  it('applies the size budget: warn, refuse, or --force', () => {
    const warned = parseNewCityArgs([...BASE, '--size', '4000']);
    expect(warned.ok && warned.warnings[0]).toContain('4.0 km across');
    expect(errorsFor([...BASE, '--size', '6000'])[0]).toContain('add --force');
    expect(parseNewCityArgs([...BASE, '--size', '6000', '--force']).ok).toBe(true);
  });

  it('takes an exact --bbox instead of --center/--size', () => {
    const result = parseNewCityArgs([...BASE.slice(0, 6), '--bbox', '49.883,-97.148,49.905,-97.118']);
    expect(result.ok && result.options.bbox).toEqual({ south: 49.883, west: -97.148, north: 49.905, east: -97.118 });
    expect(errorsFor([...BASE, '--bbox', '49.883,-97.148,49.905,-97.118'])[0]).toContain('not both');
    expect(errorsFor([...BASE.slice(0, 6), '--bbox', '49.905,-97.148,49.883,-97.118'])[0]).toContain('south must be below north');
  });

  it('refuses a spawn outside the map', () => {
    expect(errorsFor([...BASE, '--spawn', '45.5,-63.57'])[0]).toContain('outside the map area');
  });
});

describe('slice geometry', () => {
  it('builds a square of the requested size', () => {
    const bbox = bboxAround({ lat: 49.894, lon: -97.133 }, 1000);
    const extent = bboxExtent(bbox);
    expect(extent.widthM).toBeCloseTo(1000, 0);
    expect(extent.heightM).toBeCloseTo(1000, 0);
    expect(checkSizeBudget(extent, false).level).toBe('ok');
  });

  it('calls a map heavy past twice Winnipeg\'s bytes or buildings', () => {
    expect(isHeavyMap(WINNIPEG_REFERENCE.mapBytes, WINNIPEG_REFERENCE.buildings)).toBe(false);
    expect(isHeavyMap(2 * WINNIPEG_REFERENCE.mapBytes + 1, 10)).toBe(true);
    expect(isHeavyMap(1000, 2 * WINNIPEG_REFERENCE.buildings + 1)).toBe(true);
  });

  it('names the dev server port vite.config.ts really uses', () => {
    expect(DEV_SERVER_PORT).toBe(viteConfig.server?.port);
  });

  it('names compass points', () => {
    expect([0, 44, 90, 180, 271, 359, -90].map(compassPoint)).toEqual(['N', 'NE', 'E', 'S', 'W', 'N', 'W']);
  });
});

describe('starterCityPack', () => {
  it('is a valid CityPack with empty lists', () => {
    expect(CITY_PACK_SCHEMA_VERSION).toBe(CONTRACT_VERSION);
    const pack: CityPack = starterCityPack({
      slug: 'halifax',
      name: 'Halifax',
      region: 'Nova Scotia, Canada',
      spawn: { lat: 44.64761234, lon: -63.57281234 },
    });
    expect(pack).toEqual({
      schemaVersion: 1,
      slug: 'halifax',
      name: 'Halifax',
      region: 'Nova Scotia, Canada',
      map: 'map.json',
      spawn: { lat: 44.647612, lon: -63.572812 },
      landmarks: [],
      props: [],
      setPieces: [],
      shopChains: [],
    });
  });
});
