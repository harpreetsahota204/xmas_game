import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { getToonGradient } from '../render/ToonMaterials';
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

/** The three hero models of Santa's rig plus the gift box, as loaded (raw GLTF scenes; only the gift is fitted). */
export interface SleighModels {
  /** Stylized sleigh with gifts and lantern (`sleigh.glb`). */
  sleigh: THREE.Object3D;
  /** Rigged low-poly stag (`rudolph.glb`, Quaternius), 38-bone skeleton. */
  rudolph: THREE.Object3D;
  /** Rudolph's clips: `Gallop`, `Gallop_Jump`, `Walk`, `Idle` (see {@link GallopingRudolph}). */
  rudolphClips: THREE.AnimationClip[];
  /** Rigged Santa (`santa.glb`), a SkinnedMesh on a 24-bone Mixamo-style skeleton. */
  santa: THREE.Object3D;
  /** Gift box (`gift.glb`), the throwable; scaled to ~0.6 m and centred. */
  gift: THREE.Object3D;
}

/**
 * Load the rig's three hero models and the gift box in parallel.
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
  return {
    sleigh: sleigh.scene,
    rudolph: rudolph.scene,
    rudolphClips: rudolph.animations,
    santa: santa.scene,
    gift: fitGift(gift.scene),
  };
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
  /**
   * The flat rear panel of the tub (rig metres, already scaled), from a grid
   * of -Z ray casts against the fitted mesh: flat at z 1.301 for x -0.61..0.41
   * (the gold corner posts stand proud either side; the model is off-centre
   * by its side lantern) and y 0.54..1.19 (curving in below, rim above).
   */
  rearPanel: { centreX: -0.1, centreY: 0.865, halfWidth: 0.51, halfHeight: 0.325, z: 1.301 },
} as const;

/** Rear-panel decal: canvas size (px) and how far it stands off the panel (m) to stay clear of z-fighting. */
const PANEL_DECAL_WIDTH = 512;
const PANEL_DECAL_HEIGHT = 320;
const PANEL_DECAL_LIFT = 0.002;
/** Emissive share of the decal's own colours: gilt that still reads with the panel in shadow (well under bloom). */
const PANEL_DECAL_SELF_LIGHT = 0.3;
/** Coach-paint palette for the decal (the HUD's gold, holly and ribbon, with the ink line). */
const PANEL_GOLD = '#e8b64c';
const PANEL_INK = '#24140c';
const PANEL_HOLLY = '#2f6b3a';
const PANEL_HOLLY_LIGHT = '#4f9a55';
const PANEL_BERRY = '#d0262b';

/**
 * The sleigh's rear panel, painted like a 1930s coach: an inked gold
 * pinstripe frame with curled corners, gold scrollwork either side, and a
 * holly wreath with berries and a red bow in the middle (the art
 * reference's wreaths). The panel is the largest surface on screen for the
 * whole shift; flat red it read as a placeholder box.
 *
 * Returns a transparent toon-lit quad on the panel plane; the canvas texture
 * goes with it when the rig is disposed (disposeObject3D frees maps).
 */
