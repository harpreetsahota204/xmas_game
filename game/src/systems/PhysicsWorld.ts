import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';

/**
 * Rapier-backed static collision world for the kinematic sleigh.
 *
 * Architecture (see TECH.md): the sleigh is NOT a Rapier rigid body. It is a
 * custom kinematic vehicle that asks this module two questions every frame:
 *
 * - {@link PhysicsWorld.sweepSphere}: "if I move my collision sphere from A to
 *   B, where do I first touch a building, and what is the wall normal there?"
 * - {@link PhysicsWorld.penetration}: "am I currently overlapping a building,
 *   and which way (and how far) do I push out?" This must also work when the
 *   sphere is entirely inside a building (teleport, spawn, a missed sweep),
 *   which a plain sphere-vs-surface contact cannot do on a hollow trimesh.
 *
 * Rapier also owns gravity and a fixed-step accumulator so that M2 can add
 * thrown gifts/coal as dynamic bodies through {@link PhysicsWorld.rapierWorld}
 * without touching the sleigh code.
 *
 * Query strategy: all static geometry arrives as a handful of big trimesh
 * colliders (one per {@link PhysicsWorld.addStaticMesh} call; in practice one
 * for the whole merged building district). Queries therefore go straight to
 * the collider-level API (`Collider.castShape`, `projectPoint`, `castRay`,
 * `castRayAndGetNormal`, `contactShape`), which runs against the trimesh's
 * internal BVH and — unlike the `World.*` queries — accepts a `target`
 * result object, so no JS result objects are allocated per call. It also
 * needs no broad-phase update, so queries work right after
 * {@link PhysicsWorld.addStaticMesh} without a `world.step()`. A cheap
 * JS-side AABB rejection per collider skips the WASM call entirely when the
 * query is nowhere near.
 *
 * World model assumption: the static world is ground-standing extrusions
 * (building prisms), with nothing overhanging open space. That makes "is
 * this point inside a building?" exactly "is there any surface straight
 * above it?" (see {@link PhysicsWorld.penetration}).
 *
 * Shared results: {@link SweepHit} and {@link Penetration} objects returned by
 * the queries are owned by this instance and overwritten by the next call of
 * the same query. Read (or copy) them before calling again.
 *
 * Allocation note: this module allocates nothing per query. Rapier's own JS
 * glue still creates a few short-lived wasm-bindgen handles per call (input
 * vectors and the raw ball shape), which it frees eagerly; that is internal
 * to Rapier 0.21's public API and cannot be avoided from the outside.
 */

/** Result of a sphere sweep; reused across calls (no per-call allocation). */
export interface SweepHit {
  /** 0..1 along from→to where contact occurs. */
  fraction: number;
  /** Sphere centre just before contact (backed off a small skin, e.g. 0.02 m). */
  readonly safePosition: THREE.Vector3;
  /** Unit surface normal at contact, pointing away from the world surface (toward the sphere). */
  readonly normal: THREE.Vector3;
}

/** Result of a penetration query; reused across calls. */
export interface Penetration {
  /** Metres of overlap (> 0 when penetrating). */
  depth: number;
  /** Unit direction to push the sphere out. */
  readonly normal: THREE.Vector3;
}

/** A ground-standing oriented box for {@link PhysicsWorld.addStaticBoxes}. */
export interface StaticBox {
  /** Centre on the ground (m). */
  readonly x: number;
  readonly z: number;
  /** Half extents along the box's own X / Z axes (m). */
  readonly halfX: number;
  readonly halfZ: number;
  /** Height above the ground (m). */
  readonly height: number;
  /** Rotation about +Y (rad): the box's +Z axis points along (sin yaw, cos yaw). */
  readonly yaw: number;
}

/**
 * Triangles of a box whose 8 corners are indexed by bits (x: 1, z: 2, top: 4),
 * wound outward (counter-clockwise seen from outside).
 */
const BOX_TRIANGLES: readonly number[] = [
  0, 1, 3, 0, 3, 2, // bottom (y = 0), facing down
  4, 6, 7, 4, 7, 5, // top, facing up
  0, 4, 5, 0, 5, 1, // -Z side
  2, 3, 7, 2, 7, 6, // +Z side
  0, 2, 6, 0, 6, 4, // -X side
  1, 5, 7, 1, 7, 3, // +X side
];

/** Fixed simulation step for dynamic bodies (M2 gifts/coal), in seconds. */
const FIXED_STEP_SECONDS = 1 / 60;
/**
 * Largest frame delta fed into the accumulator per {@link PhysicsWorld.step}
 * call, in seconds. Caps catch-up work after a tab switch or a hitch at six
 * fixed steps instead of a "spiral of death".
 */
