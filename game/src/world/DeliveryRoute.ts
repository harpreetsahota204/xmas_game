import * as THREE from 'three';
import { createSeededRandom } from '../utils/random';
import type { Household } from '../game/RunState';
import type { HouseSite } from './HouseSites';
import type { GameMap } from './MapData';

/**
 * Picks a shift's delivery houses from the real OSM map and draws their
 * beacons (DESIGN.md "Naughty / nice", M2 level plan in game-progress.md).
 *
 * Houses are homes: the cottage lots from HouseSites.ts (real OSM houses
 * replaced by the elf-cottage model), so a beacon never lands on an office
 * block, lamp post or hydrant (playtest round 5). Without house sites
 * (headless tests) any building fronting a street near spawn qualifies.
 * Each gets a beacon above its roof:
 * - **nice**: a golden five-point star, steady glow, slow spin and twinkle;
 * - **naughty**: a dark lump of coal with a red, irregular flicker.
 * Shape and motion differ, not just colour, so the read is colour-blind
 * safe. A tall light column of the same colour makes beacons findable from
 * blocks away.
 *
 * The house a throw would be guided to right now (the aim lock) gets a ring
 * at its doorstep and an enlarged roof icon.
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
  /** The home's solid box: hitting it (walls or roof) counts as a delivery. Null for non-cottage fallbacks. */
  lot: HouseLot | null;
}

/** Oriented box of a delivery home (same convention as HouseSites' collider). */
export interface HouseLot {
  x: number;
  z: number;
  halfX: number;
  halfZ: number;
  height: number;
  yaw: number;
}

/** Selection and look tunables. */
export interface DeliveryRouteTuning {
  /**
   * Houses per shift. 24 for the 5-minute shift (user request, 2026-12-11:
   * "add more houses"), up from 14 on the 2.5-minute shift.
   */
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
  // 24 × 0.6 rounds to 14 nice / 10 naughty. The 750 m search radius holds
  // more homes than 600 m, so 24 picks 60 m apart fit on every seed (tested).
  count: 24,
  niceFraction: 0.6,
  searchRadius: 750,
  maxSetback: 12,
  minSpacing: 60,
  firstHouseMaxDistance: 120,
  hitRadius: 3.5, // playtest round 4: throwing felt too easy
};

/**
 * Slack (m) around a home's box that still counts as hitting the house:
 * a gift glancing off the eaves or bouncing on the porch is a delivery.
 */
const LOT_MARGIN = 1.0;
/**
 * Doorstep target distance (m) in front of the home's front wall (or a
 * fallback building's street-facing wall).
 */
const DOORSTEP_OFFSET = 1.5;
/** Too few homes inside the search radius: grow it by this factor until there are this many candidates per house. */
const SEARCH_GROWTH = 1.5;
const CANDIDATES_PER_HOUSE = 3;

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
  lot: HouseLot | null;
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

/** Aim-lock reticle: ring radii (m, ~the doorstep hit radius), height over the snow, colours (linear HDR: the ring just catches the bloom). */
const LOCK_RING_INNER = 2.6;
const LOCK_RING_OUTER = 3.4;
const LOCK_RING_Y = 0.45; // above kerb snowbanks and yard dressing
const LOCK_COLOR_NICE = new THREE.Color(0x7fe08a).multiplyScalar(1.25);
const LOCK_COLOR_NAUGHTY = new THREE.Color(0xff5a2a).multiplyScalar(1.25);
/** Roof beacon icon scale while its house is aim-locked. */
const LOCK_ICON_SCALE = 1.6;
/** Assist target choice: extra effective distance for houses off to the side (×(1 − cos)). */
const AHEAD_BIAS = 0.6;

export class DeliveryRoute {
  readonly tuning: DeliveryRouteTuning;
  readonly houses: DeliveryHouse[] = [];
  /** Scene root for all beacons and the aim-lock ring. */
  readonly group = new THREE.Group();
  /** Light columns and the aim-lock ring are additive, transparent volumes: exclude from ink edges. */
  readonly edgeExcluded: THREE.Object3D[] = [];

