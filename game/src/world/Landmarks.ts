import * as THREE from 'three';
import { getToonGradient } from '../render/ToonMaterials';
import type { GameMap, MapMeta } from './MapData';
import { pointInPolygon, polygonCentroid } from './MapSpatial';

/**
 * Hand-authored, procedural cartoon versions of downtown Winnipeg's landmarks,
 * placed at their real OpenStreetMap positions:
 *
 * - Canadian Museum for Human Rights (The Forks): Tyndall-stone "root" walls,
 *   the swooping glass "cloud" and the glowing Tower of Hope.
 * - Esplanade Riel: cable-stayed footbridge with one leaning white pylon, a
 *   fan of stay cables strung with lights, and the cone-roofed pod mid-span.
 * - Exchange District: Union Bank Tower (1904 Chicago-school skyscraper),
 *   J. H. Ashdown Warehouse (brick, water tower, ghost sign), Pantages
 *   Playhouse (terracotta front, chasing marquee bulbs, blade sign).
 * - Portage & Main: Richardson Building (dark ribbed slab) and the Bank of
 *   Montreal temple (Corinthian portico + pediment); Union Station (Beaux-Arts
 *   head house with its dome) on Main at Broadway.
 * - Electric Railway Chambers (Notre Dame: terracotta tower outlined in bare
 *   bulbs) and the Confederation Building (Main: its front bows round the
 *   street's bend), both a short drive from spawn.
 * - Broadway: Hotel Fort Garry (railway château, copper roof, dormers, red
 *   neon name) and the Manitoba Legislative Building (Tyndall-stone H,
 *   Ionic portico, colonnaded dome, the Golden Boy), both floodlit.
 * - The Forks Market (brick stables, glass court, teal lookout tower, The
 *   Canopy's tent cone) and the Johnston Terminal (painted name); across the
 *   Red, Saint-Boniface Cathedral's ruined façade with its open rose window.
 *
 * Everything is geometry plus flat colours and procedural shader detail; no
 * photographic textures. The only texture is a canvas atlas of hand-lettered
 * signs drawn at runtime (skipped where there is no DOM, e.g. unit tests).
 *
 * Draw calls: one opaque mesh per landmark (all sharing a single cel-shaded
 * material whose fragment shader paints windows, curtain walls, glowing glass,
 * floodlight washes and snow on up-facing surfaces), plus ONE mesh for the thin stay cables
 * (same material, no ink outline), ONE for every festive bulb (unlit, HDR
 * vertex colours, marquee chase in the shader) and ONE for every sign. The
 * meshes are in world space (identity transforms).
 *
 * Integration: WorldBuilder leaves out the generic OSM extrusions returned by
 * {@link landmarkSuppressedBuildings}; the Game adds `group`, registers
 * `colliders` with `PhysicsWorld.addStaticBoxes`, and excludes `inkExcluded`
 * from ink outlines.
 *
 * Coordinates: local metres, +x east, +z south, y up (see MapData.ts). Model
 * frames follow HouseSites/StaticBox: yaw rotates model +Z (the landmark's
 * front) to world direction (sin yaw, cos yaw).
 */

// =============================================================================
// Public types
// =============================================================================

/** Construction options for {@link buildLandmarks}. */
export interface LandmarkOptions {
  /** Detail multiplier (mobile passes 0.55): fewer bulbs, cables and segments below ~0.75. */
  viewScale?: number;
}

/** Ground-standing oriented box collider (structurally a PhysicsWorld `StaticBox`). */
export interface LandmarkCollider {
  /** Centre on the ground (m). */
  readonly x: number;
  readonly z: number;
  /** Half extents along the box's own X / Z axes (m). */
  readonly halfX: number;
  readonly halfZ: number;
  /** Height above the ground (m). */
  readonly height: number;
  /** Rotation about +Y (rad): the box's +Z axis points along (sin yaw, cos yaw). */
  readonly yaw: number;
}

/** Identifier of one landmark. */
export type LandmarkId =
  | 'cmhr'
  | 'esplanade-riel'
  | 'union-bank-tower'
  | 'ashdown-warehouse'
  | 'pantages-playhouse'
  | 'richardson-building'
  | 'bank-of-montreal'
  | 'union-station'
  | 'electric-railway-chambers'
  | 'confederation-building'
  | 'hotel-fort-garry'
  | 'manitoba-legislature'
  | 'forks-market'
  | 'johnston-terminal'
  | 'st-boniface-cathedral';

/** Where one landmark landed on the map. */
export interface LandmarkPlacement {
  id: LandmarkId;
  name: string;
  /** OSM way the landmark replaces / sits on. */
  osmWayId: number;
  /** Model origin in local metres. */
  x: number;
  z: number;
  /** Model yaw (rad), see module doc. */
  yaw: number;
  /** True when the origin lies inside the map's bounding box (only these are built). */
  insideBounds: boolean;
  /** Indices into `map.buildings` replaced by this landmark. */
  suppressed: number[];
}

/** Everything {@link buildLandmarks} hands back. */
export interface Landmarks {
  /** Root group (world-space meshes, identity transforms). */
  group: THREE.Group;
  /** Static box colliders; pass to `PhysicsWorld.addStaticBoxes`. */
  colliders: LandmarkCollider[];
  /** Unlit glow meshes (bulbs, signs) that should take no ink outline. */
  inkExcluded: THREE.Object3D[];
  /** Placement report, one entry per landmark (built or not). */
  placements: LandmarkPlacement[];
  /** Build statistics for diagnostics / budgets. */
  stats: { triangles: number; drawCalls: number; bulbs: number; perLandmark: Partial<Record<LandmarkId, number>> };
  /** Frees every geometry, material and texture this module created. */
  dispose(): void;
}

// =============================================================================
// Sites: real positions, frames and the OSM buildings each landmark replaces
// =============================================================================

/** Equirectangular scale used by map/build_game_map.py (metres per degree). */
const METERS_PER_DEG_LAT = 110540;
const METERS_PER_DEG_LON = 111320;

/**
 * Projects WGS84 lat/lon to the map's local metres exactly like the offline
 * map pipeline (equirectangular around the map origin, x east, z south).
 *
 * @param meta - Map meta block (origin).
 * @param lat - Latitude in degrees.
 * @param lon - Longitude in degrees.
 * @returns `[x, z]` in metres.
 */
export function projectLatLon(meta: Pick<MapMeta, 'originLat' | 'originLon'>, lat: number, lon: number): [number, number] {
  const metresPerDegLon = METERS_PER_DEG_LON * Math.cos((meta.originLat * Math.PI) / 180);
  return [(lon - meta.originLon) * metresPerDegLon, -(lat - meta.originLat) * METERS_PER_DEG_LAT];
}

/** A rectangle in a landmark's model frame (centre + half extents). */
interface ClaimBox {
  x: number;
  z: number;
  halfX: number;
  halfZ: number;
}

/** Static description of one landmark site. */
interface SiteSpec {
  id: LandmarkId;
  name: string;
  osmWayId: number;
  /** Model origin (lat/lon of the OSM footprint's oriented-box centre). */
  lat: number;
  lon: number;
  /** Model +Z (front) direction, as yaw (rad). */
  yaw: number;
  /**
   * Model-frame rectangles: a map building whose centroid falls inside any of
   * them is replaced by the landmark (WorldBuilder leaves it out).
   */
  claims: ClaimBox[];
}

/** Yaw that turns model +Z toward world direction (fx, fz). */
function yawToward(fx: number, fz: number): number {
  return Math.atan2(fx, fz);
}

/**
 * The landmark sites. Origins/axes are the minimum-area oriented boxes of the
 * named OSM footprints (ways listed per site, from the Overpass slice in
 * map/data), so the models sit exactly on the real lots.
 */
const SITES: readonly SiteSpec[] = [
  {
    id: 'cmhr',
    name: 'Canadian Museum for Human Rights',
    osmWayId: 131229325,
    lat: 49.890613,
    lon: -97.131017,
    yaw: 0, // authored world-aligned around the footprint
    claims: [{ x: 0, z: 0, halfX: 68, halfZ: 62 }],
  },
  {
    id: 'esplanade-riel',
    name: 'Esplanade Riel',
    osmWayId: 33066632,
    // Mid-span (the pylon / pod); the deck runs between its two real ends.
    lat: 49.890689,
    lon: -97.127131,
    yaw: 0,
    // The pod (OSM way 59986837, "50 Provencher", cone roof) is drawn here.
    claims: [{ x: -0.5, z: 13, halfX: 18, halfZ: 12 }],
  },
  {
    id: 'union-bank-tower',
    name: 'Union Bank Tower',
    osmWayId: 102902554,
    lat: 49.898874,
    lon: -97.139576,
    yaw: yawToward(0.907, 0.421), // short end toward Main Street
    claims: [{ x: 0, z: 0, halfX: 10, halfZ: 18.8 }], // not the 3-storey annex next door
  },
  {
    id: 'ashdown-warehouse',
    name: 'J. H. Ashdown Warehouse',
    osmWayId: 102913051,
    lat: 49.898011,
    lon: -97.137185,
    yaw: yawToward(-0.329, 0.945), // front on Bannatyne Avenue
    claims: [{ x: 0, z: 0, halfX: 39.1, halfZ: 20.7 }],
  },
  {
    id: 'pantages-playhouse',
    name: 'Pantages Playhouse Theatre',
    osmWayId: 33297401,
    lat: 49.898841,
    lon: -97.138132,
    yaw: yawToward(0.454, -0.891), // front on Market Avenue
    claims: [{ x: 0, z: 0, halfX: 29.5, halfZ: 31.5 }],
  },
  {
    id: 'richardson-building',
    name: 'Richardson Building',
    osmWayId: 28072420,
    lat: 49.895978,
    lon: -97.137889,
    yaw: yawToward(-0.359, 0.933), // toward the Portage & Main crossing
    claims: [{ x: 0, z: 0, halfX: 21.2, halfZ: 21.6 }],
  },
  {
    id: 'bank-of-montreal',
    name: 'Bank of Montreal (335 Main)',
    osmWayId: 102589138,
    lat: 49.89515,
    lon: -97.137632,
    yaw: yawToward(-0.894, -0.447), // portico toward Main Street / the crossing
    claims: [{ x: 0, z: 0, halfX: 13.6, halfZ: 25.8 }],
  },
  {
    id: 'union-station',
    name: 'Winnipeg Union Station',
    osmWayId: 103601129,
    lat: 49.888954,
    lon: -97.134282,
    yaw: yawToward(-0.942, 0.335), // front on Main Street
    // Head house plus the small canopies/shelters along its front.
    claims: [{ x: 0, z: 0.5, halfX: 56, halfZ: 23.5 }],
  },
  {
    id: 'electric-railway-chambers',
    name: 'Winnipeg Electric Railway Chambers',
    osmWayId: 102589134,
    lat: 49.895639,
    lon: -97.140308,
    yaw: yawToward(-0.449, 0.893), // front on Notre Dame Avenue, Albert Street on its west (-X) side
    claims: [{ x: 0, z: 0, halfX: 13.4, halfZ: 16.4 }],
  },
  {
    id: 'confederation-building',
    name: 'Confederation Building (457 Main)',
    osmWayId: 102913009,
    lat: 49.898539,
    lon: -97.13864,
    yaw: yawToward(-0.996, -0.09), // curved front on Main Street
    claims: [{ x: 0, z: 0, halfX: 14.2, halfZ: 19.2 }],
  },
  {
    id: 'hotel-fort-garry',
    name: 'Hotel Fort Garry',
    osmWayId: 32530241,
    lat: 49.887955,
    lon: -97.136739,
    yaw: yawToward(-0.325, -0.946), // front on Broadway
    claims: [{ x: 0, z: 0, halfX: 29.4, halfZ: 24.5 }],
  },
  {
    id: 'manitoba-legislature',
    name: 'Manitoba Legislative Building',
    osmWayId: 26378283,
    lat: 49.884465,
    lon: -97.146849,
    yaw: yawToward(-0.331, -0.944), // portico north toward Broadway / Memorial Boulevard
    claims: [{ x: 0, z: 0, halfX: 53, halfZ: 64 }],
  },
  {
    id: 'forks-market',
    name: 'The Forks Market',
    osmWayId: 27073048,
    lat: 49.887068,
    lon: -97.131486,
    yaw: yawToward(0.897, 0.443), // front range toward the plaza and the Johnston Terminal
    // The market, then its lookout tower, glass pavilion and The Canopy on the plaza.
    claims: [
      { x: 0, z: 0, halfX: 45.2, halfZ: 39.8 },
      { x: 5.45, z: 41.25, halfX: 4.6, halfZ: 4.6 },
      { x: 1.8, z: 48, halfX: 8.8, halfZ: 8.6 },
      { x: 18.25, z: 69.5, halfX: 13.6, halfZ: 13.6 },
    ],
  },
  {
    id: 'johnston-terminal',
    name: 'Johnston Terminal',
    osmWayId: 96899285,
    lat: 49.887183,
    lon: -97.129837,
    yaw: yawToward(0.782, -0.624), // stair towers toward Forks Market Road
    claims: [{ x: 0, z: 0, halfX: 41.2, halfZ: 20 }],
  },
  {
    id: 'st-boniface-cathedral',
    name: 'Saint-Boniface Cathedral',
    osmWayId: 98266108,
    lat: 49.889343,
    lon: -97.121677,
    yaw: yawToward(-0.997, 0.073), // the 1906 façade looks west across the Red River
    claims: [{ x: 0, z: 0, halfX: 25, halfZ: 46.2 }],
  },
];

/** Real ends of the Esplanade Riel deck (OSM way 33066632). */
const ESPLANADE_WEST = { lat: 49.890384, lon: -97.128422 };
const ESPLANADE_EAST = { lat: 49.890994, lon: -97.125839 };

/** Resolves one site against the map: origin, bounds check, replaced buildings. */
function placeSite(map: GameMap, site: SiteSpec): LandmarkPlacement {
  const { meta } = map;
  const [x, z] = projectLatLon(meta, site.lat, site.lon);
  const insideBounds =
    site.lat > meta.south && site.lat < meta.north && site.lon > meta.west && site.lon < meta.east;
  const suppressed: number[] = [];
  if (insideBounds) {
    const cos = Math.cos(site.yaw);
    const sin = Math.sin(site.yaw);
    map.buildings.forEach((building, index) => {
      const [cx, cz] = polygonCentroid(building.footprint);
      // World → model frame: inverse of the yaw rotation.
      const dx = cx - x;
      const dz = cz - z;
      const lx = dx * cos - dz * sin;
      const lz = dx * sin + dz * cos;
      for (const claim of site.claims) {
        if (Math.abs(lx - claim.x) <= claim.halfX && Math.abs(lz - claim.z) <= claim.halfZ) {
          // Guard against a big neighbour whose centroid happens to sit in
          // the claim but whose bulk is elsewhere: the claim centre must be
          // inside its footprint or its centroid well inside the claim.
          const claimX = x + claim.x * cos + claim.z * sin;
          const claimZ = z - claim.x * sin + claim.z * cos;
          const inner =
            Math.abs(lx - claim.x) <= claim.halfX * 0.98 && Math.abs(lz - claim.z) <= claim.halfZ * 0.98;
          if (inner || pointInPolygon(claimX, claimZ, building.footprint)) suppressed.push(index);
          break;
        }
      }
    });
  }
  return { id: site.id, name: site.name, osmWayId: site.osmWayId, x, z, yaw: site.yaw, insideBounds, suppressed };
}

/**
 * Resolves every landmark site against the map (pure; no THREE objects).
 *
 * @param map - The processed OSM slice.
 * @returns One placement per landmark, in a fixed order.
 */
export function landmarkPlacements(map: GameMap): LandmarkPlacement[] {
  return SITES.map((site) => placeSite(map, site));
}

/**
 * Indices into `map.buildings` whose generic extrusions the landmarks
 * replace. WorldBuilder must leave these out of the merged building mesh
 * (and therefore out of the building trimesh collider).
 *
 * @param map - The processed OSM slice.
 * @returns The set of replaced building indices.
 */
export function landmarkSuppressedBuildings(map: GameMap): Set<number> {
  const set = new Set<number>();
  for (const placement of landmarkPlacements(map)) for (const index of placement.suppressed) set.add(index);
  return set;
}

// =============================================================================
// Palette and surface styles
// =============================================================================

/** Shader surface styles (written per vertex into `aLmWin.x`). */
const S = {
  /** Flat colour; snow on up-facing faces. */
  Plain: 0,
  /** Punched rectangular windows with sills and lintels. */
  Rect: 1,
  /** Round-headed windows (warehouses, attics). */
  Arch: 2,
  /** Curtain-wall glass, dark mullions. */
  Curtain: 3,
  /** Glowing glass (Tower of Hope): every panel emits, dark mullions. */
  Glow: 4,
  /** One tall arched window per bay (theatre front, station hall). */
  BigArch: 5,
  /** Vertical ribbon windows between precast fins (Richardson). */
  Ribbon: 6,
  /** Curtain-wall glass with pale mullions (CMHR cloud). */
  CurtainLight: 7,
  /** Dressed stone: coursing and staggered joints, no windows. */
  Stone: 8,
  /** Flat colour, never snowed on. */
  NoSnow: 9,
  /** Uniform warm glow (lit doors, lobby soffits); `bay` = intensity. */
  Lamp: 10,
} as const;

/** One surface: colour plus optional window layout. */
interface Surface {
  color: number;
  style?: number;
  /** Target bay (window spacing) in metres, fitted to a whole number per face. */
  bay?: number;
  /** Storey height in metres. */
  storey?: number;
  /** Window band, metres above ground. */
  y0?: number;
  y1?: number;
  /** Seed for lit-window picks. */
  seed?: number;
  /** Lit fraction (or glow intensity for Glow). */
  lit?: number;
  /**
   * Floodlight wash (0–1): a warm uplight over the whole surface, fading
   * with height, for the landmarks Winnipeg actually floodlights at night
   * (the Legislature, the Fort Garry); keeps pale stone from going navy.
   */
  flood?: number;
}

/** Warm Technicolor palette (sRGB hex; three converts to linear). */
const C = {
  tyndall: 0xd9c9a3,
  tyndallWarm: 0xcbb68e,
  tyndallShade: 0xb9a47e,
  limestone: 0xe0d0aa,
  granite: 0xdcd2bf,
  graniteDark: 0xbfb8a8,
  brickRed: 0x8a4430,
  brickDark: 0x6e3324,
  brickTan: 0xa5774f,
  brickTheatre: 0x9c5e48,
  stoneBase: 0x8c7a62,
  terracotta: 0xe4d6b6,
  gold: 0xd9b46a,
  bronze: 0x5b4a3d,
  bronzeLight: 0x76604f,
  bronzeDark: 0x3f332b,
  glassDark: 0x3a4652,
  glassCloud: 0xb4c8d4,
  glassPod: 0x8fb0bd,
  patina: 0x5f8c7c,
  white: 0xf1eee6,
  cable: 0xd9d6cf,
  iron: 0x3b3a36,
  wood: 0x7a5236,
  marqueeRed: 0x8e2f28,
  wreath: 0x2f5a3a,
  bow: 0xb0302a,
  doorGlow: 0xffb766,
  towerGlow: 0xffc27a,
  snow: 0xf4f1ea,
  clockFace: 0xf3ead2,
  ink: 0x2a1d16,
} as const;

/** Festive bulb colours (linear HDR > 1 so they bloom). */
const BULB_RED = new THREE.Color(0xd8493a).multiplyScalar(2.2);
const BULB_GREEN = new THREE.Color(0x4f9a4f).multiplyScalar(2.2);
const BULB_GOLD = new THREE.Color(0xf2c14e).multiplyScalar(2.0);
const BULB_BLUE = new THREE.Color(0x76a8dc).multiplyScalar(2.2);
const BULB_WARM = new THREE.Color(0xffd9a0).multiplyScalar(2.0);
const BEACON_RED = new THREE.Color(0xff3020).multiplyScalar(3.0);
const FESTIVE: readonly THREE.Color[] = [BULB_RED, BULB_GREEN, BULB_GOLD, BULB_BLUE];
const WARM_GOLD: readonly THREE.Color[] = [BULB_WARM, BULB_GOLD];
const MARQUEE: readonly THREE.Color[] = [BULB_WARM];

// =============================================================================
// Geometry builders
// =============================================================================

type V3 = THREE.Vector3;
const v3 = (x: number, y: number, z: number): V3 => new THREE.Vector3(x, y, z);

/** Shared transform stack (landmark root × part transforms). */
class Xform {
  matrix = new THREE.Matrix4();
  normalMatrix = new THREE.Matrix3();
  private readonly stack: THREE.Matrix4[] = [];

  setRoot(root: THREE.Matrix4): void {
    this.stack.length = 0;
    this.matrix.copy(root);
    this.normalMatrix.getNormalMatrix(this.matrix);
  }

  /** Runs `fn` with `local` post-multiplied onto the current transform. */
  with(local: THREE.Matrix4, fn: () => void): void {
    this.stack.push(this.matrix.clone());
    this.matrix.multiply(local);
    this.normalMatrix.getNormalMatrix(this.matrix);
    fn();
    const previous = this.stack.pop();
    if (previous) this.matrix.copy(previous);
    this.normalMatrix.getNormalMatrix(this.matrix);
  }
}

/** Translation + yaw matrix. */
function placeMatrix(x: number, y: number, z: number, yaw = 0): THREE.Matrix4 {
  return new THREE.Matrix4().makeRotationY(yaw).setPosition(x, y, z);
}

/**
 * Collects non-indexed triangles for the shared landmark material:
 * position, normal, colour, `aLmUv` (metres along the face, metres above
 * ground) and the window layout attributes `aLmWin` / `aLmWin2`.
 */
class GeoBuilder {
  private readonly positions: number[] = [];
  private readonly normals: number[] = [];
  private readonly colors: number[] = [];
  private readonly uvs: number[] = [];
  private readonly win: number[] = [];
  private readonly win2: number[] = [];
  private readonly flood: number[] = [];
  private readonly color = new THREE.Color();
  private surface: Required<Surface> = { color: 0xffffff, style: 0, bay: 3, storey: 3.5, y0: 0, y1: 0, seed: 0, lit: 0, flood: 0 };
  private faceWidth = 1;
  private readonly p = new THREE.Vector3();
  private readonly n = new THREE.Vector3();
  private readonly ab = new THREE.Vector3();
  private readonly ac = new THREE.Vector3();

  constructor(readonly xf: Xform) {}

  /** Sets the current surface. */
  use(surface: Surface): this {
    this.surface = {
      color: surface.color,
      style: surface.style ?? S.Plain,
      bay: surface.bay ?? 3,
      storey: surface.storey ?? (surface.style === S.Lamp ? 0 : 3.5),
      y0: surface.y0 ?? 0,
      y1: surface.y1 ?? 0,
      seed: surface.seed ?? 0,
      lit: surface.lit ?? 0,
      flood: surface.flood ?? 0,
    };
    this.color.setHex(surface.color);
    return this;
  }

  /** Plain surface of the current colour (for caps). */
  private plainStyle(): number {
    const s = this.surface.style;
    return s === S.Glow || s === S.Lamp || s === S.NoSnow ? s : S.Plain;
  }

