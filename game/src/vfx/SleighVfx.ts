import * as THREE from 'three';
import { getToonGradient } from '../render/ToonMaterials';
import { createSeededRandom } from '../utils/random';

/**
 * Gameplay VFX for the sleigh, authored for the 1930s cartoon-noir look
 * (threejs-aaa-vfx-builder brief):
 *
 * | Effect | Topology | Palette (rim / body / hot) | Beats |
 * |---|---|---|---|
 * | Runner spray | low arcing clumps kicked out behind both runners | blue shadow / snow white / — | continuous, ∝ speed × slide |
 * | Landing puff | flat radial ring of clumps + 3 billowing cloud balls | — | impact punch (0.05 s) → billow → settle |
 * | Wall burst | cone of clumps along the wall normal | — | punch → fall |
 * | Throw release | small comic starburst at Santa's hand + a ring of stars (gift) or embers (coal) | gold / cream, soot / ember | anticipation flash (0.18 s) |
 * | Throw in flight | gold motes behind a gift, dim sparks behind coal | gold / ember | sustained trail, so the arc reads |
 * | Gift delivered | comic starburst + ground shock ring + curled-ribbon / confetti fountain + rising stars, then falling glitter | ribbon red / holly green / gold | pop (0.3 s) → fountain → glitter settles (2.5 s) |
 * | Coal delivered | sooty starburst with ember core + soot shock ring + squat soot column + embers | soot / charcoal / ember | thump → rise → embers fall |
 * | Wrong delivery | small grey deflating poof | grey | poof → sag |
 * | Glide | gold star motes shed behind the sleigh | gold | sustained while gliding |
 *
 * Everything is a cel-shaded mesh (MeshToonMaterial with the shared 3-band
 * gradient), so the CartoonNoirPipeline inks it like the rest of the world —
 * cartoon dust and smoke rather than glowing points. Each kind is one pooled
 * InstancedMesh (one draw call); updates write matrices into preallocated
 * buffers with zero per-frame allocation. Randomness comes from a seeded
 * RNG so screenshot hooks stay deterministic.
 *
 * The starbursts are the 1930s comic "POW" flash (the art reference's
 * muzzle burst): flat jagged stars turned to face the camera, so they need
 * the camera. They and the glitter are unlit (MeshBasicMaterial) with
 * instance colours slightly over the bloom threshold, so only their hot
 * cores glint; the shock ring is the one transparent effect (it fades out).
 *
 * Owned by Game: `update()` once per frame with the sleigh state and the
 * items in flight; event methods (`release`, `landing`, `wallHit`,
 * `delivery`) from gameplay.
 */

/** Per-frame sleigh state the continuous effects need. */
export interface VfxSleighState {
  position: THREE.Vector3;
  /** Horizontal velocity (m/s), x/z. */
  velocityX: number;
  velocityZ: number;
  speed: number;
  /** Sleigh slip angle (rad, unsigned). */
  slideAngle: number;
  grounded: boolean;
  gliding: boolean;
}

/** Delivery outcome kinds that get distinct impacts. */
export type DeliveryVfx = 'gift' | 'coal' | 'wrong';

/** Thrown items the trail follows (Throwables implements this). */
export interface VfxTrailSource {
  /** Calls `visit` with each item still in the air and its current centre. */
  forEachInFlight(visit: (item: 'gift' | 'coal', position: THREE.Vector3) => void): void;
}

/** Behaviour of one particle kind. */
interface PoolOptions {
  capacity: number;
  /** Downward acceleration (m/s²); negative = buoyant (smoke rises). */
  gravity: number;
  /** Velocity damping (1/s). */
  drag: number;
  /** Size multiplier over life: [start, peak, end] at t = 0, 0.25, 1. */
  sizeCurve: readonly [number, number, number];
  /** Bounce off the ground instead of sinking (snow clumps). */
  groundBounce: boolean;
  /** Face the camera (flat starbursts), spinning only about the view axis. */
  billboard?: boolean;
}

const scratchMatrix = new THREE.Matrix4();
const scratchPosition = new THREE.Vector3();
const scratchQuaternion = new THREE.Quaternion();
const scratchScale = new THREE.Vector3();
const scratchEuler = new THREE.Euler();
const scratchRoll = new THREE.Quaternion();
const VIEW_AXIS = new THREE.Vector3(0, 0, 1);
const scratchBurstAt = new THREE.Vector3();

/**
 * A fixed-capacity particle pool drawn as one InstancedMesh. Dead slots are
 * written with zero scale; spawning reuses the oldest slot when full.
 */
class ParticlePool {
  readonly mesh: THREE.InstancedMesh;
  private readonly position: Float32Array;
  private readonly velocity: Float32Array;
  private readonly rotation: Float32Array;
  private readonly spin: Float32Array;
  private readonly age: Float32Array;
  private readonly life: Float32Array;
  private readonly size: Float32Array;
  private next = 0;
  private alive = 0;