const MAX_FRAME_DELTA_SECONDS = 0.1;
/** World gravity, m/s² along -y (Earth; the arcade feel lives in the sleigh model, not here). */
const GRAVITY_Y = -9.81;

/**
 * Clearance (metres) kept between the swept sphere and the surface it hit.
 * Leaving a small gap means the next frame's sweep starts cleanly outside
 * the wall instead of in touching contact, which keeps sliding stable.
 */
const SWEEP_SKIN = 0.02;
/**
 * Lower bound on |cos| between the sweep direction and the hit normal when
 * converting {@link SWEEP_SKIN} (a perpendicular gap) into a back-off
 * distance along the motion. Grazing hits would otherwise back off by an
 * unbounded amount; 0.2 caps the back-off at 5x the skin (0.1 m).
 */
const MIN_SKIN_COSINE = 0.2;
/** Sweeps shorter than this (metres) are treated as "not moving" and report no hit. */
const MIN_SWEEP_LENGTH = 1e-6;
/**
 * Below this distance (metres) between the sphere centre and its closest
 * surface point, the centre-to-surface direction is numerically meaningless,
 * so the penetration normal falls back to Rapier's contact normal.
 */
const DEGENERATE_DISTANCE = 1e-5;

/**
 * How far (metres) the inside test looks straight up for a roof. Taller
 * than any building in the district (the tallest OSM height is well under
 * 200 m) with headroom.
 */
const INSIDE_RAY_LENGTH = 1000;
/**
 * Longest exit (metres) the inside push-out searches for along one
 * direction. Covers the deepest point of the largest warehouse footprint.
 */
const MAX_EXIT_SEARCH = 500;
/**
 * Step (metres) past a crossed surface at which the exit search re-tests
 * "still inside?". Must exceed float32 noise at district coordinates
 * (~1e-4 m at 1 km) yet stay thinner than any real gap between buildings.
 */
const EXIT_PROBE_STEP = 0.01;
/**
 * Maximum surfaces one exit ray may cross. Abutting OSM buildings leave
 * coincident internal walls inside the merged mesh; each one crossed costs
 * one step. Eight covers a row of warehouses; beyond that the direction is
 * abandoned (other directions still compete).
 */
const MAX_EXIT_CROSSINGS = 8;
/**
 * Number of horizontal exit directions sampled (evenly spaced). Each ray
 * that hits a wall yields that wall's exact perpendicular distance, so the
 * nearest wall is found exactly unless it is narrower than the 45° gaps
 * between rays at that range.
 */
const HORIZONTAL_EXIT_DIRECTIONS = 8;
/** Below this |cos| between an exit ray and the wall it crosses, the hit is too grazing to trust. */
const MIN_EXIT_COSINE = 0.05;

/**
 * Trimesh flags verified against the 0.21 typings (`TriMeshFlags` in
 * `geometry/shape.d.ts`):
 *
 * - `FIX_INTERNAL_EDGES` (= 144, which includes `MERGE_DUPLICATE_VERTICES`)
 *   — welds the bit-identical duplicate vertices of the non-indexed merged
 *   geometry into a connected mesh (every building vertex goes through the
 *   same `rotateX`, so shared corners match exactly and no JS-side
 *   `mergeVertices` pass is needed) and, for M2, suppresses "ghost" contacts
 *   on internal edges so gifts slide over roofs without bumping.
 * - `DELETE_DEGENERATE_TRIANGLES` / `DELETE_DUPLICATE_TRIANGLES` — drop
 *   zero-area slivers and exact duplicate faces from the OSM data.
 *
 * Deliberately NOT used: `ORIENTED`. It makes `projectPoint` report
 * `isInside` from pseudo-normals, but on the merged district it misclassifies
 * ~1.5–4.5% of interior points: abutting buildings contribute coincident,
 * opposite-facing wall triangles, and whichever one the projection picks
 * decides the answer. The ray-based inside test used instead was 20,000 /
 * 20,000 correct against footprint ground truth.
 */
const STATIC_TRIMESH_FLAGS =
  RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES |
  RAPIER.TriMeshFlags.DELETE_DEGENERATE_TRIANGLES |
  RAPIER.TriMeshFlags.DELETE_DUPLICATE_TRIANGLES;

