import * as THREE from 'three';
import { createSeededRandom } from '../utils/random';
import type { GameMap } from './MapData';
import { hash01 } from './MapSpatial';
import type { PropModel, PropPart, RiderModel } from './PropKit';
import { buildLaneGraph, type Lane, type LaneGraph, MIN_EDGE_LENGTH, sampleLane } from './TrafficLanes';

/**
 * Yetis cruising the streets on snowmobiles — comic scenery, "just for fun"
 * (playtest round 5). They follow the real street graph in the right-hand
 * lane, pick a mostly-straight way at each junction, slow for sharp turns
 * and when the sleigh is close, bob and lean as they ride, and wear a red
 * scarf that streams behind them. Hitting one is a harmless bump: the rider
 * hops, spins out and carries on; the sleigh loses a little speed.
 *
 * Motion: each rider has a "rabbit" that runs exactly along its lane at the
 * rider's speed; the rider's body chases the rabbit with exponential
 * smoothing, which rounds every corner (lane polylines meet at junctions
 * with a kink, and the offset lanes of adjoining streets don't quite join).
 *
 * Drawing: the yeti is the rigged model baked once into a seated pose
 * (PropKit's {@link RiderModel}), so every rider is an instance of a few
 * InstancedMeshes (yeti, snowmobile parts, scarf) — no SkinnedMesh, no
 * animation mixer. Riders beyond the view distance are not drawn (they keep
 * driving). All per-frame work is allocation-free.
 */

/** Tunables (real-world reasoning per value). */
export interface YetiRiderOptions {
  /** Number of riders (3–6 in the brief). */
  count: number;
  /** Riders farther than this from the sleigh (m) are not drawn. */
  viewDistance: number;
  /** Seed for starting positions and junction choices. */
  seed: number;
}

export const DEFAULT_YETI_RIDER_OPTIONS: YetiRiderOptions = { count: 5, viewDistance: 230, seed: 7 };

/** Cruise speed (m/s): ~30 km/h, a leisurely snowmobile on a city street; ±15 % per rider. */
const CRUISE_SPEED = 8.5;
const SPEED_JITTER = 0.15;
/** Body-chases-rabbit rate (1/s): ~0.3 s lag, enough to round junction kinks. */
const FOLLOW_RATE = 3.2;
/** Heading smoothing rate (1/s). */
const HEADING_RATE = 7;
/** Slow down for the sleigh within this distance (m), to this share of cruise at contact. */
const PLAYER_SLOW_RADIUS = 30;
const PLAYER_SLOW_MIN = 0.3;
/** Slow down for turns sharper than ~35° within this distance of the junction (m). */
const TURN_SLOW_DISTANCE = 16;
const TURN_SLOW_MIN = 0.45;
/** Riders keep within this radius of spawn (m), where the shifts are driven: junction exits leading beyond it are strongly down-weighted. */
const HOME_RADIUS = 1100;
/** Starting edges are this far from spawn (m) and this far from each other. */
const START_MIN = 120;
const START_MAX = 750;
const START_SPACING = 180;
/** Collision radius of a rider + snowmobile (m), and the bump's speed loss for the sleigh. */
const RIDER_RADIUS = 1.5;
export const RIDER_BUMP_SPEED_LOSS = 0.08;
/** Spin-out after a bump: duration (s), spin rate (rad/s), push speed (m/s), hop height (m). */
const SPIN_SECONDS = 1.6;
const SPIN_RATE = 11;
const PUSH_SPEED = 7;
const HOP_HEIGHT = 0.9;
/** Seconds after a bump before the same rider can be bumped again. */
const BUMP_COOLDOWN = 1.2;
/** Lean into turns (rad per rad/s of yaw rate) and its clamp. */
const LEAN_PER_YAW_RATE = 0.22;
const MAX_LEAN = 0.3;
/** Ride bob: height (m) and rate (Hz) — the track's chatter over packed snow. */
const BOB_HEIGHT = 0.045;
const BOB_HZ = 3.1;
/** Snowmobile and yeti scales: a 2.4 m yeti (×0.95) hunched over a slightly upscaled sled — comically big. */
const SLED_SCALE = 1.15;
const YETI_SCALE = 0.95;
/**
 * Seat point on the sled as a share of its size (model frame, base y = 0,
 * centred on X/Z, +Z = nose): just behind the middle, on top of the seat.
 */
const SEAT_Z = -0.12;
const SEAT_Y = 0.6;
/** Scarf colour: festive red. */
const SCARF_COLOR = 0xb3302b;

