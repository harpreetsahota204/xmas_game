import * as THREE from 'three';
import type { BadSantaChase } from '../game/BadSantaChase';
import type { PropModel, RiderModel } from './PropKit';
import { riderSeatFrames } from './YetiRiders';

/**
 * Draws Bad Santa (see {@link BadSantaChase}) and his snowballs: the workshop Santa baked
 * astride a snowmobile exactly like the yeti riders, his suit sooted to a
 * dark crimson/charcoal, plus a pair of glowing red eyes so he reads as
 * trouble at night. One instance: plain Meshes sharing the kit's geometry,
 * hidden whenever no chase is on. Allocation-free per frame.
 */

/** Santa's scale on the sled: a stout 1.9 m Santa (model 1.78 m tall). */
const SANTA_SCALE = 1.07;
/** Soot: multiplies the suit texture toward dark crimson, the white fur toward ash grey. */
const SOOT_TINT = new THREE.Color(0.72, 0.42, 0.44);
/**
 * Eyes: glow colour and radius (m, model frame). They sit on the face
 * surface found from the baked mesh: at EYE_HEIGHT of the way from the neck
 * to the hat's tip, EYE_APART either side of the centre line.
 */
const EYE_COLOR = 0xff2a12;
const EYE_RADIUS = 0.028;
const EYE_HEIGHT = 0.36;
const EYE_APART = 0.045;
/** Snowballs: radius (m), lumpiness (icosphere detail) and colour (cool white, so they read against warm lamplight). */
const SNOWBALL_RADIUS = 0.26;
const SNOWBALL_DETAIL = 1;
const SNOWBALL_COLOR = 0xeef4ff;
/** Ride bob height (m) and rate (Hz), lean per rad/s of yaw rate and its clamp (rad). */
const BOB_HEIGHT = 0.05;
const BOB_HZ = 3.4;
const LEAN_PER_YAW_RATE = 0.2;
const MAX_LEAN = 0.32;

export class BadSantaRig {
  readonly group = new THREE.Group();
  /** His snowballs in flight (world space; add to the scene beside `group`). */
  readonly snowballs = new THREE.Group();
  /** The eyes and snowballs are the only geometry/materials this rig creates (and frees). */
  private readonly eyeGeometry = new THREE.SphereGeometry(EYE_RADIUS, 8, 6);
  private readonly eyeMaterial = new THREE.MeshBasicMaterial({ color: EYE_COLOR });
  private readonly snowballGeometry = new THREE.IcosahedronGeometry(SNOWBALL_RADIUS, SNOWBALL_DETAIL);
  private readonly snowballMaterial = new THREE.MeshStandardMaterial({ color: SNOWBALL_COLOR, roughness: 1 });
  private readonly snowballMeshes: THREE.Mesh[] = [];
  private clock = 0;
  private lean = 0;