export function createRearPanelDecal(): THREE.Mesh {
  const canvas = document.createElement('canvas');
  canvas.width = PANEL_DECAL_WIDTH;
  canvas.height = PANEL_DECAL_HEIGHT;
  const context = canvas.getContext('2d');
  if (context) paintRearPanel(context, PANEL_DECAL_WIDTH, PANEL_DECAL_HEIGHT);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  // Toon-lit like the panel under it, so the paint takes the same lamp and moon light; a
  // little self-light from the same texture keeps the gilt legible with the moon behind.
  const material = new THREE.MeshToonMaterial({
    map: texture,
    emissiveMap: texture,
    emissive: 0xffffff,
    emissiveIntensity: PANEL_DECAL_SELF_LIGHT,
    gradientMap: getToonGradient(),
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const panel = SLEIGH_LANDMARKS.rearPanel;
  const decal = new THREE.Mesh(new THREE.PlaneGeometry(panel.halfWidth * 2, panel.halfHeight * 2), material);
  decal.name = 'sleighRearPanelDecal';
  // PlaneGeometry faces +Z: the panel's outward side (the rig faces -Z).
  decal.position.set(panel.centreX, panel.centreY, panel.z + PANEL_DECAL_LIFT);
  decal.receiveShadow = true;
  return decal;
}

/** Strokes the current path twice: a wide ink line, then the colour on top (the cartoon inked stroke). */
function inkedStroke(context: CanvasRenderingContext2D, color: string, width: number): void {
  context.strokeStyle = PANEL_INK;
  context.lineWidth = width + 4;
  context.stroke();
  context.strokeStyle = color;
  context.lineWidth = width;
  context.stroke();
}

/** Paints the rear-panel design (see {@link createRearPanelDecal}) on a transparent canvas. */
function paintRearPanel(context: CanvasRenderingContext2D, width: number, height: number): void {
  context.lineCap = 'round';
  context.lineJoin = 'round';
  const roundRect = (inset: number, radius: number): void => {
    context.beginPath();
    context.roundRect(inset, inset, width - inset * 2, height - inset * 2, radius);
  };
  // Pinstripe frame: a heavy outer line and a fine inner one.
  roundRect(16, 28);
  inkedStroke(context, PANEL_GOLD, 8);
  roundRect(34, 16);
  inkedStroke(context, PANEL_GOLD, 3);

  // A tightening gold curl tucked into each inner corner.
  const curl = (cx: number, cy: number, sx: number, sy: number): void => {
    context.beginPath();
    for (let i = 0; i <= 40; i++) {
      const t = i / 40;
      const angle = t * Math.PI * 3.2;
      const r = 22 * (1 - 0.8 * t);
      const x = cx + sx * (r * Math.cos(angle) - 22);
      const y = cy + sy * (r * Math.sin(angle));
      if (i === 0) context.moveTo(x, y);
      else context.lineTo(x, y);
    }
    inkedStroke(context, PANEL_GOLD, 3);
  };
  const inset = 64;
  curl(inset + 22, inset, 1, 1);
  curl(width - inset - 22, inset, -1, 1);
  curl(inset + 22, height - inset, 1, -1);
  curl(width - inset - 22, height - inset, -1, -1);

  const cx = width / 2;
  const cy = height / 2;
  const wreathRadius = 70;
  // Scrollwork either side of the wreath: an S-curve ending in a curl.
  for (const side of [-1, 1]) {
    context.beginPath();
    context.moveTo(cx + side * (wreathRadius + 18), cy);
    context.bezierCurveTo(
      cx + side * (wreathRadius + 60), cy - 34,
      cx + side * (wreathRadius + 90), cy + 34,
      cx + side * (wreathRadius + 128), cy,
    );
    context.arc(cx + side * (wreathRadius + 128), cy - 12, 12, Math.PI / 2, side > 0 ? Math.PI * 2.2 : -Math.PI * 1.2, side < 0);
    inkedStroke(context, PANEL_GOLD, 4);
  }

  // Wreath: a dark evergreen ring under two rows of holly leaves.
  context.beginPath();
  context.arc(cx, cy, wreathRadius, 0, Math.PI * 2);
  inkedStroke(context, '#1f4a2a', 20);
  const leaf = (x: number, y: number, angle: number, length: number, color: string): void => {
    context.save();
    context.translate(x, y);
    context.rotate(angle);
    context.beginPath();
    // Holly: a pointed leaf with three scallops a side.
    context.moveTo(-length, 0);
    for (const sign of [-1, 1]) {
      for (let k = 1; k <= 3; k++) {
        const px = -length + (k * 2 * length) / 4;
        context.quadraticCurveTo(px - length / 4, sign * length * 0.42, px, sign * length * 0.3);
      }
      context.quadraticCurveTo(length * 0.75, sign * length * 0.3, length, 0);
      if (sign < 0) context.moveTo(-length, 0);
    }
    context.closePath();
    context.fillStyle = color;
    context.fill();
    context.strokeStyle = PANEL_INK;
    context.lineWidth = 2.5;
    context.stroke();
    context.restore();
  };
  const leaves = 18;
  for (let i = 0; i < leaves; i++) {
    const angle = (i / leaves) * Math.PI * 2;
    const r = wreathRadius + (i % 2 === 0 ? -6 : 6);
    leaf(cx + Math.cos(angle) * r, cy + Math.sin(angle) * r, angle + Math.PI / 2 + (i % 2 === 0 ? 0.5 : -0.5), 17, i % 3 === 0 ? PANEL_HOLLY_LIGHT : PANEL_HOLLY);
  }
  // Berry clusters with a highlight glint.
  for (const angle of [-2.4, -0.75, 0.2, 2.9]) {
    for (let k = 0; k < 3; k++) {
      const bx = cx + Math.cos(angle) * wreathRadius + Math.cos(k * 2.1) * 6;
      const by = cy + Math.sin(angle) * wreathRadius + Math.sin(k * 2.1) * 6;
      context.beginPath();
      context.arc(bx, by, 6, 0, Math.PI * 2);
      context.fillStyle = PANEL_BERRY;
      context.fill();
      context.strokeStyle = PANEL_INK;
      context.lineWidth = 2;
      context.stroke();
      context.beginPath();
      context.arc(bx - 2, by - 2, 1.6, 0, Math.PI * 2);
      context.fillStyle = '#ffe9d0';
      context.fill();
    }
  }
  // Red bow at the bottom: two loops and two tails.
  const bowY = cy + wreathRadius;
  for (const side of [-1, 1]) {
    context.beginPath();
    context.moveTo(cx, bowY);
    context.bezierCurveTo(cx + side * 40, bowY - 30, cx + side * 44, bowY + 22, cx, bowY);
    context.fillStyle = PANEL_BERRY;
    context.fill();
    context.strokeStyle = PANEL_INK;
    context.lineWidth = 3;
    context.stroke();
    context.beginPath();
    context.moveTo(cx, bowY);
    context.lineTo(cx + side * 22, bowY + 40);
    context.lineTo(cx + side * 10, bowY + 36);
    context.closePath();
    context.fill();
    context.stroke();
  }
  context.beginPath();
  context.arc(cx, bowY, 8, 0, Math.PI * 2);
  context.fillStyle = PANEL_BERRY;
  context.fill();
  context.stroke();
}

// --- Rudolph -------------------------------------------------------------------

/**
 * Rudolph's bind-pose bounds in source metres (+Z forward), measured with
 * gltf-transform: snout tip z 3.036, rearmost hoof/tail z -1.802, lowest
 * hoof y 0.0097. Measured rather than read from a `Box3` at runtime because a
 * skinned mesh's bounds depend on a skeleton that has not been posed yet.
 */
const RUDOLPH_SOURCE_BOUNDS = { minY: 0.0097, minZ: -1.802, maxZ: 3.036 } as const;

/** Rudolph scale: the 4.84 m source becomes 2.1 m nose-to-tail (2.33 m tall at the antler tips). */
export const RUDOLPH_SCALE = 2.1 / (RUDOLPH_SOURCE_BOUNDS.maxZ - RUDOLPH_SOURCE_BOUNDS.minZ);

/**
 * Map a source-space point (metres, +Z forward) to Rudolph's rig space
 * (-Z forward, centred on his length, hooves on y = 0); see {@link GallopingRudolph}.
 */
function rudolphRigPoint(x: number, y: number, z: number): THREE.Vector3 {
  const centreZ = (RUDOLPH_SOURCE_BOUNDS.minZ + RUDOLPH_SOURCE_BOUNDS.maxZ) / 2;
  return new THREE.Vector3(-x, y - RUDOLPH_SOURCE_BOUNDS.minY, -(z - centreZ)).multiplyScalar(RUDOLPH_SCALE);
}

/**
 * Rudolph landmarks in rig space (bind pose, metres). Source numbers come from
 * the skeleton: `Head_end` (snout) at (-0.06, 3.53, 2.90), `Head` at
 * (-0.03, 3.79, 2.15), front shoulders at (±0.22, 2.11, 1.13).
 */
export const RUDOLPH_LANDMARKS = {
  /** Nose centre, just in front of the snout tip (rides the `Head` bone). */
  noseTip: rudolphRigPoint(-0.05, 3.5, 3.04),
  /** Nose sphere radius (m): oversized and on-style, he is the lead after all. */
  noseRadius: 0.095,
  /** Trace attachment at the right shoulder (negate X for the left); rides the `Torso3` chest bone. */
  traceAnchor: rudolphRigPoint(-0.5, 2.3, 1.0),
  /** Rein attachment (bit) at the muzzle, centre of the pair (rides `Head`). */
  reinCentre: rudolphRigPoint(-0.05, 3.42, 2.72),
  /** Half-spacing of the rein pair across the muzzle (m). */
  reinHalfSpacing: 0.07,
} as const;

/** Cartoon proportions: a bigger head (antlers and nose ride along) reads at chase-camera distance. */
const RUDOLPH_HEAD_SCALE = 1.18;

/** Time (s) in `Gallop_Jump` of the full-stretch leap (forelegs reaching, hind legs trailing): Rudolph's flying pose. */
const RUDOLPH_FLIGHT_POSE_TIME = 0.46;

/** Blend weights and clip phases for one Rudolph pose (see {@link GallopingRudolph.setPose}). */
export interface RudolphPose {
  /** Gallop cycle phase (0..1). */
  gallopPhase: number;
  /** Walk cycle phase (0..1). */
  walkPhase: number;
  /** Idle clip time (s, wraps). */
  idleTime: number;
  /** Clip weights; normalized, so only their ratios matter (all zero = idle). */
  idle: number;
  walk: number;
  gallop: number;
  /** Weight of the airborne leap pose. */
  flight: number;
  /** Head turn toward the bend (rad about his up axis; + = toward the rig's -X, like `rotation.y`). */
  headYaw: number;
}

/**
 * Rudolph as a rigged, animated stag, wrapped for the rig.
 *
 * `object` faces the rig's -Z, centred on his length with hooves on y = 0.
 * The clips are never played on a clock: {@link setPose} samples them at the
 * phases the caller gives (the rig drives the gallop from distance travelled
 * and steps it at 12 fps), blends them, then turns the neck toward the bend.
 * Use {@link attach} to hang the nose, reins and traces on bones so they move
 * with the head and chest.
 */
export class GallopingRudolph {
  /** Rig-facing (-Z forward) container; add it under the actor's gait group. */
  readonly object = new THREE.Group();
  /** Head bone (nose, reins). */
  readonly head: THREE.Bone;
  /** Chest bone (harness traces). */
  readonly chest: THREE.Bone;

  private readonly source: THREE.Object3D;
  private readonly mixer: THREE.AnimationMixer;
  private readonly idleAction: THREE.AnimationAction;
  private readonly walkAction: THREE.AnimationAction;
  private readonly gallopAction: THREE.AnimationAction;
  private readonly flightAction: THREE.AnimationAction;
  /** Root bone and its rest position: the leap clip lifts the body, but the rig owns his height. */
  private readonly body: THREE.Bone;
  private readonly bodyRest: THREE.Vector3;
  /** Neck bone turned toward the bend, and the rig's up axis in its parent's frame. */
  private readonly neck: THREE.Bone;
  private readonly neckYawAxis: THREE.Vector3;

  /**
   * @param source The loaded `rudolph.glb` scene (taken over).
   * @param clips Its animation clips; must include `Gallop`, `Gallop_Jump`, `Walk` and `Idle`.
   */
  constructor(source: THREE.Object3D, clips: readonly THREE.AnimationClip[]) {
    this.source = source;
    this.object.name = 'rudolphModel';
    const bones = new Map<string, THREE.Bone>();
    source.traverse((object) => {
      if (object instanceof THREE.Bone) bones.set(object.name, object);
      if (object instanceof THREE.Mesh) {
        object.castShadow = true;
        object.receiveShadow = true;
        // Always on screen in the chase view, and skinned bounds lag the pose: skip the cull test.
        object.frustumCulled = false;
      }
    });
    const bone = (name: string): THREE.Bone => {
      const found = bones.get(name);
      if (!found) throw new Error(`rudolph.glb is missing bone "${name}"`);
      return found;
    };
    const clip = (name: string): THREE.AnimationClip => {
      const found = clips.find((candidate) => candidate.name === name);
      if (!found) throw new Error(`rudolph.glb is missing clip "${name}"`);
      return found;
    };
    this.head = bone('Head');
    this.chest = bone('Torso3');
    this.body = bone('Body');
    this.bodyRest = this.body.position.clone();
    this.neck = bone('Neck1');

    // π turn (source +Z forward → rig -Z), scale, then centre on his length with hooves on y = 0.
    source.rotation.set(0, Math.PI, 0);
    source.scale.setScalar(RUDOLPH_SCALE);
    const origin = rudolphRigPoint(0, 0, 0);
    source.position.copy(origin);
    this.object.add(source);
    this.object.updateMatrixWorld(true);

    // The rig's up axis expressed in the neck parent's (bind-pose) frame, for the head turn.
    const parentInRig = this.neck.parent ? rotationInRoot(this.neck.parent, this.object, new THREE.Quaternion()) : new THREE.Quaternion();
    this.neckYawAxis = new THREE.Vector3(0, 1, 0).applyQuaternion(parentInRig.invert()).normalize();

    this.mixer = new THREE.AnimationMixer(source);
    const action = (name: string): THREE.AnimationAction => {
      const a = this.mixer.clipAction(clip(name));
      a.play();
      a.timeScale = 0; // sampled at caller-given phases, never advanced by the mixer clock
      return a;
    };
    this.idleAction = action('Idle');
    this.walkAction = action('Walk');
    this.gallopAction = action('Gallop');
    this.flightAction = action('Gallop_Jump');
    this.flightAction.time = RUDOLPH_FLIGHT_POSE_TIME;
    this.setPose({ gallopPhase: 0, walkPhase: 0, idleTime: 0, idle: 1, walk: 0, gallop: 0, flight: 0, headYaw: 0 });
  }

  /**
   * Hang `object` on `bone` at a rig-space point (bind pose) so it rides that bone.
   * Call before the first {@link setPose} moves the skeleton, i.e. straight after construction.
   */
  attach(bone: THREE.Bone, object: THREE.Object3D, rigPosition: THREE.Vector3): void {
    this.object.add(object);
    object.position.copy(rigPosition);
    this.object.updateMatrixWorld(true);
    bone.attach(object);
  }

  /** Sample and blend the clips for `pose` (call at the caller's animation cadence). */
  setPose(pose: RudolphPose): void {
    const total = pose.idle + pose.walk + pose.gallop + pose.flight;
    const norm = total > 1e-6 ? 1 / total : 0;
    this.idleAction.setEffectiveWeight(total > 1e-6 ? pose.idle * norm : 1);
    this.walkAction.setEffectiveWeight(pose.walk * norm);
    this.gallopAction.setEffectiveWeight(pose.gallop * norm);
    this.flightAction.setEffectiveWeight(pose.flight * norm);
    this.idleAction.time = THREE.MathUtils.euclideanModulo(pose.idleTime, this.idleAction.getClip().duration);
    this.walkAction.time = THREE.MathUtils.euclideanModulo(pose.walkPhase, 1) * this.walkAction.getClip().duration;
    this.gallopAction.time = THREE.MathUtils.euclideanModulo(pose.gallopPhase, 1) * this.gallopAction.getClip().duration;
    this.mixer.update(0);
    this.body.position.copy(this.bodyRest);
    this.head.scale.setScalar(RUDOLPH_HEAD_SCALE); // after the clips, in case they key bone scale
    if (pose.headYaw !== 0) this.neck.quaternion.premultiply(scratchQ.setFromAxisAngle(this.neckYawAxis, pose.headYaw));
  }

  /** Release the mixer's cached bindings (geometry/materials are disposed with the scene graph). */
  dispose(): void {
    this.mixer.stopAllAction();
    this.mixer.uncacheRoot(this.source);
  }
}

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
/**
 * Cartoon proportions (character restyle): a bigger head (and so hat and
 * beard) and chunkier mittens read at chase-camera distance, the 1930s way.
 */
const SANTA_HEAD_SCALE = 1.25;
const SANTA_HAND_SCALE = 1.35;
/** Value levels per texture after posterizing: flat cel colour fields instead of the baked photo shading. */
const POSTERIZE_LEVELS = 6;
/** Saturation boost applied while posterizing (1 = unchanged). */
const POSTERIZE_SATURATION = 1.12;

/**
 * Posterize a texture's colour into flat bands (value quantized to
 * {@link POSTERIZE_LEVELS}, hue kept, saturation nudged up), returning a new
 * texture with the same sampling settings. The AI-textured source bakes soft
 * photographic shading into its albedo, which fights the cel lighting.
 * Returns null when the image cannot be read back (e.g. not yet decoded).
 */
function posterizeTexture(texture: THREE.Texture): THREE.Texture | null {
  const image = texture.image as CanvasImageSource & { width: number; height: number };
  if (!image || !image.width || !image.height || typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  context.drawImage(image, 0, 0);
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
  const data = pixels.data;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const max = Math.max(r, g, b);
    if (max === 0) continue;
    const mean = (r + g + b) / 3;
    // Snap the value to a band (rounding up a half step keeps the bands bright), then rescale the pixel.
    const value = Math.min(1, Math.ceil((max / 255) * POSTERIZE_LEVELS - 0.35) / POSTERIZE_LEVELS);
    const gain = (value * 255) / max;
    data[i] = Math.min(255, (mean + (r - mean) * POSTERIZE_SATURATION) * gain);
    data[i + 1] = Math.min(255, (mean + (g - mean) * POSTERIZE_SATURATION) * gain);
    data[i + 2] = Math.min(255, (mean + (b - mean) * POSTERIZE_SATURATION) * gain);
  }
  context.putImageData(pixels, 0, 0);
  const result = new THREE.CanvasTexture(canvas);
  result.colorSpace = texture.colorSpace;
  result.flipY = texture.flipY;
  result.wrapS = texture.wrapS;
  result.wrapT = texture.wrapT;
  result.anisotropy = texture.anisotropy;
  return result;
}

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

    // Cartoon restyle: proportions through the bones (the seated pose only rotates them, so scale sticks),
    // and flat posterized colour.
    bone('Head').scale.setScalar(SANTA_HEAD_SCALE);
    bone('LeftHand').scale.setScalar(SANTA_HAND_SCALE);
    bone('RightHand').scale.setScalar(SANTA_HAND_SCALE);
    source.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
        const map = (material as THREE.MeshStandardMaterial).map;
        if (!map) continue;
        const flat = posterizeTexture(map);
        if (!flat) continue;
        map.dispose();
        (material as THREE.MeshStandardMaterial).map = flat;
        material.needsUpdate = true;
      }
    });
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
