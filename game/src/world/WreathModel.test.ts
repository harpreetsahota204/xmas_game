import { describe, expect, it } from 'vitest';
import { createWreathFarGeometry, createWreathGeometry } from './WreathModel';

describe('WreathModel', () => {
  const near = createWreathGeometry();
  const far = createWreathFarGeometry();
  const triangles = (geometry: typeof near): number => geometry.getAttribute('position').count / 3;

  it('stays inside its triangle budgets (near ≤ 2.4k, far ≤ 220)', () => {
    expect(triangles(near)).toBeLessThanOrEqual(2400);
    expect(triangles(far)).toBeLessThanOrEqual(220);
    expect(triangles(far)).toBeLessThan(triangles(near) / 8);
  });

  it('hangs flush on the wall: at most a sprig tip behind z = 0, ring about radius 1, bow on top', () => {
    for (const geometry of [near, far]) {
      geometry.computeBoundingBox();
      const box = geometry.boundingBox!;
      // BuildingLightsPlan hangs the frame 5 cm off the brick (> 0.09 of a 0.44 m radius).
      expect(box.min.z).toBeGreaterThanOrEqual(-0.09);
      expect(box.max.z).toBeLessThan(0.6);
      expect(box.max.x).toBeGreaterThan(1.1);
      expect(box.max.x).toBeLessThan(1.6);
      // The bow sits above the ring's top.
      expect(box.max.y).toBeGreaterThan(1.1);
    }
  });

  it('carries vertex colours and normals for the toon material', () => {
    for (const geometry of [near, far]) {
      expect(geometry.getAttribute('color').count).toBe(geometry.getAttribute('position').count);
      expect(geometry.getAttribute('normal')).toBeDefined();
    }
  });
});
