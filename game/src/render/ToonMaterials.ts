import * as THREE from 'three';
import { getGhostSignAtlas, GHOST_SIGN_ASPECT, GHOST_SIGN_COUNT, GHOST_SIGN_ROWS } from './GhostSignAtlas';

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
 *    Exchange District façades (brick warehouses with arched windows and
 *    stone trim, terracotta commercial blocks with cornices, storefront
 *    awnings, ghost signs, warm lit windows) and snow on every roof — all
 *    computed in the fragment shader from metre-scaled wall UVs, so 2,600
 *    real OSM buildings get façades in one draw call. The only texture is
 *    the hand-lettered ghost-sign atlas (GhostSignAtlas.ts, drawn at runtime).
 *
 * Plus {@link ignorePointLights}, which keeps a light's own fixture (the
 * street lamp post) from being lit by the PointLight inside it.
 *
 * Called by: WorldBuilder (façade material), Game (toonifyScene after the
 * scene is assembled) and PropKit (ignorePointLights on the lamp post);
 * several builders share {@link getToonGradient}.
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

/** The point-light block of three's lighting chunk (r184). */
const POINT_LIGHTS_BLOCK = '#if ( NUM_POINT_LIGHTS > 0 ) && defined( RE_Direct )';

/**
 * Makes a lit material ignore every PointLight (moon, hemisphere light and
 * emissive still apply). For a light's own fixture: a street lamp's
 * PointLight sits inside its glass, so with inverse-square falloff the
 * post, cap and frame centimetres away were lit ~100x brighter than the
 * street, burned to white and set off the bloom. The flag survives
 * {@link toonifyScene}, which re-applies it to the toon replacement.
 */
export function ignorePointLights(material: THREE.Material): void {
  if (!THREE.ShaderChunk.lights_fragment_begin.includes(POINT_LIGHTS_BLOCK)) {
    console.warn('ignorePointLights: three.js lighting chunk changed; point lights still apply.');
    return;
  }
  material.userData.ignorePointLights = true;
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <lights_fragment_begin>',
      THREE.ShaderChunk.lights_fragment_begin.replace(POINT_LIGHTS_BLOCK, '#if 0'),
    );
  };
  material.customProgramCacheKey = () => 'ignore-point-lights';
}

/**
 * Clamp a material's final linear colour per channel, keeping its hue
 * (scales by the brightest channel). Runs before the composer's tone
 * mapping, so the cap is in the same HDR units as the bloom threshold.
 */
export function capBrightness(material: THREE.Material, cap: number): void {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uBrightnessCap = { value: cap };
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', 'uniform float uBrightnessCap;\nvoid main() {')
      .replace(
        '#include <dithering_fragment>',
        '#include <dithering_fragment>\n  gl_FragColor.rgb *= min(1.0, uBrightnessCap / max(1e-4, max(gl_FragColor.r, max(gl_FragColor.g, gl_FragColor.b))));',
      );
  };
  material.customProgramCacheKey = () => `brightness-cap-${cap}`;
}

/**
 * Marks a standard material that {@link toonifyScene} must leave alone: one
 * whose look depends on PBR shading or its own shader patches (e.g. the
 * interior-mapped shop windows, a MeshStandardMaterial subclass).
 */
export function keepStandardMaterial(material: THREE.MeshStandardMaterial): void {
  material.userData.keepStandard = true;
}

/**
 * Replaces every `MeshStandardMaterial` under `root` with an equivalent
 * cel-shaded `MeshToonMaterial`.
 *
 * Shared materials stay shared (converted once, cached by uuid). Materials
 * that are already toon, shader-based (sky dome), belong to points (snow) or
 * are marked with {@link keepStandardMaterial} are left alone. The replaced
 * standard materials are disposed.
 *
 * @param root - Subtree to convert (usually the whole scene).
 */
export function toonifyScene(root: THREE.Object3D): void {
  const gradientMap = getToonGradient();
  const converted = new Map<string, THREE.MeshToonMaterial>();

  root.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    const swap = (material: THREE.Material): THREE.Material => {
      if (!(material instanceof THREE.MeshStandardMaterial) || material.userData.keepStandard) return material;
      const cached = converted.get(material.uuid);
      if (cached) return cached;

      const toon = new THREE.MeshToonMaterial({
        color: material.color,
        map: material.map,
        emissive: material.emissive,
        emissiveIntensity: material.emissiveIntensity,
        emissiveMap: material.emissiveMap,
        vertexColors: material.vertexColors,
        side: material.side,
        transparent: material.transparent,
        opacity: material.opacity,
        gradientMap,
      });
      if (material.userData.ignorePointLights) ignorePointLights(toon);
      converted.set(material.uuid, toon);
      material.dispose();
      return toon;
    };

    object.material = Array.isArray(object.material)
      ? object.material.map(swap)
      : swap(object.material);
  });
}

/**
 * Façade style ids, written per building into `aFacade.z` by WorldBuilder.
 *
 * Styles follow Winnipeg's Exchange District (National Historic Site,
 * 1880s–1920s): brick warehouses, stone/terracotta commercial blocks, plus
 * the timber houses and sheds of the surrounding neighbourhoods.
 */
export const FacadeStyle = {
  /** Red-brick warehouse: paired arched windows, stone trim, rusticated base. */
  Warehouse: 0,
  /** Stone/terracotta commercial block: tall sash windows, deep cornice, string course. */
  Commercial: 1,
  /** House with siding: small windows, wide spacing, painted fascia. */
  House: 2,
  /** Garage, shed or canopy: plain wall, garage doors, simple cap. */
  Utility: 3,
} as const;

/** A façade style id (see {@link FacadeStyle}). */
export type FacadeStyle = (typeof FacadeStyle)[keyof typeof FacadeStyle];

