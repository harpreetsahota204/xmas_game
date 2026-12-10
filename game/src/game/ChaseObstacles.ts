import type { StaticBox } from '../systems/PhysicsWorld';
import type { GameMap } from '../world/MapData';
import { PolygonIndex } from '../world/MapSpatial';
import type { BlockedTest } from './BadSantaChase';

/** Grid cell (m) of the obstacle index, and the largest clearance it is ever queried with (m). */
const CELL_SIZE = 20;
const MAX_MARGIN = 3;

/**
 * Where Bad Santa's snowmobile can't drive: every building footprint plus
 * the static boxes (cottages, landmarks, solid set pieces) as ground-plane
 * rings, in one grid-indexed 2D test. Built once at load; queries are
 * allocation-free.
 *
 * @param map - Processed OSM slice (building footprints).
 * @param boxes - Static box colliders (rotated rectangles on the ground).
 */
export function createChaseObstacles(map: GameMap, boxes: readonly StaticBox[]): BlockedTest {
  const rings: [number, number][][] = map.buildings.map((building) => building.footprint);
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
  }
  const index = new PolygonIndex(rings, CELL_SIZE, MAX_MARGIN);
  return (x, z, radius) => index.blocked(x, z, Math.min(radius, MAX_MARGIN));
}