/**
 * Local frames of a seated rider on a snowmobile (origin on the ground under
 * the sled's centre, +Z forward): the sled (upscaled by SLED_SCALE) and the
 * rider (hips on the seat, scaled by `riderScale`). Shared with Bad Santa.
 */
export function riderSeatFrames(rider: RiderModel, sled: PropModel, riderScale: number): { sledFrame: THREE.Matrix4; riderFrame: THREE.Matrix4 } {
  const sledFrame = new THREE.Matrix4().makeScale(SLED_SCALE, SLED_SCALE, SLED_SCALE);
  const seat = new THREE.Vector3(0, sled.size.y * SEAT_Y * SLED_SCALE, sled.size.z * SEAT_Z * SLED_SCALE);
  const riderFrame = new THREE.Matrix4()
    .makeTranslation(seat.x - rider.hips.x * riderScale, seat.y - rider.hips.y * riderScale, seat.z - rider.hips.z * riderScale)
    .multiply(new THREE.Matrix4().makeScale(riderScale, riderScale, riderScale));
  return { sledFrame, riderFrame };
}

/** One rider's simulation state. */
interface Rider {
  lane: Lane;
  next: Lane;
  /** Rabbit distance along `lane` (m). */
  s: number;
  x: number;
  z: number;
  heading: number;
  baseSpeed: number;
  speed: number;
  lean: number;
  phase: number;
  /** Spin-out state: seconds left, spin rate (rad/s), accumulated spin (rad), push velocity (m/s). */
  spin: number;
  spinRate: number;
  spinAngle: number;
  pushX: number;
  pushZ: number;
  /** Seconds until this rider can be bumped again. */
  cooldown: number;
  random: () => number;
}

/** Bump report from {@link YetiRiders.collide}. */
export interface RiderBump {
  /** Contact point (rider position) and unit normal from the rider toward the body. */
  x: number;
  z: number;
  normalX: number;
  normalZ: number;
}

export class YetiRiders {
  /** Root holding the rider meshes. */
  readonly group = new THREE.Group();
  /** Live rider positions (x, z per rider), for QA captures. */
  readonly positions: Float32Array;
  private readonly graph: LaneGraph;
  private readonly riders: Rider[] = [];
  private readonly meshes: THREE.InstancedMesh[] = [];
  /** Per mesh: the fixed local transform of its part within the rider frame. */
  private readonly locals: THREE.Matrix4[] = [];
  private readonly spawnX: number;
  private readonly spawnZ: number;
  private clock = 0;
  // Scratch (no per-frame allocation).
  private readonly sample = new Float32Array(4);
  private readonly frame = new THREE.Matrix4();
  private readonly matrix = new THREE.Matrix4();
  private readonly position = new THREE.Vector3();
  private readonly rotation = new THREE.Quaternion();
  private readonly euler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly unit = new THREE.Vector3(1, 1, 1);

  /**
   * @param map - Processed OSM slice (the street graph is built from it).
   * @param yeti - The seated yeti (PropKit's baked rider).
   * @param sled - The snowmobile prop model (its full-detail parts are reused).
   * @param options - Count, view distance, seed.
   */
  constructor(map: GameMap, yeti: RiderModel, sled: PropModel, private readonly options: YetiRiderOptions = DEFAULT_YETI_RIDER_OPTIONS) {
    this.group.name = 'YetiRiders';
    this.graph = buildLaneGraph(map);
    [this.spawnX, this.spawnZ] = map.meta.spawn;
    this.positions = new Float32Array(options.count * 2);

    const { sledFrame, riderFrame: yetiFrame } = riderSeatFrames(yeti, sled, YETI_SCALE);
    const add = (part: PropPart, local: THREE.Matrix4, castShadow: boolean, name: string): void => {
      const mesh = new THREE.InstancedMesh(part.geometry, part.material, options.count);
      mesh.name = name;
      mesh.count = 0;
      mesh.castShadow = castShadow;
      mesh.receiveShadow = part.kind !== 'glow';
      mesh.frustumCulled = false; // a handful of instances moving every frame: culling bounds would go stale
      this.meshes.push(mesh);
      this.locals.push(local);
      this.group.add(mesh);
    };
    add(yeti.body, yetiFrame, true, 'rider-yeti');
    for (const part of sled.parts) add(part, sledFrame, false, `rider-sled-${part.kind}`);
    // Scarf: a ring round the neck and a tail streaming back, in the yeti's frame.
    const neck = yeti.neck.clone().applyMatrix4(yetiFrame);
    add(
      { geometry: createScarfGeometry(), material: new THREE.MeshStandardMaterial({ color: SCARF_COLOR, roughness: 0.9 }), kind: 'flat', triangles: 0 },
      new THREE.Matrix4().makeTranslation(neck.x, neck.y - 0.12, neck.z + 0.05),
      false,
      'rider-scarf',
    );
    this.reset();
  }

