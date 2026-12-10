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
 * | Gift delivered | tumbling confetti fountain + rising gold stars | ribbon red / holly green / gold | pop → fountain → flutter down |
 * | Coal delivered | squat rising soot column of dark puffs | soot / charcoal / — | thump → rise → disperse |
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
 * Owned by Game: `update()` once per frame with the sleigh state; event
 * methods (`landing`, `wallHit`, `delivery`) from gameplay.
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
}

const scratchMatrix = new THREE.Matrix4();
const scratchPosition = new THREE.Vector3();
const scratchQuaternion = new THREE.Quaternion();
const scratchScale = new THREE.Vector3();
const scratchEuler = new THREE.Euler();
const scratchColor = new THREE.Color();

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
    this.age[i] = 0;
    this.life[i] = life;
    this.size[i] = size;
    this.mesh.setColorAt(i, color);
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }

  /** Integrates every live particle and writes instance matrices. */
  update(dt: number): void {
    if (this.alive === 0) return;
    const { gravity, drag, sizeCurve, groundBounce } = this.options;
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
      const [s0, s1, s2] = sizeCurve;
      const curve = t < 0.25 ? s0 + (s1 - s0) * (t / 0.25) : s1 + (s2 - s1) * ((t - 0.25) / 0.75);
      const scale = Math.max(0, this.size[i] * curve);
      scratchPosition.set(this.position[i3], this.position[i3 + 1], this.position[i3 + 2]);
      scratchQuaternion.setFromEuler(scratchEuler.set(this.rotation[i3], this.rotation[i3 + 1], this.rotation[i3 + 2]));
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

export class SleighVfx {
  readonly group = new THREE.Group();
  private readonly snow: ParticlePool;
  private readonly clouds: ParticlePool;
  private readonly smoke: ParticlePool;
  private readonly confetti: ParticlePool;
  private readonly stars: ParticlePool;
  private readonly pools: ParticlePool[];
  private readonly disposables: { dispose(): void }[] = [];
  private random: () => number;
  private sprayCarry = 0;
  private glideCarry = 0;
  private reducedMotion = false;

  /** @param seed - RNG seed (Game passes its own so test hooks stay deterministic). */
  constructor(seed = 1) {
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
    this.smoke = new ParticlePool(billow, toon(0xffffff, 0x000000, MATTE_CAP), { capacity: 40, gravity: -2.2, drag: 1.4, sizeCurve: [0.5, 1, 1.3], groundBounce: false });
    this.confetti = new ParticlePool(slip, toon(0xffffff, 0x221a10, SPARKLE_CAP), { capacity: 120, gravity: 4.5, drag: 2.2, sizeCurve: [1, 1, 0.6], groundBounce: true });
    this.stars = new ParticlePool(star, toon(0xffffff, 0x8a5a10, SPARKLE_CAP), { capacity: 90, gravity: -0.6, drag: 1.5, sizeCurve: [0.2, 1, 0], groundBounce: false });
    this.pools = [this.snow, this.clouds, this.smoke, this.confetti, this.stars];
    for (const pool of this.pools) this.group.add(pool.mesh);
  }

  /**
   * Particle meshes that must NOT be inked: snow clumps, confetti and stars
   * are only a few pixels wide, and a 2–3 px ink outline on every side turns
   * them into black specks (seen in the motion capture as 'dark rocks').
   * Clouds and soot stay inked — at their size the outline reads as cartoon.
   */
  get inkExcluded(): readonly THREE.Object3D[] {
    return [this.snow.mesh, this.confetti.mesh, this.stars.mesh];
  }

  /** Live particles across all pools (diagnostics). */
  get particleCount(): number {
    return this.pools.reduce((sum, pool) => sum + pool.count, 0);
  }

  /**
   * Continuous effects (runner spray, glide stardust) and particle motion.
   *
   * @param dt - Frame time (0 freezes for screenshots).
   * @param sleigh - Sleigh state this frame.
   */
  update(dt: number, sleigh: VfxSleighState): void {
    if (dt <= 0) return;
    this.emitRunnerSpray(dt, sleigh);
    this.emitGlideDust(dt, sleigh);
    for (const pool of this.pools) pool.update(dt);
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
   * - gift: confetti fountain + rising gold stars (celebration)
   * - coal: squat soot column (satisfying "serves you right" thump)
   * - wrong: a small grey poof that sags (deflating)
   */
  delivery(point: THREE.Vector3, kind: DeliveryVfx): void {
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
          0.9, 0.45 + 0.2 * this.random(), scratchColor.copy(GREY), this.random,
        );
      }
    }
  }

  /** Re-seeds the RNG (Game's seed() test hook) and clears live particles. */
  reset(seed: number): void {
    this.random = createSeededRandom(seed);
    this.sprayCarry = 0;
    this.glideCarry = 0;
    for (const pool of this.pools) pool.clear();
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
