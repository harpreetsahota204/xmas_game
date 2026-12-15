// @ts-check
/**
 * Geometry for the water OSM does not draw as plain closed ways:
 * multipolygon relations (most big lakes, harbours and wide rivers) and the
 * sea, which OSM never draws at all. It only maps the shore, as
 * `natural=coastline` ways that keep the land on their left and the water on
 * their right.
 *
 * Place in the system: a helper of mapPipeline.mjs, which handles tags,
 * projection, snapping and simplification and calls in here with plain node
 * ids and local-metre points. Like the pipeline it is pure and
 * deterministic: no I/O, and every loop runs in input order.
 *
 * Both kinds of water reduce to one problem. Orient every outline so the
 * water is on its right (a lake ring clockwise, a coastline as mapped), then
 * clip the outlines to the map rectangle and close each water region by
 * walking clockwise along the rectangle's edge from where an outline leaves
 * it to where the next one enters. That walk is the classic way to turn
 * coastlines into sea polygons, and it handles outlines that cross the
 * rectangle many times.
 *
 * The map format has no holes (see AreaRecord in src/world/MapData.ts). An
 * island that crosses the map edge simply becomes part of the water outline,
 * but one wholly inside the map, in a lake or in the sea, cannot be cut out. It is handed back so the CLI can say how many were drawn as
 * water.
 *
 * Bad data (a coastline that stops inside the map, shores that disagree on
 * which side is water) throws WaterGeometryError. The caller turns that into
 * a printed warning and leaves that water out rather than failing the build.
 */

/** @typedef {[number, number]} Point [x, z] in local metres (x east, z south). */
/**
 * @typedef {object} Rect The map rectangle in local metres.
 * @property {number} minX - West edge.
 * @property {number} minZ - North edge (z grows southwards).
 * @property {number} maxX - East edge.
 * @property {number} maxZ - South edge.
 */
/**
 * @typedef {object} WayNodes A way reduced to what stitching needs.
 * @property {number} id - OSM way id.
 * @property {number[]} nodes - Node ids in way order.
 */

/** Raised for water outlines that cannot be closed into polygons. */
export class WaterGeometryError extends Error {}

/**
 * Edge tolerance in metres. Points come off a 0.1 m grid and clip points
 * are pushed exactly onto an edge, so this only absorbs float noise.
 */
const EPS = 1e-6;

// ---------------------------------------------------------------------------
// Small geometry helpers
// ---------------------------------------------------------------------------

/**
 * Even-odd point-in-polygon test.
 *
 * @param {number} x - Probe x.
 * @param {number} z - Probe z.
 * @param {Point[]} ring - Polygon ring (open or closed).
 * @returns {boolean} Whether the point is inside.
 */
export function pointInRing(x, z, ring) {
  let inside = false;
  let j = ring.length - 1;
  for (let i = 0; i < ring.length; i++) {
    const [xi, zi] = ring[i];
    const [xj, zj] = ring[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
    j = i;
  }
  return inside;
}

/**
 * Signed shoelace area in the local frame. Because z points south, a
 * positive area means the ring runs clockwise on a north-up map. A
 * clockwise ring has its inside on the right, so for a coastline-style ring
 * (water on the right) positive means the water is inside.
 *
 * @param {Point[]} ring - Open or closed ring.
 * @returns {number} Signed area in square metres.
 */
export function signedArea(ring) {
  let total = 0.0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, z1] = ring[i];
    const [x2, z2] = ring[(i + 1) % ring.length];
    total += x1 * z2 - x2 * z1;
  }
  return total / 2.0;
}

/**
 * Whether a point lies strictly inside the rectangle (not on its edge).
 *
 * @param {Point} p - The point.
 * @param {Rect} r - The rectangle.
 * @returns {boolean} True when inside by more than the tolerance.
 */
function strictlyInside(p, r) {
  return p[0] > r.minX + EPS && p[0] < r.maxX - EPS && p[1] > r.minZ + EPS && p[1] < r.maxZ - EPS;
}

/**
 * Whether a point lies strictly outside the rectangle (not on its edge).
 *
 * @param {Point} p - The point.
 * @param {Rect} r - The rectangle.
 * @returns {boolean} True when outside by more than the tolerance.
 */
function strictlyOutside(p, r) {
  return p[0] < r.minX - EPS || p[0] > r.maxX + EPS || p[1] < r.minZ - EPS || p[1] > r.maxZ + EPS;
}

