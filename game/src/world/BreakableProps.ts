import * as THREE from 'three';
import { CellGrid } from './MapSpatial';
import type { PropModel } from './PropKit';

/**
 * Breakable street props (playtest round 5: "Breakable — small props get
 * knocked over / burst into snow with a small speed loss").
 *
 * Small props — trees, lamp posts, signposts, snowmen, mailboxes, drifts,
 * igloos, nutcrackers, parked snowmobiles, sacks, hay bales, ice blocks — are
 * registered here per instanced layer. Each frame the sleigh's collision
 * spheres are tested against a uniform grid of prop discs (8 m cells: one 3×3 lookup per
 * sphere). A hit prop is hidden in its layer (instance matrix collapsed)
 * and either **topples** — a short-lived copy tips over away from the
 * sleigh, skids, and sinks into the snow — or **bursts** (squashes flat in a
 * snow cloud, or in a shower of gifts for a sack). The Game applies the
 * returned speed loss, camera shake, sound and particles.
 *
 * Broken props come back on the next shift ({@link reset}), or once the
 * sleigh is far away and they've been down a while ({@link RESPAWN_SECONDS},
 * {@link RESPAWN_DISTANCE}) — never in view.
 *
 * Buildings, cottages, stalls, stables and landmarks are not breakable:
 * they stay solid Rapier colliders.
 *
 * Draw cost: one debris InstancedMesh per part of each breakable prop,
 * built at load (materials shared with the layer, so no new shader
 * programs mid-drive) and hidden while idle; at most
 * {@link DEBRIS_PER_LAYER} copies per prop type tumble at once.
 */

/** How a prop breaks. */
export type BreakStyle = 'topple' | 'burst' | 'gifts';

/** Per-prop-type collision and break settings. */
export interface BreakableKind {
  /** Collision disc radius at scale 1 (m): the solid core (trunk + lower boughs, post base). */
  radius: number;
  /** Prop height at scale 1 (m): a sleigh flying higher passes over it. */
  height: number;
  /** Fraction of the sleigh's speed lost in the smash (0..1). */
  speedLoss: number;
  /** Topple (posts, trees, statues), burst (snow, ice, hay) or gifts (a sack bursting into presents). */
  style: BreakStyle;
}

/** What an instanced layer exposes for breaking (StreetDressing's PropLayer). */
export interface BreakableLayer {
  /** The prop drawn by the layer (its full-detail parts are reused for debris). */
  readonly model: PropModel;
  /** Number of placed instances. */
  readonly instanceCount: number;
  /** Instance ground position. */
  instanceX(index: number): number;
  instanceZ(index: number): number;
  /** Instance uniform scale. */
  instanceScale(index: number): number;
  /** Copies the instance's world matrix into `out`. */
  instanceMatrix(index: number, out: THREE.Matrix4): void;
  /** Hides (broken) or restores an instance at every LOD. */
  setBroken(index: number, broken: boolean): void;
}

/** Result of one {@link BreakableProps.collide} call (reused; valid until the next call). */
export interface PropSmash {
  /** Props broken this frame. */
  count: number;
  /** Combined fraction of speed to remove (0..1). */
  speedLoss: number;
  /** Unit ground normal from the (first) prop toward the sleigh. */
  normalX: number;
  normalZ: number;
  /** Where the (first) prop stood and how tall it was. */
  x: number;
  z: number;
  height: number;
  /** 0..1 impact strength (for shake and sound). */
  strength: number;
  /** Particle effect for the (first) prop. */
  effect: 'snow' | 'burst' | 'gifts';
}

/** Broken props respawn after this long (s)… */
const RESPAWN_SECONDS = 25;
/** …once the sleigh is at least this far away (m), so nothing pops back in view. */
const RESPAWN_DISTANCE = 150;
/** Concurrent tumbling copies per prop type. */
const DEBRIS_PER_LAYER = 4;
/** Topple: angular acceleration (rad/s²), final tilt (rad), sink start and end (s). */
const TOPPLE_ACCEL = 13;
const TOPPLE_MAX = 1.48;
const SINK_START = 1.3;
const DEBRIS_LIFE = 2.1;
/** Burst: squash time (s). */
const BURST_LIFE = 0.3;
/** Grid cell (m): ≥ sleigh sphere radius + the largest prop radius (igloo ~3 m). */
const CELL = 8;
/** Sleigh speed (m/s) for a full-strength smash. */
const FULL_STRENGTH_SPEED = 22;
/** Cap on the speed one frame of smashing can take. */
const MAX_FRAME_LOSS = 0.45;

