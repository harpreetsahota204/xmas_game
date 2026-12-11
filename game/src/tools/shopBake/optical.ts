import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { box, cyl, group, lathe, mat, mesh, paint, ROOM, sequence, shell, turned } from './kit';

/**
 * Academy Optical props for the shop-interior bake, ported from the user's
 * "Optometrist Exam Room" three.js design (oxblood exam chair on a hydraulic
 * pedestal, phoropter on an articulated chrome arm, backlit Snellen chart,
 * walnut frame cabinet with warm shelf strips, teal beadboard wainscot,
 * terrazzo floor, diploma, clock). The geometry keeps that design's
 * proportions; materials are plain standard ones, cel-shaded by the bake's
 * `toonifyScene` like every other shop, and its random dressing uses the
 * kit's seeded `sequence` so every bake is identical.
 *
 * Props follow props.ts: real-world metres, origin at the floor (or wall)
 * contact point, front facing +z.
 */

/** The exam room's palette (from the design's art direction). */
export const OPTICAL = {
  wallUpper: 0xe7dfd1,
  wainscot: 0x2e4a45,
  trim: 0xe4dbc9,
  walnut: 0x6b4a32,
  walnutDark: 0x4c3323,
  leather: 0x76352b,
  leatherDark: 0x55241d,
  cream: 0xe9e1cf,
  chrome: 0xd9dde2,
  steel: 0xb4bac1,
  brass: 0xc9a24a,
  charcoal: 0x262b30,
  rubber: 0x141618,
  piping: 0xd9cbb0,
  lens: 0xbfe0ff,
} as const;

// =============================================================================
// Painted textures
// =============================================================================

/** Cream terrazzo with angular aggregate chips and faint tile seams. */
export function terrazzo(seed = 21): THREE.CanvasTexture {
  const random = sequence(seed);
  return paint(512, 512, (g, w, h) => {
    g.fillStyle = '#d8d0bf';
    g.fillRect(0, 0, w, h);
    const chips = ['#31514a', '#8a6b4a', '#b9a06f', '#3b3b3b', '#efe9dc', '#6d8b84', '#9a8f7c'];
    for (let i = 0; i < 1400; i++) {
      const x = random() * w;
      const y = random() * h;
      const s = 2.5 + random() * 6;
      g.globalAlpha = 0.3 + random() * 0.5;
      g.fillStyle = chips[Math.floor(random() * chips.length)];
      g.beginPath();
      const n = 4 + Math.floor(random() * 3);
      for (let k = 0; k < n; k++) {
        const a = (k / n) * Math.PI * 2 + (random() - 0.5) * 0.6;
        const r = s * (0.55 + random() * 0.6);
        if (k === 0) g.moveTo(x + Math.cos(a) * r, y + Math.sin(a) * r);
        else g.lineTo(x + Math.cos(a) * r, y + Math.sin(a) * r);
      }
      g.closePath();
      g.fill();
    }
    g.globalAlpha = 1;
    g.strokeStyle = 'rgba(80,70,58,0.35)';
    g.lineWidth = 3;
    g.strokeRect(0, 0, w, h);
  });
}

/** Deep-teal beadboard: vertical boards with a bead shadow at each joint. */
export function beadboard(color = '#2e4a45'): THREE.CanvasTexture {
  return paint(256, 128, (g, w, h) => {
    g.fillStyle = color;
    g.fillRect(0, 0, w, h);
    for (let x = 0; x < w; x += 32) {
      const shade = g.createLinearGradient(x, 0, x + 32, 0);
      shade.addColorStop(0, 'rgba(0,0,0,0.34)');
      shade.addColorStop(0.08, 'rgba(255,255,255,0.08)');
      shade.addColorStop(0.9, 'rgba(0,0,0,0.06)');
      shade.addColorStop(1, 'rgba(0,0,0,0.3)');
      g.fillStyle = shade;
      g.fillRect(x, 0, 32, h);
      g.fillStyle = 'rgba(10,22,20,0.7)';
      g.fillRect(x, 0, 3, h);
    }
  });
}

/** Chalk plaster: a very low-contrast mottle on the warm wall colour. */
export function plaster(color = '#e7dfd1', seed = 5): THREE.CanvasTexture {
  const random = sequence(seed);
  return paint(256, 256, (g, w, h) => {
    g.fillStyle = color;
    g.fillRect(0, 0, w, h);
    for (let i = 0; i < 2600; i++) {
      g.fillStyle = random() < 0.5 ? 'rgba(0,0,0,0.05)' : 'rgba(255,255,255,0.06)';
      const s = 1 + random() * 3;
      g.fillRect(random() * w, random() * h, s, s);
    }
  });
}