/**
 * Liang-Barsky clip of segment a-b to the rectangle.
 *
 * @param {Point} a - Segment start.
 * @param {Point} b - Segment end.
 * @param {Rect} r - The rectangle.
 * @returns {[number, number] | null} The kept parameter range [t0, t1]
 *   along a-b, or null when nothing of positive length is inside (a segment
 *   that only touches a corner or an edge from outside counts as outside).
 */
function clipSegment(a, b, r) {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  let t0 = 0.0;
  let t1 = 1.0;
  for (const [p, q] of [
    [-dx, a[0] - r.minX],
    [dx, r.maxX - a[0]],
    [-dz, a[1] - r.minZ],
    [dz, r.maxZ - a[1]],
  ]) {
    if (p === 0) {
      if (q < 0) return null;
      continue;
    }
    const t = q / p;
    if (p < 0) {
      if (t > t1) return null;
      if (t > t0) t0 = t;
    } else {
      if (t < t0) return null;
      if (t < t1) t1 = t;
    }
  }
  return t1 - t0 > 1e-12 ? [t0, t1] : null;
}

/**
 * Which edge of the rectangle a boundary point is on: 0 north, 1 east,
 * 2 south, 3 west. A corner goes to the first of its two edges in that
 * order, which keeps its perimeter position the same either way.
 *
 * @param {Point} p - A point on (or within tolerance of) the boundary.
 * @param {Rect} r - The rectangle.
 * @returns {number} The edge index.
 */
function edgeOf(p, r) {
  const gaps = [Math.abs(p[1] - r.minZ), Math.abs(r.maxX - p[0]), Math.abs(r.maxZ - p[1]), Math.abs(p[0] - r.minX)];
  let best = 0;
  for (let k = 1; k < 4; k++) if (gaps[k] < gaps[best]) best = k;
  return best;
}

/**
 * Moves a clip point exactly onto the edge it was cut against, so its
 * perimeter position (and the output) never depends on float noise.
 *
 * @param {Point} p - A point within tolerance of the boundary.
 * @param {Rect} r - The rectangle.
 * @returns {Point} The point on the edge.
 */
function toEdge(p, r) {
  const x = Math.min(Math.max(p[0], r.minX), r.maxX);
  const z = Math.min(Math.max(p[1], r.minZ), r.maxZ);
  switch (edgeOf([x, z], r)) {
    case 0:
      return [x, r.minZ];
    case 1:
      return [r.maxX, z];
    case 2:
      return [x, r.maxZ];
    default:
      return [r.minX, z];
  }
}

/**
 * Distance along the boundary, clockwise on a north-up map from the
 * north-west corner, to a boundary point.
 *
 * @param {Point} p - A point on the boundary.
 * @param {Rect} r - The rectangle.
 * @returns {number} Position in [0, perimeter).
 */
function perimeterPos(p, r) {
  const w = r.maxX - r.minX;
  const h = r.maxZ - r.minZ;
  switch (edgeOf(p, r)) {
    case 0:
      return p[0] - r.minX;
    case 1:
      return w + (p[1] - r.minZ);
    case 2:
      return w + h + (r.maxX - p[0]);
    default:
      // The north-west corner itself is claimed by edge 0, so this stays below the perimeter.
      return 2 * w + h + (r.maxZ - p[1]);
  }
}

/**
 * The rectangle's corners with their perimeter positions, clockwise from
 * the north-west.
 *
 * @param {Rect} r - The rectangle.
 * @returns {Array<{ p: Point, t: number }>} The four corners.
 */
function corners(r) {
  const w = r.maxX - r.minX;
  const h = r.maxZ - r.minZ;
  return [
    { p: [r.minX, r.minZ], t: 0 },
    { p: [r.maxX, r.minZ], t: w },
    { p: [r.maxX, r.maxZ], t: w + h },
    { p: [r.minX, r.maxZ], t: 2 * w + h },
  ];
}

/**
 * The rectangle as a water-inside (clockwise) ring.
 *
 * @param {Rect} r - The rectangle.
 * @returns {Point[]} Open ring.
 */
function rectRing(r) {
  return corners(r).map((c) => c.p);
}

// ---------------------------------------------------------------------------
// Joining ways
// ---------------------------------------------------------------------------

/**
 * Indexes ways by their first and last node ids so a chain can find its
 * neighbours without a quadratic scan (a big lake has thousands of members).
 *
 * @param {WayNodes[]} ways - The ways.
 * @returns {Map<number, number[]>} Node id -> indices of ways ending there,
 *   in input order.
 */