  constructor(
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    private readonly options: PoolOptions,
  ) {
    const n = options.capacity;
    this.mesh = new THREE.InstancedMesh(geometry, material, n);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(n * 3).fill(1), 3);
    this.mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false; // particles span the whole view; bounds change every frame
    this.mesh.castShadow = false;
    // Hidden while empty: an unculled InstancedMesh costs a draw call (two with ink) even when every slot is dead.
    this.mesh.visible = false;
    this.position = new Float32Array(n * 3);
    this.velocity = new Float32Array(n * 3);
    this.rotation = new Float32Array(n * 3);
    this.spin = new Float32Array(n * 3);
    this.age = new Float32Array(n);
    this.life = new Float32Array(n).fill(-1); // < 0 = dead
    this.size = new Float32Array(n);
    scratchMatrix.makeScale(0, 0, 0);
    for (let i = 0; i < n; i++) this.mesh.setMatrixAt(i, scratchMatrix);
  }

  /** Spawns one particle (overwrites the oldest slot when full). */
  spawn(
    px: number, py: number, pz: number,
    vx: number, vy: number, vz: number,
    life: number, size: number, color: THREE.Color, random: () => number,
  ): void {
    const i = this.next;
    this.next = (this.next + 1) % this.options.capacity;
    const i3 = i * 3;
    this.position[i3] = px;
    this.position[i3 + 1] = py;
    this.position[i3 + 2] = pz;
    this.velocity[i3] = vx;
    this.velocity[i3 + 1] = vy;
    this.velocity[i3 + 2] = vz;
    this.rotation[i3] = random() * Math.PI * 2;
    this.rotation[i3 + 1] = random() * Math.PI * 2;
    this.rotation[i3 + 2] = random() * Math.PI * 2;
    this.spin[i3] = (random() - 0.5) * 8;
    this.spin[i3 + 1] = (random() - 0.5) * 8;
    this.spin[i3 + 2] = (random() - 0.5) * 8;
    if (this.life[i] < 0) this.alive += 1;
    this.mesh.visible = true;
    this.age[i] = 0;
    this.life[i] = life;
    this.size[i] = size;
    this.mesh.setColorAt(i, color);
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }

  /**
   * Integrates every live particle and writes instance matrices.
   *
   * @param dt - Frame time (s).
   * @param view - Camera orientation, for billboard pools.
   */
  update(dt: number, view: THREE.Quaternion): void {
    if (this.alive === 0) {
      this.mesh.visible = false;
      return;
    }
    const { gravity, drag, sizeCurve, groundBounce, billboard } = this.options;
    const [s0, s1, s2] = sizeCurve;
    const damping = Math.exp(-drag * dt);
    for (let i = 0; i < this.options.capacity; i++) {
      if (this.life[i] < 0) continue;
      this.age[i] += dt;
      const t = this.age[i] / this.life[i];
      const i3 = i * 3;
      if (t >= 1) {
        this.life[i] = -1;
        this.alive -= 1;
        scratchMatrix.makeScale(0, 0, 0);
        this.mesh.setMatrixAt(i, scratchMatrix);
        continue;
      }
      // Integrate: gravity, drag, motion, ground contact.
      this.velocity[i3 + 1] -= gravity * dt;
      this.velocity[i3] *= damping;
      this.velocity[i3 + 1] *= damping;
      this.velocity[i3 + 2] *= damping;
      this.position[i3] += this.velocity[i3] * dt;
      this.position[i3 + 1] += this.velocity[i3 + 1] * dt;
      this.position[i3 + 2] += this.velocity[i3 + 2] * dt;
      if (groundBounce && this.position[i3 + 1] < 0.05) {
        this.position[i3 + 1] = 0.05;
        this.velocity[i3 + 1] = Math.abs(this.velocity[i3 + 1]) * 0.25;
        this.velocity[i3] *= 0.6;
        this.velocity[i3 + 2] *= 0.6;
      }
      this.rotation[i3] += this.spin[i3] * dt;
      this.rotation[i3 + 1] += this.spin[i3 + 1] * dt;
      this.rotation[i3 + 2] += this.spin[i3 + 2] * dt;

      // Size over life: quick swell to the peak, then shrink to the end value.
      const curve = t < 0.25 ? s0 + (s1 - s0) * (t / 0.25) : s1 + (s2 - s1) * ((t - 0.25) / 0.75);
      const scale = Math.max(0, this.size[i] * curve);
      scratchPosition.set(this.position[i3], this.position[i3 + 1], this.position[i3 + 2]);
      if (billboard) scratchQuaternion.copy(view).multiply(scratchRoll.setFromAxisAngle(VIEW_AXIS, this.rotation[i3 + 2]));
      else scratchQuaternion.setFromEuler(scratchEuler.set(this.rotation[i3], this.rotation[i3 + 1], this.rotation[i3 + 2]));
      scratchScale.set(scale, scale, scale);
      this.mesh.setMatrixAt(i, scratchMatrix.compose(scratchPosition, scratchQuaternion, scratchScale));
    }
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  /** Kills every particle (run reset). */
  clear(): void {
    scratchMatrix.makeScale(0, 0, 0);
    for (let i = 0; i < this.options.capacity; i++) {
      this.life[i] = -1;
      this.mesh.setMatrixAt(i, scratchMatrix);
    }
    this.alive = 0;
    this.mesh.instanceMatrix.needsUpdate = true;
    this.mesh.visible = false;
  }

  /** Live particle count (diagnostics). */
  get count(): number {
    return this.alive;
  }
}

