import '../cities';
import type { GameMap } from '../world/MapData';
import { pointInPolygon, polygonCentroid } from '../world/MapSpatial';
import { PROP_IDS } from '../world/PropKit';
import { MIN_SPACING } from '../world/ShopChainsPlan';
import type { CityPack, LatLon, ModelRef, SetPieceKind } from './CityPack';
import { headingToMapHeading, headingToYaw, insideMapBounds, projectLatLon } from './geo';
import { codeLandmark, parseModelRef, type ParsedModelRef } from './ModelRegistry';
import { CITY_PACK_LIMITS } from './validateCityPack';

/**
 * Resolves a validated city pack against its map: every lat/lon becomes
 * local metres, every heading a yaw, every model reference is checked
 * against what the engine can build, and the derived rules (which OSM
 * buildings the landmarks replace, where new homes must not go) are worked
 * out once, here, so the world modules only ever see local geometry.
 *
 * Pure (no THREE objects, no DOM): unit tests lay out the Winnipeg pack the
 * same way the game does.
 *
 * Anything that can't be placed (outside the map, unknown model) is left
 * out and reported in {@link CityLayout.warnings}; the game logs them as
 * console warnings, so a pack with a typo still boots.
 */

/** A landmark resolved to the map. */
export interface PlacedLandmark {
  /** The pack's display name. */
  name: string;
  model: ModelRef;
  ref: ParsedModelRef;
  /** Model origin in local metres. */
  x: number;
  z: number;
  /** Model yaw (rad): +Z (the front) points along (sin yaw, cos yaw). */
  yaw: number;
  scale: number;
  /** Indices into `map.buildings` this landmark replaces. */
  suppressed: number[];
}

/** A one-off kit or .glb prop resolved to the map. */
export interface PlacedProp {
  model: ModelRef;
  ref: ParsedModelRef;
  x: number;
  z: number;
  yaw: number;
  scale: number;
}

/** A set piece resolved to the map. */
export interface PlacedSetPiece {
  kind: SetPieceKind;
  x: number;
  z: number;
  /** Yaw from the pack's heading, or null for the kind's own default orientation. */
  yaw: number | null;
}

/** A neon sign pinned by the pack. */
export interface PlacedNeonSign {
  text: string;
  x: number;
  z: number;
  /** Way the sign faces (unit, xz), or null to let the planner pick. */
  normal: [number, number] | null;
}

/** The pack's neon signs, resolved. */
export interface NeonLayout {
  /** Word to scatter over the rooftops, or null for none. */
  autoText: string | null;
  /** How many to scatter (undefined: the engine's own density). */
  autoCount: number | undefined;
  placed: PlacedNeonSign[];
}

/** One shop chain, resolved. */
export interface ShopChainLayout {
  name: string;
  tagline: string;
  motif: 'spectacles' | 'none';
  /** Shops to pick automatically (0 when the pack only pins shops). */
  autoCount: number;
  /** Metres between two shops of this chain. */
  minSpacing: number;
  /** Pinned shop spots (local metres). */
  placed: [number, number][];
}

/** Everything the world modules need from the pack, in local metres. */
export interface CityLayout {
  /** The map, with the pack's spawn (if it set one) written into its meta. */
  map: GameMap;
  /** Northern lights on the north horizon. */
  aurora: boolean;
  landmarks: PlacedLandmark[];
  props: PlacedProp[];
  setPieces: PlacedSetPiece[];
  /** Every building a landmark replaces (left out of the extruded city). */
  suppressed: Set<number>;
  /** Circles `[x, z, radius]` new infill homes keep out of (set pieces and landmark grounds). */
  homeKeepOuts: [number, number, number][];
  neon: NeonLayout;
  shopChains: ShopChainLayout[];
  /** Things the pack asked for that could not be placed (logged as console warnings). */
  warnings: string[];
}

/**
 * Infill homes keep this far (m) from each set piece: the Old Market Square
 * market's stalls and festoons; the rink lawn with room for spectators and
 * Santa's stable corner beside it; the stable's own hay bales and sleigh.
 * Ice fishing is on the river, where homes never go anyway.
 */
const SET_PIECE_HOME_CLEAR: Readonly<Record<SetPieceKind, number>> = {
  'christmas-market': 30,
  rink: 90,
  'santa-stable': 25,
  'ice-fishing': 0,
};
/** Infill homes keep this far (m) from any landmark: its grounds stay open. */
const LANDMARK_HOME_CLEAR = 75;
/** The pack's spawn snaps to a road vertex within this distance (m); farther, it stays put with a warning. */
const SPAWN_SNAP = 30;
/** Default auto shop count for a chain that sets none (Winnipeg's Academy Optical has 12). */
const CHAIN_DEFAULT_COUNT = 12;
const KIT_IDS: ReadonlySet<string> = new Set(PROP_IDS);

/**
 * Lays a validated pack out on its map.
 *
 * @param pack - A pack that passed `validateCityPack` (and `extends` merging).
 * @param map - The pack's map.
 * @returns Local placements, derived rules and any warnings.
 */
