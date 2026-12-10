import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { loadModelVerified } from '../utils/loadModel';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

/**
 * Loading, fitting and posing of the rig's three hero models (sleigh,
 * Rudolph, Santa) for `Sleigh.ts`.
 *
 * Every source GLB was measured (bounding boxes, ray-cast seat/runner
 * surfaces, bone positions) and inspected in rendered side/top views. All
 * three are authored facing **+Z** (sleigh: curled runner prow, dash and seat
 * toward +Z, gifts toward -Z; Rudolph: head/antlers at +Z; Santa: face at +Z,
 * Mixamo convention) with their lowest point at y = 0. The game's rig faces
 * **-Z**, so every model is turned π about Y by {@link fitToRig}.
 *
 * Materials stay the GLTFLoader's `MeshStandardMaterial`s; the Game's
 * `toonifyScene` converts them to cel shading with everything else.
 */

/** The three hero models of Santa's rig, as loaded (raw GLTF scenes, unfitted). */
export interface SleighModels {
  /** Stylized sleigh with gifts and lantern (`sleigh.glb`). */
  sleigh: THREE.Object3D;
  /** Low-poly stag (`rudolph.glb`), unrigged. */
  rudolph: THREE.Object3D;
  /** Rigged Santa (`santa.glb`), a SkinnedMesh on a 24-bone Mixamo-style skeleton. */
  santa: THREE.Object3D;
  /** Gift box (`gift.glb`), the throwable; scaled to ~0.6 m and centred. */
  gift: THREE.Object3D;
}

/**
 * Load the rig's three models in parallel.
 *
 * Each call loads fresh copies, so the receiver (the `Sleigh`) owns every
 * geometry, material and texture and disposes them with the rig.
 *
 * @param baseUrl Base URL the `models/` folder lives under (usually `import.meta.env.BASE_URL`).
 */
export async function loadSleighModels(baseUrl: string): Promise<SleighModels> {
  const loader = new GLTFLoader();
  // The optimized GLBs use EXT_meshopt_compression + KHR_mesh_quantization.
  loader.setMeshoptDecoder(MeshoptDecoder);
  const [sleigh, rudolph, santa, gift] = await Promise.all(
    // Verified load: retries once if any embedded texture failed (see utils/loadModel.ts).
    ['sleigh', 'rudolph', 'santa', 'gift'].map((id) => loadModelVerified(loader, `${baseUrl}models/${id}.glb`)),
  );
  return { sleigh: sleigh.scene, rudolph: rudolph.scene, santa: santa.scene, gift: fitGift(gift.scene) };
}

/**
 * Wraps the gift so its centre is the origin (it tumbles about its middle as
 * a thrown body) and scales the 0.26 m source to ~0.6 m so it reads at speed.
 */
function fitGift(source: THREE.Object3D): THREE.Object3D {
  const box = new THREE.Box3().setFromObject(source);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  source.position.sub(center);
  const wrapper = new THREE.Group();
  wrapper.add(source);
  wrapper.scale.setScalar(0.6 / Math.max(size.x, size.y, size.z, 1e-3));
  return wrapper;
}

// =============================================================================
// Fitting
// =============================================================================

/**
 * Wrap `source` in a container that faces the rig's -Z, is scaled by `scale`,
 * centred on X/Z and rests on y = 0. Every mesh casts and receives shadows.
 *
 * Axis fix: all three sources face +Z (measured, see module doc), so the
 * source is turned π about Y. That also mirrors X: the source's +X side
 * becomes the rig's -X (left) side.
 */
export function fitToRig(source: THREE.Object3D, scale: number): THREE.Group {
  const container = new THREE.Group();
  source.rotation.set(0, Math.PI, 0);
  source.scale.setScalar(scale);
  source.position.set(0, 0, 0);
  container.add(source);
  container.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(source);
  const centre = box.getCenter(new THREE.Vector3());
  source.position.set(-centre.x, -box.min.y, -centre.z);
  source.traverse((object) => {
    if (object instanceof THREE.Mesh) {
      object.castShadow = true;
      object.receiveShadow = true;
    }
  });
  return container;
}

// --- Sleigh --------------------------------------------------------------------

/**
 * Sleigh scale: source is 2.32 m long (Z) × 1.30 m wide × 1.56 m tall; ×1.293
 * makes it 3.0 m long, which with Rudolph's 2.1 m leaves a ~1.2 m trace gap
 * across the rig's 3.75 m centre-to-centre spacing (hitchLength 3.2 + hitchOffset 0.55).
 */
export const SLEIGH_SCALE = 3.0 / 2.32;

