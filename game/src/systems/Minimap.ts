import type { Household } from '../game/RunState';
import type { GameMap, RoadSegment } from '../world/MapData';

/**
 * Google-Maps-style minimap and "what street am I on".
 *
 * The whole district is drawn ONCE into an offscreen canvas (land, parks,
 * water, buildings, cased roads with major roads in yellow, street labels),
 * in the familiar Google palette the user asked for. Each frame the minimap
 * canvas copies a rotated window of that image around the sleigh
 * (heading-up, like turn-by-turn navigation) and draws live markers on top:
 * delivery houses, Bad Santa while he gives chase, and the player chevron.
 * Off-screen markers are pinned to the rim so the player always knows which
 * way to go.
 *
 * The current street is the nearest named road segment, found through a
 * uniform grid of segments and refreshed a few times per second.
 *
 * Owned by Game: `update()` once per frame with the sleigh pose and markers.
 */

/** Map texture resolution (pixels per metre); ~2,000 px across the district. */
const TEXTURE_PX_PER_M = 0.7;
/** Margin around the extract bbox drawn into the texture (m). */
const TEXTURE_MARGIN_M = 150;
/** Radius of world visible on the minimap (m): about two city blocks each way. */
const VIEW_RADIUS_M = 170;
/** A point counts as "on" a street within this distance of its centreline (m). */
const STREET_SNAP_M = 25;
/** Street lookup grid cell size (m). */
const GRID_CELL_M = 50;
/** Street-name refresh interval (s); a street name doesn't need 60 Hz. */
const STREET_REFRESH_S = 0.2;

/** Google Maps palette (approximate, standard style). */
const COLORS = {
  land: '#f1efe9',
  park: '#c8e6c4',
  water: '#a8d2e6',
  building: '#e3dfd8',
  buildingEdge: '#d4cfc6',
  roadCasing: '#d3cfc7',
  road: '#ffffff',
  majorCasing: '#e8b84a',
  major: '#fde293',
  trunkCasing: '#e08f3a',
  trunk: '#f9b26b',
  label: '#5f6368',
  labelHalo: '#ffffff',
  player: '#1a73e8',
} as const;

const MAJOR_CLASSES = new Set(['primary', 'secondary', 'primary_link', 'secondary_link']);
const TRUNK_CLASSES = new Set(['motorway', 'trunk', 'motorway_link', 'trunk_link']);
const LABELLED_CLASSES = new Set(['trunk', 'primary', 'secondary', 'tertiary']);

/** A road segment in the street-lookup grid. */
interface StreetSegment {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  name: string;
}

/** A marker to draw: a delivery house, or a pursuer (`threat`). */
export interface MinimapMarker {
  x: number;
  z: number;
  household: Household;
  /** A pursuer (Bad Santa): drawn as a bigger solid red pin, ignoring `household`. */
  threat?: boolean;
}

export class Minimap {
  private readonly texture: HTMLCanvasElement;
  private readonly context: CanvasRenderingContext2D;
  private readonly minX: number;
  private readonly minZ: number;
  private readonly grid = new Map<string, StreetSegment[]>();
  private streetTimer = 0;
  private currentStreet = '';
  private sizePx = 0;