  /** Puts every rider back on its deterministic starting lane. */
  reset(): void {
    this.riders.length = 0;
    this.clock = 0;
    const starts = this.pickStarts();
    starts.forEach((lane, index) => {
      const random = createSeededRandom(this.options.seed * 977 + index * 131);
      const s = lane.length * (0.2 + 0.6 * random());
      sampleLane(lane, s, this.sample);
      const baseSpeed = CRUISE_SPEED * (1 + (random() * 2 - 1) * SPEED_JITTER);
      const rider: Rider = {
        lane,
        next: lane,
        s,
        x: this.sample[0],
        z: this.sample[1],
        heading: Math.atan2(this.sample[2], this.sample[3]),
        baseSpeed,
        speed: baseSpeed,
        lean: 0,
        phase: random() * Math.PI * 2,
        spin: 0,
        spinRate: 0,
        spinAngle: 0,
        pushX: 0,
        pushZ: 0,
        cooldown: 0,
        random,
      };
      rider.next = this.chooseNext(rider, lane);
      this.riders.push(rider);
    });
  }

  /**
   * Advances every rider and redraws those near the sleigh.
   *
   * @param delta - Frame time (s); 0 freezes the riders (reduced motion, test states).
   * @param viewerX - Sleigh x (m).
   * @param viewerZ - Sleigh z (m).
   */
  update(delta: number, viewerX: number, viewerZ: number): void {
    const dt = Math.min(delta, 0.1);
    this.clock += dt;
    let visible = 0;
    const view2 = this.options.viewDistance * this.options.viewDistance;
    for (let i = 0; i < this.riders.length; i++) {
      const rider = this.riders[i];
      if (dt > 0) this.step(rider, dt, viewerX, viewerZ);
      this.positions[i * 2] = rider.x;
      this.positions[i * 2 + 1] = rider.z;
      const dx = rider.x - viewerX;
      const dz = rider.z - viewerZ;
      if (dx * dx + dz * dz > view2) continue;
      this.writeInstance(rider, visible++);
    }
    for (const mesh of this.meshes) {
      mesh.count = visible;
      mesh.visible = visible > 0;
      mesh.instanceMatrix.needsUpdate = true;
    }
  }

  /**
   * Tests one collision sphere (ground-projected) against every rider; a hit
   * spins that rider out.
   *
   * @param x - Sphere centre x (m).
   * @param z - Sphere centre z (m).
   * @param bottom - Height of the sphere's lowest point (m): riders are ~2.4 m tall.
   * @param radius - Sphere radius (m).
   * @param out - Filled on a hit.
   * @returns True on a new bump.
   */
  collide(x: number, z: number, bottom: number, radius: number, out: RiderBump): boolean {
    if (bottom > 2.4) return false;
    const reach = radius + RIDER_RADIUS;
    for (const rider of this.riders) {
      if (rider.cooldown > 0) continue;
      const dx = x - rider.x;
      const dz = z - rider.z;
      const d2 = dx * dx + dz * dz;
      if (d2 > reach * reach) continue;
      const distance = Math.sqrt(d2);
      const nx = distance > 1e-4 ? dx / distance : Math.sin(rider.heading);
      const nz = distance > 1e-4 ? dz / distance : Math.cos(rider.heading);
      // The rider is shoved away from the sleigh and spins out.
      rider.spin = SPIN_SECONDS;
      rider.spinRate = (rider.random() < 0.5 ? -1 : 1) * SPIN_RATE;
      rider.pushX = -nx * PUSH_SPEED;
      rider.pushZ = -nz * PUSH_SPEED;
      rider.cooldown = BUMP_COOLDOWN;
      out.x = rider.x;
      out.z = rider.z;
      out.normalX = nx;
      out.normalZ = nz;
      return true;
    }
    return false;
  }

  /** Frees the scarf geometry/material (the yeti and sled parts belong to the kit owner). */
  dispose(): void {
    const scarf = this.meshes[this.meshes.length - 1]; // added last in the constructor
    scarf.geometry.dispose();
    (scarf.material as THREE.Material).dispose();
    for (const mesh of this.meshes) mesh.dispose();
  }