  get triangleCount(): number {
    return this.positions.length / 9;
  }

  private vertex(x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number, style: number): void {
    const p = this.p.set(x, y, z).applyMatrix4(this.xf.matrix);
    const n = this.n.set(nx, ny, nz).applyMatrix3(this.xf.normalMatrix).normalize();
    this.positions.push(p.x, p.y, p.z);
    this.normals.push(n.x, n.y, n.z);
    this.colors.push(this.color.r, this.color.g, this.color.b);
    this.uvs.push(u, p.y);
    const s = this.surface;
    this.win.push(style, s.bay, s.storey, this.faceWidth);
    this.win2.push(s.y0, s.y1, s.seed, s.lit);
    this.flood.push(s.flood);
  }

  /** One flat triangle (normal from winding). */
  tri(a: V3, b: V3, c: V3, ua = 0, ub = 0, uc = 0, style = this.surface.style): void {
    const n = this.ab.subVectors(b, a).cross(this.ac.subVectors(c, a)).normalize();
    const nx = n.x;
    const ny = n.y;
    const nz = n.z;
    this.vertex(a.x, a.y, a.z, nx, ny, nz, ua, style);
    this.vertex(b.x, b.y, b.z, nx, ny, nz, ub, style);
    this.vertex(c.x, c.y, c.z, nx, ny, nz, uc, style);
  }

  /** Flat quad a-b-c-d, counter-clockwise seen from outside; u from 0 (a/d) to `width` (b/c). */
  quad(a: V3, b: V3, c: V3, d: V3, width: number, style = this.surface.style): void {
    this.faceWidth = width;
    this.tri(a, b, c, 0, width, width, style);
    this.tri(a, c, d, 0, width, 0, style);
  }

  /**
   * Axis-aligned (in the current frame) box standing on `y0`.
   *
   * @param taper - Top size as a fraction of the bottom (1 = straight walls).
   * @param sides - Optional per-face surfaces: `px`, `nx`, `pz`, `nz`.
   */
  box(
    cx: number,
    y0: number,
    cz: number,
    w: number,
    h: number,
    d: number,
    opts: { taper?: number; bottom?: boolean; top?: boolean; sides?: Partial<Record<'px' | 'nx' | 'pz' | 'nz', Surface>> } = {},
  ): this {
    const t = opts.taper ?? 1;
    const x0 = cx - w / 2;
    const x1 = cx + w / 2;
    const z0 = cz - d / 2;
    const z1 = cz + d / 2;
    const tx0 = cx - (w * t) / 2;
    const tx1 = cx + (w * t) / 2;
    const tz0 = cz - (d * t) / 2;
    const tz1 = cz + (d * t) / 2;
    const y1 = y0 + h;
    const base = this.surface;
    const face = (key: 'px' | 'nx' | 'pz' | 'nz', fn: () => void): void => {
      const custom = opts.sides?.[key];
      if (custom) this.use(custom);
      fn();
      if (custom) this.use(base);
    };
    face('pz', () => this.quad(v3(x0, y0, z1), v3(x1, y0, z1), v3(tx1, y1, tz1), v3(tx0, y1, tz1), w));
    face('nz', () => this.quad(v3(x1, y0, z0), v3(x0, y0, z0), v3(tx0, y1, tz0), v3(tx1, y1, tz0), w));
    face('px', () => this.quad(v3(x1, y0, z1), v3(x1, y0, z0), v3(tx1, y1, tz0), v3(tx1, y1, tz1), d));
    face('nx', () => this.quad(v3(x0, y0, z0), v3(x0, y0, z1), v3(tx0, y1, tz1), v3(tx0, y1, tz0), d));
    if (opts.top !== false) this.quad(v3(tx0, y1, tz1), v3(tx1, y1, tz1), v3(tx1, y1, tz0), v3(tx0, y1, tz0), 0, this.plainStyle());
    // Raised boxes (cornices, canopies, entablatures) are seen from below.
    if (opts.bottom ?? y0 > 0.25) this.quad(v3(x0, y0, z0), v3(x1, y0, z0), v3(x1, y0, z1), v3(x0, y0, z1), 0, this.plainStyle());
    return this;
  }

  /** A lit glazed opening (doors, lobby glass): glowing panes in ink frames. */
  lamp(cx: number, y0: number, cz: number, w: number, h: number, d: number, intensity: number, pane = 0, color: number = C.doorGlow): this {
    const previous = this.surface;
    this.use({ color, style: S.Lamp, bay: intensity, storey: pane, y0, y1: y0 + h });
    this.box(cx, y0, cz, w, h, d, { top: false, bottom: false });
    this.surface = previous;
    this.color.setHex(previous.color);
    return this;
  }

  /**
   * Smooth rounded (superellipse) prism, optionally tapering, with u running
   * continuously around the perimeter so window bays flow round the curve.
   */
  roundedPrism(
    cx: number,
    cz: number,
    rx: number,
    rz: number,
    y0: number,
    y1: number,
    segments: number,
    opts: { power?: number; rotation?: number; topScale?: number } = {},
  ): this {
    const power = opts.power ?? 2.4;
    const rot = opts.rotation ?? 0;
    const topScale = opts.topScale ?? 1;
    const ring = (scale: number, y: number): V3[] => {
      const out: V3[] = [];
      for (let i = 0; i <= segments; i++) {
        const t = (i / segments) * Math.PI * 2;
        const c = Math.cos(t);
        const s = Math.sin(t);
        const px = rx * scale * Math.sign(c) * Math.abs(c) ** (2 / power);
        const pz = rz * scale * Math.sign(s) * Math.abs(s) ** (2 / power);
        out.push(v3(cx + px * Math.cos(rot) - pz * Math.sin(rot), y, cz + px * Math.sin(rot) + pz * Math.cos(rot)));
      }
      return out;
    };
    const bottom = ring(1, y0);
    const top = ring(topScale, y1);
    const us: number[] = [0];
    for (let i = 1; i <= segments; i++) us.push(us[i - 1] + bottom[i].distanceTo(bottom[i - 1]));
    const perimeter = us[segments];
    this.grid([bottom, top], (p) => v3(p.x - cx, 0, p.z - cz), [us, us], perimeter);
    const centre = v3(cx, y1, cz);
    const style = this.plainStyle();
    for (let i = 0; i < segments; i++) {
      const a = top[i];
      const b = top[i + 1];
      const n = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(centre, a));
      if (n.y > 0) this.tri(a, b, centre, 0, 0, 0, style);
      else this.tri(a, centre, b, 0, 0, 0, style);
    }
    return this;
  }

  /**
   * Vertical prism from a polygon ring in the current frame's x/z plane.
   * Any winding; walls face outward. u runs along each edge.
   */
  prism(ring: readonly [number, number][], y0: number, y1: number, caps: { top?: boolean; bottom?: boolean } = {}): this {
    let area = 0;
    for (let i = 0; i < ring.length; i++) {
      const [ax, az] = ring[i];
      const [bx, bz] = ring[(i + 1) % ring.length];
      area += ax * bz - bx * az;
    }
    // Positive shoelace (x right, z down) gives inward walls: reverse it.
    const pts = area > 0 ? [...ring].reverse() : [...ring];
    for (let i = 0; i < pts.length; i++) {
      const [ax, az] = pts[i];
      const [bx, bz] = pts[(i + 1) % pts.length];
      const length = Math.hypot(bx - ax, bz - az);
      if (length < 1e-4) continue;
      this.quad(v3(ax, y0, az), v3(bx, y0, bz), v3(bx, y1, bz), v3(ax, y1, az), length);
    }
    const contour = pts.map(([x, z]) => new THREE.Vector2(x, z));
    const faces = THREE.ShapeUtils.triangulateShape(contour, []);
    for (const [i, j, k] of faces) {
      const a = pts[i];
      const b = pts[j];
      const c = pts[k];
      const up = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]) < 0;
      if (caps.top !== false) {
        const [p, q, r] = up ? [a, b, c] : [a, c, b];
        this.tri(v3(p[0], y1, p[1]), v3(q[0], y1, q[1]), v3(r[0], y1, r[1]), 0, 0, 0, this.plainStyle());
      }
      if (caps.bottom) {
        const [p, q, r] = up ? [a, c, b] : [a, b, c];
        this.tri(v3(p[0], y0, p[1]), v3(q[0], y0, q[1]), v3(r[0], y0, r[1]), 0, 0, 0, this.plainStyle());
      }
    }
    return this;
  }

  /**
   * Cylinder / cone frustum around a vertical axis. Angle 0 points +Z,
   * increasing toward +X. u = arc length at the bottom radius.
   */
  cylinder(
    cx: number,
    y0: number,
    cz: number,
    r0: number,
    r1: number,
    h: number,
    segments: number,
    opts: { theta0?: number; thetaLength?: number; top?: boolean; bottom?: boolean; smooth?: boolean } = {},
  ): this {
    const theta0 = opts.theta0 ?? 0;
    const thetaLength = opts.thetaLength ?? Math.PI * 2;
    const smooth = opts.smooth ?? true;
    const y1 = y0 + h;
    const slope = (r0 - r1) / Math.max(h, 1e-6);
    const width = r0 * thetaLength;
    this.faceWidth = width;
    for (let i = 0; i < segments; i++) {
      const ta = theta0 + (thetaLength * i) / segments;
      const tb = theta0 + (thetaLength * (i + 1)) / segments;
      const sa = Math.sin(ta);
      const ca = Math.cos(ta);
      const sb = Math.sin(tb);
      const cb = Math.cos(tb);
      const a = v3(cx + r0 * sa, y0, cz + r0 * ca);
      const b = v3(cx + r0 * sb, y0, cz + r0 * cb);
      const c = v3(cx + r1 * sb, y1, cz + r1 * cb);
      const d = v3(cx + r1 * sa, y1, cz + r1 * ca);
      const ua = r0 * (ta - theta0);
      const ub = r0 * (tb - theta0);
      if (smooth) {
        const style = this.surface.style;
        const na = v3(sa, slope, ca).normalize();
        const nb = v3(sb, slope, cb).normalize();
        if (r1 > 1e-6) {
          this.vertex(a.x, a.y, a.z, na.x, na.y, na.z, ua, style);
          this.vertex(b.x, b.y, b.z, nb.x, nb.y, nb.z, ub, style);
          this.vertex(c.x, c.y, c.z, nb.x, nb.y, nb.z, ub, style);
          this.vertex(a.x, a.y, a.z, na.x, na.y, na.z, ua, style);
          this.vertex(c.x, c.y, c.z, nb.x, nb.y, nb.z, ub, style);
          this.vertex(d.x, d.y, d.z, na.x, na.y, na.z, ua, style);
        } else {
          const tm = (ta + tb) / 2;
          const nm = v3(Math.sin(tm), slope, Math.cos(tm)).normalize();
          this.vertex(a.x, a.y, a.z, na.x, na.y, na.z, ua, style);
          this.vertex(b.x, b.y, b.z, nb.x, nb.y, nb.z, ub, style);
          this.vertex(c.x, c.y, c.z, nm.x, nm.y, nm.z, (ua + ub) / 2, style);
        }
      } else if (r1 > 1e-6) {
        this.tri(a, b, c, ua, ub, ub);
        this.tri(a, c, d, ua, ub, ua);
      } else {
        this.tri(a, b, c, ua, ub, (ua + ub) / 2);
      }
      if (opts.top && r1 > 1e-6) this.tri(v3(cx, y1, cz), d, c, 0, 0, 0, this.plainStyle());
      if (opts.bottom) this.tri(v3(cx, y0, cz), b, a, 0, 0, 0, this.plainStyle());
    }
    return this;
  }

  /**
   * Surface of revolution from a profile of `[radius, y]` pairs (bottom to
   * top), smooth-shaded. Used for domes, capitals and finials.
   */
  lathe(cx: number, cz: number, profile: readonly [number, number][], segments: number): this {
    const rows: V3[][] = profile.map(([r, y]) => {
      const row: V3[] = [];
      for (let i = 0; i <= segments; i++) {
        const t = (Math.PI * 2 * i) / segments;
        row.push(v3(cx + r * Math.sin(t), y, cz + r * Math.cos(t)));
      }
      return row;
    });
    // Outward = away from the axis (profiles here never fold back inward).
    this.grid(rows, (p) => v3(p.x - cx, 0, p.z - cz), null, 1);
    return this;
  }

  /**
   * Smooth-shaded grid between consecutive rows of points (rows must have
   * equal length). Each quad is wound so its normal agrees with
   * `outward(quadCentre)`. `us` gives per-point u (else 0).
   */
  grid(rows: V3[][], outward: (centre: V3) => V3, us: number[][] | null, width: number): this {
    const cols = rows[0].length;
    const flat: number[] = [];
    for (const row of rows) for (const p of row) flat.push(p.x, p.y, p.z);
    const index: number[] = [];
    const centre = new THREE.Vector3();
    const n = new THREE.Vector3();
    for (let r = 0; r < rows.length - 1; r++) {
      for (let c = 0; c < cols - 1; c++) {
        const a = r * cols + c;
        const b = r * cols + c + 1;
        const d = (r + 1) * cols + c;
        const e = (r + 1) * cols + c + 1;
        const pa = rows[r][c];
        const pb = rows[r][c + 1];
        const pe = rows[r + 1][c + 1];
        const pd = rows[r + 1][c];
        centre.copy(pa).add(pb).add(pe).add(pd).multiplyScalar(0.25);
        n.subVectors(pb, pa).cross(new THREE.Vector3().subVectors(pd, pa));
        if (n.lengthSq() < 1e-12) n.subVectors(pe, pb).cross(new THREE.Vector3().subVectors(pd, pb));
        if (n.dot(outward(centre)) >= 0) index.push(a, b, e, a, e, d);
        else index.push(a, e, b, a, d, e);
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(flat, 3));
    geometry.setIndex(index);
    geometry.computeVertexNormals();
    const normal = geometry.getAttribute('normal');
    this.faceWidth = width;
    const style = this.surface.style;
    for (const i of index) {
      const r = Math.floor(i / cols);
      const c = i % cols;
      this.vertex(flat[i * 3], flat[i * 3 + 1], flat[i * 3 + 2], normal.getX(i), normal.getY(i), normal.getZ(i), us ? us[r][c] : 0, style);
    }
    geometry.dispose();
    return this;
  }

  /**
   * Sweeps a per-sample cross-section (rings[k] = profile points at sample
   * k, same count) into one smooth strip per profile edge, so edges stay
   * crisp (toon-friendly) while each face is smooth along the sweep.
   */
  sweep(rings: V3[][], closed: boolean): this {
    const count = rings[0].length;
    const edges = closed ? count : count - 1;
    const centres = rings.map((ring) => ring.reduce((sum, p) => sum.add(p), new THREE.Vector3()).multiplyScalar(1 / ring.length));
    for (let e = 0; e < edges; e++) {
      const i = e;
      const j = (e + 1) % count;
      const rows = rings.map((ring) => [ring[i], ring[j]]);
      // Outward = away from the nearest ring centre (rings are convex-ish).
      const outward = (p: V3): V3 => {
        let best = centres[0];
        let bestD = Infinity;
        for (const c of centres) {
          const d = c.distanceToSquared(p);
          if (d < bestD) {
            bestD = d;
            best = c;
          }
        }
        return p.clone().sub(best);
      };
      // u along the sweep (metres), so window bands could follow it.
      const us: number[][] = [];
      let along = 0;
      rows.forEach((row, k) => {
        if (k > 0) along += row[0].distanceTo(rows[k - 1][0]);
        us.push([along, along]);
      });
      // Transpose to rows along the sweep: grid wants rows of equal length.
      this.grid(rows.length > 1 ? transposePairs(rows) : rows, outward, transposePairs(us), along);
    }
    return this;
  }

  /** Straight round rod between two points (cables, poles, legs). */
  rod(a: V3, b: V3, radius: number, sides = 5): this {
    const dir = new THREE.Vector3().subVectors(b, a);
    const length = dir.length();
    if (length < 1e-4) return this;
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
    const m = new THREE.Matrix4().compose(a, q, new THREE.Vector3(1, 1, 1));
    this.xf.with(m, () => this.cylinder(0, 0, 0, radius, radius, length, sides));
    return this;
  }

  /** Imports a three geometry (e.g. a torus) with the current surface. */
  geometry(source: THREE.BufferGeometry, m: THREE.Matrix4): this {
    const g = source.index ? source.toNonIndexed() : source;
    const pos = g.getAttribute('position');
    const nrm = g.getAttribute('normal');
    this.faceWidth = 1;
    const style = this.surface.style;
    this.xf.with(m, () => {
      for (let i = 0; i < pos.count; i++) {
        this.vertex(pos.getX(i), pos.getY(i), pos.getZ(i), nrm.getX(i), nrm.getY(i), nrm.getZ(i), 0, style);
      }
    });
    if (g !== source) g.dispose();
    source.dispose();
    return this;
  }

  /** Disc/cylinder whose axis points along +Z (clock faces). */
  cylinderZ(cx: number, cy: number, cz: number, radius: number, depth: number, segments: number): this {
    const m = new THREE.Matrix4().makeRotationX(Math.PI / 2).setPosition(cx, cy, cz);
    this.xf.with(m, () => this.cylinder(0, 0, 0, radius, radius, depth, segments, { top: true }));
    return this;
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.normals, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.colors, 3));
    g.setAttribute('aLmUv', new THREE.Float32BufferAttribute(this.uvs, 2));
    g.setAttribute('aLmWin', new THREE.Float32BufferAttribute(this.win, 4));
    g.setAttribute('aLmWin2', new THREE.Float32BufferAttribute(this.win2, 4));
    g.setAttribute('aLmFlood', new THREE.Float32BufferAttribute(this.flood, 1));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

/** rows[k] = [p_i, p_j] → two rows (one per edge endpoint) running along k. */
function transposePairs<T>(rows: T[][]): T[][] {
  return [rows.map((r) => r[0]), rows.map((r) => r[1])];
}

/** Unlit festive bulbs: octahedra with HDR vertex colours and a chase phase. */
class BulbBuilder {
  private readonly positions: number[] = [];
  private readonly colors: number[] = [];
  private readonly chase: number[] = [];
  private readonly p = new THREE.Vector3();
  count = 0;

  constructor(
    private readonly xf: Xform,
    /** Spacing multiplier (mobile spaces bulbs further apart). */
    readonly spacingScale: number,
  ) {}

  /** One bulb at `at` (current frame). `phase` ≥ 0 makes it chase (marquee). */
  add(at: V3, color: THREE.Color, size = 0.24, phase = -1): void {
    const c = this.p.copy(at).applyMatrix4(this.xf.matrix);
    const s = size;
    const verts = [
      [s, 0, 0], [-s, 0, 0], [0, s * 1.2, 0], [0, -s * 1.2, 0], [0, 0, s], [0, 0, -s],
    ];
    const faces = [
      [0, 2, 4], [4, 2, 1], [1, 2, 5], [5, 2, 0], [4, 3, 0], [1, 3, 4], [5, 3, 1], [0, 3, 5],
    ];
    for (const face of faces) {
      for (const vi of face) {
        const [x, y, z] = verts[vi];
        this.positions.push(c.x + x, c.y + y, c.z + z);
        this.colors.push(color.r, color.g, color.b);
        this.chase.push(phase);
      }
    }
    this.count++;
  }

  /** Bulbs along a polyline at roughly `spacing` metres, cycling `palette`. */
  line(points: readonly V3[], spacing: number, palette: readonly THREE.Color[], opts: { size?: number; chase?: boolean; offset?: number } = {}): void {
    const step = spacing * this.spacingScale;
    let total = 0;
    for (let i = 1; i < points.length; i++) total += points[i].distanceTo(points[i - 1]);
    const n = Math.max(1, Math.round(total / step));
    const at = new THREE.Vector3();
    for (let k = 0; k <= n; k++) {
      pointAlong(points, (k / n) * total, at);
      const index = k + (opts.offset ?? 0);
      this.add(at, palette[index % palette.length], opts.size, opts.chase ? (index % 3) / 3 : -1);
    }
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.colors, 3));
    g.setAttribute('aChase', new THREE.Float32BufferAttribute(this.chase, 1));
    g.computeBoundingSphere();
    return g;
  }

  get triangleCount(): number {
    return this.positions.length / 9;
  }
}

/** Point at arc length `distance` along a polyline. */
function pointAlong(points: readonly V3[], distance: number, out: V3): V3 {
  let left = distance;
  for (let i = 1; i < points.length; i++) {
    const length = points[i].distanceTo(points[i - 1]);
    if (left <= length || i === points.length - 1) {
      return out.lerpVectors(points[i - 1], points[i], length > 0 ? Math.min(1, left / length) : 0);
    }
    left -= length;
  }
  return out.copy(points[0]);
}

/** A hanging swag (parabolic sag) between two points, sampled. */
function swag(a: V3, b: V3, sag: number, samples = 10): V3[] {
  const out: V3[] = [];
  for (let i = 0; i <= samples; i++) {
    const t = i / samples;
    out.push(new THREE.Vector3().lerpVectors(a, b, t).add(v3(0, -sag * 4 * t * (1 - t), 0)));
  }
  return out;
}

/** Sign atlas regions (pixels in a 1024² canvas). */
const SIGN_REGIONS = {
  marquee: { x: 0, y: 0, w: 1024, h: 128 },
  ghost: { x: 0, y: 128, w: 1024, h: 200 },
  station: { x: 0, y: 328, w: 1024, h: 104 },
  bmo: { x: 0, y: 432, w: 1024, h: 104 },
  blade: { x: 0, y: 536, w: 120, h: 488 },
  esplanade: { x: 128, y: 536, w: 896, h: 104 },
  fortGarry: { x: 128, y: 640, w: 896, h: 96 },
  forks: { x: 128, y: 736, w: 896, h: 96 },
  erc: { x: 128, y: 832, w: 896, h: 96 },
  johnston: { x: 128, y: 928, w: 896, h: 96 },
} as const;
type SignRegion = keyof typeof SIGN_REGIONS;
const SIGN_ATLAS_SIZE = 1024;

/** Textured sign quads into one atlas (unlit; vertex colour = brightness). */
class SignBuilder {
  private readonly positions: number[] = [];
  private readonly uvs: number[] = [];
  private readonly colors: number[] = [];
  private readonly p = new THREE.Vector3();

  constructor(private readonly xf: Xform) {}

  /** A sign facing `yaw` (current frame), centred at `centre`. */
  quad(centre: V3, width: number, height: number, yaw: number, region: SignRegion, brightness: number): void {
    const r = SIGN_REGIONS[region];
    const u0 = r.x / SIGN_ATLAS_SIZE;
    const u1 = (r.x + r.w) / SIGN_ATLAS_SIZE;
    const v1 = 1 - r.y / SIGN_ATLAS_SIZE;
    const v0 = 1 - (r.y + r.h) / SIGN_ATLAS_SIZE;
    const rx = Math.cos(yaw);
    const rz = -Math.sin(yaw);
    const corners: [number, number, number, number][] = [
      [-1, -1, u0, v0], [1, -1, u1, v0], [1, 1, u1, v1], [-1, -1, u0, v0], [1, 1, u1, v1], [-1, 1, u0, v1],
    ];
    for (const [sx, sy, u, v] of corners) {
      const p = this.p
        .set(centre.x + (rx * sx * width) / 2, centre.y + (sy * height) / 2, centre.z + (rz * sx * width) / 2)
        .applyMatrix4(this.xf.matrix);
      this.positions.push(p.x, p.y, p.z);
      this.uvs.push(u, v);
      this.colors.push(brightness, brightness, brightness);
    }
  }

