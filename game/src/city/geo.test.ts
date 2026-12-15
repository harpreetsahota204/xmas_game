import { describe, expect, it } from 'vitest';
import { loadPackFromDisk } from './testing';
import { headingToMapHeading, headingToYaw, insideMapBounds, mapHeadingToHeading, projectLatLon, unprojectLocal, yawToHeading } from './geo';

const { map } = loadPackFromDisk('winnipeg');
const { meta } = map;

describe('projectLatLon / unprojectLocal', () => {
  it('projects like the offline map pipeline (origin → 0, north → -z, east → +x)', () => {
    const [x0, z0] = projectLatLon(meta, meta.originLat, meta.originLon);
    expect(Math.abs(x0)).toBeLessThan(1e-9);
    expect(Math.abs(z0)).toBeLessThan(1e-9);
    const [, zn] = projectLatLon(meta, meta.originLat + 0.001, meta.originLon);
    const [xe] = projectLatLon(meta, meta.originLat, meta.originLon + 0.001);
    expect(zn).toBeCloseTo(-110.54, 2);
    expect(xe).toBeGreaterThan(70);
  });

  it('round-trips local metres through lat/lon to well under a millimetre', () => {
    for (const [x, z] of [[0, 0], [-390, -592.4], [1000, -1100], [-1080, 1200], [317.37258300203047, 662.6274169979695]]) {
      const { lat, lon } = unprojectLocal(meta, x, z);
      const [rx, rz] = projectLatLon(meta, lat, lon);
      expect(Math.abs(rx - x)).toBeLessThan(1e-6);
      expect(Math.abs(rz - z)).toBeLessThan(1e-6);
    }
  });

  it('round-trips lat/lon through local metres', () => {
    const [x, z] = projectLatLon(meta, 49.8896, -97.1305);
    const back = unprojectLocal(meta, x, z);
    expect(back.lat).toBeCloseTo(49.8896, 12);
    expect(back.lon).toBeCloseTo(-97.1305, 12);
  });

  it('tells points inside the map from points outside it', () => {
    expect(insideMapBounds(meta, { lat: 49.894, lon: -97.133 })).toBe(true);
    expect(insideMapBounds(meta, { lat: meta.north + 0.001, lon: -97.133 })).toBe(false);
    expect(insideMapBounds(meta, { lat: 49.894, lon: meta.west - 0.001 })).toBe(false);
  });
});

describe('compass headings', () => {
  it('turns a heading into the model yaw that points the model front that way', () => {
    // Model front (+Z) points along (sin yaw, cos yaw) in x-east / z-south.
    const front = (heading: number): [number, number] => [Math.sin(headingToYaw(heading)), Math.cos(headingToYaw(heading))];
    const close = ([a, b]: [number, number], [c, d]: [number, number]) => {
      expect(a).toBeCloseTo(c, 12);
      expect(b).toBeCloseTo(d, 12);
    };
    close(front(0), [0, -1]); // north is -z
    close(front(90), [1, 0]); // east is +x
    close(front(180), [0, 1]);
    close(front(270), [-1, 0]);
    // A model built facing +z (south) needs no turn at all.
    expect(headingToYaw(180)).toBe(0);
  });

  it('round-trips headings and yaws, wrapping into [0, 360)', () => {
    for (const heading of [0, 28.481731995953222, 90, 114.89920052476891, 180, 223.98715836250707, 359.5]) {
      expect(yawToHeading(headingToYaw(heading))).toBeCloseTo(heading, 9);
      expect(mapHeadingToHeading(headingToMapHeading(heading))).toBeCloseTo(heading, 9);
    }
    for (const yaw of [-0.7677207420219059, 0, 1, Math.PI, -3]) {
      const back = headingToYaw(yawToHeading(yaw));
      expect(Math.cos(back)).toBeCloseTo(Math.cos(yaw), 12);
      expect(Math.sin(back)).toBeCloseTo(Math.sin(yaw), 12);
    }
    expect(yawToHeading(-Math.PI)).toBeCloseTo(0, 9);
  });

  it('matches the map spawn heading exactly for the Winnipeg pack', () => {
    expect(headingToMapHeading(28.481731995953222)).toBe(meta.spawnHeading);
  });
});
