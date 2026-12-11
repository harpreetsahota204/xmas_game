import type { StaticBox } from '../systems/PhysicsWorld';
import type { GameMap } from '../world/MapData';
import { PolygonIndex } from '../world/MapSpatial';
import type { BlockedTest, SightTest } from './BadSantaChase';

/** Grid cell (m) of the obstacle index, and the largest clearance it is ever queried with (m). */
const CELL_SIZE = 20;
const MAX_MARGIN = 3;

/** Sightline sample spacing (m), and the stretch (m) at each end left unsampled (the eye and the sleigh may touch a wall). */
const SIGHT_STEP = 2.5;
const SIGHT_END_SKIP = 1.5;

/** Bad Santa's view of the world: where he can't drive, and what blocks his sight. */
export interface ChaseWorld {
  blocked: BlockedTest;
  sightClear: SightTest;
}

/**
 * Where Bad Santa's snowmobile can't drive and what he can't see through:
 * every building footprint (at its OSM height) plus the static boxes
 * (cottages, landmarks, solid set pieces; at their collider heights) as
 * ground-plane rings in one grid-indexed 2D index. Built once at load;
 * queries are allocation-free.
 *
 * @param map - Processed OSM slice (building footprints and heights).
 * @param boxes - Static box colliders (rotated rectangles on the ground).
 */
export function createChaseWorld(map: GameMap, boxes: readonly StaticBox[]): ChaseWorld {
  const rings: [number, number][][] = map.buildings.map((building) => building.footprint);
  const heights: number[] = map.buildings.map((building) => building.height);
  for (const box of boxes) {
    // Box +X axis is (cos yaw, -sin yaw), +Z axis is (sin yaw, cos yaw).
    const ax = Math.cos(box.yaw) * box.halfX;
    const az = -Math.sin(box.yaw) * box.halfX;
    const bx = Math.sin(box.yaw) * box.halfZ;
    const bz = Math.cos(box.yaw) * box.halfZ;
    rings.push([
      [box.x - ax - bx, box.z - az - bz],
      [box.x + ax - bx, box.z + az - bz],
      [box.x + ax + bx, box.z + az + bz],
      [box.x - ax + bx, box.z - az + bz],
    ]);
    heights.push(box.height);
  }
  const index = new PolygonIndex(rings, CELL_SIZE, MAX_MARGIN);
  return {
    blocked: (x, z, radius) => index.blocked(x, z, Math.min(radius, MAX_MARGIN)),
    // Samples the line every SIGHT_STEP m: blocked where it passes through a
    // footprint lower than the solid's top (overlapping solids: the first found counts).
    sightClear: (ax, ay, az, bx, by, bz) => {
      const length = Math.hypot(bx - ax, bz - az);
      for (let d = SIGHT_END_SKIP; d < length - SIGHT_END_SKIP; d += SIGHT_STEP) {
        const s = d / length;
        const id = index.hit(ax + (bx - ax) * s, az + (bz - az) * s, 0);
        if (id >= 0 && heights[id] > ay + (by - ay) * s) return false;
      }
      return true;
    },
  };
}
