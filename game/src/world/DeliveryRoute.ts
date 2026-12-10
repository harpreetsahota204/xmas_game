import * as THREE from 'three';
import { createSeededRandom } from '../utils/random';
import type { Household } from '../game/RunState';
import type { GameMap } from './MapData';

/**
 * Picks a shift's delivery houses from the real OSM map and draws their
 * beacons (DESIGN.md "Naughty / nice", M2 level plan in game-progress.md).
 *
 * Houses are real buildings fronting drivable streets near the spawn. Each
 * gets a beacon above its street-facing wall:
 * - **nice**: a golden five-point star, steady glow, slow spin and twinkle;
 * - **naughty**: a dark lump of coal with a red, irregular flicker.
 * Shape and motion differ, not just colour, so the read is colour-blind
 * safe. A tall light column of the same colour makes beacons findable from
 * blocks away.
 *
 * Selection is deterministic per seed, so a run can be replayed and tests
 * are stable. Owned by Game; Throwables query it for targets.
 */

/** One house on the delivery list. */
export interface DeliveryHouse {
  /** Index into the route's list. */
  index: number;
  household: Household;
  /** Ground point at the street-facing wall: where a throw must land. */
  target: THREE.Vector3;
  /** World position of the beacon icon. */
  beaconPosition: THREE.Vector3;
  /** Set once anything has been delivered here (right or wrong). */
  delivered: boolean;
}

/** Selection and look tunables. */
export interface DeliveryRouteTuning {
  /** Houses per shift (DESIGN: 8–12). */
  count: number;
  /** Fraction of houses that are nice (rest naughty). */
  niceFraction: number;
  /** Only buildings whose centre is within this radius of spawn (m). */
  searchRadius: number;
  /** A building qualifies if its wall is within this distance of a road edge (m). */
  maxSetback: number;
  /** Minimum spacing between chosen houses (m), so the list spreads out. */
  minSpacing: number;
  /** The first house is chosen within this distance of spawn so it is visible at once (m). */
  firstHouseMaxDistance: number;
  /** Radius around the target that counts as a hit (m). */
  hitRadius: number;
}

export const DEFAULT_DELIVERY_ROUTE_TUNING: DeliveryRouteTuning = {
  count: 10,
  niceFraction: 0.6,
  searchRadius: 600,
  maxSetback: 12,
  minSpacing: 60,
  firstHouseMaxDistance: 120,
  hitRadius: 3.5, // playtest round 4: throwing felt too easy
};

/** Beacon colours (muted Technicolor, see DESIGN art direction). */
const NICE_COLOR = 0xffc85a;
const NAUGHTY_COLOR = 0xd0352b;
/** Beacon icon height above the roof line (m). */
const BEACON_LIFT = 3.5;
/** Light-column height (m): tall enough to read over 4–6 storey blocks. */
const COLUMN_HEIGHT = 60;

/** Candidate building with its street-facing target point. */
interface Candidate {
  target: THREE.Vector3;
  height: number;
  distanceToSpawn: number;
}

/** Visual handles for one beacon. */
interface BeaconVisual {
  root: THREE.Group;
  icon: THREE.Mesh;
  column: THREE.Mesh;
  household: Household;
  /** Per-beacon phase so beacons don't pulse in lockstep. */
  phase: number;
  /** 0..1 fade-out progress after delivery. */
  fade: number;
}

export class DeliveryRoute {
  readonly tuning: DeliveryRouteTuning;
  readonly houses: DeliveryHouse[] = [];
  /** Scene root for all beacons. */
  readonly group = new THREE.Group();
  /** Light columns are additive, transparent volumes: exclude from ink edges. */
  readonly edgeExcluded: THREE.Object3D[] = [];

