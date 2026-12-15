import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { neonStrokes, SIGN_LEGS, STAY_DEPTH, type NeonSign } from './NeonSignsPlan';

/**
 * The city pack's neon signs (placement: NeonSignsPlan.ts; Winnipeg's say
 * "HUMBUG"): a dark board in a cream frame on iron legs and raking stays,
 * the word in red neon tube letters, ringed by a red neon border, as a 1930s
 * rooftop sign. A pinned sign on open ground stands on taller legs.
 *
 * Draw cost: two draw calls for every sign in the city. The board and
 * ironwork merge into one cel-shaded, inked mesh (vertex colours); the neon
 * merges into one unlit mesh that takes no ink. Each letter is a thin tube
 * (hot core, over the 1.05 bloom threshold) on a wider flat glow band
 * painted on the board (under the threshold): the band keeps the word
 * legible from down the street, where the tube alone is under a pixel.
 *
 * Usage (Game): construct with the planned signs, add {@link group} to the
 * scene before `toonifyScene`, and keep {@link inkExcluded} out of the ink pass.
 */

// =============================================================================
// Tuning
// =============================================================================

/** Board depth (m) and frame margin round it (m). */
const BOARD_DEPTH = 0.14;
const FRAME_MARGIN = 0.08;
/** Neon tube radius and glow band width (× letter unit), and the tubes' stand-off from the board (m). */
const TUBE_RADIUS = 0.11;
const GLOW_WIDTH = 0.75;
const TUBE_STANDOFF = 0.1;
/** Border tube inset from the board edge (× letter unit). */
const BORDER_INSET = 0.55;

/** Neon core (linear, over the bloom threshold) and its painted glow on the board (under it). */
const NEON = new THREE.Color(2.4, 0.36, 0.26);
const GLOW = new THREE.Color(0.62, 0.07, 0.05);
/** Toon vertex colours (sRGB hex, converted to linear). */
const COLOR = { board: 0x1b1216, frame: 0xe9dcc0, iron: 0x1d1b1a } as const;
const linear = (hex: number): THREE.Color => new THREE.Color(hex);

// =============================================================================
// Geometry
// =============================================================================

/** Collects transformed, vertex-coloured pieces for one merged mesh. */
class Batch {
  private readonly parts: THREE.BufferGeometry[] = [];

  /** Adds `geometry` (consumed) placed by `matrix`, coloured `color` (linear). */
  add(geometry: THREE.BufferGeometry, matrix: THREE.Matrix4, color: THREE.Color): void {
    const g = geometry.applyMatrix4(matrix);
    g.deleteAttribute('uv');
    const count = g.getAttribute('position').count;
    const colors = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) colors.set([color.r, color.g, color.b], i * 3);
    g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    this.parts.push(g);
  }

  build(): THREE.BufferGeometry {
    const merged = this.parts.length ? mergeGeometries(this.parts) : new THREE.BufferGeometry();
    for (const part of this.parts) part.dispose();
    return merged;
  }
}

/**
 * Sign frame: origin at the board's front-face centre at ground level
 * (x, 0, z), +y up, +z out of the sign face, +x to the right of someone
 * facing the sign (so text laid out along +x reads correctly).
 */
function signFrame(sign: NeonSign): THREE.Matrix4 {
  const [nx, nz] = sign.normal;
  return new THREE.Matrix4().makeBasis(new THREE.Vector3(nz, 0, -nx), new THREE.Vector3(0, 1, 0), new THREE.Vector3(nx, 0, nz)).setPosition(sign.x, 0, sign.z);
}

/** Local → world: `frame` × translate(x, y, z) × optional rotation about +z. */
function at(frame: THREE.Matrix4, x: number, y: number, z: number, rollZ = 0): THREE.Matrix4 {
  const local = new THREE.Matrix4().makeRotationZ(rollZ).setPosition(x, y, z);
  return frame.clone().multiply(local);
}

/** A rod (cylinder) between two sign-local points. */
function rod(frame: THREE.Matrix4, a: THREE.Vector3, b: THREE.Vector3, radius: number, sides: number): { geometry: THREE.BufferGeometry; matrix: THREE.Matrix4 } {
  const dir = b.clone().sub(a);
  const length = dir.length();
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
  const local = new THREE.Matrix4().compose(a.clone().add(b).multiplyScalar(0.5), q, new THREE.Vector3(1, 1, 1));
  return { geometry: new THREE.CylinderGeometry(radius, radius, length, sides, 1, true), matrix: frame.clone().multiply(local) };
}

