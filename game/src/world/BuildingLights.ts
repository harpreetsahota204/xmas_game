import * as THREE from 'three';
import { EDGE_HAZE_GLSL } from '../render/EdgeHaze';
import { getToonGradient } from '../render/ToonMaterials';
import {
  planBuildingLights,
  strandBulbParams,
  strandPoint,
  type BulbPalette,
  type LightStrand,
  type WreathSpot,
} from './BuildingLightsPlan';
import { landmarkSuppressedBuildings } from './Landmarks';
import type { GameMap } from './MapData';
import { cellKey } from './MapSpatial';
import type { HouseSite } from './HouseSites';
import { planHumbugSigns, type HumbugSign } from './HumbugSignsPlan';
import { nearClinicFascia, type OpticalClinic } from './OpticalClinicsPlan';
import { createWreathFarGeometry, createWreathGeometry } from './WreathModel';

/**
 * Christmas lights and wreaths on the city's buildings: scalloped C9 bulb
 * strings over storefronts and along rooflines and house eaves, and fir
 * wreaths on shop doors, in shop windows and in rows of upper windows.
 * Placement lives in BuildingLightsPlan.ts; this module draws it cheaply.
 *
 * Draw cost (desktop, typical street): 1 call for every bulb in the city,
 * up to 4 for the near wires, 2–3 for the wreaths — no triangles at all for
 * bulbs:
 * - **Bulbs** are one map-wide `THREE.Points` cloud (~90k points). Each
 *   point sprite paints a hand-inked C9 bulb (socket, tapered glass, hot
 *   core, highlight) inside its own soft additive halo, using premultiplied
 *   blending so the opaque glass and the additive glow share one draw. The
 *   vertex shader sizes sprites in metres, twinkles or chases them, fogs
 *   them and drops everything past the view distance, so far chunks cost
 *   only vertex work. Points take no ink outline (the pipeline skips them).
 * - **Wires** are thin dark `LineSegments` per 250 m chunk, drawn only near
 *   the sleigh (a 1 px wire is invisible further out).
 * - **Wreaths** are two InstancedMeshes (near ≈2.3k-triangle model, far
 *   ≈200-triangle proxy) refilled with the nearest wreaths as the sleigh
 *   moves; beyond the far radius wreaths are not drawn.
 *
 * Usage (Game): construct, add {@link group} to the scene, call
 * {@link update} every frame with the sleigh position and the animation
 * delta (0 under reduced motion freezes the twinkle).
 */

// =============================================================================
// Tuning
// =============================================================================

/** Mobile spaces bulbs this much wider than each string's pitch (fewer points, same strings). */
const MOBILE_PITCH_SCALE = 1.6;
/** Hanging bulbs sit this many radii below the wire (socket on the wire); clip-on bulbs stand above it. */
const BULB_HANG = 0.85;
/** Bulbs are drawn out to this distance (m, × viewScale): the fog is nearly opaque by 650 m. */
const BULB_VIEW_DISTANCE = 520;
/** Smallest bulb sprite (px): far strings still sparkle instead of vanishing below a pixel. */
const BULB_MIN_PIXELS = 1.6;
/** Largest bulb core (px), so a bulb next to the camera can't fill the screen. */
const BULB_MAX_PIXELS = 90;
/** Halo diameter as a multiple of the bulb's (StreetDressing: a 0.75 m halo round a 0.26 m bulb). */
const HALO_SCALE = 2.6;
/**
 * Halo strength relative to the bulb colour: under StreetDressing's 0.9, as
 * façade strings put hundreds of bulbs in view and full-strength halos
 * merge into a glowing rope at 40 m.
 */
const HALO_STRENGTH = 0.65;
/**
 * Sprites are drawn this much nearer the camera (m) than their bulb, so the
 * wall beside a bulb never clips its halo (see the vertex shader). Covers
 * walls seen at over ~30° from grazing; a bulb can show through things
 * less than this in front of it, which at 0.6 m is never noticeable.
 */
const SPRITE_PULL = 0.6;
/**
 * Halos fade out with distance (m), ahead of the fog's far end, and in away
 * from the camera (as StreetDressing): up close a bulb's own glass and the
 * bloom carry it, and a row of near halos merges into a blurry tube.
 */