function endpointIndex(ways) {
  /** @type {Map<number, number[]>} */
  const index = new Map();
  ways.forEach((way, i) => {
    for (const node of new Set([way.nodes[0], way.nodes[way.nodes.length - 1]])) {
      const list = index.get(node);
      if (list) list.push(i);
      else index.set(node, [i]);
    }
  });
  return index;
}

/**
 * Stitches multipolygon member ways into closed rings. Members may be split
 * into many ways and point either way round, so each step takes the first
 * unused way (in member order) that shares the chain's last node, reversing
 * it when it is drawn backwards.
 *
 * @param {WayNodes[]} members - Member ways of one role, in member order.
 * @returns {{ rings: Array<{ nodes: number[], wayIds: number[] }>, unclosed: number }}
 *   Closed node-id rings (first id repeated last) with the ways they used,
 *   and how many chains could not be closed (a missing or broken member).
 */
export function stitchRings(members) {
  const ways = members.filter((m) => m.nodes.length >= 2);
  const index = endpointIndex(ways);
  const used = ways.map(() => false);
  /** @type {Array<{ nodes: number[], wayIds: number[] }>} */
  const rings = [];
  let unclosed = 0;
  for (let start = 0; start < ways.length; start++) {
    if (used[start]) continue;
    used[start] = true;
    const nodes = [...ways[start].nodes];
    const wayIds = [ways[start].id];
    let closed = nodes[0] === nodes[nodes.length - 1];
    while (!closed) {
      const tail = nodes[nodes.length - 1];
      const next = (index.get(tail) ?? []).find((i) => !used[i]);
      if (next === undefined) break;
      used[next] = true;
      const way = ways[next].nodes;
      const forward = way[0] === tail ? way : [...way].reverse();
      nodes.push(...forward.slice(1));
      wayIds.push(ways[next].id);
      closed = nodes[0] === nodes[nodes.length - 1];
    }
    // Four ids is the smallest closed ring with an area (a triangle).
    if (closed && nodes.length >= 4) rings.push({ nodes, wayIds });
    else unclosed += 1;
  }
  return { rings, unclosed };
}

/**
 * Joins coastline ways head to tail into chains. Unlike multipolygon
 * members, a coastline's direction carries meaning (water on the right),
 * so ways are never reversed: a way drawn backwards simply stays a separate
 * chain, and the clipping step reports the inconsistency.
 *
 * @param {WayNodes[]} coastlines - Coastline ways in file order.
 * @returns {{ closed: number[][], open: number[][] }} Closed rings (first id
 *   repeated last) and open chains, as node ids.
 */
export function joinCoastline(coastlines) {
  const ways = coastlines.filter((w) => w.nodes.length >= 2);
  /** @type {Map<number, number[]>} First node id -> way indices starting there. */
  const byStart = new Map();
  /** @type {Map<number, number[]>} Last node id -> way indices ending there. */
  const byEnd = new Map();
  ways.forEach((way, i) => {
    for (const [map, node] of /** @type {const} */ ([[byStart, way.nodes[0]], [byEnd, way.nodes[way.nodes.length - 1]]])) {
      const list = map.get(node);
      if (list) list.push(i);
      else map.set(node, [i]);
    }
  });
  const used = ways.map(() => false);
  /** @type {number[][]} */
  const closed = [];
  /** @type {number[][]} */
  const open = [];
  for (let start = 0; start < ways.length; start++) {
    if (used[start]) continue;
    used[start] = true;
    const chain = [...ways[start].nodes];
    // Extend forwards, then backwards, so a chain is whole whichever of its
    // ways comes first in the file.
    for (;;) {
      if (chain[0] === chain[chain.length - 1]) break;
      const next = (byStart.get(chain[chain.length - 1]) ?? []).find((i) => !used[i]);
      if (next === undefined) break;
      used[next] = true;
      chain.push(...ways[next].nodes.slice(1));
    }
    for (;;) {
      if (chain[0] === chain[chain.length - 1]) break;
      const prev = (byEnd.get(chain[0]) ?? []).find((i) => !used[i]);
      if (prev === undefined) break;
      used[prev] = true;
      chain.unshift(...ways[prev].nodes.slice(0, -1));
    }
    if (chain.length >= 4 && chain[0] === chain[chain.length - 1]) closed.push(chain);
    else open.push(chain);
  }
  return { closed, open };
}