/** Adds one neon stroke (sign-local polyline at height `cy`): glow band on the board, tube in front, round joints. */
function addStroke(points: [number, number][], cy: number, unit: number, frame: THREE.Matrix4, glow: Batch): void {
  const radius = TUBE_RADIUS * unit;
  const band = GLOW_WIDTH * unit;
  for (let i = 0; i + 1 < points.length; i++) {
    const [ax, ay] = points[i];
    const [bx, by] = points[i + 1];
    const length = Math.hypot(bx - ax, by - ay);
    const angle = Math.atan2(by - ay, bx - ax);
    // Glow band: a flat strip on the board face, overlapping at the joints.
    glow.add(new THREE.PlaneGeometry(length + band * 0.6, band), at(frame, (ax + bx) / 2, cy + (ay + by) / 2, 0.006, angle), GLOW);
    const tube = rod(frame, new THREE.Vector3(ax, cy + ay, TUBE_STANDOFF), new THREE.Vector3(bx, cy + by, TUBE_STANDOFF), radius, 6);
    glow.add(tube.geometry, tube.matrix, NEON);
  }
  // Round joints and electrode ends, so bends don't show gaps.
  for (const [x, y] of points) glow.add(new THREE.SphereGeometry(radius, 6, 4), at(frame, x, cy + y, TUBE_STANDOFF), NEON);
}

/** One sign into the toon (board, ironwork) and glow (neon) batches. */
function addSign(sign: NeonSign, toon: Batch, glow: Batch): void {
  const frame = signFrame(sign);
  const { width: W, height: H, y, unit, roof } = sign;
  const iron = linear(COLOR.iron);
  // Board in its cream frame.
  toon.add(new THREE.BoxGeometry(W + 2 * FRAME_MARGIN, H + 2 * FRAME_MARGIN, BOARD_DEPTH - 0.02), at(frame, 0, y, -BOARD_DEPTH / 2 - 0.01), linear(COLOR.frame));
  toon.add(new THREE.BoxGeometry(W, H, BOARD_DEPTH), at(frame, 0, y, -BOARD_DEPTH / 2 + 0.002), linear(COLOR.board));

  // Neon: the word, then a border just inside the board edge.
  for (const stroke of neonStrokes(sign.text, unit)) addStroke(stroke, y, unit, frame, glow);
  const bx = W / 2 - BORDER_INSET * unit;
  const by = H / 2 - BORDER_INSET * unit;
  addStroke([[-bx, -by], [bx, -by], [bx, by], [-bx, by], [-bx, -by]], y, unit * 0.7, frame, glow);

  // Legs from the roof (or ground) to the board top, raking stays back to the roof, a brace under the board.
  const bottom = y - H / 2;
  const legs = Math.max(3, Math.round(W / 3) + 1);
  for (let k = 0; k < legs; k++) {
    const x = -W / 2 + 0.3 + (k * (W - 0.6)) / (legs - 1);
    toon.add(new THREE.BoxGeometry(0.09, y + H / 2 - roof, 0.09), at(frame, x, (roof + y + H / 2) / 2, -BOARD_DEPTH - 0.06), iron);
    const stay = rod(frame, new THREE.Vector3(x, y + H * 0.25, -BOARD_DEPTH - 0.08), new THREE.Vector3(x, roof, -BOARD_DEPTH - STAY_DEPTH), 0.035, 5);
    toon.add(stay.geometry, stay.matrix, iron);
  }
  toon.add(new THREE.BoxGeometry(W - 0.4, 0.07, 0.07), at(frame, 0, bottom - SIGN_LEGS / 2, -BOARD_DEPTH - 0.06), iron);
}

// =============================================================================
// System
// =============================================================================

/** See the module comment. */
export class NeonSigns {
  /** Both sign meshes; add to the scene (before toonifyScene). */
  readonly group = new THREE.Group();
  /** Objects the ink pass must skip (the neon). */
  readonly inkExcluded: THREE.Object3D[];
  readonly signs: readonly NeonSign[];

  constructor(signs: readonly NeonSign[]) {
    this.signs = signs;
    const toon = new Batch();
    const glow = new Batch();
    for (const sign of signs) addSign(sign, toon, glow);

    const boards = new THREE.Mesh(toon.build(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.75 }));
    boards.name = 'NeonSignBoards';
    const neon = new THREE.Mesh(glow.build(), new THREE.MeshBasicMaterial({ vertexColors: true }));
    neon.name = 'NeonSignNeon';
    for (const m of [boards, neon]) {
      // One mesh spans the city; per-object culling would never cull it, so skip the test.
      m.frustumCulled = false;
      m.matrixAutoUpdate = false;
      m.updateMatrix();
    }
    this.group.name = 'NeonSigns';
    this.group.add(boards, neon);
    this.inkExcluded = [neon];
  }

  dispose(): void {
    this.group.traverse((object) => {
      if (object instanceof THREE.Mesh) {
        object.geometry.dispose();
        (object.material as THREE.Material).dispose();
      }
    });
  }
}
