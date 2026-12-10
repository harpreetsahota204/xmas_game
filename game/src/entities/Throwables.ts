import * as THREE from 'three';
import type { ThrowItem } from '../game/RunState';
import { getToonGradient } from '../render/ToonMaterials';
import type { PhysicsWorld } from '../systems/PhysicsWorld';
import type { DeliveryHouse, DeliveryRoute } from '../world/DeliveryRoute';

/**
 * Thrown gifts and coal: Rapier rigid bodies with a light aim assist.
 *
 * A throw is a ballistic lob from Santa's seat. Under light aim assist
 * (user decision, DESIGN.md "Controls") the throw is solved to land on the
 * nearest undelivered house only if that house is roughly ahead of the
 * sleigh; otherwise it is a free lob forward that can miss. Bodies tumble,
 * bounce off walls and land on the snow; on landing (or contact near the
 * ground) the landing point is hit-tested against the route.
 *
 * Owned by Game: `throw()` on J/K, `update()` after `physics.step()`, which
 * returns the landings for the run rules and feedback to consume.
 */

/** What happened when a thrown item came to rest. */
export interface ThrowLanding {
  item: ThrowItem;
  /** The house it hit, or null for a miss. */
  house: DeliveryHouse | null;
  point: THREE.Vector3;
}

/** Throw tunables. */
export interface ThrowTuning {
  /** Max distance to an assist target (m). */
  assistRange: number;
  /** Assist cone half-angle around the sleigh's travel direction (rad). */
  assistAngle: number;
  /** Lob flight time per metre to the target (s/m), clamped below. */
  flightSecondsPerMetre: number;
  minFlightSeconds: number;
  maxFlightSeconds: number;
  /** Free-lob (no target) forward speed added to the sleigh's (m/s) and upward speed (m/s). */
  freeLobForward: number;
  freeLobUp: number;
  /** Height above the sleigh's ground point where throws start (Santa's hands, m). */
  releaseHeight: number;
  /** Seconds between throws. */
  cooldownSeconds: number;
  /** Max simultaneous items in flight. */
  maxActive: number;
  /** Seconds an item lingers after landing before it disappears. */
  lingerSeconds: number;
}

export const DEFAULT_THROW_TUNING: ThrowTuning = {
  assistRange: 45,
  assistAngle: THREE.MathUtils.degToRad(55),
  flightSecondsPerMetre: 0.035,
  minFlightSeconds: 0.45,
  maxFlightSeconds: 1.1,
  freeLobForward: 6,
  freeLobUp: 7,
  releaseHeight: 2.4,
  cooldownSeconds: 0.35,
  maxActive: 8,
  lingerSeconds: 1.2,
};

/** Gravity used by Rapier (PhysicsWorld creates the world with -9.81). */
const GRAVITY = 9.81;
/** Item collision radii (m): gift box ~0.6 m, coal lump ~0.45 m — oversized for readability. */
const GIFT_RADIUS = 0.32;
const COAL_RADIUS = 0.25;
/**
 * Touchdown: a body whose centre is within this distance of the ground (m)
 * has landed. Landing is judged at FIRST touchdown, not at rest — a ball on
 * flat ground rolls indefinitely, and where an item first lands is what a
 * delivery should count anyway.
 */
const TOUCHDOWN_CLEARANCE = 0.12;
/** Ignore touchdown in the first instants after release (s). */
const MIN_FLIGHT_BEFORE_LANDING = 0.15;
/** Items that never settle are resolved after this long (s). */
const MAX_FLIGHT_SECONDS = 4;

/** One live item. */
interface LiveItem {
  item: ThrowItem;
  handle: number;
  mesh: THREE.Object3D;
  /** Collision radius (m), for the touchdown test. */
  radius: number;
  age: number;
  /** Seconds since it landed (−1 while flying). */
  landedFor: number;
}

const scratchVelocity = new THREE.Vector3();
const scratchForward = new THREE.Vector3();
const scratchQuaternion = new THREE.Quaternion();

export class Throwables {
  readonly tuning: ThrowTuning;
  readonly group = new THREE.Group();

  private readonly live: LiveItem[] = [];
  private readonly landings: ThrowLanding[] = [];
  private readonly coalGeometry: THREE.BufferGeometry;
  private readonly coalMaterial: THREE.MeshToonMaterial;
  private cooldown = 0;

  /**
   * @param physics - Rapier world (ground slab added here).
   * @param giftModel - Gift box model to clone per throw (scaled to read at speed).
   * @param route - The shift's delivery route (assist targets + hit tests).
   * @param tuning - Optional overrides.
   */
  constructor(
    private readonly physics: PhysicsWorld,
    private readonly giftModel: THREE.Object3D,
    private route: DeliveryRoute,
    tuning: Partial<ThrowTuning> = {},
  ) {
    this.tuning = { ...DEFAULT_THROW_TUNING, ...tuning };
    physics.addGround();
    // Coal: a small dark faceted lump (the GLB is a whole pile, not a lump).
    this.coalGeometry = new THREE.IcosahedronGeometry(COAL_RADIUS * 1.15, 0);
    // Toon directly: coal meshes are created after the scene's one-time toonify pass.
    this.coalMaterial = new THREE.MeshToonMaterial({ color: 0x1d1a18, gradientMap: getToonGradient() });
  }

