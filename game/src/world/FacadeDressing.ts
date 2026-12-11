import * as THREE from 'three';
import { DEFAULT_FACADE_TUNING, FacadeStyle, getToonGradient } from '../render/ToonMaterials';

/**
 * Real geometry for the generic downtown blocks, where a painted façade
 * cannot carry the silhouette:
 *
 * - Projecting cornices on every brick warehouse and stone block of 5 m or
 *   more: Chicago-school terracotta/pressed-metal cornices (bed mould, deep
 *   soffit, fascia) on the stone blocks, a corbelled brick table with a
 *   Tyndall coping on the warehouses. From the chase camera they are the
 *   skyline: every roofline gets an overhang and an ink line.
 * - Iron fire escapes on a third of the tall warehouses, as on the Exchange
 *   District's lane and side walls: a snow-topped landing at each upper
 *   floor, stair flights between them and a drop ladder at the bottom.
 *   Landings line up with the façade shader's floors (its layout maths is
 *   mirrored here) so they sit under the windows they serve.
 *
 * Everything merges into cel-shaded meshes with vertex colours, one per
 * {@link CHUNK_SIZE} map chunk so the camera frustum culls the chunks out
 * of view (one map-wide mesh was 127k triangles drawn every frame, twice
 * with the ink prepass). Purely visual: the physics collider stays the plain extrusion,
 * and nothing here is solid (a cornice overhang is under a metre).
 *
 * Called by: WorldBuilder, which passes the extruded buildings with the
 * style and seed it gave each one.
 */

/** A generic building as WorldBuilder extruded it. */
export interface DressedBuilding {
  /** Footprint ring in local metres, `[x, z]`. */
  footprint: [number, number][];
  /** Extruded height in metres. */
  height: number;
  /** Façade style it was painted with. */
  style: FacadeStyle;
  /** Per-building seed in [0, 1) (the façade shader's `aFacade.y`). */
  seed: number;
}

/**
 * Cornices on blocks at least this tall: one-storey shops included, since
 * the chase camera mostly frames rooflines of 5-15 m (houses and sheds are
 * other styles and keep their painted fascia).
 */
const CORNICE_MIN_HEIGHT = 5;
/** Fire escapes only where the façade has two or more upper floors. */
const FIRE_ESCAPE_MIN_FLOORS = 2;
/** Share of qualifying warehouses with a fire escape. */
const FIRE_ESCAPE_FRACTION = 0.35;
/** A fire escape needs a straight wall at least this long. */
const FIRE_ESCAPE_MIN_WALL = 10;
/** Chunk size (m): each chunk's buildings merge into one frustum-culled mesh. */
const CHUNK_SIZE = 800;

/** What a cornice face is, for its colour. */
type CorniceRole = 'body' | 'coping' | 'top';

/**
 * Cornice cross-sections: `[outward offset m, height relative to the roof m,
 * role of the face from this point to the next]`, from where the cornice
 * leaves the wall to where it tucks back into the roof. The last point sits
 * inside the footprint, just under the roof, so the sloped top meets the
 * roof without a gap.
 */
const STONE_CORNICE: readonly (readonly [number, number, CorniceRole])[] = [
  [0, -1.15, 'body'], //    bed mould underside
  [0.22, -1.15, 'body'], // bed mould face
  [0.22, -0.8, 'body'], //  deep soffit (0.95 m: Chicago-school depth)
  [0.95, -0.8, 'body'], //  fascia / crown face
  [0.95, 0.3, 'top'], //    weathered top back into the roof (snow)
  [-0.35, -0.05, 'top'],
];
const BRICK_CORNICE: readonly (readonly [number, number, CorniceRole])[] = [
  [0, -0.75, 'body'], //     corbel table underside
  [0.3, -0.75, 'body'], //   corbelled face
  [0.3, -0.05, 'coping'], // stone coping underside
  [0.4, -0.05, 'coping'], // coping face
  [0.4, 0.24, 'top'], //     snow on the coping
  [-0.35, -0.05, 'top'],
];

