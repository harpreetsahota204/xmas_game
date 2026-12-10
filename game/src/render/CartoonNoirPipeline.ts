/**
 * Cartoon-noir post-processing pipeline: 1930s rubber-hose ink outlines plus a
 * vintage Technicolor film grade (saturation, warmth, vignette, grain).
 *
 * ## Render stages (per frame)
 * 1. **Colour pass** - the scene is rendered normally (lights, fog, background,
 *    shadows) into a linear HDR `HalfFloatType` target with 4x MSAA. Because
 *    the target is offscreen, three.js applies neither tone mapping nor the
 *    sRGB output transform here; the values stay in the linear working space.
 * 2. **Normal + depth prepass** - the scene is rendered a second (and final)
 *    time with `scene.overrideMaterial = MeshNormalMaterial` into a non-MSAA
 *    8-bit target that carries a float `DepthTexture`. Excluded objects, plus
 *    every `Points`, `Sprite` and `Line`, are hidden for this pass only, and
 *    the background is cleared to "far" so geometry meeting sky yields a
 *    silhouette (skyline) edge. Shadow maps are not re-rendered for this pass.
 * 2b. **Selective HDR bloom** - a half-resolution mip chain (1/2 .. 1/16):
 *    a prefilter keeps only pixels whose max channel exceeds
 *    `bloomThreshold` (>= 1.05 linear, i.e. emissive cores: lamp glass,
 *    festoon bulbs, lit windows, beacons, Rudolph's nose; lit snow peaks
 *    below that), 13-tap downsamples blur it, tent upsamples add it back up.
 *    Seven small draws; skipped entirely when `bloomEnabled` is false.
 * 3. **Composite** - one full-screen triangle, drawn straight to the canvas,
 *    that does edge detection on the prepass, mixes ink into the HDR colour,
 *    adds bloom (after ink, so lines stay crisp; before tone mapping, so the
 *    glow rolls off like light), grades, then tone maps + sRGB-encodes via three's own
 *    `tonemapping_fragment` / `colorspace_fragment` chunks, and finally adds
 *    vignette and grain in display space so they are never tone-mapped away.
 *
 * ## Why hand-rolled instead of EffectComposer
 * The whole effect is one scene render, one prepass and a single full-screen
 * shader. EffectComposer would add ping-pong buffers, a copy pass and an
 * OutputPass (three extra full-screen draws) for no benefit, and would hide the
 * ordering of colour management that matters here. Rendering the composite
 * directly to the canvas with a `ShaderMaterial` lets three inject exactly the
 * renderer's `toneMapping`, `toneMappingExposure` and `outputColorSpace`, so
 * exposure tuning on the renderer keeps working unchanged.
 *
 * @module
 */
import * as THREE from 'three';

/** Tunable parameters of {@link CartoonNoirPipeline}. All fields are live-editable. */
export interface CartoonNoirOptions {
  /** Outline colour, near-black warm ink (~#1a1410). Interpreted in the working (linear) colour space like any THREE.Color. */
  inkColor: THREE.Color;
  /** Edge sample offset in CSS pixels (~1.25). Scaled by the pixel ratio internally. */
  inkThickness: number;
  /** Relative linear-depth jump (fraction of the pixel's own depth) that counts as a silhouette edge. */
  depthEdgeThreshold: number;
  /** Normal-difference magnitude (0..2 range of |n1 - n2|) that counts as a crease edge. */
  normalEdgeThreshold: number;
  /** View distance (m) where ink starts fading out. */
  inkFadeStart: number;
  /** View distance (m) where ink is gone (prevents far-city line noise). */
  inkFadeEnd: number;
  /** Colour saturation multiplier; ~0.8 gives muted Technicolor. 1 = unchanged. */
  saturation: number;
  /** Warm/sepia lift applied to mids and highlights (~0.06). 0 = neutral. */
  warmth: number;
  /**
   * Extra chroma for pixels that are already warm (brick, lamp light, wood),
   * 0..~0.5. Cool pixels (night shadows, ice, sky) are untouched, so the
   * palette gets richer without the snow turning yellow.
   */
  warmVibrance: number;
  /** Tint multiplied into dim, non-warm geometry (never the sky): deep navy for the night grade. */
  shadowTint: THREE.Color;
  /** How far deep shadows move toward {@link shadowTint}, 0..1. */
  shadowTintStrength: number;
  /** Amplitude of animated film grain in display space (~0.05). */
  grainAmount: number;
  /** Corner darkening, 0..1 (~0.35). */
  vignetteStrength: number;
  /**
   * Colour the corners darken toward (display space). A warm umber instead of
   * black gives the burnt-edge glow of old Technicolor prints.
   */
  vignetteTint: THREE.Color;
  /**
   * Run the HDR bloom chain. Off skips all bloom passes (mobile tier). When
   * toggled live, the composite simply stops adding the bloom texture.
   */
  bloomEnabled: boolean;
  /** Bloom added on top of the scene, in linear HDR (~0.5). 0 = none. */
  bloomStrength: number;
  /**
   * Linear-HDR brightness (max RGB channel) above which a pixel blooms. Must
   * stay >= 1.05 so only emissive cores (lamp glass, bulbs, lit windows,
   * beacons) glow; lit snow peaks below ~0.95 and never blooms.
   */
  bloomThreshold: number;
  /**
   * Spread of the glow, 0..1: the weight with which each coarser mip is added
   * back while upsampling. Low = tight halo hugging the source.
   */
  bloomRadius: number;
}

/**
 * Art-directed defaults for the festive cartoon-noir look. Treat as read-only;
 * the pipeline clones every Color (`inkColor`, `shadowTint`, `vignetteTint`),
 * so mutating the pipeline's options never changes this object.
 */
