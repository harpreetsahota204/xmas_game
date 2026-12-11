import * as THREE from 'three';
import type { BadSantaChase } from '../game/BadSantaChase';
import { getToonGradient } from '../render/ToonMaterials';
import type { PropModel, RiderModel } from './PropKit';
import { riderSeatFrames } from './YetiRiders';

/**
 * Draws Bad Santa (see {@link BadSantaChase}) and his snowballs: the workshop Santa baked
 * astride a snowmobile exactly like the yeti riders, his suit sooted to a
 * dark crimson/charcoal, plus a pair of glowing red eyes so he reads as
 * trouble at night. One instance: plain Meshes sharing the kit's geometry,
 * hidden whenever no chase is on. Allocation-free per frame.
 *
 * Role cues that keep him apart from the friendly yeti riders on the same
 * sled model: his sled is repainted in a blood-red livery (the yetis
 * keep the sky-blue paint), a hot amber-red headlamp throws a noir
 * searchlight cone ahead of him (where he points is where he is coming),
 * and his snowballs trail a powder streak so a throw reads in flight.
 */

/** Santa's scale on the sled: a stout 1.9 m Santa (model 1.78 m tall). */
const SANTA_SCALE = 1.07;
/**
 * Soot: multiplies the suit texture toward a deeper crimson, the white fur
 * toward ash. Light enough that the suit still reads red at night
 * (playtest: 0.72/0.42/0.44 made him a black shape).
 */
const SOOT_TINT = new THREE.Color(0.9, 0.62, 0.64);
/** Self-light (emissive share of his own suit texture) so he reads between lamp pools, like the nutcrackers. */
const BAD_SANTA_SELF_LIGHT = 0.3;
/**
 * Eyes: glow colour and radius (m, model frame). They sit on the face
 * surface found from the baked mesh: at EYE_HEIGHT of the way from the neck
 * to the hat's tip, EYE_APART either side of the centre line.
 */
// HDR (linear, over the bloom threshold): the eyes are the one part of him that glints in the dark.
const EYE_COLOR = new THREE.Color(2.6, 0.18, 0.06);
const EYE_RADIUS = 0.03;
const EYE_HEIGHT = 0.36;
const EYE_APART = 0.045;
/** Snowballs: radius (m), lumpiness (icosphere detail) and colour (cool white, so they read against warm lamplight). */
const SNOWBALL_RADIUS = 0.26;
const SNOWBALL_DETAIL = 1;
const SNOWBALL_COLOR = 0xeef4ff;
/** Snowball streak: length (m) at full speed, base radius (m), opacity. */
const STREAK_LENGTH = 2.2;
const STREAK_RADIUS = 0.22;
const STREAK_OPACITY = 0.55;
/**
 * Livery (linear RGB) replacing the sled's sky-blue paint: a deep blood
 * red, darker than Santa's own sleigh but readable away from the lamps
 * (playtest: near-black oxblood read as a hole in the street). Paint is told from glass and chrome by how
 * much bluer than red it is (paint ≈ 0.52, window glass ≈ 0.33, chrome ≈ 0.09).
 */
const LIVERY = new THREE.Color(0.4, 0.025, 0.03);
const PAINT_BLUE_MIN = 0.4;
const PAINT_BLUE_FULL = 0.48;
/**
 * Headlamp lens (HDR: only its hot core blooms), its height as a share of
 * the sled's height, its radius (m), and the chrome bezel ring around it.
 */
const HEADLAMP_COLOR = new THREE.Color(1.7, 0.72, 0.28);
const HEADLAMP_HEIGHT = 0.38;
const HEADLAMP_RADIUS = 0.07;
const BEZEL_TUBE = 0.022;
const BEZEL_COLOR = 0x8d949c;
/**
 * Searchlight cone: reach (m), radius at the far end (m), downward tilt
 * (rad) and peak brightness (additive, linear). Narrow and nearly level, so
 * most of it stands above the road and reads side-on as a beam.
 */