const HALO_FADE_NEAR = 200;
const HALO_FADE_FAR = 640;
const HALO_NEAR_HIDE = 3;
const HALO_NEAR_SHOW = 16;

/**
 * Bulb colours (linear, > 1 so they bloom): StreetDressing's festoon palette
 * with its per-colour gains (bloom keys on the brightest channel, and muted
 * green's peak channel is low), plus a warm-white C9.
 */
const RED = new THREE.Color(0xd8493a).multiplyScalar(1.9);
const GREEN = new THREE.Color(0x4f9a4f).multiplyScalar(3.5);
const AMBER = new THREE.Color(0xf2c14e).multiplyScalar(1.9);
const BLUE = new THREE.Color(0x76a8dc).multiplyScalar(1.9);
const WARM_WHITE = new THREE.Color(0xffd9a0).multiplyScalar(1.7);
const PALETTES: Record<BulbPalette, readonly THREE.Color[]> = {
  classic: [RED, GREEN, AMBER, BLUE, WARM_WHITE],
  warm: [WARM_WHITE],
  candy: [RED, WARM_WHITE],
  red: [RED],
};
/** Twinkle modes (aBulb.z): gentle per-bulb shimmer, marquee chase, slow glow (wreath lights). */
const MODE_TWINKLE = 0;
const MODE_CHASE = 1;
const MODE_GLOW = 2;

/** Mini lights round a lit wreath: count, ring radius (× wreath radius) and bulb radius (m). */
const WREATH_LIGHT_COUNT = 10;
const WREATH_LIGHT_RING = 1.08;
const WREATH_LIGHT_SIZE = 0.055;
/** Mini lights sit this far proud of the wreath plane (× radius), on the sprigs. */
const WREATH_LIGHT_DEPTH = 0.3;

/** Wire colour and chunking: wires draw within this distance (m, × viewScale) of their chunk. */
const WIRE_COLOR = 0x15110e;
const WIRE_SEGMENTS_PER_SPAN = 6;
const CHUNK_SIZE = 250;
const WIRE_VIEW_DISTANCE = 140;

/**
 * Wreath LOD: the near model within WREATH_NEAR_RADIUS (at most
 * WREATH_NEAR_MAX of them, nearest first), the proxy out to
 * WREATH_FAR_RADIUS (× viewScale); none beyond (a 1 m wreath is ~6 px there).
 */
const WREATH_NEAR_RADIUS = 38;
const WREATH_NEAR_MAX = 16;
const WREATH_FAR_RADIUS = 150;
const WREATH_FAR_MAX = 320;
/** Wreath lookup grid cell (m) and the sleigh travel (m) that triggers a LOD refill. */
const WREATH_CELL = 50;
const WREATH_REFRESH_DISTANCE = 3;

/** Wreath self-illumination (× its vertex colour): see createWreathMaterial. */
const WREATH_LIFT = 0.35;

/** Placement and draw statistics (for QA and the budget probe). */
export interface BuildingLightsStats {
  strands: number;
  bulbs: number;
  wreaths: number;
  decoratedBuildings: number;
  wireChunks: number;
}

/** A chunk of wires, shown when the sleigh is near. */
interface WireChunk {
  lines: THREE.LineSegments;
  minX: number;
  minZ: number;
}

/** See the module comment. */
export class BuildingLights {
  /** Everything this module draws; add it to the scene. */
  readonly group = new THREE.Group();
  readonly stats: BuildingLightsStats;
  /** The red-bulb HUMBUG signs (their buildings carry no other lights). */
  readonly humbugSigns: readonly HumbugSign[];
  private readonly time = { value: 0 };
  private readonly bulbMaterial: THREE.ShaderMaterial;
  private readonly bulbs: THREE.Points;
  private readonly wireMaterial: THREE.LineBasicMaterial;
  private readonly wireChunks: WireChunk[] = [];
  private readonly wreaths: WreathSpot[];
  private readonly wreathGrid = new Map<number, number[]>();
  private readonly wreathMaterial: THREE.MeshToonMaterial;
  private readonly wreathNear: THREE.InstancedMesh;
  private readonly wreathFar: THREE.InstancedMesh;
  private readonly lastRefresh = new THREE.Vector2(Infinity, Infinity);
  private readonly viewScale: number;

