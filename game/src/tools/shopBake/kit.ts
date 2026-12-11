import * as THREE from 'three';
import { createWreathGeometry } from '../../world/WreathModel';

/**
 * Building blocks for the shop-interior bake (bakeShopInteriors.ts): painted
 * canvas textures, materials, the room shell three-fenestra projects onto,
 * warm lamps and Christmas dressing. Everything is built from
 * MeshStandardMaterial and cel-shaded afterwards by the game's own
 * `toonifyScene`, exactly as the city is.
 *
 * Units are metres. The shop window is the z = 0 plane (x right, y up), the
 * room runs back to z = -{@link ROOM.depth}.
 */

/**
 * The room box three-fenestra assumes, at the game's settings
 * (ShopWindows.ts: depth 0.8 of the pane's larger side, back-wall scale
 * 0.66): a 3 m square opening, 2.4 m deep. The baking camera is the
 * library's pinhole: on the axis, `0.66 * 0.8 / 0.34` openings in front of
 * the glass, framing the opening exactly, so the back wall fills the middle
 * 66 % of the cell.
 */
export const ROOM = { width: 3, height: 3, depth: 2.4 } as const;
const BACK_SCALE = 0.66;
const DEPTH_RATIO = 0.8;
/** Camera distance (m) in front of the window plane. */
export const CAMERA_DISTANCE = ((BACK_SCALE * DEPTH_RATIO) / (1 - BACK_SCALE)) * ROOM.width;
/** Vertical field of view (deg) that frames the opening edge to edge. */
export const CAMERA_FOV = THREE.MathUtils.radToDeg(2 * Math.atan(ROOM.height / 2 / CAMERA_DISTANCE));

// =============================================================================
// Painted textures
// =============================================================================

/** Paints a canvas texture (sRGB, repeating). */
export function paint(width: number, height: number, draw: (g: CanvasRenderingContext2D, w: number, h: number) => void): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const g = canvas.getContext('2d');
  if (!g) throw new Error('2D canvas unavailable');
  draw(g, width, height);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.anisotropy = 8;
  return texture;
}