  get empty(): boolean {
    return this.positions.length === 0;
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uvs, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.colors, 3));
    g.computeBoundingSphere();
    return g;
  }
}

/** Everything a landmark builder draws into. */
interface Kit {
  geo: GeoBuilder;
  /** Thin parts (stay cables) drawn without ink outlines, which would swallow them. */
  fine: GeoBuilder;
  bulbs: BulbBuilder;
  signs: SignBuilder;
  xf: Xform;
  /** True for the full-detail (desktop) build. */
  high: boolean;
  /** Collected colliders in the model frame. */
  colliders: LandmarkCollider[];
}

/** Adds a model-frame box collider. */
function collider(kit: Kit, x: number, z: number, halfX: number, halfZ: number, height: number, yaw = 0): void {
  kit.colliders.push({ x, z, halfX, halfZ, height, yaw });
}

// -----------------------------------------------------------------------------
// Festive helpers
// -----------------------------------------------------------------------------

/**
 * A chunky wreath with a red bow and glowing berries, facing `yaw` (current
 * frame) with its centre at `c`.
 */
function wreath(kit: Kit, c: V3, yaw: number, radius: number): void {
  const { geo, bulbs } = kit;
  const tube = radius * 0.32;
  geo.use({ color: C.wreath, style: S.NoSnow });
  geo.geometry(new THREE.TorusGeometry(radius, tube, 6, kit.high ? 14 : 10), placeMatrix(c.x, c.y, c.z, yaw));
  // Bow at the bottom: two tilted loops (boxes) and a knot.
  const m = placeMatrix(c.x, c.y, c.z, yaw);
  kit.xf.with(m, () => {
    geo.use({ color: C.bow, style: S.NoSnow });
    const by = -radius;
    const front = tube * 0.9;
    kit.xf.with(new THREE.Matrix4().makeRotationZ(0.5).setPosition(-radius * 0.32, by, front), () =>
      geo.box(0, -radius * 0.14, 0, radius * 0.62, radius * 0.28, tube * 0.5),
    );
    kit.xf.with(new THREE.Matrix4().makeRotationZ(-0.5).setPosition(radius * 0.32, by, front), () =>
      geo.box(0, -radius * 0.14, 0, radius * 0.62, radius * 0.28, tube * 0.5),
    );
    geo.box(0, by - radius * 0.62, front, radius * 0.16, radius * 0.6, tube * 0.4);
    geo.box(0, by - radius * 0.14, front + 0.02, radius * 0.24, radius * 0.28, tube * 0.6);
    // Berries / bulbs around the ring.
    const berries = kit.high ? 8 : 5;
    for (let i = 0; i < berries; i++) {
      const t = (i / berries) * Math.PI * 2 + 0.4;
      bulbs.add(v3(Math.cos(t) * radius, Math.sin(t) * radius, tube * 0.9), i % 2 ? BULB_GOLD : BULB_RED, Math.max(0.12, radius * 0.1));
    }
  });
}

/** Evergreen garland swag with bulbs between two points (current frame). */
function garland(kit: Kit, a: V3, b: V3, sag: number, radius: number, palette: readonly THREE.Color[] = FESTIVE, spacing = 1.0): void {
  const points = swag(a, b, sag, 8);
  kit.geo.use({ color: C.wreath, style: S.NoSnow });
  for (let i = 1; i < points.length; i++) kit.geo.rod(points[i - 1], points[i], radius, 5);
  // Bulbs must outsize the rod (a pentagon of inradius 0.8 r) or they vanish inside it.
  kit.bulbs.line(points, spacing, palette, { size: Math.max(0.2, radius * 1.3) });
}

/** A closed rectangle of points at height y (current frame). */
function rectLoop(cx: number, cz: number, w: number, d: number, y: number): V3[] {
  return [v3(cx - w / 2, y, cz + d / 2), v3(cx + w / 2, y, cz + d / 2), v3(cx + w / 2, y, cz - d / 2), v3(cx - w / 2, y, cz - d / 2), v3(cx - w / 2, y, cz + d / 2)];
}

/** Bay count / width that a face of `width` gets for a target bay (matches the shader). */
function fittedBay(width: number, target: number): { count: number; size: number } {
  const count = Math.max(1, Math.round(width / target));
  return { count, size: width / count };
}

/** Ionic/Corinthian-ish column standing at (x, y0, z): base, tapered shaft, flared capital (`flood`: see {@link Surface}). */
function column(kit: Kit, x: number, y0: number, z: number, height: number, radius: number, color: number, flood = 0): void {
  const { geo } = kit;
  const seg = kit.high ? 12 : 8;
  geo.use({ color, flood });
  geo.box(x, y0, z, radius * 2.5, 0.5, radius * 2.5);
  geo.cylinder(x, y0 + 0.5, z, radius * 1.15, radius * 1.05, 0.35, seg);
  const shaft = height - 0.5 - 0.35 - 1.3;
  geo.cylinder(x, y0 + 0.85, z, radius, radius * 0.86, shaft, seg);
  const capY = y0 + 0.85 + shaft;
  geo.lathe(x, z, [[radius * 0.86, capY], [radius * 1.05, capY + 0.45], [radius * 1.45, capY + 0.85]], seg);
  geo.box(x, capY + 0.85, z, radius * 3.1, 0.45, radius * 3.1);
}

/**
 * Offsets a plan ring (current frame, any winding) outward by `d` metres with
 * mitred corners. Miters are capped at 2.5 d so sharp notches in a real OSM
 * footprint don't spike: cornices and belt courses that follow the lot.
 */
function offsetRing(ring: readonly [number, number][], d: number): [number, number][] {
  let area = 0;
  for (let i = 0; i < ring.length; i++) {
    const [ax, az] = ring[i];
    const [bx, bz] = ring[(i + 1) % ring.length];
    area += ax * bz - bx * az;
  }
  const sign = area > 0 ? 1 : -1;
  const normals = ring.map(([ax, az], i) => {
    const [bx, bz] = ring[(i + 1) % ring.length];
    const length = Math.hypot(bx - ax, bz - az) || 1;
    return [(sign * (bz - az)) / length, (sign * (ax - bx)) / length] as const;
  });
  return ring.map(([x, z], i): [number, number] => {
    const [px, pz] = normals[(i + ring.length - 1) % ring.length];
    const [nx, nz] = normals[i];
    let mx = px + nx;
    let mz = pz + nz;
    const ml = Math.hypot(mx, mz);
    if (ml < 1e-6) {
      mx = nx;
      mz = nz;
    } else {
      mx /= ml;
      mz /= ml;
    }
    const k = Math.min(2.5, 1 / Math.max(0.2, mx * nx + mz * nz));
    return [x + mx * d * k, z + mz * d * k];
  });
}

/**
 * Roof over a w × d rectangle (current frame) with eaves at `y0`, rising `h`.
 * The top is the rectangle inset `ix` (x) / `iz` (z): iz = d/2 gives a ridge
 * along X (ix = 0: vertical gable ends, ix > 0: hipped ends); smaller insets
 * give a mansard with a flat (snowy) deck. Degenerate faces become triangles.
 */
function roof(geo: GeoBuilder, cx: number, cz: number, w: number, d: number, y0: number, h: number, ix: number, iz: number): void {
  const x0 = cx - w / 2;
  const x1 = cx + w / 2;
  const z0 = cz - d / 2;
  const z1 = cz + d / 2;
  const y1 = y0 + h;
  const tx0 = x0 + ix;
  const tx1 = x1 - ix;
  const tz0 = z0 + iz;
  const tz1 = z1 - iz;
  const ridgeX = tx1 - tx0 < 1e-3;
  const ridgeZ = tz1 - tz0 < 1e-3;
  const face = (a: V3, b: V3, c: V3, e: V3, width: number, collapsed: boolean): void => {
    if (collapsed) geo.tri(a, b, c, 0, width, width / 2);
    else geo.quad(a, b, c, e, width);
  };
  face(v3(x0, y0, z1), v3(x1, y0, z1), v3(tx1, y1, tz1), v3(tx0, y1, tz1), w, ridgeX);
  face(v3(x1, y0, z0), v3(x0, y0, z0), v3(tx0, y1, tz0), v3(tx1, y1, tz0), w, ridgeX);
  face(v3(x1, y0, z1), v3(x1, y0, z0), v3(tx1, y1, tz0), v3(tx1, y1, tz1), d, ridgeZ);
  face(v3(x0, y0, z0), v3(x0, y0, z1), v3(tx0, y1, tz1), v3(tx0, y1, tz0), d, ridgeZ);
  if (!ridgeX && !ridgeZ) geo.quad(v3(tx0, y1, tz1), v3(tx1, y1, tz1), v3(tx1, y1, tz0), v3(tx0, y1, tz0), 0);
}

/**
 * Châteauesque wall dormer facing +Z (current frame): a stone face rising
 * through the eave at z = `face`, a lit casement, and a steep little gable
 * roof running back into the main roof.
 */
function dormer(kit: Kit, x: number, y0: number, face: number, w: number, h: number, depth: number, stone: number, roofColor: number, flood = 0): void {
  const { geo } = kit;
  geo.use({ color: stone, flood }).box(x, y0, face - depth / 2, w, h, depth, { top: false, bottom: false });
  const gable = w * 0.75;
  kit.xf.with(placeMatrix(x, 0, face - depth / 2, Math.PI / 2), () => {
    geo.use({ color: roofColor, style: S.NoSnow, flood });
    roof(geo, 0, 0, depth + 0.3, w + 0.36, y0 + h, gable, 0, (w + 0.36) / 2);
  });
  // Stone gable face with a finial, then the lit window.
  geo.use({ color: stone, flood });
  geo.tri(v3(x - w / 2, y0 + h, face + 0.16), v3(x + w / 2, y0 + h, face + 0.16), v3(x, y0 + h + gable * 0.96, face + 0.16));
  geo.cylinder(x, y0 + h + gable * 0.9, face + 0.1, 0.12, 0.02, 0.9, 4, { smooth: false });
  geo.lamp(x, y0 + h * 0.18, face + 0.02, w * 0.52, h * 0.66, 0.1, 0.95, 0.55);
}

/**
 * Faces triangle a-b-c toward `toward` (flips the winding when needed), so
 * hand-built panels never end up inside-out.
 */
function facedTri(geo: GeoBuilder, a: V3, b: V3, c: V3, toward: V3): void {
  const n = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a));
  if (n.dot(toward) >= 0) geo.tri(a, b, c);
  else geo.tri(a, c, b);
}

/**
 * Stone wall panel (current frame: x across, y up, thickness along z centred
 * on `z`) pierced by a round opening of radius `r` centred at (0, `cy`):
 * four blocks round the hole's bounding square, quarter-circle fillets in its
 * corners and a reveal lining the opening, all one solid surface.
 */
function piercedPanel(geo: GeoBuilder, w: number, h: number, z: number, thickness: number, cy: number, r: number, segments: number): void {
  const t = thickness;
  geo.box(0, 0, z, w, cy - r, t, { top: false });
  geo.box(0, cy + r, z, w, h - cy - r, t, { bottom: false });
  const sideW = w / 2 - r;
  geo.box(-r - sideW / 2, cy - r, z, sideW, 2 * r, t, { top: false, bottom: false });
  geo.box(r + sideW / 2, cy - r, z, sideW, 2 * r, t, { top: false, bottom: false });
  const zf = z + t / 2;
  const zb = z - t / 2;
  const quarter = Math.max(2, Math.round(segments / 4));
  for (const [sx, sy] of [[1, 1], [-1, 1], [-1, -1], [1, -1]] as const) {
    const start = Math.atan2(sy, sx) - Math.PI / 4;
    for (let k = 0; k < quarter; k++) {
      const a0 = start + (k / quarter) * (Math.PI / 2);
      const a1 = start + ((k + 1) / quarter) * (Math.PI / 2);
      const p0 = [r * Math.cos(a0), cy + r * Math.sin(a0)] as const;
      const p1 = [r * Math.cos(a1), cy + r * Math.sin(a1)] as const;
      const corner = [sx * r, cy + sy * r] as const;
      facedTri(geo, v3(corner[0], corner[1], zf), v3(p0[0], p0[1], zf), v3(p1[0], p1[1], zf), v3(0, 0, 1));
      facedTri(geo, v3(corner[0], corner[1], zb), v3(p0[0], p0[1], zb), v3(p1[0], p1[1], zb), v3(0, 0, -1));
      // Reveal: faces the opening's axis.
      const inward = v3(-(p0[0] + p1[0]) / 2, cy - (p0[1] + p1[1]) / 2, 0);
      facedTri(geo, v3(p0[0], p0[1], zf), v3(p1[0], p1[1], zf), v3(p1[0], p1[1], zb), inward);
      facedTri(geo, v3(p0[0], p0[1], zf), v3(p1[0], p1[1], zb), v3(p0[0], p0[1], zb), inward);
    }
  }
}

/**
 * Bulb outline of a round-headed arch (current frame, in the plane z = `z`):
 * up one jamb from `yFoot`, over the semicircle springing at `ySpring`, and
 * down the other.
 */
function archOutline(cx: number, z: number, radius: number, yFoot: number, ySpring: number): V3[] {
  const points: V3[] = [v3(cx - radius, yFoot, z)];
  for (let i = 0; i <= 10; i++) {
    const a = Math.PI - (i / 10) * Math.PI;
    points.push(v3(cx + radius * Math.cos(a), ySpring + radius * Math.sin(a), z));
  }
  points.push(v3(cx + radius, yFoot, z));
  return points;
}

// =============================================================================
// Landmarks
// =============================================================================

/** Union Bank Tower (1904): Chicago-school tripartite tower with a heavy cornice. */
function buildUnionBankTower(kit: Kit): void {
  const { geo, bulbs } = kit;
  const W = 21.6;
  const D = 36.4;
  // Base: two storeys of stone with big shop/banking-hall windows.
  geo.use({ color: C.tyndallWarm, style: S.Rect, bay: 4.4, storey: 4.1, y0: 0.4, y1: 8, seed: 11, lit: 0.6 });
  geo.box(0, 0, 0, W + 0.8, 8, D + 0.8);
  geo.use({ color: C.tyndall }).box(0, 8, 0, W + 1.6, 0.7, D + 1.6);
  // Shaft: eight storeys of tan brick, punched windows.
  geo.use({ color: C.brickTan, style: S.Rect, bay: 2.7, storey: 3.4, y0: 8.7, y1: 35.8, seed: 12, lit: 0.3 });
  geo.box(0, 8.7, 0, W, 27.1, D);
  // Corner piers (brick, proud) give the tower its vertical spring.
  geo.use({ color: 0x956a45 });
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) geo.box((sx * W) / 2, 8.7, (sz * D) / 2, 1.6, 27.1, 1.6);
  // Attic storey with arched windows, then the overhanging cornice.
  geo.use({ color: C.tyndall, style: S.Arch, bay: 2.7, storey: 3.6, y0: 35.8, y1: 39.4, seed: 13, lit: 0.35 });
  geo.box(0, 35.8, 0, W + 0.6, 3.6, D + 0.6);
  geo.use({ color: 0xa48e6c }).box(0, 39.4, 0, W + 1.4, 0.6, D + 1.4);
  geo.use({ color: 0x8f7a5f }).box(0, 40.0, 0, W + 3.0, 1.1, D + 3.0);
  geo.use({ color: C.brickTan }).box(0, 41.1, 0, W, 1.1, D);
  // Roof penthouse + flagpole.
  geo.use({ color: 0x8a6a4c }).box(-3, 42.2, -6, 7, 3.2, 7);
  geo.use({ color: C.iron }).rod(v3(0, 42.2, D / 2 - 2), v3(0, 49, D / 2 - 2), 0.12);
  geo.use({ color: C.bow, style: S.NoSnow }).box(1.1, 47.4, D / 2 - 2, 2.2, 1.3, 0.08);
  geo.use({ color: C.white, style: S.NoSnow }).box(1.1, 47.4, D / 2 - 2, 0.9, 1.3, 0.1);
  // Entrance on the Main Street end: stone portal, lit doors, wreath.
  const front = D / 2 + 0.4;
  geo.use({ color: C.tyndall }).box(0, 0, front + 0.35, 6.4, 7.0, 0.7);
  geo.lamp(0, 0, front + 0.75, 3.4, 4.6, 0.1, 1.0, 1.15);
  geo.use({ color: C.tyndallShade }).box(0, 4.6, front + 0.72, 3.8, 0.4, 0.16);
  wreath(kit, v3(0, 5.9, front + 0.85), 0, 0.85);
  garland(kit, v3(-3.2, 7.0, front + 0.8), v3(3.2, 7.0, front + 0.8), 0.7, 0.2);
  // String lights under the cornice, all round.
  bulbs.line(rectLoop(0, 0, W + 3.2, D + 3.2, 39.85), 1.15, FESTIVE, { size: 0.22 });
  bulbs.line(rectLoop(0, 0, W + 1.8, D + 1.8, 8.55), 1.3, WARM_GOLD, { size: 0.2 });
  collider(kit, 0, 0, W / 2 + 0.8, D / 2 + 1.2, 43.3);
}

/** J. H. Ashdown Warehouse: six-storey brick warehouse, water tower, ghost sign. */
function buildAshdownWarehouse(kit: Kit): void {
  const { geo, bulbs, signs } = kit;
  const W = 77.4;
  const D = 40.8;
  const bodyTop = 22.8;
  // Pick bays so the piers fall exactly on bay boundaries every 3 bays.
  const frontBays = fittedBay(W, 3.3 * 3);
  const sideBays = fittedBay(D, 3.3 * 3);
  const frontBay = frontBays.size / 3;
  const sideBay = sideBays.size / 3;
  geo.use({ color: C.stoneBase, style: S.Rect, bay: 3.4, storey: 4.6, y0: 0.3, y1: 4.6, seed: 21, lit: 0.5 });
  geo.box(0, 0, 0, W + 0.6, 4.6, D + 0.6);
  geo.use({ color: 0x9a8a70 }).box(0, 4.4, 0, W + 1.0, 0.5, D + 1.0);
  const body: Surface = { color: C.brickRed, style: S.Arch, bay: frontBay, storey: 3.64, y0: 4.9, y1: bodyTop, seed: 22, lit: 0.22 };
  const side: Surface = { ...body, bay: sideBay };
  // East wall (open; the west one abuts a neighbour): upper floors left blank for the painted sign.
  const signWall: Surface = { ...side, y1: 15.8 };
  geo.use(body).box(0, 4.9, 0, W, bodyTop - 4.9, D, { sides: { px: signWall, nx: side } });
  // Brick piers every three bays.
  geo.use({ color: 0x7a3a29 });
  for (let i = 0; i <= frontBays.count; i++) {
    const x = -W / 2 + i * frontBays.size;
    geo.box(x, 4.9, D / 2 + 0.1, 1.0, bodyTop - 4.9, 0.6);
    geo.box(x, 4.9, -D / 2 - 0.1, 1.0, bodyTop - 4.9, 0.6);
  }
  for (let i = 1; i < sideBays.count; i++) {
    const z = -D / 2 + i * sideBays.size;
    geo.box(W / 2 + 0.1, 4.9, z, 0.6, 15.8 - 4.9, 1.0); // stops under the painted sign
    geo.box(-W / 2 - 0.1, 4.9, z, 0.6, bodyTop - 4.9, 1.0);
  }
  // Corbel table, cornice, parapet.
  geo.use({ color: C.brickDark }).box(0, bodyTop, 0, W + 0.8, 0.8, D + 0.8);
  geo.use({ color: 0x5e2c20 }).box(0, bodyTop + 0.8, 0, W + 2.0, 1.2, D + 2.0);
  geo.use({ color: C.brickRed }).box(0, bodyTop + 2.0, 0, W, 1.3, D);
  // Raised name panel over the centre of the front.
  geo.use({ color: C.brickRed }).box(0, bodyTop + 3.3, D / 2 - 0.6, 16, 2.0, 1.2);
  geo.use({ color: 0x5e2c20 }).box(0, bodyTop + 5.3, D / 2 - 0.6, 16.8, 0.5, 1.6);
  // Rooftop water tower (on-style: the reference's skyline staple).
  const tx = W / 2 - 12;
  const tz = -D / 2 + 9;
  const roof = bodyTop + 3.3;
  geo.use({ color: C.iron });
  for (const [lx, lz] of [[-1.8, -1.8], [1.8, -1.8], [1.8, 1.8], [-1.8, 1.8]] as const) {
    geo.rod(v3(tx + lx * 1.15, roof, tz + lz * 1.15), v3(tx + lx, roof + 4.2, tz + lz), 0.18, 4);
  }
  geo.rod(v3(tx - 2, roof + 2.0, tz - 2), v3(tx + 2, roof + 2.0, tz + 2), 0.08, 4);
  geo.rod(v3(tx + 2, roof + 2.0, tz - 2), v3(tx - 2, roof + 2.0, tz + 2), 0.08, 4);
  geo.use({ color: C.wood, style: S.NoSnow }).cylinder(tx, roof + 4.2, tz, 2.8, 2.7, 3.8, kit.high ? 14 : 10, { bottom: true });
  geo.use({ color: C.iron, style: S.NoSnow });
  geo.cylinder(tx, roof + 5.0, tz, 2.86, 2.86, 0.18, kit.high ? 14 : 10);
  geo.cylinder(tx, roof + 6.9, tz, 2.8, 2.8, 0.18, kit.high ? 14 : 10);
  geo.use({ color: 0x5a4a3a }).cylinder(tx, roof + 8.0, tz, 3.1, 0.2, 1.8, kit.high ? 14 : 10, { bottom: true });
  // Ghost sign on the east wall + name on the parapet panel.
  signs.quad(v3(W / 2 + 0.08, 19.3, 0), D - 6, 5.6, Math.PI / 2, 'ghost', 0.62);
  signs.quad(v3(0, bodyTop + 4.3, D / 2 + 0.03), 14.6, 1.4, 0, 'ghost', 0.62);
  // Festive: wreaths between piers on the front, garland swags over the shop floor.
  const wreathRow = kit.high ? [2, 4, 6] : [3, 5];
  for (const i of wreathRow) {
    if (i >= frontBays.count) continue;
    const x = -W / 2 + (i + 0.5) * frontBays.size;
    wreath(kit, v3(x, 20.3, D / 2 + 0.45), 0, 1.1);
  }
  for (let i = 0; i < frontBays.count; i++) {
    const xa = -W / 2 + i * frontBays.size + 0.6;
    const xb = -W / 2 + (i + 1) * frontBays.size - 0.6;
    garland(kit, v3(xa, 4.7, D / 2 + 0.5), v3(xb, 4.7, D / 2 + 0.5), 0.8, 0.2, FESTIVE, 1.1);
  }
  bulbs.line([v3(-W / 2 - 1, bodyTop + 0.75, D / 2 + 1.05), v3(W / 2 + 1, bodyTop + 0.75, D / 2 + 1.05)], 1.2, FESTIVE, { size: 0.22 });
  collider(kit, 0, 0, W / 2 + 0.6, D / 2 + 0.6, bodyTop + 3.3);
}

