import type { ModelRef } from './CityPack';
import type { LandmarkKit } from '../world/Landmarks';

/**
 * Resolves a pack's `ModelRef` strings (see CityPack.ts) to something the
 * engine can build, and holds the registry of code-built (Tier 3) landmarks.
 *
 * The four forms:
 * - `kit/<id>`: a prop from the shared prop kit (world/PropKit.ts `PROP_IDS`),
 *   drawn instanced by StreetDressing;
 * - `glb:<file>`: a .glb in the pack's `models/` folder (world/PackModels.ts);
 * - `winnipeg/<id>` and any other `<slug>/<id>`: a landmark built in code
 *   into the shared landmark kit (world/Landmarks.ts), registered here by
 *   the module in `game/src/cities/<slug>/` (cities/index.ts loads them all).
 *
 * Registration is by side effect at import time, so a city folder only has
 * to exist to be picked up; nothing in the engine lists the cities.
 */

/** A parsed {@link ModelRef}. */
export type ParsedModelRef =
  | { kind: 'kit'; id: string }
  | { kind: 'glb'; file: string }
  | { kind: 'code'; slug: string; id: string };

/** Lowercase words joined by single hyphens (pack slugs and model ids). */
const WORDS = '[a-z0-9]+(?:-[a-z0-9]+)*';
const CODE_OR_KIT_REF = new RegExp(`^(${WORDS})/(${WORDS})$`);
/** A bare .glb file name: no folders, so a ref can only point inside the pack's models/. */
const GLB_REF = /^glb:([A-Za-z0-9_][A-Za-z0-9._-]*\.glb)$/;

/**
 * Parses a model reference, or returns null when it matches none of the
 * four forms (the validator turns that into a readable problem).
 *
 * @param ref - The `model` string from city.json.
 * @returns The parsed reference, or null.
 */
export function parseModelRef(ref: string): ParsedModelRef | null {
  const glb = GLB_REF.exec(ref);
  if (glb) return { kind: 'glb', file: glb[1] };
  const named = CODE_OR_KIT_REF.exec(ref);
  if (!named) return null;
  return named[1] === 'kit' ? { kind: 'kit', id: named[2] } : { kind: 'code', slug: named[1], id: named[2] };
}

/**
 * Open land round a landmark dressed as a winter festival by StreetDressing
 * (Christmas market clusters, rinks, cottages, then scattered trees,
 * nutcrackers, snowmen, sacks, stars and igloos). Belongs to the model, so
 * any pack that places the landmark gets its grounds too.
 */
export interface FestiveGroundsSpec {
  /** Outer radius of the grounds (m). */
  radius: number;
  /** Keep clear of the model itself within this radius (m): it overhangs its lot. */
  core: number;
  /** How many market clusters, rinks and cottages to fit. */
  markets: number;
  rinks: number;
  homes: number;
  /** How many scatter props to fit. */
  fill: number;
}

/** One code-built landmark, as a city module registers it. */
export interface CodeLandmark {
  /** Human name (docs, debug tools; a pack's `name` is what the player sees). */
  name: string;
  /**
   * Draws the landmark into the shared kit, in its own model frame: origin
   * at the lot centre on the ground, +Z its front, metres. The engine places
   * and rotates the result (see world/Landmarks.ts `buildLandmarks`).
   */
  build(kit: LandmarkKit): void;
  /** Optional festival dressing round it (see {@link FestiveGroundsSpec}). */
  festiveGrounds?: FestiveGroundsSpec;
}

const registry = new Map<string, CodeLandmark>();

/**
 * Registers a city's code-built landmarks under `<slug>/<id>`. Call it from
 * `game/src/cities/<slug>/index.ts`; registering an id twice replaces it
 * (Vite hot reload re-runs the module).
 *
 * @param slug - The city folder's slug (e.g. `winnipeg`).
 * @param landmarks - Landmarks by id (lowercase words joined by hyphens).
 */
export function registerCodeLandmarks(slug: string, landmarks: Readonly<Record<string, CodeLandmark>>): void {
  for (const [id, landmark] of Object.entries(landmarks)) registry.set(`${slug}/${id}`, landmark);
}

/**
 * Looks up a registered code landmark.
 *
 * @param ref - A `code` reference from {@link parseModelRef}.
 * @returns The landmark, or undefined when nothing registered that id.
 */
export function codeLandmark(ref: { slug: string; id: string }): CodeLandmark | undefined {
  return registry.get(`${ref.slug}/${ref.id}`);
}

/**
 * Every registered code landmark id under one slug, in registration order
 * (docs and tests list the reusable library with this).
 *
 * @param slug - The city slug.
 * @returns `[id, landmark]` pairs.
 */
export function codeLandmarksOf(slug: string): [string, CodeLandmark][] {
  const prefix = `${slug}/`;
  return [...registry].filter(([key]) => key.startsWith(prefix)).map(([key, landmark]) => [key.slice(prefix.length), landmark]);
}