  /**
   * @param santa - The baked workshop Santa (sooted here).
   * @param sled - The snowmobile prop.
   * @param maxSnowballs - Size of the chase's snowball pool.
   */
  constructor(santa: RiderModel, sled: PropModel, maxSnowballs: number) {
    this.group.name = 'BadSanta';
    this.snowballs.name = 'BadSantaSnowballs';
    for (let i = 0; i < maxSnowballs; i++) {
      const ball = new THREE.Mesh(this.snowballGeometry, this.snowballMaterial);
      ball.name = 'bad-santa-snowball';
      ball.visible = false;
      ball.castShadow = true;
      this.snowballs.add(ball);
      this.snowballMeshes.push(ball);
    }
    this.group.rotation.order = 'YXZ';
    this.group.visible = false;
    const { sledFrame, riderFrame } = riderSeatFrames(santa, sled, SANTA_SCALE);
    const place = (mesh: THREE.Mesh, local: THREE.Matrix4, castShadow: boolean): void => {
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(local);
      mesh.castShadow = castShadow;
      mesh.frustumCulled = false; // one moving instance; the group is hidden when idle
      this.group.add(mesh);
    };
    // The baked body owns its material (bakeRider copies it), so the soot tint stays on Bad Santa.
    const bodyMaterial = santa.body.material as THREE.MeshStandardMaterial;
    bodyMaterial.color.copy(SOOT_TINT);
    bodyMaterial.roughness = 1;
    const body = new THREE.Mesh(santa.body.geometry, bodyMaterial);
    body.name = 'bad-santa-body';
    body.receiveShadow = true;
    place(body, riderFrame, true);
    for (const part of sled.parts) {
      const mesh = new THREE.Mesh(part.geometry, part.material);
      mesh.name = `bad-santa-sled-${part.kind}`;
      mesh.receiveShadow = part.kind !== 'glow';
      place(mesh, sledFrame, false);
    }
    // Eyes: two tiny unlit red spheres just in front of the face.
    for (const side of [-1, 1]) {
      const eye = new THREE.Mesh(this.eyeGeometry, this.eyeMaterial);
      eye.name = 'bad-santa-eye';
      const at = faceSurface(santa, side * EYE_APART).applyMatrix4(riderFrame);
      place(eye, new THREE.Matrix4().makeTranslation(at.x, at.y, at.z), false);
    }
  }

  /**
   * Follows the chase: hidden while idle, else on the snowmobile's ground
   * spot with a ride bob and a lean into turns.
   *
   * @param chase - The chase state.
   * @param delta - Frame time (s); 0 freezes the bob (reduced motion).
   */
  update(chase: BadSantaChase, delta: number): void {
    chase.balls.forEach((ball, index) => {
      const mesh = this.snowballMeshes[index];
      if (!mesh) return;
      mesh.visible = ball.active;
      // Height is above the ground; the streets sit at y = 0.
      if (ball.active) mesh.position.set(ball.x, ball.y, ball.z);
    });
    this.group.visible = chase.active;
    if (!chase.active) {
      this.lean = 0;
      return;
    }
    this.clock += delta;
    const speedShare = Math.min(1, chase.speed / 8);
    const lean = THREE.MathUtils.clamp(-chase.yawRate * LEAN_PER_YAW_RATE * speedShare, -MAX_LEAN, MAX_LEAN);
    this.lean += (lean - this.lean) * (1 - Math.exp(-6 * delta));
    const bob = BOB_HEIGHT * Math.sin(this.clock * BOB_HZ * Math.PI * 2) * speedShare;
    this.group.position.set(chase.x, Math.max(0, bob), chase.z);
    this.group.rotation.set(0, chase.yaw, this.lean);
  }

  /** Frees the eyes and snowballs (the body and sled belong to the kit owner). */
  dispose(): void {
    this.eyeGeometry.dispose();
    this.eyeMaterial.dispose();
    this.snowballGeometry.dispose();
    this.snowballMaterial.dispose();
  }
}

/**
 * A point on the front of the baked rider's face (model frame): EYE_HEIGHT of
 * the way from the neck to the top of the head, `offsetX` m off the centre
 * line, on the foremost vertex there (+Z is forward). Load-time only.
 */
function faceSurface(rider: RiderModel, offsetX: number): THREE.Vector3 {
  const position = rider.body.geometry.getAttribute('position');
  const neck = rider.neck;
  let top = neck.y;
  for (let i = 0; i < position.count; i++) {
    if (Math.abs(position.getX(i) - neck.x) < 0.2 && Math.abs(position.getZ(i) - neck.z) < 0.3) top = Math.max(top, position.getY(i));
  }
  const y = neck.y + (top - neck.y) * EYE_HEIGHT;
  const x = neck.x + offsetX;
  let front = neck.z;
  for (let i = 0; i < position.count; i++) {
    if (Math.abs(position.getY(i) - y) < 0.04 && Math.abs(position.getX(i) - x) < 0.03) front = Math.max(front, position.getZ(i));
  }
  return new THREE.Vector3(x, y, front + EYE_RADIUS * 0.4);
}