export const DEFAULT_CARTOON_NOIR_OPTIONS: CartoonNoirOptions = {
  // Near-black warm ink, like the reference's hand-inked borders.
  inkColor: new THREE.Color(0x120d0a),
  // Sample spacing sets line weight. 2.4 px read as bold brush lines on
  // buildings but swallowed small and detailed models into black blobs
  // (playtest round 4), so lines are thinner and also thin with distance
  // (see the composite shader).
  inkThickness: 1.3,
  // A 12 % depth discontinuity reads as a separate object (e.g. a sleigh in
  // front of a wall 1+ m behind it at 8 m distance), while planes give ~0.
  depthEdgeThreshold: 0.12,
  // |n1 - n2| of 0.45 is roughly a 26 degree change in surface orientation:
  // still inks building corners and prop creases, but no longer every facet
  // of dense models (Santa's 20k-tri mesh was inked solid at 0.28).
  normalEdgeThreshold: 0.45,
  inkFadeStart: 140,
  inkFadeEnd: 480,
  // Tuned by measuring frames against the reference (saturation ~0.29,
  // ~42 % warm pixels; hue 330-60 deg with HSV S > 0.2): a light chroma push
  // compensates ACES desaturation. Warmth (0.15, raised to 0.3 in the
  // deep-night pass) + warm vibrance answer the "warmer and cozier" note
  // (2026-12-10) without turning snow into sand.
  saturation: 1.05,
  warmth: 0.3,
  warmVibrance: 0.4,
  // Navy: red and green pulled, blue lifted, so the moonlit world reads as
  // deep blue night (playtest round 5: "deep night") against warm lamp light.
  shadowTint: new THREE.Color(0.62, 0.78, 1.18),
  shadowTintStrength: 0.7,
  grainAmount: 0.045,
  // With the umber tint below, 0.5 darkens corners about as much as the old
  // neutral 0.4 did, but toward brown instead of grey.
  vignetteStrength: 0.5,
  vignetteTint: new THREE.Color(0.3, 0.17, 0.1),
  bloomEnabled: true,
  // Restrained: StreetDressing already draws soft halo billboards around
  // lamps and bulbs, so bloom only adds the hot core's spill.
  bloomStrength: 0.85,
  bloomThreshold: 1.05,
  bloomRadius: 0.62,
};

/** Number of bloom mips: 1/2, 1/4, 1/8, 1/16 resolution. Four levels give a ~30 px halo at 1080p. */
const BLOOM_MIP_COUNT = 4;
/** Soft-knee width below the bloom threshold (linear units): fades contribution in instead of a hard cut-off. */
const BLOOM_KNEE = 0.15;
/** Bloom input clamp (linear): kills half-float infinities and single-pixel fireflies. */
const BLOOM_MAX_INPUT = 32;

/** Shared vertex shader for the full-screen triangle (positions are already in clip space). */
const FULLSCREEN_VERTEX_SHADER = /* glsl */ `
  varying vec2 vUv;

  void main() {
    // The triangle covers clip space [-1, 3]; map it to UV [0, 2] so the
    // visible [-1, 1] region gets exactly UV [0, 1].
    vUv = position.xy * 0.5 + 0.5;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

/**
 * Bloom downsample fragment shader (Jimenez 2014, "Next generation post
 * processing in Call of Duty: Advanced Warfare"): a 13-tap filter that
 * halves resolution without the shimmer of a 2x2 box.
 *
 * With `PREFILTER` defined it is the first pass of the chain: it reads the
 * full-resolution scene, applies a Karis average (each 2x2 group weighted by
 * 1 / (1 + luma)) so lone very bright pixels cannot flicker, and then the
 * soft-knee brightness threshold. All maths is NaN-safe: inputs are clamped
 * to [0, BLOOM_MAX_INPUT] and every divisor has an epsilon.
 */
const BLOOM_DOWNSAMPLE_FRAGMENT_SHADER = /* glsl */ `
  varying vec2 vUv;

  uniform sampler2D tSource;   // previous mip (or the full-res HDR scene)
  uniform vec2 sourceTexel;    // 1 / source size
  uniform float threshold;     // PREFILTER only: linear brightness cut-off
  uniform float knee;          // PREFILTER only: soft-knee half width

  const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);

  /** Clamped, NaN-scrubbed sample: isnan() catches half-float garbage, the clamp catches inf. */
  vec3 tap(vec2 offset) {
    vec3 c = texture2D(tSource, vUv + offset * sourceTexel).rgb;
    if (any(isnan(c))) c = vec3(0.0);
    return clamp(c, 0.0, ${BLOOM_MAX_INPUT.toFixed(1)});
  }

  #ifdef PREFILTER
  /** Karis weight: average of four taps, down-weighted by its own brightness. */
  vec4 karis(vec3 a, vec3 b, vec3 c, vec3 d) {
    vec3 avg = (a + b + c + d) * 0.25;
    float w = 1.0 / (1.0 + dot(avg, LUMA));
    return vec4(avg * w, w);
  }
  #endif

  void main() {
    // 13 taps: outer 3x3 grid at +-2 texels, inner 2x2 box at +-1 texel.
    vec3 a = tap(vec2(-2.0,  2.0));
    vec3 b = tap(vec2( 0.0,  2.0));
    vec3 c = tap(vec2( 2.0,  2.0));
    vec3 d = tap(vec2(-2.0,  0.0));
    vec3 e = tap(vec2( 0.0,  0.0));
    vec3 f = tap(vec2( 2.0,  0.0));
    vec3 g = tap(vec2(-2.0, -2.0));
    vec3 h = tap(vec2( 0.0, -2.0));
    vec3 i = tap(vec2( 2.0, -2.0));
    vec3 j = tap(vec2(-1.0,  1.0));
    vec3 k = tap(vec2( 1.0,  1.0));
    vec3 l = tap(vec2(-1.0, -1.0));
    vec3 m = tap(vec2( 1.0, -1.0));

    #ifdef PREFILTER
    // Five overlapping 2x2 groups: the inner box carries half the weight,
    // the four corner boxes an eighth each (same weights as the plain
    // filter below, but every group is Karis-weighted, then renormalised).
    vec4 sum = karis(j, k, l, m) * 0.5;
    sum += karis(a, b, d, e) * 0.125;
    sum += karis(b, c, e, f) * 0.125;
    sum += karis(d, e, g, h) * 0.125;
    sum += karis(e, f, h, i) * 0.125;
    vec3 color = sum.rgb / max(sum.a, 1e-4);

    // Soft-knee threshold on the max channel (so saturated red/blue bulbs
    // bloom as readily as white glass). Below threshold - knee: nothing;
    // within the knee: quadratic ease-in; above: linear (brightness - threshold).
    float brightness = max(color.r, max(color.g, color.b));
    float soft = clamp(brightness - threshold + knee, 0.0, 2.0 * knee);
    soft = soft * soft / (4.0 * knee + 1e-4);
    float contribution = max(soft, brightness - threshold) / max(brightness, 1e-4);
    color *= max(contribution, 0.0);
    #else
    // Plain 13-tap: weights 0.125 centre, 0.03125 corners, 0.0625 edges,
    // 0.125 inner box (sums to 1).
    vec3 color = e * 0.125;
    color += (a + c + g + i) * 0.03125;
    color += (b + d + f + h) * 0.0625;
    color += (j + k + l + m) * 0.125;
    #endif

    gl_FragColor = vec4(max(color, 0.0), 1.0);
  }