  /**
   * @param canvas - The HUD's minimap canvas.
   * @param streetLabel - Element showing the current street name.
   * @param map - Processed OSM slice.
   */
  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly streetLabel: HTMLElement,
    map: GameMap,
  ) {
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Minimap: 2D canvas unavailable.');
    this.context = context;

    // Texture bounds: the extract bbox in local metres plus a margin.
    const halfWidth = ((map.meta.east - map.meta.west) * 111320 * Math.cos((map.meta.originLat * Math.PI) / 180)) / 2;
    const halfDepth = ((map.meta.north - map.meta.south) * 110540) / 2;
    this.minX = -halfWidth - TEXTURE_MARGIN_M;
    this.minZ = -halfDepth - TEXTURE_MARGIN_M;
    this.texture = document.createElement('canvas');
    this.texture.width = Math.ceil((halfWidth + TEXTURE_MARGIN_M) * 2 * TEXTURE_PX_PER_M);
    this.texture.height = Math.ceil((halfDepth + TEXTURE_MARGIN_M) * 2 * TEXTURE_PX_PER_M);
    this.paintTexture(map);
    this.buildStreetGrid(map.roads);
  }

  /** The street the sleigh is on ("" if none nearby). */
  get street(): string {
    return this.currentStreet;
  }

  /**
   * Redraws the minimap around the sleigh and refreshes the street name.
   *
   * @param deltaSeconds - Frame time.
   * @param x - Sleigh x (m).
   * @param z - Sleigh z (m).
   * @param heading - Sleigh heading (rad, 0 = north / -z, clockwise +).
   * @param markers - Undelivered houses (plus Bad Santa while he is about).
   */
  update(deltaSeconds: number, x: number, z: number, heading: number, markers: readonly MinimapMarker[]): void {
    this.resizeIfNeeded();
    const ctx = this.context;
    const size = this.sizePx;
    const radius = size / 2;
    const scale = radius / VIEW_RADIUS_M; // minimap px per metre

    ctx.clearRect(0, 0, size, size);
    ctx.save();
    ctx.beginPath();
    ctx.arc(radius, radius, radius, 0, Math.PI * 2);
    ctx.clip();

    // Heading-up: rotate the world so the sleigh's travel direction points up.
    ctx.fillStyle = COLORS.land;
    ctx.fillRect(0, 0, size, size);
    ctx.translate(radius, radius);
    ctx.rotate(-heading);
    const k = scale / TEXTURE_PX_PER_M;
    ctx.drawImage(
      this.texture,
      -(x - this.minX) * TEXTURE_PX_PER_M * k,
      -(z - this.minZ) * TEXTURE_PX_PER_M * k,
      this.texture.width * k,
      this.texture.height * k,
    );
    ctx.restore();

    // Markers (rotated into view space; pinned to the rim if far).
    const sin = Math.sin(-heading);
    const cos = Math.cos(-heading);
    this.drawCompass(radius, sin, cos);
    for (const marker of markers) {
      const dx = marker.x - x;
      const dz = marker.z - z;
      let mx = (dx * cos - dz * sin) * scale;
      let my = (dx * sin + dz * cos) * scale;
      const distance = Math.hypot(mx, my);
      const rim = radius - 9;
      const pinned = distance > rim;
      if (pinned) {
        mx = (mx / distance) * rim;
        my = (my / distance) * rim;
      }
      this.drawMarker(radius + mx, radius + my, marker.household, pinned, marker.threat === true);
    }

    this.drawPlayer(radius, radius);
    this.updateStreet(deltaSeconds, x, z);
  }

  /** Keeps the canvas buffer at its CSS size × device pixel ratio. */
  private resizeIfNeeded(): void {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const css = this.canvas.clientWidth || 180;
    const target = Math.round(css * dpr);
    if (this.canvas.width !== target) {
      this.canvas.width = target;
      this.canvas.height = target;
    }
    this.sizePx = target;
  }

  /** Paints the static map once (Google layer order: land, parks, water, buildings, roads, labels). */
  private paintTexture(map: GameMap): void {
    const ctx = this.texture.getContext('2d');
    if (!ctx) throw new Error('Minimap: 2D canvas unavailable.');
    const px = (value: number, min: number): number => (value - min) * TEXTURE_PX_PER_M;
    const tracePath = (points: readonly [number, number][]): void => {
      ctx.beginPath();
      points.forEach(([x, z], i) => (i === 0 ? ctx.moveTo(px(x, this.minX), px(z, this.minZ)) : ctx.lineTo(px(x, this.minX), px(z, this.minZ))));
    };
    const polygon = (points: readonly [number, number][]): void => {
      tracePath(points);
      ctx.closePath();
    };

    ctx.fillStyle = COLORS.land;
    ctx.fillRect(0, 0, this.texture.width, this.texture.height);

    ctx.fillStyle = COLORS.park;
    for (const park of map.parks) {
      polygon(park.points);
      ctx.fill();
    }
    ctx.fillStyle = COLORS.water;
    for (const water of map.water) {
      polygon(water.points);
      ctx.fill();
    }
    ctx.fillStyle = COLORS.building;
    ctx.strokeStyle = COLORS.buildingEdge;
    ctx.lineWidth = 1;
    for (const building of map.buildings) {
      polygon(building.footprint);
      ctx.fill();
      ctx.stroke();
    }

    // Roads in two passes (casing under fill) so junctions merge cleanly;
    // minor roads first so major ones draw over them.
    const ordered = [...map.roads].sort((a, b) => roadRank(a) - roadRank(b));
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const pass of ['casing', 'fill'] as const) {
      for (const road of ordered) {
        const rank = roadRank(road);
        const width = Math.max(2.5, road.width * TEXTURE_PX_PER_M * 1.15);
        ctx.lineWidth = pass === 'casing' ? width + 2 : width;
        ctx.strokeStyle =
          rank === 2
            ? pass === 'casing' ? COLORS.trunkCasing : COLORS.trunk
            : rank === 1
              ? pass === 'casing' ? COLORS.majorCasing : COLORS.major
              : pass === 'casing' ? COLORS.roadCasing : COLORS.road;
        tracePath(road.points);
        ctx.stroke();
      }
    }

    // Labels: each named major street once, along its longest segment.
    ctx.font = '600 11px "Roboto", "Avenir Next", "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const longest = new Map<string, { length: number; ax: number; az: number; bx: number; bz: number }>();
    for (const road of map.roads) {
      if (!road.name || !LABELLED_CLASSES.has(road.class)) continue;
      for (let i = 0; i < road.points.length - 1; i++) {
        const [ax, az] = road.points[i];
        const [bx, bz] = road.points[i + 1];
        const length = Math.hypot(bx - ax, bz - az);
        if (length > (longest.get(road.name)?.length ?? 0)) longest.set(road.name, { length, ax, az, bx, bz });
      }
    }
    for (const [name, segment] of longest) {
      if (segment.length < 60) continue;
      let angle = Math.atan2(segment.bz - segment.az, segment.bx - segment.ax);
      if (angle > Math.PI / 2 || angle < -Math.PI / 2) angle += Math.PI; // keep text upright on the texture
      ctx.save();
      ctx.translate(px((segment.ax + segment.bx) / 2, this.minX), px((segment.az + segment.bz) / 2, this.minZ));
      ctx.rotate(angle);
      ctx.lineWidth = 3;
      ctx.strokeStyle = COLORS.labelHalo;
      ctx.strokeText(name, 0, 0);
      ctx.fillStyle = COLORS.label;
      ctx.fillText(name, 0, 0);
      ctx.restore();
    }
  }

  /** Buckets named road segments into a grid for fast nearest-street lookups. */
  private buildStreetGrid(roads: readonly RoadSegment[]): void {
    for (const road of roads) {
      if (!road.name) continue;
      for (let i = 0; i < road.points.length - 1; i++) {
        const [ax, az] = road.points[i];
        const [bx, bz] = road.points[i + 1];
        const segment: StreetSegment = { ax, az, bx, bz, name: road.name };
        // Register in every cell the segment's padded bbox touches.
        const x0 = Math.floor((Math.min(ax, bx) - STREET_SNAP_M) / GRID_CELL_M);
        const x1 = Math.floor((Math.max(ax, bx) + STREET_SNAP_M) / GRID_CELL_M);
        const z0 = Math.floor((Math.min(az, bz) - STREET_SNAP_M) / GRID_CELL_M);
        const z1 = Math.floor((Math.max(az, bz) + STREET_SNAP_M) / GRID_CELL_M);
        for (let gx = x0; gx <= x1; gx++) {
          for (let gz = z0; gz <= z1; gz++) {
            const key = `${gx},${gz}`;
            const cell = this.grid.get(key);
            if (cell) cell.push(segment);
            else this.grid.set(key, [segment]);
          }
        }
      }
    }
  }

  /** Refreshes the current street a few times per second. */
  private updateStreet(deltaSeconds: number, x: number, z: number): void {
    this.streetTimer -= deltaSeconds;
    if (this.streetTimer > 0) return;
    this.streetTimer = STREET_REFRESH_S;
    const name = this.nearestStreet(x, z);
    if (name !== this.currentStreet) {
      this.currentStreet = name;
      this.streetLabel.textContent = name;
      this.streetLabel.hidden = name === '';
    }
  }

  /** Name of the nearest named street within STREET_SNAP_M, or "". */
  nearestStreet(x: number, z: number): string {
    const cell = this.grid.get(`${Math.floor(x / GRID_CELL_M)},${Math.floor(z / GRID_CELL_M)}`);
    if (!cell) return '';
    let best = STREET_SNAP_M;
    let name = '';
    for (const s of cell) {
      const abx = s.bx - s.ax;
      const abz = s.bz - s.az;
      const lengthSq = abx * abx + abz * abz;
      const t = lengthSq > 0 ? Math.min(1, Math.max(0, ((x - s.ax) * abx + (z - s.az) * abz) / lengthSq)) : 0;
      const distance = Math.hypot(x - (s.ax + abx * t), z - (s.az + abz * t));
      if (distance < best) {
        best = distance;
        name = s.name;
      }
    }
    return name;
  }

  /**
   * Delivery pin: gold disc with a white ring for nice, dark coal disc with a
   * red ring for naughty; a threat (Bad Santa) is a bigger red disc with a dark ring.
   */
  private drawMarker(x: number, y: number, household: Household, pinned: boolean, threat = false): void {
    const ctx = this.context;
    const dpr = this.sizePx / (this.canvas.clientWidth || 180);
    const r = (pinned ? 5 : 7) * (threat ? 1.3 : 1) * dpr;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = threat ? '#e0261b' : household === 'nice' ? '#f6b400' : '#2a2420';
    ctx.fill();
    ctx.lineWidth = 2 * dpr;
    ctx.strokeStyle = threat ? '#2a0a08' : household === 'nice' ? '#ffffff' : '#d0352b';
    ctx.stroke();
  }

  /**
   * N/E/S/W letters just inside the rim. The map is heading-up, so world north
   * (-z) sits at view angle -heading; the other points follow at 90° steps.
   * N is red and larger, like a compass needle; the rest are grey with a halo.
   */
  private drawCompass(radius: number, sin: number, cos: number): void {
    const ctx = this.context;
    const dpr = this.sizePx / (this.canvas.clientWidth || 180);
    const inset = radius - 10 * dpr;
    // View-space unit vectors of world north/east/south/west (same transform as markers).
    const points: readonly [string, number, number][] = [
      ['N', sin, -cos],
      ['E', cos, sin],
      ['S', -sin, cos],
      ['W', -cos, -sin],
    ];
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    for (const [letter, ux, uy] of points) {
      const north = letter === 'N';
      const x = radius + ux * inset;
      const y = radius + uy * inset;
      ctx.font = `${north ? 800 : 700} ${(north ? 13 : 10) * dpr}px "Roboto", "Avenir Next", "Segoe UI", sans-serif`;
      ctx.lineWidth = 3 * dpr;
      ctx.strokeStyle = COLORS.labelHalo;
      ctx.strokeText(letter, x, y);
      ctx.fillStyle = north ? '#d0352b' : COLORS.label;
      ctx.fillText(letter, x, y);
    }
    ctx.restore();
  }

  /** Google-style navigation chevron at the centre, pointing up (direction of travel). */
  private drawPlayer(x: number, y: number): void {
    const ctx = this.context;
    const dpr = this.sizePx / (this.canvas.clientWidth || 180);
    const s = 9 * dpr;
    ctx.beginPath();
    ctx.moveTo(x, y - s);
    ctx.lineTo(x + s * 0.75, y + s * 0.8);
    ctx.lineTo(x, y + s * 0.35);
    ctx.lineTo(x - s * 0.75, y + s * 0.8);
    ctx.closePath();
    ctx.fillStyle = COLORS.player;
    ctx.fill();
    ctx.lineWidth = 2 * dpr;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
  }
}

/** Draw order / colour rank: 0 local, 1 major (yellow), 2 trunk (orange). */
function roadRank(road: RoadSegment): number {
  if (TRUNK_CLASSES.has(road.class)) return 2;
  if (MAJOR_CLASSES.has(road.class)) return 1;
  return 0;
}
