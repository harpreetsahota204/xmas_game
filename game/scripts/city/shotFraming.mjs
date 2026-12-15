// @ts-check
/**
 * Where `npm run shot` stands the sleigh and puts the camera: pure geometry
 * on the map's local metres (+x east, +z south, y up; see
 * src/world/MapData.ts), unit-tested in shotFraming.test.ts.
 *
 * Headings here are the sleigh's convention (map heading: radians clockwise
 * from north, so heading h faces (sin h, -cos h)); landmark yaw is the
 * model convention from src/city/geo.ts (its front faces (sin yaw, cos yaw)).
 */

/** @typedef {[number, number, number]} Vec3 */
/** @typedef {{ points: [number, number][] }} Road */
/** @typedef {{ min: Vec3, max: Vec3 }} Box */

/**
 * @typedef {object} ShotPlan
 * @property {{ x: number, z: number, heading: number }} sleigh - Where to teleport the sleigh.
 * @property {{ eye: Vec3, target: Vec3 } | null} camera - A still camera, or null to keep the game's chase camera.
 */

/** Size (m) assumed for something we can't measure: about a house and its yard. */
const DEFAULT_SIZE = 30;
/** Street view: the camera stands this far behind the sleigh (m), at this height. */
const STREET_BACK = 10;
const STREET_EYE = 3.2;

/**
 * Map heading from one point to another.
 *
 * @param {number} ax - From x.
 * @param {number} az - From z.
 * @param {number} bx - To x.
 * @param {number} bz - To z.
 * @returns {number} Radians clockwise from north.
 */
export function headingTowards(ax, az, bx, bz) {
  return Math.atan2(bx - ax, -(bz - az));
}

/**
 * The closest point on any road to (x, z), and the heading along that road.
 *
 * @param {readonly Road[]} roads - The map's roads.
 * @param {number} x - Metres east.
 * @param {number} z - Metres south.
 * @returns {{ x: number, z: number, heading: number, distance: number } | null} The point, or null on a map without roads.
 */
export function nearestRoadPoint(roads, x, z) {
  /** @type {{ x: number, z: number, heading: number, distance: number } | null} */
  let best = null;
  for (const road of roads) {
    for (let i = 0; i + 1 < road.points.length; i++) {
      const [ax, az] = road.points[i];
      const [bx, bz] = road.points[i + 1];
      const dx = bx - ax;
      const dz = bz - az;
      const lengthSq = dx * dx + dz * dz;
      if (lengthSq === 0) continue;
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / lengthSq));
      const px = ax + t * dx;
      const pz = az + t * dz;
      const distance = Math.hypot(x - px, z - pz);
      if (!best || distance < best.distance) best = { x: px, z: pz, heading: headingTowards(ax, az, bx, bz), distance };
    }
  }
  return best;
}

/**
 * Stands the sleigh on the road nearest `near`, facing `look` (or along the
 * road when the two are practically the same spot).
 *
 * @param {readonly Road[]} roads - The map's roads.
 * @param {[number, number]} near - Where to look for a road.
 * @param {[number, number]} look - What the sleigh should face.
 * @returns {{ sleigh: { x: number, z: number, heading: number }, roadHeading: number }} Teleport target, and the way the road runs there.
 */
function standFacing(roads, near, look) {
  const road = nearestRoadPoint(roads, near[0], near[1]);
  const towards = (/** @type {number} */ x, /** @type {number} */ z) => headingTowards(x, z, look[0], look[1]);
  if (!road) return { sleigh: { x: near[0], z: near[1], heading: towards(near[0], near[1]) }, roadHeading: towards(near[0], near[1]) };
  const far = Math.hypot(look[0] - road.x, look[1] - road.z) > 3;
  return { sleigh: { x: road.x, z: road.z, heading: far ? towards(road.x, road.z) : road.heading }, roadHeading: road.heading };
}

/**
 * The aerial camera: up high and pulled back from `centre` along `away`
 * (unit, xz), turned a little off-axis for a three-quarter view, far enough
 * that the whole subject fits the 16:9 frame (the game's 50° vertical field
 * of view is about 80° across, so width needs less distance than height).
 *
 * @param {Vec3} centre - Middle of what to frame.
 * @param {number} width - Its widest horizontal extent (m).
 * @param {number} height - Its height (m).
 * @param {[number, number]} away - Unit xz direction from it toward the camera.
 * @returns {{ eye: Vec3, target: Vec3 }} The camera.
 */
export function aerialCamera(centre, width, height, away) {
  const distance = Math.min(450, Math.max(60, Math.max(width * 0.75, height * 1.3) + 30));
  // Rotate `away` by ~25° so façades show depth instead of a flat elevation.
  const angle = 0.45;
  const ax = away[0] * Math.cos(angle) - away[1] * Math.sin(angle);
  const az = away[0] * Math.sin(angle) + away[1] * Math.cos(angle);
  return {
    // Steep enough (~35° down) that the buildings across the street don't hide the subject.
    eye: [centre[0] + ax * distance, height * 0.6 + distance * 0.6, centre[2] + az * distance],
    target: [centre[0], height * 0.35, centre[2]],
  };
}