/** Pinholed acoustic ceiling tile with a dark reveal. */
export function acousticTile(seed = 9): THREE.CanvasTexture {
  const random = sequence(seed);
  return paint(128, 128, (g, w, h) => {
    g.fillStyle = '#e6e2d8';
    g.fillRect(0, 0, w, h);
    g.fillStyle = 'rgba(109,106,98,0.4)';
    for (let i = 0; i < 700; i++) g.fillRect(random() * w, random() * h, 1.5, 1.5);
    g.strokeStyle = 'rgba(70,66,58,0.7)';
    g.lineWidth = 4;
    g.strokeRect(0, 0, w, h);
  });
}

/** The Snellen chart: real row sizes and acuity labels, red/green duochrome bar. */
function snellenTexture(): THREE.CanvasTexture {
  const texture = paint(320, 512, (g, w, h) => {
    g.fillStyle = '#fbfaf6';
    g.fillRect(0, 0, w, h);
    g.strokeStyle = '#cfcac0';
    g.lineWidth = 2;
    g.strokeRect(13, 13, w - 26, h - 26);
    const rows: [string, number, number][] = [
      ['E', 76, 100],
      ['F P', 52, 163],
      ['T O Z', 37, 214],
      ['L P E D', 27, 255],
      ['P E C F D', 20, 288],
      ['E D F C Z P', 15, 315],
      ['F E L O P Z D', 12, 338],
      ['D E F P O T E C', 9, 356],
    ];
    g.textAlign = 'center';
    for (const [text, size, y] of rows) {
      g.fillStyle = '#0e1114';
      g.font = `bold ${size}px "Helvetica Neue", Arial, sans-serif`;
      g.fillText(text, w / 2 + 12, y);
      g.fillStyle = '#8c8578';
      g.font = '8px Menlo, monospace';
      g.textAlign = 'right';
      g.fillText(`20/${[200, 100, 70, 50, 40, 30, 25, 20][rows.findIndex((r) => r[2] === y)]}`, 46, y - 2);
      g.textAlign = 'center';
    }
    g.fillStyle = '#1c8a4a';
    g.fillRect(70, 382, 90, 32);
    g.fillStyle = '#c32b22';
    g.fillRect(160, 382, 90, 32);
    g.fillStyle = '#3c3a34';
    g.font = 'bold 10px Menlo, monospace';
    g.fillText('SNELLEN  ·  TEST TYPE', w / 2, 468);
  });
  texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
  return texture;
}

/** A framed diploma: generic text, no real names. */
function diplomaTexture(): THREE.CanvasTexture {
  const texture = paint(256, 320, (g, w, h) => {
    g.fillStyle = '#f4ecdb';
    g.fillRect(0, 0, w, h);
    g.strokeStyle = '#8a7442';
    g.lineWidth = 4;
    g.strokeRect(12, 12, w - 24, h - 24);
    g.lineWidth = 1.5;
    g.strokeRect(20, 20, w - 40, h - 40);
    g.textAlign = 'center';
    g.fillStyle = '#2f2a22';
    g.font = 'bold 10px Georgia, serif';
    g.fillText('THE BOARD OF OPTOMETRY', w / 2, 66);
    g.font = 'bold 17px Georgia, serif';
    g.fillText('Doctor of Optometry', w / 2, 108);
    g.font = 'italic bold 18px Georgia, serif';
    g.fillStyle = '#33291c';
    g.fillText('A. Practitioner', w / 2, 160);
    g.fillStyle = '#6b6152';
    for (let k = 0; k < 3; k++) g.fillRect(48, 186 + k * 12, w - 96, 2);
    g.fillStyle = '#8e2f28';
    g.beginPath();
    g.arc(w / 2, 254, 18, 0, Math.PI * 2);
    g.fill();
  });
  texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
  return texture;
}

/** Ishihara colour-vision plate. */
function ishiharaTexture(seed = 13): THREE.CanvasTexture {
  const random = sequence(seed);
  const texture = paint(256, 256, (g, w, h) => {
    g.fillStyle = '#f8f5ed';
    g.fillRect(0, 0, w, h);
    const dots = ['#c0392b', '#e07b39', '#d4a017', '#2e8b57', '#3b7dd8', '#7f8c8d'];
    for (let i = 0; i < 300; i++) {
      const a = random() * Math.PI * 2;
      const r = Math.sqrt(random()) * 108;
      g.fillStyle = dots[Math.floor(random() * dots.length)];
      g.beginPath();
      g.arc(w / 2 + Math.cos(a) * r, h / 2 + Math.sin(a) * r, 4 + random() * 6, 0, Math.PI * 2);
      g.fill();
    }
  });
  texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
  return texture;
}

