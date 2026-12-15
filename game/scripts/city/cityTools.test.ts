/**
 * Unit tests for cityTools.mjs: check-city and shot argument parsing,
 * landmark-name matching, boot console triage, and the report text.
 */
import { describe, expect, it } from 'vitest';
import {
  consoleItems,
  countItems,
  defaultShotPath,
  formatReport,
  joinNegativeNumbers,
  matchLandmark,
  parseCheckCityArgs,
  parseShotArgs,
} from './cityTools.mjs';

const WINNIPEG = ['Union Bank Tower', 'Bank of Montreal (335 Main)', 'Saint-Boniface Cathedral', 'Winnipeg Union Station'];

/** The errors for a shot command line (empty when it parses). */
function shotErrors(argv: string[]): string[] {
  const parsed = parseShotArgs(argv);
  return parsed.ok ? [] : parsed.errors;
}

describe('parseCheckCityArgs', () => {
  it('takes a slug and both switches', () => {
    expect(parseCheckCityArgs(['halifax'])).toEqual({ ok: true, options: { slug: 'halifax', boot: true, json: false } });
    expect(parseCheckCityArgs(['halifax', '--no-boot', '--json'])).toEqual({ ok: true, options: { slug: 'halifax', boot: false, json: true } });
  });

  it('asks for exactly one pack', () => {
    const none = parseCheckCityArgs([]);
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.errors[0]).toContain('npm run check-city -- winnipeg');
    expect(parseCheckCityArgs(['a', 'b']).ok).toBe(false);
  });

  it('reports unknown flags and help', () => {
    const unknown = parseCheckCityArgs(['halifax', '--boot-only']);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.errors[0]).toContain('--boot-only');
    expect(parseCheckCityArgs(['--help'])).toEqual({ ok: false, help: true, errors: [] });
  });
});

describe('parseShotArgs', () => {
  it('defaults landmarks to aerial and other targets to street', () => {
    expect(parseShotArgs(['--city', 'winnipeg', '--at', 'Union Bank Tower'])).toEqual({
      ok: true,
      options: { slug: 'winnipeg', target: { kind: 'landmark', name: 'Union Bank Tower' }, view: 'aerial', out: null },
    });
    const spawn = parseShotArgs(['--city', 'winnipeg', '--spawn', '--out', 'a.png']);
    expect(spawn.ok && spawn.options).toMatchObject({ target: { kind: 'spawn' }, view: 'street', out: 'a.png' });
  });

  it('reads negative longitudes written the natural way', () => {
    const parsed = parseShotArgs(['--city', 'winnipeg', '--lat', '49.8989', '--lon', '-97.1396', '--view', 'aerial']);
    expect(parsed.ok && parsed.options).toMatchObject({ target: { kind: 'point', lat: 49.8989, lon: -97.1396 }, view: 'aerial' });
    expect(joinNegativeNumbers(['--lon', '-97', '--out', '-x.png'], ['lon'])).toEqual(['--lon=-97', '--out', '-x.png']);
  });

  it('wants one target, a pack, a real view and a .png', () => {
    expect(shotErrors(['--city', 'w'])[0]).toContain('Pick what to shoot');
    expect(shotErrors(['--city', 'w', '--spawn', '--at', 'x'])[0]).toContain('just one thing');
    expect(shotErrors(['--at', 'x'])[0]).toContain('--city');
    expect(shotErrors(['--city', 'w', '--lat', '49'])[0]).toContain('both --lat and --lon');
    expect(shotErrors(['--city', 'w', '--lat', '97', '--lon', '49'])[0]).toContain('-90 to 90');
    expect(shotErrors(['--city', 'w', '--spawn', '--view', 'top'])[0]).toContain('--view aerial or --view street');
    expect(shotErrors(['--city', 'w', '--spawn', '--out', 'shot.jpg'])[0]).toContain('.png');
  });
});

