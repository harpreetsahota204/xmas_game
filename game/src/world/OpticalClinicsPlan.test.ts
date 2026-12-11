import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { findHouseSites, type HouseModelFrame } from './HouseSites';
import { landmarkSuppressedBuildings } from './Landmarks';
import type { GameMap } from './MapData';
import { pointInPolygon, ringDistance } from './MapSpatial';
import { clinicBayKeys, MIN_SPACING, nearClinicFascia, planOpticalClinics, spawnScore } from './OpticalClinicsPlan';
import { planShopWindows, planStorefronts } from './ShopWindowsPlan';

const map = JSON.parse(readFileSync('public/data/map.json', 'utf8')) as GameMap;
/** The clipped elf cottage at scale 1 (as HouseSites.test). */
const FRAME: HouseModelFrame = { width: 8.1, depth: 9.6, ridgeHeight: 7.1 };
const skip = landmarkSuppressedBuildings(map);
for (const site of findHouseSites(map, FRAME)) if (site.buildingIndex >= 0) skip.add(site.buildingIndex);
const storefronts = planStorefronts(map, skip);
const clinics = planOpticalClinics(map, storefronts);

describe('planOpticalClinics', () => {
  it('places six to eight clinics, at least 250 m apart', () => {
    expect(clinics.length).toBeGreaterThanOrEqual(6);
    expect(clinics.length).toBeLessThanOrEqual(8);
    for (let i = 0; i < clinics.length; i++) {
      for (let j = i + 1; j < clinics.length; j++) {
        const gap = Math.hypot(clinics[i].fascia.x - clinics[j].fascia.x, clinics[i].fascia.z - clinics[j].fascia.z);
        expect(gap).toBeGreaterThanOrEqual(MIN_SPACING);
      }
    }
  });

  it('spreads them over the district: every quadrant around its centre gets one', () => {
    const xs = clinics.map((clinic) => clinic.fascia.x);
    const zs = clinics.map((clinic) => clinic.fascia.z);
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
    const cz = (Math.min(...zs) + Math.max(...zs)) / 2;
    const quadrants = new Set(clinics.map((clinic) => `${clinic.fascia.x < cx}:${clinic.fascia.z < cz}`));
    expect(quadrants.size).toBe(4);
  });

  it('mixes one-storey shop blocks and ground-floor shops of taller buildings', () => {
    const kinds = clinics.map((clinic) => clinic.kind);
    expect(kinds.filter((kind) => kind === 'standalone').length).toBeGreaterThanOrEqual(2);
    expect(kinds.filter((kind) => kind === 'ground-floor').length).toBeGreaterThanOrEqual(2);
  });

  it('puts one clinic right in front of the spawn, facing the first frame', () => {
    const [spawn, ...rest] = clinics;
    expect(spawn.spawn).toBe(true);
    expect(rest.every((clinic) => !clinic.spawn)).toBe(true);
    const { spawn: [sx, sz], spawnHeading: h } = map.meta;
    const fx = Math.sin(h);
    const fz = -Math.cos(h);
    const dx = spawn.fascia.x - sx;
    const dz = spawn.fascia.z - sz;
    const ahead = dx * fx + dz * fz;
    expect(ahead).toBeGreaterThanOrEqual(15);
    expect(ahead).toBeLessThanOrEqual(60);
    // Inside the 16:9 chase-camera frame (±0.69 rad from 6.5 m behind the sleigh), facing the camera.
    const cx = spawn.fascia.x - (sx - fx * 6.5);
    const cz = spawn.fascia.z - (sz - fz * 6.5);
    expect(Math.abs(Math.atan2(cx * -fz + cz * fx, cx * fx + cz * fz))).toBeLessThan(0.65);
    expect(-(spawn.normal[0] * cx + spawn.normal[1] * cz) / Math.hypot(cx, cz)).toBeGreaterThan(0.35);
    expect(spawnScore(spawn, [sx, sz], h)).toBeGreaterThan(-Infinity);
  });

  it('hangs every fascia flat on its own wall, over the shop glass and inside the shop storey', () => {
    for (const clinic of clinics) {
      const building = map.buildings[clinic.building];
      expect(ringDistance(clinic.fascia.x, clinic.fascia.z, building.footprint)).toBeLessThan(0.05);
      for (const side of [-0.5, 0.5]) {
        const x = clinic.fascia.x + clinic.along[0] * clinic.fascia.width * side;
        const z = clinic.fascia.z + clinic.along[1] * clinic.fascia.width * side;
        expect(ringDistance(x, z, building.footprint)).toBeLessThan(0.05);
      }
      const front = storefronts.find((s) => s.building === clinic.building && s.runIndex === clinic.runIndex && s.bay === clinic.bays[0]);
      expect(front).toBeDefined();
      expect(clinic.fascia.y - clinic.fascia.height / 2).toBeGreaterThan(front?.glassTop ?? Infinity);
      expect(clinic.fascia.y + clinic.fascia.height / 2).toBeLessThanOrEqual(front?.groundHeight ?? 0);
      expect(clinic.fascia.height).toBeGreaterThanOrEqual(0.55);
      // Readable name: at least 5 m of fascia.
      expect(clinic.fascia.width).toBeGreaterThanOrEqual(5);
      // The bracket hangs off the same wall, high enough that the sign clears the pavement.
      expect(ringDistance(clinic.blade.x, clinic.blade.z, building.footprint)).toBeLessThan(0.05);
      expect(clinic.blade.y).toBeLessThan(building.height);
    }
  });

  it('stands rooftop signs only on one-storey clinics, on the roof behind the façade', () => {
    expect(clinics.some((clinic) => clinic.roof)).toBe(true);
    for (const clinic of clinics) {
      if (!clinic.roof) continue;
      expect(clinic.kind).toBe('standalone');
      expect(pointInPolygon(clinic.roof.x, clinic.roof.z, map.buildings[clinic.building].footprint)).toBe(true);
      expect(clinic.roof.y - clinic.roof.height / 2).toBeGreaterThan(map.buildings[clinic.building].height);
    }
  });

  it('is deterministic', () => {
    expect(planOpticalClinics(map, planStorefronts(map, skip))).toEqual(clinics);
  });
});