  /**
   * @param map - The processed OSM slice.
   * @param viewScale - Detail/view-distance scale (mobile passes < 1).
   * @param houseSites - Houses drawn as cottages (they bring their own lights): left alone.
   * @param clinics - Academy Optical clinics: no bulb string runs across their fascia signs.
   */
  constructor(map: GameMap, viewScale: number, houseSites: readonly HouseSite[], clinics: readonly OpticalClinic[] = []) {
    this.viewScale = viewScale;
    this.group.name = 'BuildingLights';
    const skip = landmarkSuppressedBuildings(map);
    for (const site of houseSites) if (site.buildingIndex >= 0) skip.add(site.buildingIndex);
    for (const clinic of clinics) skip.add(clinic.building);
    this.humbugSigns = planHumbugSigns(map, skip);
    for (const clinic of clinics) skip.delete(clinic.building);
    // A sign building carries only its sign, so the word reads cleanly.
    for (const sign of this.humbugSigns) skip.add(sign.building);
    const plan = planBuildingLights(map, { skip });
    plan.strands = plan.strands.filter((strand) => strand.anchors.every(([x, y, z]) => !nearClinicFascia(x, y, z, clinics)));
    for (const sign of this.humbugSigns) plan.strands.push(...sign.strands);
    this.wreaths = plan.wreaths;

    const pitchScale = viewScale < 1 ? MOBILE_PITCH_SCALE : 1;
    this.bulbMaterial = createBulbMaterial(this.time, BULB_VIEW_DISTANCE * viewScale);
    const bulbGeometry = buildBulbGeometry(plan.strands, plan.wreaths, pitchScale);
    this.bulbs = new THREE.Points(bulbGeometry, this.bulbMaterial);
    this.bulbs.name = 'BuildingBulbs';
    // Map-wide cloud: the vertex shader does the distance culling.
    this.bulbs.frustumCulled = false;
    this.bulbs.renderOrder = 2;
    this.bulbs.onBeforeRender = (renderer, _scene, camera) => this.updatePixelScale(renderer, camera);
    this.group.add(this.bulbs);

    this.wireMaterial = new THREE.LineBasicMaterial({ color: WIRE_COLOR });
    this.buildWires(plan.strands);

    for (const [index, wreath] of this.wreaths.entries()) {
      const key = cellKey(Math.floor(wreath.x / WREATH_CELL), Math.floor(wreath.z / WREATH_CELL));
      const list = this.wreathGrid.get(key);
      if (list) list.push(index);
      else this.wreathGrid.set(key, [index]);
    }
    this.wreathMaterial = createWreathMaterial();
    this.wreathNear = new THREE.InstancedMesh(createWreathGeometry(), this.wreathMaterial, Math.max(1, Math.round(WREATH_NEAR_MAX * viewScale)));
    this.wreathFar = new THREE.InstancedMesh(createWreathFarGeometry(), this.wreathMaterial, Math.max(1, Math.round(WREATH_FAR_MAX * viewScale)));
    for (const mesh of [this.wreathNear, this.wreathFar]) {
      mesh.count = 0;
      // Refilled around the sleigh, so the bounds would always be stale.
      mesh.frustumCulled = false;
      mesh.receiveShadow = true;
      this.group.add(mesh);
    }
    this.wreathNear.name = 'BuildingWreaths';
    this.wreathFar.name = 'BuildingWreathsFar';

    this.stats = {
      strands: plan.strands.length,
      bulbs: bulbGeometry.getAttribute('position').count,
      wreaths: plan.wreaths.length,
      decoratedBuildings: plan.decoratedBuildings,
      wireChunks: this.wireChunks.length,
    };
  }

  /**
   * Advances the twinkle clock, shows the wire chunks near the sleigh and
   * refills the wreath LODs when it has moved far enough.
   *
   * @param position - Sleigh position (world).
   * @param delta - Animation step (s); 0 freezes the lights (reduced motion).
   */
  update(position: THREE.Vector3, delta = 0): void {
    this.time.value += delta;
    if (Math.hypot(position.x - this.lastRefresh.x, position.z - this.lastRefresh.y) < WREATH_REFRESH_DISTANCE) return;
    this.lastRefresh.set(position.x, position.z);
    const wireView = WIRE_VIEW_DISTANCE * this.viewScale;
    for (const chunk of this.wireChunks) {
      const ox = Math.max(chunk.minX - position.x, 0, position.x - (chunk.minX + CHUNK_SIZE));
      const oz = Math.max(chunk.minZ - position.z, 0, position.z - (chunk.minZ + CHUNK_SIZE));
      chunk.lines.visible = Math.hypot(ox, oz) < wireView;
    }
    this.refillWreaths(position);
  }