/** Gilt "ACADEMY OPTICAL" lettering for a wall or a counter front. */
export function nameTexture(lines: string[], ground: string, ink: string, edge: string): THREE.CanvasTexture {
  const texture = paint(1024, 256, (g, w, h) => {
    g.fillStyle = ground;
    g.fillRect(0, 0, w, h);
    g.strokeStyle = edge;
    g.lineWidth = 6;
    g.strokeRect(10, 10, w - 20, h - 20);
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const size = lines.length > 1 ? 92 : 132;
    g.font = `bold ${size}px Futura, "Century Gothic", "Avenir Next", "Trebuchet MS", sans-serif`;
    lines.forEach((line, i) => {
      const y = h / 2 + (i - (lines.length - 1) / 2) * size * 1.05;
      g.fillStyle = 'rgba(0,0,0,0.45)';
      g.fillText(line, w / 2 + 4, y + 5, w - 80);
      g.fillStyle = ink;
      g.fillText(line, w / 2, y, w - 80);
    });
  });
  texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
  return texture;
}

// =============================================================================
// Room shell
// =============================================================================

/**
 * The clinic room box: chalk plaster walls over a teal beadboard wainscot
 * with a cream chair rail, terrazzo floor and an acoustic-tile ceiling.
 */
export function clinicShell(wainscot = '#2e4a45'): THREE.Group {
  const { width: W, depth: D } = ROOM;
  const room = shell({ wall: plaster(), wallTile: 1.2, floor: terrazzo(), floorTile: 1.0, ceiling: acousticTile(), trim: OPTICAL.trim });
  const board = beadboard(wainscot);
  const panel = (w: number): THREE.MeshStandardMaterial => {
    const map = board.clone();
    map.repeat.set(w / 0.7, 1);
    map.needsUpdate = true;
    return mat(0xffffff, { map });
  };
  const WAIN = 1.06;
  room.add(box(W, WAIN - 0.14, 0.02, panel(W), 0, 0.14, -D + 0.01));
  for (const side of [-1, 1]) {
    const m = box(D, WAIN - 0.14, 0.02, panel(D), 0, 0.14, 0);
    m.rotation.y = Math.PI / 2;
    m.position.x = side * (W / 2 - 0.01);
    m.position.z = -D / 2;
    room.add(m);
  }
  // Chair rail: cream moulding along the back and both side walls.
  const rail = mat(OPTICAL.trim);
  room.add(box(W, 0.055, 0.05, rail, 0, WAIN - 0.02, -D + 0.025));
  room.add(box(0.05, 0.055, D, rail, -W / 2 + 0.025, WAIN - 0.02, -D / 2));
  room.add(box(0.05, 0.055, D, rail, W / 2 - 0.025, WAIN - 0.02, -D / 2));
  return room;
}

// =============================================================================
// Helpers
// =============================================================================

const UP = new THREE.Vector3(0, 1, 0);

/** A cylinder spanning two points (arms, rails, stems). */
function rod(a: THREE.Vector3, b: THREE.Vector3, r: number, material: THREE.Material, segments = 10): THREE.Mesh {
  const dir = b.clone().sub(a);
  const m = mesh(new THREE.CylinderGeometry(r, r, dir.length(), segments), material);
  m.position.copy(a).add(b).multiplyScalar(0.5);
  m.quaternion.setFromUnitVectors(UP, dir.normalize());
  return m;
}

/** A rounded box centred at (x, y, z). */
function rounded(w: number, h: number, d: number, r: number, material: THREE.Material, x = 0, y = 0, z = 0, segments = 3): THREE.Mesh {
  return mesh(new RoundedBoxGeometry(w, h, d, segments, r), material, x, y, z);
}

/** Narrows a centred geometry toward its top: a chair back, not a slab. */
function taperTop(geometry: THREE.BufferGeometry, topScale = 0.84): THREE.BufferGeometry {
  const p = geometry.getAttribute('position');
  geometry.computeBoundingBox();
  const { min, max } = geometry.boundingBox as THREE.Box3;
  for (let i = 0; i < p.count; i++) {
    const t = (p.getY(i) - min.y) / (max.y - min.y);
    p.setX(i, p.getX(i) * (1 + (topScale - 1) * t * t));
  }
  geometry.computeVertexNormals();
  return geometry;
}

const v = (x: number, y: number, z: number): THREE.Vector3 => new THREE.Vector3(x, y, z);

// =============================================================================
// Props
// =============================================================================

/**
 * The oxblood exam chair on its chrome hydraulic pedestal: piped leather
 * seat, tapered reclined back, headrest on chrome rails, armrests and a
 * folding footrest. The patient faces +z.
 */