// ---------------------------------------------------------------------------
// Clipping to the map rectangle
// ---------------------------------------------------------------------------

/**
 * Cuts a path into the pieces that lie inside the rectangle. Each piece
 * starts where the path enters and ends where it leaves, both exactly on
 * the boundary, unless the path itself starts or ends inside.
 *
 * @param {Point[]} path - Polyline in local metres.
 * @param {Rect} r - The rectangle.
 * @returns {{ pieces: Point[][], startsInside: boolean, endsInside: boolean }}
 *   The inside pieces, and whether the path has a loose end inside. The
 *   pieces only describe closable water when neither flag is set.
 */
function clipPath(path, r) {
  /** @type {Point[][]} */
  const pieces = [];
  /** @type {Point[] | null} */
  let current = null;
  let startsInside = false;
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i];
    const b = path[i + 1];
    const kept = clipSegment(a, b, r);
    // The previous piece ended on the boundary at a, and this segment does
    // not carry on inside from there: close the piece.
    if (current !== null && (kept === null || kept[0] > 0)) {
      pieces.push(current);
      current = null;
    }
    if (kept === null) continue;
    const [t0, t1] = kept;
    if (current === null) {
      if (t0 === 0 && strictlyInside(a, r)) {
        // Only the very first vertex can be inside with no piece open yet.
        startsInside = true;
        current = [a];
      } else {
        current = [toEdge(t0 === 0 ? a : lerp(a, b, t0), r)];
      }
    }
    current.push(t1 === 1 ? b : toEdge(lerp(a, b, t1), r));
    if (t1 < 1) {
      pieces.push(current);
      current = null;
    }
  }
  let endsInside = false;
  if (current !== null) {
    if (strictlyInside(path[path.length - 1], r)) endsInside = true;
    else pieces.push(current);
  }
  return { pieces, startsInside, endsInside };
}

/**
 * Linear interpolation between two points.
 *
 * @param {Point} a - Start.
 * @param {Point} b - End.
 * @param {number} t - Fraction along a-b.
 * @returns {Point} The point.
 */