/** Palette (muted Technicolor, see DESIGN.md). */
const SNOW = new THREE.Color(0xf6f2ea);
const SNOW_SHADE = new THREE.Color(0xc9d4e6);
const CLOUD = new THREE.Color(0xfbf8f2);
const SOOT = new THREE.Color(0x2b2522);
const SOOT_LIGHT = new THREE.Color(0x4a403a);
const GREY = new THREE.Color(0x8d8a86);
const CONFETTI = [new THREE.Color(0xd22f2f), new THREE.Color(0x2f6b4a), new THREE.Color(0xe6b04a), new THREE.Color(0xfff3d6)];
const GOLD = new THREE.Color(0xffd27a);

/** Runner spray: particles per second at full speed and full slide. */
const SPRAY_RATE_MAX = 90;
/** Spray emission starts above this speed (m/s). */
const SPRAY_MIN_SPEED = 4;
/** Runner half-track and rear offset from the sleigh centre (m), matching the 3 m sleigh model. */
const RUNNER_HALF_TRACK = 0.62;
const RUNNER_REAR = 1.2;
/**
 * Brightness caps (max linear channel) for the particle materials. At night
 * the sleigh glow and Rudolph's nose light sit inside the particle cloud, and
 * uncapped toon shading pushed snow and stars far past the bloom threshold
 * (1.05) into soft white/gold blobs. Snow, clouds and soot never bloom;
 * confetti and stars glint just over the threshold.
 */
const MATTE_CAP = 1.0;
const SPARKLE_CAP = 1.18;
/** Glide stardust emission rate (per second). */
const GLIDE_RATE = 26;
/** Throw trail emission rate per item in flight (per second): dense enough to draw the arc. */
const TRAIL_RATE = 36;
/**
 * Unlit HDR colours (linear) for the starbursts, glitter and embers. The hot
 * cores sit just over the bloom threshold (1.05) so they glint; the outer
 * bursts stay under it so the jagged silhouette, not a halo, carries the pop.
 */
const BURST_GOLD = new THREE.Color(1.0, 0.66, 0.16);
const BURST_CREAM = new THREE.Color(1.4, 1.22, 0.82);
const BURST_SOOT = new THREE.Color(0.07, 0.055, 0.05);
const BURST_EMBER = new THREE.Color(1.3, 0.38, 0.08);
const GLITTER_GOLD = new THREE.Color(1.25, 0.92, 0.42);
const GLITTER_PALE = new THREE.Color(1.15, 1.1, 1.0);
const EMBER = new THREE.Color(1.25, 0.42, 0.1);
/** Coal's in-flight sparks: under the bloom threshold, so the trail stays a line of sparks. */
const EMBER_TRAIL = new THREE.Color(0.95, 0.34, 0.08);
/** Shock ring colours (sRGB): kicked-up snow for gifts, soot for coal. */
const RING_SNOW = 0xfff4e0;
const RING_SOOT = 0x2b2522;
/** Curled ribbon colours: the wrapping palette of the gift box (red, holly, gold). */
const RIBBONS = [new THREE.Color(0xd22f2f), new THREE.Color(0x2f6b4a), new THREE.Color(0xe6b04a)];
/** Starburst sizes (m, outer radius): the hand flash and the delivery impact. */
const RELEASE_BURST_SIZE = 0.36;
const IMPACT_BURST_SIZE = 2.4;
/** The impact burst is centred this far above the landing point (m), clear of kerbs and doorstep props. */
const IMPACT_BURST_LIFT = 0.6;
/** The inner burst sits this far toward the camera from the outer one (m) so it always draws on top. */
const BURST_LAYER_GAP = 0.2;

export class SleighVfx {
  readonly group = new THREE.Group();
  private readonly snow: ParticlePool;
  private readonly clouds: ParticlePool;
  private readonly smoke: ParticlePool;
  private readonly confetti: ParticlePool;
  private readonly stars: ParticlePool;
  private readonly bursts: ParticlePool;
  private readonly ribbons: ParticlePool;
  private readonly glitter: ParticlePool;
  private readonly rings: ShockRings;
  private readonly pools: ParticlePool[];
  private readonly disposables: { dispose(): void }[] = [];
  private random: () => number;
  private sprayCarry = 0;
  private glideCarry = 0;
  private trailCarry = 0;
  private reducedMotion = false;

