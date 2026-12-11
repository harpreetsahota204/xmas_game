import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { createRenderer } from '../core/Renderer';
import { CartoonNoirPipeline } from '../render/CartoonNoirPipeline';
import { toonifyScene } from '../render/ToonMaterials';

/**
 * Dev tool: previews every optimized model in public/models/ through the
 * game's real look (toon materials + cartoon-noir pipeline), side by side.
 *
 * Open http://127.0.0.1:5188/model-preview.html while `npm run dev` runs.
 * Used to check that simplification kept silhouettes, textures and skins
 * intact before wiring a model into gameplay. Publishes a summary of each
 * model (size, triangles, skins, clips) on `window.__MODEL_PREVIEW__` for
 * automated capture.
 */

/** Models to show, in display order; ids match assets/models.manifest.json. */
const DEFAULT_MODEL_IDS = [
  'santa', 'sleigh', 'rudolph', 'kid', 'sack', 'gift',
  'coal', 'lamp-post', 'string-lights', 'xmas-tree', 'pine', 'snowman',
  'mailbox', 'market-stall', 'snow-drift', 'snow-plow', 'ice-star', 'rink',
];
/** `?ids=a,b-lod1` previews just those files (e.g. a model beside its lod1). */
const MODEL_IDS = new URLSearchParams(location.search).get('ids')?.split(',').filter(Boolean) ?? DEFAULT_MODEL_IDS;
/** Every model is normalized to this height (m) so they read side by side. */
const DISPLAY_HEIGHT = 2;
/** Grid spacing between models (m) and models per row. */
const SPACING = 3.4;
const PER_ROW = 6;

interface ModelSummary {
  id: string;
  sizeMeters: [number, number, number];
  triangles: number;
  skinned: boolean;
  animations: string[];
}

declare global {
  interface Window {
    __MODEL_PREVIEW__?: { ready: boolean; models: ModelSummary[] };
  }
}

async function main(): Promise<void> {
  const canvas = document.querySelector<HTMLCanvasElement>('#preview-canvas');
  if (!canvas) throw new Error('Missing #preview-canvas');

  const renderer = createRenderer(canvas);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 200);
  const pipeline = new CartoonNoirPipeline(renderer, scene, camera);

  // Studio lighting in the game's twilight palette.
  scene.background = new THREE.Color(0x56688a);
  scene.add(new THREE.HemisphereLight(0xb8c8e8, 0x5a4a44, 0.9));
  const key = new THREE.DirectionalLight(0xdfe6ff, 1.6);
  key.position.set(4, 8, 6);
  key.castShadow = true;
  scene.add(key);
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(60, 40),
    new THREE.MeshStandardMaterial({ color: 0xe9e4da }),
  );
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);

  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const summaries: ModelSummary[] = [];

  const results = await Promise.all(
    MODEL_IDS.map((id) => loader.loadAsync(`${import.meta.env.BASE_URL}models/${id}.glb`)),
  );
  results.forEach((gltf, index) => {
    const root = gltf.scene;
    const box = new THREE.Box3().setFromObject(root);
    const size = box.getSize(new THREE.Vector3());

    // Normalize height, centre on X/Z, sit on the ground.
    const scale = DISPLAY_HEIGHT / Math.max(size.y, 1e-3);
    root.scale.setScalar(scale);
    // Very wide models (the rink) are scaled to fit their grid cell instead.
    const scaledSize = new THREE.Box3().setFromObject(root).getSize(new THREE.Vector3());
    const footprint = Math.max(scaledSize.x, scaledSize.z);
    if (footprint > SPACING * 0.9) root.scale.multiplyScalar((SPACING * 0.9) / footprint);

    const scaledBox = new THREE.Box3().setFromObject(root);
    const center = scaledBox.getCenter(new THREE.Vector3());
    const column = index % PER_ROW;
    const row = Math.floor(index / PER_ROW);
    root.position.set(
      (column - (PER_ROW - 1) / 2) * SPACING - center.x,
      -scaledBox.min.y,
      row * SPACING * 1.1 - center.z,
    );

    let triangles = 0;
    let skinned = false;
    root.traverse((object) => {
      if (object instanceof THREE.Mesh) {
        object.castShadow = true;
        const geometry = object.geometry;
        triangles += (geometry.index ? geometry.index.count : geometry.attributes.position.count) / 3;
        if (object instanceof THREE.SkinnedMesh) skinned = true;
      }
    });
    scene.add(root);
    summaries.push({
      id: MODEL_IDS[index],
      sizeMeters: [size.x, size.y, size.z].map((v) => Number(v.toFixed(2))) as [number, number, number],
      triangles: Math.round(triangles),
      skinned,
      animations: gltf.animations.map((clip) => clip.name),
    });
  });

  toonifyScene(scene);

  const resize = (): void => {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    pipeline.setSize(width, height, renderer.getPixelRatio());
  };
  resize();
  window.addEventListener('resize', resize);

  // Three-quarter view framing the whole lineup.
  camera.position.set(0, 12, 18);
  camera.lookAt(0, 0.5, 3.5);

  const clock = new THREE.Clock();
  renderer.setAnimationLoop(() => pipeline.render(clock.getElapsedTime()));
  window.__MODEL_PREVIEW__ = { ready: true, models: summaries };
}

main().catch((error: unknown) => {
  console.error('Model preview failed:', error);
});