/** Identity rotation passed to every query (the ball is rotation-invariant). */
const IDENTITY_ROTATION: RAPIER.Rotation = { x: 0, y: 0, z: 0, w: 1 };
/** Zero velocity: static colliders do not move during a sweep. */
const ZERO_VELOCITY: RAPIER.Vector = { x: 0, y: 0, z: 0 };
/** World up. */
const UP = new THREE.Vector3(0, 1, 0);
/** Unit horizontal exit directions, evenly spaced around the compass. */
const EXIT_DIRECTIONS: readonly THREE.Vector3[] = Array.from(
  { length: HORIZONTAL_EXIT_DIRECTIONS },
  (_, i) => {
    const angle = (i / HORIZONTAL_EXIT_DIRECTIONS) * Math.PI * 2;
    return new THREE.Vector3(Math.cos(angle), 0, Math.sin(angle));
  },
);

/**
 * Shared in-flight promise for the one-time WASM initialisation, so several
 * `PhysicsWorld.create()` calls (or HMR re-runs) only decode and instantiate
 * the inlined module once.
 */
let rapierInit: Promise<void> | null = null;

/**
 * Initialises Rapier's WASM module exactly once per page.
 *
 * @returns A promise that resolves when Rapier is ready.
 */
function ensureRapier(): Promise<void> {
  if (!rapierInit) {
    rapierInit = RAPIER.init().catch((error: unknown) => {
      // Allow a later retry instead of caching the failure forever.
      rapierInit = null;
      throw error;
    });
  }
  return rapierInit;
}

/** One static trimesh collider plus its world-space bounds for cheap rejection. */
interface StaticEntry {
  /** The fixed Rapier collider (no parent body: identity transform). */
  collider: RAPIER.Collider;
  /** World-space AABB of the source geometry. */
  bounds: THREE.Box3;
}

/** Mutable implementation of {@link SweepHit}. */
interface MutableSweepHit extends SweepHit {
  fraction: number;
}

/** Mutable implementation of {@link Penetration}. */
interface MutablePenetration extends Penetration {
  depth: number;
}

/**
 * Static collision world (Rapier) for sphere sweeps and push-out queries,
 * plus a fixed-step simulation clock for future dynamic bodies.
 *
 * Create with {@link PhysicsWorld.create}; feed it the merged building
 * geometry with {@link PhysicsWorld.addStaticMesh}.
 */
export class PhysicsWorld {
  /** The Rapier world: owns the static colliders and (from M2) dynamic bodies. */
  private readonly world: RAPIER.World;
  /** Static colliders added via {@link addStaticMesh}, with their bounds. */
  private readonly statics: StaticEntry[] = [];
  /** Running triangle count across all static meshes. */
  private triangleCount = 0;
  /** Unconsumed simulation time, in seconds (always < one fixed step after {@link step}). */
  private accumulator = 0;
  /** Set by {@link dispose}; queries on a disposed world report nothing. */
  private disposed = false;
  /** Whether the ground slab collider exists (see addGround). */
  private groundAdded = false;

  // ---- Reused query state (zero per-call allocation) -----------------------

  /** The swept / overlapped ball; its radius is rewritten per query. */
  private readonly ball = new RAPIER.Ball(1);
  /** Rapier writes shape-cast results here (`target` argument). */
  private readonly castHit = new RAPIER.ShapeCastHit(
    0,
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
  );
  /** Rapier writes point projections here (`target` argument). */
  private readonly projection = new RAPIER.PointProjection({ x: 0, y: 0, z: 0 }, false);
  /** Rapier writes contact results here (`target` argument). */
  private readonly contact = new RAPIER.ShapeContact(
    0,
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
  );
  /** Origin of {@link insideRay}; mutated per query (Rapier reads it by reference). */
  private readonly insideOrigin = new THREE.Vector3();
  /** Vertical ray of the inside test; its direction is the constant {@link UP}. */
  private readonly insideRay = new RAPIER.Ray(this.insideOrigin, UP);
  /** Origin of {@link groundRay}; mutated per query. */
  private readonly groundOrigin = new THREE.Vector3();
  /** Straight-down ray for {@link groundHeightBelow}. */
  private readonly groundRay = new RAPIER.Ray(this.groundOrigin, { x: 0, y: -1, z: 0 });
  /** Origin of {@link exitRay}; mutated per query. */
  private readonly exitOrigin = new THREE.Vector3();
  /** Direction of {@link exitRay}; mutated per query. */
  private readonly exitDirection = new THREE.Vector3();
  /** Ray used by the inside push-out search (separate from {@link insideRay}, which runs interleaved). */
  private readonly exitRay = new RAPIER.Ray(this.exitOrigin, this.exitDirection);
  /** Rapier writes exit-ray hits here (`target` argument). */
  private readonly exitHit = new RAPIER.RayIntersection(0, { x: 0, y: 0, z: 0 });
  /** Normal of the surface where the last {@link exitDistance} left the solid (faces against the ray). */
  private readonly exitFaceNormal = new THREE.Vector3();
  /** Scratch probe point for the exit search. */
  private readonly probe = new THREE.Vector3();
  /** Sweep displacement (to - from); passed to Rapier as the ball's velocity. */
  private readonly motion = new THREE.Vector3();
  /** Unit sweep direction. */
  private readonly direction = new THREE.Vector3();
  /** Scratch vector for the centre-to-surface offset in {@link penetration}. */
  private readonly offset = new THREE.Vector3();
  /** Scratch AABB of the current query volume. */
  private readonly queryBounds = new THREE.Box3();
  /** Shared result of {@link sweepSphere}. */
  private readonly sweepResult: MutableSweepHit = {
    fraction: 0,
    safePosition: new THREE.Vector3(),
    normal: new THREE.Vector3(),
  };
  /** Shared result of {@link penetration}. */
  private readonly penetrationResult: MutablePenetration = {
    depth: 0,
    normal: new THREE.Vector3(),
  };