  /**
   * @param seed - RNG seed (Game passes its own so test hooks stay deterministic).
   * @param camera - The view camera: starbursts turn to face it.
   */
  constructor(seed: number, private readonly camera: THREE.Camera) {
    this.random = createSeededRandom(seed);
    const gradientMap = getToonGradient();
    const toon = (color: number, emissive: number, brightnessCap: number): THREE.MeshToonMaterial => {
      const material = new THREE.MeshToonMaterial({ color, emissive, gradientMap });
      capBrightness(material, brightnessCap);
      this.disposables.push(material);
      return material;
    };
    const geometry = <T extends THREE.BufferGeometry>(g: T): T => {
      this.disposables.push(g);
      return g;
    };

    // Clumps: chunky low-poly snow; clouds: rounder billows; confetti: flat
    // slips; stars: little 5-point stars (gold, self-lit so they read at night).
    const clump = geometry(new THREE.IcosahedronGeometry(1, 0));
    const billow = geometry(new THREE.IcosahedronGeometry(1, 1));
    const slip = geometry(new THREE.BoxGeometry(1, 0.08, 0.6));
    const star = geometry(createStarGeometry());

    this.snow = new ParticlePool(clump, toon(0xffffff, 0x000000, MATTE_CAP), { capacity: 220, gravity: 14, drag: 1.2, sizeCurve: [0.6, 1, 0.2], groundBounce: true });
    this.clouds = new ParticlePool(billow, toon(0xffffff, 0x000000, MATTE_CAP), { capacity: 48, gravity: -0.4, drag: 2.6, sizeCurve: [0.4, 1, 0.15], groundBounce: false });
    this.confetti = new ParticlePool(slip, toon(0xffffff, 0x221a10, SPARKLE_CAP), { capacity: 120, gravity: 4.5, drag: 2.2, sizeCurve: [1, 1, 0.6], groundBounce: true });
    this.stars = new ParticlePool(star, toon(0xffffff, 0x8a5a10, SPARKLE_CAP), { capacity: 140, gravity: -0.6, drag: 1.5, sizeCurve: [0.2, 1, 0], groundBounce: false });
    // Delivery layers: comic starbursts (pop), curled ribbons (fountain), glitter and embers (aftermath).
    const unlit = (): THREE.MeshBasicMaterial => {
      const material = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide });
      this.disposables.push(material);
      return material;
    };
    const ribbonMaterial = toon(0xffffff, 0x1a1208, MATTE_CAP);
    ribbonMaterial.side = THREE.DoubleSide;
    this.bursts = new ParticlePool(geometry(createBurstGeometry()), unlit(), { capacity: 12, gravity: 0, drag: 0, sizeCurve: [0.35, 1.15, 0.25], groundBounce: false, billboard: true });
    this.ribbons = new ParticlePool(geometry(createRibbonCurlGeometry()), ribbonMaterial, { capacity: 48, gravity: 6, drag: 1.6, sizeCurve: [0.6, 1, 0.7], groundBounce: true });
    this.glitter = new ParticlePool(geometry(new THREE.OctahedronGeometry(1, 0)), unlit(), { capacity: 120, gravity: 1.4, drag: 2.8, sizeCurve: [1, 1, 0.2], groundBounce: false });
    this.smoke = new ParticlePool(billow, toon(0xffffff, 0x000000, MATTE_CAP), { capacity: 64, gravity: -2.2, drag: 1.4, sizeCurve: [0.5, 1, 1.3], groundBounce: false });
    this.rings = new ShockRings();
    this.disposables.push(this.rings);
    this.pools = [this.snow, this.clouds, this.smoke, this.confetti, this.stars, this.bursts, this.ribbons, this.glitter];
    for (const pool of this.pools) this.group.add(pool.mesh);
    this.group.add(this.rings.group);
  }

  /**
   * Particle meshes that must NOT be inked: snow clumps, confetti and stars
   * are only a few pixels wide, and a 2–3 px ink outline on every side turns
   * them into black specks (seen in the motion capture as 'dark rocks').
   * Clouds and soot stay inked — at their size the outline reads as cartoon.
   */
  get inkExcluded(): readonly THREE.Object3D[] {
    // Ribbons and glitter are as thin as confetti; the shock ring is a fading transparent sheet.
    return [this.snow.mesh, this.confetti.mesh, this.stars.mesh, this.ribbons.mesh, this.glitter.mesh, this.rings.group];
  }

  /** Live particles across all pools (diagnostics). */
  get particleCount(): number {
    return this.pools.reduce((sum, pool) => sum + pool.count, 0);
  }

  /**
   * Continuous effects (runner spray, glide stardust, throw trails) and particle motion.
   *
   * @param dt - Frame time (0 freezes for screenshots).
   * @param sleigh - Sleigh state this frame.
   * @param thrown - Items in flight, for their trails.
   */
  update(dt: number, sleigh: VfxSleighState, thrown: VfxTrailSource): void {
    if (dt <= 0) return;
    this.emitRunnerSpray(dt, sleigh);
    this.emitGlideDust(dt, sleigh);
    this.emitThrowTrails(dt, thrown);
    for (const pool of this.pools) pool.update(dt, this.camera.quaternion);
    this.rings.update(dt);
  }

  /**
   * Throw release (anticipation): a small comic starburst at Santa's hand
   * and a ring of stars (gift) or embers (coal) as the item leaves it.
   *
   * @param hand - Release point (world).
   * @param item - What was thrown.
   */
  release(hand: THREE.Vector3, item: 'gift' | 'coal'): void {
    const gift = item === 'gift';
    this.spawnBurst(hand, RELEASE_BURST_SIZE, 0.18, gift ? BURST_GOLD : BURST_SOOT, gift ? BURST_CREAM : BURST_EMBER);
    const count = Math.round(6 * this.motionScale);
    for (let i = 0; i < count; i++) {
      const angle = (i / count) * Math.PI * 2;
      if (gift) {
        this.stars.spawn(hand.x, hand.y, hand.z, Math.cos(angle) * 1.6, 1 + this.random(), Math.sin(angle) * 1.6, 0.45, 0.12, GOLD, this.random);
      } else {
        // Embers, not soot: billows this close to the camera read as big brown blobs.
        this.glitter.spawn(hand.x, hand.y, hand.z, Math.cos(angle) * 1.8, 1 + this.random(), Math.sin(angle) * 1.8, 0.45, 0.06, EMBER, this.random);
      }
    }
  }

  /**
   * Landing puff: a flat ring of clumps and three cloud billows. Bigger
   * landings throw more and wider.
   *
   * @param position - Sleigh ground point.
   * @param airtime - Seconds airborne (proxy for impact).
   */
  landing(position: THREE.Vector3, airtime: number): void {
    const strength = Math.min(1, airtime / 1.5);
    const ring = Math.round((10 + 26 * strength) * this.motionScale);
    for (let i = 0; i < ring; i++) {
      const angle = (i / ring) * Math.PI * 2 + this.random() * 0.3;
      const speed = 3 + 5 * strength + this.random() * 2;
      this.snow.spawn(
        position.x + Math.cos(angle) * 0.8, 0.15, position.z + Math.sin(angle) * 0.8,
        Math.cos(angle) * speed, 1.5 + 2.5 * strength * this.random(), Math.sin(angle) * speed,
        0.5 + 0.3 * this.random(), 0.16 + 0.1 * this.random(), this.random() < 0.3 ? SNOW_SHADE : SNOW, this.random,
      );
    }
    for (let i = 0; i < 3; i++) {
      const angle = this.random() * Math.PI * 2;
      this.clouds.spawn(
        position.x + Math.cos(angle) * 1.2, 0.4, position.z + Math.sin(angle) * 1.2,
        Math.cos(angle) * 2, 0.8, Math.sin(angle) * 2,
        0.6 + 0.3 * strength, 0.7 + 0.6 * strength, CLOUD, this.random,
      );
    }
  }

  /**
   * Wall burst: a cone of snow knocked off the wall along its normal.
   *
   * @param point - Contact point (ground level is fine).
   * @param normalX - Wall normal x (unit, away from the wall).
   * @param normalZ - Wall normal z.
   * @param strength - 0..1 impact strength.
   */
  wallHit(point: THREE.Vector3, normalX: number, normalZ: number, strength: number): void {
    const count = Math.round((6 + 18 * strength) * this.motionScale);
    for (let i = 0; i < count; i++) {
      const spreadX = normalX + (this.random() - 0.5) * 1.2;
      const spreadZ = normalZ + (this.random() - 0.5) * 1.2;
      const speed = 3 + 6 * strength * this.random();
      this.snow.spawn(
        point.x, 0.6 + this.random() * 1.4, point.z,
        spreadX * speed, 2 + 3 * this.random(), spreadZ * speed,
        0.55, 0.14 + 0.1 * this.random(), SNOW, this.random,
      );
    }
    this.clouds.spawn(point.x, 1, point.z, normalX * 1.5, 0.5, normalZ * 1.5, 0.5, 0.6 + 0.5 * strength, CLOUD, this.random);
  }

  /**
   * Delivery impact at a house.
   * - gift: starburst pop + snow shock ring, then a curled-ribbon and
   *   confetti fountain with rising gold stars, then glitter fluttering down
   * - coal: sooty starburst with an ember core + soot ring, a squat soot
   *   column (satisfying "serves you right" thump) and falling embers
   * - wrong: a small grey poof that sags (deflating; no pop, it didn't land)
   */
  delivery(point: THREE.Vector3, kind: DeliveryVfx): void {
    if (kind !== 'wrong') this.deliveryImpact(point, kind);
    if (kind === 'gift') {
      const count = Math.round(46 * this.motionScale);
      for (let i = 0; i < count; i++) {
        const angle = this.random() * Math.PI * 2;
        const out = 1.5 + this.random() * 3;
        this.confetti.spawn(
          point.x, 0.8, point.z,
          Math.cos(angle) * out, 7 + this.random() * 5, Math.sin(angle) * out,
          1.4 + this.random() * 0.8, 0.22 + 0.1 * this.random(), CONFETTI[i % CONFETTI.length], this.random,
        );
      }
      for (let i = 0; i < 10; i++) {
        this.stars.spawn(
          point.x + (this.random() - 0.5) * 1.5, 1, point.z + (this.random() - 0.5) * 1.5,
          (this.random() - 0.5) * 2, 4 + this.random() * 3, (this.random() - 0.5) * 2,
          1 + this.random() * 0.5, 0.35 + 0.15 * this.random(), GOLD, this.random,
        );
      }
    } else if (kind === 'coal') {
      for (let i = 0; i < 9; i++) {
        this.smoke.spawn(
          point.x + (this.random() - 0.5) * 1.2, 0.4 + i * 0.25, point.z + (this.random() - 0.5) * 1.2,
          (this.random() - 0.5) * 1.2, 1.5 + this.random() * 1.5, (this.random() - 0.5) * 1.2,
          1.3 + this.random() * 0.6, 0.5 + 0.35 * this.random(), i % 3 === 0 ? SOOT_LIGHT : SOOT, this.random,
        );
      }
    } else {
      for (let i = 0; i < 5; i++) {
        this.clouds.spawn(
          point.x + (this.random() - 0.5), 0.6, point.z + (this.random() - 0.5),
          (this.random() - 0.5) * 2, 0.6, (this.random() - 0.5) * 2,
          0.9, 0.45 + 0.2 * this.random(), GREY, this.random,
        );
      }
    }
  }

  /** Re-seeds the RNG (Game's seed() test hook) and clears live particles. */
  reset(seed: number): void {
    this.random = createSeededRandom(seed);
    this.sprayCarry = 0;
    this.glideCarry = 0;
    this.trailCarry = 0;
    for (const pool of this.pools) pool.clear();
    this.rings.clear();
  }

  /** Reduced motion: fewer, calmer particles. */
  setReducedMotion(enabled: boolean): void {
    this.reducedMotion = enabled;
  }

  dispose(): void {
    for (const pool of this.pools) pool.mesh.dispose();
    for (const item of this.disposables) item.dispose();
  }

  private get motionScale(): number {
    return this.reducedMotion ? 0.35 : 1;
  }

  /**
   * The layers a right delivery shares: the two-tone starburst pop, the
   * shock ring on the ground below, and the aftermath bits (gold glitter for
   * a gift, embers for coal) that rise with the fountain and settle slowly.
   */
  private deliveryImpact(point: THREE.Vector3, kind: 'gift' | 'coal'): void {
    const gift = kind === 'gift';
    scratchBurstAt.copy(point).setY(point.y + IMPACT_BURST_LIFT);
    this.spawnBurst(scratchBurstAt, IMPACT_BURST_SIZE, 0.32, gift ? BURST_GOLD : BURST_SOOT, gift ? BURST_CREAM : BURST_EMBER);
    this.rings.spawn(point.x, point.z, gift ? RING_SNOW : RING_SOOT, gift ? 4.8 : 3.6, 0.6);
    const bits = Math.round((gift ? 40 : 20) * this.motionScale);
    for (let i = 0; i < bits; i++) {
      const angle = this.random() * Math.PI * 2;
      const out = 0.8 + this.random() * 2.2;
      this.glitter.spawn(
        point.x + Math.cos(angle) * 0.4, point.y + 0.6, point.z + Math.sin(angle) * 0.4,
        Math.cos(angle) * out, 4 + this.random() * (gift ? 5 : 3), Math.sin(angle) * out,
        (gift ? 2.2 : 1.3) + this.random() * 0.8, gift ? 0.1 + 0.06 * this.random() : 0.09,
        gift ? (i % 3 === 0 ? GLITTER_PALE : GLITTER_GOLD) : EMBER, this.random,
      );
    }
    if (!gift) return;
    const curls = Math.round(14 * this.motionScale);
    for (let i = 0; i < curls; i++) {
      const angle = (i / curls) * Math.PI * 2 + this.random() * 0.4;
      const out = 1.5 + this.random() * 2.5;
      this.ribbons.spawn(
        point.x, point.y + 0.8, point.z,
        Math.cos(angle) * out, 6 + this.random() * 4, Math.sin(angle) * out,
        1.6 + this.random() * 0.6, 0.42 + 0.14 * this.random(), RIBBONS[i % RIBBONS.length], this.random,
      );
    }
  }

  /**
   * A two-tone comic starburst: the outer star in `outer`, a smaller,
   * counter-rotated core in `inner` drawn just in front of it.
   */
  private spawnBurst(at: THREE.Vector3, size: number, life: number, outer: THREE.Color, inner: THREE.Color): void {
    // Toward the camera, so the core layer always wins the depth test.
    scratchPosition.copy(this.camera.position).sub(at).normalize().multiplyScalar(BURST_LAYER_GAP).add(at);
    this.bursts.spawn(at.x, at.y, at.z, 0, 0, 0, life, size, outer, this.random);
    this.bursts.spawn(scratchPosition.x, scratchPosition.y, scratchPosition.z, 0, 0, 0, life, size * 0.58, inner, this.random);
  }

  /** Trails behind thrown items: gold motes behind gifts, dim sparks behind coal, so the arc reads. */
  private emitThrowTrails(dt: number, thrown: VfxTrailSource): void {
    this.trailCarry += TRAIL_RATE * this.motionScale * dt;
    if (this.trailCarry < 1) return;
    const emit = Math.floor(this.trailCarry);
    this.trailCarry -= emit;
    thrown.forEachInFlight((item, position) => {
      for (let i = 0; i < emit; i++) {
        const jx = (this.random() - 0.5) * 0.3;
        const jz = (this.random() - 0.5) * 0.3;
        if (item === 'gift') {
          this.stars.spawn(position.x + jx, position.y, position.z + jz, 0, 0.3, 0, 0.55 + 0.2 * this.random(), 0.09 + 0.06 * this.random(), GOLD, this.random);
        } else if (this.random() < 0.5) {
          // Hot coal sheds a sparse line of dim sparks. Kept under the bloom threshold and away
          // from soot billows: dense, either one clumps into a glowing ball or a string of blobs.
          this.glitter.spawn(position.x + jx, position.y, position.z + jz, jx, -0.3, jz, 0.4 + 0.2 * this.random(), 0.04 + 0.03 * this.random(), EMBER_TRAIL, this.random);
        }
      }
    });
  }

  /**
   * Runner spray: clumps kicked out behind both runners, more with speed and
   * much more while sliding (thrown to the outside of the slide).
   */
  private emitRunnerSpray(dt: number, sleigh: VfxSleighState): void {
    if (!sleigh.grounded || sleigh.speed < SPRAY_MIN_SPEED) {
      this.sprayCarry = 0;
      return;
    }
    const speed01 = Math.min(1, sleigh.speed / 22);
    const slide01 = Math.min(1, sleigh.slideAngle / 0.6);
    this.sprayCarry += SPRAY_RATE_MAX * speed01 * (0.25 + 0.75 * slide01) * this.motionScale * dt;
    const forwardX = sleigh.velocityX / sleigh.speed;
    const forwardZ = sleigh.velocityZ / sleigh.speed;
    const rightX = -forwardZ;
    const rightZ = forwardX;
    while (this.sprayCarry >= 1) {
      this.sprayCarry -= 1;
      const side = this.random() < 0.5 ? -1 : 1;
      const px = sleigh.position.x - forwardX * RUNNER_REAR + rightX * RUNNER_HALF_TRACK * side;
      const pz = sleigh.position.z - forwardZ * RUNNER_REAR + rightZ * RUNNER_HALF_TRACK * side;
      // Back-and-out, rising: a rooster tail that grows with the slide.
      const back = 1 + 3 * speed01;
      const out = (1 + 4 * slide01) * side * (0.5 + this.random());
      this.snow.spawn(
        px, 0.12, pz,
        -forwardX * back + rightX * out, 1.2 + 2.8 * slide01 * this.random() + this.random(), -forwardZ * back + rightZ * out,
        0.35 + 0.35 * this.random(), 0.08 + 0.1 * this.random() + 0.06 * slide01, this.random() < 0.25 ? SNOW_SHADE : SNOW, this.random,
      );
    }
  }

  /** Glide: gold star motes shed behind the rig, drifting up and twinkling out. */
  private emitGlideDust(dt: number, sleigh: VfxSleighState): void {
    if (!sleigh.gliding) {
      this.glideCarry = 0;
      return;
    }
    this.glideCarry += GLIDE_RATE * this.motionScale * dt;
    const inv = sleigh.speed > 0.5 ? 1 / sleigh.speed : 0;
    while (this.glideCarry >= 1) {
      this.glideCarry -= 1;
      this.stars.spawn(
        sleigh.position.x - sleigh.velocityX * inv * 1.6 + (this.random() - 0.5) * 1.4,
        sleigh.position.y + 0.6 + this.random() * 1.2,
        sleigh.position.z - sleigh.velocityZ * inv * 1.6 + (this.random() - 0.5) * 1.4,
        (this.random() - 0.5) * 0.8, 0.4 * this.random(), (this.random() - 0.5) * 0.8,
        0.8 + 0.5 * this.random(), 0.12 + 0.1 * this.random(), GOLD, this.random,
      );
    }
  }
}

