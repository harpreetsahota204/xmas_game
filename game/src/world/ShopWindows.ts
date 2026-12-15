import * as THREE from 'three';
import { InteriorMappingMaterial } from 'three-fenestra';
import type { ShopChainLayout } from '../city/CityLayout';
import { keepStandardMaterial } from '../render/ToonMaterials';
import type { HouseSite } from './HouseSites';
import type { GameMap } from './MapData';
import { cellKey } from './MapSpatial';
import { chainBayKeys, planShopChains, type ChainShop } from './ShopChainsPlan';
import { planShopWindows, planStorefronts, SHOP_LIT_RATIO, type ShopPane } from './ShopWindowsPlan';

/**
 * Interior-mapped shop windows on every painted storefront: through each
 * painted storefront you see a lit 1930s Christmas shop with real parallax
 * depth (three-fenestra's `InteriorMappingMaterial`, Joost van Dongen's
 * interior mapping). Placement lives in ShopWindowsPlan.ts.
 *
 * Shops of a `spectacles` chain (ShopChainsPlan.ts; Winnipeg's Academy
 * Optical) show an optician's own rooms
 * (exam rooms, frame showroom, dispensary) from an atlas of their own, always
 * lit. A separate atlas rather than reserved cells of the shop atlas: the
 * GPU's float rounding of the library's cell hash can differ from the CPU
 * port near a cell boundary, which would put a toy shop in a clinic or an
 * exam room in a bakery.
 *
 * Draw cost: two draw calls (shops, clinics), four vertices per pane. Each
 * layer is one map-wide `InstancedMesh` of unit planes refilled with the
 * panes nearest the sleigh (like BuildingLights' wreaths); beyond
 * {@link VIEW_RADIUS} the façade's own painted shop glass shows, which at
 * that range and fog reads the same. Each instance's scale carries its pane
 * size, so one material serves every window (the library normalises the room
 * box by the plane's local size, which the instance matrix makes 1 × 1).
 *
 * The atlases load asynchronously; each layer stays hidden until its atlas
 * arrives (and for good if it is missing), leaving the painted glass in place.
 *
 * Usage (Game): construct, add {@link group} to the scene, call
 * {@link update} every frame with the sleigh position.
 */

// =============================================================================
// Tuning
// =============================================================================

/** An interior atlas under `public/`: desktop and mobile files, and its grid. */
interface AtlasFiles {
  url: string;
  mobile: string;
  columns: number;
  rows: number;
}

/** Shop atlas (4×4 cells of shop interiors). */
const SHOP_ATLAS: AtlasFiles = { url: 'textures/shops/shop-interiors-2048.webp', mobile: 'textures/shops/shop-interiors-1024.webp', columns: 4, rows: 4 };
/** Clinic atlas (4×1 cells: two exam rooms, the frame showroom, the dispensary). */
const CLINIC_ATLAS: AtlasFiles = { url: 'textures/shops/optical-interiors-2048.webp', mobile: 'textures/shops/optical-interiors-1024.webp', columns: 4, rows: 1 };

/**
 * Panes are drawn within this distance of the sleigh (m, × viewScale). At
 * 240 m a 2.5 m window is ~18 px wide in the chase camera and the fog has
 * started to swallow the street, so the swap to painted glass is invisible.
 */
const VIEW_RADIUS = 240;
/** Instance capacity (× viewScale): with every storefront glazed, downtown holds ~1,200 panes inside the radius. */
const MAX_PANES = 1600;
/** Clinic instance capacity: a clinic has 2-12 panes and they stand 250 m apart, so few are ever in range. */
const MAX_CLINIC_PANES = 64;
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
  /** Clinic panes in the city, and drawn now. */
  clinicPanes: number;
  clinicDrawn: number;
}

/** One instanced layer of panes sharing a material and back atlas. */
class PaneLayer {
  readonly mesh: THREE.InstancedMesh;
  private readonly grid = new Map<number, number[]>();
  private readonly material: InteriorMappingMaterial;
  /** The back atlas: an empty texture until the file loads. */
  private atlas = new THREE.Texture();
  private readonly windowIds: THREE.InstancedBufferAttribute;