export function examChair(): THREE.Group {
  const g = new THREE.Group();
  const chrome = mat(OPTICAL.chrome);
  const charcoal = mat(OPTICAL.charcoal);
  const leather = mat(OPTICAL.leather);
  const piping = mat(OPTICAL.piping);
  const rubber = mat(OPTICAL.rubber);
  // Hydraulic pedestal.
  g.add(cyl(0.45, 0.47, 0.016, rubber, 0, 0, 0, 40));
  g.add(cyl(0.44, 0.465, 0.05, chrome, 0, 0.014, 0, 40));
  g.add(cyl(0.205, 0.245, 0.21, charcoal, 0, 0.06, 0, 32));
  g.add(cyl(0.212, 0.212, 0.02, chrome, 0, 0.262, 0, 32));
  g.add(cyl(0.113, 0.113, 0.3, chrome, 0, 0.28, 0, 24));
  g.add(cyl(0.145, 0.145, 0.055, charcoal, 0, 0.572, 0, 24));
  // Seat pan, piping and cushion with side bolsters.
  g.add(rounded(0.6, 0.12, 0.6, 0.04, charcoal, 0, 0.635, 0));
  g.add(rounded(0.648, 0.156, 0.668, 0.06, piping, 0, 0.663, 0));
  g.add(rounded(0.64, 0.15, 0.66, 0.06, leather, 0, 0.669, 0));
  for (const s of [-1, 1]) g.add(rounded(0.072, 0.128, 0.5, 0.03, leather, s * 0.331, 0.7, -0.02));
  // Backrest, pivoting at the rear edge of the seat, reclined.
  const back = group(0, 0.68, -0.3);
  back.rotation.x = -0.17;
  back.add(mesh(taperTop(new RoundedBoxGeometry(0.59, 0.794, 0.152, 3, 0.058)), charcoal, 0, 0.4, 0));
  back.add(mesh(taperTop(new RoundedBoxGeometry(0.583, 0.788, 0.138, 3, 0.058)), piping, 0, 0.4, -0.02 * -1));
  back.add(mesh(taperTop(new RoundedBoxGeometry(0.573, 0.776, 0.132, 3, 0.053)), leather, 0, 0.4, 0.038));
  back.add(rounded(0.5, 0.016, 0.02, 0.007, mat(OPTICAL.leatherDark), 0, 0.25, 0.1));
  for (const x of [-0.082, 0.082]) back.add(rod(v(x, 0.78, -0.02), v(x, 0.92, -0.02), 0.0085, chrome, 8));
  back.add(rounded(0.268, 0.186, 0.124, 0.05, piping, 0, 0.915, -0.02));
  back.add(rounded(0.262, 0.18, 0.118, 0.046, leather, 0, 0.915, -0.014));
  g.add(back);
  // Armrests on chrome posts.
  for (const s of [-1, 1]) {
    const x = s * 0.345;
    g.add(rod(v(x, 0.63, -0.06), v(x, 0.9, -0.06), 0.0135, chrome, 8));
    g.add(rounded(0.05, 0.04, 0.09, 0.012, charcoal, x, 0.905, -0.05));
    g.add(rounded(0.099, 0.054, 0.456, 0.024, piping, x, 0.932, -0.03));
    g.add(rounded(0.094, 0.05, 0.45, 0.022, leather, x, 0.937, -0.03));
  }
  // Footrest on a folding arm.
  g.add(rod(v(0, 0.5, 0.26), v(0, 0.3, 0.44), 0.017, chrome, 8));
  const foot = rounded(0.42, 0.032, 0.3, 0.014, mat(OPTICAL.steel), 0, 0.272, 0.475);
  foot.rotation.x = 0.32;
  g.add(foot);
  // Recline lever and hydraulic pedal.
  g.add(rod(v(0.3, 0.62, -0.24), v(0.36, 0.72, -0.34), 0.008, chrome, 6));
  g.add(rounded(0.15, 0.03, 0.1, 0.012, chrome, 0.28, 0.03, -0.22));
  return g;
}

/**
 * The phoropter: charcoal body, cream face plate, twin lens housings with
 * chrome rims, dials on top and the forehead rest. Faces +z (toward the
 * patient), origin at its centre.
 */