/** A collision sphere (the Sleigh's CollisionBody shape). */
interface Body {
  readonly position: THREE.Vector3;
  readonly radius: number;
}

/** One registered layer. */
interface LayerEntry {
  layer: BreakableLayer;
  kind: BreakableKind;
  onBreak: ((index: number, broken: boolean) => void) | null;
  debris: Debris;
}

/** Tumbling copies of one prop type. */
interface Debris {
  meshes: THREE.InstancedMesh[];
  /** Per slot: prop entry id (-1 = free), age (s), push direction and speed, base matrix. */
  entry: Int32Array;
  age: Float32Array;
  dirX: Float32Array;
  dirZ: Float32Array;
  push: Float32Array;
  base: Float32Array;
  active: number;
}

export class BreakableProps {
  /** Root of the debris meshes. */
  readonly group = new THREE.Group();
  /** Total registered props, by kind label (stats). */
  readonly counts: Record<string, number> = {};
  private readonly layers: LayerEntry[] = [];
  // Flat per-prop arrays, filled by register() and frozen by build().
  private layerOf: Int32Array = new Int32Array(0);
  private indexOf: Int32Array = new Int32Array(0);
  private xs: Float32Array = new Float32Array(0);
  private zs: Float32Array = new Float32Array(0);
  private radii: Float32Array = new Float32Array(0);
  private heights: Float32Array = new Float32Array(0);
  private broken: Uint8Array = new Uint8Array(0);
  private brokenAt: Float32Array = new Float32Array(0);
  private brokenList: Int32Array = new Int32Array(0);
  private brokenCount = 0;
  private readonly grid = new CellGrid<number>(CELL);
  private readonly pending: { layer: number; index: number; x: number; z: number; radius: number; height: number }[] = [];
  private clock = 0;
  // Scratch.
  private readonly matrix = new THREE.Matrix4();
  private readonly rotation = new THREE.Matrix4();
  private readonly translate = new THREE.Matrix4();
  private readonly axis = new THREE.Vector3();
  private readonly result: PropSmash = {
    count: 0, speedLoss: 0, normalX: 0, normalZ: 0, x: 0, z: 0, height: 0, strength: 0, effect: 'snow',
  };

  /**
   * Registers every instance of a layer (or those `include` accepts).
   *
   * @param label - Stats label (e.g. "pine").
   * @param onBreak - Extra hide/restore work (a lamp's halo, pool and light).
   */
  register(
    label: string,
    layer: BreakableLayer | null,
    kind: BreakableKind,
    include: ((index: number) => boolean) | null = null,
    onBreak: ((index: number, broken: boolean) => void) | null = null,
  ): void {
    if (!layer || layer.instanceCount === 0) return;
    const layerId = this.layers.length;
    this.layers.push({ layer, kind, onBreak, debris: this.createDebris(layer.model, label) });
    let count = 0;
    for (let i = 0; i < layer.instanceCount; i++) {
      if (include && !include(i)) continue;
      const scale = layer.instanceScale(i);
      this.pending.push({
        layer: layerId, index: i, x: layer.instanceX(i), z: layer.instanceZ(i), radius: kind.radius * scale, height: kind.height * scale,
      });
      count++;
    }
    this.counts[label] = (this.counts[label] ?? 0) + count;
  }

  /** Freezes the registered props into flat arrays and the lookup grid. Call once after registering. */
  build(): void {
    const n = this.pending.length;
    this.layerOf = new Int32Array(n);
    this.indexOf = new Int32Array(n);
    this.xs = new Float32Array(n);
    this.zs = new Float32Array(n);
    this.radii = new Float32Array(n);
    this.heights = new Float32Array(n);
    this.broken = new Uint8Array(n);
    this.brokenAt = new Float32Array(n);
    this.brokenList = new Int32Array(n);
    this.pending.forEach((prop, id) => {
      this.layerOf[id] = prop.layer;
      this.indexOf[id] = prop.index;
      this.xs[id] = prop.x;
      this.zs[id] = prop.z;
      this.radii[id] = prop.radius;
      this.heights[id] = prop.height;
      this.grid.insertBox(prop.x, prop.z, prop.x, prop.z, id);
    });
    this.pending.length = 0;
  }