/** Façade tuning, exposed as uniforms so it can be live-tuned. */
export interface FacadeTuning {
  /**
   * Window spacing range in metres `[min, max]`. Each building picks a target
   * from its seed (warehouses low, houses high); bays are then stretched so a
   * whole number fits each wall corner to corner.
   */
  windowSpacingRange: readonly [number, number];
  /** Storey height range in metres `[min, max]` (warehouses take the tall end). */
  storeyHeightRange: readonly [number, number];
  /** Cornice/parapet band depth range in metres `[min, max]`. */
  corniceDepthRange: readonly [number, number];
  /** Fraction of upper-floor windows that are lit (0–1). */
  litFraction: number;
  /** Fraction of street-level storefronts that are lit (0–1). */
  shopLitFraction: number;
  /** Fraction of lit windows with drawn curtains (darker lower half). */
  curtainFraction: number;
  /** Lit-window glow strength (emissive, feeds the cozy warm read). */
  litIntensity: number;
  /** Fraction of warehouse/commercial buildings with striped storefront awnings. */
  awningFraction: number;
  /** Fraction of brick warehouses carrying a faded painted "ghost sign". */
  ghostSignFraction: number;
  /** Height in metres of the grime/contact darkening at the foot of every wall. */
  contactHeight: number;
}

/** Default façade tuning (see {@link FacadeTuning}). */
export const DEFAULT_FACADE_TUNING: FacadeTuning = {
  windowSpacingRange: [2.6, 4.2],
  storeyHeightRange: [3.2, 4.4],
  corniceDepthRange: [0.5, 1.2],
  // Deep-night pass (playtest round 5): more of the city is home and lit,
  // so the dark navy blocks are dotted with warm windows.
  litFraction: 0.3,
  shopLitFraction: 0.65,
  curtainFraction: 0.35,
  // 1.55 lifts the pane cores clearly past the pipeline's 1.05 bloom
  // threshold (max channel), so lit windows glow warm against the night;
  // storefronts (x0.8) reach ~1.24 and bloom softly without hazing over.
  litIntensity: 1.55,
  awningFraction: 0.4,
  // 22%: enough that most Exchange blocks show one hand-lettered wall.
  ghostSignFraction: 0.22,
  contactHeight: 0.6,
};

/**
 * Creates the cel-shaded building material with procedural Exchange District
 * façades: per-building style, storey and bay rhythm; arched or linteled
 * windows with stone sills; cornices with dentils or corbels; storefronts with
 * striped awnings or sign boards; hand-lettered ghost signs; Tyndall-stone
 * mottling; warm, varied lit windows; and
 * contact grime. Everything is drawn in the fragment shader so all buildings
 * stay one draw call; interior lines are inked in-shader in a warm near-black
 * because the post-pass outlines only see geometric edges.
 *
 * Geometry contract (provided by WorldBuilder's building merge):
 * - `uv`: on walls, `u` = metres along the wall from its corner and
 *   `v = 1 - heightAboveGround` (metres); on roofs, the footprint.
 * - `color`: per-building wall swatch (vertex colours).
 * - `aFacade` (vec4): `x` = building height m, `y` = seed in [0, 1),
 *   `z` = {@link FacadeStyle} id, `w` = this wall's length in metres.
 *
 * @param tuning - Layout, lighting and motif-frequency parameters.
 * @returns A MeshToonMaterial with façade logic injected via onBeforeCompile.
 */
export function createFacadeMaterial(tuning: FacadeTuning = DEFAULT_FACADE_TUNING): THREE.MeshToonMaterial {
  const material = new THREE.MeshToonMaterial({
    vertexColors: true,
    gradientMap: getToonGradient(),
  });

  const uniforms = {
    uSpacingRange: { value: new THREE.Vector2(...tuning.windowSpacingRange) },
    uStoreyRange: { value: new THREE.Vector2(...tuning.storeyHeightRange) },
    uCorniceRange: { value: new THREE.Vector2(...tuning.corniceDepthRange) },
    uLitFraction: { value: tuning.litFraction },
    uShopLitFraction: { value: tuning.shopLitFraction },
    uCurtainFraction: { value: tuning.curtainFraction },
    uLitIntensity: { value: tuning.litIntensity },
    uAwningFraction: { value: tuning.awningFraction },
    uGhostSignFraction: { value: tuning.ghostSignFraction },
    uContactHeight: { value: tuning.contactHeight },
    uSnowColor: { value: new THREE.Color(0xf4f1ea) },
    uGlassColor: { value: new THREE.Color(0x26304a) },
    // Warm near-black ink, same family as the post-pass outlines.
    uFrameColor: { value: new THREE.Color(0x2a1d16) },
    // Lamp-lit interiors: deep amber to pale tungsten (2,700 K-ish).
    uLitColor: { value: new THREE.Color(0xf59a3c) },
    uLitColorAlt: { value: new THREE.Color(0xffc978) },
    uCurtainColor: { value: new THREE.Color(0x7a3326) },
    // Manitoba Tyndall limestone: the cream trim stone of downtown Winnipeg.
    uTrimColor: { value: new THREE.Color(0xd9c9a3) },
    // Painted galvanised-iron cornice (dark green-grey), common c. 1900.
    uMetalColor: { value: new THREE.Color(0x4a4d44) },
    uGhostColor: { value: new THREE.Color(0xd6cdb4) },
    uGhostInkColor: { value: new THREE.Color(0x5b3a30) },
    uStripeColor: { value: new THREE.Color(0xe9dfc6) },
    uGoldColor: { value: new THREE.Color(0xc9a45a) },
    // Muted Technicolor awning canvas: oxblood, bottle green, mustard, navy.
    uAwningColors: {
      value: [0x9b3a30, 0x3d6447, 0xa8873a, 0x37415e].map((hex) => new THREE.Color(hex)),
    },
    // Painted sign boards: deep green, oxblood, black.
    uSignColors: {
      value: [0x2f4a3a, 0x5a2420, 0x231b17].map((hex) => new THREE.Color(hex)),
    },
    uGhostAtlas: { value: getGhostSignAtlas() },
  };

  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);

    // Vertex: forward the metre-scaled UVs, the object-space normal (the
    // merged mesh has an identity transform, so this is the world normal),
    // and the per-building façade attribute.
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        /* glsl */ `#include <common>
        attribute vec4 aFacade;
        varying vec2 vFacadeUv;
        varying vec3 vFacadeNormal;
        varying vec4 vFacadeInfo;`,
      )
      .replace(
        '#include <begin_vertex>',
        /* glsl */ `#include <begin_vertex>
        vFacadeUv = uv;
        vFacadeNormal = normal;
        vFacadeInfo = aFacade;`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FACADE_FRAGMENT_HEADER}`)
      .replace('#include <color_fragment>', `#include <color_fragment>\n${FACADE_FRAGMENT_BODY}`)
      .replace(
        '#include <emissivemap_fragment>',
        /* glsl */ `#include <emissivemap_fragment>
        totalEmissiveRadiance += facadeGlow;`,
      );
  };

  // Distinct program cache key so three never reuses a plain toon program.
  material.customProgramCacheKey = () => 'facade-toon-v3';
  return material;
}