/** Pantages Playhouse (1914): terracotta front, chasing marquee, blade sign. */
function buildPantages(kit: Kit): void {
  const { geo, bulbs, signs } = kit;
  const FW = 36;
  const fz0 = 21.5;
  const fz1 = 30.5;
  const fd = fz1 - fz0;
  const fc = (fz0 + fz1) / 2;
  // Auditorium and fly tower in red brick behind the terracotta front.
  geo.use({ color: C.brickTheatre, style: S.Rect, bay: 6.5, storey: 5, y0: 2, y1: 13.5, seed: 31, lit: 0.12 });
  geo.box(0, 0, -1, 46, 15, 45);
  geo.use({ color: 0x7a4535 }).box(0, 15, -1, 46.8, 0.8, 45.8);
  geo.use({ color: 0x8f5240 }).box(0, 0, -21, 32, 22.5, 19);
  geo.use({ color: 0x6e3a2c }).box(0, 22.5, -21, 32.8, 0.8, 19.8);
  // Terracotta façade block.
  geo.use({ color: C.terracotta, style: S.Rect, bay: 3.2, storey: 5, y0: 0.4, y1: 5, seed: 32, lit: 0.85 });
  geo.box(0, 0, fc, FW, 5, fd);
  geo.use({ color: C.terracotta, style: S.BigArch, bay: FW / 3, storey: 9, y0: 5.8, y1: 14.2, seed: 33, lit: 0.75 });
  geo.box(0, 5, fc, FW, 9.6, fd);
  // Gilded pilasters.
  geo.use({ color: C.gold });
  for (const x of [-FW / 2, -FW / 6, FW / 6, FW / 2]) geo.box(x, 5, fz1 + 0.1, 1.3, 9.6, 0.7);
  // Entablature, cornice, stepped crest.
  geo.use({ color: 0xd8c7a2 }).box(0, 14.6, fc, FW + 0.8, 1.0, fd + 0.8);
  geo.use({ color: C.gold }).box(0, 15.6, fc, FW + 2.0, 0.8, fd + 2.0);
  geo.use({ color: C.terracotta }).box(0, 16.4, fz1 - 1.2, FW, 1.2, 2.4);
  geo.use({ color: C.terracotta }).box(0, 17.6, fz1 - 1.0, 13, 2.2, 2.0);
  geo.use({ color: C.gold }).box(0, 19.8, fz1 - 1.0, 13.8, 0.5, 2.4);
  geo.use({ color: C.terracotta }).box(0, 20.3, fz1 - 0.9, 5.4, 1.5, 1.8);
  geo.use({ color: C.gold }).box(0, 21.8, fz1 - 0.9, 6.0, 0.4, 2.2);
  // Marquee canopy: deep red box, lit soffit, chasing bulbs on its fascia.
  const mz0 = fz1;
  const mz1 = fz1 + 4.6;
  const mw = 18;
  geo.use({ color: C.marqueeRed }).box(0, 4.7, (mz0 + mz1) / 2, mw, 1.5, mz1 - mz0);
  geo.use({ color: C.doorGlow, style: S.Lamp, bay: 0.9 }).box(0, 4.62, (mz0 + mz1) / 2, mw - 0.6, 0.08, mz1 - mz0 - 0.4);
  geo.use({ color: C.gold }).box(0, 6.2, mz1 - 0.2, mw + 0.2, 0.3, 0.5);
  geo.use({ color: C.iron });
  geo.rod(v3(-mw / 2 + 1, 6.2, mz1 - 0.3), v3(-mw / 2 + 1, 10.8, fz1 + 0.2), 0.07, 4);
  geo.rod(v3(mw / 2 - 1, 6.2, mz1 - 0.3), v3(mw / 2 - 1, 10.8, fz1 + 0.2), 0.07, 4);
  signs.quad(v3(0, 5.45, mz1 + 0.04), mw - 1.6, 1.05, 0, 'marquee', 1.7);
  for (const y of [4.82, 6.08]) {
    bulbs.line([v3(-mw / 2, y, mz0 + 0.3), v3(-mw / 2, y, mz1 + 0.06), v3(mw / 2, y, mz1 + 0.06), v3(mw / 2, y, mz0 + 0.3)], 0.55, MARQUEE, {
      size: 0.15,
      chase: true,
      offset: y > 5 ? 1 : 0,
    });
  }
  // Lit lobby doors under the marquee.
  geo.lamp(0, 0, fz1 + 0.05, 12, 3.9, 0.12, 1.05, 1.0);
  // Vertical blade sign at the east corner.
  const bx = FW / 2 - 2.2;
  const bz0 = fz1 + 0.4;
  const bz1 = fz1 + 3.0;
  geo.use({ color: C.marqueeRed }).box(bx, 7.2, (bz0 + bz1) / 2, 0.8, 9.6, bz1 - bz0);
  geo.use({ color: C.gold }).box(bx, 16.8, (bz0 + bz1) / 2, 1.0, 0.5, bz1 - bz0 + 0.3);
  geo.use({ color: C.gold }).cylinder(bx, 17.3, (bz0 + bz1) / 2, 0.7, 0.0, 1.4, 6);
  for (const side of [1, -1]) {
    signs.quad(v3(bx + side * 0.43, 12.0, (bz0 + bz1) / 2), 1.9, 8.8, side * (Math.PI / 2), 'blade', 1.6);
    bulbs.line(
      [v3(bx + side * 0.45, 7.3, bz0 + 0.1), v3(bx + side * 0.45, 16.7, bz0 + 0.1), v3(bx + side * 0.45, 16.7, bz1 - 0.1), v3(bx + side * 0.45, 7.3, bz1 - 0.1), v3(bx + side * 0.45, 7.3, bz0 + 0.1)],
      0.5,
      MARQUEE,
      { size: 0.13, chase: true },
    );
  }
  bulbs.add(v3(bx, 18.9, (bz0 + bz1) / 2), BULB_GOLD, 0.35);
  // Festive: crest wreath, swags along the entablature, lights on the cornice.
  wreath(kit, v3(0, 19.0, fz1 + 0.15), 0, 1.15);
  for (let i = 0; i < 3; i++) {
    const xa = -FW / 2 + i * (FW / 3) + 0.8;
    garland(kit, v3(xa, 14.5, fz1 + 0.75), v3(xa + FW / 3 - 1.6, 14.5, fz1 + 0.75), 0.9, 0.2);
  }
  bulbs.line([v3(-FW / 2 - 1, 15.55, fz1 + 1.05), v3(FW / 2 + 1, 15.55, fz1 + 1.05)], 0.9, FESTIVE, { size: 0.2 });
  collider(kit, 0, -1, 23.2, 22.7, 15.8);
  collider(kit, 0, fc, FW / 2 + 0.6, fd / 2 + 0.8, 21.8);
  collider(kit, 0, -21, 16.4, 9.9, 23.3);
}

/** Richardson Building: dark ribbed International-style slab at Portage & Main. */
function buildRichardson(kit: Kit): void {
  const { geo, bulbs } = kit;
  const TW = 34;
  const TD = 23;
  const top = 88;
  // Podium: dark glass lobby under a bronze fascia, plaza steps to the corner.
  geo.use({ color: C.glassDark, style: S.Curtain, bay: 2.1, storey: 3.2, y0: 0.3, y1: 6.4, seed: 41, lit: 0.12 });
  geo.box(0, 0, 0, 41, 6.6, 41.6);
  geo.use({ color: C.bronzeLight }).box(0, 6.4, 0, 42, 1.3, 42.6);
  geo.lamp(0, 0, 20.86, 9, 4.0, 0.1, 1.0, 1.5);
  // Tower: continuous dark glass ribbons between pale fins (style Ribbon).
  geo.use({ color: C.bronze, style: S.Ribbon, bay: 1.7, storey: 3.0, y0: 7.7, y1: top - 4.2, seed: 42, lit: 0.22 });
  geo.box(0, 7.7, 0, TW, top - 7.7, TD);
  // Solid end walls (the slab's blank side piers) and corner returns.
  geo.use({ color: C.bronzeLight });
  for (const sx of [-1, 1]) {
    geo.box((sx * (TW + 0.6)) / 2, 7.7, 0, 1.4, top - 7.7, TD - 6);
    for (const sz of [-1, 1]) geo.box((sx * TW) / 2, 7.7, (sz * TD) / 2, 1.8, top - 7.7, 1.8);
  }
  // Crown: dark mechanical band, pale coping, rooftop plant and mast.
  geo.use({ color: C.bronzeDark }).box(0, top - 4.2, 0, TW + 0.8, 4.2, TD + 0.8);
  geo.use({ color: 0x8a7462 }).box(0, top, 0, TW + 1.4, 0.8, TD + 1.4);
  geo.use({ color: C.bronzeDark }).box(4, top + 0.8, -2, 14, 3.6, 10);
  geo.use({ color: C.iron }).rod(v3(4, top + 4.4, -2), v3(4, top + 13, -2), 0.2);
  bulbs.add(v3(4, top + 13.4, -2), BEACON_RED, 0.5);
  // Festive: a giant wreath on the crown facing the crossing, lights on the
  // coping and the podium fascia.
  wreath(kit, v3(0, top - 9.5, TD / 2 + 0.8), 0, kit.high ? 5.2 : 4.6);
  bulbs.line(rectLoop(0, 0, TW + 1.6, TD + 1.6, top + 0.95), 1.5, FESTIVE, { size: 0.32 });
  bulbs.line(rectLoop(0, 0, 42.4, 43, 7.85), 1.3, WARM_GOLD, { size: 0.24 });
  collider(kit, 0, 0, 20.8, 21.1, 7.7);
  collider(kit, 0, 0, TW / 2 + 0.9, TD / 2 + 0.9, top + 4.4);
}

/** Bank of Montreal (1913): granite temple, Corinthian portico, pediment. */
function buildBankOfMontreal(kit: Kit): void {
  const { geo, bulbs, signs } = kit;
  const W = 26;
  const back = -25;
  const front = 18.6;
  const pz = 25.2; // portico front
  const midZ = (back + front) / 2;
  geo.use({ color: C.graniteDark });
  geo.box(0, 0, (back + pz) / 2 - 0.3, W + 1.4, 1.4, pz - back + 0.6);
  geo.box(0, 0, pz + 0.55, W + 1.4, 0.95, 1.1);
  geo.box(0, 0, pz + 1.4, W + 1.4, 0.48, 0.9);
  // Main hall: tall windows on the flanks.
  const hall: Surface = { color: C.granite, style: S.Rect, bay: 4.6, storey: 7.4, y0: 1.8, y1: 16.6, seed: 51, lit: 0.4 };
  geo.use(hall).box(0, 1.4, midZ, W, 14.6, front - back, { sides: { pz: { color: C.granite } } });
  // Entablature and cornice wrap the hall and the portico.
  geo.use({ color: 0xc9c1ae }).box(0, 16.0, (back + pz) / 2, W + 0.8, 1.8, pz - back + 0.6);
  geo.use({ color: 0xbfb6a2 }).box(0, 17.8, (back + pz) / 2, W + 2.0, 0.8, pz - back + 1.8);
  geo.use({ color: C.granite }).box(0, 18.6, midZ - 1, W, 1.6, front - back - 2);
  // Pediment: extruded triangle over the portico.
  const pedW = W + 2.0;
  const pedH = 4.6;
  const pz0 = front - 0.4;
  const pz1 = pz + 0.9;
  geo.use({ color: C.granite });
  geo.quad(v3(-pedW / 2, 18.6, pz1), v3(pedW / 2, 18.6, pz1), v3(0, 18.6 + pedH, pz1), v3(0, 18.6 + pedH, pz1), pedW);
  geo.quad(v3(pedW / 2, 18.6, pz0), v3(-pedW / 2, 18.6, pz0), v3(0, 18.6 + pedH, pz0), v3(0, 18.6 + pedH, pz0), pedW);
  geo.use({ color: 0xbfb6a2 });
  geo.quad(v3(pedW / 2 + 0.3, 18.5, pz1 + 0.3), v3(pedW / 2 + 0.3, 18.5, pz0), v3(0, 18.75 + pedH, pz0), v3(0, 18.75 + pedH, pz1 + 0.3), pz1 - pz0);
  geo.quad(v3(-pedW / 2 - 0.3, 18.5, pz0), v3(-pedW / 2 - 0.3, 18.5, pz1 + 0.3), v3(0, 18.75 + pedH, pz1 + 0.3), v3(0, 18.75 + pedH, pz0), pz1 - pz0);
  // Six Corinthian columns.
  const columns = [-11, -6.6, -2.2, 2.2, 6.6, 11];
  for (const x of columns) column(kit, x, 1.4, pz - 1.4, 14.6, 0.78, 0xe3dccb);
  // Bronze doors (lit) and flanking windows in the recessed front wall.
  geo.lamp(0, 1.4, front + 0.05, 3.8, 6.4, 0.12, 1.0, 0.95);
  geo.use({ color: 0xb59a5a }).box(0, 7.8, front + 0.05, 4.6, 0.6, 0.3);
  geo.lamp(-7.5, 4.0, front + 0.05, 2.2, 7.2, 0.1, 0.75, 0.9).lamp(7.5, 4.0, front + 0.05, 2.2, 7.2, 0.1, 0.75, 0.9);
  signs.quad(v3(0, 16.9, pz + 0.43), 21, 1.1, 0, 'bmo', 0.9);
  // Festive: wreath in the tympanum and over the door, swags between columns.
  wreath(kit, v3(0, 20.3, pz1 + 0.15), 0, 1.25);
  wreath(kit, v3(0, 10.0, front + 0.3), 0, 1.0);
  for (let i = 0; i < columns.length - 1; i++) {
    garland(kit, v3(columns[i] + 0.9, 15.6, pz - 0.6), v3(columns[i + 1] - 0.9, 15.6, pz - 0.6), 0.75, 0.18);
  }
  bulbs.line([v3(-W / 2 - 1, 17.75, pz + 1.0), v3(W / 2 + 1, 17.75, pz + 1.0)], 0.9, WARM_GOLD, { size: 0.2 });
  bulbs.line([v3(-pedW / 2 - 0.2, 18.75, pz1 + 0.4), v3(0, 18.85 + pedH, pz1 + 0.4), v3(pedW / 2 + 0.2, 18.75, pz1 + 0.4)], 0.9, FESTIVE, { size: 0.2 });
  collider(kit, 0, midZ, W / 2 + 0.7, (front - back) / 2 + 0.3, 20.2);
  collider(kit, 0, (front + pz) / 2 + 1, W / 2 + 0.7, (pz - front) / 2 + 1.4, 18.6);
}

/** Winnipeg Union Station (1911): Beaux-Arts head house with its dome. */
function buildUnionStation(kit: Kit): void {
  const { geo, bulbs, signs } = kit;
  const front = 19.8;
  const cx = -14; // central pavilion (the footprint's bump)
  const wing0 = -54;
  const wing1 = 26;
  const houseD = 16;
  const houseZ = front - houseD / 2;
  // Train concourse / shed behind the head house.
  geo.use({ color: 0xb8a888, style: S.Rect, bay: 6, storey: 6, y0: 1, y1: 8, seed: 61, lit: 0.2 });
  geo.box(0, 0, (front - houseD - 22.6) / 2, 107, 9, front - houseD + 22.6);
  geo.use({ color: 0x9c8e74 }).box(0, 9, (front - houseD - 22.6) / 2, 107.6, 0.6, front - houseD + 23.2);
  // Head house: three storeys of Tyndall stone.
  const wing: Surface = { color: C.limestone, style: S.Rect, bay: 3.6, storey: 4.4, y0: 1.2, y1: 14.4, seed: 62, lit: 0.35 };
  geo.use({ color: 0xbfae88 }).box((wing0 + wing1) / 2, 0, houseZ, wing1 - wing0 + 0.6, 1.2, houseD + 0.6);
  geo.use(wing).box((wing0 + wing1) / 2, 1.2, houseZ, wing1 - wing0, 14.2, houseD);
  geo.use({ color: 0xc9b891 }).box((wing0 + wing1) / 2, 15.4, houseZ, wing1 - wing0 + 1.6, 0.9, houseD + 1.6);
  geo.use({ color: C.limestone }).box((wing0 + wing1) / 2, 16.3, houseZ, wing1 - wing0, 1.0, houseD);
  // End pavilions, slightly proud and taller, arched windows.
  for (const ex of [wing0 + 4, wing1 - 4]) {
    geo.use({ ...wing, style: S.Arch, bay: 2.8, seed: 63 }).box(ex, 0, houseZ + 0.8, 8.4, 17.6, houseD + 1.6);
    geo.use({ color: 0xc9b891 }).box(ex, 17.6, houseZ + 0.8, 9.4, 0.8, houseD + 2.6);
    wreath(kit, v3(ex, 13.6, front + 1.75), 0, 1.15);
  }
  // Lower east annex along Main.
  geo.use({ ...wing, y1: 9.6, seed: 64 }).box((wing1 + 53) / 2, 0, houseZ, 53 - wing1, 10.4, houseD);
  geo.use({ color: 0xc9b891 }).box((wing1 + 53) / 2, 10.4, houseZ, 53 - wing1 + 1, 0.7, houseD + 1);
  // Central pavilion: three grand arches, paired columns, attic with clock.
  const pw = 24;
  const pz1 = front + 2.4;
  const pzc = (houseZ - houseD / 2 + pz1) / 2;
  const pd = pz1 - (houseZ - houseD / 2);
  geo.use({ color: 0xbfae88 }).box(cx, 0, pzc, pw + 0.6, 1.6, pd + 0.6);
  geo.use({ color: C.limestone, style: S.BigArch, bay: pw / 3, storey: 14, y0: 2.4, y1: 15.6, seed: 65, lit: 0.8 });
  geo.box(cx, 1.6, pzc, pw, 14.6, pd);
  geo.use({ color: 0xc9b891 }).box(cx, 16.2, pzc, pw + 1.2, 1.8, pd + 1.2);
  geo.use({ color: C.limestone }).box(cx, 18.0, pzc - 0.2, pw - 1, 3.6, pd - 0.4);
  geo.use({ color: 0xc9b891 }).box(cx, 21.6, pzc - 0.2, pw, 0.8, pd + 0.6);
  for (const dx of [-11, -8.4, 8.4, 11]) column(kit, cx + dx, 1.6, pz1 + 0.7, 14.6, 0.62, 0xe0d2ae);
  geo.use({ color: 0xc9b891 }).box(cx, 16.2, pz1 + 0.75, pw + 1.2, 1.8, 1.6);
  signs.quad(v3(cx, 17.1, pz1 + 1.58), 17, 1.15, 0, 'station', 0.95);
  // Clock in the attic.
  geo.use({ color: C.clockFace, style: S.Lamp, bay: 0.55 }).cylinderZ(cx, 19.8, pz1 - 0.15, 1.55, 0.25, kit.high ? 18 : 12);
  geo.use({ color: C.ink, style: S.NoSnow });
  geo.box(cx, 19.75, pz1 + 0.15, 0.16, 1.1, 0.06);
  kit.xf.with(new THREE.Matrix4().makeRotationZ(-1.1).setPosition(cx, 19.8, pz1 + 0.17), () => geo.box(0, 0, 0, 0.16, 0.8, 0.06));
  // Iron-and-glass entrance canopy with a lit soffit.
  geo.use({ color: C.iron }).box(cx, 4.7, pz1 + 2.6, 17, 0.5, 4.4);
  geo.use({ color: C.doorGlow, style: S.Lamp, bay: 0.8 }).box(cx, 4.62, pz1 + 2.6, 16.4, 0.08, 4.0);
  geo.use({ color: C.iron });
  for (const dx of [-7.8, 7.8]) geo.rod(v3(cx + dx, 5.2, pz1 + 4.6), v3(cx + dx, 9.5, pz1 + 0.1), 0.08, 4);
  geo.lamp(cx, 1.6, pz1 + 0.06, 9, 3.0, 0.1, 1.0, 1.0);
  // Dome over the rotunda: lit drum, patina dome, lantern.
  const dz = houseZ - 1.5;
  const seg = kit.high ? 28 : 18;
  geo.use({ color: C.limestone, style: S.Rect, bay: 2.6, storey: 5.4, y0: 17.6, y1: 22.6, seed: 66, lit: 0.7 });
  geo.cylinder(cx, 16.8, dz, 9.2, 9.2, 6.0, seg);
  geo.use({ color: 0xc9b891 }).cylinder(cx, 22.8, dz, 9.9, 9.9, 0.7, seg, { top: true });
  const domeProfile: [number, number][] = [];
  for (let i = 0; i <= 7; i++) {
    const a = (i / 7) * (Math.PI / 2);
    domeProfile.push([Math.max(0.01, 9.4 * Math.cos(a)), 23.5 + 8.2 * Math.sin(a)]);
  }
  geo.use({ color: C.patina }).lathe(cx, dz, domeProfile, seg);
  geo.use({ color: C.limestone, style: S.Rect, bay: 1.2, storey: 2.4, y0: 31.3, y1: 33.6, seed: 67, lit: 1 });
  geo.cylinder(cx, 31.2, dz, 1.7, 1.7, 2.5, 10);
  geo.use({ color: C.patina }).lathe(cx, dz, [[2.1, 33.7], [1.6, 34.5], [0.5, 35.1], [0.05, 35.3]], 10);
  geo.use({ color: C.gold }).cylinder(cx, 35.2, dz, 0.15, 0.02, 2.0, 5);
  // Festive: bulbs down the dome's ribs, cornice lights, garlands, wreath.
  const ribs = kit.high ? 12 : 8;
  for (let r = 0; r < ribs; r++) {
    const t = (r / ribs) * Math.PI * 2;
    const points = domeProfile.map(([rad, y]) => v3(cx + (rad + 0.25) * Math.sin(t), y + 0.1, dz + (rad + 0.25) * Math.cos(t)));
    bulbs.line(points, 1.3, r % 2 ? WARM_GOLD : FESTIVE, { size: 0.24 });
  }
  bulbs.line([v3(wing0, 15.35, front + 0.95), v3(wing1, 15.35, front + 0.95)], 1.1, FESTIVE, { size: 0.22 });
  for (let i = 0; i < 3; i++) {
    const xa = cx - pw / 2 + i * (pw / 3) + 0.9;
    garland(kit, v3(xa, 15.9, pz1 + 0.5), v3(xa + pw / 3 - 1.8, 15.9, pz1 + 0.5), 1.0, 0.22);
  }
  wreath(kit, v3(cx, 23.2, pz1 - 1.4), 0, 1.25);
  collider(kit, 0, (front - houseD - 22.6) / 2, 53.8, (front - houseD + 22.6) / 2, 9.6);
  collider(kit, (wing0 + wing1) / 2, houseZ + 0.6, (wing1 - wing0) / 2 + 0.6, houseD / 2 + 1.4, 18.4);
  collider(kit, (wing1 + 53) / 2, houseZ, (53 - wing1) / 2, houseD / 2 + 0.5, 11.1);
  collider(kit, cx, pzc + 1.0, pw / 2 + 0.6, pd / 2 + 2.0, 22.4);
  collider(kit, cx, dz, 9.9, 9.9, 35);
}

