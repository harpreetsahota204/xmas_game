import { describe, expect, it } from 'vitest';
import type { ShopChainLayout } from '../city/CityLayout';
import { loadPackFromDisk } from '../city/testing';
import { findHouseSites, type HouseModelFrame } from './HouseSites';
import { ringDistance } from './MapSpatial';
import { chainBayKeys, MIN_SPACING, nearChainFascia, planShopChains, spawnScore } from './ShopChainsPlan';
import { planShopWindows, planStorefronts } from './ShopWindowsPlan';

// Winnipeg facts (Academy Optical): load its pack explicitly, whatever the default city is.
const { map, layout } = loadPackFromDisk('winnipeg');
/** The clipped elf cottage at scale 1 (as HouseSites.test). */
const FRAME: HouseModelFrame = { width: 8.1, depth: 9.6, ridgeHeight: 7.1 };
const skip = new Set(layout.suppressed);
for (const site of findHouseSites(map, FRAME, { keepOut: layout.homeKeepOuts })) if (site.buildingIndex >= 0) skip.add(site.buildingIndex);
const storefronts = planStorefronts(map, skip);
const clinics = planShopChains(map, storefronts, layout.shopChains);

describe('planShopChains', () => {
  it('places ten to twelve clinics, at least MIN_SPACING apart', () => {
    expect(clinics.length).toBeGreaterThanOrEqual(10);
    expect(clinics.length).toBeLessThanOrEqual(12);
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

  it('is deterministic', () => {
    expect(planShopChains(map, planStorefronts(map, skip), layout.shopChains)).toEqual(clinics);
  });
});

describe('planShopChains with several chains and pinned shops', () => {
  const academy = layout.shopChains[0];
  const hardware: ShopChainLayout = { name: "BOB'S HARDWARE", tagline: '', motif: 'none', autoCount: 4, minSpacing: 300, placed: [] };
  const shops = planShopChains(map, storefronts, [academy, hardware]);
  const byChain = (chain: number) => shops.filter((shop) => shop.chain === chain);

  it('keeps the first chain exactly as it was planned alone', () => {
    expect(byChain(0)).toEqual(clinics);
  });

  it('keeps later chains off the buildings earlier chains took, and gives them no spawn shop', () => {
    const academyBuildings = new Set(byChain(0).map((shop) => shop.building));
    expect(byChain(1)).toHaveLength(4);
    for (const shop of byChain(1)) {
      expect(academyBuildings.has(shop.building)).toBe(false);
      expect(shop.spawn).toBe(false);
    }
  });

  it('puts a pinned shop on the storefront at its spot, and reports one with no storefront near it', () => {
    const target = byChain(1)[0];
    const skipped: string[] = [];
    const pinned = planShopChains(
      map,
      storefronts,
      [academy, { ...hardware, autoCount: 0, placed: [[target.fascia.x + 2, target.fascia.z + 2], [1e6, 1e6]] }],
      (message) => skipped.push(message),
    ).filter((shop) => shop.chain === 1);
    expect(pinned).toHaveLength(1);
    expect(pinned[0].building).toBe(target.building);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toContain("BOB'S HARDWARE");
  });
});

describe('clinic windows', () => {
  const plain = planShopWindows(map, {}, storefronts);
  const panes = planShopWindows(map, { clinicBays: chainBayKeys(clinics) }, storefronts);
  const keys = chainBayKeys(clinics);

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

describe('nearChainFascia', () => {
  it('flags points on the board and leaves the rest of the street alone', () => {
    const [clinic] = clinics;
    const { x, y, z } = clinic.fascia;
    expect(nearChainFascia(x + clinic.normal[0] * 0.3, y, z + clinic.normal[1] * 0.3, clinics)).toBe(true);
    expect(nearChainFascia(x, y + 3, z, clinics)).toBe(false);
    expect(nearChainFascia(x + clinic.normal[0] * 5, y, z + clinic.normal[1] * 5, clinics)).toBe(false);
  });
});