export function phoropter(): THREE.Group {
  const g = new THREE.Group();
  const charcoal = mat(OPTICAL.charcoal);
  const cream = mat(OPTICAL.cream);
  const chrome = mat(OPTICAL.chrome);
  const steel = mat(OPTICAL.steel);
  g.add(rounded(0.4, 0.2, 0.13, 0.045, charcoal));
  g.add(rounded(0.36, 0.17, 0.02, 0.035, cream, 0, 0, 0.066));
  const glass = mat(OPTICAL.lens, { glow: 0.25 });
  for (const x of [-0.098, 0.098]) {
    g.add(turned(mesh(new THREE.CylinderGeometry(0.068, 0.072, 0.075, 24), cream, x, 0, 0.075), Math.PI / 2));
    g.add(mesh(new THREE.TorusGeometry(0.064, 0.009, 8, 24), chrome, x, 0, 0.113));
    g.add(mesh(new THREE.CircleGeometry(0.057, 24), glass, x, 0, 0.114));
    g.add(turned(mesh(new THREE.CylinderGeometry(0.024, 0.024, 0.028, 14), steel, x + Math.sign(x) * 0.075, -0.045, 0.1), Math.PI / 2));
  }
  // Top dials (cream faces), axis dials on the front, reading rods.
  for (const x of [-0.105, 0.105]) {
    g.add(cyl(0.012, 0.012, 0.03, steel, x, 0.097, 0, 10));
    g.add(cyl(0.042, 0.042, 0.018, charcoal, x, 0.126, 0, 20));
    g.add(cyl(0.036, 0.036, 0.004, cream, x, 0.144, 0, 20));
    g.add(box(0.006, 0.004, 0.03, mat(OPTICAL.brass), x, 0.147, 0.02));
  }
  for (const x of [-0.145, 0.145]) g.add(turned(mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.014, 18), charcoal, x, 0.03, 0.072), Math.PI / 2));
  for (const x of [-0.052, 0.052]) g.add(rod(v(x, -0.02, 0.12), v(x, -0.06, 0.19), 0.0045, chrome, 6));
  // Forehead rest: chrome arc and pad.
  const arc = mesh(new THREE.TorusGeometry(0.135, 0.0055, 6, 20, Math.PI), chrome, 0, -0.075, 0.165);
  arc.rotation.set(Math.PI / 2, 0, Math.PI);
  g.add(arc);
  g.add(rounded(0.12, 0.022, 0.03, 0.01, mat(OPTICAL.rubber), 0, -0.075, 0.165));
  g.add(rounded(0.07, 0.06, 0.06, 0.015, charcoal, 0, 0.13, -0.03));
  return g;
}

/**
 * Instrument stand with the phoropter on its articulated chrome arm. The
 * stand's foot is at the origin; `mount` is where the phoropter hangs
 * (relative to the foot) and `yaw` turns the phoropter to face the patient.
 */
export function phoropterStand(mount: THREE.Vector3, yaw: number, scale = 1): THREE.Group {
  const g = new THREE.Group();
  const chrome = mat(OPTICAL.chrome);
  const charcoal = mat(OPTICAL.charcoal);
  g.add(cyl(0.2, 0.22, 0.03, chrome, 0, 0, 0, 32));
  g.add(turned(mesh(new THREE.TorusGeometry(0.19, 0.012, 6, 28), mat(OPTICAL.rubber), 0, 0.02, 0), Math.PI / 2));
  g.add(cyl(0.031, 0.036, 1.78, chrome, 0, 0.03, 0, 16));
  g.add(cyl(0.048, 0.048, 0.06, charcoal, 0, 1.77, 0, 16));
  g.add(mesh(new THREE.SphereGeometry(0.045, 14, 10), chrome, 0, 1.84, 0));
  const top = v(0, 1.82, 0);
  const drop = mount.clone().add(v(0, 0.12, 0));
  const elbow = top.clone().lerp(drop, 0.5).add(v(0, 0.2, 0));
  g.add(rod(top, elbow, 0.021, chrome, 10), rod(elbow, drop, 0.018, chrome, 10));
  g.add(mesh(new THREE.SphereGeometry(0.038, 12, 8), charcoal, elbow.x, elbow.y, elbow.z));
  g.add(rod(drop, mount.clone().add(v(0, 0.06, 0)), 0.012, chrome, 8));
  const head = phoropter();
  head.position.copy(mount);
  head.rotation.y = yaw;
  head.scale.setScalar(scale);
  g.add(head);
  return g;
}

/** The backlit Snellen chart in its chrome-trimmed lightbox, facing +z, centred at its middle. */
export function snellenChart(glow = 0.75): THREE.Group {
  const g = new THREE.Group();
  const W = 0.94;
  const H = 1.84;
  const face = snellenTexture();
  const charcoal = mat(OPTICAL.charcoal);
  const lit = new THREE.MeshStandardMaterial({ map: face, emissive: new THREE.Color(0xfff4e0).multiplyScalar(glow), emissiveMap: face, roughness: 0.6 });
  g.add(mesh(new THREE.BoxGeometry(W, H, 0.05), [charcoal, charcoal, charcoal, charcoal, lit, charcoal] as unknown as THREE.Material, 0, 0, 0.025));
  const chrome = mat(OPTICAL.chrome);
  for (const s of [-1, 1]) {
    g.add(mesh(new THREE.BoxGeometry(W + 0.03, 0.02, 0.062), chrome, 0, s * (H / 2 + 0.006), 0.025));
    g.add(mesh(new THREE.BoxGeometry(0.02, H + 0.03, 0.062), chrome, s * (W / 2 + 0.006), 0, 0.025));
  }
  return g;
}

