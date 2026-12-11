import * as THREE from 'three';
import type { ThrowItem } from '../game/RunState';
import { capBrightness, getToonGradient } from '../render/ToonMaterials';
import { DYNAMIC_BALL_LINEAR_DAMPING, type PhysicsWorld } from '../systems/PhysicsWorld';
import type { DeliveryHouse, DeliveryRoute } from '../world/DeliveryRoute';

/**
 * Thrown gifts and coal: Rapier rigid bodies with a guided aim assist.
 *
 * A throw is a lob from Santa's seat: the sleigh's momentum plus a fixed
 * toss (speed and arc). The aim lock (`aimTarget`, shown in the world as a
 * ring at the doorstep) is the nearest undelivered house within range and a
 * wide cone around the travel direction, preferring houses ahead. A throw
 * turns toward it and removes `rangeAssist` of the landing-distance error.
 * History: round 4 found a perfect ballistic solve "too easy"; rounds 5 and
 * 6 found timing-only throws "too hard", so the assist is now strong (0.9)
 * and visible, while picking gift vs coal and being in range stay the skill.
 * Bodies tumble, bounce off walls and land on the snow; hitting the home or
 * landing near its doorstep counts.
 *
 * Owned by Game: `aimTarget()` each frame for the reticle, `throw()` on J/K,
 * `update()` after `physics.step()`, which returns the landings for the run
 * rules and feedback to consume.
 */

/** What happened when a thrown item came to rest. */
/** A moving target a throw leads (Bad Santa): ground position (m), velocity (m/s) and aim height (m). */
export interface MovingTarget {
  x: number;
  z: number;
  vx: number;
  vz: number;
  height: number;
}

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
  /** Extra assist range per m/s of sleigh speed (m per m/s): fast throws need a longer lead. */
  assistRangePerSpeed: number;
  /**
   * Range assist 0..1: how much of the landing-distance error the assist
   * removes. 0 = pure momentum (timing must be exact), 1 = always lands on the
   * house. 0.5 doubles the release window while keeping timing a skill.
   */
  rangeAssist: number;
  /** Assist cone half-angle around the sleigh's travel direction (rad). */
  assistAngle: number;
  /** Horizontal toss speed added to the sleigh's momentum (m/s). */
  tossSpeed: number;
  /** Upward toss speed (m/s); with the release height this fixes the flight time (~1.5 s). */
  tossUp: number;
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
  assistRangePerSpeed: 2.2, // 22 m/s -> 93 m, 42 m/s (boost) -> 137 m
  // r4: timing-only throws 'too hard' once boost raised speeds (0.5); r5: still 'too hard' (measured
  // ~10 m / 0.45 s release window at 79 km/h) -> 0.75 roughly doubles the window.
  // r6: 'still too hard, can we guide it more' -> 0.9, with the aim-lock reticle showing the target.
  rangeAssist: 0.9,
  // r6: houses sit beside the street, so a 30° cone missed the one being passed; 70° locks onto it.
  assistAngle: THREE.MathUtils.degToRad(70),
  tossSpeed: 9,
  tossUp: 6,
  releaseHeight: 2.4,
  cooldownSeconds: 0.35,
  maxActive: 8,
  lingerSeconds: 1.2,
};

/** Max linear channel of a thrown gift's shaded colour: just under the bloom threshold (1.05). */
const GIFT_BRIGHTNESS_CAP = 1.0;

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
/** Items that never settle are resolved after this long (s): long enough for a drop from the 85 m flight ceiling (~4.8 s). */
const MAX_FLIGHT_SECONDS = 8;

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
  /** Centre last frame: strikes test the segment flown since, so a fast throw can't skip through a target. */
  previous: THREE.Vector3;
}

