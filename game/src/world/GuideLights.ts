import * as THREE from 'three';
import type { DeliveryHouse, DeliveryRoute } from './DeliveryRoute';
import type { GameMap } from './MapData';
import { createRoadSnap, RoadGraph, type RoadPath, type RoadSnap } from './RoadGraph';

declare global {
  interface Window {
    /** QA only: the guide lights' target, path and progress (scripted route-following tests). */
    __THREE_GAME_GUIDE_LIGHTS__?: () => GuideLightsSnapshot;
  }
}

/**
 * "Santa always knows the way": a subtle strand of old-fashioned Christmas
 * lights laid along the kerb of the streets from the sleigh to the next
 * undelivered house, with a slow soft chase running towards the house.
 *
 * **Which house.** One Dijkstra run over the {@link RoadGraph} from the
 * sleigh prices every undelivered house by road distance at once; the
 * cheapest wins. Setting off against the sleigh's travel direction costs
 * {@link GuideLightsTuning.reversePenalty} extra (a U-turn costs time), and
 * the current target is kept unless another house is clearly closer by road
 * ({@link GuideLightsTuning.switchMargin}), so the strand never flip-flops.
 * Game points the HUD's nearest-house arrow at the same house ({@link target}).
 *
 * **When.** Re-planned every {@link GuideLightsTuning.recomputeSeconds}, at
 * once when the target is delivered or the route changes, and when the
 * sleigh strays more than {@link GuideLightsTuning.strayDistance} from the
 * strand. A re-plan costs ~0.05 ms (1.7k nodes).
 *
 * **Where the bulbs sit.** Bulb `k` sits `endGap + k × spacing` metres of
 * road *before the house*, offset to the right of the direction of travel,
 * just inside the kerb (half the road width minus
 * {@link GuideLightsTuning.kerbInset}). Measuring from the house end keeps
 * every bulb fixed in the world while the sleigh drives and the route is
 * re-planned along the same streets. Bulbs that would land inside the inner
 * corner of a turn are dropped (no bulbs on the corner building's toes).
 * Only bulbs from just behind the sleigh to {@link GuideLightsTuning.reach}
 * ahead are drawn; the far end dims and shrinks in.
 *
 * **Look.** Vintage C9 bulbs (red, green, amber, blue, warm white: the same
 * muted Technicolor as the festoons) standing in the snow on a dark wire.
 * Unlit flat colour at about half brightness; a soft pulse travels along the
 * strand towards the house, lifting each bulb just past the 1.05 bloom
 * threshold as it passes, so the strand reads "this way" without shouting.
 * No halos, no pickups: it is guidance, not a collectible.
 *
 * **Cost.** Three instanced draws (bulbs, wire, snow pools), no ink (all
 * are excluded from the outline prepass), fixed-size instance pools,
 * matrices written into preallocated buffers: zero per-frame allocation, deterministic.
 */

/** Master switch for the guide lights (Game skips them entirely when false). */
export const GUIDE_LIGHTS_ENABLED = true;

/** Guide-light tunables. */
export interface GuideLightsTuning {
  /** Road distance between bulbs (m). */
  spacing: number;
  /** How far ahead of the sleigh the strand is drawn (m). */
  reach: number;
  /** The far end dims and shrinks in over this distance (m). */
  fadeLength: number;
  /** Passed bulbs stay lit this far behind the sleigh (m). */
  behind: number;
  /** The strand ends this far before the house's kerb point (m). */
  endGap: number;
  /** Bulbs sit this far in from the road edge (m). */
  kerbInset: number;
  /** Clamp on the bulbs' distance from the centreline (m). */
  minOffset: number;
  maxOffset: number;
  /** Bulb size multiplier (1 ≈ 0.24 m tall C9 bulb). */
  bulbScale: number;
  /** Brightness between chase pulses (multiplier on the bulb colour). */
  baseGlow: number;
  /** Brightness added at a pulse peak (base + pulse ≈ 1.2 just blooms). */
  pulseGlow: number;
  /** Coloured light each bulb casts on the snow around it (additive, × bulb brightness). */
  snowGlow: number;
  /** Speed (m/s) of the chase pulses travelling towards the house. */
  chaseSpeed: number;
  /** Distance between chase pulses (m). */
  chaseWavelength: number;
  /** Re-plan period (s). */
  recomputeSeconds: number;
  /** Re-plan at once when the sleigh is this far off the strand (m). */
  strayDistance: number;
  /** Extra cost for a route that starts by turning around (m). */
  reversePenalty: number;
  /** Another house must be this much closer by road to steal the target (m). */
  switchMargin: number;
}

