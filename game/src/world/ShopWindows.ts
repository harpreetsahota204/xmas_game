import * as THREE from 'three';
import { InteriorMappingMaterial } from 'three-fenestra';
import { keepStandardMaterial } from '../render/ToonMaterials';
import type { HouseSite } from './HouseSites';
import { landmarkSuppressedBuildings } from './Landmarks';
import type { GameMap } from './MapData';
import { cellKey } from './MapSpatial';
import { clinicBayKeys, planOpticalClinics, type OpticalClinic } from './OpticalClinicsPlan';
import { planShopWindows, planStorefronts, SHOP_LIT_RATIO, type ShopPane } from './ShopWindowsPlan';

/**
 * Interior-mapped shop windows on every painted storefront: through each
 * painted storefront you see a lit 1930s Christmas shop with real parallax
 * depth (three-fenestra's `InteriorMappingMaterial`, Joost van Dongen's
 * interior mapping). Placement lives in ShopWindowsPlan.ts.
 *
 * Draw cost: one draw call, four vertices per pane. One map-wide
 * `InstancedMesh` of unit planes is refilled with the panes nearest the
 * sleigh (like BuildingLights' wreaths); beyond {@link VIEW_RADIUS} the
 * façade's own painted shop glass shows, which at that range and fog reads
 * the same. Each instance's scale carries its pane size, so one material
 * serves every window (the library normalises the room box by the plane's
 * local size, which the instance matrix makes 1 × 1).
 *
 * The atlas loads asynchronously; the windows stay hidden until it arrives
 * (and for good if it is missing), leaving the painted glass in place.
 *
 * Usage (Game): construct, add {@link mesh} to the scene, call
 * {@link update} every frame with the sleigh position.
 */

// =============================================================================
// Tuning
// =============================================================================

/**
 * Atlas files under `public/`, desktop and mobile (named by width): 4×5
 * cells, the sixteen shop interiors in the top four rows and the Academy
 * Optical clinic's four rooms in the bottom row.
 */
const ATLAS_URL = 'textures/shops/shop-interiors-2048.webp';
const ATLAS_URL_MOBILE = 'textures/shops/shop-interiors-1024.webp';
const ATLAS_COLUMNS = 4;
const ATLAS_ROWS = 5;
/** Cells ordinary shops show, and the clinic rooms (`[first, end)`). */
const SHOP_CELLS: [number, number] = [0, 16];
const CLINIC_CELLS: [number, number] = [16, 20];

/**
 * Panes are drawn within this distance of the sleigh (m, × viewScale). At
 * 240 m a 2.5 m window is ~18 px wide in the chase camera and the fog has
 * started to swallow the street, so the swap to painted glass is invisible.
 */
const VIEW_RADIUS = 240;
/** Instance capacity (× viewScale): with every storefront glazed, downtown holds ~1,200 panes inside the radius. */
const MAX_PANES = 1600;
/** Pane lookup grid cell (m) and the sleigh travel (m) that triggers a refill. */
const GRID_CELL = 50;
const REFRESH_DISTANCE = 4;

/**
 * Room depth as a fraction of the pane's larger side: a 2.5 m window opens
 * onto a ~2 m-deep display and shop, enough parallax to read as a room from
 * a passing sleigh without the back wall swimming away.
 */
const ROOM_DEPTH = 0.8;
/** Back-wall share of each atlas cell (the atlas is painted to the library's 0.66 framing). */
const BACK_SCALE = 0.66;

/**
 * Interior light (linear multipliers on the pre-lit bake). The bake already
 * carries its lamps' warmth, so lit shops only get a slight incandescent
 * tint and a per-shop dimmer; the max channel stays under the bloom
 * threshold (1.05) for almost every pixel, so the room stays readable
 * instead of flaring and only the baked lamp cores tip over. 1930s shops are
 * all incandescent, so there is no cool tone. Closed shops keep a faint blue
 * street-light read of their silhouettes.
 */
const LIT_TONE = new THREE.Color(1.0, 0.94, 0.84);
const LIT_BRIGHT_MIN = 0.72;
const LIT_BRIGHT_RANGE = 0.2;
const DARK_TONE = new THREE.Color(0.07, 0.08, 0.12);
/** Plate-glass sheen at grazing angles (cool sky reflection), kept faint for the night. */
const GLASS_FRESNEL = 0.22;
const GLASS_ROUGHNESS = 0.3;

/** Placement and draw statistics (for QA and the budget probe). */
export interface ShopWindowsStats {
  panes: number;
  shops: number;
  /** Panes currently drawn around the sleigh. */
  drawn: number;
}

/** See the module comment. */
export class ShopWindows {
  /** The instanced panes; add to the scene (and keep it out of the ink pass). */
  readonly mesh: THREE.InstancedMesh;
  readonly stats: ShopWindowsStats;
  /** The Academy Optical clinics whose glass shows the optical rooms (spawn clinic first). */
  readonly clinics: readonly OpticalClinic[];
  private readonly panes: ShopPane[];
  private readonly grid = new Map<number, number[]>();
  private readonly material: InteriorMappingMaterial;
  /** The back atlas: an empty texture until the file loads. */
  private atlas = new THREE.Texture();
  private readonly windowIds: THREE.InstancedBufferAttribute;
  private readonly lastRefresh = new THREE.Vector2(Infinity, Infinity);
  private readonly radius: number;