  /** Points throws at a new shift's route (run restart) and clears live items. */
  setRoute(route: DeliveryRoute): void {
    this.clear();
    this.route = route;
  }

  /** Whether a throw is allowed right now (cooldown and active cap). */
  get ready(): boolean {
    return this.cooldown <= 0 && this.live.length < this.tuning.maxActive;
  }

  /**
   * Throws an item from the sleigh.
   *
   * @param item - Gift (J) or coal (K).
   * @param sleighPosition - Sleigh ground point.
   * @param sleighVelocity - Sleigh velocity (m/s, horizontal).
   * @param heading - Sleigh heading (rad, 0 = -Z, clockwise +).
   * @returns The assist target, or null for a free lob.
   */
  throw(item: ThrowItem, sleighPosition: THREE.Vector3, sleighVelocity: THREE.Vector3, heading: number): DeliveryHouse | null {
    if (!this.ready) return null;
    this.cooldown = this.tuning.cooldownSeconds;
    const t = this.tuning;

    const origin = sleighPosition.clone();
    origin.y += t.releaseHeight;
    // Assist cone follows where the sleigh is travelling (its facing when slow).
    if (sleighVelocity.lengthSq() > 4) scratchForward.set(sleighVelocity.x, 0, sleighVelocity.z).normalize();
    else scratchForward.set(Math.sin(heading), 0, -Math.cos(heading));
    const target = this.route.findAssistTarget(origin, scratchForward, t.assistRange, t.assistAngle);

    if (target) {
      // Ballistic solve: land on the target after T seconds under gravity.
      const distance = Math.hypot(target.target.x - origin.x, target.target.z - origin.z);
      const flight = THREE.MathUtils.clamp(distance * t.flightSecondsPerMetre, t.minFlightSeconds, t.maxFlightSeconds);
      scratchVelocity.set(
        (target.target.x - origin.x) / flight,
        (target.target.y + 0.3 - origin.y) / flight + 0.5 * GRAVITY * flight,
        (target.target.z - origin.z) / flight,
      );
    } else {
      // Free lob: carry the sleigh's momentum plus a forward/up toss.
      scratchVelocity.copy(sleighVelocity).addScaledVector(scratchForward, t.freeLobForward);
      scratchVelocity.y = t.freeLobUp;
    }

    const radius = item === 'gift' ? GIFT_RADIUS : COAL_RADIUS;
    const handle = this.physics.addDynamicBall(origin, scratchVelocity, radius, item === 'gift' ? 0.35 : 0.1);
    const mesh = item === 'gift' ? this.giftModel.clone() : new THREE.Mesh(this.coalGeometry, this.coalMaterial);
    mesh.traverse((object) => {
      object.castShadow = true;
    });
    mesh.position.copy(origin);
    this.group.add(mesh);
    this.live.push({ item, handle, mesh, radius, age: 0, landedFor: -1 });
    return target;
  }

  /**
   * Syncs meshes to bodies, detects landings, and retires settled items.
   * Call after `physics.step()`.
   *
   * @returns Items that landed this frame (shared array, valid until next call).
   */
  update(deltaSeconds: number): readonly ThrowLanding[] {
    this.landings.length = 0;
    this.cooldown = Math.max(0, this.cooldown - deltaSeconds);

    for (let i = this.live.length - 1; i >= 0; i--) {
      const live = this.live[i];
      live.age += deltaSeconds;
      const speed = this.physics.readBody(live.handle, live.mesh.position, scratchQuaternion);
      live.mesh.quaternion.copy(scratchQuaternion);

      if (live.landedFor < 0) {
        const touchedDown =
          live.age > MIN_FLIGHT_BEFORE_LANDING && live.mesh.position.y < live.radius + TOUCHDOWN_CLEARANCE;
        if (touchedDown || live.age > MAX_FLIGHT_SECONDS || speed < 0) {
          live.landedFor = 0;
          const house = this.route.houseAt(live.mesh.position);
          this.landings.push({ item: live.item, house, point: live.mesh.position.clone() });
        }
      } else {
        live.landedFor += deltaSeconds;
        if (live.landedFor > this.tuning.lingerSeconds) {
          this.physics.removeBody(live.handle);
          this.group.remove(live.mesh);
          this.live.splice(i, 1);
        }
      }
    }
    return this.landings;
  }

  /** Removes every live item (run reset). */
  clear(): void {
    for (const live of this.live) {
      this.physics.removeBody(live.handle);
      this.group.remove(live.mesh);
    }
    this.live.length = 0;
    this.cooldown = 0;
  }

  /** Frees resources owned here (the gift model belongs to the caller). */
  dispose(): void {
    this.clear();
    this.coalGeometry.dispose();
    this.coalMaterial.dispose();
  }
}
