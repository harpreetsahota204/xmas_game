import * as THREE from 'three';

/**
 * Cel-shading material system for the 1930s "festive cartoon noir" look.
 *
 * Two jobs, both pure material work (no post-processing — the ink outlines
 * and film grade live in `CartoonNoirPipeline.ts`):
 *
 * 1. {@link toonifyScene} converts every lit standard material in a subtree
 *    into a 3-band `MeshToonMaterial`, preserving colour, emissive glow,
 *    vertex colours and sidedness. This is how procedurally built content
 *    (sleigh, ramps, roads, ground) adopts the style without each builder
 *    knowing about it.
 * 2. {@link createFacadeMaterial} returns the building material: cel-shaded
 *    brick with procedurally inked windows, warm lit windows, a storefront
 *    band at street level, and snow on every roof — all computed in the
 *    fragment shader from the extrusion's metre-scaled UVs, so 2,600 real
 *    OSM buildings get façades in one draw call with no textures.
 *
 * Called by: WorldBuilder (façade material) and Game (toonifyScene after the
 * scene is assembled).
 */

/** Cel bands: shadow, mid, light. Kept high so night shadows stay readable. */
const TOON_BANDS = [110, 185, 255];

let sharedGradient: THREE.DataTexture | null = null;

/**
 * Returns the shared 3-band gradient map (created once).
 *
 * NearestFilter is what produces hard bands instead of a smooth ramp.
 */
export function getToonGradient(): THREE.DataTexture {
  if (sharedGradient) return sharedGradient;
  const data = new Uint8Array(TOON_BANDS.length * 4);
  TOON_BANDS.forEach((value, index) => {
    data.set([value, value, value, 255], index * 4);
  });
  const texture = new THREE.DataTexture(data, TOON_BANDS.length, 1, THREE.RGBAFormat);
  texture.minFilter = THREE.NearestFilter;
  texture.magFilter = THREE.NearestFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  sharedGradient = texture;
  return texture;
}

/**
 * Replaces every `MeshStandardMaterial` under `root` with an equivalent
 * cel-shaded `MeshToonMaterial`.
 *
 * Shared materials stay shared (converted once, cached by uuid). Materials
 * that are already toon, shader-based (sky dome), or belong to points
 * (snow) are left alone. The replaced standard materials are disposed.
 *
 * @param root - Subtree to convert (usually the whole scene).
 */
export function toonifyScene(root: THREE.Object3D): void {
  const gradientMap = getToonGradient();
  const converted = new Map<string, THREE.MeshToonMaterial>();

  root.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    const swap = (material: THREE.Material): THREE.Material => {
      if (!(material instanceof THREE.MeshStandardMaterial)) return material;
      const cached = converted.get(material.uuid);
      if (cached) return cached;

      const toon = new THREE.MeshToonMaterial({
        color: material.color,
        map: material.map,
        emissive: material.emissive,
        emissiveIntensity: material.emissiveIntensity,
        vertexColors: material.vertexColors,
        side: material.side,
        transparent: material.transparent,
        opacity: material.opacity,
        gradientMap,
      });
      converted.set(material.uuid, toon);
      material.dispose();
      return toon;
    };

    object.material = Array.isArray(object.material)
      ? object.material.map(swap)
      : swap(object.material);
  });
}

/** Façade tuning, exposed as uniforms so it can be live-tuned. */
export interface FacadeTuning {
  /** Horizontal window spacing in metres. */
  windowSpacing: number;
  /** Storey height in metres (matches the pipeline's 3.2 m per level). */
  storeyHeight: number;
  /** Fraction of upper-floor windows that are lit (0–1). */
  litFraction: number;
  /** Lit-window glow strength (emissive, feeds the cozy warm read). */
  litIntensity: number;
}

export const DEFAULT_FACADE_TUNING: FacadeTuning = {
  windowSpacing: 3.4,
  storeyHeight: 3.2,
  litFraction: 0.28,
  litIntensity: 1.6,
};

/**
 * Creates the cel-shaded building material with procedural façades.
 *
 * Geometry contract (provided by WorldBuilder's building merge):
 * - `uv`: ExtrudeGeometry's world UVs — on walls, `u` is metres along the
 *   wall and `v = 1 - heightAboveGround` (metres); on roofs, the footprint.
 * - `color`: per-building brick/stone tint (vertex colours).
 * - `aFacade` (vec2): `x` = building height in metres, `y` = per-building
 *   random seed in [0, 1), used to vary lit windows between neighbours.
 *
 * @param tuning - Window layout and glow parameters.
 * @returns A MeshToonMaterial with façade logic injected via onBeforeCompile.
 */