  /** Use {@link PhysicsWorld.create}; the WASM module must be initialised first. */
  private constructor() {
    this.world = new RAPIER.World({ x: 0, y: GRAVITY_Y, z: 0 });
    this.world.timestep = FIXED_STEP_SECONDS;
  }

  /**
   * Initialises the Rapier WASM module (once per page) and creates the world
   * (gravity -9.81 m/s² on y, fixed 1/60 s timestep).
   *
   * @returns A ready, empty physics world.
   */
  static async create(): Promise<PhysicsWorld> {
    await ensureRapier();
    return new PhysicsWorld();
  }

  /**
   * The underlying Rapier world, for M2 systems that add dynamic bodies
   * (thrown gifts/coal). Static colliders should still go through
   * {@link addStaticMesh} so queries see them.
   */
  get rapierWorld(): RAPIER.World {
    return this.world;
  }

  /**
   * Adds a fixed trimesh collider from world-space geometry (indexed or
   * non-indexed). The geometry's own transform is ignored: positions must
   * already be in world space, as WorldBuilder's merged meshes are.
   *
   * The geometry is copied; it can be disposed or mutated afterwards.
   *
   * @param geometry - Triangle geometry with a `position` attribute.
   * @throws Error if the geometry has no position attribute.
   */
  addStaticMesh(geometry: THREE.BufferGeometry): void {
    const position = geometry.getAttribute('position');
    if (!position) throw new Error('PhysicsWorld.addStaticMesh: geometry has no position attribute.');
    const vertexCount = position.count;
    if (vertexCount < 3) return;

    // Stage 1: copy positions into a tightly packed Float32Array. getX/Y/Z
    // handles interleaved and non-float attributes uniformly.
    const vertices = new Float32Array(vertexCount * 3);
    for (let i = 0; i < vertexCount; i++) {
      vertices[i * 3] = position.getX(i);
      vertices[i * 3 + 1] = position.getY(i);
      vertices[i * 3 + 2] = position.getZ(i);
    }

    // Stage 2: indices. Non-indexed geometry gets the identity index buffer;
    // Rapier's MERGE_DUPLICATE_VERTICES (implied by FIX_INTERNAL_EDGES) then
    // welds the coincident corners so the mesh is connected.
    const sourceIndex = geometry.getIndex();
    let indices: Uint32Array;
    if (sourceIndex) {
      indices = new Uint32Array(sourceIndex.count - (sourceIndex.count % 3));
      for (let i = 0; i < indices.length; i++) indices[i] = sourceIndex.getX(i);
    } else {
      indices = new Uint32Array(vertexCount - (vertexCount % 3));
      for (let i = 0; i < indices.length; i++) indices[i] = i;
    }
    if (indices.length < 3) return;

    // Stage 3: a parentless collider is fixed at the identity transform, so
    // its local space is world space (query witnesses/normals need no transform).
    const collider = this.world.createCollider(
      RAPIER.ColliderDesc.trimesh(vertices, indices, STATIC_TRIMESH_FLAGS),
    );

    // Bounds from the packed copy (works for interleaved sources too).
    const bounds = new THREE.Box3().setFromBufferAttribute(new THREE.BufferAttribute(vertices, 3));
    this.statics.push({ collider, bounds });
    this.triangleCount += indices.length / 3;
  }