describe('matchLandmark', () => {
  it('matches whole names in any case, and unique partial names', () => {
    expect(matchLandmark('union bank tower', WINNIPEG)).toEqual({ ok: true, name: 'Union Bank Tower' });
    expect(matchLandmark('union station', WINNIPEG)).toEqual({ ok: true, name: 'Winnipeg Union Station' });
    expect(matchLandmark('saint boniface', WINNIPEG)).toEqual({ ok: true, name: 'Saint-Boniface Cathedral' });
    expect(matchLandmark('Bank of Montreal', WINNIPEG)).toEqual({ ok: true, name: 'Bank of Montreal (335 Main)' });
  });

  it('lists the choices when a name is ambiguous or unknown', () => {
    const ambiguous = matchLandmark('bank', WINNIPEG);
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) expect(ambiguous.message).toBe('"bank" matches 2 landmarks; say which:\n  - Union Bank Tower\n  - Bank of Montreal (335 Main)');
    const miss = matchLandmark('Eiffel Tower', WINNIPEG);
    if (!miss.ok) expect(miss.message).toContain('  - Saint-Boniface Cathedral');
    const empty = matchLandmark('x', []);
    if (!empty.ok) expect(empty.message).toContain('no landmarks yet');
  });
});

describe('defaultShotPath', () => {
  it('names the file after the pack and the target', () => {
    expect(defaultShotPath('winnipeg', { kind: 'landmark', name: 'Bank of Montreal (335 Main)' })).toBe('artifacts/shots/winnipeg-bank-of-montreal-335-main.png');
    expect(defaultShotPath('halifax', { kind: 'spawn' })).toBe('artifacts/shots/halifax-spawn.png');
    expect(defaultShotPath('halifax', { kind: 'point', lat: 44.6476, lon: -63.5728 })).toBe('artifacts/shots/halifax-44.64760_-63.57280.png');
  });
});

describe('consoleItems', () => {
  it('drops repeats of static findings and counts duplicates once', () => {
    const items = consoleItems(
      [
        { level: 'warning', text: '[city x] landmark "A" at 1, 2 is outside the map: skipped' },
        { level: 'warning', text: "[city] couldn't load glb:a.glb (/cities/x/models/a.glb), skipped: 404" },
        { level: 'warning', text: 'Festive font failed to load' },
        { level: 'warning', text: 'Festive font failed to load' },
        { level: 'error', text: 'Uncaught: boom\n    at stack' },
      ],
      ['[city x] landmark "A" at 1, 2 is outside the map: skipped', "[city] couldn't load glb:a.glb ("],
    );
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ status: 'warn', message: 'The game logged a warning: Festive font failed to load (×2)' });
    expect(items[1]).toMatchObject({ status: 'fail', message: 'The game logged an error: Uncaught: boom' });
  });

  it('points pack warnings back at city.json', () => {
    const [item] = consoleItems([{ level: 'warning', text: '[city x] something new' }], []);
    expect(item.fix).toContain('city.json');
  });
});

describe('formatReport', () => {
  const pass = { status: 'pass', check: 'folder', message: 'Pack folder found' } as const;
  const bad = { status: 'fail', check: 'fields', message: 'Bad field', fix: 'Fix it' } as const;
  const meh = { status: 'warn', check: 'map-size', message: 'Big map', fix: 'Shrink it' } as const;

  it('lists each finding with its fix and sums up', () => {
    const text = formatReport('x', [pass, bad, meh], false);
    expect(text).toContain('✅ Pack folder found\n❌ Bad field\n   Fix: Fix it\n');
    expect(text).toContain('Not ready: 1 problem to fix (❌), 1 warning (⚠️).');
    expect(countItems([pass, bad, meh])).toEqual({ pass: 1, warn: 1, fail: 1 });
  });

  it('says when everything passed, with or without warnings, and when boot was skipped', () => {
    expect(formatReport('x', [pass], true)).toContain('(Boot check skipped: --no-boot.)\nAll good: 1 check passed.');
    expect(formatReport('x', [pass, meh], false)).toContain('Ready to play, with 1 warning worth a look');
  });
});
