import * as THREE from 'three';

/**
 * Procedural façade wreath (no textures, vertex-coloured, cel-shaded and
 * inked by the scene pipeline), in two levels of detail.
 *
 * Unit frame: the ring (centreline radius 1) lies in the xy-plane, +z faces
 * out of the wall and the back of the wreath touches z = 0, +y is up. The
 * instance scale is the wreath's real radius in metres.
 *
 * The near model is built the way a real fir wreath is: a dark wired core
 * hidden under four rings of fir branches that swirl round the ring (each
 * branch a folded rib with serrated needle tufts, dark at the stem and
 * lighter at the tips, a few dusted with snow on the shoulders), clusters of red
 * berries, a few pine cones, and a red ribbon bow at the top with two
 * notched tails, as on the reference art's wreaths. The far model keeps the
 * silhouette and colour masses (lumpy ring, bow, berry dots) at a tenth of
 * the triangles.
 */

/** Needle greens: deep fir, mid fir, blue spruce, sunlit fir (sRGB). */
const SPRIG_GREENS = [0x1f5530, 0x2b6a3a, 0x2a6152, 0x3d7c3f] as const;
/** Stem end of every blade: in the shade of the wreath. */
const STEM_GREEN = 0x123a20;
/** Needle tips: lighter, slightly yellow (new growth catches the light). */
const TIP_GREENS = [0x5f9a4c, 0x528f5e, 0x6aa24f] as const;
/** Core under the sprigs: near-black green so gaps read as depth, not holes. */
const CORE_GREEN = 0x173f24;
const SNOW = 0xe6edf2;
const BERRY_REDS = [0xc4161f, 0xd52a26, 0xa8101a] as const;
const CONE_BROWN = 0x6b4426;
const CONE_TIP = 0x9a6a3c;
const RIBBON_RED = 0xc8202b;
const RIBBON_SHADE = 0x8f1420;

/** Deterministic 0..1 sequence for the model's own jitter (same wreath every load). */
function sequence(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0;
    state ^= state >>> 12;
    return (state >>> 0) / 4294967296;
  };
}

/** Collects triangles with per-vertex colours into one non-indexed geometry. */
class TriangleSoup {
  private readonly positions: number[] = [];
  private readonly colors: number[] = [];
  private readonly color = new THREE.Color();

  /** One triangle; colours are sRGB hex per corner. */
  triangle(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, ca: number, cb: number, cc: number): void {
    for (const [p, hex] of [[a, ca], [b, cb], [c, cc]] as const) {
      this.positions.push(p.x, p.y, p.z);
      this.color.setHex(hex);
      this.colors.push(this.color.r, this.color.g, this.color.b);
    }
  }

  /** Appends a three primitive transformed by `matrix`, coloured by `colorAt(vertex)`. */
  geometry(source: THREE.BufferGeometry, matrix: THREE.Matrix4, colorAt: (vertex: THREE.Vector3) => number): void {
    const flat = source.index ? source.toNonIndexed() : source;
    const position = flat.getAttribute('position');
    const local = new THREE.Vector3();
    const world = new THREE.Vector3();
    for (let i = 0; i < position.count; i++) {
      local.fromBufferAttribute(position, i);
      world.copy(local).applyMatrix4(matrix);
      this.positions.push(world.x, world.y, world.z);
      this.color.setHex(colorAt(local));
      this.colors.push(this.color.r, this.color.g, this.color.b);
    }
    if (flat !== source) flat.dispose();
    source.dispose();
  }

  build(): THREE.BufferGeometry {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(this.colors, 3));
    // Flat normals: crisp facets give the toon bands hard, hand-cut edges.
    geometry.computeVertexNormals();
    return geometry;
  }
}

/**
 * Serration profile of a fir branch, one side: `[t along the branch, half
 * width as a fraction of the branch width]`. Alternating out/in points are
 * the needle tufts; the ink pass turns the zigzag into a hand-drawn spiky
 * edge, which is what reads as "fir" rather than "leaf".
 */
const FIR_EDGE: readonly [number, number][] = [
  [0.1, 0.5], [0.2, 0.22], [0.32, 0.9], [0.44, 0.34], [0.56, 0.82], [0.68, 0.3], [0.8, 0.58], [0.9, 0.2],
];

/** Colours of one branch: stem end, body, needle tips, and the raised rib (snow-dusted on some). */
interface BranchColors {
  stem: number;
  body: number;
  tip: number;
  rib: number;
}

/**
 * One fir branch from `base` along `dir` (unit), lying in the plane with
 * normal `up`: a raised mid-rib with serrated needle tufts down both sides,
 * tapering to a point (~20 triangles, drawn double-sided).
 */