/** Façade uniforms, varyings and helper functions (fragment `common`). */
const FACADE_FRAGMENT_HEADER = /* glsl */ `
#define GHOST_ASPECT ${GHOST_SIGN_ASPECT.toFixed(1)}
#define GHOST_COUNT ${GHOST_SIGN_COUNT.toFixed(1)}
#define GHOST_ROWS ${GHOST_SIGN_ROWS.toFixed(1)}
uniform vec2 uSpacingRange;
uniform vec2 uStoreyRange;
uniform vec2 uCorniceRange;
uniform float uLitFraction;
uniform float uShopLitFraction;
uniform float uCurtainFraction;
uniform float uLitIntensity;
uniform float uAwningFraction;
uniform float uGhostSignFraction;
uniform float uContactHeight;
uniform vec3 uSnowColor;
uniform vec3 uGlassColor;
uniform vec3 uFrameColor;
uniform vec3 uLitColor;
uniform vec3 uLitColorAlt;
uniform vec3 uCurtainColor;
uniform vec3 uTrimColor;
uniform vec3 uMetalColor;
uniform vec3 uGhostColor;
uniform vec3 uGhostInkColor;
uniform vec3 uStripeColor;
uniform vec3 uGoldColor;
uniform vec3 uAwningColors[4];
uniform vec3 uSignColors[3];
uniform sampler2D uGhostAtlas;
varying vec2 vFacadeUv;
varying vec3 vFacadeNormal;
varying vec4 vFacadeInfo;

// Cheap 2D hash -> [0, 1) (Dave Hoskins' sin-free hash12). The classic
// fract(sin(dot)) hash is skewed on some GPUs once its argument reaches the
// thousands, which made every awning the same colour.
float facadeHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

// Coverage of a signed distance (metres, negative inside), anti-aliased
// over +-aa metres (aa is derived from the pixel footprint).
float facadeFill(float d, float aa) {
  return 1.0 - smoothstep(-aa, aa, d);
}

// Signed distance to an axis-aligned box with centre c and half-size h.
float facadeSdBox(vec2 p, vec2 c, vec2 h) {
  vec2 q = abs(p - c) - h;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
}

// Single line mask: half-width hw around x = 0.
float facadeLine(float x, float hw, float aa) {
  return 1.0 - smoothstep(hw - aa, hw + aa, abs(x));
}

// Soft band mask: 1 for lo < x < hi.
float facadeBand(float x, float lo, float hi, float aa) {
  return smoothstep(lo - aa, lo + aa, x) * (1.0 - smoothstep(hi - aa, hi + aa, x));
}

// Periodic line mask: lines of half-width hw every 'period' metres.
float facadeGrid(float x, float period, float hw, float aa) {
  float dist = abs(fract(x / period + 0.5) - 0.5) * period;
  return 1.0 - smoothstep(hw - aa, hw + aa, dist);
}

// Visibility of a motif 'size' metres across: 1 while it spans >= 3 px,
// 0 once it is under 1.5 px. Fading by motif size is what keeps distant
// brickwork, stripes and lettering from moire.
float facadeFade(float size, float mpp) {
  return 1.0 - smoothstep(0.33, 0.66, mpp / size);
}

// Paints a shape with a hand-inked rim: an ink band 'ink' metres wide just
// outside the shape, then the fill colour inside. 'amount' gates the motif.
vec3 facadeInked(vec3 base, float d, vec3 fillColor, float ink, float aa, float amount) {
  base = mix(base, uFrameColor, facadeFill(d - ink, aa) * amount);
  return mix(base, fillColor, facadeFill(d, aa) * amount);
}
`;

/**
 * Façade body, injected after `color_fragment`. Writes `diffuseColor.rgb`
 * and `facadeGlow` (added to emissive). Every motif below notes the
 * real-world dimension it is drawn at.
 */