/** Stone cornice finishes: Tyndall cream, buff terracotta, galvanised iron painted green-grey. */
const STONE_CORNICE_COLORS = [0xd8caa6, 0xc9a77a, 0x5d6a5c] as const;
const COPING_COLOR = 0xd2c3a0;
const SNOW_COLOR = 0xf4f1ea;
const IRON_COLOR = 0x2b2624;

/** Fire-escape dimensions (m): landing width/depth, rail height, bar size. */
const ESCAPE_W = 3.4;
const ESCAPE_D = 1.15;
const RAIL_H = 0.95;
const BAR = 0.07;

/**
 * Builds the merged cornice + fire-escape mesh.
 *
 * @param buildings - Extruded generic buildings with their style and seed.
 * @param options.viewScale - Detail scale (mobile < 1 drops the fire escapes, keeps the cornices).
 * @returns A group of per-chunk meshes (empty when nothing qualifies), the meshes, and the total triangle count.
 */
export function buildFacadeDressing(
  buildings: readonly DressedBuilding[],
  options: { viewScale?: number } = {},
): { group: THREE.Group; meshes: THREE.Mesh[]; triangles: number } {
  const chunks = new Map<string, DressingGeometry>();
  const withEscapes = (options.viewScale ?? 1) >= 1;
  for (const building of buildings) {
    if (building.style !== FacadeStyle.Warehouse && building.style !== FacadeStyle.Commercial) continue;
    if (building.height < CORNICE_MIN_HEIGHT) continue;
    const ring = outwardRing(building.footprint);
    if (!ring) continue;
    const [x, z] = building.footprint[0];
    const key = `${Math.floor(x / CHUNK_SIZE)},${Math.floor(z / CHUNK_SIZE)}`;
    let geo = chunks.get(key);
    if (!geo) chunks.set(key, (geo = new DressingGeometry()));
    addCornice(geo, ring, building);
    if (withEscapes && building.style === FacadeStyle.Warehouse) addFireEscape(geo, ring, building);
  }
  const group = new THREE.Group();
  group.name = 'facade-dressing';
  const material = new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: getToonGradient() });
  const meshes: THREE.Mesh[] = [];
  let triangles = 0;
  for (const geo of chunks.values()) {
    const mesh = new THREE.Mesh(geo.build(), material);
    mesh.name = 'facade-dressing';
    mesh.receiveShadow = true;
    group.add(mesh);
    meshes.push(mesh);
    triangles += geo.triangles;
  }
  return { group, meshes, triangles };
}

/** Non-indexed position/normal/colour soup, flat-shaded per quad. */
class DressingGeometry {
  private readonly positions: number[] = [];
  private readonly normals: number[] = [];
  private readonly colors: number[] = [];
  private readonly color = new THREE.Color();
  private readonly e1 = new THREE.Vector3();
  private readonly e2 = new THREE.Vector3();
  private readonly n = new THREE.Vector3();
  triangles = 0;

  /** Adds quad a-b-c-d (counter-clockwise seen from its front). */
  quad(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, d: THREE.Vector3, hex: number): void {
    this.e1.subVectors(b, a);
    this.e2.subVectors(d, a);
    this.n.crossVectors(this.e1, this.e2);
    if (this.n.lengthSq() < 1e-10) {
      this.e1.subVectors(c, b);
      this.e2.subVectors(a, b);
      this.n.crossVectors(this.e1, this.e2);
    }
    this.n.normalize();
    this.color.setHex(hex);
    for (const p of [a, b, c, a, c, d]) {
      this.positions.push(p.x, p.y, p.z);
      this.normals.push(this.n.x, this.n.y, this.n.z);
      this.colors.push(this.color.r, this.color.g, this.color.b);
    }
    this.triangles += 2;
  }