/**
 * A swooping wall swept along a smoothed plan curve: thick at the foot,
 * thinner at the top, leaning outward from `centre`, its top edge easing
 * from `h0` to `h1`. Stone "roots" stand on the ground; glass "cloud" wings
 * start at `bottom` and get an underside. Adds box colliders per third.
 */
function sweptWall(
  kit: Kit,
  control: [number, number][],
  centre: V3,
  opts: { h0: number; h1: number; thickness: number; bottom?: number; lean?: number; surface: Surface; lights?: readonly THREE.Color[] },
): void {
  const { geo } = kit;
  const bottom = opts.bottom ?? 0;
  const lean = opts.lean ?? 0.22;
  const curve = new THREE.CatmullRomCurve3(control.map(([x, z]) => v3(x, 0, z)));
  const samples = kit.high ? 24 : 12;
  const points = curve.getSpacedPoints(samples);
  const rings: V3[][] = [];
  const topEdge: V3[] = [];
  for (let k = 0; k <= samples; k++) {
    const p = points[k];
    const tangent = curve.getTangentAt(k / samples);
    const out = v3(-tangent.z, 0, tangent.x);
    if (out.dot(new THREE.Vector3().subVectors(p, centre)) < 0) out.negate();
    const s = k / samples;
    const ease = s * s * (3 - 2 * s);
    const h = opts.h0 + (opts.h1 - opts.h0) * ease + 1.2 * Math.sin(Math.PI * s);
    const half = opts.thickness / 2;
    const tilt = lean * (h - bottom);
    rings.push([
      p.clone().addScaledVector(out, -half).add(v3(0, bottom, 0)),
      p.clone().addScaledVector(out, half).add(v3(0, bottom, 0)),
      p.clone().addScaledVector(out, half * 0.6 + tilt).add(v3(0, h, 0)),
      p.clone().addScaledVector(out, -half * 0.6 + tilt).add(v3(0, h * 0.985, 0)),
    ]);
    topEdge.push(p.clone().addScaledVector(out, tilt).add(v3(0, h + 0.3, 0)));
  }
  geo.use(opts.surface);
  geo.sweep(rings, true);
  // End caps (flat, outward along the curve).
  geo.use({ ...opts.surface, style: S.Plain });
  const capEnds: [V3[], V3][] = [
    [rings[0], rings[0][0].clone().sub(rings[1][0])],
    [rings[samples], rings[samples][0].clone().sub(rings[samples - 1][0])],
  ];
  for (const [ring, outward] of capEnds) {
    const [a, b, c, d] = ring;
    const n = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a));
    if (n.dot(outward) > 0) {
      geo.tri(a, b, c);
      geo.tri(a, c, d);
    } else {
      geo.tri(a, c, b);
      geo.tri(a, d, c);
    }
  }
  if (opts.lights) kit.bulbs.line(topEdge, 1.8, opts.lights, { size: 0.3 });
  // Colliders: one box per third (the glass wings' lean is ignored: the
  // physics world is ground-standing prisms).
  for (let part = 0; part < 3; part++) {
    const a = points[Math.round((part / 3) * samples)];
    const b = points[Math.round(((part + 1) / 3) * samples)];
    const length = Math.hypot(b.x - a.x, b.z - a.z);
    const s = (part + 0.5) / 3;
    const h = opts.h0 + (opts.h1 - opts.h0) * s + 1.2;
    collider(kit, (a.x + b.x) / 2, (a.z + b.z) / 2, opts.thickness / 2 + 0.6, length / 2 + 0.5, h, Math.atan2(b.x - a.x, b.z - a.z));
  }
}

/**
 * Canadian Museum for Human Rights. Cartoon read of Predock's design: a
 * stepped Tyndall-stone "mountain" core, curved stone "roots" reaching out
 * to the footprint's tips, glass "cloud" wings wrapped round it, swooping up
 * toward the glowing Tower of Hope.
 */
function buildCmhr(kit: Kit): void {
  const { geo, bulbs } = kit;
  const seg = kit.high ? 40 : 24;
  const centre = v3(-4, 0, -4);
  // ---- The mountain: three stepped, rotated, rounded tiers.
  geo.use({ color: C.tyndallShade, style: S.Rect, bay: 4.6, storey: 5.6, y0: 0.2, y1: 5.8, seed: 71, lit: 0.6 });
  geo.roundedPrism(-6, 0, 35, 28, 0, 12, seg, { rotation: 0.12, topScale: 0.96 });
  geo.use({ color: C.tyndallWarm, style: S.Arch, bay: 7, storey: 9, y0: 13, y1: 22, seed: 72, lit: 0.5 });
  geo.roundedPrism(-1, -6, 27, 21, 12, 24, seg, { rotation: 0.35, topScale: 0.94, power: 2.2 });
  geo.use({ color: C.tyndall, style: S.Stone, seed: 0.3, lit: 0.05 });
  geo.roundedPrism(6, -13, 18, 14, 24, 34, seg, { rotation: 0.6, topScale: 0.9, power: 2.1 });

  // ---- Glass cloud wings, rising toward the tower (north-east).
  const glass: Surface = { color: C.glassCloud, style: S.CurtainLight, bay: 2.8, storey: 2.8, y0: 0, y1: 80, seed: 73, lit: 0.07 };
  sweptWall(kit, [[-46, -4], [-40, -26], [-18, -40], [8, -44], [28, -38]], centre, {
    h0: 22, h1: 48, thickness: 2.6, bottom: 9, lean: 0.24, surface: glass, lights: FESTIVE,
  });
  sweptWall(kit, [[33, -30], [43, -10], [42, 12], [30, 28]], centre, {
    h0: 46, h1: 22, thickness: 2.6, bottom: 7, lean: 0.22, surface: { ...glass, seed: 74 }, lights: WARM_GOLD,
  });
  sweptWall(kit, [[-42, 12], [-31, 29], [-9, 37], [14, 33]], centre, {
    h0: 17, h1: 31, thickness: 2.4, bottom: 6, lean: 0.2, surface: { ...glass, seed: 75 }, lights: FESTIVE,
  });

  // ---- Stone roots reaching to the footprint's tips.
  const stone: Surface = { color: C.tyndallWarm, style: S.Stone, seed: 0.7, lit: 0.14 };
  sweptWall(kit, [[-72, -44], [-60, -24], [-56, 0], [-47, 24], [-36, 47]], centre, { h0: 3, h1: 15, thickness: 5.5, lean: 0.12, surface: stone });
  sweptWall(kit, [[-22, 52], [2, 50], [21, 55]], centre, { h0: 2.5, h1: 10, thickness: 5, lean: 0.1, surface: stone });
  sweptWall(kit, [[22, -62], [42, -52], [57, -32], [60, -8]], centre, { h0: 7, h1: 22, thickness: 5.5, lean: 0.12, surface: stone });
  sweptWall(kit, [[57, 6], [52, 18], [46, 27]], centre, { h0: 16, h1: 5, thickness: 5, lean: 0.1, surface: stone });

  // ---- Tower of Hope: warm glowing glass spire.
  const tx = 18;
  const tz = -26;
  const towerTop = 82;
  geo.use({ color: C.towerGlow, style: S.Glow, bay: 1.6, storey: 3.0, y0: 0, y1: 200, seed: 76, lit: 1.45 });
  geo.cylinder(tx, 8, tz, 5.2, 2.8, towerTop - 8, 6, { smooth: false });
  geo.use({ color: C.white, style: S.NoSnow }).cylinder(tx, towerTop, tz, 3.2, 3.2, 0.9, 6, { smooth: false, bottom: true });
  geo.use({ color: C.towerGlow, style: S.Glow, bay: 1.0, storey: 2.0, y0: 0, y1: 200, seed: 77, lit: 1.75 });
  geo.cylinder(tx, towerTop + 0.9, tz, 2.8, 0.05, 15, 6, { smooth: false });
  bulbs.add(v3(tx, towerTop + 16.4, tz), BULB_WARM, 0.6);

  collider(kit, -6, 0, 34, 24, 34, 0.12);
  collider(kit, -6, 0, 24, 30, 34, 0.12);
  collider(kit, tx, tz, 5.2, 5.2, towerTop + 16);
}

/** Esplanade Riel: leaning white pylon, fan of lit stay cables, cone-roofed pod. */
function buildEsplanadeRiel(kit: Kit, west: [number, number], east: [number, number]): void {
  const { geo, bulbs } = kit;
  const high = kit.high;
  // Model frame here is world-aligned around the mid-span origin; work in
  // world-relative coordinates via the deck axis.
  const [wx, wz] = west;
  const [ex, ez] = east;
  const length = Math.hypot(ex - wx, ez - wz);
  const dx = (ex - wx) / length;
  const dz = (ez - wz) / length;
  const deckYaw = Math.atan2(dx, dz);
  // Lateral axis pointing to the south (downstream) side, where the pod is.
  let lx = -dz;
  let lz = dx;
  if (lz < 0) {
    lx = -lx;
    lz = -lz;
  }
  const deckTop = 7.0;
  const height = (s: number): number => {
    const ramp = (t: number): number => {
      const c = Math.max(0, Math.min(1, t));
      return c * c * (3 - 2 * c);
    };
    return 0.35 + (deckTop - 0.35) * ramp(s / 34) * ramp((length - s) / 34) + 0.9 * Math.sin((Math.PI * s) / length);
  };
  const at = (s: number, lateral: number, up: number): V3 => v3(wx + dx * s + lx * lateral, height(s) + up, wz + dz * s + lz * lateral);
  const step = high ? 4 : 7;
  const stations: number[] = [];
  for (let s = 0; s < length; s += step) stations.push(s);
  stations.push(length);

  // Deck: shallow box girder with a tapered belly; top turns to snow.
  const half = 3.6;
  const deckRings = stations.map((s) => [
    at(s, -half, 0),
    at(s, half, 0),
    at(s, half, -0.55),
    at(s, 2.0, -1.45),
    at(s, -2.0, -1.45),
    at(s, -half, -0.55),
  ]);
  geo.use({ color: 0xe9e5dc });
  geo.sweep(deckRings, true);
  // Railings: pale glass panels, white handrails; lights along both rails.
  for (const side of [-1, 1]) {
    const lat = side * (half - 0.1);
    geo.use({ color: 0xb9d0d6, style: S.NoSnow });
    geo.sweep(stations.map((s) => [at(s, lat - 0.05, 0.1), at(s, lat + 0.05, 0.1), at(s, lat + 0.05, 1.05), at(s, lat - 0.05, 1.05)]), true);
    geo.use({ color: C.white });
    geo.sweep(stations.map((s) => [at(s, lat - 0.12, 1.05), at(s, lat + 0.12, 1.05), at(s, lat + 0.12, 1.25), at(s, lat - 0.12, 1.25)]), true);
    bulbs.line(stations.map((s) => at(s, lat, 1.42)), 1.3, side > 0 ? FESTIVE : WARM_GOLD, { size: 0.2, offset: side > 0 ? 0 : 1 });
  }
  // Abutment walls at both ends, with the bridge's name on the west one.
  geo.use({ color: C.tyndall });
  for (const s of [0, length]) {
    const p = at(s, 0, 0);
    kit.xf.with(placeMatrix(p.x, 0, p.z, deckYaw), () => {
      geo.box(0, 0, 0, 10, 1.4, 3.2);
      if (s === 0) kit.signs.quad(v3(0, 0.75, -1.63), 8.4, 0.95, Math.PI, 'esplanade', 0.85);
    });
  }

  // Pylon: tapered, leaning toward the main (west) span.
  const sp = 89.6;
  const base = at(sp, 0, 0);
  base.y = 0;
  const lean = 7.5;
  const pylonTop = 57;
  const axis = (y: number): V3 => v3(base.x - dx * lean * (y / pylonTop), y, base.z - dz * lean * (y / pylonTop));
  const section = (y: number, along: number, across: number): V3[] => {
    const c = axis(y);
    // Elongated hexagon: long along the deck, narrow across it.
    const pts: [number, number][] = [[along, 0], [along * 0.5, across], [-along * 0.5, across], [-along, 0], [-along * 0.5, -across], [along * 0.5, -across]];
    return pts.map(([a, b]) => v3(c.x + dx * a + lx * b, y, c.z + dz * a + lz * b));
  };
  const pylonLevels: [number, number, number][] = [
    [0, 2.2, 1.6],
    [deckTop - 1.4, 2.0, 1.45],
    [deckTop + 6, 1.8, 1.25],
    [34, 1.1, 0.8],
    [pylonTop, 0.35, 0.3],
  ];
  geo.use({ color: C.white, style: S.NoSnow });
  geo.sweep(pylonLevels.map(([y, a, b]) => section(y, a, b)), true);
  const tip = axis(pylonTop);
  geo.cylinder(tip.x, pylonTop, tip.z, 0.32, 0.02, 2.4, 6, { smooth: false });
  bulbs.add(v3(tip.x, pylonTop + 2.7, tip.z), BULB_WARM, 0.5);

  // Stay cables: one plane down the deck's centre line, fanned both ways.
  const westAnchors = high ? [12, 22, 32, 42, 52, 62, 72, 82] : [14, 30, 46, 62, 78];
  const eastAnchors = high ? [11, 20, 29, 38, 47] : [12, 28, 44];
  kit.fine.use({ color: C.cable, style: S.NoSnow });
  const cable = (s: number, pylonY: number, lit: boolean): void => {
    const a = axis(pylonY);
    const b = at(s, 0, 0.1);
    kit.fine.rod(a, b, 0.2, 5);
    if (lit) bulbs.line([a, b], 2.4, WARM_GOLD, { size: 0.22 });
  };
  westAnchors.forEach((d, i) => cable(sp - d, 54 - i * (18 / westAnchors.length), true));
  eastAnchors.forEach((d, i) => cable(sp + d, 52 - i * (14 / eastAnchors.length), i % 2 === 0));

  // The pod (restaurant): glass drum on the south side with a white cone roof.
  const podCentre = at(sp, 7.6, 0);
  const pc = v3(podCentre.x, 0, podCentre.z);
  const floor = deckTop + 0.9 * Math.sin((Math.PI * sp) / length) - 1.3;
  const podSeg = high ? 24 : 14;
  geo.use({ color: 0xe9e5dc }).cylinder(pc.x, 0, pc.z, 1.8, 1.5, floor, 8);
  geo.use({ color: 0xe9e5dc }).cylinder(pc.x, floor, pc.z, 9.6, 9.6, 1.3, podSeg, { bottom: true, top: true });
  geo.use({ color: C.glassPod, style: S.Curtain, bay: 2.2, storey: 3.6, y0: floor + 1.3, y1: floor + 4.9, seed: 81, lit: 0.8 });
  geo.cylinder(pc.x, floor + 1.3, pc.z, 9.0, 9.0, 3.6, podSeg);
  geo.use({ color: C.white }).cylinder(pc.x, floor + 4.9, pc.z, 10.2, 10.2, 0.45, podSeg, { bottom: true });
  geo.use({ color: C.white }).cylinder(pc.x, floor + 5.35, pc.z, 10.2, 0.0, 7.2, podSeg);
  geo.use({ color: C.bow, style: S.NoSnow }).cylinder(pc.x, floor + 12.4, pc.z, 0.35, 0.02, 1.6, 6);
  bulbs.add(v3(pc.x, floor + 14.2, pc.z), BULB_GOLD, 0.5);
  // Light strings down the cone, like a tree.
  const strands = high ? 12 : 8;
  for (let i = 0; i < strands; i++) {
    const t = (i / strands) * Math.PI * 2;
    const top = v3(pc.x, floor + 12.4, pc.z);
    const bottom = v3(pc.x + 10.35 * Math.sin(t), floor + 5.45, pc.z + 10.35 * Math.cos(t));
    bulbs.line([top, bottom], 1.25, FESTIVE, { size: 0.22, offset: i });
  }

  // Colliders: pylon, pod column, low ramp ends (the deck itself floats).
  collider(kit, base.x, base.z, 2.6, 2.6, pylonTop, deckYaw);
  collider(kit, pc.x, pc.z, 2.2, 2.2, floor + 12);
  for (const s of [6, length - 6]) {
    const p = at(s, 0, 0);
    collider(kit, p.x, p.z, half, 6, 1.6, deckYaw);
  }
  for (const s of [17, length - 17]) {
    const p = at(s, 0, 0);
    collider(kit, p.x, p.z, half, 5, 3.6, deckYaw);
  }
}

// -----------------------------------------------------------------------------
// Downtown, Broadway and The Forks
// -----------------------------------------------------------------------------

/**
 * Winnipeg Electric Railway Chambers (1913): cream terracotta Chicago-school
 * office block on Notre Dame, built by the streetcar company as a showcase
 * for its power: thousands of bare bulbs outline its piers, arcade arches and
 * cornice on both street fronts (Notre Dame +Z, Albert Street -X).
 */
function buildElectricRailwayChambers(kit: Kit): void {
  const { geo, bulbs, signs } = kit;
  const W = 26.4;
  const D = 32.4;
  const front = D / 2;
  const baseTop = 9.4;
  const friezeTop = 10.6;
  const shaftTop = 35.6;
  const crownTop = 41.4;
  const top = 44.8;
  const fb = W / 5;
  const sb = D / 6;
  const terra = 0xe8dfc8;
  const terraShade = 0xd4c8ac;
  // Its own bulbs wash the terracotta street fronts warm.
  const glow = 0.22;
  // The two street fronts carry the terracotta; the lane walls are plain buff brick.
  const lane = (y0: number, y1: number, seed: number): Surface => ({ color: C.brickTan, style: S.Rect, bay: 3.0, storey: 3.6, y0, y1, seed, lit: 0.3 });
  // Base: a two-storey arcade, one tall arch per bay.
  const arcade: Surface = { color: terraShade, style: S.BigArch, bay: fb, storey: 9, y0: 0.4, y1: baseTop - 0.4, seed: 91, lit: 0.85, flood: glow };
  geo.use(arcade).box(0, 0, 0, W, baseTop, D, { sides: { nx: { ...arcade, bay: sb }, px: lane(0.4, baseTop, 92), nz: lane(0.4, baseTop, 93) } });
  geo.use({ color: terra, flood: glow }).box(0, baseTop, 0, W + 0.6, friezeTop - baseTop, D + 0.6);
  // Shaft: seven storeys, paired windows between the piers.
  const shaft: Surface = { color: terra, style: S.Rect, bay: fb / 2, storey: (shaftTop - friezeTop) / 7, y0: friezeTop, y1: shaftTop, seed: 94, lit: 0.34, flood: glow };
  geo.use(shaft).box(0, friezeTop, 0, W, shaftTop - friezeTop, D, {
    top: false,
    sides: { nx: { ...shaft, bay: sb / 2 }, px: lane(friezeTop, shaftTop, 95), nz: lane(friezeTop, shaftTop, 96) },
  });
  // Crown: two storeys of arched windows, then the deep cornice and parapet.
  const crown: Surface = { color: terra, style: S.Arch, bay: fb / 2, storey: (crownTop - shaftTop) / 2, y0: shaftTop, y1: crownTop, seed: 97, lit: 0.4, flood: glow };
  geo.use({ color: terraShade, flood: glow }).box(0, shaftTop, 0, W + 0.5, 0.45, D + 0.5);
  geo.use(crown).box(0, shaftTop + 0.45, 0, W + 0.3, crownTop - shaftTop - 0.45, D + 0.3, {
    top: false,
    sides: { nx: { ...crown, bay: sb / 2 }, px: lane(shaftTop, crownTop, 98), nz: lane(shaftTop, crownTop, 99) },
  });
  geo.use({ color: terraShade, flood: glow }).box(0, crownTop, 0, W + 1.4, 0.6, D + 1.4);
  geo.use({ color: 0xcfc2a4, flood: glow }).box(0, crownTop + 0.6, 0, W + 2.8, 0.9, D + 2.8);
  geo.use({ color: terra, flood: glow }).box(0, crownTop + 1.5, 0, W + 0.2, top - crownTop - 1.5, D + 0.2);
  geo.use({ color: terra, flood: glow }).box(0, top, front - 0.5, 9, 1.3, 0.8);
  // Piers (proud terracotta) between bays on both street fronts; corner piers wrap.
  const pierH = shaftTop - friezeTop;
  geo.use({ color: terra, flood: glow });
  for (let i = 1; i < 5; i++) geo.box(-W / 2 + i * fb, friezeTop, front + 0.25, 0.9, pierH, 0.5);
  for (let i = 1; i < 6; i++) geo.box(-W / 2 - 0.25, friezeTop, -D / 2 + i * sb, 0.5, pierH, 0.9);
  const corners: [number, number][] = [[-W / 2, front], [W / 2, front], [-W / 2, -D / 2]];
  for (const [x, z] of corners) geo.box(x, friezeTop, z, 1.4, pierH, 1.4);
  // Name in the frieze, lit entrance in the middle arch, a wreath in its head.
  signs.quad(v3(0, (baseTop + friezeTop) / 2, front + 0.33), W - 3.4, 0.86, 0, 'erc', 0.95);
  geo.lamp(0, 0, front + 0.04, 3.2, 4.4, 0.1, 1.1, 1.05);
  wreath(kit, v3(0, 7.3, front + 0.3), 0, 0.85);

  // ---- The bulb outline.
  const warm = MARQUEE;
  const size = 0.15;
  const zf = front + 0.58;
  const xs = -W / 2 - 0.58;
  for (let i = 1; i < 5; i++) {
    const x = -W / 2 + i * fb;
    bulbs.line([v3(x, friezeTop + 0.2, zf), v3(x, shaftTop, zf)], 0.85, warm, { size });
  }
  for (let i = 1; i < 6; i++) {
    const z = -D / 2 + i * sb;
    bulbs.line([v3(xs, friezeTop + 0.2, z), v3(xs, shaftTop, z)], 0.85, warm, { size });
  }
  for (const [x, z] of corners) {
    const ox = x + Math.sign(x) * 0.78;
    const oz = z + Math.sign(z) * 0.78;
    bulbs.line([v3(ox, friezeTop + 0.2, oz), v3(ox, crownTop, oz)], 0.85, warm, { size });
  }
  // Horizontals round the two street fronts: frieze, under the cornice, parapet.
  const band = (y: number, out: number): V3[] => [v3(W / 2 + out, y, front + out), v3(-W / 2 - out, y, front + out), v3(-W / 2 - out, y, -D / 2 - out)];
  bulbs.line(band(friezeTop + 0.08, 0.4), 0.85, warm, { size });
  bulbs.line(band(crownTop + 0.5, 0.82), 0.85, warm, { size });
  bulbs.line(band(top + 0.12, 0.2), 0.85, warm, { size });
  // Arcade arches: matches the BigArch window drawn by the shader (half-width 0.31 bay).
  const springY = (bay: number): number => baseTop - 0.4 - 0.3 - bay * 0.31;
  for (let i = 0; i < 5; i++) {
    const r = fb * 0.31 + 0.55;
    bulbs.line(archOutline(-W / 2 + (i + 0.5) * fb, front + 0.08, r, 0.9, springY(fb)), 0.7, warm, { size });
  }
  kit.xf.with(placeMatrix(-W / 2, 0, 0, -Math.PI / 2), () => {
    for (let i = 0; i < 6; i++) {
      const r = sb * 0.31 + 0.55;
      bulbs.line(archOutline(D / 2 - (i + 0.5) * sb, 0.08, r, 0.9, springY(sb)), 0.7, warm, { size });
    }
  });
  collider(kit, 0, 0, W / 2 + 0.7, D / 2 + 0.7, top + 1.3);
}