`;

/**
 * Bloom upsample fragment shader: 3x3 tent filter on the coarser mip, drawn
 * with additive blending onto the next finer mip, so each level accumulates
 * everything below it. `weight` (the radius option) sets how much of the
 * coarse, wide glow survives: small = tight halo.
 */
const BLOOM_UPSAMPLE_FRAGMENT_SHADER = /* glsl */ `
  varying vec2 vUv;

  uniform sampler2D tSource;   // coarser mip
  uniform vec2 sourceTexel;    // 1 / coarser mip size
  uniform float weight;        // contribution of the coarser level

  void main() {
    // Tent taps at +-1 coarse texel; weights 1-2-1 / 2-4-2 / 1-2-1 over 16.
    vec2 d = sourceTexel;
    vec3 s = texture2D(tSource, vUv).rgb * 4.0;
    s += (texture2D(tSource, vUv + vec2(-d.x, 0.0)).rgb + texture2D(tSource, vUv + vec2(d.x, 0.0)).rgb) * 2.0;
    s += (texture2D(tSource, vUv + vec2(0.0, -d.y)).rgb + texture2D(tSource, vUv + vec2(0.0, d.y)).rgb) * 2.0;
    s += texture2D(tSource, vUv + vec2(-d.x, -d.y)).rgb + texture2D(tSource, vUv + vec2(d.x, -d.y)).rgb;
    s += texture2D(tSource, vUv + vec2(-d.x, d.y)).rgb + texture2D(tSource, vUv + vec2(d.x, d.y)).rgb;
    gl_FragColor = vec4(max(s * (weight / 16.0), 0.0), 1.0);
  }