  /**
   * @param panes - The layer's panes.
   * @param files - Atlas files and grid.
   * @param litRatio - The library's lit share (1: every window lit).
   * @param capacity - Instance capacity.
   * @param mobile - Load the mobile atlas.
   * @param name - Mesh name (scene breakdowns).
   */
  constructor(
    readonly panes: readonly ShopPane[],
    files: AtlasFiles,
    litRatio: number,
    capacity: number,
    mobile: boolean,
    name: string,
  ) {
    for (const [index, pane] of panes.entries()) {
      const key = cellKey(Math.floor(pane.x / GRID_CELL), Math.floor(pane.z / GRID_CELL));
      const list = this.grid.get(key);
      if (list) list.push(index);
      else this.grid.set(key, [index]);
    }
    this.material = new InteriorMappingMaterial({
      backAtlas: this.atlas,
      backAtlasCols: files.columns,
      backAtlasRows: files.rows,
      depth: ROOM_DEPTH,
      backScale: BACK_SCALE,
      planeSize: new THREE.Vector2(1, 1),
      instanced: true,
      roughness: GLASS_ROUGHNESS,
      metalness: 0,
      glassFresnelStrength: GLASS_FRESNEL,
      emissiveVariation: {
        litRatio,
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

    const geometry = new THREE.PlaneGeometry(1, 1);
    this.windowIds = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
    this.windowIds.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('instanceWindowId', this.windowIds);
    // No LOD tiers or fades: every drawn pane is full detail and opaque.
    geometry.setAttribute('instanceLod', new THREE.InstancedBufferAttribute(new Float32Array(capacity).fill(1), 1));
    geometry.setAttribute('instanceFade', new THREE.InstancedBufferAttribute(new Float32Array(capacity).fill(1), 1));
    this.mesh = new THREE.InstancedMesh(geometry, this.material, capacity);
    this.mesh.name = name;
    this.mesh.count = 0;
    // Refilled around the sleigh, so the bounds would always be stale.
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

    new THREE.TextureLoader().load(
      `${import.meta.env.BASE_URL}${mobile ? files.mobile : files.url}`,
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
      () => console.warn(`ShopWindows: ${files.url} failed to load; those storefronts stay painted.`),
    );
  }

  /** Refills the instances with the panes within `radius` of (x, z), nearest first; returns the count drawn. */
  fill(x: number, z: number, radius: number): number {
    const cells = Math.ceil(radius / GRID_CELL);
    const cx = Math.floor(x / GRID_CELL);
    const cz = Math.floor(z / GRID_CELL);
    const inRange: { index: number; distance: number }[] = [];
    for (let ix = cx - cells; ix <= cx + cells; ix++) {
      for (let iz = cz - cells; iz <= cz + cells; iz++) {
        const list = this.grid.get(cellKey(ix, iz));
        if (!list) continue;
        for (const index of list) {
          const pane = this.panes[index];
          const distance = Math.hypot(pane.x - x, pane.z - z);
          if (distance < radius) inRange.push({ index, distance });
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
    return count;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.atlas.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}

/** See the module comment. */
export class ShopWindows {
  /** Both pane layers; add to the scene (and keep it out of the ink pass). */
  readonly group = new THREE.Group();
  readonly stats: ShopWindowsStats;
  /** Every chain shop (spawn shop first); a spectacles chain's glass shows the optical rooms. */
  readonly chainShops: readonly ChainShop[];
  private readonly shops: PaneLayer;
  private readonly clinicPanes: PaneLayer;
  private readonly lastRefresh = new THREE.Vector2(Infinity, Infinity);
  private readonly radius: number;

  /**
   * @param map - The processed OSM slice.
   * @param viewScale - Detail/view-distance scale (mobile passes < 1).
   * @param houseSites - Houses drawn as cottages: left alone.
   * @param suppressed - Buildings landmarks replace (CityLayout's `suppressed`): left alone.
   * @param chains - The pack's shop chains (CityLayout's `shopChains`).
   */
  constructor(map: GameMap, viewScale: number, houseSites: readonly HouseSite[], suppressed: ReadonlySet<number>, chains: readonly ShopChainLayout[]) {
    const skip = new Set(suppressed);
    for (const site of houseSites) if (site.buildingIndex >= 0) skip.add(site.buildingIndex);
    const storefronts = planStorefronts(map, skip);
    this.chainShops = planShopChains(map, storefronts, chains, (message) => console.warn(`[city] ${message}`));
    // The optical rooms only make sense behind an optician's glass; other chains keep the shop atlas.
    const opticians = this.chainShops.filter((shop) => chains[shop.chain].motif === 'spectacles');
    const panes = planShopWindows(
      map,
      { cells: SHOP_ATLAS.columns * SHOP_ATLAS.rows, clinicBays: chainBayKeys(opticians), clinicCells: CLINIC_ATLAS.columns * CLINIC_ATLAS.rows },
      storefronts,
    );
    this.radius = VIEW_RADIUS * viewScale;
    const mobile = viewScale < 1;
    const shopPanes = panes.filter((pane) => !pane.clinic);
    this.shops = new PaneLayer(shopPanes, SHOP_ATLAS, SHOP_LIT_RATIO, Math.max(1, Math.round(MAX_PANES * viewScale)), mobile, 'ShopWindows');
    // Clinics keep their lamps on all night: a lit ratio of 1 lights every pane whatever its hash.
    this.clinicPanes = new PaneLayer(panes.filter((pane) => pane.clinic), CLINIC_ATLAS, 1, MAX_CLINIC_PANES, mobile, 'ClinicWindows');
    this.group.name = 'ShopWindows';
    this.group.add(this.shops.mesh, this.clinicPanes.mesh);

    this.stats = {
      panes: shopPanes.length,
      shops: new Set(shopPanes.map((pane) => pane.id.join(','))).size,
      drawn: 0,
      clinicPanes: this.clinicPanes.panes.length,
      clinicDrawn: 0,
    };
  }

  /**
   * Refills the panes around the sleigh when it has moved far enough.
   *
   * @param position - Sleigh position (world).
   */
  update(position: THREE.Vector3): void {
    if (Math.hypot(position.x - this.lastRefresh.x, position.z - this.lastRefresh.y) < REFRESH_DISTANCE) return;
    this.lastRefresh.set(position.x, position.z);
    this.stats.drawn = this.shops.fill(position.x, position.z, this.radius);
    this.stats.clinicDrawn = this.clinicPanes.fill(position.x, position.z, this.radius);
  }

  dispose(): void {
    this.shops.dispose();
    this.clinicPanes.dispose();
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