export const DEFAULT_GUIDE_LIGHTS_TUNING: GuideLightsTuning = {
  spacing: 2.6,
  reach: 170,
  fadeLength: 55,
  behind: 12,
  endGap: 3,
  kerbInset: 1.4,
  minOffset: 2.2,
  maxOffset: 8,
  bulbScale: 1.6,
  baseGlow: 0.78,
  pulseGlow: 0.55,
  snowGlow: 0.32,
  chaseSpeed: 11,
  chaseWavelength: 26,
  recomputeSeconds: 0.75,
  strayDistance: 25,
  reversePenalty: 70,
  switchMargin: 45,
};

/** Mobile tier: a shorter, sparser strand (fewer instances). */
export const MOBILE_GUIDE_LIGHTS_TUNING: Partial<GuideLightsTuning> = {
  spacing: 3.6,
  reach: 110,
  fadeLength: 35,
};

/** The parts of the sleigh the guide reads (Sleigh satisfies this). */
export interface GuideLightsRider {
  readonly position: THREE.Vector3;
  /** Facing (rad, clockwise from north / -z). */
  readonly heading: number;
  readonly velocityX: number;
  readonly velocityZ: number;
}

/** QA view of the guide (see {@link GuideLights.snapshot}). */
export interface GuideLightsSnapshot {
  /** Target house index in the route (-1 = none). */
  target: number;
  targetX: number;
  targetZ: number;
  /** Route polyline from the last re-plan, [x, z] pairs. */
  path: [number, number][];
  progress: number;
  length: number;
  offPath: number;
  /** Bulbs currently drawn. */
  visible: number;
}

/**
 * Vintage C9 palette (linear, max channel 1): the bulb colour cycle along
 * the strand. Matches the festoon bulbs' muted Technicolor.
 */
const BULB_COLORS = [
  new THREE.Color(1.0, 0.07, 0.03), // red
  new THREE.Color(0.06, 0.8, 0.16), // green
  new THREE.Color(1.0, 0.45, 0.03), // amber
  new THREE.Color(0.1, 0.22, 1.0), // blue
  new THREE.Color(1.0, 0.74, 0.38), // warm white
];
/** Inner-corner trim cap (m): never drop more than this much strand at a turn. */
const MAX_CORNER_TRIM = 14;
/** Below this speed (m/s) the route is planned from the sleigh's facing, not its velocity. */
const HEADING_FROM_VELOCITY_SPEED = 3;
/**
 * Heights above y = 0 (m). Street surfaces sit at 0.05-0.07 (GroundDressing)
 * and lamp light pools at 0.08 (StreetDressing): bulbs stand on the road,
 * and the wire and snow pools lie just above them all.
 */
const BULB_BASE_Y = 0.06;
const WIRE_HEIGHT = 0.1;
const POOL_HEIGHT = 0.1;

// Scratch (module-level: no per-frame allocation).
const scratchMatrix = new THREE.Matrix4();
const scratchPosition = new THREE.Vector3();
const scratchQuaternion = new THREE.Quaternion();
const scratchScale = new THREE.Vector3();
const scratchEuler = new THREE.Euler(0, 0, 0, 'YXZ');
const scratchColor = new THREE.Color();
const zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);

export class GuideLights {
  readonly tuning: GuideLightsTuning;
  /** Scene root. */
  readonly group = new THREE.Group();
  /** Small glowing bulbs, a hair-thin wire and snow pools take no ink (Game excludes these). */
  readonly inkExcluded: THREE.Object3D[] = [];