/** Spectacle frame and lens geometry (one pair, centred, temples folded back to -z). */
function glassesGeometry(): { metal: THREE.BufferGeometry; lens: THREE.BufferGeometry } {
  const R = 0.041;
  const sep = 0.053;
  const at = (geometry: THREE.BufferGeometry, x: number, y = 0, z = 0, ry = 0): THREE.BufferGeometry =>
    geometry.applyMatrix4(new THREE.Matrix4().makeRotationY(ry).setPosition(x, y, z));
  const metal: THREE.BufferGeometry[] = [];
  const lens: THREE.BufferGeometry[] = [];
  for (const s of [-1, 1]) {
    metal.push(at(new THREE.TorusGeometry(R, 0.009, 6, 20), s * sep));
    lens.push(at(new THREE.CircleGeometry(R * 0.93, 16), s * sep));
    metal.push(at(new THREE.BoxGeometry(0.008, 0.01, 0.01), s * (sep + R - 0.002), 0, -0.004));
    metal.push(at(new THREE.BoxGeometry(0.008, 0.008, 0.17), s * (sep + R + 0.001), 0, -0.088, s * 0.07));
  }
  metal.push(at(new THREE.BoxGeometry(0.026, 0.009, 0.008), 0, 0.008));
  return { metal: mergeGeometries(metal), lens: mergeGeometries(lens) };
}

/**
 * Walnut eyeglass display cabinet: carcass, shelves, face rails, warm light
 * strips under each shelf and rows of frames (dark and brass) on display.
 * Origin at the floor centre, back against z = 0.
 */
export function frameCabinet(width = 2.32, height = 1.98, rows = 3, perRow = 7, seed = 31): THREE.Group {
  const random = sequence(seed);
  const g = new THREE.Group();
  const walnut = mat(OPTICAL.walnut);
  const D = 0.34;
  const base = 0.58;
  g.add(box(width, height, 0.03, mat(0xd8d0bf), 0, base, 0.015));
  for (const s of [-1, 1]) g.add(box(0.055, height, D, walnut, s * (width / 2 - 0.0275), base, D / 2));
  g.add(box(width + 0.04, 0.06, D + 0.02, walnut, 0, base + height, D / 2));
  // Plinth with a dark kick.
  g.add(box(width, base, D, mat(OPTICAL.walnutDark), 0, 0, D / 2));
  g.add(box(width + 0.02, 0.07, D + 0.02, walnut, 0, base - 0.035, D / 2));
  const span = height / rows;
  const led = mat(0xffcf8f, { glow: 1.4 });
  // Frames in black, brass and tortoiseshell; lenses a dark tint so each pair reads as spectacles, not a white disc.
  const dark = new THREE.MeshStandardMaterial({ color: OPTICAL.charcoal, roughness: 0.5 });
  const brass = new THREE.MeshStandardMaterial({ color: OPTICAL.brass, roughness: 0.4 });
  const shell = new THREE.MeshStandardMaterial({ color: 0x6a3a1e, roughness: 0.5 });
  const glass = mat(0x56707c);
  const { metal, lens } = glassesGeometry();
  const darkParts: THREE.BufferGeometry[] = [];
  const brassParts: THREE.BufferGeometry[] = [];
  const shellParts: THREE.BufferGeometry[] = [];
  const lensParts: THREE.BufferGeometry[] = [];
  for (let r = 0; r < rows; r++) {
    const y = base + r * span;
    if (r > 0) g.add(box(width - 0.11, 0.038, D - 0.05, walnut, 0, y, D / 2));
    // Warm strip under the shelf above, with its face rail.
    const top = base + (r + 1) * span - 0.05;
    g.add(box(width - 0.16, 0.012, 0.018, led, 0, top - 0.02, D - 0.06));
    g.add(box(width, 0.045, 0.03, walnut, 0, top - 0.03, D + 0.01));
    for (let i = 0; i < perRow; i++) {
      const x = -width / 2 + 0.17 + (i * (width - 0.34)) / (perRow - 1);
      const m = new THREE.Matrix4().compose(
        v(x, y + 0.1, 0.22),
        new THREE.Quaternion().setFromEuler(new THREE.Euler((random() - 0.5) * 0.06, (random() - 0.5) * 0.18, (random() - 0.5) * 0.1)),
        v(1.9, 1.9, 1.9),
      );
      [darkParts, brassParts, shellParts][(r + i) % 3].push(metal.clone().applyMatrix4(m));
      lensParts.push(lens.clone().applyMatrix4(m));
    }
    // Price cards.
    for (let k = 0; k < 3; k++) {
      const card = box(0.1, 0.06, 0.004, mat(0xf6f1e4), -width / 3 + (k * width) / 3, y + 0.01, D - 0.03);
      card.rotation.x = -0.2;
      g.add(card);
    }
  }
  if (darkParts.length) g.add(mesh(mergeGeometries(darkParts), dark));
  if (brassParts.length) g.add(mesh(mergeGeometries(brassParts), brass));
  if (shellParts.length) g.add(mesh(mergeGeometries(shellParts), shell));
  g.add(mesh(mergeGeometries(lensParts), glass));
  return g;
}

