// @ts-check
/**
 * Downloads raw OpenStreetMap data for a map slice from the Overpass API.
 *
 * Place in the system: the network half of `npm run new-city`
 * (new-city.mjs). The query started as the original Python tool's
 * (map/verify_slice.py) and has since grown to fetch water relations and
 * the coastline. Dumps from the old query still build: they just have no
 * lake or sea polygons beyond the plain water ways.
 *
 * Overpass is a free, shared, volunteer-run service, so this client is
 * deliberately polite: one request at a time, a generic User-Agent, a
 * small fixed number of attempts spread over public mirrors, and a pause
 * between rounds. `fetch` and `sleep` are injectable so the retry logic is
 * unit-testable without the network.
 */

/**
 * Public Overpass instances, tried in order (the list on the OSM wiki's
 * Overpass API page). Any one of them is often overloaded or down, so more
 * than one is needed in practice.
 */
export const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

/** Identifies the tool, not the person running it. */
export const USER_AGENT = 'santa-sleigh-delivery-map-builder';

/**
 * Client-side wait per request. The query asks the server for at most 180 s
 * of work; 200 s leaves room for the transfer itself.
 */
const REQUEST_TIMEOUT_MS = 200_000;
/** Full passes over the mirror list before giving up. */
const ROUNDS = 2;
/** Pause between passes, so a busy server gets a breather. */
const ROUND_PAUSE_MS = 20_000;
/** How often to reassure the user while a request is in flight. */
const HEARTBEAT_MS = 15_000;

/** @typedef {import('./mapPipeline.mjs').BBox} BBox */
/** @typedef {import('./mapPipeline.mjs').OverpassDump} OverpassDump */

/**
 * The Overpass QL query for a slice, as a single request:
 * - every way tagged as a building, highway, leisure area, water body or
 *   waterway (the Python tool's original five);
 * - `natural=coastline` ways, from which the sea is built;
 * - water multipolygon relations (`natural=water`, `waterway=riverbank` or
 *   any `water=*`), the usual mapping for big lakes, harbours and wide
 *   rivers. `>` then pulls in their member ways and every node.
 * Relations come back whole, so a slice touching a huge lake downloads
 * that lake's entire shore; the pipeline clips it to the slice.
 *
 * @param {BBox} bbox - The slice in degrees.
 * @returns {string} The query.
 */
export function buildQuery(bbox) {
  const bb = `${bbox.south},${bbox.west},${bbox.north},${bbox.east}`;
  return (
    '[out:json][timeout:180];\n' +
    '(\n' +
    `  way["building"](${bb});\n` +
    `  way["highway"](${bb});\n` +
    `  way["leisure"](${bb});\n` +
    `  way["natural"="water"](${bb});\n` +
    `  way["waterway"](${bb});\n` +
    `  way["natural"="coastline"](${bb});\n` +
    `  relation["type"="multipolygon"]["natural"="water"](${bb});\n` +
    `  relation["type"="multipolygon"]["waterway"="riverbank"](${bb});\n` +
    `  relation["type"="multipolygon"]["water"](${bb});\n` +
    ');\n' +
    'out body;\n' +
    '>;\n' +
    'out skel qt;\n'
  );
}

/** A failure the caller should not retry (the request itself is wrong). */
export class OverpassRequestError extends Error {}

/**
 * @typedef {object} FetchOptions
 * @property {(line: string) => void} [log] - Progress output (default: stderr).
 * @property {typeof fetch} [fetchImpl] - Injected for tests.
 * @property {(ms: number) => Promise<void>} [sleep] - Injected for tests.
 * @property {string[]} [endpoints] - Mirrors to try.
 */

/**
 * @typedef {object} FetchResult
 * @property {OverpassDump} dump - The parsed response.
 * @property {string} text - The response body exactly as received (cached as-is).
 * @property {string} endpoint - The mirror that answered.
 */

/**
 * Runs a query against the Overpass mirrors until one returns usable data.
 *
 * @param {string} query - Overpass QL.
 * @param {FetchOptions} [options] - Logging and test seams.
 * @returns {Promise<FetchResult>} The first good response.
 * @throws {OverpassRequestError} When a server rejects the query itself.
 * @throws {Error} When every mirror failed in every round.
 */