  /**
   * Adds ground-standing oriented boxes (e.g. the cottages that replace
   * small OSM houses) as ONE fixed trimesh collider: 12 triangles per box,
   * world-space vertices, identity transform.
   *
   * One trimesh rather than a Rapier cuboid per box keeps the query loop at
   * one AABB test for the whole set (a cuboid per house would be ~1,000
   * statics entries per query) and keeps the "world is ground-standing
   * extrusions" model every query relies on: a box is a prism, so the
   * roof-above inside test and the exit search work unchanged.
   *
   * @param boxes - Boxes on the ground (y = 0 up to `height`).
   */
  addStaticBoxes(boxes: readonly StaticBox[]): void {
    if (boxes.length === 0) return;
    const geometry = new THREE.BufferGeometry();
    const positions = new Float32Array(boxes.length * 8 * 3);
    const indices = new Uint32Array(boxes.length * BOX_TRIANGLES.length);
    boxes.forEach((box, b) => {
      // Model +X in world space is (cos yaw, -sin yaw); +Z is (sin yaw, cos yaw).
      const cos = Math.cos(box.yaw);
      const sin = Math.sin(box.yaw);
      for (let corner = 0; corner < 8; corner++) {
        const sx = corner & 1 ? 1 : -1;
        const sz = corner & 2 ? 1 : -1;
        const lx = sx * box.halfX;
        const lz = sz * box.halfZ;
        const o = (b * 8 + corner) * 3;
        positions[o] = box.x + lx * cos + lz * sin;
        positions[o + 1] = corner & 4 ? box.height : 0;
        positions[o + 2] = box.z - lx * sin + lz * cos;
      }
      for (let i = 0; i < BOX_TRIANGLES.length; i++) indices[b * BOX_TRIANGLES.length + i] = b * 8 + BOX_TRIANGLES[i];
    });
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    this.addStaticMesh(geometry);
    geometry.dispose();
  }

  /**
   * Height of the first solid surface straight below (x, fromY, z): a roof
   * when over a building or cottage, else 0 (the snow). Lets the flying rig
   * land on rooftops (playtest round 5).
   *
   * @param x - World X.
   * @param z - World Z.
   * @param fromY - Ray start height; surfaces above it are ignored.
   * @returns Surface height in metres (≥ 0).
   */
  groundHeightBelow(x: number, z: number, fromY: number): number {
    if (fromY <= 0) return 0;
    this.groundOrigin.set(x, fromY, z);
    let best = 0;
    for (const entry of this.statics) {
      const b = entry.bounds;
      if (x < b.min.x || x > b.max.x || z < b.min.z || z > b.max.z || b.max.y <= best) continue;
      // solid = false: hollow surfaces, so the first crossing below is the roof.
      const toi = entry.collider.castRay(this.groundRay, fromY - best, false);
      if (toi >= 0) best = Math.max(best, fromY - toi);
    }
    return best;
  }

  /**
   * Sweeps a sphere from→to against static colliders.
   *
   * Stops at the earliest contact across all colliders. A sphere that starts
   * overlapping a wall but moves away from it is not reported (Rapier's
   * `stopAtPenetration = false`), so sliding out of a shallow overlap works;
   * use {@link penetration} to resolve overlaps explicitly.
   *
   * @param from - Sphere centre at the start of the move (world space).
   * @param to - Sphere centre at the end of the move (world space).
   * @param radius - Sphere radius in metres.
   * @returns The shared {@link SweepHit} (overwritten by the next call), or
   *   null if the path is clear.
   */
  sweepSphere(from: THREE.Vector3, to: THREE.Vector3, radius: number): SweepHit | null {
    if (this.disposed) return null;
    const motion = this.motion.subVectors(to, from);
    const length = motion.length();
    if (length < MIN_SWEEP_LENGTH) return null;

    // Stage 1: AABB of the whole swept volume, for per-collider rejection.
    const sweptBounds = this.queryBounds;
    sweptBounds.min.copy(from).min(to).subScalar(radius);
    sweptBounds.max.copy(from).max(to).addScalar(radius);

    this.ball.radius = radius;
    const result = this.sweepResult;
    let bestFraction = Number.POSITIVE_INFINITY;

    for (const entry of this.statics) {
      if (!entry.bounds.intersectsBox(sweptBounds)) continue;

      // Stage 2: time-of-impact cast. The collider is static (zero velocity);
      // the ball moves by `motion` per unit time, so maxToi = 1 spans exactly
      // from→to and time_of_impact is the 0..1 fraction. targetDistance = 0
      // reports true contact (the skin is applied below).
      const hit = entry.collider.castShape(
        ZERO_VELOCITY,
        this.ball,
        from,
        IDENTITY_ROTATION,
        motion,
        0,
        1,
        false,
        this.castHit,
      );
      if (!hit || hit.time_of_impact >= bestFraction) continue;

      bestFraction = hit.time_of_impact;
      // normal1 is the outward normal on the collider (first shape) in its
      // local space, which is world space for a parentless collider: it
      // points away from the wall, toward the sphere.
      result.normal.set(hit.normal1.x, hit.normal1.y, hit.normal1.z);
    }

    if (bestFraction === Number.POSITIVE_INFINITY) return null;

    const direction = this.direction.copy(motion).divideScalar(length);
    // A hit at toi = 0 (starting in contact) can carry a zero normal; the
    // best available answer is "straight back along the motion".
    if (result.normal.lengthSq() < 1e-12) result.normal.copy(direction).negate();
    else result.normal.normalize();

    // Stage 3: back off along the motion so the sphere ends SWEEP_SKIN away
    // from the surface (perpendicular gap = back-off * |cos|), never behind
    // the start point.
    const travelled = bestFraction * length;
    const cosine = Math.max(Math.abs(direction.dot(result.normal)), MIN_SKIN_COSINE);
    const backOff = Math.min(SWEEP_SKIN / cosine, travelled);
    result.fraction = bestFraction;
    result.safePosition.copy(from).addScaledVector(direction, travelled - backOff);
    return result;
  }