  /**
   * Tests the sleigh's collision spheres against nearby props and breaks
   * every one they touch.
   *
   * @param bodies - Sleigh collision spheres (world space; y = sphere centre height).
   * @param velocityX - Sleigh velocity x (m/s): debris is pushed along it.
   * @param velocityZ - Sleigh velocity z (m/s).
   * @returns The frame's smash summary, or null when nothing broke.
   */
  collide(bodies: readonly Body[], velocityX: number, velocityZ: number): PropSmash | null {
    const out = this.result;
    out.count = 0;
    let keep = 1;
    const speed = Math.hypot(velocityX, velocityZ);
    for (const body of bodies) {
      const bx = body.position.x;
      const bz = body.position.z;
      const bottom = body.position.y - body.radius;
      const ix = Math.floor(bx / CELL);
      const iz = Math.floor(bz / CELL);
      for (let cx = ix - 1; cx <= ix + 1; cx++) {
        for (let cz = iz - 1; cz <= iz + 1; cz++) {
          const cell = this.grid.cellAt(cx, cz);
          if (!cell) continue;
          for (let k = 0; k < cell.length; k++) {
            const id = cell[k];
            if (this.broken[id]) continue;
            if (bottom > this.heights[id]) continue; // flying over it
            const dx = bx - this.xs[id];
            const dz = bz - this.zs[id];
            const reach = body.radius + this.radii[id];
            const d2 = dx * dx + dz * dz;
            if (d2 > reach * reach) continue;
            const kind = this.layers[this.layerOf[id]].kind;
            keep *= 1 - kind.speedLoss;
            if (out.count === 0) {
              const distance = Math.sqrt(d2);
              out.normalX = distance > 1e-4 ? dx / distance : speed > 0.1 ? -velocityX / speed : 1;
              out.normalZ = distance > 1e-4 ? dz / distance : speed > 0.1 ? -velocityZ / speed : 0;
              out.x = this.xs[id];
              out.z = this.zs[id];
              out.height = this.heights[id];
              out.effect = kind.style === 'topple' ? 'snow' : kind.style === 'gifts' ? 'gifts' : 'burst';
            }
            out.count++;
            this.breakProp(id, velocityX, velocityZ, speed);
          }
        }
      }
    }
    if (out.count === 0) return null;
    out.speedLoss = Math.min(MAX_FRAME_LOSS, 1 - keep);
    out.strength = Math.min(1, 0.25 + speed / FULL_STRENGTH_SPEED);
    return out;
  }

  /**
   * Animates debris and respawns long-broken props out of sight.
   *
   * @param delta - Frame time (s); 0 freezes debris.
   * @param viewerX - Sleigh x (m).
   * @param viewerZ - Sleigh z (m).
   */
  update(delta: number, viewerX: number, viewerZ: number): void {
    this.clock += delta;
    for (const entry of this.layers) if (entry.debris.active > 0) this.animateDebris(entry.debris, delta);
    // Respawn: swap-remove from the broken list.
    for (let k = this.brokenCount - 1; k >= 0; k--) {
      const id = this.brokenList[k];
      if (this.clock - this.brokenAt[id] < RESPAWN_SECONDS) continue;
      if (Math.hypot(this.xs[id] - viewerX, this.zs[id] - viewerZ) < RESPAWN_DISTANCE) continue;
      this.restore(id);
      this.brokenList[k] = this.brokenList[--this.brokenCount];
    }
  }

  /** Restores every broken prop and clears debris (new shift). */
  reset(): void {
    for (let k = 0; k < this.brokenCount; k++) this.restore(this.brokenList[k]);
    this.brokenCount = 0;
    for (const entry of this.layers) {
      const debris = entry.debris;
      debris.entry.fill(-1);
      debris.active = 0;
      for (const mesh of debris.meshes) {
        mesh.count = 0;
        mesh.visible = false;
      }
    }
  }

  /** Number of props currently broken. */
  get brokenTotal(): number {
    return this.brokenCount;
  }

  /** Frees the debris instance buffers (geometry and materials belong to the layers). */
  dispose(): void {
    for (const entry of this.layers) for (const mesh of entry.debris.meshes) mesh.dispose();
  }

