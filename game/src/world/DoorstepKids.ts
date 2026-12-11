import * as THREE from 'three';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { DEFAULT_DELIVERY_ROUTE_TUNING, type DeliveryHouse } from './DeliveryRoute';
import type { RiggedModel } from './PropKit';

/**
 * A kid in a snowsuit waiting on the doorstep of each house on the current
 * delivery list (`kid.glb`: rigged, `walk` + `run` clips, 1.22 m, faces +Z,
 * feet at y = 0, clips in place).
 *
 * - **Waiting**: a held mid-stride frame of the walk with a slow look-around
 *   sway and an impatient bounce now and then.
 * - **Delivered right**: a short celebration (run a few metres out toward
 *   the street, turn, run back, two hops), then **happy**: little hops.
 * - **Delivered wrong** (coal for a nice kid, a gift for a naughty one):
 *   **sad**: stands still, head down.
 *
 * Cost control: every kid is cloned at load (one per delivery slot); only
 * kids within {@link DoorstepKidsOptions.viewDistance} of the sleigh draw
 * and animate (usually one or two). Kids are scenery: no collider, not
 * breakable. Allocation-free per frame.
 */

/** Tunables (defaults below). */
export interface DoorstepKidsOptions {
  /** Kids drawn at most (one per delivery house; extras stay hidden). */
  count: number;
  /** Sleigh distance (m) beyond which a kid hides and its mixer pauses. */
  viewDistance: number;
}

/** One slot per house on DeliveryRoute's default list; a 1.2 m kid is a few pixels past 150 m. */
export const DEFAULT_DOORSTEP_KIDS_OPTIONS: DoorstepKidsOptions = { count: DEFAULT_DELIVERY_ROUTE_TUNING.count, viewDistance: 150 };

/** Rest-pose bounding sphere padding for frustum culling (limbs swing out when running and hopping). */
const BOUNDS_PAD = 1.6;

/** Sideways offset (m) from the doorstep target, so the kid stands beside the door, not in the landing spot. */
const SIDE_OFFSET = 1.1;
/** Walk-clip time (s) held while waiting: mid-stride, weight on both feet. */
const WAIT_POSE_TIME = 0.25;
/** Waiting sway: yaw amplitude (rad) and angular speed (rad/s). */
const WAIT_SWAY = 0.35;
const WAIT_SWAY_SPEED = 0.9;
/** Impatient bounce while waiting: period (s), height (m). */
const WAIT_BOUNCE_PERIOD = 3.2;
const WAIT_BOUNCE_HEIGHT = 0.12;
/** Celebration: run out (s), back (s), hops (s); run distance (m) toward the street; hop height (m). */
const RUN_OUT_SECONDS = 0.9;
const RUN_BACK_SECONDS = 0.9;
const HOP_SECONDS = 0.8;
const RUN_DISTANCE = 2.6;
const CELEBRATE_HOP = 0.35;
/** Happy afterwards: hop period (s) and height (m). */
const HAPPY_HOP_PERIOD = 1.4;
const HAPPY_HOP = 0.18;
/** Sad: forward lean (rad). */
const SAD_LEAN = 0.22;

type KidState = 'waiting' | 'celebrating' | 'happy' | 'sad';

interface Kid {
  root: THREE.Group;
  mixer: THREE.AnimationMixer;
  walk: THREE.AnimationAction | null;
  run: THREE.AnimationAction | null;
  house: DeliveryHouse | null;
  state: KidState;
  /** Seconds in the current state. */
  time: number;
  /** Doorstep spot and street-facing yaw. */
  x: number;
  z: number;
  yaw: number;
  /** Per-kid phase so neighbours don't sway in sync. */
  phase: number;
}

export class DoorstepKids {
  /** Root to add to the scene. */
  readonly group = new THREE.Group();
  private readonly kids: Kid[] = [];
  private lastX = 0;
  private lastZ = 0;

