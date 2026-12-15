/**
 * Unit tests for overpass.mjs with a fake fetch: the query text, mirror
 * failover, the polite pause between rounds, and which failures are retried.
 * No test here touches the network.
 */
import { describe, expect, it, vi } from 'vitest';
import { OVERPASS_ENDPOINTS, OverpassRequestError, USER_AGENT, buildQuery, fetchOverpass, summariseBody } from './overpass.mjs';

/** A fetch that answers each call with the next canned response. */
function fakeFetch(...responses: (() => Response)[]) {
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
    const next = responses.shift();
    if (!next) throw new Error('unexpected extra request');
    return next();
  });
}

const GOOD = () => new Response(JSON.stringify({ elements: [{ type: 'node', id: 1, lat: 1, lon: 2 }] }));
const quiet = { log: () => {}, sleep: async () => {} };

describe('buildQuery', () => {
  it("is the Python tool's query plus coastline ways and water relations, in one request", () => {
    expect(buildQuery({ south: 49.883, west: -97.148, north: 49.905, east: -97.118 })).toBe(
      '[out:json][timeout:180];\n(\n' +
        '  way["building"](49.883,-97.148,49.905,-97.118);\n' +
        '  way["highway"](49.883,-97.148,49.905,-97.118);\n' +
        '  way["leisure"](49.883,-97.148,49.905,-97.118);\n' +
        '  way["natural"="water"](49.883,-97.148,49.905,-97.118);\n' +
        '  way["waterway"](49.883,-97.148,49.905,-97.118);\n' +
        '  way["natural"="coastline"](49.883,-97.148,49.905,-97.118);\n' +
        '  relation["type"="multipolygon"]["natural"="water"](49.883,-97.148,49.905,-97.118);\n' +
        '  relation["type"="multipolygon"]["waterway"="riverbank"](49.883,-97.148,49.905,-97.118);\n' +
        '  relation["type"="multipolygon"]["water"](49.883,-97.148,49.905,-97.118);\n' +
        ');\nout body;\n>;\nout skel qt;\n',
    );
  });
});

describe('fetchOverpass', () => {
  it('moves to the next mirror when one is busy, with a generic User-Agent', async () => {
    const fetchImpl = fakeFetch(() => new Response('busy', { status: 504 }), GOOD);
    const result = await fetchOverpass('q', { ...quiet, fetchImpl });
    expect(result.endpoint).toBe(OVERPASS_ENDPOINTS[1]);
    expect(result.dump.elements).toHaveLength(1);
    const init = fetchImpl.mock.calls[0][1];
    expect((init?.headers as Record<string, string>)['User-Agent']).toBe(USER_AGENT);
    expect(String(init?.body)).toBe('data=q');
  });

  it('treats an Overpass runtime-error remark as a failure', async () => {
    const timedOut = () => new Response(JSON.stringify({ elements: [], remark: 'runtime error: Query timed out' }));
    const fetchImpl = fakeFetch(timedOut, GOOD);
    expect((await fetchOverpass('q', { ...quiet, fetchImpl })).endpoint).toBe(OVERPASS_ENDPOINTS[1]);
  });

  it('does not retry a rejected query', async () => {
    const fetchImpl = fakeFetch(() => new Response('parse error', { status: 400 }));
    await expect(fetchOverpass('q', { ...quiet, fetchImpl })).rejects.toBeInstanceOf(OverpassRequestError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('pauses once between two rounds, then gives up with advice', async () => {
    const fail = () => new Response('', { status: 429 });
    const fetchImpl = fakeFetch(...Array.from({ length: 2 * OVERPASS_ENDPOINTS.length }, () => fail));
    const sleep = vi.fn(async () => {});
    await expect(fetchOverpass('q', { log: () => {}, sleep, fetchImpl })).rejects.toThrow(/run the same command again/);
    expect(fetchImpl).toHaveBeenCalledTimes(2 * OVERPASS_ENDPOINTS.length);
    expect(sleep).toHaveBeenCalledTimes(1);
  });
});

describe('summariseBody', () => {
  it("pulls the reason out of Overpass's error pages", () => {
    expect(summariseBody('<html><body><p>Error: runtime error: open64: 2 No such file</p></body></html>')).toBe(
      'runtime error: open64: 2 No such file',
    );
    expect(summariseBody('# 502 Gateway Timeout\n\nThis Overpass API server is currently at capacity.')).toBe(
      '502 Gateway Timeout This Overpass API server is currently at capacity.',
    );
  });
});