  private breakProp(id: number, velocityX: number, velocityZ: number, speed: number): void {
    const entry = this.layers[this.layerOf[id]];
    const index = this.indexOf[id];
    this.broken[id] = 1;
    this.brokenAt[id] = this.clock;
    this.brokenList[this.brokenCount++] = id;
    entry.layer.setBroken(index, true);
    entry.onBreak?.(index, true);

    // Debris copy: reuse a free slot or the oldest one.
    const debris = entry.debris;
    let slot = -1;
    let oldest = -1;
    for (let s = 0; s < DEBRIS_PER_LAYER; s++) {
      if (debris.entry[s] < 0) {
        slot = s;
        break;
      }
      if (oldest < 0 || debris.age[s] > debris.age[oldest]) oldest = s;
    }
    if (slot < 0) slot = oldest;
    else debris.active++;
    debris.entry[slot] = id;
    debris.age[slot] = 0;
    const dirX = speed > 0.1 ? velocityX / speed : 1;
    const dirZ = speed > 0.1 ? velocityZ / speed : 0;
    debris.dirX[slot] = dirX;
    debris.dirZ[slot] = dirZ;
    debris.push[slot] = Math.min(8, Math.max(1.5, speed * 0.35));
    entry.layer.instanceMatrix(index, this.matrix);
    this.matrix.toArray(debris.base, slot * 16);
    for (const mesh of debris.meshes) mesh.visible = true;
  }

  private restore(id: number): void {
    if (!this.broken[id]) return;
    this.broken[id] = 0;
    const entry = this.layers[this.layerOf[id]];
    const index = this.indexOf[id];
    entry.layer.setBroken(index, false);
    entry.onBreak?.(index, false);
  }

  private createDebris(model: PropModel, label: string): Debris {
    const meshes = model.parts.map((part) => {
      const mesh = new THREE.InstancedMesh(part.geometry, part.material, DEBRIS_PER_LAYER);
      mesh.name = `${label}-debris`;
      mesh.count = 0;
      mesh.visible = false;
      mesh.frustumCulled = false; // short-lived, moving; never far from the sleigh
      mesh.receiveShadow = part.kind !== 'glow';
      this.group.add(mesh);
      return mesh;
    });
    return {
      meshes,
      entry: new Int32Array(DEBRIS_PER_LAYER).fill(-1),
      age: new Float32Array(DEBRIS_PER_LAYER),
      dirX: new Float32Array(DEBRIS_PER_LAYER),
      dirZ: new Float32Array(DEBRIS_PER_LAYER),
      push: new Float32Array(DEBRIS_PER_LAYER),
      base: new Float32Array(DEBRIS_PER_LAYER * 16),
      active: 0,
    };
  }

  /** Advances one prop type's debris and packs live copies into the first instance slots. */
  private animateDebris(debris: Debris, delta: number): void {
    let live = 0;
    for (let s = 0; s < DEBRIS_PER_LAYER; s++) {
      const id = debris.entry[s];
      if (id < 0) continue;
      const style = this.layers[this.layerOf[id]].kind.style;
      const t = (debris.age[s] += delta);
      const life = style === 'topple' ? DEBRIS_LIFE : BURST_LIFE;
      if (t >= life) {
        debris.entry[s] = -1;
        debris.active--;
        continue;
      }
      this.matrix.fromArray(debris.base, s * 16);
      const x = this.matrix.elements[12];
      const y = this.matrix.elements[13];
      const z = this.matrix.elements[14];
      // Strip the translation: the base becomes rotation · scale about the prop's foot.
      this.matrix.setPosition(0, 0, 0);
      if (style === 'topple') {
        // Tip away from the sleigh about the horizontal axis up × push, skid, then sink.
        const angle = Math.min(TOPPLE_MAX, 0.5 * TOPPLE_ACCEL * t * t);
        const dirX = debris.dirX[s];
        const dirZ = debris.dirZ[s];
        this.axis.set(dirZ, 0, -dirX);
        this.rotation.makeRotationAxis(this.axis, angle);
        const slide = (debris.push[s] * (1 - Math.exp(-4 * t))) / 4;
        const sink = t > SINK_START ? ((t - SINK_START) / (DEBRIS_LIFE - SINK_START)) * this.heights[id] * 0.5 : 0;
        this.translate.makeTranslation(x + dirX * slide, y - sink, z + dirZ * slide);
        this.matrix.premultiply(this.rotation).premultiply(this.translate);
      } else {
        // Squash flat and splay out as the snow cloud takes over.
        const k = t / BURST_LIFE;
        this.rotation.makeScale(1 + 0.7 * k, Math.max(0.02, 1 - k), 1 + 0.7 * k);
        this.translate.makeTranslation(x, y, z);
        this.matrix.premultiply(this.rotation).premultiply(this.translate);
      }
      for (const mesh of debris.meshes) mesh.setMatrixAt(live, this.matrix);
      live++;
    }
    for (const mesh of debris.meshes) {
      mesh.count = live;
      mesh.visible = live > 0;
      mesh.instanceMatrix.needsUpdate = true;
    }
  }
}