export async function fetchOverpass(query, options = {}) {
  const log = options.log ?? ((line) => process.stderr.write(`${line}\n`));
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const endpoints = options.endpoints ?? OVERPASS_ENDPOINTS;
  /** @type {string[]} */
  const failures = [];

  for (let round = 1; round <= ROUNDS; round++) {
    for (const endpoint of endpoints) {
      const host = new URL(endpoint).host;
      log(`Downloading OpenStreetMap data from ${host} (this usually takes 10-60 s)...`);
      const started = Date.now();
      const heartbeat = setInterval(() => {
        log(`  still waiting (${Math.round((Date.now() - started) / 1000)} s); bigger areas take longer...`);
      }, HEARTBEAT_MS);
      heartbeat.unref();
      try {
        const result = await requestOnce(fetchImpl, endpoint, query);
        const seconds = ((Date.now() - started) / 1000).toFixed(0);
        const mb = (Buffer.byteLength(result.text) / (1024 * 1024)).toFixed(1);
        log(`  received ${mb} MB (${result.dump.elements.length.toLocaleString('en-US')} elements) in ${seconds} s`);
        return { ...result, endpoint };
      } catch (error) {
        if (error instanceof OverpassRequestError) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        failures.push(`${host}: ${reason}`);
        log(`  ${host} did not work (${reason}); trying the next server.`);
      } finally {
        clearInterval(heartbeat);
      }
    }
    if (round < ROUNDS) {
      log(`All servers were busy. Waiting ${ROUND_PAUSE_MS / 1000} s before one more try...`);
      await sleep(ROUND_PAUSE_MS);
    }
  }
  throw new Error(
    `Could not download OpenStreetMap data; every Overpass server failed:\n  ${failures.join('\n  ')}\n` +
      'Overpass is a free shared service and is sometimes overloaded. Wait a few minutes and run the same command again.',
  );
}

/**
 * One POST to one mirror, with a timeout and response validation.
 *
 * @param {typeof fetch} fetchImpl - The fetch to use.
 * @param {string} endpoint - Mirror URL.
 * @param {string} query - Overpass QL.
 * @returns {Promise<{ dump: OverpassDump, text: string }>} The parsed and raw response.
 * @throws {OverpassRequestError} On HTTP 400 (the query is malformed).
 * @throws {Error} On anything worth retrying elsewhere.
 */
async function requestOnce(fetchImpl, endpoint, query) {
  /** @type {Response} */
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ data: query }).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new Error(`no answer within ${REQUEST_TIMEOUT_MS / 1000} s`);
    }
    throw new Error(`network error: ${error instanceof Error ? error.message : String(error)}`);
  }
  const text = await response.text();
  if (response.status === 400) {
    throw new OverpassRequestError(`Overpass rejected the query (HTTP 400): ${text.slice(0, 300)}`);
  }
  if (response.status === 429) throw new Error('rate limited (HTTP 429)');
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${summariseBody(text)}`);
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Overpass reports most server faults as an HTML page, sometimes with 200.
    throw new Error(`the server sent an error page: ${summariseBody(text)}`);
  }
  const dump = /** @type {{ elements?: unknown, remark?: unknown }} */ (parsed);
  // Overpass reports server-side timeouts and memory limits as a 200 with a
  // "remark" and a truncated element list, which must not be used.
  if (typeof dump.remark === 'string' && /runtime error/i.test(dump.remark)) {
    throw new Error(`the server gave up: ${dump.remark.slice(0, 200)}`);
  }
  if (!Array.isArray(dump.elements)) throw new Error('the reply had no "elements" list');
  return { dump: /** @type {OverpassDump} */ (dump), text };
}

/**
 * One readable line from an Overpass error page: its "Error: ..." line when
 * there is one, else the start of the text with any HTML stripped.
 *
 * @param {string} text - Response body.
 * @returns {string} At most ~160 characters.
 */
export function summariseBody(text) {
  const plain = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  const error = /Error: (.*?)(?= Error:|$)/.exec(plain);
  return (error ? error[1] : plain).replace(/^#\s*/, '').slice(0, 160) || '(empty reply)';
}