/**
 * The street camera: at eye height behind the sleigh, looking at `target`.
 *
 * @param {{ x: number, z: number, heading: number }} sleigh - Where the sleigh stands.
 * @param {Vec3} target - What to look at.
 * @returns {{ eye: Vec3, target: Vec3 }} The camera.
 */
export function streetCamera(sleigh, target) {
  const fx = Math.sin(sleigh.heading);
  const fz = -Math.cos(sleigh.heading);
  return { eye: [sleigh.x - fx * STREET_BACK, STREET_EYE, sleigh.z - fz * STREET_BACK], target };
}

/**
 * Plans a landmark shot. The sleigh stands on the street in front of the
 * landmark's façade (its front, from the pack's heading) and faces it.
 * The street camera then stands back along that street (where nothing
 * blocks it) and a little behind the sleigh: a passer-by's three-quarter
 * view with the sleigh in the foreground, far enough back to take in a
 * tall front.
 *
 * @param {object} input - The landmark and the map.
 * @param {number} input.x - Landmark origin (m east).
 * @param {number} input.z - Landmark origin (m south).
 * @param {number} input.yaw - Landmark yaw (front faces (sin yaw, cos yaw)).
 * @param {Box | null} input.box - Its world bounding box as drawn, or null if it couldn't be measured.
 * @param {readonly Road[]} input.roads - The map's roads.
 * @param {'aerial' | 'street'} input.view - Camera style.
 * @returns {ShotPlan} Sleigh and camera.
 */
export function planLandmarkShot({ x, z, yaw, box, roads, view }) {
  const front = /** @type {[number, number]} */ ([Math.sin(yaw), Math.cos(yaw)]);
  const centre = /** @type {Vec3} */ (box ? [(box.min[0] + box.max[0]) / 2, 0, (box.min[2] + box.max[2]) / 2] : [x, 0, z]);
  const width = box ? Math.max(box.max[0] - box.min[0], box.max[2] - box.min[2]) : DEFAULT_SIZE;
  const height = box ? Math.max(1, box.max[1]) : DEFAULT_SIZE / 2;
  // Look for the street a little beyond the front wall.
  const reach = width / 2 + 10;
  const { sleigh, roadHeading } = standFacing(roads, [centre[0] + front[0] * reach, centre[2] + front[1] * reach], [centre[0], centre[2]]);
  if (view === 'aerial') return { sleigh, camera: aerialCamera(centre, width, height, front) };
  const back = Math.min(45, Math.max(14, height * 0.9));
  const eye = /** @type {Vec3} */ ([
    sleigh.x - Math.sin(roadHeading) * back - Math.sin(sleigh.heading) * 4,
    STREET_EYE + 1.3,
    sleigh.z + Math.cos(roadHeading) * back + Math.cos(sleigh.heading) * 4,
  ]);
  return { sleigh, camera: { eye, target: [centre[0], Math.min(height * 0.4, 25), centre[2]] } };
}

/**
 * Plans a shot of a bare map point: the sleigh on the nearest road, facing it.
 *
 * @param {object} input - The point and the map.
 * @param {number} input.x - Metres east.
 * @param {number} input.z - Metres south.
 * @param {readonly Road[]} input.roads - The map's roads.
 * @param {'aerial' | 'street'} input.view - Camera style.
 * @returns {ShotPlan} Sleigh and camera.
 */
export function planPointShot({ x, z, roads, view }) {
  const { sleigh } = standFacing(roads, [x, z], [x, z]);
  const fx = Math.sin(sleigh.heading);
  const fz = -Math.cos(sleigh.heading);
  if (view === 'aerial') return { sleigh, camera: aerialCamera([x, 0, z], DEFAULT_SIZE, 4, [-fx, -fz]) };
  // On the road itself: look down the street through the point rather than at the sleigh's feet.
  const onRoad = Math.hypot(x - sleigh.x, z - sleigh.z) < 8;
  const look = /** @type {Vec3} */ (onRoad ? [sleigh.x + fx * 25, 2, sleigh.z + fz * 25] : [x, 2, z]);
  return { sleigh, camera: streetCamera(sleigh, look) };
}

/**
 * Plans a shot of the spawn: street view is the game's own opening camera.
 *
 * @param {object} input - The spawn.
 * @param {[number, number]} input.spawn - Spawn point (m).
 * @param {number} input.heading - Spawn heading (map heading).
 * @param {'aerial' | 'street'} input.view - Camera style.
 * @returns {ShotPlan} Sleigh and camera.
 */
export function planSpawnShot({ spawn, heading, view }) {
  const sleigh = { x: spawn[0], z: spawn[1], heading };
  if (view === 'street') return { sleigh, camera: null };
  return { sleigh, camera: aerialCamera([spawn[0], 0, spawn[1]], DEFAULT_SIZE, 4, [-Math.sin(heading), Math.cos(heading)]) };
}
