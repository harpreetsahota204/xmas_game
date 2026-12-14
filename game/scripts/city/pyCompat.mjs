// @ts-check
/**
 * Python-compatible numerics and JSON output for the map pipeline.
 *
 * The Node map builder (mapPipeline.mjs) is a port of the original Python
 * pipeline, map/build_game_map.py, and must reproduce the shipped Winnipeg
 * map.json byte for byte. JavaScript and Python agree on IEEE-754 arithmetic,
 * but not on three things the Python output depends on:
 *
 * - `round(x, n)` rounds half to even on the exact binary value; JS has no
 *   decimal rounding at all (`toFixed` rounds ties away from zero).
 * - `math.hypot` / `math.dist` use CPython's own compensated algorithm.
 * - `json.dump` writes every float with a trailing `.0` when it is whole
 *   ("12.0", not "12") and escapes all non-ASCII text (`ensure_ascii`).
 *
 * This module supplies exact equivalents so the pipeline can stay a
 * line-for-line port. It is pure (no I/O) and has no dependencies.
 */

/**
 * Rounds like Python's `round(x, ndigits)` for floats: to the nearest
 * decimal with `ndigits` fractional digits, ties to even, judged on the
 * exact binary value of `x` (so `round(2.675, 2)` is 2.67, as in Python).
 *
 * @param {number} x - Value to round.
 * @param {number} ndigits - Fractional decimal digits to keep (0..20).
 * @returns {number} The double nearest to the rounded decimal.
 */
export function pyRound(x, ndigits) {
  // Non-finite values and anything past 2^52 have no fractional digits
  // to round; Python returns them unchanged.
  if (!Number.isFinite(x) || Math.abs(x) >= 2 ** 52) return x;
  const sign = x < 0 || Object.is(x, -0) ? '-' : '';
  const abs = Math.abs(x);
  // A decimal tie (exactly ...5 in the first dropped digit) is only possible
  // when x has at most ndigits+1 fractional *bits*; then its exact decimal
  // expansion has at most ndigits+1 fractional digits, so toFixed(ndigits+1)
  // is exact and the tie can be seen and broken to even by hand. Every other
  // value has no tie, and toFixed (exact in the spec) rounds it correctly.
  if (Number.isInteger(abs * 2 ** (ndigits + 1))) {
    const exact = abs.toFixed(ndigits + 1);
    const lastDigit = exact.charCodeAt(exact.length - 1) - 48;
    const kept = exact.slice(0, -1).replace(/\.$/, '');
    if (lastDigit !== 5) return Number(sign + abs.toFixed(ndigits));
    // Tie: step away from zero only when the kept last digit is odd.
    const keptLast = kept.charCodeAt(kept.length - 1) - 48;
    if (keptLast % 2 === 0) return Number(sign + kept);
    const unit = 10 ** -ndigits;
    return Number(sign + (Number(kept) + unit).toFixed(ndigits));
  }
  return Number(sign + abs.toFixed(ndigits));
}

/**
 * CPython 3.9's `math.hypot(a, b)` (also behind `math.dist`): scale by the
 * larger magnitude, then sum the squares with Neumaier-style compensation.
 * Kept bit-exact so near-threshold distance tests decide as Python did.
 *
 * @param {number} a - First component.
 * @param {number} b - Second component.
 * @returns {number} sqrt(a^2 + b^2).
 */
export function pyHypot(a, b) {
  const ax = Math.abs(a);
  const bx = Math.abs(b);
  if (Number.isNaN(ax) || Number.isNaN(bx)) return NaN;
  const max = ax > bx ? ax : bx;
  if (max === Infinity || max === 0) return max;
  // Seeding the sum with 1.0 keeps the compensation term meaningful for
  // the small squared ratios; the 1.0 is taken back out before the sqrt.
  let csum = 1.0;
  let frac = 0.0;
  for (const v of [ax, bx]) {
    let x = v / max;
    x = x * x;
    const old = csum;
    csum += x;
    frac += old - csum + x;
  }
  return max * Math.sqrt(csum - 1.0 + frac);
}

/**
 * Python's `math.dist(p, q)` for 2-D points.
 *
 * @param {ArrayLike<number>} p - First point [x, z].
 * @param {ArrayLike<number>} q - Second point [x, z].
 * @returns {number} Euclidean distance.
 */
export function pyDist(p, q) {
  return pyHypot(p[0] - q[0], p[1] - q[1]);
}