  /**
   * Tests whether a sphere at `center` overlaps static geometry and, if so,
   * how to push it out.
   *
   * Two cases, split by a ray-based inside test (Rapier trimeshes are
   * hollow, so "inside" has to be computed):
   *
   * 1. Centre outside every building: `Collider.projectPoint(center, false)`
   *    gives the closest surface point; if it is nearer than `radius`, push
   *    along (centre − surface point) by `radius − distance`. This is the
   *    common case (grazing a wall, landing on a roof edge).
   * 2. Centre inside a building (any depth): find the shortest way out of
   *    the solid — up through the roof, or horizontally through the nearest
   *    wall — and push by that distance plus `radius`. The ground is not an
   *    exit, so building floors are never chosen.
   *
   * Why not just the closest surface point in case 2: abutting OSM buildings
   * leave coincident internal walls inside the merged mesh, so "nearest
   * surface" can be a wall that leads into the neighbouring building, and
   * repeated pushes ping-pong between the two. Case 2 instead marches each
   * exit ray through internal walls until it reaches open air.
   *
   * The result is a single best direction. A sphere wedged in a gap
   * narrower than its diameter, or pushed out next to another wall, may
   * still overlap afterwards; call again (a few iterations) to settle.
   *
   * @param center - Sphere centre (world space).
   * @param radius - Sphere radius in metres.
   * @returns The shared {@link Penetration} (overwritten by the next call),
   *   or null if the sphere is clear of all static geometry.
   */
  penetration(center: THREE.Vector3, radius: number): Penetration | null {
    if (this.disposed) return null;
    const result = this.penetrationResult;
    let bestDepth = 0;

    for (const entry of this.statics) {
      // Stage 1: AABB rejection. A centre outside the collider's bounds by
      // more than `radius` can neither touch nor be inside it.
      if (entry.bounds.distanceToPoint(center) > radius) continue;

      // Stage 2: inside test, then the deep (inside) push-out search.
      if (this.isInside(entry, center)) {
        const depth = this.insideExit(entry, center, radius, bestDepth);
        if (depth > bestDepth) bestDepth = depth;
        continue;
      }

      // Stage 3: outside — closest surface point (hollow projection).
      const projection = entry.collider.projectPoint(center, false, this.projection);
      if (!projection) continue;
      const offset = this.offset.set(
        center.x - projection.point.x,
        center.y - projection.point.y,
        center.z - projection.point.z,
      );
      const distance = offset.length();
      const depth = radius - distance;
      if (depth <= bestDepth) continue;

      if (distance > DEGENERATE_DISTANCE) {
        // Push away from the surface point.
        result.normal.copy(offset).divideScalar(distance);
      } else {
        // Stage 4 (rare): centre on the surface, direction undefined. Ask
        // Rapier for the sphere contact; normal1 is the collider's outward
        // normal (world space), i.e. the push-out direction.
        this.ball.radius = radius;
        const contact = entry.collider.contactShape(
          this.ball,
          center,
          IDENTITY_ROTATION,
          0,
          this.contact,
        );
        if (!contact) continue;
        result.normal.set(contact.normal1.x, contact.normal1.y, contact.normal1.z);
        if (result.normal.lengthSq() < 1e-12) continue;
        result.normal.normalize();
      }
      bestDepth = depth;
    }

    if (bestDepth <= 0) return null;
    result.depth = bestDepth;
    return result;
  }