  /** Rabbit along the lanes, body chasing it, spin-out when bumped. */
  private step(rider: Rider, dt: number, viewerX: number, viewerZ: number): void {
    rider.cooldown = Math.max(0, rider.cooldown - dt);
    const spinning = rider.spin > 0;

    // Target speed: cruise, slower near the sleigh and into sharp turns; stopped while spinning.
    let speed = rider.baseSpeed;
    const toViewer = Math.hypot(rider.x - viewerX, rider.z - viewerZ);
    if (toViewer < PLAYER_SLOW_RADIUS) speed *= PLAYER_SLOW_MIN + (1 - PLAYER_SLOW_MIN) * (toViewer / PLAYER_SLOW_RADIUS);
    const remaining = rider.lane.length - rider.s;
    if (remaining < TURN_SLOW_DISTANCE) {
      const turn = turnCosine(rider.lane, rider.next);
      if (turn < 0.82) speed *= TURN_SLOW_MIN + (1 - TURN_SLOW_MIN) * (remaining / TURN_SLOW_DISTANCE);
    }
    if (spinning) speed = 0;
    rider.speed += (speed - rider.speed) * (1 - Math.exp(-2.5 * dt));

    // Rabbit.
    rider.s += rider.speed * dt;
    while (rider.s > rider.lane.length) {
      rider.s -= rider.lane.length;
      rider.lane = rider.next;
      rider.next = this.chooseNext(rider, rider.lane);
    }
    sampleLane(rider.lane, rider.s, this.sample);

    // Body.
    const previousX = rider.x;
    const previousZ = rider.z;
    if (spinning) {
      rider.spin -= dt;
      const decay = Math.exp(-3 * dt);
      rider.pushX *= decay;
      rider.pushZ *= decay;
      rider.x += rider.pushX * dt;
      rider.z += rider.pushZ * dt;
      rider.spinAngle += rider.spinRate * (rider.spin / SPIN_SECONDS) * dt;
    } else {
      const follow = 1 - Math.exp(-FOLLOW_RATE * dt);
      rider.x += (this.sample[0] - rider.x) * follow;
      rider.z += (this.sample[1] - rider.z) * follow;
      // Unwind any leftover spin toward the travel direction.
      rider.spinAngle *= Math.exp(-4 * dt);
    }

    // Heading follows the travel direction (or the lane when nearly stopped).
    const vx = rider.x - previousX;
    const vz = rider.z - previousZ;
    const moved = Math.hypot(vx, vz);
    const targetHeading = moved > 0.02 && !spinning ? Math.atan2(vx, vz) : Math.atan2(this.sample[2], this.sample[3]);
    const turn = wrapAngle(targetHeading - rider.heading) * (1 - Math.exp(-HEADING_RATE * dt));
    rider.heading = wrapAngle(rider.heading + turn);
    const yawRate = turn / dt;
    const lean = THREE.MathUtils.clamp(-yawRate * LEAN_PER_YAW_RATE * Math.min(1, rider.speed / CRUISE_SPEED), -MAX_LEAN, MAX_LEAN);
    rider.lean += (lean - rider.lean) * (1 - Math.exp(-6 * dt));
  }

  /** Writes one rider's part matrices into instance slot `slot`. */
  private writeInstance(rider: Rider, slot: number): void {
    const hopT = SPIN_SECONDS - rider.spin;
    const hop = rider.spin > 0 && hopT < 0.6 ? HOP_HEIGHT * Math.sin((Math.PI * hopT) / 0.6) : 0;
    const bob = BOB_HEIGHT * Math.sin(this.clock * BOB_HZ * Math.PI * 2 + rider.phase) * Math.min(1, rider.speed / 3);
    this.position.set(rider.x, Math.max(0, bob) + hop, rider.z);
    // Yaw (heading + spin), then a lean roll about the forward axis and a nose-up pitch while hopping.
    this.euler.set(-hop * 0.25, rider.heading + rider.spinAngle, rider.lean);
    this.rotation.setFromEuler(this.euler);
    this.frame.compose(this.position, this.rotation, this.unit);
    for (let m = 0; m < this.meshes.length; m++) {
      this.matrix.multiplyMatrices(this.frame, this.locals[m]);
      this.meshes[m].setMatrixAt(slot, this.matrix);
    }
  }