/** CPython's `math.degrees` factor (180 / pi, as one rounded double). */
const RAD_TO_DEG = 180.0 / Math.PI;
/** CPython's `math.radians` factor (pi / 180, as one rounded double). */
const DEG_TO_RAD = Math.PI / 180.0;

/**
 * Python's `math.degrees`.
 *
 * @param {number} rad - Angle in radians.
 * @returns {number} Angle in degrees.
 */
export function pyDegrees(rad) {
  return rad * RAD_TO_DEG;
}

/**
 * Python's `math.radians`.
 *
 * @param {number} deg - Angle in degrees.
 * @returns {number} Angle in radians.
 */
export function pyRadians(deg) {
  return deg * DEG_TO_RAD;
}

/**
 * Python's `repr(float)`: the shortest digits that round-trip (the same
 * digits JS picks), laid out by Python's rules: always a `.0` on whole
 * numbers, and exponent form below 1e-4 or from 1e16 up ("1e-05", "1e+16").
 *
 * @param {number} x - A finite number, formatted as a Python float.
 * @returns {string} The text Python's `json.dump` would write for it.
 * @throws {RangeError} For NaN/Infinity, which strict JSON cannot carry.
 */
export function pyFloatRepr(x) {
  if (!Number.isFinite(x)) throw new RangeError(`cannot write ${x} to JSON`);
  if (x === 0) return Object.is(x, -0) ? '-0.0' : '0.0';
  // toExponential() with no argument yields the shortest round-trip digits.
  const match = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(x.toExponential());
  if (!match) throw new Error(`unexpected number format for ${x}`);
  const [, sign, lead, rest = '', exp] = match;
  const digits = lead + rest;
  // decpt: the value is 0.<digits> x 10^decpt (Python's dtoa convention).
  const decpt = Number(exp) + 1;
  let body;
  if (decpt <= -4 || decpt > 16) {
    const e = decpt - 1;
    const mantissa = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    body = `${mantissa}e${e < 0 ? '-' : '+'}${String(Math.abs(e)).padStart(2, '0')}`;
  } else if (decpt <= 0) {
    body = `0.${'0'.repeat(-decpt)}${digits}`;
  } else if (decpt >= digits.length) {
    body = `${digits}${'0'.repeat(decpt - digits.length)}.0`;
  } else {
    body = `${digits.slice(0, decpt)}.${digits.slice(decpt)}`;
  }
  return sign + body;
}

/** `json.dump`'s short escapes; every other control character gets \u00XX. */
const SHORT_ESCAPES = new Map([
  ['"', '\\"'],
  ['\\', '\\\\'],
  ['\n', '\\n'],
  ['\r', '\\r'],
  ['\t', '\\t'],
  ['\b', '\\b'],
  ['\f', '\\f'],
]);

/**
 * Python's `json.dumps(str)` with the default `ensure_ascii=True`: printable
 * ASCII passes through, everything else becomes a lowercase `\uXXXX` escape
 * (astral characters as their UTF-16 surrogate pair, which is also how JS
 * stores them, so iterating code units gives Python's output directly).
 *
 * @param {string} text - The string to quote.
 * @returns {string} The quoted, escaped JSON string literal.
 */
export function pyJsonString(text) {
  let out = '"';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const code = text.charCodeAt(i);
    const short = SHORT_ESCAPES.get(ch);
    if (short !== undefined) out += short;
    else if (code >= 0x20 && code <= 0x7e) out += ch;
    else out += `\\u${code.toString(16).padStart(4, '0')}`;
  }
  return `${out}"`;
}

/**
 * Serialises a value exactly like Python's
 * `json.dump(value, fh, separators=(",", ":"))` would when every number in
 * it is a Python float (true of map.json: the pipeline never emits ints).
 * Object keys keep insertion order, as Python dicts do.
 *
 * @param {unknown} value - JSON-compatible data (objects, arrays, strings,
 *   finite numbers, booleans, null).
 * @returns {string} Compact JSON text, without a trailing newline.
 * @throws {TypeError} For values JSON cannot represent.
 */
export function pyJsonDumps(value) {
  if (value === null) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (typeof value === 'number') return pyFloatRepr(value);
  if (typeof value === 'string') return pyJsonString(value);
  if (Array.isArray(value)) return `[${value.map(pyJsonDumps).join(',')}]`;
  if (typeof value === 'object') {
    const parts = Object.entries(value).map(([k, v]) => `${pyJsonString(k)}:${pyJsonDumps(v)}`);
    return `{${parts.join(',')}}`;
  }
  throw new TypeError(`cannot write a ${typeof value} to JSON`);
}