  /**
   * Adds an oriented box: centre, half-extents along the axes `ax`, `ay`, `az`
   * (unit, orthogonal, right-handed). Faces listed in `skip` are left out
   * (those against a wall or never seen).
   */
  box(
    centre: THREE.Vector3,
    ax: THREE.Vector3,
    ay: THREE.Vector3,
    az: THREE.Vector3,
    half: [number, number, number],
    hex: number,
    topHex = hex,
    skip: readonly string[] = [],
  ): void {
    const corner = (sx: number, sy: number, sz: number): THREE.Vector3 =>
      centre
        .clone()
        .addScaledVector(ax, sx * half[0])
        .addScaledVector(ay, sy * half[1])
        .addScaledVector(az, sz * half[2]);
    const c = [
      corner(-1, -1, -1), corner(1, -1, -1), corner(1, 1, -1), corner(-1, 1, -1),
      corner(-1, -1, 1), corner(1, -1, 1), corner(1, 1, 1), corner(-1, 1, 1),
    ];
    if (!skip.includes('+z')) this.quad(c[4], c[5], c[6], c[7], hex);
    if (!skip.includes('-z')) this.quad(c[1], c[0], c[3], c[2], hex);
    if (!skip.includes('+x')) this.quad(c[5], c[1], c[2], c[6], hex);
    if (!skip.includes('-x')) this.quad(c[0], c[4], c[7], c[3], hex);
    if (!skip.includes('+y')) this.quad(c[7], c[6], c[2], c[3], topHex);
    if (!skip.includes('-y')) this.quad(c[0], c[1], c[5], c[4], hex);
  }

  build(): THREE.BufferGeometry {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3));
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(this.normals, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(this.colors, 3));
    geometry.computeBoundingSphere();
    return geometry;
  }
}

/** A footprint ring with its outward edge normals. */
interface OutwardRing {
  points: [number, number][];
  /** Outward unit normal of edge i (points[i] → points[i + 1]). */
  normals: [number, number][];
}

/**
 * Drops duplicate and collinear-repeat vertices and works out which side is
 * out. Returns null for degenerate rings.
 */
function outwardRing(footprint: [number, number][]): OutwardRing | null {
  const points: [number, number][] = [];
  for (const p of footprint) {
    const last = points[points.length - 1];
    if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) > 0.05) points.push(p);
  }
  const first = points[0];
  const last = points[points.length - 1];
  if (points.length > 1 && Math.hypot(first[0] - last[0], first[1] - last[1]) <= 0.05) points.pop();
  if (points.length < 3) return null;
  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const [x0, z0] = points[i];
    const [x1, z1] = points[(i + 1) % points.length];
    area += x0 * z1 - x1 * z0;
  }
  if (Math.abs(area) < 1) return null;
  // In x/z with area > 0 the ring turns from +x towards +z, so the outside
  // of edge (dx, dz) is (dz, -dx); flipped for the other winding.
  const sign = area > 0 ? 1 : -1;
  const normals = points.map((p, i): [number, number] => {
    const q = points[(i + 1) % points.length];
    const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    return [((q[1] - p[1]) / len) * sign, (-(q[0] - p[0]) / len) * sign];
  });
  return { points, normals };
}

/**
 * Mitred offset direction at vertex i (scaled so edges move by exactly 1),
 * capped at 2.5 so needle-sharp corners do not spike out.
 */
function mitre(ring: OutwardRing, i: number): [number, number] {
  const n = ring.points.length;
  const a = ring.normals[(i + n - 1) % n];
  const b = ring.normals[i];
  const mx = a[0] + b[0];
  const mz = a[1] + b[1];
  const len = Math.hypot(mx, mz);
  if (len < 1e-3) return b;
  const cos = (a[0] * b[0] + a[1] * b[1] + 1) / 2;
  const scale = Math.min(2.5, 1 / Math.sqrt(Math.max(cos, 1e-3)));
  return [(mx / len) * scale, (mz / len) * scale];
}