function firBranch(
  soup: TriangleSoup,
  base: THREE.Vector3,
  dir: THREE.Vector3,
  up: THREE.Vector3,
  length: number,
  width: number,
  colors: BranchColors,
): void {
  const side = new THREE.Vector3().crossVectors(up, dir).normalize();
  const along = (t: number): THREE.Vector3 => base.clone().addScaledVector(dir, length * t);
  const tip = along(1);
  // Rib: lifted off the plane mid-branch so the two halves fold like a real branch.
  const rib = along(0.45).addScaledVector(up, width * 0.3);
  const tones = [colors.stem, ...FIR_EDGE.map(([, w]) => (w > 0.45 ? colors.tip : colors.body)), colors.tip];
  for (const sign of [1, -1]) {
    const edge = FIR_EDGE.map(([t, w]) => along(t).addScaledVector(side, sign * width * 0.5 * w * (1 - 0.3 * t)));
    const points = [base, ...edge, tip];
    for (let i = 0; i + 1 < points.length; i++) {
      // Wound so both halves face `up`.
      if (sign > 0) soup.triangle(rib, points[i], points[i + 1], colors.rib, tones[i], tones[i + 1]);
      else soup.triangle(rib, points[i + 1], points[i], colors.rib, tones[i + 1], tones[i]);
    }
  }
}

/** Angle (rad, from +x, counter-clockwise) of the bow at the top of the ring. */
const BOW_ANGLE = Math.PI / 2;

/** True if a ring angle is under the bow (no berries or cones there). */
function underBow(angle: number, halfWidth: number): boolean {
  const delta = Math.atan2(Math.sin(angle - BOW_ANGLE), Math.cos(angle - BOW_ANGLE));
  return Math.abs(delta) < halfWidth;
}

/**
 * The fir body: one ring of `count` branches at radius `ring`, all swirling
 * clockwise (swung `swing` rad off the tangent, + outward / − inward), the
 * branch plane leaned by `tilt` (rad; + leans outward) and lifted to depth `z`.
 */
function branchRing(soup: TriangleSoup, random: () => number, ring: number, count: number, z: number, tilt: number, swing: number, size: number): void {
  const forward = new THREE.Vector3(0, 0, 1);
  for (let i = 0; i < count; i++) {
    const angle = ((i + random() * 0.6) / count) * Math.PI * 2;
    const radial = new THREE.Vector3(Math.cos(angle), Math.sin(angle), 0);
    const tangent = new THREE.Vector3(Math.sin(angle), -Math.cos(angle), 0);
    const up = forward.clone().multiplyScalar(Math.cos(tilt)).addScaledVector(radial, Math.sin(tilt)).normalize();
    const dir = tangent.clone().multiplyScalar(Math.cos(swing)).addScaledVector(radial, Math.sin(swing));
    dir.addScaledVector(up, -dir.dot(up)).normalize();
    const length = size * (0.9 + random() * 0.3);
    const base = radial.clone().multiplyScalar(ring).setZ(z).addScaledVector(dir, -length * 0.4);
    const body = SPRIG_GREENS[Math.floor(random() * SPRIG_GREENS.length)];
    const tip = TIP_GREENS[Math.floor(random() * TIP_GREENS.length)];
    // Snow settles on the upper shoulders' ribs (not under the bow).
    const snowy = Math.sin(angle) > 0.35 && !underBow(angle, 0.45) && random() < 0.4;
    firBranch(soup, base, dir, up, length, size * 0.62, { stem: STEM_GREEN, body, tip, rib: snowy ? SNOW : body });
  }
}

/** A cluster of three berries at ring angle `angle`. */
function berryCluster(soup: TriangleSoup, random: () => number, angle: number, ring: number, z: number, detail: number): void {
  const offsets = [[0, 0], [0.075, 0.05], [0.02, -0.075]];
  const radius = 0.058;
  for (const [dx, dy] of offsets) {
    const x = Math.cos(angle) * ring + dx;
    const y = Math.sin(angle) * ring + dy;
    const color = BERRY_REDS[Math.floor(random() * BERRY_REDS.length)];
    const matrix = new THREE.Matrix4().makeTranslation(x, y, z + random() * 0.02);
    // Shine: the upper-left facets of each berry are a lighter red.
    soup.geometry(new THREE.IcosahedronGeometry(radius, detail), matrix, (v) => (v.x < 0 && v.y > 0 && v.z > 0 ? 0xf0574a : color));
  }
}

/**
 * Pine cone profile (radius, height): a zigzag of scale rows from the stalk
 * to the rounded tip, lathed in five facets.
 */
const CONE_PROFILE = [
  [0.0, -0.12], [0.05, -0.1], [0.085, -0.06], [0.06, -0.045], [0.09, -0.01], [0.06, 0.005], [0.075, 0.04], [0.04, 0.05], [0.045, 0.08], [0.0, 0.11],
].map(([r, y]) => new THREE.Vector2(r, y));