/**
 * The ground shock ring of a delivery: a flat annulus that races out and
 * fades (a few pooled meshes, each with its own opacity). Transparent, so
 * it is the one VFX layer that is not a toon particle.
 */
class ShockRings {
  readonly group = new THREE.Group();
  private readonly geometry = new THREE.RingGeometry(0.84, 1, 48).rotateX(-Math.PI / 2);
  private readonly rings: { mesh: THREE.Mesh; material: THREE.MeshBasicMaterial; age: number; life: number; radius: number }[] = [];
  private next = 0;

  constructor(capacity = 4) {
    this.group.name = 'vfx-shock-rings';
    for (let i = 0; i < capacity; i++) {
      const material = new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, opacity: 0 });
      const mesh = new THREE.Mesh(this.geometry, material);
      mesh.visible = false;
      mesh.renderOrder = 2; // over the lamp-pool decals on the snow
      this.group.add(mesh);
      this.rings.push({ mesh, material, age: 0, life: -1, radius: 1 });
    }
  }

  /** Starts a ring on the ground at (x, z) growing to `radius` m over `life` s. */
  spawn(x: number, z: number, color: number, radius: number, life: number): void {
    const ring = this.rings[this.next];
    this.next = (this.next + 1) % this.rings.length;
    ring.age = 0;
    ring.life = life;
    ring.radius = radius;
    ring.material.color.set(color);
    ring.mesh.position.set(x, 0.08, z);
    ring.mesh.visible = true;
  }

  update(dt: number): void {
    for (const ring of this.rings) {
      if (ring.life < 0) continue;
      ring.age += dt;
      const t = ring.age / ring.life;
      if (t >= 1) {
        ring.life = -1;
        ring.mesh.visible = false;
        continue;
      }
      // Ease-out expansion (fast punch, slow settle) and a fade that holds, then drops.
      const grow = 1 - (1 - t) * (1 - t) * (1 - t);
      ring.mesh.scale.setScalar(0.4 + ring.radius * grow);
      ring.material.opacity = 0.85 * (1 - t * t);
    }
  }

  clear(): void {
    for (const ring of this.rings) {
      ring.life = -1;
      ring.mesh.visible = false;
    }
  }

  dispose(): void {
    this.geometry.dispose();
    for (const ring of this.rings) ring.material.dispose();
  }
}