describe('clinic windows', () => {
  const plain = planShopWindows(map, {}, storefronts);
  const panes = planShopWindows(map, { clinicBays: clinicBayKeys(clinics) }, storefronts);
  const keys = clinicBayKeys(clinics);

  it('flags every pane of every clinic bay, and only those, always lit', () => {
    expect(keys.size).toBe(clinics.reduce((n, clinic) => n + clinic.bays.length, 0));
    const flagged = panes.filter((pane) => pane.clinic);
    for (const clinic of clinics) expect(flagged.some((pane) => pane.building === clinic.building)).toBe(true);
    for (const pane of flagged) {
      expect(pane.lit).toBe(true);
      expect(pane.cell).toBeLessThan(4);
    }
    expect(panes.length).toBe(plain.length);
  });

  it('leaves the shop windows of every other building exactly as they were', () => {
    // Next door to a clinic a shop may pick a different room: it no longer has to avoid the one the clinic bay showed.
    const hosts = new Set(clinics.map((clinic) => clinic.building));
    const others = panes.filter((pane) => !hosts.has(pane.building));
    expect(others.length).toBeGreaterThan(1000);
    expect(others).toEqual(plain.filter((pane) => !hosts.has(pane.building)));
  });
});

describe('nearClinicFascia', () => {
  it('flags points on the board and leaves the rest of the street alone', () => {
    const [clinic] = clinics;
    const { x, y, z } = clinic.fascia;
    expect(nearClinicFascia(x + clinic.normal[0] * 0.3, y, z + clinic.normal[1] * 0.3, clinics)).toBe(true);
    expect(nearClinicFascia(x, y + 3, z, clinics)).toBe(false);
    expect(nearClinicFascia(x + clinic.normal[0] * 5, y, z + clinic.normal[1] * 5, clinics)).toBe(false);
  });
});