export function layoutCity(pack: CityPack, map: GameMap): CityLayout {
  const warnings: string[] = [];
  const { meta } = map;
  /** Local metres of a point, or null (with a warning) when it lies outside the map. */
  const place = (point: LatLon, label: string): [number, number] | null => {
    if (insideMapBounds(meta, point)) return projectLatLon(meta, point.lat, point.lon);
    warnings.push(`${label} at ${point.lat}, ${point.lon} is outside the map (${meta.south}..${meta.north} N, ${meta.west}..${meta.east} E): skipped`);
    return null;
  };
  /** The model reference, or null (with a warning) when the engine can't build it. */
  const resolve = (model: ModelRef, label: string): ParsedModelRef | null => {
    const ref = parseModelRef(model);
    const known = ref !== null && (ref.kind === 'glb' || (ref.kind === 'kit' ? KIT_IDS.has(ref.id) : codeLandmark(ref) !== undefined));
    if (known) return ref;
    warnings.push(`${label}: unknown model "${model}": skipped`);
    return null;
  };

  const landmarks: PlacedLandmark[] = [];
  const suppressed = new Set<number>();
  for (const spec of pack.landmarks ?? []) {
    const label = `landmark "${spec.name}"`;
    const at = place(spec, label);
    const ref = resolve(spec.model, label);
    if (!at || !ref) continue;
    const yaw = headingToYaw(spec.heading ?? 0);
    const scale = spec.scale ?? 1;
    const replaced = replacedBuildings(map, at[0], at[1], yaw, scale, spec.replaces);
    for (const index of replaced) suppressed.add(index);
    landmarks.push({ name: spec.name, model: spec.model, ref, x: at[0], z: at[1], yaw, scale, suppressed: replaced });
  }

  const props: PlacedProp[] = [];
  for (const spec of pack.props ?? []) {
    const label = `prop "${spec.model}"`;
    const at = place(spec, label);
    const ref = resolve(spec.model, label);
    if (!at || !ref) continue;
    if (ref.kind === 'code') {
      warnings.push(`${label}: props take kit/ or glb: models; place code landmarks under "landmarks": skipped`);
      continue;
    }
    props.push({ model: spec.model, ref, x: at[0], z: at[1], yaw: headingToYaw(spec.heading ?? 0), scale: spec.scale ?? 1 });
  }

  const setPieces: PlacedSetPiece[] = [];
  for (const spec of pack.setPieces ?? []) {
    const at = place(spec, `set piece "${spec.kind}"`);
    if (!at) continue;
    setPieces.push({ kind: spec.kind, x: at[0], z: at[1], yaw: spec.heading === undefined ? null : headingToYaw(spec.heading) });
  }

  const homeKeepOuts: [number, number, number][] = [];
  for (const piece of setPieces) {
    const radius = SET_PIECE_HOME_CLEAR[piece.kind];
    if (radius > 0) homeKeepOuts.push([piece.x, piece.z, radius]);
  }
  for (const landmark of landmarks) homeKeepOuts.push([landmark.x, landmark.z, LANDMARK_HOME_CLEAR]);

  const placedSigns: PlacedNeonSign[] = [];
  for (const spec of pack.neonSigns?.placed ?? []) {
    const at = place(spec, `neon sign "${spec.text}"`);
    if (!at) continue;
    const normal: [number, number] | null =
      spec.heading === undefined ? null : [Math.sin(headingToMapHeading(spec.heading)), -Math.cos(headingToMapHeading(spec.heading))];
    placedSigns.push({ text: spec.text, x: at[0], z: at[1], normal });
  }

  // A child pack's chains append to its base's, so the cap is checked again after merging.
  const chainSpecs = pack.shopChains ?? [];
  if (chainSpecs.length > CITY_PACK_LIMITS.chains) warnings.push(`${chainSpecs.length} shop chains; only the first ${CITY_PACK_LIMITS.chains} are used`);
  const shopChains: ShopChainLayout[] = chainSpecs.slice(0, CITY_PACK_LIMITS.chains).map((spec) => {
    const placed: [number, number][] = [];
    for (const point of spec.placed ?? []) {
      const at = place(point, `shop "${spec.name}"`);
      if (at) placed.push(at);
    }
    // A chain with neither `auto` nor `placed` scatters with the defaults.
    const auto = spec.auto ?? (spec.placed ? undefined : {});
    return {
      name: spec.name,
      tagline: spec.tagline ?? '',
      motif: spec.motif ?? 'none',
      autoCount: auto ? (auto.count ?? CHAIN_DEFAULT_COUNT) : 0,
      minSpacing: auto?.minSpacing ?? MIN_SPACING,
      placed,
    };
  });

  return {
    map: withSpawn(map, pack, warnings),
    aurora: pack.sky?.aurora ?? true,
    landmarks,
    props,
    setPieces,
    suppressed,
    homeKeepOuts,
    neon: { autoText: pack.neonSigns?.auto?.text ?? null, autoCount: pack.neonSigns?.auto?.count, placed: placedSigns },
    shopChains,
    warnings,
  };
}