const FACADE_FRAGMENT_BODY = /* glsl */ `
// Glow accumulated here, added to emissive after emissivemap_fragment.
vec3 facadeGlow = vec3(0.0);
{
  // Pixel footprint in metres, taken before any branch so derivatives are
  // always evaluated in uniform control flow.
  vec2 facadeDx = dFdx(vFacadeUv);
  vec2 facadeDy = dFdy(vFacadeUv);
  float facadeMpp = max(max(fwidth(vFacadeUv.x), fwidth(vFacadeUv.y)), 1e-4);
  vec3 n = normalize(vFacadeNormal);
  if (n.y > 0.5) {
    // Roofs: snow cover, faintly tinted by the building colour.
    diffuseColor.rgb = mix(diffuseColor.rgb, uSnowColor, 0.88);
  } else if (n.y > -0.5) {
    // ---------------------------------------------------------------- walls
    float height = 1.0 - vFacadeUv.y;   // metres above ground
    float u = vFacadeUv.x;              // metres along this wall
    float bH = vFacadeInfo.x;           // building height, m
    float seed = vFacadeInfo.y;
    float style = vFacadeInfo.z;
    float wallLen = vFacadeInfo.w;      // this wall's length, m

    // Style flags (exactly one is 1.0). Per-building, so branches on them
    // are coherent across large screen areas.
    float isWare = 1.0 - step(0.5, style);
    float isComm = step(0.5, style) * (1.0 - step(1.5, style));
    float isHouse = step(1.5, style) * (1.0 - step(2.5, style));
    float isUtil = step(2.5, style);
    float hasShopStyle = isWare + isComm;

    float mpp = facadeMpp;
    float aa = mpp * 0.75;   // AA half-width: ~1.5 px total edge ramp

    // Per-building dice (seed spread over 0-1000 so the hash sees distinct cells).
    float r1 = facadeHash(vec2(seed * 1000.0, 1.0));
    float r2 = facadeHash(vec2(seed * 1000.0, 2.0));
    float r3 = facadeHash(vec2(seed * 1000.0, 3.0));
    float r4 = facadeHash(vec2(seed * 1000.0, 4.0));
    float r5 = facadeHash(vec2(seed * 1000.0, 5.0));
    float r6 = facadeHash(vec2(seed * 1000.0, 6.0));
    float r7 = facadeHash(vec2(seed * 1000.0, 7.0));
    float r8 = facadeHash(vec2(seed * 1000.0, 8.0));
    float r9 = facadeHash(vec2(seed * 1000.0, 9.0));

    // Storey height target: warehouses take the tall end (12-14 ft storeys
    // for freight floors), commercial the middle, houses/sheds the minimum.
    float storeyT = mix(uStoreyRange.x, uStoreyRange.y,
      isWare * (0.45 + 0.55 * r1) + isComm * (0.15 + 0.5 * r1));
    // Window spacing target: warehouses tight (and paired per bay), houses wide.
    float spacing = mix(uSpacingRange.x, uSpacingRange.y,
      isWare * 0.55 * r2 + isComm * (0.25 + 0.5 * r2) + (isHouse + isUtil) * (0.7 + 0.3 * r2));
    // Windows per bay: warehouses group pairs (65%) or Romanesque triplets
    // (35%) between brick piers; 65% of commercial blocks pair them as
    // Chicago-school bays; houses are single.
    float groupT = isWare * (r8 < 0.35 ? 3.0 : 2.0) + isComm * (r8 < 0.65 ? 2.0 : 1.0) + isHouse + isUtil;
    float bayT = spacing * groupT;
    // Cornice depth: corbelled brick parapets ~0.6-0.9 m on warehouses,
    // deep pressed-metal/terracotta cornices ~0.9-1.2 m on commercial blocks,
    // a 0.5 m fascia on houses; capped so small sheds get a slim coping.
    float corniceD = mix(uCorniceRange.x, uCorniceRange.y,
      isWare * (0.15 + 0.4 * r3) + isComm * (0.6 + 0.4 * r3));
    corniceD = min(corniceD, 0.2 + 0.12 * bH);
    // Plain frieze between the top window heads and the cornice (0.3 m).
    float wallTop = bH - corniceD - 0.3;

    // Ground floor: shop styles get a tall storefront storey (storey + 0.5 m,
    // i.e. ~4-5 m, typical of 1900s commercial ground floors) if it fits.
    float groundH = hasShopStyle * min(storeyT + 0.5, wallTop);
    float shopOk = step(3.0, groundH);
    groundH *= shopOk;

    // Upper storeys: a whole number fitted exactly between the ground floor
    // and the frieze, so no window is ever cut by the roofline.
    float upperSpan = wallTop - groundH;
    float nUp = upperSpan >= 2.6 ? max(1.0, floor(upperSpan / storeyT + 0.5)) : 0.0;
    nUp *= 1.0 - isUtil;
    float storey = nUp > 0.0 ? upperSpan / nUp : storeyT;
    float upperH = height - groundH;
    float floorIdx = floor(upperH / storey);
    float ly = upperH - floorIdx * storey;   // metres above this storey's floor
    float topFloor = step(nUp - 1.0, floorIdx);

    // Bays: a whole number per wall, corner to corner. Walls shorter than
    // ~0.7 bay (curved-corner OSM segments) stay blank.
    float nCells = floor(wallLen / bayT + 0.3);
    float hasCells = step(0.5, nCells);
    float cellW = wallLen / max(nCells, 1.0);
    float cellIdx = floor(u / cellW);
    float px = u - (cellIdx + 0.5) * cellW;  // metres from the bay centre

    // Coarse detail fade (cell under ~5 px -> flat wall).
    float detail = 1.0 - smoothstep(0.18, 0.4, mpp / spacing);

    vec3 wall = diffuseColor.rgb;
    vec3 col = wall;

    // Rusticated base: warehouse ground floors read darker and heavier.
    float groundZone = 1.0 - step(groundH, height);
    col *= 1.0 - 0.2 * isWare * groundZone;

    // ---------------------------------------------------------- ghost sign
    // A faded painted advertisement over the top storey (two storeys on
    // tall walls) of ~22% of brick warehouses (Exchange District walls still
    // carry dozens), on long walls. The lettering is real: one of the
    // hand-lettered fictional period businesses in the ghost-sign atlas.
    float signWall = isWare * step(r5, uGhostSignFraction) * step(2.0, nUp) * step(9.0, wallLen)
      * step(facadeHash(vec2(wallLen, seed)), 0.65);
    float signStoreys = 1.0 + step(4.0, nUp) * step(0.5, r7);
    if (signWall > 0.5) {
      float bandBot = wallTop - storey * (signStoreys - 0.08);
      float bandTop = wallTop - storey * 0.08;
      // The atlas cells are 4:1, so the sign is as wide as the band allows
      // and the wall fits; a short wall shrinks it and centres it in the band.
      float shw = min(wallLen * 0.5 - 1.2, (bandTop - bandBot) * 0.5 * GHOST_ASPECT);
      float sh = shw * 2.0 / GHOST_ASPECT;
      float sMid = (bandBot + bandTop) * 0.5;
      float sBot = sMid - sh * 0.5;
      vec2 sp = vec2(u - wallLen * 0.5, height);
      float sy = (height - sBot) / sh;
      float sx = sp.x / (2.0 * shw) + 0.5;
      // Pick a sign and its channel; atlas row r spans v in [1-(r+1)/4, 1-r/4].
      float signIdx = floor(fract(seed * 7.13 + wallLen * 0.137) * GHOST_COUNT);
      float row = floor(signIdx / 3.0);
      float chan = signIdx - row * 3.0;
      vec2 aUv = vec2(sx, 1.0 - (row + 1.0 - sy) / GHOST_ROWS);
      // Explicit gradients (taken in uniform flow above) keep mip selection
      // right inside this per-building branch.
      vec2 gx = vec2(facadeDx.x / (2.0 * shw), -facadeDx.y / (sh * GHOST_ROWS));
      vec2 gy = vec2(facadeDy.x / (2.0 * shw), -facadeDy.y / (sh * GHOST_ROWS));
      vec3 atlas = textureGrad(uGhostAtlas, clamp(aUv, 0.0, 1.0), gx, gy).rgb;
      float m = chan < 0.5 ? atlas.r : (chan < 1.5 ? atlas.g : atlas.b);
      float inside = step(0.0, sx) * step(sx, 1.0) * step(0.0, sy) * step(sy, 1.0);
      float paint = smoothstep(0.18, 0.4, m) * inside;
      float ink = smoothstep(0.62, 0.86, m);
      // Colour schemes: 70% cream ground with oxblood, navy or black-green
      // ink; 30% reversed, cream letters on a dark painted ground.
      vec3 inkCol = r6 < 0.33 ? uGhostInkColor : (r6 < 0.66 ? vec3(0.13, 0.17, 0.27) : vec3(0.11, 0.17, 0.13));
      vec3 cream = uGhostColor;
      float reversed = step(0.7, r8);
      vec3 groundCol = mix(cream, inkCol * 1.1, reversed);
      vec3 letterCol = mix(inkCol, cream * 0.95, reversed);
      vec3 signCol = mix(groundCol, letterCol, ink);
      // Weathering: paint at 55-90% strength, patchy on a ~1 m grid so the
      // brick shows through, plus streaks running down from the top.
      float weather = mix(0.55, 0.9, facadeHash(floor(sp * vec2(1.1, 1.7)) + seed * 13.0));
      weather *= 1.0 - 0.25 * facadeGrid(sp.x + facadeHash(vec2(floor(sp.x * 0.6), seed)) * 3.0, 1.7, 0.18, aa);
      weather = mix(0.75, weather, facadeFade(1.0, mpp));
      col = mix(col, signCol, paint * weather * detail);
      // A faint lift (well under bloom) so signs on walls turned away from
      // the moon still read, as if caught by the street lamps below.
      facadeGlow += signCol * paint * weather * detail * 0.07 * (1.0 - 0.6 * reversed);
    }

    // ------------------------------------------------- brick / stone / siding
    // Cartoon-scale coursing: brick at 0.25 m courses with 0.5 m stretchers
    // (real brick ~0.075 m, exaggerated x3 so it reads), Tyndall ashlar at
    // 0.6 x 1.2 m blocks, clapboard siding at 0.22 m laps.
    float courseH = isComm > 0.5 ? 0.6 : (isHouse > 0.5 ? 0.22 : 0.25);
    float headW = isComm > 0.5 ? 1.2 : 0.5;
    float courseIdx = floor(height / courseH);
    float bed = facadeGrid(height, courseH, 0.015, aa);
    float head = facadeGrid(u + mod(courseIdx, 2.0) * headW * 0.5, headW, 0.015, aa) * (1.0 - isHouse);
    // Rustication: deep 0.5 m joints on the warehouse ground floor.
    float rust = facadeGrid(height, 0.5, 0.035, aa) * isWare * groundZone;
    float joints = max(max(bed, head) * 0.16, rust * 0.35);
    col *= 1.0 - joints * facadeFade(courseH, mpp);

    // Tyndall limestone (60% of stone blocks): Manitoba's cream dolomitic
    // stone, quarried at Garson and on half of downtown's façades. Each
    // ashlar block takes its own tone, and the stone's signature tan
    // fossil-burrow mottling is drawn as soft blobs on a 0.35 m grid
    // (real burrows are 2-5 cm; exaggerated like the brick).
    if (isComm * step(r9, 0.6) > 0.5) {
      vec2 blk = vec2(floor((u + mod(courseIdx, 2.0) * headW * 0.5) / headW), courseIdx);
      col *= mix(0.93, 1.06, facadeHash(blk + seed * 31.0) * facadeFade(courseH, mpp) + 0.5 * (1.0 - facadeFade(courseH, mpp)));
      vec2 mp = vec2(u, height) / 0.35;
      vec2 cell = floor(mp);
      vec2 off = vec2(facadeHash(cell + seed * 7.0), facadeHash(cell.yx + seed * 3.0)) - 0.5;
      float rad = 0.1 + 0.16 * facadeHash(cell * 1.7 + 1.3);
      float dSpot = (length((fract(mp) - 0.5 - off * 0.5) * vec2(0.8, 1.4)) - rad) * 0.35;
      float spot = facadeFill(dSpot, aa) * facadeFade(0.35, mpp) * step(0.35, facadeHash(cell + 9.1));
      col = mix(col, col * vec3(0.8, 0.74, 0.64), spot * 0.6);
    }

    // ---------------------------------------------------------- string course
    // A 0.3 m Tyndall-stone band over the shopfronts, inked top and bottom.
    float hasUpper = step(0.5, nUp);
    float dString = abs(height - (groundH + 0.1)) - 0.15;
    col = facadeInked(col, dString, uTrimColor, 0.05, aa, shopOk * hasUpper);

    // Windows per bay on this wall: one fewer if the wall squeezed the bay.
    float group = max(1.0, groupT - step(cellW, 0.85 * bayT));
    // Mullion pier between grouped windows: 0.4 m brick, 0.3 m stone.
    float mull = mix(0.3, 0.4, isWare);
    float winFrac = isWare * 0.64 + isComm * mix(0.42, 0.6, step(1.5, group)) + isHouse * 0.28;
    float hw = clamp((cellW * winFrac - (group - 1.0) * mull) / (2.0 * group), 0.45, mix(0.85, 0.6, isHouse));
    float groupHalf = group * hw + (group - 1.0) * mull * 0.5;

    // ------------------------------------------------ pilasters and quoins
    // Grouped bays are framed by full-height pilasters (~0.6 m) that run from
    // the string course to the cornice: the vertical rhythm that separates a
    // 1900s warehouse from a modern window grid.
    float upperZone = step(groundH + 0.25, height) * step(height, wallTop + 0.3) * step(0.5, nUp) * hasCells;
    if (upperZone * step(1.5, group) > 0.5) {
      float pw = min(0.32, (cellW * 0.5 - groupHalf) * 0.6);
      float dPil = pw - (cellW * 0.5 - abs(px));
      col = facadeInked(col, dPil, col * 1.12, 0.04, aa, detail);
    }
    // Stone quoins at wall corners on ~45% of warehouses: alternating
    // 0.7 / 0.45 m long blocks, 0.4 m courses, as on the reference's corners.
    float quoins = isWare * step(0.55, r9) * upperZone;
    if (quoins > 0.5) {
      float qCourse = floor(height / 0.4);
      float qLen = mod(qCourse, 2.0) > 0.5 ? 0.7 : 0.45;
      float dEdge = min(u, wallLen - u);
      float dQ = max(dEdge - qLen, abs(fract(height / 0.4) - 0.5) * 0.4 - 0.17);
      col = facadeInked(col, dQ, uTrimColor, 0.035, aa, detail);
    }

    // ------------------------------------------------------- upper windows
    float signHere = signWall * step(nUp - signStoreys, floorIdx);
    float winGate = hasCells * (1.0 - signHere) * step(0.0, upperH) * step(floorIdx, nUp - 1.0)
      * (1.0 - isUtil);
    // Distant façades keep the tonal mass of their windows.
    col *= mix(0.86, 1.0, mix(1.0, detail, winGate));
    if (winGate > 0.5) {
      // Fold the bay into its group: window index and local x from its centre.
      float pitch = 2.0 * hw + mull;
      float side = clamp(floor(px / pitch + group * 0.5), 0.0, group - 1.0);
      float qx = px - (side - (group - 1.0) * 0.5) * pitch;
      // Sill at ~quarter storey, head at ~85% (houses: smaller openings).
      float ys = storey * mix(0.24, 0.3, isHouse);
      float yTop = storey * mix(0.84, 0.76, isHouse);
      // Arches: warehouses 45% segmental (rise ~0.4 half-width), 35% round
      // (Romanesque Revival), 20% flat with a heavy stone lintel; commercial
      // blocks round-arch their top floor 35% of the time.
      float rise = isWare * (r4 < 0.45 ? 0.38 * hw : (r4 < 0.8 ? hw : 0.0))
        + isComm * topFloor * step(r4, 0.35) * hw;
      rise = min(rise, (yTop - ys) * 0.4);
      float yh = yTop - rise;
      vec2 wp = vec2(qx, ly);

      // Window opening SDF: rectangle shaft, plus a circular arch cap whose
      // circle passes through both springing points (exact segmental arch).
      float dWin = max(abs(qx) - hw, max(ys - ly, ly - yh));
      float arched = step(0.01, rise);
      if (arched > 0.5) {
        float R = (hw * hw + rise * rise) / (2.0 * rise);
        float dCap = max(length(vec2(qx, ly - (yTop - R))) - R, max(yh - ly, abs(qx) - hw));
        dWin = min(dWin, dCap);
      }

      float amt = detail;
      // Trim colour: stone for round arches and all lintels; segmental arches
      // on half the warehouses are dark soldier-course brick instead.
      vec3 trim = (isWare > 0.5 && rise > 0.0 && rise < hw * 0.9 && r6 < 0.5) ? wall * 0.72 : uTrimColor;
      if (arched > 0.5) {
        // Voussoir ring 0.3 m deep around the arch, plus a keystone.
        float ringW = mix(0.22, 0.3, isWare);
        col = facadeInked(col, max(dWin - ringW, yh - ly), trim, 0.05, aa, amt);
        float dKey = facadeSdBox(wp, vec2(0.0, yTop + ringW * 0.5), vec2(0.14, ringW * 0.5 + 0.08));
        col = facadeInked(col, dKey, uTrimColor, 0.04, aa, amt * isWare);
      } else {
        // Flat lintel: heavy 0.38 m stone on warehouses (~15 in), 0.22 m on
        // commercial, 0.14 m painted head trim on houses; 0.14 m ears.
        float lintH = isWare * 0.38 + isComm * 0.22 + isHouse * 0.14;
        float dLin = facadeSdBox(wp, vec2(0.0, yTop + lintH * 0.5), vec2(hw + 0.14, lintH * 0.5));
        col = facadeInked(col, dLin, trim, 0.05, aa, amt);
      }
      // Projecting stone sill, 0.16 m tall with 0.12 m ears, snow on top.
      float dSill = facadeSdBox(wp, vec2(0.0, ys - 0.08), vec2(hw + 0.12, 0.08));
      col = facadeInked(col, dSill, uTrimColor, 0.04, aa, amt);
      col = mix(col, uSnowColor, facadeFill(max(dSill, ys - 0.05 - ly), aa) * amt * facadeFade(0.3, mpp));

      // Ink sash frame (9 cm), then glass.
      float glass = facadeFill(dWin, aa);
      col = mix(col, uFrameColor, facadeFill(dWin - 0.09, aa) * amt);

      // Unlit glass: night-blue with a diagonal sky-reflection streak.
      float streak = facadeGrid(qx * 0.8 + ly * 0.6, 1.4, 0.12, aa) * facadeFade(0.5, mpp);
      vec3 glassCol = uGlassColor + vec3(0.06, 0.07, 0.09) * streak;

      // Lit windows: deterministic per window, varied warmth, some curtained.
      vec2 winId = vec2(cellIdx * 3.0 + side, floorIdx) + vec2(wallLen * 1.37, seed * 97.0);
      float lit = step(1.0 - uLitFraction, facadeHash(winId));
      float warmth = facadeHash(winId + 17.3);
      vec3 litCol = mix(uLitColor, uLitColorAlt, warmth);
      float midRail = (ys + yh) * 0.5;
      float curtain = step(facadeHash(winId + 41.9), uCurtainFraction)
        * (1.0 - smoothstep(midRail - aa, midRail + aa, ly));
      vec3 paneCol = mix(litCol * 0.75, uCurtainColor, curtain);
      glassCol = mix(glassCol, paneCol, lit);

      // Muntins: 1-over-1 sash meeting rail + centre stile (7-8 cm).
      float munt = max(facadeLine(qx, 0.035, aa), facadeLine(ly - midRail, 0.04, aa));
      munt *= facadeFade(0.5, mpp);
      glassCol = mix(glassCol, uFrameColor, munt);
      col = mix(col, glassCol, glass * amt);

      // Glow survives the detail fade at reduced strength so the distant
      // skyline still twinkles.
      facadeGlow += litCol * uLitIntensity * glass * lit * (1.0 - 0.7 * curtain) * (1.0 - munt)
        * mix(0.55, 1.0, detail);
    }

    // ---------------------------------------------------------- storefronts
    if (groundZone * shopOk * hasCells > 0.5) {
      float amt = detail;
      col *= mix(0.78, 1.0, detail);
      // Brick/stone piers between shopfronts (0.6-0.9 m wide).
      float ghw = max(cellW * 0.5 - mix(0.3, 0.45, isWare), 0.6);
      float gBot = 0.55;                                  // bulkhead/kick-plate ~0.55 m
      float gTop = gBot + max(1.8, (groundH - gBot) * 0.62);
      vec2 gp = vec2(px, height);
      float dGlass = facadeSdBox(gp, vec2(0.0, (gBot + gTop) * 0.5), vec2(ghw, (gTop - gBot) * 0.5));
      float dBulk = facadeSdBox(gp, vec2(0.0, gBot * 0.5), vec2(ghw, gBot * 0.5));
      float shopId = facadeHash(vec2(cellIdx, wallLen * 0.37) + seed * 71.0);
      float shopLit = step(1.0 - uShopLitFraction, shopId);
      float hasDoor = step(facadeHash(vec2(cellIdx, wallLen) + seed * 53.0), 0.3);

      // Wood bulkhead panel under the glass.
      col = facadeInked(col, dBulk, mix(wall, uFrameColor, 0.55), 0.06, aa, amt);
      // Big plate glass in a heavy 0.12 m ink frame.
      vec3 litShop = mix(uLitColor, uLitColorAlt, 0.5) * 0.8;
      // Lit interior: brighter under the ceiling lamps, falling off to a
      // dark display shelf (~0.5 m) of goods silhouettes along the bottom.
      float shelfTop = gBot + 0.5 + 0.25 * facadeHash(vec2(floor(px / 0.45), cellIdx) + seed);
      float goods = mix(0.5, 1.0 - step(height, shelfTop), facadeFade(0.45, mpp));
      float lampFall = mix(0.65, 1.0, smoothstep(gBot, gTop, height));
      vec3 interior = mix(uCurtainColor * 0.6, litShop * lampFall, goods);
      vec3 shopGlass = mix(uGlassColor, interior, shopLit);
      float glassA = facadeFill(dGlass, aa);
      col = mix(col, uFrameColor, facadeFill(dGlass - 0.12, aa) * amt);
      col = mix(col, shopGlass, glassA * amt);
      // Transom bar 0.45 m below the head and a centre mullion on wide fronts.
      float bars = max(facadeLine(height - (gTop - 0.45), 0.05, aa),
        facadeLine(px, 0.05, aa) * step(1.3, ghw));
      bars *= facadeFade(0.5, mpp);
      col = mix(col, uFrameColor, bars * glassA * amt);
      // Recessed entry door (1.1 m) in ~30% of shopfronts.
      float dDoor = facadeSdBox(gp, vec2(0.0, (gTop - 0.45) * 0.5), vec2(0.55, (gTop - 0.45) * 0.5));
      col = facadeInked(col, dDoor, mix(wall, uFrameColor, 0.7), 0.08, aa, amt * hasDoor);
      facadeGlow += litShop * uLitIntensity * 0.8 * glassA * shopLit * mix(0.3, 1.0, goods) * lampFall
        * (1.0 - bars) * (1.0 - hasDoor * facadeFill(dDoor, aa)) * mix(0.55, 1.0, detail);

      if (r7 < uAwningFraction) {
        // Striped canvas awning: ~0.9 m drop, 0.25 m stripes, scalloped
        // valance (0.5 m scallops, 0.1 m deep), snow on its top edge.
        float aBot = gTop + 0.08;
        float aTop = min(gTop + 1.0, groundH - 0.05);
        float t = fract(px / 0.5) * 2.0 - 1.0;
        float scallop = 0.1 * sqrt(max(0.0, 1.0 - t * t)) * facadeFade(0.5, mpp);
        float dAw = max(abs(px) - (ghw + 0.12), max(aBot - scallop - height, height - aTop));
        vec3 awn = uAwningColors[int(floor(r6 * 3.999))];
        float stripe = smoothstep(0.5 - aa * 2.0, 0.5 + aa * 2.0, abs(fract(px / 0.5) - 0.5) * 2.0);
        stripe = mix(0.5, stripe, facadeFade(0.25, mpp));
        vec3 awnCol = mix(awn, uStripeColor, stripe);
        // Valance (lowest 0.22 m) hangs vertical: slightly darker than the slope.
        awnCol *= mix(0.82, 1.05, smoothstep(aBot + 0.18, aBot + 0.26, height));
        awnCol = mix(awnCol, uSnowColor, smoothstep(aTop - 0.1 - aa, aTop - 0.1 + aa, height));
        col = facadeInked(col, dAw, awnCol, 0.07, aa, amt);
      } else {
        // Painted sign board (0.6 m) with a gold pinstripe and lettering.
        float sc = gTop + 0.55;
        float dSign = facadeSdBox(gp, vec2(0.0, sc), vec2(ghw, 0.3));
        vec3 board = uSignColors[int(floor(r6 * 2.999))];
        col = facadeInked(col, dSign, board, 0.06, aa, amt);
        float pin = facadeFill(abs(dSign + 0.07) - 0.02, aa) * facadeFade(0.3, mpp);
        col = mix(col, uGoldColor, pin * amt);
        float letters = facadeFill(facadeSdBox(gp, vec2(0.0, sc), vec2(ghw - 0.4, 0.11)), aa)
          * mix(0.6, step(0.3, fract(px / 0.38)), facadeFade(0.38, mpp));
        col = mix(col, uStripeColor, letters * amt);
      }
    }

    // ------------------------------------------------- garage / shed doors
    if (isUtil > 0.5 && hasCells > 0.5 && bH > 2.6) {
      float doorHw = min(1.2, cellW * 0.4);              // 2.4 m single-car door
      float hasDoor = step(facadeHash(vec2(cellIdx, wallLen) + seed * 29.0), 0.6);
      vec2 gp = vec2(px, height);
      float dDoor = facadeSdBox(gp, vec2(0.0, 1.1), vec2(doorHw, 1.1));
      float panels = facadeGrid(height, 0.55, 0.025, aa) * facadeFade(0.55, mpp);
      vec3 doorCol = mix(vec3(0.42, 0.4, 0.36), uFrameColor, panels * 0.7);
      col = facadeInked(col, dDoor, doorCol, 0.08, aa, hasDoor * detail);
    }

    // ------------------------------------------------------- cornice band
    // The strongest "historic district" cue: a contrasting band at the top of
    // every wall with an ink line under it and the cornice's cast shadow.
    float dTop = bH - height;
    float under = 1.0 - smoothstep(corniceD, corniceD + 0.35, dTop);
    col *= 1.0 - 0.3 * under;  // ~0.35 m cast shadow below the projection
    vec3 corniceCol = isWare * wall * 0.82                                // corbelled brick
      + isComm * (r3 < 0.55 ? uMetalColor : uTrimColor * 1.03)            // metal or terracotta
      + isHouse * uTrimColor * 1.05                                       // painted fascia
      + isUtil * wall * 0.7;                                              // plain cap
    col = facadeInked(col, dTop - corniceD, corniceCol, 0.1, aa, 1.0);
    // Dentils (commercial, 0.3 m pitch) / corbel table (warehouse, 0.45 m
    // pitch) along the lowest 0.25-0.3 m of the band.
    float pitch = mix(0.45, 0.3, isComm);
    float teethZone = hasShopStyle * step(corniceD - 0.28, dTop) * step(dTop, corniceD);
    float tooth = 1.0 - smoothstep(pitch * 0.25 - aa, pitch * 0.25 + aa, abs(fract(u / pitch) - 0.5) * pitch);
    col = mix(col, mix(uFrameColor, corniceCol * 1.15, tooth), teethZone * facadeFade(pitch, mpp) * 0.85);
    // Stone coping (0.16 m) on warehouse parapets and shed caps.
    col = facadeInked(col, dTop - 0.16, uTrimColor, 0.04, aa, isWare + isUtil);

    // ------------------------------------------------ contact darkening
    // Grime/AO in the lowest ~0.6 m grounds every wall in the snow.
    col *= mix(0.55, 1.0, smoothstep(0.0, uContactHeight, height));

    diffuseColor.rgb = col;
  }
}
`;