/**
 * Sleigh landmarks in rig space (-Z forward, metres, already scaled), from
 * downward/sideways ray casts against the source mesh (source numbers × 1.293,
 * Z negated by the π turn).
 */
export const SLEIGH_LANDMARKS = {
  /** Runner centre-line half-track: runners hit at |x| 0.36–0.58 in the source (centre ≈ 0.48). */
  runnerHalfTrack: 0.48 * SLEIGH_SCALE,
  /** Seat cushion top: source y 0.70 over source z 0.30–0.65. */
  seatY: 0.7 * SLEIGH_SCALE,
  /** Seat back face: source backrest front surface at z ≈ 0.25 (its top, y 1.07, sits at z 0.0–0.15). */
  seatBackZ: -0.25 * SLEIGH_SCALE,
  /** Front tub corners for the harness traces: source (±0.5, 0.5, 0.95). */
  traceAnchor: new THREE.Vector3(0.5 * SLEIGH_SCALE, 0.5 * SLEIGH_SCALE, -0.95 * SLEIGH_SCALE),
} as const;

// --- Rudolph -------------------------------------------------------------------

/**
 * Rudolph scale: source is 1.576 m nose-to-tail (Z) × 0.59 m wide × 1.72 m
 * tall (antler tips); ×1.333 makes him 2.1 m nose-to-tail and 2.29 m tall.
 */
export const RUDOLPH_SCALE = 2.1 / 1.576;

/**
 * Rudolph landmarks in rig space (-Z forward, metres, scaled). Source numbers
 * come from per-0.1 m Z slices of his vertices: torso z -0.7..0.2 at y
 * 0.6–1.05 (half-width 0.23), neck 0.2–0.5, head 0.5–0.8. His head is turned
 * slightly to his right in the source (snout vertices at x -0.20..-0.13), so
 * head landmarks sit off the centre line (source -X → rig +X after the π turn).
 */
export const RUDOLPH_LANDMARKS = {
  /** Snout tip, the furthest-forward vertex in y 0.9–1.45: source (-0.173, 1.154, 0.788). */
  noseTip: new THREE.Vector3(0.173 * RUDOLPH_SCALE, 1.154 * RUDOLPH_SCALE, -0.788 * RUDOLPH_SCALE),
  /** Nose sphere radius (m): about the snout's 0.07 m source thickness × scale. */
  noseRadius: 0.075,
  /** Trace attachment at the shoulders' sides: source (±0.27, 0.85, 0.15) — just outside the 0.23 half-width. */
  traceAnchor: new THREE.Vector3(0.27 * RUDOLPH_SCALE, 0.85 * RUDOLPH_SCALE, -0.15 * RUDOLPH_SCALE),
  /** Rein attachment (bit) at the head, centre of the pair: source (-0.13, 1.18, 0.66). */
  reinCentre: new THREE.Vector3(0.13 * RUDOLPH_SCALE, 1.18 * RUDOLPH_SCALE, -0.66 * RUDOLPH_SCALE),
  /** Half-spacing of the rein pair across the muzzle (m). */
  reinHalfSpacing: 0.09,
} as const;

// --- Santa ---------------------------------------------------------------------

/**
 * Santa scale: the source is 1.80 m tall standing; ×1.35 (2.43 m standing,
 * hat tip ~2.25 m above the snow when seated on the 0.905 m cushion) puts his
 * head and shoulders above the 2.0 m gift pile in the chase view. ×1.25 left
 * his head level with the gifts. Oversized is on-style for the 1930s cartoon lead.
 */
export const SANTA_SCALE = 1.35;

/** Hips joint height above the sitting surface, in source metres (pelvis/buttock depth). */
const SANTA_HIP_ABOVE_SEAT = 0.1;
/** Hips joint distance in front of the seat back, in source metres (buttock + coat depth). */
const SANTA_HIP_FROM_BACK = 0.18;

/**
 * Seated pose: target directions (bone → child joint) in Santa's **source**
 * frame (+Z = his forward, +X = his left, +Y = up), applied root-to-tip.
 *
 * Rest pose measured from the skeleton: an A-pose with the upper arms ~30°
 * off vertical (LeftArm (0.23, 1.32) → LeftForeArm (0.36, 1.10)), legs
 * straight down (LeftUpLeg y 0.85 → LeftLeg 0.49 → LeftFoot 0.15).
 */