  private readonly graph: RoadGraph;
  private readonly bulbMesh: THREE.InstancedMesh;
  private readonly wireMesh: THREE.InstancedMesh;
  private readonly poolMesh: THREE.InstancedMesh;
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];

  // Route state.
  private route: DeliveryRoute | null = null;
  private houseSnaps: RoadSnap[] = [];
  private current: DeliveryHouse | null = null;
  private readonly sleighSnap = createRoadSnap();
  private readonly path: RoadPath;
  /** Cumulative arc length at each path point (m). */
  private readonly cumulative: Float64Array;
  /** Unit right-hand normal of each path segment (x, z interleaved). */
  private readonly normals: Float32Array;
  /** Bulb offset from the centreline for each path segment (m). */
  private readonly offsets: Float32Array;
  /** Strand dropped on each side of each path vertex (inner corners only, m). */
  private readonly cornerTrim: Float32Array;
  /** Sleigh progress along the path (m) and the path segment it is on. */
  private progress = 0;
  private progressSegment = 0;
  private offPath = 0;
  private replanIn = 0;

  private readonly capacity: number;
  private visibleCount = 0;

  /**
   * @param map - Processed OSM slice (its roads become the route graph).
   * @param tuning - Optional overrides (see {@link MOBILE_GUIDE_LIGHTS_TUNING}).
   */
  constructor(map: GameMap, tuning: Partial<GuideLightsTuning> = {}) {
    this.tuning = { ...DEFAULT_GUIDE_LIGHTS_TUNING, ...tuning };
    this.graph = new RoadGraph(map.roads);
    this.path = this.graph.createPath();
    const maxPoints = this.graph.maxPathPoints;
    this.cumulative = new Float64Array(maxPoints);
    this.normals = new Float32Array(maxPoints * 2);
    this.offsets = new Float32Array(maxPoints);
    this.cornerTrim = new Float32Array(maxPoints);

    const t = this.tuning;
    this.capacity = Math.ceil((t.reach + t.behind) / t.spacing) + 2;

    const bulbMaterial = new THREE.MeshBasicMaterial({ vertexColors: true });
    const wireMaterial = new THREE.MeshBasicMaterial({ color: 0x0a1a0e });
    const poolMaterial = new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.materials.push(bulbMaterial, wireMaterial, poolMaterial);
    const bulb = buildBulbGeometry();
    const wire = new THREE.BoxGeometry(1, 0.03, 0.04);
    wire.translate(0.5, 0, 0); // unit length along +x from the origin
    const pool = buildPoolGeometry();
    this.geometries.push(bulb, wire, pool);

    this.bulbMesh = this.createMesh('guide-lights-bulbs', bulb, bulbMaterial);
    this.wireMesh = this.createMesh('guide-lights-wire', wire, wireMaterial);
    this.poolMesh = this.createMesh('guide-lights-pools', pool, poolMaterial);
    this.poolMesh.renderOrder = 1; // after the opaque street it tints
    this.inkExcluded.push(this.bulbMesh, this.wireMesh, this.poolMesh);

    // QA hook (dev builds or ?qa): same gate as core/qa.ts, inlined so this
    // module stays importable from node unit tests.
    if (typeof window !== 'undefined' && (import.meta.env.DEV || new URLSearchParams(window.location.search).has('qa'))) {
      window.__THREE_GAME_GUIDE_LIGHTS__ = () => this.snapshot();
    }
  }

  /** The house the strand currently leads to (null when none is left or reachable). */
  get target(): DeliveryHouse | null {
    return this.current;
  }

  /** Road distance (m) from the sleigh to the target, or Infinity. */
  get remainingDistance(): number {
    return this.current ? Math.max(0, this.path.length - this.progress) : Infinity;
  }

  /** Points the guide at a new shift's route (call at boot and on every new shift). */
  setRoute(route: DeliveryRoute): void {
    this.route = route;
    this.houseSnaps = route.houses.map((house) => {
      const snap = createRoadSnap();
      this.graph.snap(house.target.x, house.target.z, snap);
      return snap;
    });
    this.current = null;
    this.path.count = 0;
    this.path.length = 0;
    this.replanIn = 0;
  }

  /**
   * Re-plans when due, tracks the sleigh along the route and lays out and
   * animates the visible bulbs.
   *
   * @param delta - Frame time (s).
   * @param elapsed - Shift time (s), drives the chase.
   * @param rider - The sleigh.
   * @param animate - False freezes the chase (reduced motion / screenshot baselines).
   */
  update(delta: number, elapsed: number, rider: GuideLightsRider, animate = true): void {
    const house = this.current;
    this.replanIn -= delta;
    if (this.replanIn <= 0 || house?.delivered) {
      this.replan(rider);
    } else {
      this.trackProgress(rider.position.x, rider.position.z);
      if (this.offPath > this.tuning.strayDistance) this.replan(rider);
    }
    this.layoutBulbs(animate ? elapsed : 0);
  }

  /** QA snapshot (allocates; not for the frame loop). */
  snapshot(): GuideLightsSnapshot {
    const path: [number, number][] = [];
    for (let i = 0; i < this.path.count; i++) path.push([this.path.points[i * 2], this.path.points[i * 2 + 1]]);
    return {
      target: this.current ? this.current.index : -1,
      targetX: this.current ? this.current.target.x : 0,
      targetZ: this.current ? this.current.target.z : 0,
      path,
      progress: this.progress,
      length: this.path.length,
      offPath: this.offPath,
      visible: this.visibleCount,
    };
  }

  /** Frees GPU resources. */
  dispose(): void {
    for (const geometry of this.geometries) geometry.dispose();
    for (const material of this.materials) material.dispose();
    this.bulbMesh.dispose();
    this.wireMesh.dispose();
    this.poolMesh.dispose();
    if (typeof window !== 'undefined') window.__THREE_GAME_GUIDE_LIGHTS__ = undefined;
  }

  // ---------------------------------------------------------------------------
  // Routing
  // ---------------------------------------------------------------------------

  /** Picks the nearest undelivered house by road and rebuilds the route. */
  private replan(rider: GuideLightsRider): void {
    const t = this.tuning;
    this.replanIn = t.recomputeSeconds;
    const route = this.route;
    if (!route || !this.graph.snap(rider.position.x, rider.position.z, this.sleighSnap)) {
      this.clearPath();
      return;
    }

    // Plan from where the sleigh is going (velocity), or its facing when slow.
    let forwardX = Math.sin(rider.heading);
    let forwardZ = -Math.cos(rider.heading);
    const speed = Math.hypot(rider.velocityX, rider.velocityZ);
    if (speed > HEADING_FROM_VELOCITY_SPEED) {
      forwardX = rider.velocityX / speed;
      forwardZ = rider.velocityZ / speed;
    }
    this.graph.search(this.sleighSnap, forwardX, forwardZ, t.reversePenalty);

    let best: DeliveryHouse | null = null;
    let bestCost = Infinity;
    let currentCost = Infinity;
    for (let i = 0; i < route.houses.length; i++) {
      const house = route.houses[i];
      if (house.delivered) continue;
      const cost = this.graph.costTo(this.houseSnaps[i]);
      if (house === this.current) currentCost = cost;
      if (cost < bestCost) {
        bestCost = cost;
        best = house;
      }
    }
    // Hysteresis: keep the current target unless another is clearly closer.
    const keep = this.current !== null && !this.current.delivered && currentCost <= bestCost + t.switchMargin;
    const next = keep ? this.current : best;
    if (!next || !Number.isFinite(keep ? currentCost : bestCost)) {
      this.clearPath();
      return;
    }
    this.current = next;
    this.graph.writePath(this.houseSnaps[next.index], this.path);
    this.preparePath();
    this.progressSegment = 0;
    this.progress = 0;
    this.trackProgress(rider.position.x, rider.position.z);
  }

  /** Arc lengths, right-hand normals, kerb offsets and inner-corner trims of the new path. */
  private preparePath(): void {
    const t = this.tuning;
    const count = this.path.count;
    const points = this.path.points;
    this.cumulative[0] = 0;
    for (let i = 0; i + 1 < count; i++) {
      const dx = points[i * 2 + 2] - points[i * 2];
      const dz = points[i * 2 + 3] - points[i * 2 + 1];
      const length = Math.hypot(dx, dz);
      this.cumulative[i + 1] = this.cumulative[i] + length;
      // Right of travel: (-dz, dx) in x-east / z-south coordinates.
      if (length > 1e-6) {
        this.normals[i * 2] = -dz / length;
        this.normals[i * 2 + 1] = dx / length;
      } else if (i > 0) {
        this.normals[i * 2] = this.normals[i * 2 - 2];
        this.normals[i * 2 + 1] = this.normals[i * 2 - 1];
      } else {
        this.normals[0] = 1;
        this.normals[1] = 0;
      }
      const offset = this.path.widths[i] / 2 - t.kerbInset;
      this.offsets[i] = Math.min(t.maxOffset, Math.max(t.minOffset, offset));
    }
    // Zero-length leading segments (origin on a node) take the next segment's normal.
    for (let i = count - 3; i >= 0; i--) {
      if (this.cumulative[i + 1] - this.cumulative[i] < 1e-6) {
        this.normals[i * 2] = this.normals[i * 2 + 2];
        this.normals[i * 2 + 1] = this.normals[i * 2 + 3];
      }
    }
    // Inner corners: the offset lines cross before the vertex; drop the
    // strand within offset × tan(turn / 2) of it on both sides.
    this.cornerTrim.fill(0, 0, count);
    for (let j = 1; j + 1 < count; j++) {
      // Travel direction = right normal (nx, nz) rotated back: (nz, -nx).
      const ax = this.normals[j * 2 - 1];
      const az = -this.normals[j * 2 - 2];
      const bx = this.normals[j * 2 + 1];
      const bz = -this.normals[j * 2];
      const cross = ax * bz - az * bx; // > 0: turning right (clockwise in x-east/z-south)
      if (cross <= 0) continue; // left turn or straight: the right-hand strand is on the outside
      const turn = Math.acos(Math.min(1, Math.max(-1, ax * bx + az * bz)));
      const offset = Math.max(this.offsets[j - 1], this.offsets[j]);
      this.cornerTrim[j] = Math.min(MAX_CORNER_TRIM, offset * Math.tan(Math.min(turn, 2.6) / 2));
    }
  }

  private clearPath(): void {
    this.current = null;
    this.path.count = 0;
    this.path.length = 0;
  }

  /**
   * Projects the sleigh onto the route near its last progress, updating
   * `progress` (arc length) and `offPath` (lateral distance).
   */
  private trackProgress(x: number, z: number): void {
    const count = this.path.count;
    if (count < 2) {
      this.offPath = 0;
      return;
    }
    const points = this.path.points;
    let bestDistance = Infinity;
    // Search a window around the last segment: back one, forward to ~80 m ahead.
    for (let i = Math.max(0, this.progressSegment - 1); i < count - 1; i++) {
      if (i > this.progressSegment + 1 && this.cumulative[i] > this.progress + 80) break;
      const ax = points[i * 2];
      const az = points[i * 2 + 1];
      const abx = points[i * 2 + 2] - ax;
      const abz = points[i * 2 + 3] - az;
      const lengthSq = abx * abx + abz * abz;
      const u = lengthSq > 0 ? Math.min(1, Math.max(0, ((x - ax) * abx + (z - az) * abz) / lengthSq)) : 0;
      const distance = Math.hypot(ax + abx * u - x, az + abz * u - z);
      if (distance < bestDistance) {
        bestDistance = distance;
        this.progressSegment = i;
        this.progress = this.cumulative[i] + u * Math.sqrt(lengthSq);
      }
    }
    this.offPath = bestDistance;
  }

  // ---------------------------------------------------------------------------
  // Bulbs
  // ---------------------------------------------------------------------------

  /** Places and lights the bulbs from just behind the sleigh to `reach` ahead, plus the wire between them. */
  private layoutBulbs(time: number): void {
    const t = this.tuning;
    const live = this.current !== null && this.path.count >= 2;
    const fromGoal = this.path.length - t.endGap; // arc length of bulb k = fromGoal - k × spacing
    let kNear = -1;
    let kFar = 0;
    if (live) {
      kFar = Math.max(0, Math.ceil((fromGoal - (this.progress + t.reach)) / t.spacing));
      kNear = Math.floor((fromGoal - (this.progress - t.behind)) / t.spacing);
    }

    const points = this.path.points;
    let segment = 0;
    let drawn = 0;
    let wires = 0;
    let previousX = 0;
    let previousZ = 0;
    let previousK = -10;
    // Near → far so the path walk is monotonic.
    for (let k = kNear; k >= kFar && drawn < this.capacity; k--) {
      const s = fromGoal - k * t.spacing;
      if (s < 0) continue;
      while (segment < this.path.count - 2 && this.cumulative[segment + 1] < s) segment++;
      const segStart = this.cumulative[segment];
      const segEnd = this.cumulative[segment + 1];
      // Inner-corner trim: no bulbs on the corner's toes.
      if (segEnd - s < this.cornerTrim[segment + 1] || s - segStart < this.cornerTrim[segment]) {
        previousK = -10; // break the wire across the corner
        continue;
      }
      const u = segEnd > segStart ? (s - segStart) / (segEnd - segStart) : 0;
      const offset = this.offsets[segment];
      const x = points[segment * 2] + (points[segment * 2 + 2] - points[segment * 2]) * u + this.normals[segment * 2] * offset;
      const z = points[segment * 2 + 1] + (points[segment * 2 + 3] - points[segment * 2 + 1]) * u + this.normals[segment * 2 + 1] * offset;

      // Far end dims and shrinks in; passed bulbs fade out behind the sleigh.
      const ahead = s - this.progress;
      const fade = smoothstep(0, 1, (t.reach - ahead) / t.fadeLength) * smoothstep(0, 1, (ahead + t.behind) / 4);
      if (fade <= 0.01) {
        previousK = -10;
        continue;
      }

      // Hand-laid: each bulb leans a little in its own direction.
      const lean = hash01(k * 3 + 1);
      scratchEuler.set((hash01(k * 5 + 2) - 0.5) * 0.6, lean * Math.PI * 2, (hash01(k * 7 + 3) - 0.5) * 0.6);
      scratchQuaternion.setFromEuler(scratchEuler);
      scratchPosition.set(x, BULB_BASE_Y, z);
      scratchScale.setScalar(t.bulbScale * (0.55 + 0.45 * fade));
      scratchMatrix.compose(scratchPosition, scratchQuaternion, scratchScale);
      this.bulbMesh.setMatrixAt(drawn, scratchMatrix);

      // Soft chase towards the house: pulses travel down the strand (distance
      // to the goal shrinks over time), with a faint per-bulb shimmer.
      const distanceToGoal = t.endGap + k * t.spacing;
      const wave = ((((distanceToGoal + t.chaseSpeed * time) / t.chaseWavelength) % 1) + 1) % 1;
      const pulse = Math.pow(Math.max(0, Math.cos(wave * Math.PI * 2)), 6);
      const shimmer = 1 + 0.06 * Math.sin(time * 5.3 + hash01(k) * 40);
      const glow = (t.baseGlow + t.pulseGlow * pulse) * shimmer * (0.35 + 0.65 * fade);
      scratchColor.copy(BULB_COLORS[k % BULB_COLORS.length]).multiplyScalar(glow);
      this.bulbMesh.setColorAt(drawn, scratchColor);
      // A small pool of the bulb's colour on the snow (flat, unrotated).
      scratchPosition.set(x, POOL_HEIGHT, z);
      scratchQuaternion.identity();
      scratchScale.setScalar(0.6 + 0.4 * fade);
      scratchMatrix.compose(scratchPosition, scratchQuaternion, scratchScale);
      this.poolMesh.setMatrixAt(drawn, scratchMatrix);
      this.poolMesh.setColorAt(drawn, scratchColor.multiplyScalar(t.snowGlow * fade));
      drawn += 1;

      // Wire from the previous (nearer) bulb when they are neighbours.
      if (previousK === k + 1 && wires < this.capacity) {
        const dx = x - previousX;
        const dz = z - previousZ;
        const length = Math.hypot(dx, dz);
        if (length < t.spacing * 2.5) {
          scratchEuler.set(0, Math.atan2(-dz, dx), 0);
          scratchQuaternion.setFromEuler(scratchEuler);
          scratchPosition.set(previousX, WIRE_HEIGHT, previousZ);
          scratchScale.set(length, 1, 1);
          scratchMatrix.compose(scratchPosition, scratchQuaternion, scratchScale);
          this.wireMesh.setMatrixAt(wires, scratchMatrix);
          wires += 1;
        }
      }
      previousK = k;
      previousX = x;
      previousZ = z;
    }

    // Hide the unused bulb, pool and wire instances.
    for (let i = drawn; i < this.capacity; i++) {
      this.bulbMesh.setMatrixAt(i, zeroMatrix);
      this.poolMesh.setMatrixAt(i, zeroMatrix);
    }
    for (let i = wires; i < this.capacity; i++) this.wireMesh.setMatrixAt(i, zeroMatrix);
    this.visibleCount = drawn;
    this.bulbMesh.instanceMatrix.needsUpdate = true;
    this.wireMesh.instanceMatrix.needsUpdate = true;
    this.poolMesh.instanceMatrix.needsUpdate = true;
    if (this.bulbMesh.instanceColor) this.bulbMesh.instanceColor.needsUpdate = true;
    if (this.poolMesh.instanceColor) this.poolMesh.instanceColor.needsUpdate = true;
  }

  private createMesh(name: string, geometry: THREE.BufferGeometry, material: THREE.Material): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(geometry, material, this.capacity);
    mesh.name = name;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < this.capacity; i++) mesh.setMatrixAt(i, zeroMatrix);
    if (material instanceof THREE.MeshBasicMaterial && material.vertexColors) {
      for (let i = 0; i < this.capacity; i++) mesh.setColorAt(i, scratchColor.setScalar(1));
      mesh.instanceColor?.setUsage(THREE.DynamicDrawUsage);
    }
    // The strand spans the whole route; a per-frame bounding sphere would
    // cost more than drawing a few hidden instances.
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    this.group.add(mesh);
    return mesh;
  }
}