  dispose(): void {
    this.bulbs.geometry.dispose();
    this.bulbMaterial.dispose();
    for (const chunk of this.wireChunks) chunk.lines.geometry.dispose();
    this.wireMaterial.dispose();
    this.wreathNear.geometry.dispose();
    this.wreathFar.geometry.dispose();
    this.wreathNear.dispose();
    this.wreathFar.dispose();
    this.wreathMaterial.dispose();
    this.group.clear();
  }

  /** Point sprites are sized in pixels: pixels per metre at unit depth for the target being drawn. */
  private updatePixelScale(renderer: THREE.WebGLRenderer, camera: THREE.Camera): void {
    if (!(camera instanceof THREE.PerspectiveCamera)) return;
    const target = renderer.getRenderTarget();
    const height = target ? target.height : renderer.getDrawingBufferSize(scratchSize).y;
    this.bulbMaterial.uniforms.uPixelsPerMetre.value = height / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
  }

  /** Wires: one LineSegments per chunk, a few straight pieces per scallop. */
  private buildWires(strands: readonly LightStrand[]): void {
    const byChunk = new Map<number, { ix: number; iz: number; positions: number[] }>();
    const point: [number, number, number] = [0, 0, 0];
    for (const strand of strands) {
      const ix = Math.floor(strand.anchors[0][0] / CHUNK_SIZE);
      const iz = Math.floor(strand.anchors[0][2] / CHUNK_SIZE);
      const key = cellKey(ix, iz);
      let chunk = byChunk.get(key);
      if (!chunk) {
        chunk = { ix, iz, positions: [] };
        byChunk.set(key, chunk);
      }
      for (let span = 0; span < strand.sags.length; span++) {
        strandPoint(strand, span, 0, point);
        for (let k = 1; k <= WIRE_SEGMENTS_PER_SPAN; k++) {
          chunk.positions.push(point[0], point[1], point[2]);
          strandPoint(strand, span, k / WIRE_SEGMENTS_PER_SPAN, point);
          chunk.positions.push(point[0], point[1], point[2]);
        }
      }
    }
    for (const { ix, iz, positions } of byChunk.values()) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geometry.computeBoundingSphere();
      const lines = new THREE.LineSegments(geometry, this.wireMaterial);
      lines.name = 'BuildingLightWires';
      lines.visible = false;
      this.group.add(lines);
      this.wireChunks.push({ lines, minX: ix * CHUNK_SIZE, minZ: iz * CHUNK_SIZE });
    }
  }

  /** Fills the near / far wreath instances with the wreaths around `position`. */
  private refillWreaths(position: THREE.Vector3): void {
    // Mobile keeps most of the near radius: close wreaths are the ones you actually look at.
    const nearRadius = WREATH_NEAR_RADIUS * Math.max(this.viewScale, 0.75);
    const farRadius = WREATH_FAR_RADIUS * this.viewScale;
    const cells = Math.ceil(farRadius / WREATH_CELL);
    const cx = Math.floor(position.x / WREATH_CELL);
    const cz = Math.floor(position.z / WREATH_CELL);
    const inRange: { index: number; distance: number }[] = [];
    for (let ix = cx - cells; ix <= cx + cells; ix++) {
      for (let iz = cz - cells; iz <= cz + cells; iz++) {
        const list = this.wreathGrid.get(cellKey(ix, iz));
        if (!list) continue;
        for (const index of list) {
          const wreath = this.wreaths[index];
          const distance = Math.hypot(wreath.x - position.x, wreath.y - position.y, wreath.z - position.z);
          if (distance < farRadius) inRange.push({ index, distance });
        }
      }
    }
    // Nearest first: the near model goes to the closest (up to its cap), the
    // proxy to the rest, and any overflow past the proxy cap is the farthest.
    inRange.sort((a, b) => a.distance - b.distance);
    let nearCount = 0;
    while (nearCount < inRange.length && nearCount < this.wreathNear.instanceMatrix.count && inRange[nearCount].distance < nearRadius) {
      this.wreathNear.setMatrixAt(nearCount, wreathMatrix(this.wreaths[inRange[nearCount].index], scratchMatrix));
      nearCount++;
    }
    const farCount = Math.min(inRange.length - nearCount, this.wreathFar.instanceMatrix.count);
    for (let slot = 0; slot < farCount; slot++) {
      this.wreathFar.setMatrixAt(slot, wreathMatrix(this.wreaths[inRange[nearCount + slot].index], scratchMatrix));
    }
    this.wreathNear.count = nearCount;
    this.wreathFar.count = farCount;
    this.wreathNear.instanceMatrix.needsUpdate = true;
    this.wreathFar.instanceMatrix.needsUpdate = true;
  }
}