/** Model-frame footprint of the Confederation Building (OSM way 102913009); its curved front follows Main Street. */
const CONFEDERATION_RING: readonly [number, number][] = [
  [-11.6, 8], [-14.1, 13.4], [-5.2, 17.8], [0, 19.1], [3.5, 19.1], [14.1, 16.9], [14.1, -9.3], [4.8, -9],
  [9.3, -19.1], [1.7, -17.9], [-0.9, -12.4], [-2.5, -13.1],
];

/**
 * Confederation Life Building (1912): ten storeys of white terracotta whose
 * front bows round the bend in Main Street; a dark granite base, an arched
 * attic and a deep cornice that follows the curve.
 */
function buildConfederationBuilding(kit: Kit): void {
  const { geo, bulbs } = kit;
  const ring = CONFEDERATION_RING;
  const terra = 0xe9e1cf;
  geo.use({ color: 0x8c8172, style: S.Rect, bay: 3.2, storey: 3.8, y0: 0.4, y1: 7.6, seed: 111, lit: 0.62 }).prism(ring, 0, 7.6, { top: false });
  geo.use({ color: 0xd0c4a8 }).prism(offsetRing(ring, 0.35), 7.6, 8.3);
  geo.use({ color: terra, style: S.Rect, bay: 2.3, storey: 3.4, y0: 8.3, y1: 35.5, seed: 112, lit: 0.32 }).prism(ring, 8.3, 35.5, { top: false });
  geo.use({ color: 0xd0c4a8 }).prism(offsetRing(ring, 0.25), 35.5, 35.9);
  geo.use({ color: terra, style: S.Arch, bay: 2.3, storey: 3.4, y0: 35.9, y1: 39.3, seed: 113, lit: 0.4 }).prism(ring, 35.9, 39.3, { top: false });
  geo.use({ color: 0xc9bc9e }).prism(offsetRing(ring, 0.55), 39.3, 39.9);
  geo.use({ color: 0xd6cab0 }).prism(offsetRing(ring, 1.3), 39.9, 40.9);
  geo.use({ color: terra }).prism(ring, 40.9, 42.8);
  // Entrance on the curve's straight middle: lit doors under a bronze canopy.
  geo.lamp(1.75, 0, 19.15, 3.2, 3.8, 0.1, 1.05, 1.0);
  geo.use({ color: C.bronze }).box(1.75, 4.1, 20.0, 5.4, 0.4, 1.8);
  geo.use({ color: C.doorGlow, style: S.Lamp, bay: 0.8 }).box(1.75, 4.04, 20.0, 5.0, 0.07, 1.5);
  wreath(kit, v3(1.75, 6.0, 19.35), 0, 0.85);
  // Festive: lights along the cornice round the curve, swag over the canopy.
  const lip = offsetRing(ring, 1.45);
  const curve = [1, 2, 3, 4, 5].map((i) => v3(lip[i][0], 40.0, lip[i][1]));
  bulbs.line(curve, 1.0, FESTIVE, { size: 0.22 });
  const sill = offsetRing(ring, 0.5);
  bulbs.line([1, 2, 3, 4, 5].map((i) => v3(sill[i][0], 8.35, sill[i][1])), 1.1, WARM_GOLD, { size: 0.2 });
  garland(kit, v3(-1.0, 4.6, 20.95), v3(4.5, 4.6, 20.95), 0.6, 0.18);
  collider(kit, 0, 4.9, 14.3, 14.4, 42.8);
  collider(kit, 5.3, -14, 4.2, 5.2, 42.8);
}

/** Podium footprint of the Hotel Fort Garry (OSM way 32530241): bays and entrance on Broadway, ballroom apse behind. */
const FORT_GARRY_RING: readonly [number, number][] = [
  [-29.3, -16.9], [-29.3, 16.2], [-26.5, 16.2], [-25.6, 17], [-23.3, 17], [-22.6, 16.2], [-16.8, 17], [-16.2, 16.3],
  [-13.1, 16.3], [-13.1, 15.7], [-5.5, 15.7], [-5.5, 24.4], [4.6, 24.4], [4.6, 15.7], [12.9, 15.6], [12.9, 16.4],
  [16.2, 16.4], [17, 17.2], [19.3, 17.2], [19.9, 16.4], [23.1, 16.4], [23.8, 17.2], [29.3, 16.4], [29.2, -16.5],
  [15.7, -16.7], [15.7, -18.6], [14.5, -19.6], [12.8, -19.6], [11.9, -16.7], [6.5, -16.7], [6, -20.1], [4, -23],
  [0.8, -24.3], [-4.2, -23.9], [-5.6, -23.1], [-8.1, -18.7], [-8.1, -16.8], [-17, -16.8],
];

/**
 * Hotel Fort Garry (1913): the railway château on Broadway. Pale limestone
 * walls, a steep green copper roof crowded with stone-gabled dormers, tall
 * chimneys, and the red neon name on the roof.
 */
function buildHotelFortGarry(kit: Kit): void {
  const { geo, bulbs, signs } = kit;
  const stone = 0xdcd3bf;
  const stoneShade = 0xc8bea6;
  const copper = 0x3f9c86;
  const W = 58.4;
  const z0 = -16.7;
  const z1 = 16.2;
  const D = z1 - z0;
  const cz = (z0 + z1) / 2;
  const podium = 8.6;
  const eave = 36;
  const deck = 47.2;
  const inset = 5.0;
  // Floodlight wash: a touch, not a glow (playtest: the hotel outshone the city at 0.3).
  const flood = 0.1;
  // Two-storey podium on the real footprint: lobby and dining-room windows.
  geo.use({ color: stoneShade, style: S.Rect, bay: 3.3, storey: 4.1, y0: 0.4, y1: podium - 0.2, seed: 101, lit: 0.5, flood }).prism(FORT_GARRY_RING, 0, podium);
  geo.use({ color: 0xbdb299, flood }).prism(offsetRing(FORT_GARRY_RING, 0.3), podium, podium + 0.5);
  // Eight storeys of rooms, a string course, then a top storey of arched windows.
  const attic = eave - 4.0;
  const rooms = (seed: number, y0: number, y1: number, style: number = S.Rect): Surface => ({ color: stone, style, bay: 2.7, storey: (attic - podium - 0.5) / 8, y0, y1, seed, lit: 0.28, flood });
  geo.use(rooms(102, podium + 0.5, attic)).box(0, podium + 0.5, cz, W, attic - podium - 0.5, D, { top: false, bottom: false });
  geo.use({ ...rooms(105, attic + 0.4, eave - 0.8, S.Arch), storey: eave - attic - 1.0 }).box(0, attic + 0.4, cz, W, eave - attic - 0.4, D, { top: false, bottom: false });
  // Slightly proud end bays break up the long front, as on the real building.
  for (const sx of [-1, 1]) {
    geo.use(rooms(103 + sx, podium + 0.5, attic)).box(sx * (W / 2 - 4.6), podium + 0.5, cz, 9.2, attic - podium - 0.5, D + 1.2, { top: false, bottom: false });
    geo.use({ ...rooms(106 + sx, attic + 0.4, eave - 0.8, S.Arch), storey: eave - attic - 1.0 }).box(sx * (W / 2 - 4.6), attic + 0.4, cz, 9.2, eave - attic - 0.4, D + 1.2, { top: false, bottom: false });
  }
  geo.use({ color: stoneShade, flood }).box(0, attic, cz, W + 1.6, 0.4, D + 2.0);
  geo.use({ color: stoneShade, flood }).box(0, eave - 0.8, cz, W + 1.6, 0.8, D + 2.6);
  // Steep copper roof, truncated to a deck, then chimneys.
  geo.use({ color: copper, style: S.NoSnow, flood });
  roof(geo, 0, cz, W + 0.8, D + 1.8, eave, deck - eave, inset, inset);
  geo.use({ color: 0xbfb49b, flood });
  for (const [x, z] of [[-W / 2 + 8, cz + 4], [-W / 2 + 8, cz - 4], [W / 2 - 8, cz + 4], [W / 2 - 8, cz - 4], [-6, cz - 6], [6, cz - 6]] as const) {
    geo.box(x, deck - 1, z, 1.7, 5.4, 1.2);
    geo.box(x, deck + 4.4, z, 2.1, 0.4, 1.6);
  }
  // Dormers: a lower row of stone wall dormers through the eave, smaller ones above.
  const slope = (deck - eave) / inset;
  const row = (count: number, span: number, y: number, w: number, h: number, faceOffset: number): void => {
    for (let i = 0; i < count; i++) {
      const x = -span / 2 + (i + 0.5) * (span / count);
      dormer(kit, x, y, z1 + 0.9 - faceOffset, w, h, 3.2, stone, copper, flood);
      kit.xf.with(placeMatrix(0, 0, cz * 2, Math.PI), () => dormer(kit, x, y, z1 + 0.9 - faceOffset, w, h, 3.2, stone, copper, flood));
    }
  };
  row(kit.high ? 11 : 7, W - 14, eave - 0.6, 2.3, 3.4, 0);
  row(kit.high ? 7 : 5, W - 20, eave + 5.4, 1.6, 2.3, 5.4 / slope - 0.15);
  for (const sx of [-1, 1]) {
    kit.xf.with(placeMatrix(0, 0, cz, sx * (Math.PI / 2)), () => {
      for (const z of [-7, 0, 7]) dormer(kit, z, eave - 0.6, W / 2 + 0.4, 2.3, 3.4, 3.2, stone, copper, flood);
    });
  }
  // The red neon name on a steel frame along the front of the deck.
  const signZ = z1 + 0.9 - inset - 0.4;
  geo.use({ color: C.iron, style: S.NoSnow });
  for (const x of [-11, -4, 4, 11]) geo.rod(v3(x, deck, signZ - 0.7), v3(x, deck + 4.6, signZ - 0.7), 0.1, 4);
  geo.box(0, deck + 1.9, signZ - 0.45, 25, 2.6, 0.3);
  signs.quad(v3(0, deck + 3.2, signZ - 0.25), 24, 2.4, 0, 'fortGarry', 1.9);
  // Broadway entrance: lit doors, a canopy with a glowing soffit, wreath and swags.
  geo.lamp(-0.45, 0, 24.45, 4.4, 3.8, 0.1, 1.1, 1.0);
  geo.use({ color: C.bronzeDark }).box(-0.45, 4.3, 26.0, 9.6, 0.5, 3.4);
  geo.use({ color: C.doorGlow, style: S.Lamp, bay: 0.85 }).box(-0.45, 4.22, 26.0, 9.2, 0.08, 3.0);
  geo.use({ color: C.iron });
  for (const x of [-4.8, 3.9]) geo.rod(v3(x, 4.8, 27.6), v3(x, 7.6, 24.45), 0.07, 4);
  wreath(kit, v3(-0.45, 6.6, 24.6), 0, 1.0);
  garland(kit, v3(-5.4, 8.3, 24.7), v3(4.5, 8.3, 24.7), 0.9, 0.2);
  bulbs.line(rectLoop(0, cz, W + 2.0, D + 3.0, eave + 0.05), 1.3, FESTIVE, { size: 0.24 });
  bulbs.line([v3(-5.6, 4.85, 27.75), v3(4.7, 4.85, 27.75)], 0.6, WARM_GOLD, { size: 0.18 });
  collider(kit, 0, cz, W / 2 + 0.6, D / 2 + 1.0, deck + 5);
  collider(kit, -0.45, 21, 5.4, 6.8, podium);
  collider(kit, -1, -20.5, 7.6, 4.0, podium);
}

/**
 * Model-frame footprint of the Manitoba Legislative Building (OSM way
 * 26378283), H-shaped, with the portico bay cut back to the front wall: the
 * portico is built separately so its columns stand in front of it.
 */
const LEGISLATURE_RING: readonly [number, number][] = [
  [-15.5, 48.6], [-50.9, 48.3], [-50.9, 45.7], [-52.4, 45.7], [-52.3, 29.7], [-51.3, 29.7], [-51.3, 27.3], [-23.7, 27.5],
  [-23.6, 5.6], [-24.8, 5.6], [-24.8, 7], [-33, 6.9], [-32.9, -9.4], [-24.7, -9.4], [-24.7, -8.6], [-23.6, -8.5],
  [-23.4, -30], [-50.9, -30.2], [-50.9, -32.8], [-52.6, -32.8], [-52.5, -48.6], [-51.3, -48.5], [-51.3, -51.1], [-15.6, -50.8],
  [-15.6, -53.5], [-10.6, -53.5], [-10.5, -63.7], [11.2, -63.5], [11.2, -53.5], [16.1, -53.5], [16, -50.9], [51.5, -50.7],
  [51.5, -48.4], [52.6, -48.4], [52.6, -32.2], [51.5, -32.2], [51.5, -29.7], [23.9, -29.8], [24.1, -7.9], [25.2, -7.9],
  [25.2, -9.3], [33.3, -9.1], [33.1, 7.1], [25.1, 7], [24, 6.2], [23.9, 27.6], [51.4, 27.9], [51.4, 30.4],
  [52.6, 30.4], [52.5, 46.1], [51.4, 46], [51.4, 48.7], [16, 48.2],
];

/**
 * The Golden Boy (1919): gilded runner on one foot, torch raised in his right
 * hand, a sheaf of wheat under his left arm, leaning into his stride. Built
 * at `base` facing +Z, softly glowing (he is floodlit every night).
 */
function goldenBoy(kit: Kit, base: V3): void {
  const { geo, bulbs } = kit;
  const seg = kit.high ? 8 : 6;
  geo.use({ color: 0xe5b04a, style: S.Lamp, bay: 0.6 });
  // Leaning into his stride and turned a little, so the kicked-back leg reads from the street.
  const pose = new THREE.Matrix4().makeRotationY(0.45).multiply(new THREE.Matrix4().makeRotationX(0.14)).setPosition(base.x, base.y, base.z);
  kit.xf.with(pose, () => {
    geo.rod(v3(0.2, 0, 0.05), v3(0.22, 2.3, 0), 0.21, seg); // standing leg
    geo.rod(v3(-0.22, 2.25, 0), v3(-0.32, 1.4, -0.6), 0.2, seg); // thigh of the kicked-back leg
    geo.rod(v3(-0.32, 1.4, -0.6), v3(-0.34, 1.65, -1.45), 0.16, seg); // shin
    geo.box(0, 2.1, 0, 0.84, 1.8, 0.52, { taper: 1.3 }); // torso
    geo.rod(v3(0, 3.85, 0), v3(0, 4.1, 0.02), 0.14, seg); // neck
    const head: [number, number][] = [];
    for (let i = 0; i <= 6; i++) {
      const a = -Math.PI / 2 + (i / 6) * Math.PI;
      head.push([Math.max(0.03, 0.35 * Math.cos(a)), 4.36 + 0.37 * Math.sin(a)]);
    }
    geo.lathe(0, 0.04, head, seg);
    // Right arm up with the torch; left arm cradling the wheat.
    geo.rod(v3(-0.55, 3.75, 0), v3(-0.72, 4.95, 0.22), 0.14, seg);
    geo.rod(v3(-0.72, 4.95, 0.22), v3(-0.74, 5.95, 0.34), 0.12, seg);
    geo.cylinder(-0.75, 5.85, 0.36, 0.08, 0.17, 0.75, seg);
    geo.rod(v3(0.56, 3.75, 0), v3(0.74, 2.95, 0.3), 0.14, seg);
    geo.rod(v3(0.74, 2.95, 0.3), v3(0.42, 2.7, 0.62), 0.12, seg);
    geo.cylinder(0.6, 2.05, 0.62, 0.12, 0.42, 1.55, seg, { top: true });
    bulbs.add(v3(-0.75, 6.85, 0.37), BULB_GOLD, 0.42);
  });
}

/**
 * Manitoba Legislative Building (1920): Tyndall-stone neoclassical H with a
 * six-column Ionic portico on Broadway's axis, a colonnaded drum and dome,
 * and the Golden Boy on top (~74 m).
 */
function buildManitobaLegislature(kit: Kit): void {
  const { geo, bulbs } = kit;
  const ring = LEGISLATURE_RING;
  const seg = kit.high ? 32 : 20;
  const columnStone = 0xe4d8ba;
  const trim = 0xc9b891;
  const flood = 0.3;
  // Floodlit rusticated base, two tall storeys, cornice and parapet.
  geo.use({ color: C.tyndallShade, style: S.Stone, seed: 0.4, lit: 0.35 }).prism(ring, 0, 3.4, { top: false });
  geo.use({ color: C.tyndall, style: S.Rect, bay: 3.6, storey: 5.0, y0: 3.4, y1: 18.4, seed: 121, lit: 0.42, flood }).prism(ring, 3.4, 18.8, { top: false });
  geo.use({ color: trim, flood }).prism(offsetRing(ring, 0.6), 18.8, 19.6);
  geo.use({ color: C.tyndall, flood }).prism(ring, 19.6, 21.2);

  // ---- Portico: podium and steps, six Ionic columns, entablature, pediment.
  geo.use({ color: C.tyndallShade, style: S.Stone, seed: 0.5, lit: 0.3 }).box(0, 0, 56, 34, 3.4, 15.4, { bottom: false });
  for (let k = 0; k < 6; k++) {
    const depth = 1.05 * (6 - k);
    geo.use({ color: 0xcdbd98 }).box(0, 0, 63.7 + depth / 2, 25 - k * 0.06, 0.57 * (k + 1), depth, { bottom: false });
  }
  geo.use({ color: C.tyndall, flood });
  for (const sx of [-1, 1]) geo.box(sx * 15.8, 3.4, 55.6, 2.4, 13.8, 14.6, { bottom: false });
  geo.lamp(0, 3.4, 48.62, 4.2, 6.6, 0.1, 1.0, 0.9);
  for (const x of [-7.6, 7.6]) geo.lamp(x, 4.4, 48.62, 2.2, 5.0, 0.1, 0.75, 0.8);
  const columns = [-12.9, -7.75, -2.6, 2.6, 7.75, 12.9];
  for (const x of columns) column(kit, x, 3.4, 61.6, 13.8, 0.75, columnStone, flood);
  geo.use({ color: 0xd2c29c, flood }).box(0, 17.2, 55.5, 34, 2.2, 15.4);
  geo.use({ color: trim, flood }).box(0, 19.4, 55.6, 35, 0.6, 16.4);
  geo.use({ color: C.tyndall, flood });
  kit.xf.with(placeMatrix(0, 0, 55.6, Math.PI / 2), () => roof(geo, 0, 0, 16.4, 35, 20.0, 6.2, 0, 17.5));
  wreath(kit, v3(0, 22.1, 64.0), 0, 1.4);

  // ---- Dome: square attic, colonnaded drum, dome, lantern, Golden Boy.
  geo.use({ color: C.tyndall, style: S.Rect, bay: 3.2, storey: 3.4, y0: 21.6, y1: 26.6, seed: 122, lit: 0.5, flood }).box(0, 19.6, 0, 26, 7.6, 26);
  geo.use({ color: trim, flood }).box(0, 27.2, 0, 27.6, 0.8, 27.6);
  geo.use({ color: C.tyndallShade, flood }).cylinder(0, 28.0, 0, 11.0, 11.0, 1.6, seg, { top: true });
  geo.use({ color: C.tyndall, style: S.BigArch, bay: (2 * Math.PI * 9.2) / 16, storey: 10, y0: 29.6, y1: 39.6, seed: 123, lit: 0.85, flood });
  geo.cylinder(0, 29.6, 0, 9.2, 9.2, 10.4, seg);
  for (let i = 0; i < 16; i++) {
    const a = ((i + 0.5) / 16) * Math.PI * 2;
    column(kit, 10.2 * Math.sin(a), 29.6, 10.2 * Math.cos(a), 10.4, 0.42, columnStone, flood);
  }
  geo.use({ color: 0xd2c29c, flood }).cylinder(0, 40.0, 0, 10.9, 10.9, 1.4, seg, { top: true, bottom: true });
  geo.use({ color: C.tyndall, style: S.Rect, bay: 2.4, storey: 2.8, y0: 41.6, y1: 44.4, seed: 124, lit: 0.6, flood }).cylinder(0, 41.4, 0, 9.4, 9.4, 3.2, seg);
  const domeProfile: [number, number][] = [];
  for (let i = 0; i <= 8; i++) {
    const a = (i / 8) * (Math.PI / 2);
    domeProfile.push([Math.max(0.05, 9.5 * Math.cos(a)), 44.6 + 13 * Math.sin(a)]);
  }
  geo.use({ color: 0x86a497, flood: 0.5 }).lathe(0, 0, domeProfile, seg);
  geo.use({ color: C.tyndall, style: S.BigArch, bay: (2 * Math.PI * 2.6) / 8, storey: 4, y0: 57.6, y1: 61.6, seed: 125, lit: 1 });
  geo.cylinder(0, 57.4, 0, 2.6, 2.6, 4.6, 12);
  geo.use({ color: trim, flood }).cylinder(0, 62.0, 0, 3.0, 3.0, 0.5, 12, { top: true, bottom: true });
  geo.use({ color: 0x86a497, flood: 0.5 }).lathe(0, 0, [[2.8, 62.5], [2.3, 63.6], [1.3, 64.6], [0.6, 65.2], [0.5, 65.9]], 12);
  geo.use({ color: C.gold, style: S.Lamp, bay: 0.4 }).cylinder(0, 65.9, 0, 0.75, 0.6, 0.8, 10, { top: true });
  goldenBoy(kit, v3(0, 66.7, 0));

  // ---- Festive: lights along the front cornice and pediment, rings round the dome.
  bulbs.line([v3(-51.6, 19.7, 49.4), v3(-16.6, 19.7, 49.4)], 1.2, FESTIVE, { size: 0.24 });
  bulbs.line([v3(16.6, 19.7, 49.4), v3(51.6, 19.7, 49.4)], 1.2, FESTIVE, { size: 0.24 });
  bulbs.line([v3(-17.6, 20.15, 64.1), v3(0, 26.35, 64.1), v3(17.6, 20.15, 64.1)], 0.9, WARM_GOLD, { size: 0.22 });
  const circle = (r: number, y: number, n: number): V3[] =>
    Array.from({ length: n + 1 }, (_, i) => v3(r * Math.sin((i / n) * Math.PI * 2), y, r * Math.cos((i / n) * Math.PI * 2)));
  bulbs.line(circle(11.1, 41.5, 48), 1.1, FESTIVE, { size: 0.26 });
  bulbs.line(circle(3.15, 62.55, 16), 0.7, WARM_GOLD, { size: 0.2 });
  for (let i = 0; i < columns.length - 1; i++) {
    garland(kit, v3(columns[i] + 0.9, 16.4, 62.5), v3(columns[i + 1] - 0.9, 16.4, 62.5), 0.8, 0.18);
  }
  collider(kit, 0, 38, 52.6, 11, 21.2);
  collider(kit, 0, -40.2, 52.6, 11.2, 21.2);
  collider(kit, 0, -1, 24.1, 29.5, 21.2);
  collider(kit, 0, -1, 33.3, 8.3, 21.2);
  collider(kit, 0.3, -57.5, 11, 6.5, 21.2);
  collider(kit, 0, 59.2, 17.5, 10.8, 26.2);
  collider(kit, 0, 0, 11.2, 11.2, 66);
}