  /**
   * Picks the lane to take at the end of `lane`: weighted toward going
   * straight, away from U-turns, and toward staying near spawn.
   */
  private chooseNext(rider: Rider, lane: Lane): Lane {
    const options = this.graph.nodes[lane.to].out;
    let total = 0;
    const weights = WEIGHTS;
    let count = 0;
    for (const option of options) {
      let weight = 0;
      if (option.edge !== lane.edge && option.length > 1) {
        const cos = turnCosine(lane, option);
        weight = 0.25 + Math.max(0, cos) * 1.5;
        const end = this.graph.nodes[option.to];
        if (Math.hypot(end.x - this.spawnX, end.z - this.spawnZ) > HOME_RADIUS) weight *= 0.05;
      }
      weights[count++] = weight;
      total += weight;
      if (count >= weights.length) break;
    }
    if (total <= 0) {
      // Dead end: turn round on the same street.
      const edge = this.graph.edges[lane.edge];
      return edge.forward === lane ? edge.backward : edge.forward;
    }
    let pick = rider.random() * total;
    for (let k = 0; k < count; k++) {
      pick -= weights[k];
      if (pick <= 0) return options[k];
    }
    return options[count - 1];
  }

  /** Deterministic starting lanes: spread out, within the riding area around spawn. */
  private pickStarts(): Lane[] {
    const candidates: { lane: Lane; key: number; x: number; z: number }[] = [];
    this.graph.edges.forEach((edge, id) => {
      if (edge.forward.length < MIN_EDGE_LENGTH * 10) return; // a proper street stretch
      sampleLane(edge.forward, edge.forward.length / 2, this.sample);
      const distance = Math.hypot(this.sample[0] - this.spawnX, this.sample[1] - this.spawnZ);
      if (distance < START_MIN || distance > START_MAX) return;
      const lane = hash01(id, this.options.seed, 151) < 0.5 ? edge.forward : edge.backward;
      candidates.push({ lane, key: hash01(id, this.options.seed, 152), x: this.sample[0], z: this.sample[1] });
    });
    candidates.sort((a, b) => a.key - b.key);
    const chosen: typeof candidates = [];
    for (const candidate of candidates) {
      if (chosen.length >= this.options.count) break;
      if (chosen.some((other) => Math.hypot(other.x - candidate.x, other.z - candidate.z) < START_SPACING)) continue;
      chosen.push(candidate);
    }
    return chosen.map((candidate) => candidate.lane);
  }
}

/** Scratch weights for junction choice (junctions have < 16 exits). */
const WEIGHTS = new Float32Array(16);

/** Cosine of the turn from the end of lane `a` into the start of lane `b` (1 = straight on). */
function turnCosine(a: Lane, b: Lane): number {
  const n = a.points.length;
  let ax = a.points[n * 2 - 2] - a.points[n * 2 - 4];
  let az = a.points[n * 2 - 1] - a.points[n * 2 - 3];
  let bx = b.points[2] - b.points[0];
  let bz = b.points[3] - b.points[1];
  const la = Math.hypot(ax, az) || 1;
  const lb = Math.hypot(bx, bz) || 1;
  ax /= la;
  az /= la;
  bx /= lb;
  bz /= lb;
  return ax * bx + az * bz;
}

/** Wraps an angle (rad) into [−π, π]. */
function wrapAngle(angle: number): number {
  return Math.atan2(Math.sin(angle), Math.cos(angle));
}

/**
 * A knitted scarf: a ring round the neck (origin at the ring centre) and a
 * tail streaming back and down behind it (−Z), about 110 triangles.
 */
function createScarfGeometry(): THREE.BufferGeometry {
  // Sized for the yeti's fur ruff (~0.6 m across at the neck), or the ring disappears into it.
  const ring = new THREE.TorusGeometry(0.33, 0.1, 4, 12);
  ring.rotateX(Math.PI / 2);
  ring.scale(1.2, 1, 1);
  const tail = new THREE.BoxGeometry(0.2, 0.06, 0.85);
  tail.rotateX(-0.45);
  tail.translate(0.14, -0.14, -0.55);
  ring.deleteAttribute('uv');
  tail.deleteAttribute('uv');
  const merged = new THREE.BufferGeometry();
  const geometries = [ring.toNonIndexed(), tail.toNonIndexed()];
  const positions: number[] = [];
  const normals: number[] = [];
  for (const geometry of geometries) {
    positions.push(...(geometry.getAttribute('position').array as Float32Array));
    normals.push(...(geometry.getAttribute('normal').array as Float32Array));
    geometry.dispose();
  }
  ring.dispose();
  tail.dispose();
  merged.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  return merged;
}