/** Sweeps the style's cornice profile round the whole roofline. */
function addCornice(geo: DressingGeometry, ring: OutwardRing, building: DressedBuilding): void {
  const stone = building.style === FacadeStyle.Commercial;
  const profile = stone ? STONE_CORNICE : BRICK_CORNICE;
  const pick = Math.floor(hash01(building.seed, 11) * STONE_CORNICE_COLORS.length);
  const body = stone ? STONE_CORNICE_COLORS[pick] : brickCorbelColor(building.seed);
  const n = ring.points.length;
  const mitres = ring.points.map((_, i) => mitre(ring, i));
  const at = (i: number, k: number): THREE.Vector3 => {
    const [off, dy] = profile[k];
    const [x, z] = ring.points[i % n];
    const [mx, mz] = mitres[i % n];
    return new THREE.Vector3(x + mx * off, building.height + dy, z + mz * off);
  };
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < profile.length - 1; k++) {
      const role = profile[k][2];
      const hex = role === 'top' ? SNOW_COLOR : role === 'coping' ? COPING_COLOR : body;
      const a = at(i, k);
      const b = at(i + 1, k);
      const c = at(i + 1, k + 1);
      const d = at(i, k + 1);
      // Winding: ring direction × profile direction must point outward.
      if (ringIsOutwardCcw(ring, i)) geo.quad(a, b, c, d, hex);
      else geo.quad(b, a, d, c, hex);
    }
  }
}

/**
 * True when quad (p_i, p_i+1, up) winds counter-clockwise seen from outside
 * edge i, i.e. edge direction × up points along the outward normal.
 */
function ringIsOutwardCcw(ring: OutwardRing, i: number): boolean {
  const p = ring.points[i];
  const q = ring.points[(i + 1) % ring.points.length];
  // (dx, 0, dz) × (0, 1, 0) = (-dz, 0, dx).
  const cx = -(q[1] - p[1]);
  const cz = q[0] - p[0];
  const [nx, nz] = ring.normals[i];
  return cx * nx + cz * nz > 0;
}

/** Corbelled brick: a darker, redder cut of the warehouse palette. */
function brickCorbelColor(seed: number): number {
  const swatches = [0x7c3e30, 0x6e3a2c, 0x86493a];
  return swatches[Math.floor(hash01(seed, 12) * swatches.length)];
}

/**
 * Hangs a fire escape on one long straight wall: a landing under each upper
 * floor's windows (centred on a window bay, as the shader lays them out),
 * stair flights alternating direction between landings, and a drop ladder.
 */