/**
 * A flat comic starburst (unit outer radius, facing +Z): 12 spikes with a
 * hand-drawn irregular rhythm of long and short points, like the 1930s
 * "POW" flash in the art reference rather than a regular star.
 */
function createBurstGeometry(): THREE.BufferGeometry {
  const spikes = [1, 0.72, 0.94, 0.66, 1, 0.8, 0.9, 0.64, 0.98, 0.74, 0.88, 0.7];
  const shape = new THREE.Shape();
  const n = spikes.length;
  for (let i = 0; i < n * 2; i++) {
    const a = (i / (n * 2)) * Math.PI * 2;
    const r = i % 2 === 0 ? spikes[i / 2] : 0.46 + 0.06 * Math.sin(i * 1.7);
    if (i === 0) shape.moveTo(Math.cos(a) * r, Math.sin(a) * r);
    else shape.lineTo(Math.cos(a) * r, Math.sin(a) * r);
  }
  shape.closePath();
  return new THREE.ShapeGeometry(shape);
}

/**
 * A curled gift ribbon (unit size): a flat strip wound 2.5 times round a
 * helix, its width along the helix axis like a scissor-curled ribbon.
 */
function createRibbonCurlGeometry(): THREE.BufferGeometry {
  const steps = 36;
  const turns = 2.5;
  const radius = 0.32;
  const halfWidth = 0.09;
  const positions: number[] = [];
  const indices: number[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const a = t * turns * Math.PI * 2;
    // The curl tightens toward its tail, as a real curled ribbon does.
    const r = radius * (1 - 0.35 * t);
    const x = Math.cos(a) * r;
    const z = Math.sin(a) * r;
    const y = t - 0.5;
    positions.push(x, y - halfWidth, z, x, y + halfWidth, z);
    if (i < steps) {
      const k = i * 2;
      indices.push(k, k + 2, k + 1, k + 1, k + 2, k + 3);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

/** A small extruded five-point star (unit outer radius). */
function createStarGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  for (let i = 0; i < 10; i++) {
    const r = i % 2 === 0 ? 1 : 0.45;
    const a = (i / 10) * Math.PI * 2 + Math.PI / 2;
    if (i === 0) shape.moveTo(Math.cos(a) * r, Math.sin(a) * r);
    else shape.lineTo(Math.cos(a) * r, Math.sin(a) * r);
  }
  shape.closePath();
  const geometry = new THREE.ExtrudeGeometry(shape, { depth: 0.3, bevelEnabled: false });
  geometry.center();
  return geometry;
}

/**
 * Clamp a material's final linear colour per channel, keeping its hue
 * (scales by the brightest channel). Runs before the composer's tone
 * mapping, so the cap is in the same HDR units as the bloom threshold.
 */
function capBrightness(material: THREE.Material, cap: number): void {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uBrightnessCap = { value: cap };
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', 'uniform float uBrightnessCap;\nvoid main() {')
      .replace(
        '#include <dithering_fragment>',
        '#include <dithering_fragment>\n  gl_FragColor.rgb *= min(1.0, uBrightnessCap / max(1e-4, max(gl_FragColor.r, max(gl_FragColor.g, gl_FragColor.b))));',
      );
  };
  material.customProgramCacheKey = () => `vfx-cap-${cap}`;
}