/** Deterministic pseudo-random sequence (mulberry32) so every bake is identical. */
export function sequence(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Wallpaper stripes: `bands` of [colour, width px] repeated across a 256 px tile. */
export function stripes(bands: [string, number][]): THREE.CanvasTexture {
  return paint(256, 64, (g, w, h) => {
    let x = 0;
    while (x < w) {
      for (const [color, width] of bands) {
        g.fillStyle = color;
        g.fillRect(x, 0, width, h);
        x += width;
      }
    }
  });
}

/** Damask-style wallpaper: a ground colour with a repeating diamond-and-dot motif. */
export function damask(ground: string, motif: string): THREE.CanvasTexture {
  return paint(128, 128, (g, w, h) => {
    g.fillStyle = ground;
    g.fillRect(0, 0, w, h);
    g.fillStyle = motif;
    for (const [cx, cy] of [[w / 2, h / 2], [0, 0], [w, 0], [0, h], [w, h]]) {
      g.beginPath();
      g.moveTo(cx, cy - 30);
      g.quadraticCurveTo(cx + 6, cy - 6, cx + 22, cy);
      g.quadraticCurveTo(cx + 6, cy + 6, cx, cy + 30);
      g.quadraticCurveTo(cx - 6, cy + 6, cx - 22, cy);
      g.quadraticCurveTo(cx - 6, cy - 6, cx, cy - 30);
      g.fill();
    }
    for (const [cx, cy] of [[w / 2, 0], [0, h / 2], [w, h / 2], [w / 2, h]]) {
      g.beginPath();
      g.arc(cx, cy, 5, 0, Math.PI * 2);
      g.fill();
    }
  });
}

/** Small floral sprig wallpaper (tea room, florist). */
export function sprigs(ground: string, flower: string, leaf: string): THREE.CanvasTexture {
  return paint(128, 128, (g, w, h) => {
    g.fillStyle = ground;
    g.fillRect(0, 0, w, h);
    for (const [cx, cy] of [[32, 32], [96, 96]]) {
      g.strokeStyle = leaf;
      g.lineWidth = 4;
      g.beginPath();
      g.moveTo(cx - 12, cy + 14);
      g.quadraticCurveTo(cx, cy + 4, cx + 12, cy + 14);
      g.stroke();
      g.fillStyle = flower;
      for (let k = 0; k < 5; k++) {
        const a = (k / 5) * Math.PI * 2;
        g.beginPath();
        g.arc(cx + Math.cos(a) * 6, cy + Math.sin(a) * 6, 5, 0, Math.PI * 2);
        g.fill();
      }
    }
  });
}

/** Square tiles with grout (butcher, diner walls). */
export function tiles(tile: string, grout: string, count = 4): THREE.CanvasTexture {
  return paint(128, 128, (g, w, h) => {
    g.fillStyle = grout;
    g.fillRect(0, 0, w, h);
    g.fillStyle = tile;
    const s = w / count;
    for (let i = 0; i < count; i++) for (let j = 0; j < count; j++) g.fillRect(i * s + 2, j * s + 2, s - 4, s - 4);
  });
}

/** Two-colour checkerboard (diner and soda-fountain floors). */
export function checker(a: string, b: string): THREE.CanvasTexture {
  const texture = paint(64, 64, (g, w, h) => {
    g.fillStyle = a;
    g.fillRect(0, 0, w, h);
    g.fillStyle = b;
    g.fillRect(0, 0, w / 2, h / 2);
    g.fillRect(w / 2, h / 2, w / 2, h / 2);
  });
  texture.magFilter = THREE.NearestFilter;
  return texture;
}

/** Wood planks with staggered butt joints and a little grain. */
export function planks(base: string, seam: string, seed = 7): THREE.CanvasTexture {
  const random = sequence(seed);
  return paint(256, 256, (g, w, h) => {
    const rows = 8;
    const rh = h / rows;
    for (let r = 0; r < rows; r++) {
      const shade = 0.88 + random() * 0.2;
      g.fillStyle = base;
      g.fillRect(0, r * rh, w, rh);
      g.fillStyle = `rgba(0,0,0,${(1 - shade + 0.1).toFixed(2)})`;
      g.fillRect(0, r * rh, w, rh);
      g.fillStyle = seam;
      g.fillRect(0, r * rh, w, 2);
      const joint = random() * w;
      g.fillRect(joint, r * rh, 2, rh);
      g.fillStyle = 'rgba(0,0,0,0.08)';
      for (let k = 0; k < 3; k++) g.fillRect(0, r * rh + 5 + k * 9 + random() * 4, w, 1);
    }
  });
}

/** Pressed-tin ceiling: square coffers with a raised boss. */
export function pressedTin(base: string, line: string): THREE.CanvasTexture {
  return paint(128, 128, (g, w, h) => {
    g.fillStyle = base;
    g.fillRect(0, 0, w, h);
    g.strokeStyle = line;
    g.lineWidth = 3;
    g.strokeRect(6, 6, w - 12, h - 12);
    g.strokeRect(22, 22, w - 44, h - 44);
    g.beginPath();
    g.arc(w / 2, h / 2, 14, 0, Math.PI * 2);
    g.stroke();
  });
}

/** Diagonal candy stripes (candy canes, barber pole, hat boxes). */
export function candy(a: string, b: string, bands = 4): THREE.CanvasTexture {
  return paint(128, 128, (g, w, h) => {
    g.fillStyle = a;
    g.fillRect(0, 0, w, h);
    g.fillStyle = b;
    const step = w / bands;
    for (let k = -bands; k < bands * 2; k++) {
      g.beginPath();
      g.moveTo(k * step, 0);
      g.lineTo(k * step + step / 2, 0);
      g.lineTo(k * step + step / 2 + h, h);
      g.lineTo(k * step + h, h);
      g.fill();
    }
  });
}

/** Marble: cream with soft grey veins. */
export function marble(base: string, vein: string, seed = 3): THREE.CanvasTexture {
  const random = sequence(seed);
  return paint(256, 256, (g, w, h) => {
    g.fillStyle = base;
    g.fillRect(0, 0, w, h);
    g.strokeStyle = vein;
    for (let k = 0; k < 7; k++) {
      g.lineWidth = 1 + random() * 2;
      g.beginPath();
      let x = random() * w;
      let y = 0;
      g.moveTo(x, y);
      while (y < h) {
        x += (random() - 0.5) * 40;
        y += 20 + random() * 30;
        g.lineTo(x, y);
      }
      g.stroke();
    }
  });
}

// =============================================================================
// Materials and primitives
// =============================================================================

/** Material options for {@link mat}. */
export interface MatOptions {
  map?: THREE.Texture;
  /** Self-light (linear multiplier of `color`): bulbs, glowing glass. */
  glow?: number;
  opacity?: number;
  side?: THREE.Side;
  vertexColors?: boolean;
}

/** A standard material (cel-shaded later by toonifyScene). */
export function mat(color: THREE.ColorRepresentation, options: MatOptions = {}): THREE.MeshStandardMaterial {
  const c = new THREE.Color(color);
  return new THREE.MeshStandardMaterial({
    color: c,
    map: options.map ?? null,
    emissive: options.glow ? c.clone().multiplyScalar(options.glow) : new THREE.Color(0),
    transparent: options.opacity !== undefined,
    opacity: options.opacity ?? 1,
    side: options.side ?? THREE.FrontSide,
    vertexColors: options.vertexColors ?? false,
    roughness: 0.8,
  });
}

/** A mesh positioned in its parent. */
export function mesh(geometry: THREE.BufferGeometry, material: THREE.Material, x = 0, y = 0, z = 0): THREE.Mesh {
  const m = new THREE.Mesh(geometry, material);
  m.position.set(x, y, z);
  m.castShadow = true;
  m.receiveShadow = true;
  return m;
}

/** An axis-aligned box whose bottom-centre sits at (x, y, z). */
export function box(w: number, h: number, d: number, material: THREE.Material, x = 0, y = 0, z = 0): THREE.Mesh {
  return mesh(new THREE.BoxGeometry(w, h, d), material, x, y + h / 2, z);
}

/** A vertical cylinder whose bottom-centre sits at (x, y, z). */
export function cyl(rTop: number, rBottom: number, h: number, material: THREE.Material, x = 0, y = 0, z = 0, segments = 20): THREE.Mesh {
  return mesh(new THREE.CylinderGeometry(rTop, rBottom, h, segments), material, x, y + h / 2, z);
}

/** A lathe from a [radius, height] profile, bottom at y. */
export function lathe(profile: [number, number][], material: THREE.Material, x = 0, y = 0, z = 0, segments = 24): THREE.Mesh {
  return mesh(new THREE.LatheGeometry(profile.map(([r, h]) => new THREE.Vector2(r, h)), segments), material, x, y, z);
}

/** A group at (x, y, z), optionally turned about y. */
export function group(x = 0, y = 0, z = 0, yaw = 0, ...children: THREE.Object3D[]): THREE.Group {
  const g = new THREE.Group();
  g.position.set(x, y, z);
  g.rotation.y = yaw;
  if (children.length) g.add(...children);
  return g;
}

// =============================================================================
// Room shell
// =============================================================================

/** Surfaces of a shop. */
export interface ShellStyle {
  wall: THREE.Texture | THREE.ColorRepresentation;
  /** Wall texture tile size (m). */
  wallTile?: number;
  floor: THREE.Texture | THREE.ColorRepresentation;
  floorTile?: number;
  ceiling: THREE.Texture | THREE.ColorRepresentation;
  /** Wainscot panelling colour (lower 0.95 m) or null for none. */
  wainscot?: THREE.ColorRepresentation | null;
  /** Moulding / trim colour. */
  trim: THREE.ColorRepresentation;
}

/** A wall plane facing into the room with world-scaled texture repeat. */
function surface(fill: THREE.Texture | THREE.ColorRepresentation, w: number, h: number, tile: number): THREE.Mesh {
  let material: THREE.MeshStandardMaterial;
  if (fill instanceof THREE.Texture) {
    const map = fill.clone();
    map.repeat.set(w / tile, h / tile);
    map.needsUpdate = true;
    material = mat(0xffffff, { map });
  } else {
    material = mat(fill);
  }
  const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), material);
  m.receiveShadow = true;
  return m;
}