  private readonly visuals: BeaconVisual[] = [];
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];

  /**
   * @param map - Processed OSM slice.
   * @param seed - Route seed (same seed → same list).
   * @param tuning - Optional overrides.
   */
  constructor(map: GameMap, seed: number, tuning: Partial<DeliveryRouteTuning> = {}) {
    this.tuning = { ...DEFAULT_DELIVERY_ROUTE_TUNING, ...tuning };
    const random = createSeededRandom(seed);
    const chosen = this.choose(map, random);

    // Assign households: exactly round(count × niceFraction) nice, shuffled.
    const niceCount = Math.round(chosen.length * this.tuning.niceFraction);
    const households: Household[] = chosen.map((_, i) => (i < niceCount ? 'nice' : 'naughty'));
    for (let i = households.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [households[i], households[j]] = [households[j], households[i]];
    }

    const geometry = this.buildSharedGeometry();
    chosen.forEach((candidate, index) => {
      const household = households[index];
      const beaconPosition = candidate.target.clone();
      beaconPosition.y = candidate.height + BEACON_LIFT;
      this.houses.push({ index, household, target: candidate.target, beaconPosition, delivered: false });
      this.visuals.push(this.buildBeacon(household, beaconPosition, geometry, random() * Math.PI * 2));
    });
  }

  /** Houses not yet delivered to. */
  get remaining(): number {
    return this.houses.filter((house) => !house.delivered).length;
  }

  /**
   * Finds the undelivered house a throw from `origin` along `forward` should
   * go to under light aim assist: the nearest one within `maxDistance` whose
   * bearing is within `maxAngle` of `forward`.
   *
   * @returns The house, or null if none qualifies (the throw flies free).
   */
  findAssistTarget(
    origin: THREE.Vector3,
    forward: THREE.Vector3,
    maxDistance: number,
    maxAngle: number,
  ): DeliveryHouse | null {
    let best: DeliveryHouse | null = null;
    let bestDistance = maxDistance;
    const cosLimit = Math.cos(maxAngle);
    for (const house of this.houses) {
      if (house.delivered) continue;
      const dx = house.target.x - origin.x;
      const dz = house.target.z - origin.z;
      const distance = Math.hypot(dx, dz);
      if (distance > bestDistance || distance < 1e-3) continue;
      const cos = (dx * forward.x + dz * forward.z) / (distance * Math.hypot(forward.x, forward.z) || 1);
      if (cos < cosLimit) continue;
      best = house;
      bestDistance = distance;
    }
    return best;
  }

  /**
   * Finds the undelivered house whose target a landing point hit.
   *
   * @returns The house, or null for a miss.
   */
  houseAt(point: THREE.Vector3): DeliveryHouse | null {
    for (const house of this.houses) {
      if (house.delivered) continue;
      if (Math.hypot(house.target.x - point.x, house.target.z - point.z) <= this.tuning.hitRadius) return house;
    }
    return null;
  }

  /** Marks a house delivered; its beacon fades out. */
  markDelivered(house: DeliveryHouse): void {
    house.delivered = true;
  }

  /**
   * Animates beacons: nice stars spin and twinkle steadily; naughty coal
   * flickers irregularly; delivered beacons shrink and fade.
   *
   * @param deltaSeconds - Frame time (0 freezes for screenshots).
   * @param elapsed - Total time (s).
   */
  update(deltaSeconds: number, elapsed: number): void {
    this.visuals.forEach((visual, index) => {
      const house = this.houses[index];
      if (house.delivered) visual.fade = Math.min(1, visual.fade + deltaSeconds * 2.5);
      const alive = 1 - visual.fade;
      visual.root.visible = alive > 0.01;
      if (!visual.root.visible) return;

      const t = elapsed + visual.phase;
      if (visual.household === 'nice') {
        // Steady: slow spin, gentle 0.9 Hz twinkle.
        visual.icon.rotation.y = t * 1.2;
        visual.icon.scale.setScalar((1 + Math.sin(t * 5.6) * 0.06) * alive);
      } else {
        // Irregular flicker: two incommensurate sines, like a guttering coal.
        visual.icon.rotation.y = t * 0.5;
        const flicker = 0.75 + 0.25 * Math.sin(t * 13) * Math.sin(t * 7.3 + 1.1);
        visual.icon.scale.setScalar((0.95 + 0.1 * flicker) * alive);
        (visual.icon.material as THREE.MeshStandardMaterial).emissiveIntensity = 1.2 + 1.6 * flicker;
      }
      visual.column.scale.set(alive, 1, alive);
    });
  }

  /** Frees GPU resources. */
  dispose(): void {
    for (const geometry of this.geometries) geometry.dispose();
    for (const material of this.materials) material.dispose();
  }

  /**
   * Chooses delivery houses: buildings near spawn whose street-facing wall
   * sits close to a drivable road, spaced apart, the first one close to
   * spawn so the player sees it immediately.
   */
  private choose(map: GameMap, random: () => number): Candidate[] {
    const t = this.tuning;
    const [spawnX, spawnZ] = map.meta.spawn;

    // Road segments near spawn (bounding-box prefilter keeps this linear-ish).
    const segments: [number, number, number, number, number][] = [];
    const reach = t.searchRadius + t.maxSetback + 50;
    for (const road of map.roads) {
      for (let i = 0; i < road.points.length - 1; i++) {
        const [ax, az] = road.points[i];
        const [bx, bz] = road.points[i + 1];
        if (Math.min(Math.hypot(ax - spawnX, az - spawnZ), Math.hypot(bx - spawnX, bz - spawnZ)) > reach + 200) continue;
        segments.push([ax, az, bx, bz, road.width / 2]);
      }
    }

    // Candidates: for each footprint vertex, distance to the nearest road edge;
    // the closest vertex is the street-facing point (target).
    const candidates: Candidate[] = [];
    const closest = new THREE.Vector2();
    for (const building of map.buildings) {
      let cx = 0;
      let cz = 0;
      for (const [x, z] of building.footprint) {
        cx += x;
        cz += z;
      }
      cx /= building.footprint.length;
      cz /= building.footprint.length;
      const distanceToSpawn = Math.hypot(cx - spawnX, cz - spawnZ);
      if (distanceToSpawn > t.searchRadius) continue;

      let bestGap = Infinity;
      let targetX = 0;
      let targetZ = 0;
      for (const [x, z] of building.footprint) {
        for (const [ax, az, bx, bz, halfWidth] of segments) {
          closestPointOnSegment(x, z, ax, az, bx, bz, closest);
          const gap = Math.hypot(x - closest.x, z - closest.y) - halfWidth;
          if (gap < bestGap) {
            bestGap = gap;
            // Target sits 1.5 m in front of the wall, toward the road.
            const len = Math.hypot(closest.x - x, closest.y - z) || 1;
            targetX = x + ((closest.x - x) / len) * 1.5;
            targetZ = z + ((closest.y - z) / len) * 1.5;
          }
        }
      }
      if (bestGap > t.maxSetback || bestGap < -1) continue;
      candidates.push({ target: new THREE.Vector3(targetX, 0, targetZ), height: building.height, distanceToSpawn });
    }

    // Pick: first house close to spawn, then random picks respecting spacing.
    const chosen: Candidate[] = [];
    const near = candidates.filter((c) => c.distanceToSpawn <= t.firstHouseMaxDistance);
    if (near.length > 0) chosen.push(near[Math.floor(random() * near.length)]);
    const pool = candidates.slice();
    for (let attempts = 0; chosen.length < t.count && attempts < 4000; attempts++) {
      const candidate = pool[Math.floor(random() * pool.length)];
      if (chosen.every((c) => c.target.distanceTo(candidate.target) >= t.minSpacing)) chosen.push(candidate);
    }
    return chosen;
  }

  /** Builds the geometries shared by all beacons. */
  private buildSharedGeometry(): { star: THREE.BufferGeometry; coal: THREE.BufferGeometry; column: THREE.BufferGeometry } {
    // Five-point star, extruded with a bevel so it inks cleanly.
    const shape = new THREE.Shape();
    for (let i = 0; i < 10; i++) {
      const radius = i % 2 === 0 ? 1.4 : 0.6;
      const angle = (i / 10) * Math.PI * 2 + Math.PI / 2;
      const x = Math.cos(angle) * radius;
      const y = Math.sin(angle) * radius;
      if (i === 0) shape.moveTo(x, y);
      else shape.lineTo(x, y);
    }
    shape.closePath();
    const star = new THREE.ExtrudeGeometry(shape, { depth: 0.35, bevelEnabled: true, bevelSize: 0.08, bevelThickness: 0.08, bevelSegments: 1 });
    star.center();

    // Coal: a faceted lump (low-detail icosahedron, jittered deterministically).
    const coal = new THREE.IcosahedronGeometry(1.1, 1);
    const positions = coal.attributes.position;
    for (let i = 0; i < positions.count; i++) {
      const jitter = 0.8 + 0.35 * Math.abs(Math.sin(i * 12.9898) * 43758.5453 % 1);
      positions.setXYZ(i, positions.getX(i) * jitter, positions.getY(i) * jitter * 0.85, positions.getZ(i) * jitter);
    }
    coal.computeVertexNormals();

    // Light column: open-ended cylinder, origin at its base.
    const column = new THREE.CylinderGeometry(0.35, 0.9, COLUMN_HEIGHT, 12, 1, true);
    column.translate(0, COLUMN_HEIGHT / 2, 0);

    this.geometries.push(star, coal, column);
    return { star, coal, column };
  }

  /** Builds one beacon: icon over the wall plus a light column from the ground. */
  private buildBeacon(
    household: Household,
    position: THREE.Vector3,
    geometry: { star: THREE.BufferGeometry; coal: THREE.BufferGeometry; column: THREE.BufferGeometry },
    phase: number,
  ): BeaconVisual {
    const nice = household === 'nice';
    const color = nice ? NICE_COLOR : NAUGHTY_COLOR;
    const iconMaterial = new THREE.MeshStandardMaterial({
      color: nice ? NICE_COLOR : 0x1c1714,
      emissive: color,
      emissiveIntensity: nice ? 1.6 : 1.8,
      roughness: nice ? 0.4 : 0.9,
      flatShading: !nice,
    });
    const columnMaterial = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: nice ? 0.22 : 0.18,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.materials.push(iconMaterial, columnMaterial);

    const root = new THREE.Group();
    const icon = new THREE.Mesh(nice ? geometry.star : geometry.coal, iconMaterial);
    icon.position.copy(position);
    icon.castShadow = false;
    const column = new THREE.Mesh(geometry.column, columnMaterial);
    column.position.set(position.x, 0, position.z);
    root.add(icon, column);
    this.group.add(root);
    this.edgeExcluded.push(column);
    return { root, icon, column, household, phase, fade: 0 };
  }
}

/** Writes the closest point on segment AB to P into `out` (x, z in out.x, out.y). */
function closestPointOnSegment(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  out: THREE.Vector2,
): void {
  const abx = bx - ax;
  const abz = bz - az;
  const lengthSq = abx * abx + abz * abz;
  const t = lengthSq > 0 ? Math.min(1, Math.max(0, ((px - ax) * abx + (pz - az) * abz) / lengthSq)) : 0;
  out.set(ax + abx * t, az + abz * t);
}