export function createFacadeMaterial(tuning: FacadeTuning = DEFAULT_FACADE_TUNING): THREE.MeshToonMaterial {
  const material = new THREE.MeshToonMaterial({
    vertexColors: true,
    gradientMap: getToonGradient(),
  });

  const uniforms = {
    uWindowSpacing: { value: tuning.windowSpacing },
    uStoreyHeight: { value: tuning.storeyHeight },
    uLitFraction: { value: tuning.litFraction },
    uLitIntensity: { value: tuning.litIntensity },
    uSnowColor: { value: new THREE.Color(0xf4f1ea) },
    uGlassColor: { value: new THREE.Color(0x26304a) },
    uFrameColor: { value: new THREE.Color(0x2a1d16) },
    uLitColor: { value: new THREE.Color(0xffbf66) },
  };

  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);

    // Vertex: forward the metre-scaled UVs, the object-space normal (the
    // merged mesh has an identity transform, so this is the world normal),
    // and the per-building height/seed attribute.
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        /* glsl */ `#include <common>
        attribute vec2 aFacade;
        varying vec2 vFacadeUv;
        varying vec3 vFacadeNormal;
        varying vec2 vFacadeInfo;`,
      )
      .replace(
        '#include <begin_vertex>',
        /* glsl */ `#include <begin_vertex>
        vFacadeUv = uv;
        vFacadeNormal = normal;
        vFacadeInfo = aFacade;`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        /* glsl */ `#include <common>
        uniform float uWindowSpacing;
        uniform float uStoreyHeight;
        uniform float uLitFraction;
        uniform float uLitIntensity;
        uniform vec3 uSnowColor;
        uniform vec3 uGlassColor;
        uniform vec3 uFrameColor;
        uniform vec3 uLitColor;
        varying vec2 vFacadeUv;
        varying vec3 vFacadeNormal;
        varying vec2 vFacadeInfo;

        // Cheap 2D hash -> [0, 1).
        float facadeHash(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
        }

        // Anti-aliased box mask: 1 inside [lo, hi] on both axes, using the
        // pixel footprint so edges stay crisp but never shimmer.
        float facadeBox(vec2 p, vec2 lo, vec2 hi, vec2 aa) {
          vec2 inside = smoothstep(lo - aa, lo + aa, p) * (1.0 - smoothstep(hi - aa, hi + aa, p));
          return inside.x * inside.y;
        }`,
      )
      .replace(
        '#include <color_fragment>',
        /* glsl */ `#include <color_fragment>
        // Glow accumulated here, added to emissive after emissivemap_fragment.
        vec3 facadeGlow = vec3(0.0);
        {
          vec3 n = normalize(vFacadeNormal);
          if (n.y > 0.5) {
            // Roofs: snow cover, faintly tinted by the building colour.
            diffuseColor.rgb = mix(diffuseColor.rgb, uSnowColor, 0.88);
          } else if (n.y > -0.5) {
            // Walls. ExtrudeGeometry's side UVs: u = metres along the wall,
            // v = 1 - height above ground (metres).
            float height = 1.0 - vFacadeUv.y;
            float buildingHeight = vFacadeInfo.x;
            float seed = vFacadeInfo.y;

            vec2 cell = vec2(vFacadeUv.x / uWindowSpacing, height / uStoreyHeight);
            vec2 cellId = floor(cell);
            vec2 local = fract(cell);
            vec2 aa = max(fwidth(cell), vec2(1e-4));

            // Fade detail out when a cell shrinks below a few pixels, so far
            // façades read as flat brick instead of aliasing moiré.
            float detail = 1.0 - smoothstep(0.18, 0.4, max(aa.x, aa.y));

            // Faint horizontal brick coursing every ~0.3 m, near-field only.
            float course = fract(height / 0.3);
            float mortar = 1.0 - smoothstep(0.0, 0.08 + aa.y * 10.0, abs(course - 0.5) * 2.0 - 0.9);
            diffuseColor.rgb *= 1.0 - 0.06 * mortar * detail;

            // Only whole storeys below the roof parapet get windows.
            float topOfCell = (cellId.y + 1.0) * uStoreyHeight;
            float hasWindow = step(topOfCell, buildingHeight - 0.6);

            float isGround = 1.0 - step(1.0, cellId.y);
            // Storefronts: wide glass at street level; sash windows above.
            vec2 glassLo = mix(vec2(0.28, 0.3), vec2(0.1, 0.12), isGround);
            vec2 glassHi = mix(vec2(0.72, 0.82), vec2(0.9, 0.72), isGround);
            float frame = facadeBox(local, glassLo - 0.07, glassHi + 0.07, aa);
            float glass = facadeBox(local, glassLo, glassHi, aa);

            float mask = hasWindow * detail;
            diffuseColor.rgb = mix(diffuseColor.rgb, uFrameColor, frame * mask);
            diffuseColor.rgb = mix(diffuseColor.rgb, uGlassColor, glass * mask);

            // Lit windows: deterministic per cell + per building. Storefronts
            // are lit more often — downtown at night keeps shops glowing.
            float litChance = mix(uLitFraction, 0.75, isGround);
            float lit = step(1.0 - litChance, facadeHash(cellId + seed * 97.0 + n.xz * 13.0));
            // Distant lit windows stay visible (glow survives the detail fade
            // at reduced strength), which is what makes the night skyline twinkle.
            facadeGlow = uLitColor * uLitIntensity * glass * hasWindow * lit * mix(0.55, 1.0, detail);
            diffuseColor.rgb = mix(diffuseColor.rgb, uLitColor * 0.6, glass * hasWindow * lit * detail);
          }
        }`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        /* glsl */ `#include <emissivemap_fragment>
        totalEmissiveRadiance += facadeGlow;`,
      );
  };

  // Distinct program cache key so three never reuses a plain toon program.
  material.customProgramCacheKey = () => 'facade-toon-v1';
  return material;
}