const SEATED_POSE: ReadonlyArray<readonly [bone: string, child: string, direction: readonly [number, number, number]]> = [
  // Thighs: rotated ~85° forward from hanging (dir = (0, -cos 85°, sin 85°)), splayed ~6° outward.
  ['LeftUpLeg', 'LeftLeg', [0.1, -0.087, 0.99]],
  ['RightUpLeg', 'RightLeg', [-0.1, -0.087, 0.99]],
  // Knees: shins fold ~90° back from the thighs, hanging nearly straight down to the footwell.
  ['LeftLeg', 'LeftFoot', [0.04, -1, 0.12]],
  ['RightLeg', 'RightFoot', [-0.04, -1, 0.12]],
  // Upper arms: forward and down past the belly, slightly out so they clear his round coat.
  ['LeftArm', 'LeftForeArm', [0.42, -0.62, 0.66]],
  ['RightArm', 'RightForeArm', [-0.42, -0.62, 0.66]],
  // Forearms: forward toward the reins, angled in so the fists meet in front of the belt.
  ['LeftForeArm', 'LeftHand', [-0.25, -0.1, 1]],
  ['RightForeArm', 'RightHand', [0.25, -0.1, 1]],
];

/** Fraction of the rig-space lean given to each spine/head bone (sums to 1 → full lean at the head). */
const LEAN_SHARES: ReadonlyArray<readonly [bone: string, share: number]> = [
  ['Spine02', 0.45],
  ['Spine', 0.35],
  ['Head', 0.2],
];
/** Forward nod (rad) of the upper spine per metre of seat bounce: he jostles with the bump. */
const BOUNCE_NOD_PER_METRE = 2.5;

/** A bone animated additively in its parent's rest frame. */
interface PoseJoint {
  bone: THREE.Bone;
  /** The bone's seated local rotation (before any lean). */
  base: THREE.Quaternion;
  /** Parent's rest rotation in Santa's source root frame, and its inverse. */
  parent: THREE.Quaternion;
  parentInverse: THREE.Quaternion;
  share: number;
}

/** Scratch (no per-frame allocation). */
const scratchQ = new THREE.Quaternion();
const scratchQ2 = new THREE.Quaternion();
const scratchV = new THREE.Vector3();
const scratchV2 = new THREE.Vector3();
const AXIS_X = new THREE.Vector3(1, 0, 0);
const AXIS_Z = new THREE.Vector3(0, 0, 1);

/** Rotation of `object` relative to `root` (both world matrices must be current). */
function rotationInRoot(object: THREE.Object3D, root: THREE.Object3D, target: THREE.Quaternion): THREE.Quaternion {
  object.getWorldQuaternion(target);
  root.getWorldQuaternion(scratchQ2).invert();
  return target.premultiply(scratchQ2);
}

/**
 * Rotate `bone` so the direction from it to `child` points along `direction`
 * (in `root`'s frame), with the minimal rotation (so the bone's twist is kept).
 */
function aimBone(root: THREE.Object3D, bone: THREE.Bone, child: THREE.Bone, direction: THREE.Vector3): void {
  root.updateMatrixWorld(true);
  const toRoot = scratchQ.copy(root.getWorldQuaternion(new THREE.Quaternion())).invert();
  const from = bone.getWorldPosition(scratchV);
  const to = child.getWorldPosition(scratchV2);
  const current = to.sub(from).applyQuaternion(toRoot).normalize();
  // Root-space swing, conjugated into the bone's parent frame: local' = P⁻¹ · swing · P · local.
  const swing = new THREE.Quaternion().setFromUnitVectors(current, direction.clone().normalize());
  const parent = bone.parent ? rotationInRoot(bone.parent, root, new THREE.Quaternion()) : new THREE.Quaternion();
  bone.quaternion.premultiply(parent).premultiply(swing).premultiply(parent.invert());
}

/**
 * Santa posed sitting with the reins, wrapped for the rig.
 *
 * `object`'s origin is his Hips joint; place it at
 * {@link SeatedSanta.hipsOffsetFromSeat} from the seat (top of cushion at the
 * seat back). Lean and bounce are applied through the spine/head bones and
 * an inner offset; the caller decides the cadence (the rig steps them at 12 fps).
 */
export class SeatedSanta {
  /** Rig-facing (-Z forward) container whose origin is the seated Hips joint. */
  readonly object = new THREE.Group();
  /** Rein attachment points riding his fists: [left (-X in the rig), right]. */
  readonly hands: readonly [THREE.Object3D, THREE.Object3D];
  /**
   * Where `object` goes relative to the seat-back/cushion corner (rig space,
   * -Z forward, metres): up by the pelvis depth, forward of the seat back.
   */
  static readonly hipsOffsetFromSeat = new THREE.Vector3(
    0,
    SANTA_HIP_ABOVE_SEAT * SANTA_SCALE,
    -SANTA_HIP_FROM_BACK * SANTA_SCALE,
  );

