import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';
import { createRenderer } from '../core/Renderer';
import { CartoonNoirPipeline } from '../render/CartoonNoirPipeline';
import { toonifyScene } from '../render/ToonMaterials';
import { CAMERA_DISTANCE, CAMERA_FOV, ROOM } from './shopBake/kit';
import { fill, SHOPS, type RoomContext } from './shopBake/rooms';

/**
 * Dev tool: bakes the shop-window interiors (the back atlas of
 * world/ShopWindows.ts) in the game's own look. Each of the twenty rooms in
 * shopBake/rooms.ts (sixteen shops, then the Academy Optical clinic's four,
 * whose props live in shopBake/optical.ts) is built as a small room from authored props and the
 * game's models, cel-shaded by `toonifyScene` and drawn through the real
 * CartoonNoirPipeline (ink and bloom; no grade, grain or vignette, which the
 * game applies to the windows itself or which would repeat in every one), from three-fenestra's pinhole camera so the
 * shader's room-box re-projection lines up.
 *
 * Open http://127.0.0.1:5188/bake-shops.html?shop=3 to look at one shop;
 * `scripts/bake-shop-interiors.mjs` drives `window.__SHOP_BAKE__` to render
 * all twenty and pack the atlas.
 */

/** Models the recipes may ask for (public/models/<id>.glb). */
const MODEL_IDS = ['gift', 'xmas-tree', 'nutcracker', 'pine', 'ice-star'];
/**
 * Exposure for the bake. The atlas is a pre-lit painting: the game adds it
 * after lighting and tone-maps it again, so the bake sits well under the
 * game's 1.1; at 1.0 the plaster round the pendant lamps clipped to flat
 * cream and lost its pressed-tin and wallpaper detail.
 */
const EXPOSURE = 0.82;
/** Ink line spacing (px) at the 1024 px bake size: about 1 px once packed to 512 px cells. */
const INK_THICKNESS = 2.2;

declare global {
  interface Window {
    __SHOP_BAKE__?: {
      ready: boolean;
      names: string[];
      /** Renders shop `index` at `size` px and returns it as a PNG data URL. */
      render(index: number, size: number): string;
    };
  }
}

async function main(): Promise<void> {
  const canvas = document.querySelector<HTMLCanvasElement>('#bake-canvas');
  if (!canvas) throw new Error('Missing #bake-canvas');
  const renderer = createRenderer(canvas);
  renderer.toneMappingExposure = EXPOSURE;
  renderer.setPixelRatio(1);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);
  const camera = new THREE.PerspectiveCamera(CAMERA_FOV, 1, 0.1, 30);
  camera.position.set(0, ROOM.height / 2, CAMERA_DISTANCE);
  camera.lookAt(0, ROOM.height / 2, 0);
  // Ink and bloom as in the game, but a neutral grade: the windows go through
  // the game's warm grade, shadow tint and vibrance at runtime, and grading
  // the bake too turned every white yellow.
  const pipeline = new CartoonNoirPipeline(renderer, scene, camera, {
    grainAmount: 0,
    vignetteStrength: 0,
    saturation: 1,
    warmth: 0,
    warmVibrance: 0,
    shadowTintStrength: 0,
    inkThickness: INK_THICKNESS,
  });

  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const base = import.meta.env.BASE_URL;
  const models = new Map<string, THREE.Object3D>();
  await Promise.all(MODEL_IDS.map(async (id) => models.set(id, (await loader.loadAsync(`${base}models/${id}.glb`)).scene)));

  const ctx: RoomContext = {
    model(id, height) {
      const source = models.get(id);
      if (!source) throw new Error(`Bake model not loaded: ${id}`);
      const copy = cloneSkinned(source);
      const bounds = new THREE.Box3().setFromObject(copy);
      const size = bounds.getSize(new THREE.Vector3());
      const scale = height / Math.max(size.y, 1e-3);
      const centre = bounds.getCenter(new THREE.Vector3());
      const holder = new THREE.Group();
      copy.scale.multiplyScalar(scale);
      copy.position.set(-centre.x * scale, -bounds.min.y * scale, -centre.z * scale);
      copy.traverse((object) => {
        object.castShadow = true;
        object.receiveShadow = true;
      });
      holder.add(copy);
      return holder;
    },
  };

  const build = (index: number): void => {
    scene.clear();
    const room = new THREE.Group();
    SHOPS[index].build(room, ctx);
    room.traverse((object) => {
      // Lamp shadows give the shelves and goods weight; small maps keep the cel look soft-edged.
      if (object instanceof THREE.PointLight || object instanceof THREE.SpotLight) {
        object.castShadow = true;
        object.shadow.mapSize.set(512, 512);
        object.shadow.bias = -0.002;
      }
    });
    scene.add(room, ...fill());
    toonifyScene(scene);
  };

  const render = (index: number, size: number): string => {
    build(index);
    renderer.setSize(size, size, false);
    pipeline.setSize(size, size, 1);
    pipeline.render(0);
    // Read back in the same task, before the browser presents (and clears) the drawing buffer.
    return renderer.domElement.toDataURL('image/png');
  };

  window.__SHOP_BAKE__ = { ready: true, names: SHOPS.map((shop) => shop.name), render };
  const shop = Number(new URLSearchParams(location.search).get('shop') ?? 0);
  render(THREE.MathUtils.clamp(shop, 0, SHOPS.length - 1), 1024);
}

main().catch((error: unknown) => {
  console.error(error);
  document.body.textContent = `Shop bake failed: ${String(error)}`;
});
