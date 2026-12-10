import * as THREE from 'three';
import type { GLTF, GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

/**
 * GLB loading with a texture-integrity check and one retry.
 *
 * Why: during development, GLTFLoader occasionally logged "Couldn't load
 * texture blob:…" on page load (21 times in one session). When that happens
 * the loader still resolves, the material simply has no map, and the model
 * renders untextured with no other signal. The cause could not be reproduced
 * in 77 instrumented cold, parallel and mid-reload loads, so rather than
 * guess at a fix this module makes the failure detectable and self-healing:
 * it compares the textures the GLB declares with the textures that actually
 * reached its materials, and reloads the model once if any are missing.
 *
 * Used by: entities/SleighModels.ts (hero models) and world/PropKit.ts (street props).
 */

/** Counts distinct textures that reached the loaded scene's materials. */
function countLoadedTextures(root: THREE.Object3D): number {
  const textures = new Set<THREE.Texture>();
  root.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of materials) {
      for (const value of Object.values(material as unknown as Record<string, unknown>)) {
        if (value instanceof THREE.Texture) textures.add(value);
      }
    }
  });
  return textures.size;
}

/** Number of textures the GLB declares in its JSON (what should have loaded). */
function countDeclaredTextures(gltf: GLTF): number {
  const json = gltf.parser.json as { textures?: unknown[] };
  return json.textures?.length ?? 0;
}

/**
 * Loads a GLB and verifies every declared texture arrived; retries once if
 * not, warning with the model's URL so the failure is visible in logs.
 *
 * @param loader - Configured GLTFLoader (e.g. with MeshoptDecoder set).
 * @param url - GLB URL.
 * @returns The loaded GLTF (the retry's result if the first load was incomplete).
 */
export async function loadModelVerified(loader: GLTFLoader, url: string): Promise<GLTF> {
  const first = await loader.loadAsync(url);
  const declared = countDeclaredTextures(first);
  const loaded = countLoadedTextures(first.scene);
  if (loaded >= declared) return first;

  console.warn(`Model ${url}: ${loaded}/${declared} textures loaded; retrying once.`);
  const retry = await loader.loadAsync(url);
  const retryLoaded = countLoadedTextures(retry.scene);
  if (retryLoaded < declared) {
    console.warn(`Model ${url}: still ${retryLoaded}/${declared} textures after retry; rendering without them.`);
  }
  return retry;
}