/** Fastball throws at a moving target: speed (m/s) and flight-time clamp (s). */
const FASTBALL_SPEED = 32;
const FASTBALL_MIN_FLIGHT = 0.2;
const FASTBALL_MAX_FLIGHT = 1.2;
const scratchStrike = new THREE.Vector3();
const scratchVelocity = new THREE.Vector3();
const scratchForward = new THREE.Vector3();
const scratchToss = new THREE.Vector3();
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
    // A gift leaves Santa's hand centimetres from the sleigh's lantern light, where inverse-square
    // falloff burned it white and bloomed it into a glowing box. Capped under the bloom threshold
    // it keeps its wrapping colours (clones share these materials, so this runs once).
    giftModel.traverse((object) => {
      if (object instanceof THREE.Mesh) capBrightness(object.material as THREE.Material, GIFT_BRIGHTNESS_CAP);
    });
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
   * The house a throw released now would be assisted toward (the aim lock),
   * or null for a free lob. Game shows it as the reticle every frame.
   *
   * @param sleighPosition - Sleigh ground point.
   * @param sleighVelocity - Sleigh velocity (m/s, horizontal).
   * @param heading - Sleigh heading (rad, 0 = -Z, clockwise +).
   */
  aimTarget(sleighPosition: THREE.Vector3, sleighVelocity: THREE.Vector3, heading: number): DeliveryHouse | null {
    const t = this.tuning;
    // Assist cone follows where the sleigh is travelling (its facing when slow).
    if (sleighVelocity.lengthSq() > 4) scratchForward.set(sleighVelocity.x, 0, sleighVelocity.z).normalize();
    else scratchForward.set(Math.sin(heading), 0, -Math.cos(heading));
    const range = t.assistRange + t.assistRangePerSpeed * Math.hypot(sleighVelocity.x, sleighVelocity.z);
    return this.route.findAssistTarget(sleighPosition, scratchForward, range, t.assistAngle);
  }

  /**
   * Throws an item from the sleigh.
   *
   * @param item - Gift (J) or coal (K).
   * @param sleighPosition - Sleigh ground point.
   * @param sleighVelocity - Sleigh velocity (m/s, horizontal).
   * @param heading - Sleigh heading (rad, 0 = -Z, clockwise +).
   * @param moving - Lead this target instead of a house (coal at Bad Santa): fully aimed.
   * @returns The assist target, or null for a free lob (or a moving target).
   */
  throw(
    item: ThrowItem,
    sleighPosition: THREE.Vector3,
    sleighVelocity: THREE.Vector3,
    heading: number,
    moving: MovingTarget | null = null,
  ): DeliveryHouse | null {
    if (!this.ready) return null;
    this.cooldown = this.tuning.cooldownSeconds;
    const t = this.tuning;

    const origin = sleighPosition.clone();
    origin.y += t.releaseHeight;
    if (moving) {
      this.launchAt(item, origin, moving);
      return null;
    }
    const target = this.aimTarget(sleighPosition, sleighVelocity, heading);

    // Toss direction: toward the assist target if there is one, else forward
    // (the travel direction aimTarget just left in scratchForward).
    if (target) {
      scratchToss.set(target.target.x - origin.x, 0, target.target.z - origin.z).normalize();
    } else {
      scratchToss.copy(scratchForward);
    }
    // Momentum + fixed toss: the arc is never solved, so an unassisted lob's
    // landing depends on speed and release timing.
    scratchVelocity.copy(sleighVelocity).addScaledVector(scratchToss, t.tossSpeed);
    scratchVelocity.y = t.tossUp;
    const radius = item === 'gift' ? GIFT_RADIUS : COAL_RADIUS;
    if (target && t.rangeAssist > 0) {
      // Partial range assist: the vertical toss fixes the flight time T; the
      // horizontal velocity that would land exactly on the house is
      // (target - origin) / T. Blending toward it removes `rangeAssist` of
      // the distance error — a wider release window, but timing still counts.
      const drop = origin.y - radius;
      const flight = (t.tossUp + Math.sqrt(t.tossUp * t.tossUp + 2 * GRAVITY * drop)) / GRAVITY;
      // Air drag: with damping c a launch speed v covers v·(1 − e^(−cT))/c, so scale up to
      // cover the full distance (long throws otherwise fell 2-5 m short).
      const c = DYNAMIC_BALL_LINEAR_DAMPING;
      const dragBoost = (c * flight) / (1 - Math.exp(-c * flight));
      const exactX = ((target.target.x - origin.x) / flight) * dragBoost;
      const exactZ = ((target.target.z - origin.z) / flight) * dragBoost;
      scratchVelocity.x += (exactX - scratchVelocity.x) * t.rangeAssist;
      scratchVelocity.z += (exactZ - scratchVelocity.z) * t.rangeAssist;
    }

    this.spawn(item, origin, scratchVelocity);
    return target;
  }

  /**
   * Fires an item straight at a moving target, fastball style: a short,
   * flat flight (≈ FASTBALL_SPEED) so a pursuer can't close the gap before
   * it arrives (a lob led an oncoming chaser onto the sleigh itself). The
   * target is led by the flight time (two passes) and the launch velocity
   * solved for that time, gravity and drag included.
   */
  private launchAt(item: ThrowItem, origin: THREE.Vector3, moving: MovingTarget): void {
    let aimX = moving.x;
    let aimZ = moving.z;
    let flight = 0;
    for (let pass = 0; pass < 2; pass++) {
      const distance = Math.hypot(aimX - origin.x, moving.height - origin.y, aimZ - origin.z);
      flight = Math.min(FASTBALL_MAX_FLIGHT, Math.max(FASTBALL_MIN_FLIGHT, distance / FASTBALL_SPEED));
      aimX = moving.x + moving.vx * flight;
      aimZ = moving.z + moving.vz * flight;
    }
    const c = DYNAMIC_BALL_LINEAR_DAMPING;
    const dragBoost = (c * flight) / (1 - Math.exp(-c * flight));
    const rise = moving.height - origin.y + 0.5 * GRAVITY * flight * flight;
    scratchVelocity.set((aimX - origin.x) / flight, rise / flight, (aimZ - origin.z) / flight).multiplyScalar(dragBoost);
    this.spawn(item, origin, scratchVelocity);
  }

  /** Adds a thrown item's physics ball and mesh. */
  private spawn(item: ThrowItem, origin: THREE.Vector3, velocity: THREE.Vector3): void {
    const radius = item === 'gift' ? GIFT_RADIUS : COAL_RADIUS;
    const handle = this.physics.addDynamicBall(origin, velocity, radius, item === 'gift' ? 0.35 : 0.1);
    const mesh = item === 'gift' ? this.giftModel.clone() : new THREE.Mesh(this.coalGeometry, this.coalMaterial);
    mesh.traverse((object) => {
      object.castShadow = true;
    });
    mesh.position.copy(origin);
    this.group.add(mesh);
    this.live.push({ item, handle, mesh, radius, age: 0, landedFor: -1, previous: origin.clone() });
  }

  /**
   * Checks the items of one kind still in the air against an upright
   * cylinder (Bad Santa on his snowmobile). The first one inside is spent
   * there: it stops counting as a throw (no house landing) and lingers.
   *
   * @returns The hit point (shared vector, valid until the next call), or null.
   */
  strikeInFlight(item: ThrowItem, x: number, z: number, radius: number, top: number): THREE.Vector3 | null {
    for (const live of this.live) {
      if (live.landedFor >= 0 || live.item !== item) continue;
      // Closest point to the cylinder's axis on the segment flown this frame.
      const a = live.previous;
      const b = live.mesh.position;
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const length2 = dx * dx + dz * dz;
      const s = length2 > 1e-9 ? Math.min(1, Math.max(0, ((x - a.x) * dx + (z - a.z) * dz) / length2)) : 1;
      scratchStrike.lerpVectors(a, b, s);
      if (scratchStrike.y > top + live.radius) continue;
      if (Math.hypot(scratchStrike.x - x, scratchStrike.z - z) > radius + live.radius) continue;
      live.landedFor = 0;
      return scratchStrike;
    }
    return null;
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
      live.previous.copy(live.mesh.position);
      const speed = this.physics.readBody(live.handle, live.mesh.position, scratchQuaternion);
      live.mesh.quaternion.copy(scratchQuaternion);

      if (live.landedFor < 0) {
        const touchedDown =
          live.age > MIN_FLIGHT_BEFORE_LANDING && live.mesh.position.y < live.radius + TOUCHDOWN_CLEARANCE;
        // Hitting a delivery home itself (walls, roof) counts at once: cottages are solid and would
        // otherwise bounce the item away from the doorstep (playtest round 5: "targeting too hard").
        const struck = live.age > MIN_FLIGHT_BEFORE_LANDING ? this.route.houseStruck(live.mesh.position, live.radius) : null;
        if (struck || touchedDown || live.age > MAX_FLIGHT_SECONDS || speed < 0) {
          live.landedFor = 0;
          const house = struck ?? this.route.houseAt(live.mesh.position);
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

  /**
   * Visits each item still in the air (the VFX trail follows these).
   *
   * @param visit - Called with the item kind and its current centre (do not keep the vector).
   */
  forEachInFlight(visit: (item: ThrowItem, position: THREE.Vector3) => void): void {
    for (const live of this.live) if (live.landedFor < 0) visit(live.item, live.mesh.position);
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