const BEAM_LENGTH = 12;
const BEAM_RADIUS = 1.5;
const BEAM_TILT = 0.03;
const BEAM_COLOR = new THREE.Color(1.1, 0.42, 0.16);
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
  /** Powder streaks, one per snowball, aimed back along its flight each frame. */
  private readonly streakGeometry = new THREE.ConeGeometry(STREAK_RADIUS, 1, 10, 1, true).translate(0, -0.5, 0).rotateX(-Math.PI / 2);
  private readonly streakMaterial = new THREE.MeshBasicMaterial({ color: SNOWBALL_COLOR, transparent: true, opacity: STREAK_OPACITY, depthWrite: false });
  private readonly streakMeshes: THREE.Mesh[] = [];
  /** Each snowball's position last frame (x, y, z), for its streak direction. */
  private readonly lastBallPositions: Float32Array;
  /** Livery materials, headlamp lens and searchlight cone (owned here). */
  private readonly owned: { dispose(): void }[] = [];
  /** Meshes the ink pass must skip (the additive beam and streaks; see CartoonNoirPipeline.setEdgeExcluded). */
  readonly inkExcluded: THREE.Object3D[] = [];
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
      const streak = new THREE.Mesh(this.streakGeometry, this.streakMaterial);
      streak.name = 'bad-santa-snowball-streak';
      streak.visible = false;
      this.snowballs.add(streak);
      this.streakMeshes.push(streak);
      this.inkExcluded.push(streak);
    }
    this.lastBallPositions = new Float32Array(maxSnowballs * 3);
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
    bodyMaterial.emissiveMap = bodyMaterial.map;
    bodyMaterial.emissive.copy(SOOT_TINT).multiplyScalar(BAD_SANTA_SELF_LIGHT);
    const body = new THREE.Mesh(santa.body.geometry, bodyMaterial);
    body.name = 'bad-santa-body';
    body.receiveShadow = true;
    place(body, riderFrame, true);
    for (const part of sled.parts) {
      const material = part.kind === 'glow' ? part.material : this.livery(part.material);
      const mesh = new THREE.Mesh(part.geometry, material);
      mesh.name = `bad-santa-sled-${part.kind}`;
      mesh.receiveShadow = part.kind !== 'glow';
      place(mesh, sledFrame, false);
    }
    this.buildHeadlamp(sled, sledFrame, place);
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
      const streak = this.streakMeshes[index];
      if (!mesh || !streak) return;
      const i3 = index * 3;
      const last = this.lastBallPositions;
      // A streak needs a previous position from this same throw: hidden on a ball's first frame.
      streak.visible = ball.active && mesh.visible && delta > 0;
      mesh.visible = ball.active;
      if (!ball.active) return;
      // Height is above the ground; the streets sit at y = 0.
      mesh.position.set(ball.x, ball.y, ball.z);
      if (streak.visible) {
        const dx = ball.x - last[i3];
        const dy = ball.y - last[i3 + 1];
        const dz = ball.z - last[i3 + 2];
        const speed = Math.hypot(dx, dy, dz) / delta;
        streak.position.copy(mesh.position);
        // Unit cone runs from its base at the ball back along -Z: aim +Z along the motion, stretch with speed.
        streak.lookAt(ball.x + dx, ball.y + dy, ball.z + dz);
        streak.scale.set(1, 1, Math.min(1, speed / 28) * STREAK_LENGTH);
      }
      last[i3] = ball.x;
      last[i3 + 1] = ball.y;
      last[i3 + 2] = ball.z;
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

  /** Frees the eyes, snowballs, livery and headlamp (the body and sled geometry belong to the kit owner). */
  dispose(): void {
    this.eyeGeometry.dispose();
    this.eyeMaterial.dispose();
    this.snowballGeometry.dispose();
    this.snowballMaterial.dispose();
    this.streakGeometry.dispose();
    this.streakMaterial.dispose();
    for (const item of this.owned) item.dispose();
  }

  /**
   * A toon copy of a sled material whose sky-blue paint is swapped for the
   * blood-red livery (texture and vertex colours alike); everything else
   * (chrome, rubber, decals, glass) keeps its colour.
   */
  private livery(source: THREE.Material): THREE.Material {
    if (!(source instanceof THREE.MeshStandardMaterial || source instanceof THREE.MeshToonMaterial)) return source;
    const material = new THREE.MeshToonMaterial({
      color: source.color,
      map: source.map,
      vertexColors: source.vertexColors,
      gradientMap: getToonGradient(),
    });
    material.onBeforeCompile = (shader) => {
      shader.uniforms.uLivery = { value: LIVERY };
      shader.fragmentShader = shader.fragmentShader
        .replace('void main() {', 'uniform vec3 uLivery;\nvoid main() {')
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
  float paint = smoothstep(${PAINT_BLUE_MIN.toFixed(2)}, ${PAINT_BLUE_FULL.toFixed(2)}, diffuseColor.b - diffuseColor.r);
  // Keep the paint's own light and dark (panel shading, decals) on the new colour.
  float paintShade = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
  diffuseColor.rgb = mix(diffuseColor.rgb, uLivery * (0.6 + paintShade), paint);`,
        );
    };
    material.customProgramCacheKey = () => 'bad-santa-livery';
    this.owned.push(material);
    return material;
  }

  /**
   * The headlamp: a hot lens on the sled's nose and an additive searchlight
   * cone from it, tilted a little down the road. The cone fades along its
   * length and toward its rim (view-angle falloff), so it reads as a beam
   * through falling snow, not a solid cone.
   */
  private buildHeadlamp(
    sled: PropModel,
    sledFrame: THREE.Matrix4,
    place: (mesh: THREE.Mesh, local: THREE.Matrix4, castShadow: boolean) => void,
  ): void {
    const nose = cowlFront(sled, sled.size.y * HEADLAMP_HEIGHT).applyMatrix4(sledFrame);
    const lensGeometry = new THREE.CircleGeometry(HEADLAMP_RADIUS, 16);
    const lensMaterial = new THREE.MeshBasicMaterial({ color: HEADLAMP_COLOR });
    const lens = new THREE.Mesh(lensGeometry, lensMaterial);
    lens.name = 'bad-santa-headlamp';
    place(lens, new THREE.Matrix4().makeTranslation(nose.x, nose.y, nose.z + 0.02), false);
    const bezelGeometry = new THREE.TorusGeometry(HEADLAMP_RADIUS + BEZEL_TUBE * 0.5, BEZEL_TUBE, 6, 18);
    const bezelMaterial = new THREE.MeshToonMaterial({ color: BEZEL_COLOR, gradientMap: getToonGradient() });
    const bezel = new THREE.Mesh(bezelGeometry, bezelMaterial);
    bezel.name = 'bad-santa-headlamp-bezel';
    place(bezel, new THREE.Matrix4().makeTranslation(nose.x, nose.y, nose.z + 0.02), false);
    this.owned.push(bezelGeometry, bezelMaterial);

    // Cone apex at the lamp, opening along +Z (forward in the rider frame); vUv.y runs 1 at the apex to 0 at the mouth.
    const beamGeometry = new THREE.ConeGeometry(BEAM_RADIUS, BEAM_LENGTH, 24, 1, true)
      .translate(0, -BEAM_LENGTH / 2, 0)
      .rotateX(-Math.PI / 2 + BEAM_TILT);
    const beamMaterial = new THREE.ShaderMaterial({
      uniforms: { uColor: { value: BEAM_COLOR } },
      vertexShader: /* glsl */ `
        varying float vAlong;
        varying float vFacing;
        void main() {
          vAlong = uv.y;
          vec4 viewPosition = modelViewMatrix * vec4(position, 1.0);
          vec3 viewNormal = normalize(normalMatrix * normal);
          vFacing = abs(dot(viewNormal, normalize(-viewPosition.xyz)));
          gl_Position = projectionMatrix * viewPosition;
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        varying float vAlong;
        varying float vFacing;
        void main() {
          // Bright near the lamp, gone by the mouth; soft at the silhouette, fullest through the core.
          float along = vAlong * vAlong;
          float core = smoothstep(0.0, 0.7, vFacing);
          gl_FragColor = vec4(uColor * along * core, 1.0);
        }`,
      blending: THREE.AdditiveBlending,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const beam = new THREE.Mesh(beamGeometry, beamMaterial);
    beam.name = 'bad-santa-beam';
    beam.renderOrder = 3; // after the opaque street and the lamp pools
    place(beam, new THREE.Matrix4().makeTranslation(nose.x, nose.y, nose.z + 0.05), false);
    this.inkExcluded.push(beam);
    this.owned.push(lensGeometry, lensMaterial, beamGeometry, beamMaterial);
  }
}

/**
 * The front of the sled's cowl on its centre line at height `y` (normalized
 * sled frame): the foremost vertex of the non-glow parts within a few cm of
 * that height. The bounding box front is the ski tips, well ahead of the
 * cowl, so the lamp is found on the mesh instead. Load-time only.
 */
function cowlFront(sled: PropModel, y: number): THREE.Vector3 {
  let front = -Infinity;
  for (const part of sled.parts) {
    if (part.kind === 'glow') continue;
    const position = part.geometry.getAttribute('position');
    for (let i = 0; i < position.count; i++) {
      if (Math.abs(position.getY(i) - y) < 0.05 && Math.abs(position.getX(i)) < 0.08) front = Math.max(front, position.getZ(i));
    }
  }
  // No vertex in the band (a different sled model): fall back to the bounding box front.
  return new THREE.Vector3(0, y, Number.isFinite(front) ? front : sled.size.z * 0.5);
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
