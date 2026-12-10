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
 * 3. **Composite** - one full-screen triangle, drawn straight to the canvas,
 *    that does edge detection on the prepass, mixes ink into the HDR colour,
 *    grades, then tone maps + sRGB-encodes via three's own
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
  /** Amplitude of animated film grain in display space (~0.05). */
  grainAmount: number;
  /** Corner darkening, 0..1 (~0.35). */
  vignetteStrength: number;
}

/**
 * Art-directed defaults for the festive cartoon-noir look. Treat as read-only;
 * the pipeline clones `inkColor` so mutating the pipeline's options never
 * changes this object.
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
  // Tuned by measuring frames against the reference (saturation ~0.27,
  // ~40 % warm pixels): a light chroma push compensates ACES desaturation;
  // warmth stays gentle because the scene's warm lights carry most of it.
  saturation: 1.05,
  warmth: 0.08,
  grainAmount: 0.045,
  vignetteStrength: 0.4,
};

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
  uniform float grainAmount;
  uniform float vignetteStrength;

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

    // ===== 2. Grade (linear light) ==========================================
    float luma = dot(color, LUMA);
    // Technicolor chroma: saturation > 1 pushes colour away from luma.
    color = mix(vec3(luma), color, saturation);
    // Warm/sepia lift: ramps in from deep shadow (0.05) to mid-grey (0.6) so
    // night shadows keep their cool blue. Channel weights approximate a
    // sepia tint (red up most, green a little, blue down).
    float warmMask = warmth * smoothstep(0.05, 0.6, luma);
    color *= vec3(1.0 + warmMask, 1.0 + 0.4 * warmMask, 1.0 - 0.6 * warmMask);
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
    gl_FragColor.rgb *= 1.0 - vignetteStrength * smoothstep(0.35, 1.0, cornerDist);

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
  grainAmount: THREE.IUniform<number>;
  vignetteStrength: THREE.IUniform<number>;
}

/** Narrowing helpers: these object kinds cannot take a mesh override material. */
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
    };

    // Initial 1x1 size; the lead calls setSize() before the first frame.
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
      grainAmount: { value: 0 },
      vignetteStrength: { value: 0 },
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

    // ----- Stage 3: composite to the canvas -------------------------------
    this.updateCompositeUniforms(elapsedSeconds);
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

  /** Copies live options and camera state into the composite uniforms. */
  private updateCompositeUniforms(elapsedSeconds: number): void {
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
    u.grainAmount.value = o.grainAmount;
    u.vignetteStrength.value = o.vignetteStrength;
  }
}