  private readonly inner: THREE.Group;
  private readonly joints: PoseJoint[] = [];
  private readonly nodJoint: PoseJoint | null;
  private readonly baseInnerY: number;

  /** @param source The loaded `santa.glb` scene (taken over; posed in place). */
  constructor(source: THREE.Object3D) {
    this.object.name = 'santaModel';
    const bones = new Map<string, THREE.Bone>();
    source.traverse((object) => {
      if (object instanceof THREE.Bone) bones.set(object.name, object);
    });
    const bone = (name: string): THREE.Bone => {
      const found = bones.get(name);
      if (!found) throw new Error(`santa.glb is missing bone "${name}"`);
      return found;
    };

    // 1. Pose in the source frame (identity root) so directions are in source space. Clips are never played.
    source.position.set(0, 0, 0);
    source.rotation.set(0, 0, 0);
    source.scale.setScalar(1);
    for (const [name, childName, [x, y, z]] of SEATED_POSE) {
      aimBone(source, bone(name), bone(childName), new THREE.Vector3(x, y, z));
    }
    source.updateMatrixWorld(true);

    // 2. Record the lean joints in their parents' seated frames.
    for (const [name, share] of LEAN_SHARES) {
      const b = bone(name);
      const parent = b.parent ? rotationInRoot(b.parent, source, new THREE.Quaternion()) : new THREE.Quaternion();
      this.joints.push({ bone: b, base: b.quaternion.clone(), parent, parentInverse: parent.clone().invert(), share });
    }
    this.nodJoint = this.joints.find((joint) => joint.bone.name === 'Spine') ?? null;

    // 3. Hips joint (measured rest (-0.004, 0.941, -0.001) in source metres) becomes the container origin.
    const hips = bone('Hips').getWorldPosition(new THREE.Vector3());
    this.inner = new THREE.Group();
    this.inner.name = 'santaInner';
    // π turn: source +Z forward → rig -Z; this also maps source X to -X, so the offset is negated in X/Z.
    this.inner.rotation.y = Math.PI;
    this.inner.scale.setScalar(SANTA_SCALE);
    this.inner.position.set(hips.x * SANTA_SCALE, -hips.y * SANTA_SCALE, hips.z * SANTA_SCALE);
    this.baseInnerY = this.inner.position.y;
    this.inner.add(source);
    this.object.add(this.inner);

    source.traverse((object) => {
      if (object instanceof THREE.Mesh) {
        object.castShadow = true;
        object.receiveShadow = true;
      }
      // The posed skin leaves its bind-pose bounds; refresh them so culling and shadows stay right.
      if (object instanceof THREE.SkinnedMesh) {
        object.computeBoundingBox();
        object.computeBoundingSphere();
      }
    });

    // Rein anchors ride the hand bones (Santa's own left hand is his source +X → the rig's -X).
    const makeHand = (name: string): THREE.Object3D => {
      const anchor = new THREE.Object3D();
      anchor.name = `rein${name}`;
      // Hand bones are in centimetres (Armature scale 0.01); 9 cm along the bone ≈ the fist's centre.
      anchor.position.set(0, 9, 0);
      bone(name).add(anchor);
      return anchor;
    };
    this.hands = [makeHand('LeftHand'), makeHand('RightHand')];
  }

  /**
   * Apply a lean and a seat bounce (call at the caller's animation cadence).
   *
   * @param leanRig Roll (rad) about the rig's +Z axis, same sign as `Object3D.rotation.z`
   *   (positive tips his head toward the rig's -X / his left), spread over Spine02/Spine/Head.
   * @param bounce Seat bounce (m, up), also nodding the upper spine forward slightly.
   */
  setPose(leanRig: number, bounce: number): void {
    // Rig +Z is source -Z after the π turn, so a rig-space roll α is a source-space roll -α.
    for (const joint of this.joints) {
      scratchQ.setFromAxisAngle(AXIS_Z, -leanRig * joint.share);
      if (joint === this.nodJoint) {
        // Forward nod: source +Z is forward, so a positive rotation about source +X dips the chest.
        scratchQ.multiply(scratchQ2.setFromAxisAngle(AXIS_X, bounce * BOUNCE_NOD_PER_METRE));
      }
      // local' = P⁻¹ · q · P · base: q is a rotation in Santa's root frame, re-expressed for this bone.
      joint.bone.quaternion
        .copy(joint.base)
        .premultiply(joint.parent)
        .premultiply(scratchQ)
        .premultiply(joint.parentInverse);
    }
    this.inner.position.y = this.baseInnerY + bounce;
  }
}