function addFireEscape(geo: DressingGeometry, ring: OutwardRing, building: DressedBuilding): void {
  if (hash01(building.seed, 13) >= FIRE_ESCAPE_FRACTION) return;
  const layout = shaderFloors(building);
  if (layout.upperFloors < FIRE_ESCAPE_MIN_FLOORS) return;

  // Straight walls with real corners at both ends (so the shader's façade run
  // is exactly this edge and the bay maths below matches its windows).
  const n = ring.points.length;
  const turn = (i: number): number => {
    const a = ring.normals[(i + n - 1) % n];
    const b = ring.normals[i];
    return Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1])));
  };
  const walls: number[] = [];
  for (let i = 0; i < n; i++) {
    const p = ring.points[i];
    const q = ring.points[(i + 1) % n];
    const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (len >= FIRE_ESCAPE_MIN_WALL && turn(i) > Math.PI / 6 && turn((i + 1) % n) > Math.PI / 6) walls.push(i);
  }
  if (walls.length === 0) return;
  const wi = walls[Math.floor(hash01(building.seed, 14) * walls.length)];
  const p = ring.points[wi];
  const q = ring.points[(wi + 1) % n];
  const wallLen = Math.hypot(q[0] - p[0], q[1] - p[1]);

  // Centre on the second bay from one end (or the middle of a two-bay wall).
  const cells = Math.floor(wallLen / layout.bay + 0.3);
  if (cells < 1) return;
  const cellW = wallLen / cells;
  const cell = cells <= 2 ? 0 : hash01(building.seed, 15) < 0.5 ? 1 : cells - 2;
  const along = cells === 2 ? cellW : (cell + 0.5) * cellW;
  if (along - ESCAPE_W / 2 < 0.4 || along + ESCAPE_W / 2 > wallLen - 0.4) return;

  const tangent = new THREE.Vector3((q[0] - p[0]) / wallLen, 0, (q[1] - p[1]) / wallLen);
  const out = new THREE.Vector3(ring.normals[wi][0], 0, ring.normals[wi][1]);
  const up = new THREE.Vector3(0, 1, 0);
  // Right-handed frame for boxes: x = along the wall, y = up, z = out.
  const ax = tangent.clone();
  if (ax.clone().cross(up).dot(out) < 0) ax.negate();
  const base = new THREE.Vector3(p[0], 0, p[1]).addScaledVector(tangent, along).addScaledVector(out, 0.02);

  const levels: number[] = [];
  for (let k = 0; k < layout.upperFloors; k++) levels.push(layout.groundH + k * layout.storey);
  const local = (x: number, y: number, z: number): THREE.Vector3 =>
    base.clone().addScaledVector(ax, x).addScaledVector(up, y).addScaledVector(out, z);

  for (const [li, y] of levels.entries()) {
    // Slatted landing: iron deck with snow on top.
    geo.box(local(0, y, ESCAPE_D / 2), ax, up, out, [ESCAPE_W / 2, 0.05, ESCAPE_D / 2], IRON_COLOR, SNOW_COLOR, ['-z']);
    // Railings: front and both ends (top rail + mid rail), corner posts.
    for (const ry of [RAIL_H, RAIL_H * 0.5]) {
      geo.box(local(0, y + ry, ESCAPE_D), ax, up, out, [ESCAPE_W / 2, BAR / 2, BAR / 2], IRON_COLOR);
      for (const sx of [-1, 1]) {
        geo.box(local(sx * ESCAPE_W / 2, y + ry, ESCAPE_D / 2), ax, up, out, [BAR / 2, BAR / 2, ESCAPE_D / 2], IRON_COLOR, IRON_COLOR, ['-z']);
      }
    }
    for (const sx of [-1, 1]) {
      geo.box(local(sx * ESCAPE_W / 2, y + RAIL_H / 2, ESCAPE_D), ax, up, out, [BAR / 2, RAIL_H / 2, BAR / 2], IRON_COLOR);
    }
    // Stair flight up to the next landing, alternating sides.
    const next = levels[li + 1];
    if (next !== undefined) addStair(geo, local, y, next, li % 2 === 0 ? 1 : -1);
  }
  // Drop ladder from the lowest landing, stopping 2.6 m above the sidewalk.
  const y0 = levels[0];
  const ladderBottom = Math.min(2.6, y0 - 0.5);
  const lx = -ESCAPE_W / 2 + 0.5;
  const ladderH = y0 - ladderBottom;
  for (const sx of [-0.22, 0.22]) {
    geo.box(local(lx + sx, ladderBottom + ladderH / 2, ESCAPE_D - 0.1), ax, up, out, [BAR / 2, ladderH / 2, BAR / 2], IRON_COLOR);
  }
  for (let ry = ladderBottom + 0.15; ry < y0 - 0.1; ry += 0.35) {
    geo.box(local(lx, ry, ESCAPE_D - 0.1), ax, up, out, [0.22, 0.025, 0.025], IRON_COLOR, IRON_COLOR, ['-y', '+x', '-x']);
  }
}