  /**
   * Advances dynamic simulation with a fixed 1/60 s step and a clamped
   * accumulator (at most 0.1 s of frame time per call).
   *
   * With no rigid bodies in the world (M1) this returns immediately without
   * stepping, so static-only worlds pay nothing for broad/narrow phase.
   *
   * @param deltaSeconds - Frame time since the previous call, in seconds.
   */
  step(deltaSeconds: number): void {
    if (this.disposed) return;
    if (this.world.bodies.len() === 0) {
      // Nothing to simulate; drop banked time so the first dynamic body
      // does not start with a burst of catch-up steps.
      this.accumulator = 0;
      return;
    }
    // Clamp before accumulating: also guards against negative/NaN deltas.
    const delta = Math.min(Math.max(deltaSeconds, 0), MAX_FRAME_DELTA_SECONDS) || 0;
    this.accumulator += delta;
    while (this.accumulator >= FIXED_STEP_SECONDS) {
      this.world.step();
      this.accumulator -= FIXED_STEP_SECONDS;
    }
  }

  /**
   * Adds the snow ground as a fixed half-space-like slab (top face at y = 0)
   * so dynamic bodies (thrown gifts/coal) land on it. Idempotent.
   */
  addGround(): void {
    if (this.groundAdded) return;
    this.groundAdded = true;
    // A 6 km slab covers the whole district; top face at y = 0.
    this.world.createCollider(RAPIER.ColliderDesc.cuboid(3000, 0.5, 3000).setTranslation(0, -0.5, 0).setFriction(0.9));
  }