  /**
   * @param map - The processed OSM slice.
   * @param viewScale - Detail/view-distance scale (mobile passes < 1).
   * @param houseSites - Houses drawn as cottages: left alone.
   */
  constructor(map: GameMap, viewScale: number, houseSites: readonly HouseSite[]) {
    const skip = landmarkSuppressedBuildings(map);
    for (const site of houseSites) if (site.buildingIndex >= 0) skip.add(site.buildingIndex);
    const storefronts = planStorefronts(map, skip);
    this.clinics = planOpticalClinics(map, storefronts);
    this.panes = planShopWindows(
      map,
      { cells: ATLAS_COLUMNS * ATLAS_ROWS, shopCells: SHOP_CELLS, clinicBays: clinicBayKeys(this.clinics), clinicCells: CLINIC_CELLS },
      storefronts,
    );
    this.radius = VIEW_RADIUS * viewScale;
    for (const [index, pane] of this.panes.entries()) {
      const key = cellKey(Math.floor(pane.x / GRID_CELL), Math.floor(pane.z / GRID_CELL));
      const list = this.grid.get(key);
      if (list) list.push(index);
      else this.grid.set(key, [index]);
    }

    this.material = new InteriorMappingMaterial({
      backAtlas: this.atlas,
      backAtlasCols: ATLAS_COLUMNS,
      backAtlasRows: ATLAS_ROWS,
      depth: ROOM_DEPTH,
      backScale: BACK_SCALE,
      planeSize: new THREE.Vector2(1, 1),
      instanced: true,
      roughness: GLASS_ROUGHNESS,
      metalness: 0,
      glassFresnelStrength: GLASS_FRESNEL,
      emissiveVariation: {
        litRatio: SHOP_LIT_RATIO,
        warm: LIT_TONE,
        cool: LIT_TONE,
        coolChance: 0,
        brightMin: LIT_BRIGHT_MIN,
        brightRange: LIT_BRIGHT_RANGE,
        dim: DARK_TONE,
      },
    });
    // Pre-lit painted interiors: cel-shading would flatten the room and drop the parallax shader.
    keepStandardMaterial(this.material);

    const capacity = Math.max(1, Math.round(MAX_PANES * viewScale));
    const geometry = new THREE.PlaneGeometry(1, 1);
    this.windowIds = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
    this.windowIds.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('instanceWindowId', this.windowIds);
    // No LOD tiers or fades: every drawn pane is full detail and opaque.
    geometry.setAttribute('instanceLod', new THREE.InstancedBufferAttribute(new Float32Array(capacity).fill(1), 1));
    geometry.setAttribute('instanceFade', new THREE.InstancedBufferAttribute(new Float32Array(capacity).fill(1), 1));
    this.mesh = new THREE.InstancedMesh(geometry, this.material, capacity);
    this.mesh.name = 'ShopWindows';
    this.mesh.count = 0;
    // Refilled around the sleigh, so the bounds would always be stale.
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

    new THREE.TextureLoader().load(
      `${import.meta.env.BASE_URL}${viewScale < 1 ? ATLAS_URL_MOBILE : ATLAS_URL}`,
      (texture) => {
        texture.colorSpace = THREE.SRGBColorSpace;
        texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
        texture.anisotropy = 8;
        this.atlas.dispose();
        this.atlas = texture;
        this.material.setBackAtlas(texture);
        this.mesh.visible = true;
      },
      undefined,
      () => console.warn('ShopWindows: shop-interior atlas failed to load; storefronts stay painted.'),
    );

    this.stats = { panes: this.panes.length, shops: new Set(this.panes.map((pane) => pane.id.join(','))).size, drawn: 0 };
  }

  /**
   * Refills the panes around the sleigh when it has moved far enough.
   *
   * @param position - Sleigh position (world).
   */
  update(position: THREE.Vector3): void {
    if (Math.hypot(position.x - this.lastRefresh.x, position.z - this.lastRefresh.y) < REFRESH_DISTANCE) return;
    this.lastRefresh.set(position.x, position.z);
    const cells = Math.ceil(this.radius / GRID_CELL);
    const cx = Math.floor(position.x / GRID_CELL);
    const cz = Math.floor(position.z / GRID_CELL);
    const inRange: { index: number; distance: number }[] = [];
    for (let ix = cx - cells; ix <= cx + cells; ix++) {
      for (let iz = cz - cells; iz <= cz + cells; iz++) {
        const list = this.grid.get(cellKey(ix, iz));
        if (!list) continue;
        for (const index of list) {
          const pane = this.panes[index];
          const distance = Math.hypot(pane.x - position.x, pane.z - position.z);
          if (distance < this.radius) inRange.push({ index, distance });
        }
      }
    }
    // Nearest first, so a capacity overflow drops the farthest panes.
    inRange.sort((a, b) => a.distance - b.distance);
    const count = Math.min(inRange.length, this.windowIds.count);
    for (let slot = 0; slot < count; slot++) {
      const pane = this.panes[inRange[slot].index];
      this.mesh.setMatrixAt(slot, paneMatrix(pane, scratchMatrix));
      this.windowIds.setXYZ(slot, pane.id[0], pane.id[1], pane.id[2]);
    }
    this.mesh.count = count;
    this.mesh.instanceMatrix.needsUpdate = true;
    this.windowIds.needsUpdate = true;
    this.stats.drawn = count;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.atlas.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}

const scratchMatrix = new THREE.Matrix4();
const scratchQuaternion = new THREE.Quaternion();
const scratchPosition = new THREE.Vector3();
const scratchScale = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

/**
 * Instance matrix of a pane: the unit plane scaled to the pane, turned to face
 * out of its wall. Local z is scaled by the larger side because the library
 * measures room depth (and the camera's distance) in units of the plane's
 * larger side.
 */
function paneMatrix(pane: ShopPane, out: THREE.Matrix4): THREE.Matrix4 {
  scratchQuaternion.setFromAxisAngle(UP, pane.yaw);
  scratchScale.set(pane.width, pane.height, Math.max(pane.width, pane.height));
  return out.compose(scratchPosition.set(pane.x, pane.y, pane.z), scratchQuaternion, scratchScale);
}
