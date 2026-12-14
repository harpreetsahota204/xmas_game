/**
 * Unit tests for pyCompat.mjs: each helper must match CPython exactly,
 * because the map pipeline's byte parity with the Python original rests on
 * them. Expected values were produced by Python 3.9 (the version that built
 * the shipped Winnipeg map).
 */
import { describe, expect, it } from 'vitest';
import { pyDist, pyFloatRepr, pyHypot, pyJsonDumps, pyJsonString, pyRound } from './pyCompat.mjs';

describe('pyRound', () => {
  it('breaks exact binary ties to even, like round(x, n)', () => {
    expect(pyRound(0.25, 1)).toBe(0.2);
    expect(pyRound(0.75, 1)).toBe(0.8);
    expect(pyRound(-0.25, 1)).toBe(-0.2);
    expect(pyRound(-1.25, 1)).toBe(-1.2);
    expect(pyRound(2.5, 0)).toBe(2);
    expect(pyRound(3.5, 0)).toBe(4);
  });

  it('rounds non-ties on the exact binary value', () => {
    // 2.675 is stored as 2.67499999..., 1.45 as 1.44999..., 0.12345 as 0.123450000...1.
    expect(pyRound(2.675, 2)).toBe(2.67);
    expect(pyRound(1.45, 1)).toBe(1.4);
    expect(pyRound(0.35, 1)).toBe(0.3);
    expect(pyRound(0.15, 1)).toBe(0.1);
    expect(pyRound(-0.05, 1)).toBe(-0.1);
    expect(pyRound(1234.55, 1)).toBe(1234.5);
    expect(pyRound(0.12345, 4)).toBe(0.1235);
    expect(pyRound(49.8940000000001, 6)).toBe(49.894);
  });

  it('keeps the sign of a value that rounds to zero', () => {
    expect(Object.is(pyRound(-0.04, 1), -0)).toBe(true);
  });
});

describe('pyFloatRepr', () => {
  it("writes floats the way Python's json.dump does", () => {
    const cases: [number, string][] = [
      [12, '12.0'],
      [0.1, '0.1'],
      [-97.133, '-97.133'],
      [1e16, '1e+16'],
      [1e15, '1000000000000000.0'],
      [1e-5, '1e-05'],
      [0.0001, '0.0001'],
      [1.5e-7, '1.5e-07'],
      [123456789012345680, '1.2345678901234568e+17'],
      [5e-324, '5e-324'],
      [1.7976931348623157e308, '1.7976931348623157e+308'],
      [-0, '-0.0'],
      [0, '0.0'],
    ];
    for (const [value, text] of cases) expect(pyFloatRepr(value)).toBe(text);
  });

  it('refuses values JSON cannot hold', () => {
    expect(() => pyFloatRepr(NaN)).toThrow(RangeError);
    expect(() => pyFloatRepr(Infinity)).toThrow(RangeError);
  });
});

describe('pyJsonString', () => {
  it('escapes like ensure_ascii=True', () => {
    expect(pyJsonString('Taché "q" \\ \n\t\u0001\u007f é 🎅 ’')).toBe(
      '"Tach\\u00e9 \\"q\\" \\\\ \\n\\t\\u0001\\u007f \\u00e9 \\ud83c\\udf85 \\u2019"',
    );
  });
});

describe('pyJsonDumps', () => {
  it('writes compact JSON with Python float notation and key order', () => {
    expect(pyJsonDumps({ b: [1, 2.5], a: 'x', c: null, d: true })).toBe('{"b":[1.0,2.5],"a":"x","c":null,"d":true}');
  });
});

describe('pyHypot / pyDist', () => {
  it('matches math.hypot and math.dist', () => {
    expect(pyHypot(3, 4)).toBe(5);
    expect(pyHypot(0.1, 0.2)).toBe(0.223606797749979);
    expect(pyHypot(1e-3, 7.3)).toBe(7.3000000684931505);
    expect(pyDist([1.5, 2.2], [-0.3, 9.1])).toBe(7.130918594402827);
    expect(pyHypot(0, 0)).toBe(0);
  });
});
