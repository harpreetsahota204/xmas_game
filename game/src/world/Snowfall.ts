import * as THREE from 'three';

/**
 * Falling snow that follows the camera target.
 *
 * A fixed pool of point sprites lives in a box centred on the follow target
 * (the sleigh). Flakes drift down and sway; when they leave the box they wrap
 * around it, which keeps snow around the player anywhere in the district
 * without spawning or destroying anything. Owned by the world layer; the Game
 * class drives it once per frame with the animation delta (0 when reduced
 * motion is requested, which freezes the snowfall for stable screenshots).
 */

/** Half-size of the snow box around the follow target, in metres. */
const BOX_HALF = 70;
/** Vertical extent flakes fall through before wrapping, in metres. */
const FALL_HEIGHT = 55;
/** Base fall speed range in metres per second. */
const FALL_SPEED_MIN = 1.6;
const FALL_SPEED_MAX = 3.4;
/** Horizontal sway amplitude in metres. */
const SWAY_AMPLITUDE = 0.9;

/** Wraps `value` into `[-modulus/2, modulus/2)` around zero. */
function wrapAround(value: number, modulus: number): number {
  return ((value + modulus / 2) % modulus + modulus) % modulus - modulus / 2;
}

export class Snowfall {
  private readonly points: THREE.Points;
  private readonly positions: Float32Array;
  private readonly speeds: Float32Array;
  private readonly phases: Float32Array;
  private readonly group = new THREE.Group();

  /**
   * @param count - Number of snowflakes. 1600 reads well at chase-camera
   *   distance for one draw call; raise for heavier weather.
   * @param random - Seeded random source from the Game's RNG. Even though
   *   snow is ambience, it is placed through the seeded generator so the
   *   seed() test hook keeps screenshot baselines reproducible.
   */
  constructor(count = 1600, random: () => number = Math.random) {
    this.positions = new Float32Array(count * 3);
    this.speeds = new Float32Array(count);
    this.phases = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      this.positions[i * 3] = (random() - 0.5) * BOX_HALF * 2;
      this.positions[i * 3 + 1] = random() * FALL_HEIGHT;
      this.positions[i * 3 + 2] = (random() - 0.5) * BOX_HALF * 2;
      this.speeds[i] = FALL_SPEED_MIN + random() * (FALL_SPEED_MAX - FALL_SPEED_MIN);
      this.phases[i] = random() * Math.PI * 2;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(this.positions, 3));

    const material = new THREE.PointsMaterial({
      color: 0xffffff,
      size: 0.32,
      transparent: true,
      opacity: 0.8,
      depthWrite: false,
      sizeAttenuation: true,
    });

    this.points = new THREE.Points(geometry, material);
    this.points.frustumCulled = false; // the box follows the player, not the frustum
    this.group.add(this.points);
  }

  /** Scene-graph root to add to the scene. */
  get object(): THREE.Object3D {
    return this.group;
  }

  /**
   * Advances the snowfield by one frame.
   *
   * @param deltaSeconds - Animation delta (0 freezes the snowfall).
   * @param followTarget - World position the snow box stays centred on.
   * @param elapsedSeconds - Total elapsed time, drives the sway phase.
   */
  update(deltaSeconds: number, followTarget: THREE.Vector3, elapsedSeconds: number): void {
    const { x: tx, z: tz } = followTarget;
    const boxSpan = BOX_HALF * 2;

    for (let i = 0; i < this.speeds.length; i++) {
      const i3 = i * 3;
      // Fall, then wrap vertically back to the top of the box.
      let y = this.positions[i3 + 1] - this.speeds[i] * deltaSeconds;
      if (y < 0) y += FALL_HEIGHT;
      this.positions[i3 + 1] = y;

      // Sway horizontally with per-flake phase, and wrap both horizontal axes
      // into the box around the follow target so the field travels with us.
      const sway = Math.sin(elapsedSeconds * 0.9 + this.phases[i]) * SWAY_AMPLITUDE;
      this.positions[i3] = tx + wrapAround(this.positions[i3] + sway - tx, boxSpan);
      this.positions[i3 + 2] = tz + wrapAround(this.positions[i3 + 2] - tz, boxSpan);
    }

    this.points.geometry.attributes.position.needsUpdate = true;
  }

  /** Frees GPU resources. */
  dispose(): void {
    this.points.geometry.dispose();
    (this.points.material as THREE.PointsMaterial).dispose();
  }
}