/** Model-frame footprint of The Forks Market (OSM way 27073048): two old stables joined by a glazed court, a front range on the plaza. */
const FORKS_RING: readonly [number, number][] = [
  [40.8, -39.3], [40.6, 26], [45.1, 26], [45.1, 37.1], [28.9, 37.1], [28.9, 32.4], [20.5, 32.4], [20.5, 37.2],
  [9.8, 37.1], [9.9, 39.7], [-2.8, 39.7], [-2.8, 38.6], [-13.4, 38.6], [-13.4, 33.3], [-22, 33.3], [-22, 38.1],
  [-38.3, 38], [-38.3, 32.2], [-43.3, 32.1], [-44.7, 30.9], [-45.1, 29.1], [-43.5, 26.9], [-34, 26.7], [-33.9, -12.6],
  [-3, -12.4], [-3.3, -13.9], [0.5, -14.7], [1.1, -12.3], [8.2, -14.4], [7.8, -39.7],
];

/** The lookout tower is square to the compass, not to the market: its yaw in the market's frame. */
const FORKS_TOWER_YAW = -Math.atan2(0.897, 0.443);
/** Model-frame footprint of the glass entrance pavilion at the tower's foot (OSM, 6 m). */
const FORKS_PAVILION_RING: readonly [number, number][] = [
  [7.1, 44], [10.4, 51.2], [-0.6, 56.4], [-6.8, 43.3], [-2.1, 41.1], [-2.8, 39.7], [1, 39.7], [3.9, 45.6],
];

/**
 * The Forks Market (1909–12 railway stables, a market since 1989): two long
 * brick stables under shallow gables, joined by a warm glass-roofed court and
 * a front range on the plaza; in front, the teal steel-and-glass lookout
 * tower (a star on its cap) and the white tent cone of The Canopy.
 */
function buildForksMarket(kit: Kit): void {
  const { geo, bulbs, signs } = kit;
  const brick = 0x8e4733;
  const dark = 0x5e2c20;
  const canopy = 0x2f5a46;
  const teal = 0x3f8f86;
  // Ground storey on the real footprint: shopfront arches, mostly lit.
  geo.use({ color: brick, style: S.Arch, bay: 3.6, storey: 5.2, y0: 0.3, y1: 5.2, seed: 131, lit: 0.72 }).prism(FORKS_RING, 0, 5.2);
  // Upper storeys of the two stables and the front range, under shallow (10°) gables.
  const upper = (seed: number, h: number): Surface => ({ color: brick, style: S.Arch, bay: 3.0, storey: h, y0: 5.2, y1: 5.2 + h, seed, lit: 0.42 });
  geo.use(upper(132, 5.4)).box(24.3, 5.2, -5.8, 32.6, 5.4, 66.4, { top: false });
  geo.use({ color: dark }).box(24.3, 10.6, -5.8, 33.4, 0.5, 67.2);
  geo.use(upper(133, 5.4)).box(-18.45, 5.2, 12.2, 30.9, 5.4, 49.2, { top: false });
  geo.use({ color: dark }).box(-18.45, 10.6, 12.2, 31.7, 0.5, 50.0);
  geo.use(upper(134, 4.0)).box(3.4, 5.2, 32.1, 83, 4.0, 10.4, { top: false });
  geo.use({ color: dark }).box(3.4, 9.2, 32.1, 83.8, 0.45, 11.2);
  geo.use({ color: brick });
  kit.xf.with(placeMatrix(24.3, 0, -5.8, Math.PI / 2), () => roof(geo, 0, 0, 67.2, 33.4, 11.1, 2.9, 0, 16.7));
  kit.xf.with(placeMatrix(-18.45, 0, 12.2, Math.PI / 2), () => roof(geo, 0, 0, 50.0, 31.7, 11.1, 2.8, 0, 15.85));
  roof(geo, 3.4, 32.1, 83.8, 11.2, 9.65, 1.0, 0, 5.6);
  // The glazed court between the stables: a warm-glowing glass gable.
  const glass: Surface = { color: 0xffc98a, style: S.Glow, bay: 1.6, storey: 1.3, seed: 135, lit: 0.55 };
  geo.use(glass).box(2.5, 5.2, -12.3, 11, 4.2, 0.3, { top: false, bottom: false });
  geo.use(glass);
  kit.xf.with(placeMatrix(2.5, 0, 7.25, Math.PI / 2), () => roof(geo, 0, 0, 39.3, 11.4, 9.4, 4.0, 0, 5.7));
  // Front: green steel canopies with lit soffits either side of the tower, market boards, lights.
  const front = 37.3;
  for (const [a, b] of [[-36.6, -7.2], [10.8, 43.4]] as const) {
    geo.use({ color: canopy }).box((a + b) / 2, 3.9, front + 1.3, b - a, 0.4, 2.6);
    geo.use({ color: C.doorGlow, style: S.Lamp, bay: 0.8 }).box((a + b) / 2, 3.83, front + 1.3, b - a - 0.6, 0.07, 2.2);
    garland(kit, v3(a + 0.6, 4.3, front + 2.7), v3(b - 0.6, 4.3, front + 2.7), 1.2, 0.2, FESTIVE, 1.1);
  }
  for (const x of [-17.5, 24]) signs.quad(v3(x, 7.2, front + 0.06), 15.5, 1.65, 0, 'forks', 1.0);
  bulbs.line([v3(-38.4, 9.75, front + 0.65), v3(44.9, 9.75, front + 0.65)], 1.2, WARM_GOLD, { size: 0.22 });
  bulbs.line(rectLoop(24.3, -5.8, 33.7, 67.5, 11.15), 1.4, FESTIVE, { size: 0.22 });
  bulbs.line(rectLoop(-18.45, 12.2, 32.0, 50.3, 11.15), 1.4, FESTIVE, { size: 0.22 });

  // ---- Glass pavilion and the teal lookout tower (OSM: 18.3 m, glass, pyramid roof).
  geo.use({ color: 0x9ec9c4, style: S.CurtainLight, bay: 2.2, storey: 3.0, y0: 0, y1: 6, seed: 137, lit: 0.85 }).prism(FORKS_PAVILION_RING, 0, 6);
  geo.use({ color: teal }).prism(offsetRing(FORKS_PAVILION_RING, 0.3), 6, 6.4);
  kit.xf.with(placeMatrix(5.45, 0, 41.25, FORKS_TOWER_YAW), () => {
    const half = 3.3;
    geo.use({ color: 0x9ec9c4, style: S.CurtainLight, bay: 1.65, storey: 3.5, y0: 0, y1: 14, seed: 138, lit: 0.8 });
    geo.box(0, 0, 0, half * 2 - 0.4, 14, half * 2 - 0.4, { top: false });
    geo.use({ color: teal });
    for (const [sx, sz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) geo.box(sx * half, 0, sz * half, 0.5, 18.3, 0.5);
    for (const y of [3.5, 7, 10.5, 14]) geo.box(0, y - 0.2, 0, half * 2 + 0.3, 0.4, half * 2 + 0.3);
    // Open lookout deck: railings, then the teal glass pyramid with a star.
    geo.use({ color: C.iron, style: S.NoSnow });
    for (const s of [-1, 1]) {
      geo.box(s * (half + 0.05), 14.2, 0, 0.08, 1.1, half * 2);
      geo.box(0, 14.2, s * (half + 0.05), half * 2, 1.1, 0.08);
    }
    geo.use({ color: teal }).box(0, 18.3, 0, half * 2 + 1.2, 0.4, half * 2 + 1.2);
    geo.use({ color: 0x5fb3a6, style: S.Glow, bay: 1.2, storey: 1.0, seed: 139, lit: 0.35 });
    geo.cylinder(0, 18.7, 0, (half + 0.6) * Math.SQRT2, 0.05, 4.2, 4, { theta0: Math.PI / 4, smooth: false });
    geo.use({ color: C.iron }).rod(v3(0, 22.8, 0), v3(0, 24.6, 0), 0.08, 4);
    bulbs.add(v3(0, 25.1, 0), BULB_GOLD, 0.75);
    for (const [sx, sz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
      bulbs.line([v3(sx * (half + 0.6), 18.8, sz * (half + 0.6)), v3(0, 22.8, 0)], 0.8, FESTIVE, { size: 0.2 });
    }
    wreath(kit, v3(0, 12.2, half + 0.1), 0, 1.0);
  });

  // ---- The Canopy: a white tent cone on a ring of green columns, strung like a tree.
  const ccx = 18.25;
  const ccz = 69.5;
  const cSeg = kit.high ? 16 : 10;
  geo.use({ color: 0x3d7a5a });
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    geo.cylinder(ccx + 12.2 * Math.sin(a), 0, ccz + 12.2 * Math.cos(a), 0.38, 0.32, 5.3, 6);
    collider(kit, ccx + 12.2 * Math.sin(a), ccz + 12.2 * Math.cos(a), 0.45, 0.45, 5.3);
  }
  geo.use({ color: C.white, style: S.NoSnow }).cylinder(ccx, 5.2, ccz, 13.2, 0.7, 5.8, cSeg, { bottom: true });
  geo.use({ color: C.iron }).rod(v3(ccx, 10.9, ccz), v3(ccx, 13.0, ccz), 0.12, 5);
  bulbs.add(v3(ccx, 13.4, ccz), BULB_GOLD, 0.45);
  for (let i = 0; i < (kit.high ? 12 : 8); i++) {
    const a = (i / (kit.high ? 12 : 8)) * Math.PI * 2;
    bulbs.line([v3(ccx + 0.9 * Math.sin(a), 11.05, ccz + 0.9 * Math.cos(a)), v3(ccx + 13.35 * Math.sin(a), 5.25, ccz + 13.35 * Math.cos(a))], 1.2, FESTIVE, { size: 0.22, offset: i });
  }

  collider(kit, 24.3, -6.6, 16.6, 33.2, 14);
  collider(kit, -18.45, 12.2, 15.6, 25, 14);
  collider(kit, 3.4, 32.1, 41.8, 5.4, 10.7);
  collider(kit, 2.5, 7.25, 5.8, 19.8, 13.4);
  collider(kit, 1.8, 48, 7, 6.5, 6.4, 0.45);
  collider(kit, 5.45, 41.25, 3.6, 3.6, 22.8, FORKS_TOWER_YAW);
}

/** Model-frame footprint of the Johnston Terminal (OSM way 96899285), stair towers on the Forks Market Road side. */
const JOHNSTON_RING: readonly [number, number][] = [
  [-26.1, 14.4], [-13.9, 14.5], [-13.9, 19.8], [-8.8, 19.7], [-8.8, 14.4], [10.8, 14.4], [10.7, 19.7], [15.6, 19.8],
  [15.7, 14.5], [40.6, 14.5], [41.1, -17], [10.9, -17.2], [10.8, -15.3], [7.7, -15.5], [7.8, -17.5], [1.2, -19.8],
  [-1.1, -19.6], [-5.3, -17.7], [-5.5, -15.3], [-8.4, -15.3], [-8.4, -17], [-41.1, -17.2], [-41, 12.9], [-34.5, 12.6],
];

/**
 * Johnston Terminal (1928 railway cold-storage warehouse, now shops): four
 * storeys of brick with its name painted big across the top, two stair
 * towers and loading-dock canopies.
 */
function buildJohnstonTerminal(kit: Kit): void {
  const { geo, bulbs, signs } = kit;
  const ring = JOHNSTON_RING;
  const brick = 0x8c4a35;
  geo.use({ color: 0x74402f, style: S.Rect, bay: 3.4, storey: 4.4, y0: 0.3, y1: 4.4, seed: 141, lit: 0.66 }).prism(ring, 0, 4.4, { top: false });
  geo.use({ color: 0xb59a74 }).prism(offsetRing(ring, 0.25), 4.4, 4.9);
  geo.use({ color: brick, style: S.Rect, bay: 2.9, storey: 3.1, y0: 4.9, y1: 14.2, seed: 142, lit: 0.38 }).prism(ring, 4.9, 14.2, { top: false });
  geo.use({ color: 0x5e2c20 }).prism(offsetRing(ring, 0.45), 14.2, 14.8);
  geo.use({ color: brick }).prism(ring, 14.8, 15.9);
  // Stair towers rise a storey above the parapet.
  geo.use({ color: brick, style: S.Rect, bay: 2.5, storey: 2.6, y0: 15.9, y1: 18.5, seed: 143, lit: 0.6 });
  for (const [x, w] of [[-11.35, 5.3], [13.15, 5.1]] as const) {
    geo.box(x, 15.9, 17.1, w, 2.6, 5.5);
    geo.use({ color: 0x5e2c20 }).box(x, 18.5, 17.1, w + 0.6, 0.4, 6.1);
    geo.use({ color: brick, style: S.Rect, bay: 2.5, storey: 2.6, y0: 15.9, y1: 18.5, seed: 144, lit: 0.6 });
  }
  // Painted name across the top storey, front and east end.
  signs.quad(v3(1, 12.4, 14.47), 18.6, 2.2, 0, 'johnston', 0.85);
  signs.quad(v3(41.0, 12.4, -1.3), 22, 2.4, Math.PI / 2, 'johnston', 0.85);
  // Loading-dock canopies with lit soffits; lights and wreaths.
  for (const [x, w] of [[-27.5, 26], [28.2, 24.6]] as const) {
    geo.use({ color: C.iron }).box(x, 3.9, 15.7, w, 0.35, 2.5);
    geo.use({ color: C.doorGlow, style: S.Lamp, bay: 0.8 }).box(x, 3.84, 15.7, w - 0.5, 0.07, 2.1);
    garland(kit, v3(x - w / 2 + 0.5, 4.3, 17.0), v3(x + w / 2 - 0.5, 4.3, 17.0), 1.0, 0.2, FESTIVE, 1.1);
  }
  for (const x of [-11.35, 13.15]) wreath(kit, v3(x, 13.0, 19.95), 0, 1.0);
  for (const [a, b] of [[-41.3, -14.1], [-8.6, 10.6], [15.8, 40.8]] as const) {
    bulbs.line([v3(a, 16.0, 14.75), v3(b, 16.0, 14.75)], 1.2, FESTIVE, { size: 0.22 });
  }
  collider(kit, 0, -1.3, 41.2, 16.1, 15.9);
  collider(kit, -11.35, 17.1, 2.8, 2.9, 18.9);
  collider(kit, 13.15, 17.1, 2.7, 2.9, 18.9);
  collider(kit, 0.5, -17.8, 6.2, 2.2, 14.2);
}

/** Model-frame footprint of the 1972 cathedral behind the old façade (OSM way 98266108 east of the ruined nave). */
const ST_BONIFACE_CHURCH_RING: readonly [number, number][] = [
  [14.2, -20.7], [20.6, -20.7], [20.7, -10.2], [16, -10.2], [16, 2.3], [24.8, 11], [13.5, 11.1], [-13, 11.3],
  [-24.8, 11.4], [-16, 2.4], [-16, -9.8], [-21.9, -9.8], [-22, -20.4], [-14.2, -20.4], [-14.2, -22.6], [-12.5, -22.6],
  [-12.6, -30.8], [-14.5, -30.8], [-14.6, -39], [-3.6, -39], [-3.6, -44.6], [-2.1, -44.6], [-2.1, -46], [2.3, -46],
  [2.3, -44.6], [3.6, -44.6], [3.6, -39.4], [14.1, -39.5], [14.2, -30.3], [12.9, -30.3], [12.9, -22.9], [14.1, -22.9],
];

/** Romanesque portal (current frame, facing +Z at z = `face`): lit doors under stepped half-round archivolts. */
function portal(kit: Kit, x: number, face: number, halfWidth: number, springY: number, rings: number): void {
  const { geo } = kit;
  const seg = kit.high ? 12 : 8;
  geo.use({ color: C.doorGlow, style: S.Lamp, bay: 0.9 });
  geo.box(x, 0, face + 0.03, halfWidth * 2, springY, 0.1, { top: false, bottom: false });
  geo.cylinderZ(x, springY, face - 0.02, halfWidth, 0.1, seg * 2);
  geo.use({ color: C.tyndallWarm });
  for (let i = 0; i < rings; i++) {
    const r = halfWidth + 0.35 + i * 0.55;
    const z = face + 0.25 + i * 0.12;
    geo.geometry(new THREE.TorusGeometry(r, 0.24, 5, seg, Math.PI), placeMatrix(x, springY, z));
    for (const sx of [-1, 1]) geo.box(x + sx * r, 0, z, 0.48, springY, 0.48);
  }
}

/**
 * Saint-Boniface Cathedral: the 1906 Tyndall-stone façade that survived the
 * 1968 fire, its rose window now an open ring of sky between the burnt-off
 * towers, the roofless nave walls behind it, and Étienne Gaboury's 1972
 * cathedral built inside the old walls.
 */
function buildStBonifaceCathedral(kit: Kit): void {
  const { geo, bulbs } = kit;
  const seg = kit.high ? 32 : 20;
  const stone: Surface = { color: C.tyndall, style: S.Stone, seed: 0.9, lit: 0.4 };
  // The 1972 cathedral: low stone walls, tall lit slit windows, snowy gable roof.
  geo.use({ color: C.tyndallWarm, style: S.Rect, bay: 2.4, storey: 8.4, y0: 0.4, y1: 8.4, seed: 151, lit: 0.6 }).prism(ST_BONIFACE_CHURCH_RING, 0, 8.4);
  geo.use({ color: 0x5b4636 });
  kit.xf.with(placeMatrix(0, 0, -14, Math.PI / 2), () => roof(geo, 0, 0, 50.5, 26.4, 8.4, 4.2, 0, 13.2));
  // Roofless nave walls of the old cathedral, empty arches, broken tops.
  for (const sx of [-1, 1]) {
    geo.use({ color: C.tyndallShade, style: S.Arch, bay: 4.2, storey: 7.6, y0: 0.6, y1: 8.2, seed: 152 + sx, lit: 0 });
    geo.box(sx * 13.3, 0, 25.2, 1.2, 9.2, 28, { top: false });
    geo.use({ color: C.tyndallShade });
    for (let i = 0; i < 6; i++) {
      const h = 0.6 + ((i * 7 + (sx > 0 ? 3 : 0)) % 5) * 0.45;
      geo.box(sx * 13.3, 9.2, 12.8 + i * 4.8, 1.2, h, 2.6);
    }
  }
  // Towers, burnt down to their belfry stage: floodlit stone, dark belfry arches.
  const belfry: Surface = { color: C.tyndall, style: S.Arch, bay: 2.3, storey: 7.0, y0: 17.6, y1: 24.6, seed: 154, lit: 0 };
  for (const [x, w] of [[-10.6, 7.0], [11.15, 7.3]] as const) {
    geo.use(stone).box(x, 0, 42.6, w, 17.4, 6.8, { top: false });
    geo.use(belfry).box(x, 17.4, 42.6, w, 9.6, 6.8, { top: false, sides: { nz: stone } });
    geo.use({ color: C.tyndallWarm }).box(x, 27, 42.6, w + 0.6, 0.6, 7.4);
    geo.use({ color: C.tyndall });
    for (const [mx, mz] of [[-1, 1], [1, 1], [1, -1], [-1, -1]] as const) geo.box(x + mx * (w / 2 - 0.5), 27.6, 42.6 + mz * 2.9, 1.0, 1.1, 1.0);
    for (const sx of [-1, 1]) geo.use(stone).box(x + sx * (w / 2 + 0.3), 0, 45.9, 1.0, 14, 1.0);
    portal(kit, x, 46.0, 1.25, 3.4, 2);
  }
  // Centre: the gable wall pierced by the open rose window.
  const cx = 0.15;
  geo.use(stone);
  kit.xf.with(placeMatrix(cx, 0, 44.6, 0), () => piercedPanel(geo, 14.6, 24, 0, 2.0, 17.4, 4.4, seg));
  geo.use({ color: C.tyndall });
  kit.xf.with(placeMatrix(cx, 0, 44.6, Math.PI / 2), () => roof(geo, 0, 0, 2.0, 15.2, 24, 7.2, 0, 7.6));
  geo.use({ color: C.tyndallWarm });
  geo.geometry(new THREE.TorusGeometry(4.75, 0.4, 6, seg), placeMatrix(cx, 17.4, 45.62));
  portal(kit, cx, 45.6, 1.9, 4.6, 3);
  // Festive: a ring of gold bulbs round the rose window, lights on the gable and towers.
  const rose: V3[] = Array.from({ length: 41 }, (_, i) => {
    const a = (i / 40) * Math.PI * 2;
    return v3(cx + 5.45 * Math.cos(a), 17.4 + 5.45 * Math.sin(a), 46.0);
  });
  bulbs.line(rose, 0.75, WARM_GOLD, { size: 0.22 });
  bulbs.line([v3(cx - 7.7, 24.1, 45.75), v3(cx, 31.35, 45.75), v3(cx + 7.7, 24.1, 45.75)], 0.9, FESTIVE, { size: 0.22 });
  for (const [x, w] of [[-10.6, 7.0], [11.15, 7.3]] as const) bulbs.line(rectLoop(x, 42.6, w + 0.9, 7.7, 27.65), 1.0, FESTIVE, { size: 0.2 });
  garland(kit, v3(cx - 3.0, 9.6, 46.2), v3(cx + 3.3, 9.6, 46.2), 0.9, 0.2);
  wreath(kit, v3(cx, 27.6, 45.75), 0, 1.15);
  collider(kit, 0, 42.6, 14.8, 3.6, 31);
  collider(kit, -13.3, 25.2, 0.8, 14, 10.5);
  collider(kit, 13.3, 25.2, 0.8, 14, 10.5);
  collider(kit, 0, -17.4, 16.2, 28.6, 12.6);
  collider(kit, 0, 6.8, 24.8, 4.6, 8.4);
}

// =============================================================================
// Materials
// =============================================================================

/** Varyings, uniforms and the hash helper for the landmark surface shader. */
const LANDMARK_FRAGMENT_HEADER = /* glsl */ `
varying vec2 vLmUv;
varying vec4 vLmWin;
varying vec4 vLmWin2;
varying vec3 vLmNormal;
varying float vLmFlood;
uniform vec3 uLmSnow;
uniform vec3 uLmGlass;
uniform vec3 uLmInk;
uniform vec3 uLmLit;
uniform vec3 uLmLitAlt;
uniform vec3 uLmTrim;
uniform vec3 uLmMullionLight;
uniform float uLmLitIntensity;

// Sin-free hash (stable on all GPUs).
float lmHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
`;

/**
 * Landmark surface body (after <color_fragment>): windows, curtain walls,
 * glowing glass and snow, all from metre-scaled per-face coordinates.
 * Interior lines are inked in-shader (warm near-black) because the post-pass
 * ink only sees geometric edges.
 */
const LANDMARK_FRAGMENT_BODY = /* glsl */ `
vec3 lmGlow = vec3(0.0);
{
  float style = floor(vLmWin.x + 0.5);
  vec3 wall = diffuseColor.rgb;
  vec3 outCol = wall;
  float u = vLmUv.x;
  float v = vLmUv.y;
  float faceW = max(vLmWin.w, 0.01);
  float bayT = max(vLmWin.y, 0.05);
  float storey = max(vLmWin.z, 0.1);
  float y0 = vLmWin2.x;
  float y1 = vLmWin2.y;
  float seed = vLmWin2.z;
  float litF = vLmWin2.w;
  float nb = max(1.0, floor(faceW / bayT + 0.5));
  float bw = faceW / nb;
  float bi = clamp(floor(u / bw), 0.0, nb - 1.0);
  float dx = u - (bi + 0.5) * bw;
  float ax = abs(dx);
  float si = floor((v - y0) / storey);
  float sv = v - y0 - si * storey;
  bool band = v > y0 && v < y1 && u > -0.01 && u < faceW + 0.01 && vLmNormal.y < 0.5 && vLmNormal.y > -0.5;
  float rnd = lmHash(vec2(bi + seed * 131.0, si + seed * 71.0 + floor(faceW * 3.7)));
  float lit = step(rnd, litF);
  vec3 litCol = mix(uLmLit, uLmLitAlt, lmHash(vec2(si + 3.0, bi + seed)));
  vec3 darkGlass = uLmGlass * (0.85 + 0.35 * step(0.6, fract((u * 0.31 + v * 0.17))));

  if ((style == 1.0 || style == 2.0) && band) {
    // Punched windows: frame, sill, lintel/arch, cross muntins.
    float hw = clamp(bw * 0.28, 0.4, 1.15);
    float wb = storey * 0.22;
    float wh = storey * 0.6;
    float ty = sv - wb;
    float d;
    if (style == 2.0 && ty > wh - hw) d = max(length(vec2(ax, ty - (wh - hw))) - hw, -ty);
    else d = max(ax - hw, max(-ty, ty - wh));
    if (d < 0.0) {
      float munt = step(ax, 0.05) + step(abs(ty - wh * 0.55), 0.05);
      vec3 glass = lit > 0.5 ? litCol * 0.55 : darkGlass;
      outCol = munt > 0.0 ? uLmInk : glass;
      if (lit > 0.5 && munt == 0.0) lmGlow = litCol * uLmLitIntensity;
    } else if (d < 0.13) {
      outCol = uLmInk;
    } else if (ty > -0.24 && ty < 0.0 && ax < hw + 0.2) {
      outCol = uLmTrim;
    } else if (style == 1.0 && ty > wh && ty < wh + 0.28 && ax < hw + 0.14) {
      outCol = uLmTrim * 0.92;
    }
  } else if ((style == 3.0 || style == 7.0) && band) {
    // Curtain wall: mullion grid, cartoon reflection streaks, a few lit panels.
    float mull = max(step(bw * 0.5 - 0.09, ax), step(sv, 0.14));
    float streak = step(0.72, fract((u * 0.55 + v * 0.9) / 11.0));
    vec3 glass = wall * (0.82 + 0.3 * streak);
    if (lit > 0.5) {
      // Lit from inside: warm lower part of the panel only (desk lamps).
      float lamp = step(sv, storey * 0.62);
      glass = mix(glass, litCol, 0.4 * lamp);
      lmGlow = litCol * 0.55 * lamp;
    }
    vec3 mullion = style == 7.0 ? uLmMullionLight : wall * 0.42;
    outCol = mull > 0.0 ? mullion : glass;
    if (mull > 0.0) lmGlow = vec3(0.0);
  } else if (style == 4.0) {
    // Glowing glass: every panel emits (bloom), dark mullions.
    float mull = max(step(bw * 0.5 - 0.07, ax), step(fract(v / storey) * storey, 0.1));
    float flicker = 0.85 + 0.15 * lmHash(vec2(bi + seed, floor(v / storey)));
    outCol = mull > 0.0 ? uLmInk : wall * 0.6;
    lmGlow = mull > 0.0 ? vec3(0.0) : wall * litF * flicker * (0.8 + 0.2 * clamp(v / 60.0, 0.0, 1.0));
  } else if (style == 5.0 && band) {
    // One tall round-headed window per bay, gridded panes.
    float hw = bw * 0.31;
    float wh = (y1 - y0) - 0.5;
    float ty = v - y0 - 0.2;
    float d = ty > wh - hw ? max(length(vec2(ax, ty - (wh - hw))) - hw, -ty) : max(ax - hw, -ty);
    if (d < 0.0) {
      float pane = step(abs(fract(dx / 0.95 + 0.5) - 0.5) * 0.95, 0.05) + step(abs(fract(ty / 1.15) - 0.5) * 1.15, 0.05);
      vec3 glass = lit > 0.5 ? litCol * 0.55 : darkGlass;
      outCol = pane > 0.0 ? uLmInk : glass;
      if (lit > 0.5 && pane == 0.0) lmGlow = litCol * uLmLitIntensity * 0.95;
    } else if (d < 0.2) {
      outCol = uLmInk;
    } else if (d < 0.75) {
      outCol = mix(wall, uLmTrim, 0.6);
    }
  } else if (style == 6.0 && band) {
    // Continuous vertical glass ribbons between pale precast fins, thin
    // dark spandrel lines each storey (the Richardson's pinstripe).
    float fin = step(bw * 0.5 - 0.3, ax);
    if (fin > 0.0) outCol = mix(wall, uLmTrim, 0.32);
    else {
      float spandrel = step(sv, 0.55);
      outCol = spandrel > 0.0 ? wall * 0.62 : (lit > 0.5 ? litCol * 0.55 : darkGlass * 0.8);
      if (lit > 0.5 && spandrel == 0.0) lmGlow = litCol * uLmLitIntensity * 0.85;
      if (ax > bw * 0.5 - 0.38) outCol = uLmInk;
    }
  } else if (style == 8.0 && abs(vLmNormal.y) < 0.62) {
    // Dressed stone: 1.4 m courses, staggered 3.2 m joints, per-block tint.
    float row = floor(v / 1.4);
    float along = (u + row * 1.3) / 3.2;
    float joint = max(step(fract(v / 1.4), 0.05), step(fract(along), 0.022));
    outCol = wall * (1.0 - 0.16 * joint) * (0.94 + 0.1 * lmHash(vec2(row, floor(along)) + seed));
    // Ground floodlights (lit = strength): a warm wash fading up the wall,
    // so the stone reads at night instead of a black silhouette.
    lmGlow = mix(uLmLit, wall, 0.45) * litF * exp(-max(v, 0.0) / 5.0) * (1.0 - 0.3 * joint);
  } else if (style == 10.0) {
    // Lit glazing: ink border round the opening, optional pane grid.
    float pane = vLmWin.z;
    float edge = y1 > y0 ? min(min(u, faceW - u), min(v - y0, y1 - v)) : 1.0;
    float grid = pane > 0.05
      ? max(step(abs(fract(u / pane + 0.5) - 0.5) * pane, 0.05), step(abs(fract((v - y0) / pane + 0.5) - 0.5) * pane, 0.05))
      : 0.0;
    if (edge < 0.14 || grid > 0.0) outCol = uLmInk;
    else lmGlow = wall * vLmWin.y;
  }

  // Snow on anything facing up (roofs, cornices, sills of the massing).
  if (style != 4.0 && style != 9.0 && style != 10.0 && vLmNormal.y > 0.62) outCol = uLmSnow;
  // Contact grime at the foot of walls.
  if (v < 0.55 && abs(vLmNormal.y) < 0.5 && style != 10.0) outCol *= 0.8;
  // Floodlit landmarks: warm uplight over the surface, strongest low down,
  // weaker on snow (which would otherwise flare white).
  if (vLmFlood > 0.0 && style != 4.0 && style != 10.0) {
    float fall = 1.0 - 0.5 * clamp(v / 50.0, 0.0, 1.0);
    float facing = vLmNormal.y > 0.62 ? 0.3 : 1.0;
    lmGlow += mix(uLmLit, outCol, 0.6) * vLmFlood * fall * facing;
  }
  diffuseColor.rgb = outCol;
}
`;

/**
 * Creates the shared landmark material: cel-shaded (3-band toon gradient,
 * like every other building) with the window/glass/snow shader injected.
 * `toonifyScene` leaves it alone (it is already a MeshToonMaterial).
 */
function createLandmarkMaterial(): THREE.MeshToonMaterial {
  const material = new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: getToonGradient() });
  const uniforms = {
    uLmSnow: { value: new THREE.Color(C.snow) },
    uLmGlass: { value: new THREE.Color(0x26304a) },
    uLmInk: { value: new THREE.Color(C.ink) },
    // Same lamp-lit interiors as the façade shader (2,700 K-ish).
    uLmLit: { value: new THREE.Color(0xf59a3c) },
    uLmLitAlt: { value: new THREE.Color(0xffc978) },
    uLmTrim: { value: new THREE.Color(C.tyndall) },
    uLmMullionLight: { value: new THREE.Color(0xe8e4da) },
    // Matches DEFAULT_FACADE_TUNING.litIntensity: pane cores just bloom.
    uLmLitIntensity: { value: 1.35 },
  };
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        /* glsl */ `#include <common>
        attribute vec2 aLmUv;
        attribute vec4 aLmWin;
        attribute vec4 aLmWin2;
        attribute float aLmFlood;
        varying vec2 vLmUv;
        varying vec4 vLmWin;
        varying vec4 vLmWin2;
        varying vec3 vLmNormal;
        varying float vLmFlood;`,
      )
      .replace(
        '#include <begin_vertex>',
        /* glsl */ `#include <begin_vertex>
        vLmUv = aLmUv;
        vLmWin = aLmWin;
        vLmWin2 = aLmWin2;
        vLmFlood = aLmFlood;
        vLmNormal = normalize(mat3(modelMatrix) * normal);`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${LANDMARK_FRAGMENT_HEADER}`)
      .replace('#include <color_fragment>', `#include <color_fragment>\n${LANDMARK_FRAGMENT_BODY}`)
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n totalEmissiveRadiance += lmGlow;');
  };
  material.customProgramCacheKey = () => 'landmark-toon-v2';
  return material;
}