/** A framed diploma, facing +z, centred. */
export function diploma(): THREE.Group {
  const g = new THREE.Group();
  g.add(box(0.5, 0.62, 0.035, mat(OPTICAL.walnut), 0, -0.31, 0));
  g.add(mesh(new THREE.PlaneGeometry(0.43, 0.55), mat(0xffffff, { map: diplomaTexture() }), 0, 0, 0.037));
  return g;
}

/** A framed Ishihara colour plate, facing +z, centred. */
export function ishiharaPlate(): THREE.Group {
  const g = new THREE.Group();
  g.add(box(0.46, 0.56, 0.03, mat(OPTICAL.walnut), 0, -0.28, 0));
  g.add(mesh(new THREE.PlaneGeometry(0.4, 0.5), mat(0xffffff, { map: ishiharaTexture() }), 0, 0, 0.032));
  return g;
}

/** The design's wall clock: charcoal rim, cream face, stopped at ten past ten. Facing +z, centred. */
export function clinicClock(r = 0.19): THREE.Group {
  const g = new THREE.Group();
  g.add(mesh(new THREE.TorusGeometry(r, 0.022, 8, 32), mat(OPTICAL.charcoal)));
  g.add(mesh(new THREE.CircleGeometry(r, 32), mat(0xf7f3e8), 0, 0, -0.004));
  const ink = mat(0x1b1f22);
  for (let k = 0; k < 12; k++) {
    const a = (k / 12) * Math.PI * 2;
    g.add(box(0.012, k % 3 === 0 ? 0.04 : 0.025, 0.004, ink, Math.sin(a) * r * 0.82, Math.cos(a) * r * 0.82 - 0.015, 0));
  }
  const hand = (length: number, angle: number, w: number): THREE.Mesh => {
    const m = mesh(new THREE.BoxGeometry(w, length, 0.004), ink, Math.sin(angle) * length / 2, Math.cos(angle) * length / 2, 0.006);
    m.rotation.z = -angle;
    return m;
  };
  g.add(hand(r * 0.55, (Math.PI * 2 * 10.17) / 12, 0.016), hand(r * 0.8, (Math.PI * 2 * 2) / 12, 0.01));
  return g;
}

/** Rolling cart with a walnut trial-lens tray (rows of brass-rimmed lenses) and an eye model. */
export function trialLensCart(): THREE.Group {
  const g = new THREE.Group();
  const chrome = mat(OPTICAL.chrome);
  const cream = mat(OPTICAL.cream);
  for (const [x, z] of [[-0.2, -0.14], [0.2, -0.14], [-0.2, 0.14], [0.2, 0.14]]) {
    g.add(rod(v(x, 0.03, z), v(x, 0.66, z), 0.011, chrome, 8));
    g.add(mesh(new THREE.SphereGeometry(0.026, 10, 6), mat(OPTICAL.rubber), x, 0.026, z));
  }
  g.add(rounded(0.5, 0.028, 0.36, 0.008, cream, 0, 0.3, 0));
  g.add(rounded(0.5, 0.03, 0.36, 0.008, cream, 0, 0.66, 0));
  g.add(rounded(0.44, 0.035, 0.3, 0.01, mat(OPTICAL.walnut), 0, 0.69, 0));
  const rims: THREE.BufferGeometry[] = [];
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 6; col++) {
      const ring = new THREE.TorusGeometry(0.023, 0.0045, 6, 14);
      ring.applyMatrix4(new THREE.Matrix4().makeRotationX(Math.PI / 2).setPosition(-0.165 + col * 0.066, 0.71, -0.085 + row * 0.085));
      rims.push(ring);
    }
  }
  g.add(mesh(mergeGeometries(rims), mat(OPTICAL.brass)));
  // Eye model on a brass stem.
  const eye = group(0.13, 0.69, -0.02, 0.5);
  eye.add(cyl(0.045, 0.055, 0.012, mat(OPTICAL.brass)));
  eye.add(cyl(0.006, 0.006, 0.08, mat(OPTICAL.brass), 0, 0.01));
  eye.add(mesh(new THREE.SphereGeometry(0.062, 20, 14), mat(0xf4f0e6), 0, 0.15, 0));
  eye.add(mesh(new THREE.CircleGeometry(0.03, 20), mat(0x2f7f92), 0, 0.15, 0.0615));
  eye.add(mesh(new THREE.CircleGeometry(0.013, 16), mat(0x05080a), 0, 0.15, 0.0625));
  g.add(eye);
  return g;
}