/**
 * The room box: back wall, side walls, floor and ceiling (all facing in),
 * plus baseboards, crown moulding and optional panelled wainscot, so every
 * corner gets an inked edge and the walls read as built, not flat.
 */
export function shell(style: ShellStyle): THREE.Group {
  const { width: W, height: H, depth: D } = ROOM;
  const room = new THREE.Group();
  const wallTile = style.wallTile ?? 0.8;
  const back = surface(style.wall, W, H, wallTile);
  back.position.set(0, H / 2, -D);
  const left = surface(style.wall, D, H, wallTile);
  left.rotation.y = Math.PI / 2;
  left.position.set(-W / 2, H / 2, -D / 2);
  const right = surface(style.wall, D, H, wallTile);
  right.rotation.y = -Math.PI / 2;
  right.position.set(W / 2, H / 2, -D / 2);
  const floor = surface(style.floor, W, D, style.floorTile ?? 0.8);
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(0, 0, -D / 2);
  const ceiling = surface(style.ceiling, W, D, 0.6);
  // Toon shading gives back-lit faces a third of every lamp, so a cream
  // ceiling over the pendants flared to flat white: it is painted darker.
  (ceiling.material as THREE.MeshStandardMaterial).color.multiplyScalar(0.55);
  ceiling.rotation.x = Math.PI / 2;
  ceiling.position.set(0, H, -D / 2);
  room.add(back, left, right, floor, ceiling);

  const trim = mat(style.trim);
  // Runs along the back and both side walls at height y: [size along, height, depth out].
  const band = (y: number, h: number, out: number, material: THREE.Material): void => {
    room.add(box(W, h, out, material, 0, y, -D + out / 2));
    room.add(box(out, h, D, material, -W / 2 + out / 2, y, -D / 2));
    room.add(box(out, h, D, material, W / 2 - out / 2, y, -D / 2));
  };
  band(0, 0.14, 0.03, trim);
  band(H - 0.16, 0.16, 0.06, trim);
  if (style.wainscot !== undefined && style.wainscot !== null) {
    const panel = mat(style.wainscot);
    band(0.14, 0.82, 0.02, panel);
    band(0.94, 0.06, 0.045, trim);
    // Raised panels on the back wall, every ~0.6 m.
    for (let x = -W / 2 + 0.35; x < W / 2 - 0.2; x += 0.62) room.add(box(0.46, 0.5, 0.02, trim, x + 0.08, 0.3, -D + 0.03));
  }
  return room;
}