/**
 * Unlit bulb material: HDR vertex colours (bloom), marquee chase driven by a
 * time uniform in the shader (bulbs with `aChase >= 0` cycle in thirds).
 */
function createBulbMaterial(time: { value: number }): THREE.MeshBasicMaterial {
  const material = new THREE.MeshBasicMaterial({ vertexColors: true });
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uLmTime = time;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aChase;\nvarying float vChase;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvChase = aChase;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uLmTime;\nvarying float vChase;')
      .replace(
        '#include <color_fragment>',
        /* glsl */ `#include <color_fragment>
        if (vChase >= 0.0) {
          float phase = fract(vChase - uLmTime * 1.4);
          diffuseColor.rgb *= phase < 0.34 ? 1.0 : 0.2;
        }`,
      );
  };
  material.customProgramCacheKey = () => 'landmark-bulbs-v1';
  return material;
}

/** Fits `text` into `maxWidth` by shrinking the font size (`weight`: optional CSS font weight, e.g. 'bold'). */
function fitFont(ctx: CanvasRenderingContext2D, text: string, family: string, size: number, maxWidth: number, weight = ''): void {
  let px = size;
  ctx.font = `${weight} ${px}px ${family}`;
  while (ctx.measureText(text).width > maxWidth && px > 8) {
    px -= 2;
    ctx.font = `${weight} ${px}px ${family}`;
  }
}

/**
 * Paints the hand-lettered sign atlas (runtime canvas; no imagery).
 * Returns null where there is no DOM (unit tests).
 */
function createSignTexture(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = SIGN_ATLAS_SIZE;
  canvas.height = SIGN_ATLAS_SIZE;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  // The game's festive face first (main.ts loads it before the world builds), period fallbacks after.
  const serif = '"Mountains of Christmas", Georgia, "Times New Roman", serif';
  const display = '"Mountains of Christmas", "Arial Black", Impact, "Helvetica Neue", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  // Marquee board: cream bulb-letters on oxblood, gold border.
  {
    const r = SIGN_REGIONS.marquee;
    ctx.fillStyle = '#5a1712';
    ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.strokeStyle = '#d9b46a';
    ctx.lineWidth = 8;
    ctx.strokeRect(r.x + 6, r.y + 6, r.w - 12, r.h - 12);
    ctx.fillStyle = '#ffe9b8';
    fitFont(ctx, 'PANTAGES PLAYHOUSE', display, 84, r.w - 60, 'bold');
    ctx.fillText('PANTAGES PLAYHOUSE', r.x + r.w / 2, r.y + r.h / 2 + 4);
  }
  // Ghost sign: faded cream on brick.
  {
    const r = SIGN_REGIONS.ghost;
    ctx.fillStyle = '#7c3a2a';
    ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.fillStyle = '#d9cbb0';
    ctx.strokeStyle = '#d9cbb0';
    ctx.lineWidth = 5;
    ctx.strokeRect(r.x + 14, r.y + 12, r.w - 28, r.h - 24);
    fitFont(ctx, 'J.H. ASHDOWN', display, 96, r.w - 80, 'bold');
    ctx.fillText('J.H. ASHDOWN', r.x + r.w / 2, r.y + 72);
    fitFont(ctx, 'HARDWARE  CO.  LIMITED', serif, 52, r.w - 120, 'bold');
    ctx.fillText('HARDWARE  CO.  LIMITED', r.x + r.w / 2, r.y + 150);
  }
  // Carved name bands: dark bronze letters on stone.
  for (const [key, text, bg] of [
    ['station', 'UNION  STATION', '#cdbb93'],
    ['bmo', 'BANK  OF  MONTREAL', '#c9c1ae'],
    ['esplanade', 'ESPLANADE RIEL', '#e9e5dc'],
  ] as const) {
    const r = SIGN_REGIONS[key];
    ctx.fillStyle = bg;
    ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.fillStyle = '#3a2a1e';
    fitFont(ctx, text, serif, 78, r.w - 50, 'bold');
    ctx.fillText(text, r.x + r.w / 2, r.y + r.h / 2 + 3);
  }
  // Rooftop neon: red tubes on a dark frame, painted with their own halo.
  {
    const r = SIGN_REGIONS.fortGarry;
    ctx.fillStyle = '#1b1216';
    ctx.fillRect(r.x, r.y, r.w, r.h);
    fitFont(ctx, 'HOTEL  FORT  GARRY', display, 80, r.w - 70, 'bold');
    ctx.shadowColor = '#ff3b2a';
    ctx.shadowBlur = 22;
    ctx.fillStyle = '#ff5a48';
    ctx.fillText('HOTEL  FORT  GARRY', r.x + r.w / 2, r.y + r.h / 2 + 4);
    ctx.shadowBlur = 0;
    // Hot core of each tube.
    ctx.strokeStyle = '#ffd6c8';
    ctx.lineWidth = 2;
    ctx.strokeText('HOTEL  FORT  GARRY', r.x + r.w / 2, r.y + r.h / 2 + 4);
  }
  // Painted market board: cream on bottle green, gold border.
  {
    const r = SIGN_REGIONS.forks;
    ctx.fillStyle = '#23402f';
    ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.strokeStyle = '#d9b46a';
    ctx.lineWidth = 6;
    ctx.strokeRect(r.x + 6, r.y + 6, r.w - 12, r.h - 12);
    ctx.fillStyle = '#f3e6c4';
    fitFont(ctx, 'THE  FORKS  MARKET', display, 76, r.w - 70, 'bold');
    ctx.fillText('THE  FORKS  MARKET', r.x + r.w / 2, r.y + r.h / 2 + 4);
  }
  // Terracotta frieze with bronze letters.
  {
    const r = SIGN_REGIONS.erc;
    ctx.fillStyle = '#e4d6b6';
    ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.fillStyle = '#4a3424';
    fitFont(ctx, 'ELECTRIC  RAILWAY  CHAMBERS', serif, 70, r.w - 50, 'bold');
    ctx.fillText('ELECTRIC  RAILWAY  CHAMBERS', r.x + r.w / 2, r.y + r.h / 2 + 3);
  }
  // Freshly painted parapet name: white block letters on brick.
  {
    const r = SIGN_REGIONS.johnston;
    ctx.fillStyle = '#7a3a2a';
    ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.fillStyle = '#efe6d2';
    fitFont(ctx, 'JOHNSTON  TERMINAL', display, 80, r.w - 60, 'bold');
    ctx.fillText('JOHNSTON  TERMINAL', r.x + r.w / 2, r.y + r.h / 2 + 4);
  }
  // Vertical blade: stacked letters.
  {
    const r = SIGN_REGIONS.blade;
    ctx.fillStyle = '#5a1712';
    ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.strokeStyle = '#d9b46a';
    ctx.lineWidth = 6;
    ctx.strokeRect(r.x + 5, r.y + 5, r.w - 10, r.h - 10);
    ctx.fillStyle = '#ffe9b8';
    ctx.font = `bold 52px ${display}`;
    const letters = 'PANTAGES';
    const stepY = (r.h - 30) / letters.length;
    for (let i = 0; i < letters.length; i++) ctx.fillText(letters[i], r.x + r.w / 2, r.y + 15 + stepY * (i + 0.5));
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

// =============================================================================
// Entry point
// =============================================================================

/** Detail threshold: below this viewScale the low-detail kit is built. */
const HIGH_DETAIL_MIN_VIEW_SCALE = 0.75;

/**
 * Builds every landmark whose site lies inside the map.
 *
 * @param map - The processed OSM slice.
 * @param options - Optional detail scaling (mobile passes viewScale 0.55).
 * @returns The landmark group, colliders, ink exclusions and stats.
 */
export function buildLandmarks(map: GameMap, options: LandmarkOptions = {}): Landmarks {
  const viewScale = options.viewScale ?? 1;
  const high = viewScale >= HIGH_DETAIL_MIN_VIEW_SCALE;
  const placements = landmarkPlacements(map);
  const group = new THREE.Group();
  group.name = 'Landmarks';

  const xf = new Xform();
  const bulbs = new BulbBuilder(xf, high ? 1 : 1.7);
  const signs = new SignBuilder(xf);
  const fine = new GeoBuilder(xf);
  const material = createLandmarkMaterial();
  const colliders: LandmarkCollider[] = [];
  const perLandmark: Partial<Record<LandmarkId, number>> = {};
  const geometries: THREE.BufferGeometry[] = [];
  let triangles = 0;

  const builders: Record<LandmarkId, (kit: Kit) => void> = {
    cmhr: buildCmhr,
    'esplanade-riel': (kit) => {
      const west = projectLatLon(map.meta, ESPLANADE_WEST.lat, ESPLANADE_WEST.lon);
      const east = projectLatLon(map.meta, ESPLANADE_EAST.lat, ESPLANADE_EAST.lon);
      buildEsplanadeRiel(kit, west, east);
    },
    'union-bank-tower': buildUnionBankTower,
    'ashdown-warehouse': buildAshdownWarehouse,
    'pantages-playhouse': buildPantages,
    'richardson-building': buildRichardson,
    'bank-of-montreal': buildBankOfMontreal,
    'union-station': buildUnionStation,
    'electric-railway-chambers': buildElectricRailwayChambers,
    'confederation-building': buildConfederationBuilding,
    'hotel-fort-garry': buildHotelFortGarry,
    'manitoba-legislature': buildManitobaLegislature,
    'forks-market': buildForksMarket,
    'johnston-terminal': buildJohnstonTerminal,
    'st-boniface-cathedral': buildStBonifaceCathedral,
  };

  for (const placement of placements) {
    if (!placement.insideBounds) continue;
    // The bridge is authored directly in world coordinates (identity root).
    const worldAuthored = placement.id === 'esplanade-riel';
    const root = worldAuthored ? new THREE.Matrix4() : placeMatrix(placement.x, 0, placement.z, placement.yaw);
    xf.setRoot(root);
    const geo = new GeoBuilder(xf);
    const kit: Kit = { geo, fine, bulbs, signs, xf, high, colliders: [] };
    builders[placement.id](kit);
    const geometry = geo.build();
    geometries.push(geometry);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = `Landmark(${placement.id})`;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    group.add(mesh);
    perLandmark[placement.id] = geo.triangleCount;
    triangles += geo.triangleCount;
    // Model-frame colliders → world.
    if (worldAuthored) {
      colliders.push(...kit.colliders);
      continue;
    }
    const cos = Math.cos(placement.yaw);
    const sin = Math.sin(placement.yaw);
    for (const c of kit.colliders) {
      colliders.push({
        x: placement.x + c.x * cos + c.z * sin,
        z: placement.z - c.x * sin + c.z * cos,
        halfX: c.halfX,
        halfZ: c.halfZ,
        height: c.height,
        yaw: c.yaw + placement.yaw,
      });
    }
  }

  const inkExcluded: THREE.Object3D[] = [];
  if (fine.triangleCount > 0) {
    const geometry = fine.build();
    geometries.push(geometry);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'LandmarkCables';
    mesh.matrixAutoUpdate = false;
    group.add(mesh);
    inkExcluded.push(mesh);
    triangles += fine.triangleCount;
  }
  const time = { value: 0 };
  const bulbMaterial = createBulbMaterial(time);
  let drawCalls = group.children.length;
  if (bulbs.count > 0) {
    const geometry = bulbs.build();
    geometries.push(geometry);
    const mesh = new THREE.Mesh(geometry, bulbMaterial);
    mesh.name = 'LandmarkBulbs';
    mesh.matrixAutoUpdate = false;
    // Advance the marquee chase just before drawing (wall clock: ambience).
    mesh.onBeforeRender = () => {
      time.value = performance.now() / 1000;
    };
    group.add(mesh);
    inkExcluded.push(mesh);
    triangles += bulbs.triangleCount;
    drawCalls++;
  }

  const signTexture = signs.empty ? null : createSignTexture();
  const signMaterial = new THREE.MeshBasicMaterial({ map: signTexture, vertexColors: true });
  if (signTexture) {
    const geometry = signs.build();
    geometries.push(geometry);
    const mesh = new THREE.Mesh(geometry, signMaterial);
    mesh.name = 'LandmarkSigns';
    mesh.matrixAutoUpdate = false;
    group.add(mesh);
    inkExcluded.push(mesh);
    triangles += geometry.getAttribute('position').count / 3;
    drawCalls++;
  }

  return {
    group,
    colliders,
    inkExcluded,
    placements,
    stats: { triangles: Math.round(triangles), drawCalls, bulbs: bulbs.count, perLandmark },
    dispose(): void {
      for (const geometry of geometries) geometry.dispose();
      material.dispose();
      bulbMaterial.dispose();
      signMaterial.dispose();
      signTexture?.dispose();
      group.clear();
    },
  };
}