  /**
   * Spawns a dynamic ball body (thrown gift or coal). CCD is enabled: throws
   * move ~20 m/s and would otherwise tunnel through thin walls.
   *
   * @param position - Start centre (m).
   * @param velocity - Initial velocity (m/s).
   * @param radius - Ball radius (m).
   * @param restitution - Bounciness 0..1 (gifts bounce a little, coal thuds).
   * @returns An opaque body handle for {@link readBody} / {@link removeBody}.
   */
  addDynamicBall(position: THREE.Vector3, velocity: THREE.Vector3, radius: number, restitution: number): number {
    const body = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(position.x, position.y, position.z)
        .setLinvel(velocity.x, velocity.y, velocity.z)
        .setAngvel({ x: velocity.z * 0.6, y: 2, z: -velocity.x * 0.6 }) // tumble along the throw
        .setLinearDamping(0.05)
        .setAngularDamping(0.4)
        .setCcdEnabled(true),
    );
    this.world.createCollider(
      RAPIER.ColliderDesc.ball(radius).setRestitution(restitution).setFriction(0.7).setDensity(400),
      body,
    );
    return body.handle;
  }

  /**
   * Copies a dynamic body's pose and speed into the given outputs.
   *
   * @returns The body's linear speed (m/s), or -1 if the handle is gone.
   */
  readBody(handle: number, outPosition: THREE.Vector3, outQuaternion: THREE.Quaternion): number {
    const body = this.world.getRigidBody(handle);
    if (!body) return -1;
    const t = body.translation();
    const r = body.rotation();
    outPosition.set(t.x, t.y, t.z);
    outQuaternion.set(r.x, r.y, r.z, r.w);
    const v = body.linvel();
    return Math.hypot(v.x, v.y, v.z);
  }

  /** Removes a dynamic body and its colliders. */
  removeBody(handle: number): void {
    const body = this.world.getRigidBody(handle);
    if (body) this.world.removeRigidBody(body);
  }

  /** Counts for diagnostics: static colliders and their triangles. */
  get stats(): { colliders: number; triangles: number } {
    return { colliders: this.statics.length, triangles: this.triangleCount };
  }

  /** Frees the Rapier world (WASM memory). The instance is inert afterwards. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.statics.length = 0;
    this.triangleCount = 0;
    this.world.free();
  }

  // ---- Internals -------------------------------------------------------------

  /**
   * Inside test for ground-standing extrusions: a point is inside a building
   * exactly when some surface lies straight above it (that surface is the
   * building's roof seen from below). Walls are parallel to the ray and are
   * never hit; open sky above means outside. Robust to the coincident
   * internal walls of abutting buildings and to overlapping footprints,
   * unlike pseudo-normal tests (see STATIC_TRIMESH_FLAGS).
   *
   * @param entry - Collider to test against.
   * @param point - World-space point.
   * @returns True if `point` is inside the collider's solid.
   */
  private isInside(entry: StaticEntry, point: THREE.Vector3): boolean {
    this.insideOrigin.copy(point);
    // solid = false: the trimesh is a hollow surface; we want the first
    // surface crossing above the point, not "already inside" short-circuits.
    // castRay returns -1 on a miss.
    return entry.collider.castRay(this.insideRay, INSIDE_RAY_LENGTH, false) >= 0;
  }

  /**
   * Distance from `origin` along `direction` to where the ray leaves the
   * solid into open air, crossing any internal walls on the way. On success
   * {@link exitFaceNormal} holds the exit surface's normal (as Rapier
   * reports it: facing against the ray).
   *
   * A gap between buildings only counts as open air if the sphere's centre
   * can sit `radius` beyond the exit surface without being inside the next
   * building; narrower slots are marched through like internal walls, so
   * the push does not drop the sphere into a gap it cannot fit.
   *
   * @param entry - Collider to march through.
   * @param origin - Start point, assumed inside the solid.
   * @param direction - Unit march direction.
   * @param radius - Sphere radius (minimum usable gap beyond the exit).
   * @returns Distance to open air in metres, or +Infinity if not found
   *   within {@link MAX_EXIT_SEARCH} / {@link MAX_EXIT_CROSSINGS}.
   */
  private exitDistance(
    entry: StaticEntry,
    origin: THREE.Vector3,
    direction: THREE.Vector3,
    radius: number,
  ): number {
    this.exitDirection.copy(direction);
    let travelled = 0;
    for (let crossing = 0; crossing < MAX_EXIT_CROSSINGS; crossing++) {
      this.exitOrigin.copy(origin).addScaledVector(direction, travelled);
      const hit = entry.collider.castRayAndGetNormal(
        this.exitRay,
        MAX_EXIT_SEARCH - travelled,
        false,
        this.exitHit,
      );
      if (!hit) return Number.POSITIVE_INFINITY;
      travelled += hit.timeOfImpact;
      this.exitFaceNormal.set(hit.normal.x, hit.normal.y, hit.normal.z);
      // Just past the crossed surface: still inside means it was an
      // internal wall, so keep marching.
      this.probe.copy(origin).addScaledVector(direction, travelled + EXIT_PROBE_STEP);
      if (this.isInside(entry, this.probe)) {
        travelled += EXIT_PROBE_STEP;
        continue;
      }
      // Open air: accept only if the sphere centre fits `radius` beyond the
      // exit; otherwise the gap is too narrow — skip to the far side of it.
      this.probe.copy(origin).addScaledVector(direction, travelled + radius);
      if (!this.isInside(entry, this.probe)) return travelled;
      travelled += EXIT_PROBE_STEP;
    }
    return Number.POSITIVE_INFINITY;
  }

  /**
   * Shortest push that moves a sphere whose centre is inside the solid fully
   * out: compares the roof (straight up) with {@link HORIZONTAL_EXIT_DIRECTIONS}
   * horizontal wall exits. A horizontal ray that crosses a wall at angle θ
   * yields the wall's exact perpendicular distance (travel × cos θ), and the
   * push goes along that wall's normal. Writes the winning direction into
   * the shared penetration normal only if it beats `depthToBeat`.
   *
   * @param entry - Collider the centre is inside.
   * @param center - Sphere centre.
   * @param radius - Sphere radius.
   * @param depthToBeat - Deepest penetration already recorded for another collider.
   * @returns The chosen push depth (exit distance + radius), or 0 if no exit was found.
   */
  private insideExit(
    entry: StaticEntry,
    center: THREE.Vector3,
    radius: number,
    depthToBeat: number,
  ): number {
    const normal = this.penetrationResult.normal;
    let bestExit = Number.POSITIVE_INFINITY;

    // Roof: straight up. Stacked/overlapping roofs are marched through.
    const roof = this.exitDistance(entry, center, UP, radius);
    if (roof < bestExit) {
      bestExit = roof;
      this.offset.copy(UP);
    }

    // Walls: horizontal rays; keep the shortest valid push.
    for (const direction of EXIT_DIRECTIONS) {
      const travel = this.exitDistance(entry, center, direction, radius);
      if (!Number.isFinite(travel)) continue;
      // Rapier's normal faces against the ray; the outward wall normal (the
      // preferred push direction) is its negation.
      const cosine = -this.exitFaceNormal.dot(direction);
      if (cosine >= MIN_EXIT_COSINE) {
        // Preferred: straight out through the exit wall's plane. On a concave
        // footprint (L-shapes) that line can re-enter the same building
        // elsewhere, so verify the landing point is in open air.
        const perpendicular = travel * cosine;
        this.probe.copy(center).addScaledVector(this.exitFaceNormal, -(perpendicular + radius));
        if (perpendicular < bestExit && !this.isInside(entry, this.probe)) {
          bestExit = perpendicular;
          this.offset.copy(this.exitFaceNormal).negate().normalize();
          continue;
        }
      }
      // Fallback: along the ray itself; exitDistance already verified that
      // the centre fits `radius` beyond the exit along this line.
      if (travel < bestExit) {
        bestExit = travel;
        this.offset.copy(direction);
      }
    }

    if (!Number.isFinite(bestExit)) return 0;
    const depth = bestExit + radius;
    if (depth > depthToBeat) normal.copy(this.offset);
    return depth;
  }
}