// =============================================================================
// Light and Christmas dressing
// =============================================================================

/** Warm incandescent bulb colour (2700 K-ish). */
export const LAMP_COLOR = 0xffc27a;

/**
 * A pendant lamp hanging from the ceiling at (x, z): cord, enamel or glass
 * shade and a glowing bulb, plus the warm point light it throws.
 *
 * @param drop - Cord length (m) below the ceiling.
 * @param shade - Shade colour.
 * @param intensity - Point-light intensity (candela).
 */
export function pendant(x: number, z: number, drop = 0.55, shade: THREE.ColorRepresentation = 0x2f4a3a, intensity = 4): THREE.Group {
  const lamp = group(x, ROOM.height - drop, z);
  lamp.add(cyl(0.008, 0.008, drop, mat(0x1a1410), 0, 0, 0, 6));
  lamp.add(lathe([[0.02, 0.0], [0.05, -0.02], [0.17, -0.13], [0.2, -0.16], [0.0, -0.16]].map(([r, h]) => [r, h + 0.01]) as [number, number][], mat(shade, { side: THREE.DoubleSide })));
  const bulb = mesh(new THREE.SphereGeometry(0.06, 12, 8), mat(0xfff1d0, { glow: 2.2 }), 0, -0.15, 0);
  bulb.castShadow = false;
  lamp.add(bulb);
  // The light sits up inside the shade, so the shade shadows the ceiling and
  // the room gets the downward pool of an enamel pendant, not a lit ceiling.
  const light = new THREE.PointLight(LAMP_COLOR, intensity, 6, 1.6);
  light.position.set(0, -0.1, 0);
  lamp.add(light);
  return lamp;
}