function lerp(a, b, t) {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

/**
 * Closes clipped pieces into water polygons. From the point where a piece
 * leaves the rectangle, the water continues clockwise along the edge (it is
 * on the right), so the polygon follows the edge, taking in any corners, to
 * the next point where a piece enters, then follows that piece, and so on
 * until it returns to where it began.
 *
 * @param {Point[][]} pieces - Clipped pieces, water on the right.
 * @param {Rect} r - The rectangle.
 * @returns {Point[][]} Water polygons (open rings, clockwise).
 * @throws {WaterGeometryError} When the shores disagree about which side is water.
 */
function assemble(pieces, r) {
  const perimeter = 2 * (r.maxX - r.minX + (r.maxZ - r.minZ));
  /** @param {number} from @param {number} to @returns {number} Clockwise distance from one position to another. */
  const ahead = (from, to) => (((to - from) % perimeter) + perimeter) % perimeter;
  /** @type {Array<{ t: number, entry: boolean, piece: number }>} */
  const events = [];
  pieces.forEach((piece, i) => {
    events.push({ t: perimeterPos(piece[0], r), entry: true, piece: i });
    events.push({ t: perimeterPos(piece[piece.length - 1], r), entry: false, piece: i });
  });
  // At a shared point an exit sorts first, so a piece leaving where the next
  // one enters connects with no edge walk in between.
  events.sort((a, b) => a.t - b.t || Number(a.entry) - Number(b.entry) || a.piece - b.piece);
  const exitSlot = pieces.map(() => 0);
  events.forEach((event, slot) => {
    if (!event.entry) exitSlot[event.piece] = slot;
  });

  const used = pieces.map(() => false);
  /** @type {Point[][]} */
  const polygons = [];
  for (let start = 0; start < pieces.length; start++) {
    if (used[start]) continue;
    /** @type {Point[]} */
    const ring = [];
    let piece = start;
    for (;;) {
      if (used[piece]) throw new WaterGeometryError('the shorelines cross each other');
      used[piece] = true;
      ring.push(...pieces[piece]);
      const exitT = events[exitSlot[piece]].t;
      const next = events[(exitSlot[piece] + 1) % events.length];
      if (!next.entry) {
        throw new WaterGeometryError('two shorelines put the water on opposite sides (OSM coastline drawn the wrong way round?)');
      }
      const span = ahead(exitT, next.t);
      const passed = corners(r)
        .map((c) => ({ p: c.p, d: ahead(exitT, c.t) }))
        .filter((c) => c.d > 0 && c.d < span)
        .sort((a, b) => a.d - b.d);
      for (const c of passed) ring.push(c.p);
      piece = next.piece;
      if (piece === start) break;
    }
    // Traced with the water on the right, every region runs clockwise; one
    // that does not means the shore data contradicts itself.
    if (signedArea(ring) <= 0) throw new WaterGeometryError('a shoreline encloses land where water was expected');
    polygons.push(ring);
  }
  return polygons;
}

/**
 * Whether the rectangle's edge is water when no outline crosses it: decided
 * by the smallest outline around the whole rectangle if there is one, else by
 * the outermost outlines inside it (an island inside means water around it,
 * a water ring inside means land around it).
 *
 * @param {Point[][]} inside - Rings wholly inside the rectangle.
 * @param {Point[][]} outside - Rings that neither cross nor sit inside it.
 * @param {Rect} r - The rectangle.
 * @returns {boolean} True when the boundary is water.
 * @throws {WaterGeometryError} When the inside rings contradict each other.
 */
function boundaryIsWater(inside, outside, r) {
  const cx = (r.minX + r.maxX) / 2;
  const cz = (r.minZ + r.maxZ) / 2;
  const around = outside.filter((ring) => pointInRing(cx, cz, ring));
  if (around.length > 0) {
    let smallest = around[0];
    for (const ring of around) if (Math.abs(signedArea(ring)) < Math.abs(signedArea(smallest))) smallest = ring;
    return signedArea(smallest) > 0;
  }
  const topLevel = inside.filter(
    (ring, i) => !inside.some((other, j) => j !== i && pointInRing(ring[0][0], ring[0][1], other)),
  );
  const islands = topLevel.filter((ring) => signedArea(ring) < 0).length;
  if (islands > 0 && islands < topLevel.length) {
    throw new WaterGeometryError('closed shorelines inside the map disagree about where the water is');
  }
  return islands > 0;
}

/**
 * Turns water outlines into water polygons clipped to the map rectangle.
 *
 * @param {Point[][]} closedRings - Closed outlines as open rings (no repeated
 *   last vertex), each oriented with the water on its right: clockwise for
 *   water inside, anticlockwise for an island.
 * @param {Point[][]} openChains - Open coastline chains, water on the right.
 *   Both ends must lie outside the rectangle (or on its edge).
 * @param {Rect} r - The map rectangle.
 * @returns {{ polygons: Point[][], islands: Point[][] }} Clockwise water
 *   polygons (unsnapped), and the island rings inside the rectangle, which
 *   end up drawn as water because the format has no holes.
 * @throws {WaterGeometryError} On outlines that cannot be closed consistently.
 */
export function clipWaterToRect(closedRings, openChains, r) {
  /** @type {Point[][]} */
  const pieces = [];
  /** @type {Point[][]} */
  const inside = [];
  /** @type {Point[][]} */
  const outside = [];
  for (const chain of openChains) {
    if (chain.length < 2) continue;
    const clipped = clipPath(chain, r);
    if (clipped.startsInside || clipped.endsInside) {
      throw new WaterGeometryError('a coastline stops inside the map area (incomplete OSM data)');
    }
    pieces.push(...clipped.pieces);
  }
  for (const ring of closedRings) {
    if (ring.length < 3) continue;
    const firstOut = ring.findIndex((p) => strictlyOutside(p, r));
    if (firstOut < 0) {
      inside.push(ring);
      continue;
    }
    // Start the walk outside so every piece has both ends on the boundary.
    const path = [...ring.slice(firstOut), ...ring.slice(0, firstOut), ring[firstOut]];
    const clipped = clipPath(path, r);
    if (clipped.pieces.length === 0) outside.push(ring);
    else pieces.push(...clipped.pieces);
  }

  /** @type {Point[][]} */
  const polygons = [];
  if (pieces.length > 0) polygons.push(...assemble(pieces, r));
  else if (inside.length + outside.length > 0 && boundaryIsWater(inside, outside, r)) polygons.push(rectRing(r));
  // Water rings inside the map (a coastline-tagged lagoon) are drawn as
  // they are; islands are already covered by the water around them.
  /** @type {Point[][]} */
  const islands = [];
  for (const ring of inside) {
    if (signedArea(ring) > 0) polygons.push(ring);
    else islands.push(ring);
  }
  return { polygons, islands };
}