/**
 * The map buildings a landmark replaces: those whose centroid falls inside
 * one of its `replaces` rectangles (model frame, scaled with the model), or,
 * with no rectangles, the buildings whose footprint holds the origin.
 */
function replacedBuildings(
  map: GameMap,
  x: number,
  z: number,
  yaw: number,
  scale: number,
  replaces: readonly { x: number; z: number; halfX: number; halfZ: number }[] | undefined,
): number[] {
  const suppressed: number[] = [];
  if (!replaces) {
    map.buildings.forEach((building, index) => {
      if (pointInPolygon(x, z, building.footprint)) suppressed.push(index);
    });
    return suppressed;
  }
  const cos = Math.cos(yaw);
  const sin = Math.sin(yaw);
  map.buildings.forEach((building, index) => {
    const [cx, cz] = polygonCentroid(building.footprint);
    // World → model frame: inverse of the yaw rotation (and the scale).
    const dx = cx - x;
    const dz = cz - z;
    const lx = (dx * cos - dz * sin) / scale;
    const lz = (dx * sin + dz * cos) / scale;
    for (const claim of replaces) {
      if (Math.abs(lx - claim.x) <= claim.halfX && Math.abs(lz - claim.z) <= claim.halfZ) {
        // Guard against a big neighbour whose centroid happens to sit in
        // the claim but whose bulk is elsewhere: the claim centre must be
        // inside its footprint or its centroid well inside the claim.
        const claimX = x + (claim.x * cos + claim.z * sin) * scale;
        const claimZ = z + (-claim.x * sin + claim.z * cos) * scale;
        const inner = Math.abs(lx - claim.x) <= claim.halfX * 0.98 && Math.abs(lz - claim.z) <= claim.halfZ * 0.98;
        if (inner || pointInPolygon(claimX, claimZ, building.footprint)) suppressed.push(index);
        break;
      }
    }
  });
  return suppressed;
}

/**
 * The map with the pack's spawn written into its meta (every system reads
 * the spawn from there), snapped to the nearest road vertex. A spawn
 * outside the map keeps the pipeline's; a spawn without a heading faces
 * along the nearest road, the way closest to the pipeline's own spawn
 * heading.
 */
function withSpawn(map: GameMap, pack: CityPack, warnings: string[]): GameMap {
  const spawn = pack.spawn;
  if (!spawn) return map;
  if (!insideMapBounds(map.meta, spawn)) {
    warnings.push(`spawn at ${spawn.lat}, ${spawn.lon} is outside the map: using the map's own spawn`);
    return map;
  }
  const [px, pz] = projectLatLon(map.meta, spawn.lat, spawn.lon);
  // The map's spawn is always a road vertex, and the engine relies on it
  // (the spawn-street signpost finds its street by that vertex), so the
  // pack's spawn snaps to the nearest one; copied lat/lon is never exact.
  const vertex = nearestRoadVertex(map, px, pz);
  let x = px;
  let z = pz;
  if (vertex && vertex.distance <= SPAWN_SNAP) [x, z] = vertex.point;
  else warnings.push(`spawn at ${spawn.lat}, ${spawn.lon} is ${vertex ? `${vertex.distance.toFixed(0)} m` : 'far'} from the nearest road: the sleigh starts off-road`);
  const heading = spawn.heading === undefined ? roadHeadingAt(map, x, z) : headingToMapHeading(spawn.heading);
  return { ...map, meta: { ...map.meta, spawn: [x, z], spawnHeading: heading } };
}

/** The road vertex nearest (x, z) and how far it is, or null on a map without roads. */
function nearestRoadVertex(map: GameMap, x: number, z: number): { point: [number, number]; distance: number } | null {
  let best: { point: [number, number]; distance: number } | null = null;
  for (const road of map.roads) {
    for (const point of road.points) {
      const distance = Math.hypot(point[0] - x, point[1] - z);
      if (!best || distance < best.distance) best = { point: [point[0], point[1]], distance };
    }
  }
  return best;
}

/** Map heading (rad clockwise from north) along the road segment nearest (x, z). */
function roadHeadingAt(map: GameMap, x: number, z: number): number {
  let best = Infinity;
  let heading = map.meta.spawnHeading;
  for (const road of map.roads) {
    for (let i = 0; i + 1 < road.points.length; i++) {
      const [ax, az] = road.points[i];
      const [bx, bz] = road.points[i + 1];
      const dx = bx - ax;
      const dz = bz - az;
      const lengthSq = dx * dx + dz * dz;
      if (lengthSq === 0) continue;
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / lengthSq));
      const distance = Math.hypot(x - ax - t * dx, z - az - t * dz);
      if (distance >= best) continue;
      best = distance;
      // Clockwise from north (-z): atan2(east, north).
      heading = Math.atan2(dx, -dz);
    }
  }
  // Of the two ways along the road, take the one nearer the pipeline's heading.
  const turn = Math.atan2(Math.sin(heading - map.meta.spawnHeading), Math.cos(heading - map.meta.spawnHeading));
  return Math.abs(turn) > Math.PI / 2 ? heading + Math.PI : heading;
}