/** One flight between landings: a sloped stringer pair with a handrail. */
function addStair(
  geo: DressingGeometry,
  local: (x: number, y: number, z: number) => THREE.Vector3,
  y0: number,
  y1: number,
  dir: number,
): void {
  // Climbs from one end of the lower landing to the other end of the next,
  // sitting in the landing's inner half (against the wall).
  const x0 = -dir * (ESCAPE_W / 2 - 0.35);
  const x1 = dir * (ESCAPE_W / 2 - 0.35);
  const z = ESCAPE_D * 0.33;
  const a = local(x0, y0, z);
  const b = local(x1, y1, z);
  const run = new THREE.Vector3().subVectors(b, a);
  const length = run.length();
  const ax = run.clone().normalize();
  const out = local(0, 0, 1).sub(local(0, 0, 0)).normalize();
  const ay = out.clone().cross(ax).normalize();
  const centre = a.clone().add(b).multiplyScalar(0.5);
  // Treads as one dark ramp slab, outer stringer and handrail above it.
  geo.box(centre, ax, ay, out, [length / 2, 0.05, 0.3], IRON_COLOR, SNOW_COLOR, ['-z']);
  const rail = centre.clone().addScaledVector(ay, RAIL_H * 0.9).addScaledVector(out, 0.3);
  geo.box(rail, ax, ay, out, [length / 2, BAR / 2, BAR / 2], IRON_COLOR);
}

/** The façade shader's floor layout for a warehouse, mirrored in TS. */
interface ShaderFloors {
  /** Ground-floor (storefront) height, m. */
  groundH: number;
  /** Upper storey height, m. */
  storey: number;
  /** Number of upper floors. */
  upperFloors: number;
  /** Bay width target (window spacing × windows per bay), m. */
  bay: number;
}

/**
 * Mirrors the warehouse branch of the façade shader's storey/bay maths
 * (ToonMaterials FACADE_FRAGMENT_BODY): same hash, same tuning, so the
 * landings sit at its floor lines. float32 rounding can differ from the GPU
 * at exact thresholds; a mismatch only shifts a landing by part of a storey.
 */
function shaderFloors(building: DressedBuilding): ShaderFloors {
  const t = DEFAULT_FACADE_TUNING;
  const bH = building.height;
  const r = (k: number): number => facadeHash(building.seed * 1000, k);
  const mix = (a: number, b: number, f: number): number => a + (b - a) * f;
  const storeyT = mix(t.storeyHeightRange[0], t.storeyHeightRange[1], 0.45 + 0.55 * r(1));
  const spacing = mix(t.windowSpacingRange[0], t.windowSpacingRange[1], 0.55 * r(2));
  const groupT = r(8) < 0.35 ? 3 : 2;
  const corniceD = Math.min(mix(t.corniceDepthRange[0], t.corniceDepthRange[1], 0.15 + 0.4 * r(3)), 0.2 + 0.12 * bH);
  const wallTop = bH - corniceD - 0.3;
  let groundH = Math.min(storeyT + 0.5, wallTop);
  if (groundH < 3) groundH = 0;
  const upperSpan = wallTop - groundH;
  const upperFloors = upperSpan >= 2.6 ? Math.max(1, Math.floor(upperSpan / storeyT + 0.5)) : 0;
  const storey = upperFloors > 0 ? upperSpan / upperFloors : storeyT;
  return { groundH, storey, upperFloors, bay: spacing * groupT };
}

/** The shader's facadeHash (Dave Hoskins' hash12) in float32 arithmetic. */
function facadeHash(px: number, py: number): number {
  const f = Math.fround;
  const fract = (x: number): number => f(x - Math.floor(x));
  let x = fract(f(f(px) * f(0.1031)));
  let y = fract(f(f(py) * f(0.1031)));
  let z = x;
  const d = f(f(f(x * f(y + f(33.33))) + f(y * f(z + f(33.33)))) + f(z * f(x + f(33.33))));
  x = f(x + d);
  y = f(y + d);
  z = f(z + d);
  return fract(f(f(x + y) * z));
}

/** Independent [0, 1) dice per building for the choices made here. */
function hash01(seed: number, k: number): number {
  return facadeHash(seed * 1000 + 0.5, k + 40);
}
