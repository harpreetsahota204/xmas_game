import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import type { CityLayout, PlacedLandmark, PlacedProp } from '../city/CityLayout';
import { loadModelVerified } from '../utils/loadModel';
import type { LandmarkCollider } from './Landmarks';

/**
 * The city pack's own .glb models (Tier 2: `glb:<file>` landmarks and
 * props, from the pack's `models/` folder).
 *
 * Convention for a pack model: metres, +Y up, its front facing +Z (glTF's
 * own forward). The engine centres the model's footprint on the pack's
 * lat/lon and stands its lowest point on the ground, so an export's stray
 * origin doesn't matter. Each placement gets one box collider round its
 * footprint, so the sleigh bumps into it like any building.
 *
 * A model that fails to load is skipped with a console warning: a broken
 * file in one pack never stops the game.
 *
 * Usage (Game): `await loadPackModels(layout, city.modelUrls)` while the
 * rest of the world loads, add {@link PackModels.group} to the scene before
 * `toonifyScene`, register {@link PackModels.colliders} with the physics
 * world, and call `dispose` on teardown.
 */

/** A prop's collider is this share of its footprint: brushing past a lamp-sized prop shouldn't snag the sleigh. */
const PROP_COLLIDER_SHRINK = 0.9;
/** Props narrower than this (m) get no collider: you fly through a mailbox's worth of model. */
const MIN_COLLIDER_SIZE = 0.6;

/** The loaded pack models, placed. */
export interface PackModels {
  /** Every placed model; add to the scene before `toonifyScene`. */
  group: THREE.Group;
  /** One footprint box per placement; pass to `PhysicsWorld.addStaticBoxes`. */
  colliders: LandmarkCollider[];
  /** Frees the models' geometry, materials and textures. */
  dispose(): void;
}

/** A model loaded once and normalised: footprint centred on the origin, base at y = 0. */
interface PreparedModel {
  scene: THREE.Object3D;
  size: THREE.Vector3;
}

/** Loads one model and normalises it, or returns null (with a warning) when it can't be used. */
async function prepare(loader: GLTFLoader, ref: string, url: string): Promise<PreparedModel | null> {
  try {
    const gltf = await loadModelVerified(loader, url);
    const box = new THREE.Box3().setFromObject(gltf.scene);
    if (box.isEmpty()) {
      console.warn(`[city] ${ref} (${url}) has no geometry, skipped`);
      return null;
    }
    const centre = box.getCenter(new THREE.Vector3());
    const pivot = new THREE.Group();
    gltf.scene.position.sub(new THREE.Vector3(centre.x, box.min.y, centre.z));
    pivot.add(gltf.scene);
    return { scene: pivot, size: box.getSize(new THREE.Vector3()) };
  } catch (error) {
    console.warn(`[city] couldn't load ${ref} (${url}), skipped: ${(error as Error).message}`);
    return null;
  }
}

/**
 * Loads and places every `glb:<file>` landmark and prop in the layout.
 *
 * @param city - The resolved layout (positions, yaw, scale).
 * @param modelUrls - URL of each `glb:` ref (loadCity's `modelUrls`).
 * @returns The placed models and their colliders (empty when the pack has none).
 */
export async function loadPackModels(city: CityLayout, modelUrls: ReadonlyMap<string, string>): Promise<PackModels> {
  const placements: (PlacedLandmark | PlacedProp)[] = [...city.landmarks, ...city.props].filter((item) => item.ref.kind === 'glb');
  const group = new THREE.Group();
  group.name = 'PackModels';
  const colliders: LandmarkCollider[] = [];
  // Clones share geometry and materials; three's dispose() is idempotent, so disposing per mesh is safe.
  const dispose = (): void => {
    group.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      object.geometry.dispose();
      for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
        for (const value of Object.values(material as unknown as Record<string, unknown>)) if (value instanceof THREE.Texture) value.dispose();
        material.dispose();
      }
    });
  };
  if (placements.length === 0) return { group, colliders, dispose };

  const loader = new GLTFLoader();
  // Same optimisation pipeline as the shared kit: EXT_meshopt_compression + KHR_mesh_quantization.
  loader.setMeshoptDecoder(MeshoptDecoder);
  const refs = [...new Set(placements.map((item) => item.model))];
  const prepared = new Map<string, PreparedModel>();
  await Promise.all(
    refs.map(async (ref) => {
      const url = modelUrls.get(ref);
      if (!url) {
        console.warn(`[city] no file found for ${ref}, skipped`);
        return;
      }
      const model = await prepare(loader, ref, url);
      if (model) prepared.set(ref, model);
    }),
  );

  const used = new Set<string>();
  for (const item of placements) {
    const model = prepared.get(item.model);
    if (!model) continue;
    // The first placement takes the loaded scene itself; repeats share its geometry and materials.
    const instance = used.has(item.model) ? model.scene.clone(true) : model.scene;
    used.add(item.model);
    instance.position.set(item.x, 0, item.z);
    instance.rotation.y = item.yaw;
    instance.scale.setScalar(item.scale);
    instance.traverse((object) => {
      object.castShadow = true;
      object.receiveShadow = true;
    });
    group.add(instance);

    const isProp = !('suppressed' in item);
    const shrink = isProp ? PROP_COLLIDER_SHRINK : 1;
    const sizeX = model.size.x * item.scale;
    const sizeZ = model.size.z * item.scale;
    if (Math.min(sizeX, sizeZ) < MIN_COLLIDER_SIZE) continue;
    colliders.push({ x: item.x, z: item.z, halfX: (sizeX / 2) * shrink, halfZ: (sizeZ / 2) * shrink, height: model.size.y * item.scale, yaw: item.yaw });
  }
  return { group, colliders, dispose };
}