/** A small pine cone nestled in the branches at `angle`, stalk towards the ring. */
function pineCone(soup: TriangleSoup, angle: number, ring: number, z: number): void {
  const matrix = new THREE.Matrix4()
    .makeRotationZ(angle + 0.5)
    .setPosition(Math.cos(angle) * ring, Math.sin(angle) * ring, z)
    .multiply(new THREE.Matrix4().makeScale(1, 1, 0.75));
  // Scale rows alternate dark (recess) and lighter (scale lip).
  soup.geometry(new THREE.LatheGeometry(CONE_PROFILE, 5), matrix, (v) => (Math.hypot(v.x, v.z) > 0.07 ? CONE_TIP : CONE_BROWN));
}

/**
 * Ribbon tail: a flat, slightly waving strip from the knot, narrowing a
 * little, ending in a swallowtail notch. Front and back faces.
 */
function ribbonTail(soup: TriangleSoup, start: THREE.Vector2, end: THREE.Vector2, width: number, z: number, wave: number): void {
  const steps = 3;
  const dir = end.clone().sub(start);
  const length = dir.length();
  dir.normalize();
  const normal = new THREE.Vector2(-dir.y, dir.x);
  const rows: { left: THREE.Vector3; right: THREE.Vector3 }[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const centre = start.clone().addScaledVector(dir, length * t).addScaledVector(normal, Math.sin(t * Math.PI * 1.5) * wave);
    const half = width * (0.5 - 0.1 * t);
    // The notch: the strip's centre line stops short of its corners.
    rows.push({
      left: new THREE.Vector3(centre.x + normal.x * half, centre.y + normal.y * half, z + 0.02 * t),
      right: new THREE.Vector3(centre.x - normal.x * half, centre.y - normal.y * half, z + 0.02 * t),
    });
  }
  const notch = start.clone().addScaledVector(dir, length - width * 0.45);
  const notchPoint = new THREE.Vector3(notch.x, notch.y, z + 0.02);
  const back = (v: THREE.Vector3): THREE.Vector3 => v.clone().setZ(v.z - 0.025);
  for (let i = 0; i < steps - 1; i++) {
    const a = rows[i];
    const b = rows[i + 1];
    const shade = i === 0 ? RIBBON_SHADE : RIBBON_RED;
    soup.triangle(a.left, a.right, b.right, shade, shade, RIBBON_RED);
    soup.triangle(a.left, b.right, b.left, shade, RIBBON_RED, RIBBON_RED);
    soup.triangle(back(a.left), back(b.right), back(a.right), RIBBON_SHADE, RIBBON_SHADE, RIBBON_SHADE);
    soup.triangle(back(a.left), back(b.left), back(b.right), RIBBON_SHADE, RIBBON_SHADE, RIBBON_SHADE);
  }
  // Last segment ends in a swallowtail: two points with the notch between.
  const a = rows[steps - 1];
  const b = rows[steps];
  soup.triangle(a.left, a.right, notchPoint, RIBBON_RED, RIBBON_RED, RIBBON_RED);
  soup.triangle(a.left, notchPoint, b.left, RIBBON_RED, RIBBON_RED, RIBBON_RED);
  soup.triangle(a.right, b.right, notchPoint, RIBBON_RED, RIBBON_RED, RIBBON_RED);
  soup.triangle(back(a.left), back(notchPoint), back(a.right), RIBBON_SHADE, RIBBON_SHADE, RIBBON_SHADE);
  soup.triangle(back(a.left), back(b.left), back(notchPoint), RIBBON_SHADE, RIBBON_SHADE, RIBBON_SHADE);
  soup.triangle(back(a.right), back(notchPoint), back(b.right), RIBBON_SHADE, RIBBON_SHADE, RIBBON_SHADE);
}

/**
 * Red bow at the top of the ring: two puffed ribbon loops (flattened tori, so
 * the loop's eye reads), a knot, and two notched tails over the sprigs.
 */