  private readonly visuals: BeaconVisual[] = [];
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];
  /**
   * Aim-lock reticle (playtest: throwing 'still too hard, can we guide it
   * more'): a ring on the snow at the doorstep of the house a throw would go
   * to right now, coloured for the item it wants (gold-green gift, ember coal).
   */
  private readonly lockRing: THREE.Mesh;
  private readonly lockMaterial: THREE.MeshBasicMaterial;
  private locked: DeliveryHouse | null = null;

  /**
   * @param map - Processed OSM slice.
   * @param seed - Route seed (same seed → same list).
   * @param tuning - Optional overrides.
   * @param homes - Cottage lots (from the world build); deliveries go only to these when given.
   */
  constructor(
    map: GameMap,
    seed: number,
    tuning: Partial<DeliveryRouteTuning> = {},
    homes: readonly HouseSite[] = [],
  ) {
    this.tuning = { ...DEFAULT_DELIVERY_ROUTE_TUNING, ...tuning };
    const random = createSeededRandom(seed);
    const chosen = this.pick(homes.length > 0 ? homeCandidates(map, homes, this.tuning) : this.buildingCandidates(map), random);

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
      // Over the roof ridge for homes (the doorstep for fallback buildings).
      const beaconPosition = candidate.lot ? new THREE.Vector3(candidate.lot.x, 0, candidate.lot.z) : candidate.target.clone();
      beaconPosition.y = candidate.height + BEACON_LIFT;
      this.houses.push({ index, household, target: candidate.target, beaconPosition, delivered: false, lot: candidate.lot });
      this.visuals.push(this.buildBeacon(household, beaconPosition, geometry, random() * Math.PI * 2));
    });

    const ringGeometry = new THREE.RingGeometry(LOCK_RING_INNER, LOCK_RING_OUTER, 48);
    ringGeometry.rotateX(-Math.PI / 2);
    this.lockMaterial = new THREE.MeshBasicMaterial({
      color: LOCK_COLOR_NICE,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    this.lockRing = new THREE.Mesh(ringGeometry, this.lockMaterial);
    this.lockRing.name = 'AimLock';
    this.lockRing.visible = false;
    this.lockRing.renderOrder = 2;
    this.geometries.push(ringGeometry);
    this.materials.push(this.lockMaterial);
    this.group.add(this.lockRing);
    this.edgeExcluded.push(this.lockRing);
  }

  /** The house the aim lock is on (null when no throw would be guided). */
  get lockedHouse(): DeliveryHouse | null {
    return this.locked;
  }

  /**
   * Shows the aim-lock reticle on `house` (null hides it). Called every frame
   * with the house a throw would go to right now.
   */
  setLocked(house: DeliveryHouse | null): void {
    this.locked = house && !house.delivered ? house : null;
    this.lockRing.visible = this.locked !== null;
    if (!this.locked) return;
    this.lockRing.position.set(this.locked.target.x, LOCK_RING_Y, this.locked.target.z);
    this.lockMaterial.color.copy(this.locked.household === 'nice' ? LOCK_COLOR_NICE : LOCK_COLOR_NAUGHTY);
  }

  /** Houses not yet delivered to. */
  get remaining(): number {
    return this.houses.filter((house) => !house.delivered).length;
  }

  /**
   * Finds the undelivered house a throw from `origin` along `forward` should
   * go to under the aim assist: among those within `maxDistance` whose
   * bearing is within `maxAngle` of `forward`, the nearest, with houses off to
   * the side counted as further away (see {@link AHEAD_BIAS}).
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
    let bestScore = Infinity;
    const cosLimit = Math.cos(maxAngle);
    for (const house of this.houses) {
      if (house.delivered) continue;
      const dx = house.target.x - origin.x;
      const dz = house.target.z - origin.z;
      const distance = Math.hypot(dx, dz);
      if (distance > maxDistance || distance < 1e-3) continue;
      const cos = (dx * forward.x + dz * forward.z) / (distance * Math.hypot(forward.x, forward.z) || 1);
      if (cos < cosLimit) continue;
      // Nearest wins, but a house off to the side counts as a bit further than one dead ahead,
      // so the wide cone still prefers what the player is driving at.
      const score = distance * (1 + AHEAD_BIAS * (1 - cos));
      if (score < bestScore) {
        best = house;
        bestScore = score;
      }
    }
    return best;
  }

  /**
   * Finds the undelivered house a landing point hit: within `hitRadius` of its
   * doorstep target, or on/around the home itself (see {@link houseStruck}).
   *
   * @returns The house, or null for a miss.
   */
  houseAt(point: THREE.Vector3): DeliveryHouse | null {
    for (const house of this.houses) {
      if (house.delivered) continue;
      if (Math.hypot(house.target.x - point.x, house.target.z - point.z) <= this.tuning.hitRadius) return house;
    }
    return this.houseStruck(point, 0);
  }

  /**
   * Finds the undelivered home whose box (walls, roof, plus {@link LOT_MARGIN})
   * contains `point`: a thrown item touching the house counts even before it
   * reaches the snow (cottages are solid, so it would bounce away).
   *
   * @param radius - The item's radius (m), added to the margin.
   */
  houseStruck(point: THREE.Vector3, radius: number): DeliveryHouse | null {
    for (const house of this.houses) {
      const lot = house.lot;
      if (house.delivered || !lot) continue;
      const slack = LOT_MARGIN + radius;
      if (point.y > lot.height + slack) continue;
      const dx = point.x - lot.x;
      const dz = point.z - lot.z;
      // Into the box's frame: local X = (cos yaw, -sin yaw), local Z = (sin yaw, cos yaw).
      const c = Math.cos(lot.yaw);
      const sn = Math.sin(lot.yaw);
      const localX = dx * c - dz * sn;
      const localZ = dx * sn + dz * c;
      if (Math.abs(localX) <= lot.halfX + slack && Math.abs(localZ) <= lot.halfZ + slack) return house;
    }
    return null;
  }

  /** Marks a house delivered; its beacon fades out. */
  markDelivered(house: DeliveryHouse): void {
    house.delivered = true;
  }

  /**
   * Animates beacons: nice stars spin and twinkle steadily; naughty coal
   * flickers irregularly; delivered beacons shrink and fade. The aim-lock
   * ring breathes and the locked house's icon is enlarged.
   *
   * @param deltaSeconds - Frame time (0 freezes for screenshots).
   * @param elapsed - Total time (s).
   */
  update(deltaSeconds: number, elapsed: number): void {
    if (this.locked) {
      // Gentle breathing pulse so the lock reads as 'live', not a decal.
      const pulse = 1 + 0.08 * Math.sin(elapsed * 6);
      this.lockRing.scale.set(pulse, 1, pulse);
    }
    this.visuals.forEach((visual, index) => {
      const house = this.houses[index];
      if (house.delivered) visual.fade = Math.min(1, visual.fade + deltaSeconds * 2.5);
      const alive = 1 - visual.fade;
      visual.root.visible = alive > 0.01;
      if (!visual.root.visible) return;

      const t = elapsed + visual.phase;
      // The locked house's roof icon swells (aim lock; readable from far down the street, where the
      // doorstep ring is a sliver).
      const lockScale = house === this.locked ? LOCK_ICON_SCALE : 1;
      if (visual.household === 'nice') {
        // Steady: slow spin, gentle 0.9 Hz twinkle.
        visual.icon.rotation.y = t * 1.2;
        visual.icon.scale.setScalar((1 + Math.sin(t * 5.6) * 0.06) * alive * lockScale);
      } else {
        // Irregular flicker: two incommensurate sines, like a guttering coal.
        visual.icon.rotation.y = t * 0.5;
        const flicker = 0.75 + 0.25 * Math.sin(t * 13) * Math.sin(t * 7.3 + 1.1);
        visual.icon.scale.setScalar((0.95 + 0.1 * flicker) * alive * lockScale);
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
   * Fallback delivery candidates (no cottage lots): buildings near spawn
   * whose street-facing wall sits close to a drivable road.
   */
  private buildingCandidates(map: GameMap): Candidate[] {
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
            // Target sits in front of the wall, toward the road.
            const len = Math.hypot(closest.x - x, closest.y - z) || 1;
            targetX = x + ((closest.x - x) / len) * DOORSTEP_OFFSET;
            targetZ = z + ((closest.y - z) / len) * DOORSTEP_OFFSET;
          }
        }
      }
      if (bestGap > t.maxSetback || bestGap < -1) continue;
      candidates.push({ target: new THREE.Vector3(targetX, 0, targetZ), height: building.height, distanceToSpawn, lot: null });
    }
    return candidates;
  }

  /** Picks the list: first house close to spawn (else the nearest), then random picks respecting spacing. */
  private pick(candidates: Candidate[], random: () => number): Candidate[] {
    const t = this.tuning;
    const chosen: Candidate[] = [];
    if (candidates.length === 0) return chosen;
    const near = candidates.filter((c) => c.distanceToSpawn <= t.firstHouseMaxDistance);
    if (near.length > 0) chosen.push(near[Math.floor(random() * near.length)]);
    else chosen.push(candidates.reduce((a, b) => (b.distanceToSpawn < a.distanceToSpawn ? b : a)));
    for (let attempts = 0; chosen.length < t.count && attempts < 4000; attempts++) {
      const candidate = candidates[Math.floor(random() * candidates.length)];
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

  /** Builds one beacon: icon over the house plus a light column from the ground. */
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

/**
 * Delivery candidates from cottage lots: doorstep target in front of the
 * front door, beacon over the ridge. The search radius grows until there are
 * enough homes to spread the list out (downtown spawn has few houses).
 */
function homeCandidates(map: GameMap, homes: readonly HouseSite[], tuning: DeliveryRouteTuning): Candidate[] {
  const [spawnX, spawnZ] = map.meta.spawn;
  const all = homes.map((home): Candidate => {
    const box = home.collider;
    // Front door faces (sin yaw, cos yaw); the box's local Z is its depth.
    const reach = box.halfZ + DOORSTEP_OFFSET;
    const target = new THREE.Vector3(box.x + Math.sin(box.yaw) * reach, 0, box.z + Math.cos(box.yaw) * reach);
    return {
      target,
      height: box.height,
      distanceToSpawn: Math.hypot(box.x - spawnX, box.z - spawnZ),
      lot: { x: box.x, z: box.z, halfX: box.halfX, halfZ: box.halfZ, height: box.height, yaw: box.yaw },
    };
  });
  let radius = tuning.searchRadius;
  let inside = all.filter((c) => c.distanceToSpawn <= radius);
  while (inside.length < tuning.count * CANDIDATES_PER_HOUSE && inside.length < all.length) {
    radius *= SEARCH_GROWTH;
    inside = all.filter((c) => c.distanceToSpawn <= radius);
  }
  return inside;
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