/** A doctor's rolling stool: five-star chrome base, oxblood saddle seat. */
export function doctorStool(): THREE.Group {
  const g = new THREE.Group();
  const chrome = mat(OPTICAL.chrome);
  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * Math.PI * 2 + 0.3;
    const leg = box(0.055, 0.028, 0.27, chrome, Math.cos(a) * 0.135, 0.03, Math.sin(a) * 0.135);
    leg.rotation.y = -a + Math.PI / 2;
    g.add(leg);
    g.add(mesh(new THREE.SphereGeometry(0.032, 10, 6), mat(OPTICAL.rubber), Math.cos(a) * 0.27, 0.032, Math.sin(a) * 0.27));
  }
  g.add(cyl(0.05, 0.06, 0.05, mat(OPTICAL.charcoal), 0, 0.03));
  g.add(cyl(0.028, 0.028, 0.36, chrome, 0, 0.08));
  g.add(rounded(0.4, 0.09, 0.36, 0.035, mat(OPTICAL.trim), 0, 0.492, 0));
  g.add(rounded(0.385, 0.082, 0.345, 0.032, mat(OPTICAL.leather), 0, 0.497, 0));
  return g;
}

/** A potted rubber plant: glazed terracotta lathe pot and a crown of tapered leaves. */
export function pottedPlant(seed = 17, scale = 1): THREE.Group {
  const random = sequence(seed);
  const g = new THREE.Group();
  g.add(lathe([[0, 0], [0.115, 0], [0.135, 0.2], [0.155, 0.3], [0.172, 0.35], [0.158, 0.36], [0.15, 0.34]], mat(0xb2643f), 0, 0, 0, 24));
  g.add(turned(mesh(new THREE.CircleGeometry(0.152, 20), mat(0x2c2119), 0, 0.325, 0), -Math.PI / 2));
  const leaf = mat(0x3f6b46, { side: THREE.DoubleSide });
  for (let i = 0; i < 14; i++) {
    const length = 0.34 + random() * 0.28;
    const width = 0.1 + random() * 0.06;
    const geometry = new THREE.PlaneGeometry(width, length, 2, 8);
    const p = geometry.getAttribute('position');
    for (let k = 0; k < p.count; k++) {
      const t = THREE.MathUtils.clamp((p.getY(k) + length / 2) / length, 0, 1);
      p.setX(k, p.getX(k) * (Math.sin(Math.PI * Math.pow(t, 0.62)) * 0.92 + 0.08));
      p.setZ(k, Math.sin(t * Math.PI * 0.72) * 0.1);
    }
    geometry.computeVertexNormals();
    geometry.translate(0, length / 2, 0);
    const pivot = group(0, 0.33, 0, (i / 14) * Math.PI * 2 + (random() - 0.5) * 0.36);
    const blade = mesh(geometry, leaf);
    blade.rotation.x = 0.35 + random() * 0.7;
    pivot.add(blade);
    g.add(pivot);
  }
  g.scale.setScalar(scale);
  return g;
}

/**
 * The optician's trade sign in miniature for inside the shop: a big pair of
 * brass spectacles with pale lenses, facing +z, centred.
 */
export function displaySpectacles(r = 0.2): THREE.Group {
  const g = new THREE.Group();
  const brass = mat(OPTICAL.brass);
  const glass = mat(0xe8f2f6, { glow: 0.35 });
  for (const s of [-1, 1]) {
    g.add(mesh(new THREE.TorusGeometry(r, r * 0.12, 8, 28), brass, s * r * 1.25, 0, 0));
    g.add(mesh(new THREE.CircleGeometry(r * 0.95, 24), glass, s * r * 1.25, 0, -0.005));
  }
  const bridge = mesh(new THREE.TorusGeometry(r * 0.26, r * 0.1, 6, 12, Math.PI), brass, 0, r * 0.15, 0);
  g.add(bridge);
  return g;
}

/** "ACADEMY OPTICAL" in gilt on a dark green board, facing +z, centred. */
export function nameBoard(width: number, height: number, lines = ['ACADEMY OPTICAL']): THREE.Group {
  const g = new THREE.Group();
  g.add(box(width + 0.06, height + 0.06, 0.04, mat(OPTICAL.walnut), 0, -height / 2 - 0.03, 0));
  const face = nameTexture(lines, '#1f3a33', '#e9c46a', '#c9a24a');
  g.add(mesh(new THREE.PlaneGeometry(width, height), mat(0xffffff, { map: face, glow: 0 }), 0, 0, 0.041));
  return g;
}

/** Brass wall sconce with a warm frosted globe (lights the wall around it). */
export function sconce(intensity = 0.9): THREE.Group {
  const g = new THREE.Group();
  g.add(cyl(0.05, 0.05, 0.02, mat(OPTICAL.brass), 0, 0, 0.01, 12));
  g.add(turned(cyl(0.012, 0.012, 0.16, mat(OPTICAL.brass), 0, 0, 0.0, 6), Math.PI / 2));
  const globe = mesh(new THREE.SphereGeometry(0.07, 14, 10), mat(0xfff1d0, { glow: 1.6 }), 0, 0.05, 0.16);
  globe.castShadow = false;
  g.add(globe);
  const light = new THREE.PointLight(0xffc27a, intensity, 3, 1.6);
  light.position.set(0, 0.05, 0.25);
  g.add(light);
  return g;
}