/**
 * Wreath material: cel-shaded vertex colours plus a faint self-lift. At deep
 * night a fir wreath on a dark wall is lit only by the hemisphere fill and
 * would read as a black ring; the lift stands in for the warm spill of the
 * windows and lamps around it (the bow and berries stay well under bloom).
 */
function createWreathMaterial(): THREE.MeshToonMaterial {
  const material = new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: getToonGradient(), side: THREE.DoubleSide });
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <emissivemap_fragment>',
      `#include <emissivemap_fragment>\n  totalEmissiveRadiance += vColor.rgb * ${WREATH_LIFT.toFixed(3)};`,
    );
  };
  material.customProgramCacheKey = () => 'building-wreath-v1';
  return material;
}

const scratchSize = new THREE.Vector2();
const scratchMatrix = new THREE.Matrix4();
const scratchEuler = new THREE.Euler(0, 0, 0, 'YXZ');
const scratchQuaternion = new THREE.Quaternion();
const scratchPosition = new THREE.Vector3();
const scratchScale = new THREE.Vector3();

/** Instance matrix of a wreath: facing out of its wall, rolled a touch, scaled to its radius. */
function wreathMatrix(wreath: WreathSpot, out: THREE.Matrix4): THREE.Matrix4 {
  scratchQuaternion.setFromEuler(scratchEuler.set(0, wreath.yaw, wreath.roll));
  return out.compose(scratchPosition.set(wreath.x, wreath.y, wreath.z), scratchQuaternion, scratchScale.setScalar(wreath.radius));
}

/**
 * Packs every bulb of every strand (plus the wreath mini lights) into one
 * point cloud: `position`, `color` (linear HDR) and `aBulb` = (radius m,
 * twinkle phase 0..1, mode, tip-up flag).
 */