function bow(soup: TriangleSoup, high: boolean): void {
  const cy = 1.0;
  const z = 0.34;
  const loop = (): THREE.BufferGeometry => new THREE.TorusGeometry(0.17, 0.065, high ? 5 : 3, high ? 12 : 6);
  for (const side of [-1, 1]) {
    const matrix = new THREE.Matrix4()
      .makeTranslation(side * 0.2, cy + 0.04, z)
      .multiply(new THREE.Matrix4().makeRotationZ(side * 0.32))
      .multiply(new THREE.Matrix4().makeScale(1.3, 0.82, 0.55));
    // Inside of the loop (towards its eye, and the back) in the ribbon's shade.
    soup.geometry(loop(), matrix, (v) => (Math.hypot(v.x, v.y) < 0.15 || v.z < -0.03 ? RIBBON_SHADE : RIBBON_RED));
  }
  const knot = new THREE.Matrix4().makeTranslation(0, cy, z + 0.04).multiply(new THREE.Matrix4().makeScale(1, 0.85, 0.7));
  soup.geometry(new THREE.SphereGeometry(0.085, high ? 7 : 5, high ? 5 : 3), knot, (v) => (v.y < -0.03 ? RIBBON_SHADE : RIBBON_RED));
  if (high) {
    ribbonTail(soup, new THREE.Vector2(-0.03, cy - 0.05), new THREE.Vector2(-0.24, cy - 0.5), 0.12, z + 0.02, 0.03);
    ribbonTail(soup, new THREE.Vector2(0.03, cy - 0.05), new THREE.Vector2(0.27, cy - 0.46), 0.12, z + 0.02, -0.03);
  } else {
    // Far: one flat triangle per tail is the whole silhouette.
    soup.triangle(new THREE.Vector3(-0.05, cy - 0.05, z), new THREE.Vector3(-0.3, cy - 0.5, z), new THREE.Vector3(-0.15, cy - 0.5, z), RIBBON_RED, RIBBON_RED, RIBBON_RED);
    soup.triangle(new THREE.Vector3(0.05, cy - 0.05, z), new THREE.Vector3(0.18, cy - 0.47, z), new THREE.Vector3(0.32, cy - 0.47, z), RIBBON_RED, RIBBON_RED, RIBBON_RED);
  }
}

/**
 * Builds the near wreath (≈2.3k triangles): core, four branch rings, berries,
 * cones and the bow.
 */
export function createWreathGeometry(): THREE.BufferGeometry {
  const soup = new TriangleSoup();
  const random = sequence(0x3ea7);
  // Core: a fat flattened torus in shadow green, only glimpsed between branches.
  const core = new THREE.Matrix4().makeTranslation(0, 0, 0.1).multiply(new THREE.Matrix4().makeScale(1, 1, 0.42));
  soup.geometry(new THREE.TorusGeometry(1, 0.24, 4, 16), core, () => CORE_GREEN);
  // Back ring leans out over the rim, inner ring leans into the hole, two
  // front rings (opposite swing) cross so the body reads dense and bushy.
  branchRing(soup, random, 1.2, 18, 0.1, 0.75, 0.35, 0.56);
  branchRing(soup, random, 0.8, 14, 0.12, -0.7, -0.3, 0.46);
  branchRing(soup, random, 1.04, 18, 0.24, 0.2, 0.15, 0.58);
  branchRing(soup, random, 0.94, 14, 0.31, -0.15, -0.25, 0.5);
  // Berry clusters and cones spaced round the ring, clear of the bow.
  for (const angle of [-0.25, 0.55, 2.55, 3.35, 4.1, 4.9, 5.55]) berryCluster(soup, random, angle, 1.0, 0.33, 0);
  for (const angle of [2.95, 4.5, 5.95]) pineCone(soup, angle, 1.05, 0.3);
  bow(soup, true);
  return soup.build();
}

/**
 * Builds the far wreath (≈200 triangles): a lumpy two-tone ring (alternate
 * vertices pushed in and out read as sprig clumps at 40+ m), berry dots and
 * a simplified bow.
 */
export function createWreathFarGeometry(): THREE.BufferGeometry {
  const soup = new TriangleSoup();
  const ring = new THREE.TorusGeometry(1, 0.36, 4, 10);
  const position = ring.getAttribute('position');
  for (let i = 0; i < position.count; i++) {
    const bump = i % 2 === 0 ? 1.12 : 0.94;
    position.setXYZ(i, position.getX(i) * bump, position.getY(i) * bump, position.getZ(i));
  }
  const matrix = new THREE.Matrix4().makeTranslation(0, 0, 0.18).multiply(new THREE.Matrix4().makeScale(1, 1, 0.7));
  soup.geometry(ring, matrix, (v) => (v.z > 0.1 ? SPRIG_GREENS[3] : v.z > -0.1 ? SPRIG_GREENS[1] : STEM_GREEN));
  const random = sequence(0x3ea8);
  for (const angle of [-0.25, 2.55, 4.1]) {
    const x = Math.cos(angle);
    const y = Math.sin(angle);
    const berry = new THREE.Matrix4().makeTranslation(x, y, 0.36).multiply(new THREE.Matrix4().makeScale(1.6, 1.6, 1));
    soup.geometry(new THREE.OctahedronGeometry(0.07, 0), berry, () => BERRY_REDS[Math.floor(random() * BERRY_REDS.length)]);
  }
  bow(soup, false);
  return soup.build();
}
