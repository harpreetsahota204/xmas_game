/**
 * The city gallery's data contract: the shape of one entry in
 * `public/gallery/cities.json`, and the rules every entry must follow.
 *
 * The gallery lists forks of this game that someone rebuilt for their own
 * city. Entries come from community pull requests, so this module is the one
 * gate between that contributed JSON and the page that renders it:
 * - the unit test (cities.test.ts) runs `validateGallery` on every PR and
 *   before every Pages deploy, so a bad entry fails CI with a readable reason;
 * - the gallery page (main.ts) runs the same check at load time and drops any
 *   entry that fails, so one broken entry can never break the page.
 *
 * Validation is pure (no file system, no DOM) so both callers can share it.
 * The test adds the one check that needs the disk: the thumbnail file exists
 * and is small enough.
 */

/** One city in the gallery. Field names match the JSON exactly. */
export interface GalleryCity {
  /** Unique, URL-safe id; also the thumbnail's base name (e.g. `winnipeg`). */
  slug: string;
  /** City name as locals say it, e.g. "Winnipeg". */
  city: string;
  /** Province/state and country, e.g. "Manitoba, Canada". */
  region: string;
  /** How the maker wants to be credited: a name, family, or handle. */
  madeBy: string;
  /** Where the fork is playable (usually its GitHub Pages URL). */
  playUrl: string;
  /** The fork's source repository. */
  repoUrl: string;
  /** One to three local things a resident will spot in the game. */
  lookFor: string[];
  /** Thumbnail file name inside `public/gallery/` (16:9 .webp, .jpg or .png). */
  image: string;
  /** Marks the game this gallery grew from; only one entry may set it. */
  original?: boolean;
}

/** Limits shared by the validator, the docs and the issue form. */
export const GALLERY_LIMITS = {
  /** Display text is short so cards stay even in a grid. */
  shortText: 40,
  lookForItem: 60,
  lookForMax: 3,
  /** Thumbnails ship inside the Pages build for every visitor; keep them light. */
  imageMaxBytes: 300 * 1024,
} as const;

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const IMAGE_EXT = /\.(webp|jpe?g|png)$/i;

/**
 * True when `value` parses as an absolute https URL. Contributed links are
 * rendered as hrefs, so anything else (javascript:, data:, http:) is refused.
 *
 * @param value - Candidate URL string.
 * @returns Whether it is a well-formed https URL.
 */
export function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Checks one entry and lists everything wrong with it, so a contributor sees
 * all problems in one CI run instead of fixing them one at a time.
 *
 * @param entry - One parsed element of the cities array (shape unknown).
 * @returns Human-readable problems; empty when the entry is valid.
 */
export function validateCity(entry: unknown): string[] {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    return ['entry must be an object'];
  }
  const e = entry as Record<string, unknown>;
  const problems: string[] = [];
  const text = (key: string, max: number): void => {
    const v = e[key];
    if (typeof v !== 'string' || v.trim() === '') problems.push(`"${key}" is required`);
    else if (v.length > max) problems.push(`"${key}" must be at most ${max} characters`);
  };

  if (typeof e.slug !== 'string' || !SLUG.test(e.slug)) {
    problems.push('"slug" must be lowercase letters, digits and single hyphens (e.g. "st-johns")');
  }
  text('city', GALLERY_LIMITS.shortText);
  text('region', GALLERY_LIMITS.shortText);
  text('madeBy', GALLERY_LIMITS.shortText);
  if (!isHttpsUrl(e.playUrl)) problems.push('"playUrl" must be an https:// link');
  if (!isHttpsUrl(e.repoUrl)) problems.push('"repoUrl" must be an https:// link');

  const look = e.lookFor;
  if (!Array.isArray(look) || look.length === 0 || look.length > GALLERY_LIMITS.lookForMax) {
    problems.push(`"lookFor" must list 1 to ${GALLERY_LIMITS.lookForMax} things`);
  } else {
    look.forEach((item, i) => {
      if (typeof item !== 'string' || item.trim() === '') problems.push(`"lookFor[${i}]" must be text`);
      else if (item.length > GALLERY_LIMITS.lookForItem) {
        problems.push(`"lookFor[${i}]" must be at most ${GALLERY_LIMITS.lookForItem} characters`);
      }
    });
  }

  // The image must be a bare file name: no folders, so it can only ever point
  // inside public/gallery/.
  if (typeof e.image !== 'string' || e.image.includes('/') || e.image.includes('\\') || !IMAGE_EXT.test(e.image)) {
    problems.push('"image" must be a file name in public/gallery/ ending in .webp, .jpg or .png');
  }
  if (e.original !== undefined && typeof e.original !== 'boolean') {
    problems.push('"original" must be true or left out');
  }
  return problems;
}

/** Result of checking the whole gallery file. */
export interface GalleryCheck {
  /** Entries that passed, in file order (what the page renders). */
  cities: GalleryCity[];
  /** Problems prefixed with the entry they belong to. */
  problems: string[];
}

/**
 * Validates the parsed `cities.json`: each entry on its own, then the rules
 * that span entries (unique slugs, at most one original).
 *
 * @param data - The parsed JSON (shape unknown).
 * @returns The valid entries and every problem found.
 */
export function validateGallery(data: unknown): GalleryCheck {
  if (!Array.isArray(data)) return { cities: [], problems: ['cities.json must be a JSON array'] };
  const cities: GalleryCity[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  let originals = 0;

  data.forEach((entry, i) => {
    // Only trusted after validateCity passes; until then just used to label problems.
    const city = entry as GalleryCity;
    const label = `entry ${i + 1}${typeof city?.slug === 'string' ? ` (${city.slug})` : ''}`;
    const own = validateCity(entry);
    if (own.length === 0 && seen.has(city.slug)) own.push(`slug "${city.slug}" is already used`);
    if (own.length > 0) {
      problems.push(...own.map((p) => `${label}: ${p}`));
      return;
    }
    seen.add(city.slug);
    if (city.original) originals += 1;
    cities.push(city);
  });

  if (originals > 1) problems.push('only one entry may set "original": true');
  return { cities, problems };
}