`;

/**
 * Composite fragment shader. Written against three's ShaderMaterial prefix
 * (WebGL2 / GLSL 3.00 is injected by three; `gl_FragColor` is aliased).
 */
const COMPOSITE_FRAGMENT_SHADER = /* glsl */ `
  #include <packing>

  varying vec2 vUv;

  // --- Inputs -------------------------------------------------------------
  uniform sampler2D tColor;        // linear HDR scene colour
  uniform sampler2D tNormal;       // view-space normals packed as n * 0.5 + 0.5
  uniform sampler2D tDepth;        // hardware depth from the prepass
  uniform vec2 texelSize;          // 1 / render-target size (device px)
  uniform float cameraNear;
  uniform float cameraFar;
  uniform float viewAspect;        // width / height, for a round vignette
  uniform float time;              // seconds, drives the grain animation

  // --- Ink ----------------------------------------------------------------
  uniform vec3 inkColor;
  uniform float inkOffset;         // sample offset in device pixels
  uniform float depthEdgeThreshold;
  uniform float normalEdgeThreshold;
  uniform float inkFadeStart;
  uniform float inkFadeEnd;

  // --- Grade --------------------------------------------------------------
  uniform float saturation;
  uniform float warmth;
  uniform float warmVibrance;
  uniform vec3 shadowTint;
  uniform float shadowTintStrength;
  uniform float grainAmount;
  uniform float vignetteStrength;
  uniform vec3 vignetteTint;

  // --- Bloom ----------------------------------------------------------------
  uniform sampler2D tBloom;        // half-res accumulated bloom (linear HDR)
  uniform float bloomStrength;     // 0 when bloom is disabled

  // Rec.709 luma weights for linear-light RGB.
  const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);

  /** Positive view distance (m) of the prepass depth at uv. Cleared sky -> cameraFar. */
  float viewDistance(vec2 uv) {
    float depth = texture2D(tDepth, uv).r;
    return -perspectiveDepthToViewZ(depth, cameraNear, cameraFar);
  }

  /** View-space normal at uv. */
  vec3 viewNormal(vec2 uv) {
    return texture2D(tNormal, uv).rgb * 2.0 - 1.0;
  }

  /**
   * Relative depth discontinuity along one axis through the centre pixel.
   * Inverse depth (1/z) is linear in screen space across any plane, so its
   * second difference is ~0 on flat surfaces (no false lines on a ground
   * plane at grazing angles) and large at silhouettes. Multiplying by the
   * centre distance turns it into a relative jump, so one threshold works
   * from 1 m to 700 m.
   */
  float depthJump(float invCentre, float distA, float distB, float centreDist) {
    return abs(1.0 / distA + 1.0 / distB - 2.0 * invCentre) * centreDist;
  }

  /** Hash-based white noise in [0, 1), stable per pixel and frame index. */
  float hash12(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }

  void main() {
    vec3 color = texture2D(tColor, vUv).rgb;

    // ===== 1. Ink edges (screen-space, from the normal + depth prepass) =====
    // Lines thin with distance: full weight within ~12 m, half by ~60 m, so
    // far objects keep their shape instead of turning into ink blobs.
    float dC  = viewDistance(vUv);
    float weight = mix(1.0, 0.5, smoothstep(12.0, 60.0, dC));
    vec2 dx = vec2(texelSize.x * inkOffset * weight, 0.0);
    vec2 dy = vec2(0.0, texelSize.y * inkOffset * weight);

    // 3x3 neighbourhood: centre, 4 axis and 4 diagonal taps.
    float dL  = viewDistance(vUv - dx);
    float dR  = viewDistance(vUv + dx);
    float dD  = viewDistance(vUv - dy);
    float dU  = viewDistance(vUv + dy);
    float dLD = viewDistance(vUv - dx - dy);
    float dRU = viewDistance(vUv + dx + dy);
    float dLU = viewDistance(vUv - dx + dy);
    float dRD = viewDistance(vUv + dx - dy);

    // Depth edge: max second difference over the 4 lines through the centre.
    float invC = 1.0 / dC;
    float jump = max(
      max(depthJump(invC, dL, dR, dC), depthJump(invC, dD, dU, dC)),
      max(depthJump(invC, dLD, dRU, dC), depthJump(invC, dLU, dRD, dC))
    );
    // Soft threshold band (threshold .. 2x threshold) anti-aliases the line.
    float depthEdge = smoothstep(depthEdgeThreshold, depthEdgeThreshold * 2.0, jump);

    // Normal edge: Sobel over the packed normals (each channel separately),
    // magnitude of the resulting gradient vectors.
    vec3 nL  = viewNormal(vUv - dx);
    vec3 nR  = viewNormal(vUv + dx);
    vec3 nD  = viewNormal(vUv - dy);
    vec3 nU  = viewNormal(vUv + dy);
    vec3 nLD = viewNormal(vUv - dx - dy);
    vec3 nRU = viewNormal(vUv + dx + dy);
    vec3 nLU = viewNormal(vUv - dx + dy);
    vec3 nRD = viewNormal(vUv + dx - dy);
    vec3 sobelX = (nRU + 2.0 * nR + nRD) - (nLU + 2.0 * nL + nLD);
    vec3 sobelY = (nLU + 2.0 * nU + nRU) - (nLD + 2.0 * nD + nRD);
    // Sobel weights sum to 4 per side; divide so the value is |n1 - n2|-scaled.
    float normalDelta = length(vec2(length(sobelX), length(sobelY))) * 0.25;
    float normalEdge = smoothstep(normalEdgeThreshold, normalEdgeThreshold * 1.5, normalDelta);

    // Distance fade is driven by the nearest tap, so both sides of a
    // silhouette (including the sky side of the skyline, whose own depth is
    // cameraFar) get the same, bold line while far-city detail fades out.
    float nearest = min(dC, min(min(min(dL, dR), min(dD, dU)), min(min(dLD, dRU), min(dLU, dRD))));
    float fade = 1.0 - smoothstep(inkFadeStart, inkFadeEnd, nearest);
    float ink = max(depthEdge, normalEdge) * fade;

    // Ink is mixed in linear HDR, before grading, as the art spec requires.
    color = mix(color, inkColor, ink);

    // ===== 1b. Bloom (linear HDR, after ink, before grade + tone map) =======
    // The glow is added over the inked image. Ink pixels take only half the
    // glow so lines next to a lamp stay crisp instead of fogging over.
    vec3 bloom = max(texture2D(tBloom, vUv).rgb, 0.0);
    color += bloom * bloomStrength * (1.0 - 0.5 * ink);

    // ===== 2. Grade (linear light) ==========================================
    // Sky mask: the sky dome is excluded from the prepass, so its depth is the
    // cleared far plane. The sky keeps its own navy; only geometry is graded
    // warm (shadow tint, vibrance), which is what keeps the night readable.
    float geometryMask = 1.0 - step(cameraFar * 0.999, dC);

    float luma = dot(color, LUMA);
    // Technicolor chroma: saturation > 1 pushes colour away from luma.
    color = mix(vec3(luma), color, saturation);

    // Warm vibrance: extra chroma only where red already leads blue (brick,
    // wood, lamp light). (r - b) / luma is a cheap hue proxy; 0..0.25 maps
    // neutral-to-clearly-warm. Cool and neutral pixels are left as they are.
    float warmHue = smoothstep(0.0, 0.25, (color.r - color.b) / max(luma, 1e-3));
    // Highlight protection: no extra chroma above ~0.6 luma (fully off by
    // 1.5), so surfaces blasted by a near point light (the sleigh lantern on
    // a wall) don't saturate into flat orange.
    float vibranceMask = warmHue * geometryMask * (1.0 - smoothstep(0.6, 1.5, luma));
    color = mix(vec3(luma), color, 1.0 + warmVibrance * vibranceMask);

    // Warm/sepia lift on light, not on darkness: ramps in from dim (0.04) to
    // mid-grey (0.45) and is gated by hue, so lamp pools, lit windows and
    // brick turn rich amber while moonlit snow keeps its cool night blue
    // (split toning: warm lights, navy shadows). Channel weights approximate
    // a sepia tint (red up most, green a little, blue down). Halved again in
    // HDR highlights (luma 1..3) so lamp glass stays a light, not orange.
    float warmMask = warmth * smoothstep(0.04, 0.45, luma) * mix(0.1, 1.0, warmHue)
                   * (1.0 - 0.5 * smoothstep(1.0, 3.0, luma));
    color *= vec3(1.0 + warmMask, 1.0 + 0.4 * warmMask, 1.0 - 0.6 * warmMask);

    // Night shadows: dim geometry (below ~0.22 linear: everything the moon
    // alone lights, plus the cel shadow band and ink wash) is multiplied
    // toward the navy shadow tint, so darkness reads as deep blue night
    // rather than grey. Warm pixels (lamp spill on brick, wood) are spared
    // so pools of light keep their amber edge. A multiply (not an additive
    // lift) keeps blacks black, so nothing turns muddy.
    float shadowMask = (1.0 - smoothstep(0.0, 0.22, luma)) * (1.0 - 0.7 * warmHue)
                     * shadowTintStrength * geometryMask;
    color *= mix(vec3(1.0), shadowTint, shadowMask);
    color = max(color, 0.0);

    // ===== 3. Tone mapping + output colour space (renderer settings) =======
    // three defines these chunks from renderer.toneMapping /
    // toneMappingExposure / outputColorSpace because this pass renders to the
    // canvas (render target === null).
    gl_FragColor = vec4(color, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>

    // ===== 4. Display-space film effects (after tone mapping) ==============
    // Vignette: 0 at centre, 1 in the corners (aspect-corrected circle).
    vec2 centred = (vUv - 0.5) * vec2(viewAspect, 1.0);
    float cornerDist = length(centred) / length(vec2(viewAspect, 1.0) * 0.5);
    // Multiply toward the warm umber tint rather than black.
    gl_FragColor.rgb *= mix(vec3(1.0), vignetteTint, vignetteStrength * smoothstep(0.35, 1.0, cornerDist));

    // Grain: zero-mean noise re-seeded 24 times per second (film frame rate),
    // slightly stronger in mid-tones like real emulsion.
    float frameIndex = floor(time * 24.0);
    float noise = hash12(gl_FragCoord.xy + frameIndex * vec2(37.0, 17.0)) - 0.5;
    float displayLuma = dot(gl_FragColor.rgb, LUMA);
    float grainWeight = 0.6 + 0.4 * (1.0 - abs(displayLuma * 2.0 - 1.0));
    gl_FragColor.rgb += noise * grainAmount * 2.0 * grainWeight;
  }
`;

/** Uniform block of the composite shader, kept strongly typed for per-frame updates. */
interface CompositeUniforms {
  [uniform: string]: THREE.IUniform;
  tColor: THREE.IUniform<THREE.Texture | null>;
  tNormal: THREE.IUniform<THREE.Texture | null>;
  tDepth: THREE.IUniform<THREE.Texture | null>;
  texelSize: THREE.IUniform<THREE.Vector2>;
  cameraNear: THREE.IUniform<number>;
  cameraFar: THREE.IUniform<number>;
  viewAspect: THREE.IUniform<number>;
  time: THREE.IUniform<number>;
  inkColor: THREE.IUniform<THREE.Color>;
  inkOffset: THREE.IUniform<number>;
  depthEdgeThreshold: THREE.IUniform<number>;
  normalEdgeThreshold: THREE.IUniform<number>;
  inkFadeStart: THREE.IUniform<number>;
  inkFadeEnd: THREE.IUniform<number>;
  saturation: THREE.IUniform<number>;
  warmth: THREE.IUniform<number>;
  warmVibrance: THREE.IUniform<number>;
  shadowTint: THREE.IUniform<THREE.Color>;
  shadowTintStrength: THREE.IUniform<number>;
  grainAmount: THREE.IUniform<number>;
  vignetteStrength: THREE.IUniform<number>;
  vignetteTint: THREE.IUniform<THREE.Color>;
  tBloom: THREE.IUniform<THREE.Texture | null>;
  bloomStrength: THREE.IUniform<number>;
}

/** Uniforms shared by the bloom downsample (incl. prefilter) and upsample shaders. */
interface BloomUniforms {
  [uniform: string]: THREE.IUniform;
  tSource: THREE.IUniform<THREE.Texture | null>;
  sourceTexel: THREE.IUniform<THREE.Vector2>;
  threshold: THREE.IUniform<number>;
  knee: THREE.IUniform<number>;
  weight: THREE.IUniform<number>;
}

/** Creates one bloom uniform block (each bloom material owns its own). */
function createBloomUniforms(): BloomUniforms {
  return {
    tSource: { value: null },
    sourceTexel: { value: new THREE.Vector2(1, 1) },
    threshold: { value: 1 },
    knee: { value: BLOOM_KNEE },
    weight: { value: 1 },
  };
}

/** Creates one full-screen bloom pass material (no depth, optional additive blend). */
function createBloomMaterial(
  name: string,
  fragmentShader: string,
  uniforms: BloomUniforms,
  options: { prefilter?: boolean; additive?: boolean } = {},
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name,
    uniforms,
    vertexShader: FULLSCREEN_VERTEX_SHADER,
    fragmentShader,
    defines: options.prefilter ? { PREFILTER: '' } : {},
    depthTest: false,
    depthWrite: false,
    // Bloom targets hold linear HDR; tone mapping happens once, in the composite.
    toneMapped: false,
    blending: options.additive ? THREE.AdditiveBlending : THREE.NoBlending,
  });
}

/** True for Points, Sprite and Line objects, which cannot take a mesh override material. */
function isNonMeshPrimitive(object: THREE.Object3D): boolean {
  return (
    (object as THREE.Points).isPoints === true ||
    (object as THREE.Sprite).isSprite === true ||
    (object as THREE.Line).isLine === true
  );
}

/**
 * Renders a scene with ink outlines and a vintage film grade.
 *
 * Usage: construct once, call {@link CartoonNoirPipeline.setSize} on every
 * resize, and replace `renderer.render(scene, camera)` with
 * {@link CartoonNoirPipeline.render}. Assumes a non-logarithmic depth buffer
 * (reversed depth is handled by three's depth helpers).
 */
export class CartoonNoirPipeline {
  /** Live options; mutate freely (e.g. from lil-gui). Values are read every frame. */
  readonly options: CartoonNoirOptions;

  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;

  /** Linear HDR scene colour (stage 1). */
  private readonly colorTarget: THREE.WebGLRenderTarget;
  /** Packed view-space normals + crisp float depth (stage 2). */
  private readonly normalTarget: THREE.WebGLRenderTarget;
  private readonly depthTexture: THREE.DepthTexture;
  private readonly normalMaterial: THREE.MeshNormalMaterial;

  /**
   * Bloom mip chain, linear HDR half floats: [0] is half resolution, each
   * next level halves again. After the upsample passes [0] holds the final
   * accumulated glow that the composite samples.
   */
  private readonly bloomMips: THREE.WebGLRenderTarget[] = [];
  private readonly bloomPrefilterUniforms = createBloomUniforms();
  private readonly bloomDownUniforms = createBloomUniforms();
  private readonly bloomUpUniforms = createBloomUniforms();
  private readonly bloomPrefilterMaterial: THREE.ShaderMaterial;
  private readonly bloomDownMaterial: THREE.ShaderMaterial;
  private readonly bloomUpMaterial: THREE.ShaderMaterial;
  /** 1x1 black texture bound as tBloom while bloom is off, so the composite never reads a stale chain. */
  private readonly blackTexture: THREE.DataTexture;

  private readonly compositeMaterial: THREE.ShaderMaterial;
  private readonly compositeUniforms: CompositeUniforms;
  private readonly fullscreenGeometry: THREE.BufferGeometry;
  private readonly fullscreenMesh: THREE.Mesh;
  private readonly fullscreenCamera: THREE.OrthographicCamera;

  /** Objects the user excluded from inking. */
  private readonly excluded = new Set<THREE.Object3D>();
  /** Reused scratch list of objects hidden during the prepass (no per-frame allocation). */
  private readonly hiddenScratch: THREE.Object3D[] = [];
  /** Bound traversal callback, created once so the prepass allocates nothing. */
  private readonly collectHidden: (object: THREE.Object3D) => void;
  /** Scratch for saving/restoring the renderer clear colour. */
  private readonly savedClearColor = new THREE.Color();
  /** Clear colour of the normal target: packed (0, 0, 1), i.e. "facing the camera". */
  private readonly normalClearColor = new THREE.Color(0.5, 0.5, 1.0);

  private pixelRatio = 1;

  /**
   * @param renderer - The game's renderer; its toneMapping, toneMappingExposure
   *   and outputColorSpace are honoured in the final pass.
   * @param scene - Scene to render.
   * @param camera - Perspective camera; near/far are read every frame.
   * @param options - Overrides for {@link DEFAULT_CARTOON_NOIR_OPTIONS}.
   */
  constructor(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    options: Partial<CartoonNoirOptions> = {},
  ) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.options = {
      ...DEFAULT_CARTOON_NOIR_OPTIONS,
      ...options,
      inkColor: (options.inkColor ?? DEFAULT_CARTOON_NOIR_OPTIONS.inkColor).clone(),
      shadowTint: (options.shadowTint ?? DEFAULT_CARTOON_NOIR_OPTIONS.shadowTint).clone(),
      vignetteTint: (options.vignetteTint ?? DEFAULT_CARTOON_NOIR_OPTIONS.vignetteTint).clone(),
    };

    // Initial 1x1 size; the owner calls setSize() before the first frame.
    this.colorTarget = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.HalfFloatType, // linear HDR headroom for tone mapping later
      samples: 4, // WebGL2 MSAA: smooth geometric edges in the colour image
      depthBuffer: true,
    });
    this.colorTarget.texture.name = 'CartoonNoir.color';

    // Float depth (DEPTH_COMPONENT32F) keeps the far city precise enough for
    // relative-depth edges; Nearest filtering keeps edge samples crisp.
    this.depthTexture = new THREE.DepthTexture(1, 1, THREE.FloatType);
    this.depthTexture.minFilter = THREE.NearestFilter;
    this.depthTexture.magFilter = THREE.NearestFilter;
    this.normalTarget = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.UnsignedByteType, // 8-bit packed normals are ample for creases
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      generateMipmaps: false,
      depthTexture: this.depthTexture,
      samples: 0, // no MSAA: resolved depth would blend across silhouettes
    });
    this.normalTarget.texture.name = 'CartoonNoir.normal';

    this.normalMaterial = new THREE.MeshNormalMaterial();

    // Bloom chain: bilinear-filtered half floats (WebGL2 filters half float
    // natively), clamped at the edges so the 13-tap filter never wraps.
    for (let level = 0; level < BLOOM_MIP_COUNT; level++) {
      const mip = new THREE.WebGLRenderTarget(1, 1, {
        type: THREE.HalfFloatType,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        wrapS: THREE.ClampToEdgeWrapping,
        wrapT: THREE.ClampToEdgeWrapping,
        generateMipmaps: false,
        depthBuffer: false,
      });
      mip.texture.name = `CartoonNoir.bloom${level}`;
      this.bloomMips.push(mip);
    }
    this.bloomPrefilterMaterial = createBloomMaterial(
      'CartoonNoir.bloomPrefilter', BLOOM_DOWNSAMPLE_FRAGMENT_SHADER, this.bloomPrefilterUniforms, { prefilter: true },
    );
    this.bloomDownMaterial = createBloomMaterial(
      'CartoonNoir.bloomDown', BLOOM_DOWNSAMPLE_FRAGMENT_SHADER, this.bloomDownUniforms,
    );
    this.bloomUpMaterial = createBloomMaterial(
      'CartoonNoir.bloomUp', BLOOM_UPSAMPLE_FRAGMENT_SHADER, this.bloomUpUniforms, { additive: true },
    );
    this.blackTexture = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1, THREE.RGBAFormat);
    this.blackTexture.needsUpdate = true;

    this.compositeUniforms = {
      tColor: { value: this.colorTarget.texture },
      tNormal: { value: this.normalTarget.texture },
      tDepth: { value: this.depthTexture },
      texelSize: { value: new THREE.Vector2(1, 1) },
      cameraNear: { value: camera.near },
      cameraFar: { value: camera.far },
      viewAspect: { value: 1 },
      time: { value: 0 },
      inkColor: { value: new THREE.Color() },
      inkOffset: { value: 1 },
      depthEdgeThreshold: { value: 0 },
      normalEdgeThreshold: { value: 0 },
      inkFadeStart: { value: 0 },
      inkFadeEnd: { value: 1 },
      saturation: { value: 1 },
      warmth: { value: 0 },
      warmVibrance: { value: 0 },
      shadowTint: { value: new THREE.Color(1, 1, 1) },
      shadowTintStrength: { value: 0 },
      grainAmount: { value: 0 },
      vignetteStrength: { value: 0 },
      vignetteTint: { value: new THREE.Color(0, 0, 0) },
      tBloom: { value: null },
      bloomStrength: { value: 0 },
    };
    this.compositeMaterial = new THREE.ShaderMaterial({
      name: 'CartoonNoir.composite',
      uniforms: this.compositeUniforms,
      vertexShader: FULLSCREEN_VERTEX_SHADER,
      fragmentShader: COMPOSITE_FRAGMENT_SHADER,
      depthTest: false,
      depthWrite: false,
      // toneMapped = true (default) makes three inject renderer.toneMapping
      // into <tonemapping_fragment> when drawing to the canvas.
      toneMapped: true,
    });

    // One triangle covering the viewport: avoids the diagonal seam/overdraw of a quad.
    this.fullscreenGeometry = new THREE.BufferGeometry();
    this.fullscreenGeometry.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3),
    );
    this.fullscreenMesh = new THREE.Mesh(this.fullscreenGeometry, this.compositeMaterial);
    this.fullscreenMesh.frustumCulled = false;
    // Never used for projection (the vertex shader ignores matrices); required by renderer.render().
    this.fullscreenCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    this.collectHidden = (object: THREE.Object3D): void => {
      if (!object.visible) return;
      if (this.excluded.has(object) || isNonMeshPrimitive(object)) {
        this.hiddenScratch.push(object);
      }
    };
  }

  /**
   * Excludes (or re-includes) an object from ink outlines. Excluded objects
   * and their children are hidden during the normal/depth prepass only; they
   * still appear in the colour image. Use for snow points, sky domes, glows.
   */
  setEdgeExcluded(object: THREE.Object3D, excluded: boolean): void {
    if (excluded) this.excluded.add(object);
    else this.excluded.delete(object);
  }

  /**
   * Resizes all internal targets.
   * @param width - Canvas width in CSS pixels.
   * @param height - Canvas height in CSS pixels.
   * @param pixelRatio - Device pixel ratio in use by the renderer.
   */
  setSize(width: number, height: number, pixelRatio: number): void {
    this.pixelRatio = pixelRatio;
    const deviceWidth = Math.max(1, Math.floor(width * pixelRatio));
    const deviceHeight = Math.max(1, Math.floor(height * pixelRatio));
    this.colorTarget.setSize(deviceWidth, deviceHeight);
    this.normalTarget.setSize(deviceWidth, deviceHeight); // also resizes the DepthTexture
    this.compositeUniforms.texelSize.value.set(1 / deviceWidth, 1 / deviceHeight);
    // Bloom mips: half, quarter, ... of the device size (never below 1 px).
    let mipWidth = deviceWidth;
    let mipHeight = deviceHeight;
    for (const mip of this.bloomMips) {
      mipWidth = Math.max(1, Math.floor(mipWidth / 2));
      mipHeight = Math.max(1, Math.floor(mipHeight / 2));
      mip.setSize(mipWidth, mipHeight);
    }
    this.compositeUniforms.viewAspect.value = deviceWidth / deviceHeight;
  }

  /**
   * Renders a full frame to the canvas.
   * @param elapsedSeconds - Monotonic time in seconds; animates the film grain.
   */
  render(elapsedSeconds: number): void {
    const renderer = this.renderer;
    const scene = this.scene;
    const camera = this.camera;
    const previousTarget = renderer.getRenderTarget();
    const previousAutoClear = renderer.autoClear;
    renderer.autoClear = false; // each stage clears explicitly

    // ----- Stage 1: colour pass (linear HDR, MSAA) -------------------------
    // Also updates shadow maps for the frame, as a normal render would.
    renderer.setRenderTarget(this.colorTarget);
    renderer.clear(true, true, true);
    renderer.render(scene, camera);

    // ----- Stage 2: normal + depth prepass --------------------------------
    this.renderPrepass();

    // ----- Stage 2b: bloom mip chain (half res and below) ------------------
    const bloomOn = this.options.bloomEnabled && this.options.bloomStrength > 0;
    if (bloomOn) this.renderBloom();

    // ----- Stage 3: composite to the canvas -------------------------------
    this.updateCompositeUniforms(elapsedSeconds, bloomOn);
    renderer.setRenderTarget(null);
    renderer.clear(true, true, true);
    renderer.render(this.fullscreenMesh, this.fullscreenCamera);

    renderer.autoClear = previousAutoClear;
    renderer.setRenderTarget(previousTarget);
  }

  /** Frees every GPU resource owned by the pipeline. */
  dispose(): void {
    this.colorTarget.dispose();
    this.normalTarget.dispose();
    this.depthTexture.dispose();
    this.normalMaterial.dispose();
    this.compositeMaterial.dispose();
    for (const mip of this.bloomMips) mip.dispose();
    this.bloomPrefilterMaterial.dispose();
    this.bloomDownMaterial.dispose();
    this.bloomUpMaterial.dispose();
    this.blackTexture.dispose();
    this.fullscreenGeometry.dispose();
    this.excluded.clear();
    this.hiddenScratch.length = 0;
  }

  /**
   * Draws view-space normals + depth with all non-inkable objects hidden.
   * Saves and restores every bit of renderer/scene state it touches.
   */
  private renderPrepass(): void {
    const renderer = this.renderer;
    const scene = this.scene;

    // Hide excluded objects and point/sprite/line primitives (a mesh override
    // material is invalid for them). Collect first, then hide, so traversal
    // order cannot affect which objects get restored.
    this.hiddenScratch.length = 0;
    scene.traverseVisible(this.collectHidden);
    for (const object of this.hiddenScratch) object.visible = false;

    // Background (colour, texture or skybox) must not draw: cleared depth = far
    // is what produces the skyline silhouette edge.
    const savedBackground = scene.background;
    const savedOverride = scene.overrideMaterial;
    scene.background = null;
    scene.overrideMaterial = this.normalMaterial;

    // Shadow maps were already rendered by the colour pass this frame; stop the
    // prepass re-rendering them (they would be identical, and costly).
    const shadowMap = renderer.shadowMap;
    const savedShadowAutoUpdate = shadowMap.autoUpdate;
    const savedShadowNeedsUpdate = shadowMap.needsUpdate;
    shadowMap.autoUpdate = false;
    shadowMap.needsUpdate = false;

    renderer.getClearColor(this.savedClearColor);
    const savedClearAlpha = renderer.getClearAlpha();
    renderer.setClearColor(this.normalClearColor, 1);

    renderer.setRenderTarget(this.normalTarget);
    renderer.clear(true, true, true);
    renderer.render(scene, this.camera);

    // Restore everything in reverse order.
    renderer.setClearColor(this.savedClearColor, savedClearAlpha);
    shadowMap.autoUpdate = savedShadowAutoUpdate;
    shadowMap.needsUpdate = savedShadowNeedsUpdate;
    scene.overrideMaterial = savedOverride;
    scene.background = savedBackground;
    for (const object of this.hiddenScratch) object.visible = true;
    this.hiddenScratch.length = 0;
  }

  /**
   * Builds the bloom texture from the HDR colour target: prefilter
   * (threshold + Karis) into mip 0, 13-tap downsample through the chain,
   * then tent upsample back up with additive blending. 7 small draws.
   */
  private renderBloom(): void {
    const renderer = this.renderer;
    const mesh = this.fullscreenMesh;
    const mips = this.bloomMips;

    // Prefilter: full-res scene -> mip 0 with the brightness threshold.
    const pre = this.bloomPrefilterUniforms;
    pre.tSource.value = this.colorTarget.texture;
    pre.sourceTexel.value.copy(this.compositeUniforms.texelSize.value);
    // Never let the threshold sink into lit snow (art law: >= 1.05 linear).
    pre.threshold.value = Math.max(this.options.bloomThreshold, 1.05);
    mesh.material = this.bloomPrefilterMaterial;
    renderer.setRenderTarget(mips[0]);
    renderer.render(mesh, this.fullscreenCamera);

    // Downsample: mip i-1 -> mip i.
    const down = this.bloomDownUniforms;
    mesh.material = this.bloomDownMaterial;
    for (let level = 1; level < mips.length; level++) {
      const source = mips[level - 1];
      down.tSource.value = source.texture;
      down.sourceTexel.value.set(1 / source.width, 1 / source.height);
      renderer.setRenderTarget(mips[level]);
      renderer.render(mesh, this.fullscreenCamera);
    }

    // Upsample: add each coarse mip onto the next finer one (no clear, the
    // finer mip still holds its own downsample, which is what we add to).
    const up = this.bloomUpUniforms;
    up.weight.value = THREE.MathUtils.clamp(this.options.bloomRadius, 0, 1);
    mesh.material = this.bloomUpMaterial;
    for (let level = mips.length - 1; level > 0; level--) {
      const source = mips[level];
      up.tSource.value = source.texture;
      up.sourceTexel.value.set(1 / source.width, 1 / source.height);
      renderer.setRenderTarget(mips[level - 1]);
      renderer.render(mesh, this.fullscreenCamera);
    }

    mesh.material = this.compositeMaterial;
  }

  /** Copies live options and camera state into the composite uniforms. */
  private updateCompositeUniforms(elapsedSeconds: number, bloomOn: boolean): void {
    const u = this.compositeUniforms;
    const o = this.options;
    u.cameraNear.value = this.camera.near;
    u.cameraFar.value = this.camera.far;
    u.time.value = elapsedSeconds;
    u.inkColor.value.copy(o.inkColor);
    u.inkOffset.value = o.inkThickness * this.pixelRatio; // CSS px -> device px
    u.depthEdgeThreshold.value = o.depthEdgeThreshold;
    u.normalEdgeThreshold.value = o.normalEdgeThreshold;
    u.inkFadeStart.value = o.inkFadeStart;
    // Guard against a zero-width fade band (smoothstep(a, a, x) is undefined).
    u.inkFadeEnd.value = Math.max(o.inkFadeEnd, o.inkFadeStart + 1e-3);
    u.saturation.value = o.saturation;
    u.warmth.value = o.warmth;
    u.warmVibrance.value = o.warmVibrance;
    u.shadowTint.value.copy(o.shadowTint);
    u.shadowTintStrength.value = o.shadowTintStrength;
    u.grainAmount.value = o.grainAmount;
    u.vignetteStrength.value = o.vignetteStrength;
    u.vignetteTint.value.copy(o.vignetteTint);
    u.tBloom.value = bloomOn ? this.bloomMips[0].texture : this.blackTexture;
    u.bloomStrength.value = bloomOn ? o.bloomStrength : 0;
  }
}
