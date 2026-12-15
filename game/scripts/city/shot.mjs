#!/usr/bin/env node
// @ts-check
/**
 * `npm run shot`: a clean screenshot (no HUD) of one spot in a city pack, so
 * a person, or their coding agent, can look at what they just built.
 *
 *   npm run shot -- --city winnipeg --at "Union Bank Tower"
 *   npm run shot -- --city winnipeg --lat 49.8989 --lon -97.1396 --view aerial
 *   npm run shot -- --city halifax --spawn --out ~/Desktop/halifax.png
 *
 * Positions come from the engine's own layout (cityChecks.ts, through
 * Vite's module runner), so a landmark is framed exactly where the game
 * draws it. The game runs on a private Vite server (gameSession.mjs); the
 * QA hooks teleport the sleigh to the nearest street, let the world stream
 * in, then pause and place the camera (shotFraming.mjs) for the still.
 *
 * Landmark size comes from the drawn scene: three.js announces each Scene
 * it creates to `window.__THREE_DEVTOOLS__` (the hook its browser devtools
 * use), so the page can measure the landmark's mesh without any engine
 * hook. Unmeasured, the framing falls back to a house-sized guess.
 *
 * Prints the PNG's path; exits 1 if the shot couldn't be taken.
 */

import { mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { SHOT_USAGE, defaultShotPath, matchLandmark, parseShotArgs } from './cityTools.mjs';
import { GAME_DIR, importCityChecks, openCity, toolingHelp } from './gameSession.mjs';
import { planLandmarkShot, planPointShot, planSpawnShot } from './shotFraming.mjs';

/** @typedef {import('./shotFraming.mjs').ShotPlan} ShotPlan */
/** @typedef {import('./shotFraming.mjs').Box} Box */

/** Time for the world round the new spot to stream in (dressing, lights, shop windows) before the still. */
const STREAM_MS = 1500;
/** Paused frames to render after placing the camera, so the still isn't a half-updated frame. */
const SETTLE_MS = 500;
/** Hides the HUD, touch controls and every overlay (loading, pause, results), as capture-city.mjs does. */
const CLEAN_FRAME_CSS = '#hud, #touch-controls, .overlay { display: none !important; }';

/**
 * Collects every three.js Scene the page creates (runs in the page before the game loads).
 */
function watchScenes() {
  const scenes = /** @type {unknown[]} */ ([]);
  const hub = new EventTarget();
  hub.addEventListener('observe', (event) => {
    const detail = /** @type {CustomEvent} */ (event).detail;
    if (detail?.isScene) scenes.push(detail);
  });
  Object.assign(window, { __THREE_DEVTOOLS__: hub, __CITY_SHOT_SCENES__: scenes });
}

/**
 * Measures the world bounding box of a landmark as drawn (runs in the page).
 * Code landmarks are one mesh each, named `Landmark(<model>)`, with world
 * vertices; .glb landmarks are children of the `PackModels` group standing
 * at their spot. The nearest match to (x, z) wins when a model repeats.
 *
 * @param {{ model: string, x: number, z: number }} want - The landmark.
 * @returns {{ min: [number, number, number], max: [number, number, number] } | null} The box, or null.
 */
function measureLandmark({ model, x, z }) {
  /** @typedef {{ name: string, isMesh?: boolean, geometry?: any, matrixWorld: { elements: number[] }, children: any[], position: { x: number, z: number }, traverse: (fn: (o: any) => void) => void }} Obj */
  const scenes = /** @type {Obj[]} */ (/** @type {any} */ (window).__CITY_SHOT_SCENES__ ?? []);
  /** World box of everything with geometry under `root`. */
  const boxOf = (/** @type {Obj} */ root) => {
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    root.traverse((object) => {
      if (!object.isMesh || !object.geometry) return;
      if (!object.geometry.boundingBox) object.geometry.computeBoundingBox();
      const { min: lo, max: hi } = object.geometry.boundingBox;
      const e = object.matrixWorld.elements;
      for (const cx of [lo.x, hi.x]) for (const cy of [lo.y, hi.y]) for (const cz of [lo.z, hi.z]) {
        const p = [e[0] * cx + e[4] * cy + e[8] * cz + e[12], e[1] * cx + e[5] * cy + e[9] * cz + e[13], e[2] * cx + e[6] * cy + e[10] * cz + e[14]];
        for (let i = 0; i < 3; i++) {
          min[i] = Math.min(min[i], p[i]);
          max[i] = Math.max(max[i], p[i]);
        }
      }
    });
    return Number.isFinite(min[0]) ? { min, max } : null;
  };
  /** @type {{ box: { min: number[], max: number[] }, distance: number } | null} */
  let best = null;
  const consider = (/** @type {{ min: number[], max: number[] } | null} */ box) => {
    if (!box) return;
    const distance = Math.hypot((box.min[0] + box.max[0]) / 2 - x, (box.min[2] + box.max[2]) / 2 - z);
    if (!best || distance < best.distance) best = { box, distance };
  };
  for (const scene of scenes) {
    scene.traverse((object) => {
      if (object.name === `Landmark(${model})`) consider(boxOf(object));
      if (object.name === 'PackModels' && model.startsWith('glb:')) {
        for (const child of object.children) if (Math.hypot(child.position.x - x, child.position.z - z) < 1) consider(boxOf(child));
      }
    });
  }
  const found = /** @type {{ box: { min: number[], max: number[] } } | null} */ (best);
  return found ? /** @type {any} */ (found.box) : null;
}

/**
 * Runs the command.
 *
 * @param {string[]} argv - Arguments after `npm run shot --`.
 * @returns {Promise<number>} The exit code.
 */
async function main(argv) {
  const parsed = parseShotArgs(argv);
  if (!parsed.ok) {
    if (parsed.help) {
      console.log(SHOT_USAGE);
      return 0;
    }
    console.error(`${parsed.errors.join('\n')}\n\n${SHOT_USAGE}`);
    return 1;
  }
  const { slug, target, view } = parsed.options;

  // Resolve the pack exactly as the game will (extends merged, placements laid out).
  const { runStaticChecks, localPoint } = await importCityChecks();
  const checked = await runStaticChecks(join(GAME_DIR, 'public', 'cities'), slug);
  const city = checked.city;
  if (!city) {
    for (const item of checked.items.filter((entry) => entry.status === 'fail')) console.error(`❌ ${item.message}\n   Fix: ${item.fix}`);
    console.error(`\nThe pack can't be loaded, so there's nothing to photograph yet. Run npm run check-city -- ${slug} for the full list.`);
    return 1;
  }
  const { layout } = city;

  /** @type {(box: Box | null) => ShotPlan} */
  let plan;
  /** @type {{ model: string, x: number, z: number } | null} */
  let measure = null;
  let label = '';
  /** @type {import('./cityTools.mjs').ShotTarget} */
  let named = target;
  if (target.kind === 'landmark') {
    const match = matchLandmark(target.name, (city.pack.landmarks ?? []).map((landmark) => landmark.name));
    if (!match.ok) {
      console.error(match.message);
      return 1;
    }
    const placed = layout.landmarks.find((landmark) => landmark.name === match.name);
    if (!placed) {
      console.error(`"${match.name}" is in city.json, but the game skips it. Run npm run check-city -- ${slug} to see why.`);
      return 1;
    }
    named = { kind: 'landmark', name: match.name };
    label = `"${match.name}"`;
    measure = { model: placed.model, x: placed.x, z: placed.z };
    plan = (box) => planLandmarkShot({ x: placed.x, z: placed.z, yaw: placed.yaw, box, roads: layout.map.roads, view });
  } else if (target.kind === 'point') {
    const at = localPoint(layout.map, target);
    if (!at) {
      const { south, north, west, east } = layout.map.meta;
      console.error(`${target.lat}, ${target.lon} is outside ${city.pack.name}'s map (${south}..${north} N, ${west}..${east} E). Check it's latitude first.`);
      return 1;
    }
    label = `${target.lat}, ${target.lon}`;
    plan = () => planPointShot({ x: at[0], z: at[1], roads: layout.map.roads, view });
  } else {
    label = 'the spawn';
    plan = () => planSpawnShot({ spawn: layout.map.meta.spawn, heading: layout.map.meta.spawnHeading, view });
  }

  const outPath = resolve(GAME_DIR, parsed.options.out ?? defaultShotPath(slug, named));
  console.error(`Starting the game with ${slug} to photograph ${label} (${view} view)…`);
  /** @type {Awaited<ReturnType<typeof openCity>>} */
  let opened;
  try {
    opened = await openCity({ slug, initScript: watchScenes });
  } catch (error) {
    console.error(toolingHelp(error));
    return 1;
  }
  if (!opened.ok) {
    console.error(`The game didn't start: ${opened.failure.reason}\nRun npm run check-city -- ${slug} to see what's wrong.`);
    return 1;
  }
  const { page, messages, close } = opened.session;
  try {
    await page.addStyleTag({ content: CLEAN_FRAME_CSS });
    await page.evaluate(async () => {
      const hooks = window.__THREE_GAME_TEST_HOOKS__;
      if (!hooks) throw new Error('QA hooks missing');
      // Seeded, so two shots of the same spot match (route, snow, traffic).
      await hooks.seed(1);
      await hooks.setState('active-play');
      await hooks.hideDebugUi(true);
    });
    const box = measure ? await page.evaluate(measureLandmark, measure) : null;
    if (measure) {
      const size = box ? box.max.map((hi, i) => Math.round(hi - box.min[i])).join(' × ') : '';
      console.error(box ? `Framing it at ${size} m (width × height × depth, as drawn).` : 'Couldn\'t measure it in the scene; framing a house-sized spot.');
    }
    const { sleigh, camera } = plan(box);
    await page.evaluate(({ x, z, heading }) => window.__THREE_GAME_TELEPORT__?.(x, z, heading), sleigh);
    await page.waitForTimeout(STREAM_MS);
    await page.evaluate(async (still) => {
      await window.__THREE_GAME_TEST_HOOKS__?.setPausedForScreenshot(true);
      if (still) window.__THREE_GAME_CAMERA__?.(still.eye, still.target);
    }, camera);
    await page.waitForTimeout(SETTLE_MS);
    await mkdir(dirname(outPath), { recursive: true });
    await page.screenshot({ path: outPath });
  } finally {
    await close();
  }
  const errors = messages.filter((message) => message.level === 'error');
  if (errors.length > 0) console.error(`Note: the game logged ${errors.length} error(s); npm run check-city -- ${slug} lists them.`);
  const rel = relative(process.cwd(), outPath);
  console.log(rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : outPath);
  return 0;
}

process.exitCode = await main(process.argv.slice(2));
