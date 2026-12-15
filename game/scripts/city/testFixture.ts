/**
 * A tiny hand-drawn Overpass dump for the map-pipeline and new-city tests.
 *
 * Ways are drawn in local metres around ORIGIN (+x east, +z south, the
 * game's ground plane) and converted to lat/lon with the pipeline's own
 * scale, so test expectations can be written in metres.
 */
import { metresPerDegree } from './mapPipeline.mjs';

export const ORIGIN = { lat: 50, lon: -97 };
export const SCALE = metresPerDegree(ORIGIN.lat);
/** A bbox 400 m on a side centred on ORIGIN. */
export const BBOX = {
  south: ORIGIN.lat - 200 / SCALE.lat,
  north: ORIGIN.lat + 200 / SCALE.lat,
  west: ORIGIN.lon - 200 / SCALE.lon,
  east: ORIGIN.lon + 200 / SCALE.lon,
};

type Member = { type: string; ref: number; role: string };
type Element = {
  type: string;
  id: number;
  lat?: number;
  lon?: number;
  nodes?: number[];
  members?: Member[];
  tags?: Record<string, string>;
};

/** Builds a tiny Overpass dump from ways drawn in local metres. */
export class FixtureDump {
  readonly elements: Element[] = [];
  private nextId = 1;

  /** Adds a node at local [x, z] and returns its id. */
  node(x: number, z: number): number {
    const id = this.nextId++;
    this.elements.push({ type: 'node', id, lat: ORIGIN.lat - z / SCALE.lat, lon: ORIGIN.lon + x / SCALE.lon });
    return id;
  }

  /** Adds a way through the given local points (closed when `closed`) and returns its id. */
  way(tags: Record<string, string>, points: [number, number][], closed = false, id = this.nextId++): number {
    const refs = points.map(([x, z]) => this.node(x, z));
    if (closed) refs.push(refs[0]);
    this.elements.push({ type: 'way', id, nodes: refs, tags });
    return id;
  }

  /** Adds nodes at local points and returns their ids, for ways that must share nodes. */
  nodes(points: [number, number][]): number[] {
    return points.map(([x, z]) => this.node(x, z));
  }

  /** Adds a way through existing node ids and returns its id. */
  wayRefs(tags: Record<string, string>, refs: number[], id = this.nextId++): number {
    this.elements.push({ type: 'way', id, nodes: refs, tags });
    return id;
  }

  /** Adds a relation whose members are `[role, wayId]` pairs and returns its id. */
  relation(tags: Record<string, string>, members: [string, number][]): number {
    const id = this.nextId++;
    this.elements.push({ type: 'relation', id, members: members.map(([role, ref]) => ({ type: 'way', ref, role })), tags });
    return id;
  }

  /** Adds a closed square of side `size` with its corner at [x, z]. */
  square(tags: Record<string, string>, x: number, z: number, size: number, id?: number): number {
    return this.way(tags, [[x, z], [x + size, z], [x + size, z + size], [x, z + size]], true, id);
  }
}

/**
 * The standard fixture: one example of each rule the pipeline applies.
 *
 * @returns The dump, ready for buildGameMap or to write to disk.
 */
export function standardFixture(): FixtureDump {
  const dump = new FixtureDump();
  // An unnamed residential street right through the centre, and a named
  // primary 60 m north with a collinear middle vertex.
  dump.way({ highway: 'residential' }, [[-100, 5], [100, 5]]);
  dump.way({ highway: 'primary', name: 'Rue Main Street', 'name:en': 'Main Street' }, [[-100, -60], [0, -60], [100, -60]]);
  dump.way({ highway: 'primary_link' }, [[100, -60], [120, -40]]);
  dump.way({ highway: 'footway', name: 'Path' }, [[0, 0], [0, 50]]);
  dump.square({ building: 'office', height: '19.9 m' }, 10, 20, 20);
  dump.square({ building: 'apartments', 'building:levels': '2;3' }, 40, 20, 20);
  dump.square({ building: 'house' }, 70, 20, 10);
  dump.square({ building: 'yes' }, -40, 20, 20, 9001);
  dump.square({ building: 'tower', height: '124' }, -70, 20, 20);
  dump.square({ building: 'kiosk' }, -90, 20, 1.5);
  dump.square({ natural: 'water' }, -150, 100, 40);
  dump.square({ leisure: 'park' }, 100, 100, 40);
  dump.square({ leisure: 'marina' }, 150, 150, 20);
  return dump;
}