/** Christmas bulb colours (C7s), slightly over 1 so they bloom in the bake. */
const BULBS = [0xe24a3a, 0x4caa55, 0xf2c14e, 0x5d8fd6, 0xffe0a8];

/**
 * A fir garland swagged along the given points (each span sags), with
 * coloured bulbs and red bows at the hanging points: the room's Christmas
 * read in one sweep.
 */
export function garland(points: [number, number, number][], sag = 0.18, bulbs = true, seed = 11): THREE.Group {
  const random = sequence(seed);
  const g = new THREE.Group();
  const green = mat(0x2d5a32);
  const dark = mat(0x1f3f25);
  const bow = mat(0xb32a2a);
  for (let i = 0; i + 1 < points.length; i++) {
    const a = new THREE.Vector3(...points[i]);
    const b = new THREE.Vector3(...points[i + 1]);
    const mid = a.clone().lerp(b, 0.5);
    mid.y -= sag;
    const curve = new THREE.QuadraticBezierCurve3(a, mid, b);
    g.add(mesh(new THREE.TubeGeometry(curve, 24, 0.045, 6), green));
    // Sprig tufts along the rope so it reads as fir, not a hose.
    for (let k = 0; k <= 14; k++) {
      const p = curve.getPoint(k / 14);
      const tuft = mesh(new THREE.IcosahedronGeometry(0.055 + random() * 0.02, 0), random() < 0.5 ? green : dark, p.x, p.y - 0.01, p.z);
      tuft.rotation.set(random() * 3, random() * 3, random() * 3);
      g.add(tuft);
      if (bulbs && k % 3 === 1) {
        const color = BULBS[(i * 5 + k) % BULBS.length];
        g.add(mesh(new THREE.SphereGeometry(0.022, 8, 6), mat(color, { glow: 1.3 }), p.x, p.y - 0.07, p.z + 0.01));
      }
    }
  }
  for (const p of points) {
    g.add(mesh(new THREE.SphereGeometry(0.05, 8, 6), bow, p[0], p[1], p[2]));
    for (const side of [-1, 1]) {
      const loop = mesh(new THREE.ConeGeometry(0.05, 0.12, 6), bow, p[0] + side * 0.07, p[1], p[2]);
      loop.rotation.z = side * Math.PI / 2;
      g.add(loop);
      const tail = mesh(new THREE.BoxGeometry(0.035, 0.16, 0.01), bow, p[0] + side * 0.04, p[1] - 0.1, p[2]);
      tail.rotation.z = side * 0.3;
      g.add(tail);
    }
  }
  return g;
}

/** Swags along the top of the back wall, under the crown moulding. */
export function backWallGarland(y = ROOM.height - 0.3, spans = 3): THREE.Group {
  const points: [number, number, number][] = [];
  for (let k = 0; k <= spans; k++) points.push([-ROOM.width / 2 + 0.12 + ((ROOM.width - 0.24) * k) / spans, y, -ROOM.depth + 0.08]);
  return garland(points, 0.2);
}

let wreathGeometry: THREE.BufferGeometry | null = null;

/** The city's fir wreath (WreathModel), facing +z, of ring radius r. */
export function wreath(x: number, y: number, z: number, r = 0.22, yaw = 0): THREE.Mesh {
  wreathGeometry ??= createWreathGeometry();
  const m = mesh(wreathGeometry, mat(0xffffff, { vertexColors: true }), x, y, z);
  m.scale.setScalar(r);
  m.rotation.y = yaw;
  return m;
}

/** Returns `object` rotated by Euler angles (rad): for one-line placement inside `add`. */
export function turned<T extends THREE.Object3D>(object: T, x: number, y = 0, z = 0): T {
  object.rotation.set(x, y, z);
  return object;
}

/** Returns `object` scaled per axis: for one-line placement inside `add`. */
export function scaled<T extends THREE.Object3D>(object: T, x: number, y = x, z = x): T {
  object.scale.set(x, y, z);
  return object;
}