  /**
   * @param model - Loaded rigged kid; the first kid uses its scene, the rest clone it.
   * @param options - Slot count and view distance.
   */
  constructor(model: RiggedModel, private readonly options: DoorstepKidsOptions = DEFAULT_DOORSTEP_KIDS_OPTIONS) {
    this.group.name = 'DoorstepKids';
    const walkClip = model.animations.find((clip) => clip.name === 'walk') ?? null;
    const runClip = model.animations.find((clip) => clip.name === 'run') ?? null;
    for (let i = 0; i < options.count; i++) {
      const scene = i === 0 ? model.scene : cloneSkinned(model.scene);
      scene.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          child.castShadow = true;
          child.receiveShadow = true;
          // Frustum-culled (a kid behind the camera costs nothing) on padded
          // rest-pose bounds: hops and the run-out swing limbs past them.
          if (child instanceof THREE.SkinnedMesh) {
            child.computeBoundingSphere();
            child.boundingSphere.radius *= BOUNDS_PAD;
          }
        }
      });
      const root = new THREE.Group();
      root.name = 'DoorstepKid';
      root.rotation.order = 'YXZ'; // yaw first, then the sad forward lean
      root.add(scene);
      root.visible = false;
      this.group.add(root);
      const mixer = new THREE.AnimationMixer(scene);
      const walk = walkClip ? mixer.clipAction(walkClip) : null;
      const run = runClip ? mixer.clipAction(runClip) : null;
      this.kids.push({ root, mixer, walk, run, house: null, state: 'waiting', time: 0, x: 0, z: 0, yaw: 0, phase: i * 1.7 });
    }
  }

  /**
   * Puts a kid on the doorstep of each house of a new route (houses
   * without a cottage lot, i.e. no known front, get none).
   */
  setRoute(houses: readonly DeliveryHouse[]): void {
    let slot = 0;
    for (const house of houses) {
      if (slot >= this.kids.length) break;
      if (!house.lot) continue;
      const kid = this.kids[slot++];
      const yaw = house.lot.yaw;
      // Doorstep target, shifted along the wall (local +X) beside the door.
      kid.x = house.target.x + Math.cos(yaw) * SIDE_OFFSET;
      kid.z = house.target.z - Math.sin(yaw) * SIDE_OFFSET;
      kid.yaw = yaw;
      kid.house = house;
      this.enter(kid, 'waiting');
    }
    for (; slot < this.kids.length; slot++) {
      this.kids[slot].house = null;
      this.kids[slot].root.visible = false;
    }
  }

  /** The kid at `house` reacts to a delivery: celebrates a right one, sulks at a wrong one. */
  react(house: DeliveryHouse, correct: boolean): void {
    for (const kid of this.kids) {
      if (kid.house === house) this.enter(kid, correct ? 'celebrating' : 'sad');
    }
  }

  /**
   * Animates the kids near the sleigh; hides the rest.
   *
   * @param delta - Frame time (s); 0 freezes poses (paused / reduced motion).
   * @param viewerX - Sleigh position x (m).
   * @param viewerZ - Sleigh position z (m).
   */
  update(delta: number, viewerX: number, viewerZ: number): void {
    this.lastX = viewerX;
    this.lastZ = viewerZ;
    const reach2 = this.options.viewDistance * this.options.viewDistance;
    for (const kid of this.kids) {
      if (!kid.house) continue;
      const dx = kid.x - viewerX;
      const dz = kid.z - viewerZ;
      const near = dx * dx + dz * dz < reach2;
      kid.root.visible = near;
      kid.time += delta;
      if (!near) continue;
      this.pose(kid, delta);
    }
  }

  /** Kids currently shown (QA/diagnostics). */
  get visibleCount(): number {
    let count = 0;
    for (const kid of this.kids) if (kid.root.visible) count++;
    return count;
  }

  /** World positions of the placed kids (QA: framing captures). */
  positions(): { x: number; z: number; yaw: number; state: KidState }[] {
    return this.kids.filter((kid) => kid.house).map((kid) => ({ x: kid.x, z: kid.z, yaw: kid.yaw, state: kid.state }));
  }

  /** Stops the animations; geometry and materials are freed with the scene graph. */
  dispose(): void {
    for (const kid of this.kids) {
      kid.mixer.stopAllAction();
      kid.mixer.uncacheRoot(kid.mixer.getRoot());
    }
  }

  /** Switches a kid to `state`: restarts its clock, sets up the walk/run clips and puts it back on the doorstep. */
  private enter(kid: Kid, state: KidState): void {
    kid.state = state;
    kid.time = 0;
    const running = state === 'celebrating';
    if (kid.walk) {
      kid.walk.enabled = !running;
      kid.walk.play();
      kid.walk.paused = true; // held mid-stride frame; pose() moves the root around it
      kid.walk.time = WAIT_POSE_TIME;
    }
    if (kid.run) {
      kid.run.enabled = running;
      if (running) kid.run.reset().play();
      else kid.run.stop();
    }
    kid.root.rotation.set(0, kid.yaw, 0);
    kid.root.position.set(kid.x, 0, kid.z);
    kid.root.visible = Math.hypot(kid.x - this.lastX, kid.z - this.lastZ) < this.options.viewDistance;
    kid.mixer.update(0);
  }

  /** Moves a visible kid's root for its current state and advances its mixer. */
  private pose(kid: Kid, delta: number): void {
    const t = kid.time;
    const root = kid.root;
    const fx = Math.sin(kid.yaw);
    const fz = Math.cos(kid.yaw);
    switch (kid.state) {
      case 'waiting': {
        // Look up and down the street; bounce on the toes every few seconds.
        root.rotation.set(0, kid.yaw + WAIT_SWAY * Math.sin(t * WAIT_SWAY_SPEED + kid.phase), 0);
        const beat = ((t + kid.phase) % WAIT_BOUNCE_PERIOD) / 0.35;
        root.position.set(kid.x, beat < 1 ? WAIT_BOUNCE_HEIGHT * Math.sin(Math.PI * beat) : 0, kid.z);
        break;
      }
      case 'celebrating': {
        let out = 0;
        let facing = kid.yaw;
        let hop = 0;
        if (t < RUN_OUT_SECONDS) {
          out = RUN_DISTANCE * smooth(t / RUN_OUT_SECONDS);
        } else if (t < RUN_OUT_SECONDS + RUN_BACK_SECONDS) {
          out = RUN_DISTANCE * (1 - smooth((t - RUN_OUT_SECONDS) / RUN_BACK_SECONDS));
          facing = kid.yaw + Math.PI;
        } else if (t < RUN_OUT_SECONDS + RUN_BACK_SECONDS + HOP_SECONDS) {
          // Two hops facing the street.
          const h = (t - RUN_OUT_SECONDS - RUN_BACK_SECONDS) / HOP_SECONDS;
          hop = CELEBRATE_HOP * Math.abs(Math.sin(Math.PI * 2 * h));
          if (kid.run?.enabled) {
            kid.run.stop();
            kid.run.enabled = false;
            if (kid.walk) kid.walk.enabled = true;
          }
        } else {
          this.enter(kid, 'happy');
          return;
        }
        root.position.set(kid.x + fx * out, hop, kid.z + fz * out);
        root.rotation.set(0, facing, 0);
        break;
      }
      case 'happy': {
        const cycle = ((t + kid.phase) % HAPPY_HOP_PERIOD) / HAPPY_HOP_PERIOD;
        root.position.set(kid.x, cycle < 0.3 ? HAPPY_HOP * Math.sin((Math.PI * cycle) / 0.3) : 0, kid.z);
        root.rotation.set(0, kid.yaw + 0.15 * Math.sin(t * 2.4 + kid.phase), 0);
        break;
      }
      case 'sad':
        root.position.set(kid.x, 0, kid.z);
        root.rotation.set(SAD_LEAN * Math.min(1, t * 2), kid.yaw, 0);
        break;
    }
    kid.mixer.update(delta);
  }
}

/** Smoothstep on [0, 1]. */
function smooth(t: number): number {
  const c = Math.min(1, Math.max(0, t));
  return c * c * (3 - 2 * c);
}