function buildBulbGeometry(strands: readonly LightStrand[], wreaths: readonly WreathSpot[], pitchScale: number): THREE.BufferGeometry {
  const positions: number[] = [];
  const colors: number[] = [];
  const bulbs: number[] = [];
  const point: [number, number, number] = [0, 0, 0];
  let serial = 0;
  for (const strand of strands) {
    const palette = PALETTES[strand.palette];
    const hang = strand.size * BULB_HANG * (strand.tipUp ? 1 : -1);
    const mode = strand.chase ? MODE_CHASE : MODE_TWINKLE;
    let n = strand.phase;
    strandBulbParams(strand, pitchScale).forEach((ts, span) => {
      for (const t of ts) {
        strandPoint(strand, span, t, point);
        positions.push(point[0], point[1] + hang, point[2]);
        const color = palette[n % palette.length];
        colors.push(color.r, color.g, color.b);
        // Chase runs in thirds along the string; twinkle phases are scrambled per bulb.
        const phase = strand.chase ? (n % 3) / 3 : fract(serial * 0.618034);
        bulbs.push(strand.size, phase, mode, strand.tipUp ? 1 : 0);
        n++;
        serial++;
      }
    });
  }
  for (const wreath of wreaths) {
    if (!wreath.lit) continue;
    const sin = Math.sin(wreath.yaw);
    const cos = Math.cos(wreath.yaw);
    for (let i = 0; i < WREATH_LIGHT_COUNT; i++) {
      const angle = (i / WREATH_LIGHT_COUNT) * Math.PI * 2 + wreath.roll;
      // Skip the two lights that would sit on the bow (top of the ring).
      if (Math.sin(angle) > 0.9) continue;
      const along = Math.cos(angle) * wreath.radius * WREATH_LIGHT_RING;
      const up = Math.sin(angle) * wreath.radius * WREATH_LIGHT_RING;
      const out = wreath.radius * WREATH_LIGHT_DEPTH;
      // Wreath local +x is (cos yaw, 0, -sin yaw); +z is (sin yaw, 0, cos yaw).
      positions.push(wreath.x + along * cos + out * sin, wreath.y + up, wreath.z - along * sin + out * cos);
      colors.push(WARM_WHITE.r, WARM_WHITE.g, WARM_WHITE.b);
      bulbs.push(WREATH_LIGHT_SIZE, fract(serial * 0.618034), MODE_GLOW, 0);
      serial++;
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setAttribute('aBulb', new THREE.Float32BufferAttribute(bulbs, 4));
  return geometry;
}

/** Fractional part (GLSL `fract`). */
function fract(x: number): number {
  return x - Math.floor(x);
}

/**
 * The bulb sprite material: sized in metres, twinkling, fogged, culled by
 * distance; draws a C9 bulb (opaque) inside its halo (additive) with
 * premultiplied-alpha blending.
 */
function createBulbMaterial(time: { value: number }, viewDistance: number): THREE.ShaderMaterial {
  const material = new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.merge([
      THREE.UniformsLib.fog,
      {
        uPixelsPerMetre: { value: 600 },
        uViewDistance: { value: viewDistance },
        uMinPixels: { value: BULB_MIN_PIXELS },
        uMaxPixels: { value: BULB_MAX_PIXELS },
        uHaloScale: { value: HALO_SCALE },
        uHaloStrength: { value: HALO_STRENGTH },
        uHaloFade: { value: new THREE.Vector4(HALO_NEAR_HIDE, HALO_NEAR_SHOW, HALO_FADE_NEAR, HALO_FADE_FAR) },
        uSpritePull: { value: SPRITE_PULL },
      },
    ]),
    vertexShader: /* glsl */ `
      uniform float uTime;
      uniform float uPixelsPerMetre;
      uniform float uViewDistance;
      uniform float uMinPixels;
      uniform float uMaxPixels;
      uniform float uHaloScale;
      uniform float uHaloStrength;
      uniform vec4 uHaloFade;
      uniform float uSpritePull;
      uniform float fogNear;
      uniform float fogFar;
      attribute vec3 color;
      attribute vec4 aBulb;
      varying vec3 vColor;
      varying float vCoreFrac;   // bulb diameter / sprite diameter
      varying float vCorePixels; // bulb diameter on screen (px)
      varying float vHalo;       // halo strength after distance fades
      varying float vTipUp;
      varying float vFog;
      ${EDGE_HAZE_GLSL}
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        float depth = -mv.z;
        if (depth > uViewDistance || depth < 0.2) {
          // Off-screen and zero-sized: rasterises nothing.
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          gl_PointSize = 0.0;
          return;
        }
        float corePx = 2.0 * aBulb.x * uPixelsPerMetre / depth;
        float shownPx = clamp(corePx, uMinPixels, uMaxPixels);
        // A bulb drawn larger than it is (far, clamped up) dims to keep its energy.
        float energy = min(1.0, corePx / shownPx);
        energy = mix(energy * energy, 1.0, 0.35);

        float phase = aBulb.y;
        float glow = 1.0;
        if (aBulb.z < 0.5) {
          // Gentle shimmer: each bulb on its own slow sine (0.78..1).
          glow = 0.89 + 0.11 * sin(uTime * (1.1 + phase * 1.6) + phase * 37.0);
        } else if (aBulb.z < 1.5) {
          // Marquee chase in thirds, soft-edged so it reads as a ripple.
          float t = fract(phase - uTime * 0.8);
          glow = mix(0.42, 1.0, smoothstep(0.0, 0.08, t) * (1.0 - smoothstep(0.3, 0.38, t)));
        } else {
          glow = 0.9 + 0.1 * sin(uTime * 0.7 + phase * 23.0);
        }
        vColor = color * glow * energy;
        vHalo = uHaloStrength * smoothstep(uHaloFade.x, uHaloFade.y, depth) * (1.0 - smoothstep(uHaloFade.z, uHaloFade.w, depth));
        float spritePx = shownPx * mix(1.0, uHaloScale, step(0.001, vHalo));
        gl_PointSize = spritePx;
        vCoreFrac = shownPx / spritePx;
        vCorePixels = shownPx;
        vTipUp = aBulb.w;
        vFog = max(smoothstep(fogNear, fogFar, depth), edgeHaze((modelMatrix * vec4(position, 1.0)).xz));
        // A sprite has one depth: on a wall seen at an angle the brick beside
        // the bulb is nearer than the bulb and would cut the halo off with a
        // hard edge. Sliding the sprite toward the eye (same screen spot)
        // keeps the glow on the wall it lights.
        mv.xyz += normalize(-mv.xyz) * min(uSpritePull, depth * 0.5);
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 fogColor;
      varying vec3 vColor;
      varying float vCoreFrac;
      varying float vCorePixels;
      varying float vHalo;
      varying float vTipUp;
      varying float vFog;

      // iq's uneven capsule: circle r1 at the origin, r2 at (0, h).
      float sdUnevenCapsule(vec2 p, float r1, float r2, float h) {
        p.x = abs(p.x);
        float b = (r1 - r2) / h;
        float a = sqrt(1.0 - b * b);
        float k = dot(p, vec2(-b, a));
        if (k < 0.0) return length(p) - r1;
        if (k > a * h) return length(p - vec2(0.0, h)) - r2;
        return dot(p, vec2(a, b)) - r1;
      }
      float sdBox(vec2 p, vec2 h) {
        vec2 q = abs(p) - h;
        return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
      }

      void main() {
        // Sprite space: centre 0, y up, radius 1 at the sprite edge.
        vec2 s = (gl_PointCoord - 0.5) * 2.0;
        s.y = -s.y;
        // Bulb space: the bulb spans -1..1 vertically.
        vec2 q = s / vCoreFrac;
        if (vTipUp < 0.5) q.y = -q.y;
        float aa = 2.4 / max(vCorePixels, 1.0);

        // C9 silhouette: socket at the bottom, round shoulder, tapering to a
        // soft point (tip up for clip-on bulbs, down for hanging ones).
        float glass = sdUnevenCapsule(q - vec2(0.0, -0.3), 0.42, 0.1, 1.08);
        float socket = sdBox(q - vec2(0.0, -0.8), vec2(0.22, 0.17));
        // Below ~5 px the shape is a dot: draw a round disc instead.
        float detail = smoothstep(4.0, 9.0, vCorePixels);
        float disc = length(q) - 0.72;
        glass = mix(disc, glass, detail);
        socket = mix(1.0, socket, detail);
        float glassA = 1.0 - smoothstep(-aa, aa, glass);
        float socketA = 1.0 - smoothstep(-aa, aa, socket);
        float coverage = max(glassA, socketA);

        // Glass: hot filament core, cartoon highlight, inked rim up close.
        float hot = 1.0 - smoothstep(0.0, 0.55, length(q - vec2(0.0, -0.18)));
        vec3 glassCol = vColor * (0.8 + 0.55 * hot) + vec3(0.35) * hot * hot * max(vColor.r, max(vColor.g, vColor.b));
        float spec = 1.0 - smoothstep(0.06, 0.13, length(q - vec2(-0.15, 0.22)));
        glassCol += vec3(0.9, 0.85, 0.8) * spec * detail;
        float rim = smoothstep(-0.16, -0.07, glass) * smoothstep(10.0, 20.0, vCorePixels);
        glassCol = mix(glassCol, vec3(0.02, 0.016, 0.012), rim * 0.85);
        vec3 socketCol = mix(vec3(0.05, 0.09, 0.05), vec3(0.012, 0.01, 0.008), smoothstep(-0.07, 0.0, socket));
        vec3 core = mix(socketCol, glassCol, glassA);
        core = mix(core, fogColor, vFog);

        // Halo: soft additive glow round the bulb (StreetDressing's falloff).
        float d = length(s);
        vec3 halo = vColor * vHalo * pow(max(1.0 - d, 0.0), 1.7) * (1.0 - vFog);
        vec3 rgb = core * coverage + halo * (1.0 - coverage);
        if (coverage < 0.002 && dot(halo, vec3(1.0)) < 0.002) discard;
        gl_FragColor = vec4(rgb, coverage);
      }
    `,
    transparent: true,
    depthWrite: false,
    fog: true,
    // Premultiplied: opaque glass replaces the pixel, the halo (alpha 0) adds to it.
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor,
    blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
  });
  // Shared by reference (UniformsUtils.merge clones), so update() drives it.
  material.uniforms.uTime = time;
  return material;
}
