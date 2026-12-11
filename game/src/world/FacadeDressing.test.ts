import { describe, expect, it } from 'vitest';
import { FacadeStyle } from '../render/ToonMaterials';
import { buildFacadeDressing, type DressedBuilding } from './FacadeDressing';

/** A 30 x 16 m block, wound either way round. */
function block(height: number, style: FacadeStyle, seed: number, reverse = false): DressedBuilding {
  const footprint: [number, number][] = [[0, 0], [30, 0], [30, 16], [0, 16]];
  return { footprint: reverse ? footprint.reverse() : footprint, height, style, seed };
}

describe('buildFacadeDressing', () => {
  it('gives warehouses and stone blocks a cornice, and nothing to houses or low sheds', () => {
    expect(buildFacadeDressing([block(12, FacadeStyle.House, 0.3), block(4, FacadeStyle.Warehouse, 0.3)]).triangles).toBe(0);
    // Stone: 5 faces x 4 edges x 2 triangles.
    const stone = buildFacadeDressing([block(12, FacadeStyle.Commercial, 0.3)]);
    expect(stone.triangles).toBe(40);
  });

  it('turns every cornice face outward whichever way the footprint winds', () => {
    for (const reverse of [false, true]) {
      const [mesh] = buildFacadeDressing([block(12, FacadeStyle.Commercial, 0.3, reverse)]).meshes;
      const pos = mesh.geometry.attributes.position;
      const normal = mesh.geometry.attributes.normal;
      for (let i = 0; i < pos.count; i += 6) {
        // Side faces (not the soffits/top) point away from the block centre.
        if (Math.abs(normal.getY(i)) > 0.5) continue;
        const outX = pos.getX(i) - 15;
        const outZ = pos.getZ(i) - 8;
        expect(normal.getX(i) * outX + normal.getZ(i) * outZ).toBeGreaterThan(0);
      }
    }
  });

  it('hangs fire escapes on some tall warehouses, and drops them on mobile', () => {
    const tall = Array.from({ length: 40 }, (_, i) => block(20, FacadeStyle.Warehouse, (i + 0.5) / 40));
    const corniceOnly = 40 * 5 * 4 * 2;
    const desktop = buildFacadeDressing(tall).triangles;
    expect(desktop).toBeGreaterThan(corniceOnly + 1000);
    expect(buildFacadeDressing(tall, { viewScale: 0.55 }).triangles).toBe(corniceOnly);
  });
});