/** Deterministic hash of an integer to [0, 1). */
function hash01(n: number): number {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Flat light pool on the street, radius ~0.75 m: a fan whose colour fades
 * from the centre to black at the rim (additive, so black adds nothing).
 */
function buildPoolGeometry(): THREE.BufferGeometry {
  const SEGMENTS = 14;
  const RADIUS = 0.75;
  const positions: number[] = [];
  const colors: number[] = [];
  for (let i = 0; i < SEGMENTS; i++) {
    const a0 = (i / SEGMENTS) * Math.PI * 2;
    const a1 = ((i + 1) / SEGMENTS) * Math.PI * 2;
    // Counter-clockwise seen from above (+y normal).
    positions.push(0, 0, 0, Math.cos(a1) * RADIUS, 0, -Math.sin(a1) * RADIUS, Math.cos(a0) * RADIUS, 0, -Math.sin(a0) * RADIUS);
    colors.push(1, 1, 1, 0, 0, 0, 0, 0, 0);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * A vintage C9 bulb standing in the snow: dark socket and a faceted glass
 * teardrop. Vertex colours: glass 1 (tinted and lit per instance), socket
 * near-black (stays dark whatever the instance colour). Base at y = 0,
 * ~0.24 m tall at scale 1.
 */
function buildBulbGeometry(): THREE.BufferGeometry {
  const profile = [
    new THREE.Vector2(0, 0),
    new THREE.Vector2(0.034, 0),
    new THREE.Vector2(0.036, 0.05), // socket top
    new THREE.Vector2(0.044, 0.065),
    new THREE.Vector2(0.06, 0.1),
    new THREE.Vector2(0.058, 0.14),
    new THREE.Vector2(0.04, 0.19),
    new THREE.Vector2(0.014, 0.23),
    new THREE.Vector2(0, 0.24),
  ];
  const geometry = new THREE.LatheGeometry(profile, 7);
  geometry.deleteAttribute('uv');
  const positions = geometry.attributes.position;
  const colors = new Float32Array(positions.count * 3);
  for (let i = 0; i < positions.count; i++) {
    const y = positions.getY(i);
    // Socket dark green-black; glass full (a touch brighter at the tip so
    // the bulb reads as lit from within).
    const glass = y > 0.055;
    const value = glass ? (y > 0.16 ? 1 : 0.88) : 0.04;
    colors[i * 3] = value;
    colors[i * 3 + 1] = glass ? value : 0.07;
    colors[i * 3 + 2] = glass ? value : 0.04;
  }
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.computeBoundingSphere();
  return geometry;
}
