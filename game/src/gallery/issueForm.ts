/**
 * Turns the body of an "Add my city" issue (the no-git path in
 * docs/GALLERY.md, Option B) into a gallery entry.
 *
 * GitHub renders an issue form's answers as markdown: one `### <label>`
 * heading per question, the answer underneath, and `_No response_` for an
 * empty optional answer. People can also edit that markdown by hand after
 * submitting, so nothing here assumes the body is well formed.
 *
 * This module only parses. Whether the entry is acceptable is decided by
 * `validateCity` from cities.ts, the same gate CI runs on cities.json, so the
 * bot and a hand-written pull request can never disagree about the rules. The
 * only checks added here are about the issue itself: is there a screenshot,
 * and was it uploaded to GitHub rather than linked from elsewhere.
 *
 * Pure (no file system, no network) so it can be unit tested and then reused
 * by the workflow script (scripts/gallery/issue-to-pr.mjs), which runs this
 * file directly through Node's TypeScript type stripping. That is why the
 * import below names `cities.ts` with its extension.
 */
import { validateCity, type GalleryCity } from './cities.ts';

/**
 * The form's question labels, exactly as in
 * .github/ISSUE_TEMPLATE/add-your-city.yml. They are the parse keys, so a unit
 * test fails if the form and this table drift apart.
 */
export const FORM_LABELS = {
  city: 'City',
  region: 'Province/state and country',
  madeBy: 'Credit me as',
  playUrl: 'Link to play your game',
  repoUrl: 'Link to your fork',
  lookFor: 'Things locals will spot',
  screenshot: 'Screenshot',
} as const;

/** What GitHub writes under a heading whose answer was left empty. */
const NO_RESPONSE = '_No response_';

/** Where GitHub stores files dragged into an issue: the only screenshots accepted. */
const SCREENSHOT_HOSTS: ReadonlyArray<{ host: string; pathPrefix: string }> = [
  { host: 'github.com', pathPrefix: '/user-attachments/' },
  { host: 'user-images.githubusercontent.com', pathPrefix: '/' },
];

/**
 * Letters that Unicode does not split into "base letter + accent", so the
 * accent-stripping step alone would drop them (Łódź would become "odz").
 */
const UNDECOMPOSABLE: Readonly<Record<string, string>> = {
  ł: 'l',
  ø: 'o',
  đ: 'd',
  ħ: 'h',
  ı: 'i',
  æ: 'ae',
  œ: 'oe',
  ß: 'ss',
  þ: 'th',
};

/** Used when a city name has no Latin letters or digits to build a slug from. */
const FALLBACK_SLUG = 'city';

/** Everything the bot needs from one issue. */
export interface IssueSubmission {
  /**
   * The gallery entry built from the answers. Always filled in, even when
   * there are problems, so callers can show what was understood.
   */
  entry: GalleryCity;
  /** The uploaded screenshot to download, or null if none was usable. */
  screenshotUrl: string | null;
  /** Plain-language problems for the submitter; empty when ready to add. */
  problems: string[];
}

/**
 * Splits an issue-form body into answers keyed by heading. The first heading
 * with a given label wins, so a stray `###` line typed inside an answer can't
 * replace a real answer that came before it.
 *
 * @param body - The raw issue body.
 * @returns Map from heading text to the trimmed answer ('' for `_No response_`).
 */
function splitSections(body: string): Map<string, string> {
  const sections = new Map<string, string>();
  let label: string | null = null;
  let lines: string[] = [];
  const flush = (): void => {
    if (label !== null && !sections.has(label)) {
      const answer = lines.join('\n').trim();
      sections.set(label, answer === NO_RESPONSE ? '' : answer);
    }
  };
  for (const line of body.replace(/\r\n?/g, '\n').split('\n')) {
    const heading = /^###\s+(.+?)\s*$/.exec(line);
    if (heading) {
      flush();
      label = heading[1];
      lines = [];
    } else {
      lines.push(line);
    }
  }
  flush();
  return sections;
}

/**
 * Collapses an answer onto one line. Single-line form inputs can still gain
 * line breaks when the issue is edited by hand, and a city name with a newline
 * in it would break the card and the pull request title.
 *
 * @param text - A raw answer.
 * @returns The answer with every run of whitespace replaced by one space.
 */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Reads the "things locals will spot" answer: one item per non-empty line.
 * People often type these as a markdown list, so bullets and numbering are
 * stripped rather than kept as part of the text.
 *
 * @param text - The raw textarea answer.
 * @returns The items, trimmed, in the order given.
 */
export function parseLookFor(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim().replace(/^(?:[-*+•]|\d+[.)])\s+/, '').trim())
    .filter((line) => line !== '');
}

/**
 * Builds a URL-safe slug from a city name: accents stripped, lowercase, runs
 * of other characters turned into single hyphens. Apostrophes are dropped
 * rather than hyphenated so "St. John's" becomes "st-johns", not "st-john-s".
 *
 * @param city - The city as the submitter wrote it.
 * @returns The slug, or '' if nothing usable was left.
 */
export function slugify(city: string): string {
  return city
    .toLowerCase()
    .replace(/[łøđħıæœßþ]/g, (ch) => UNDECOMPOSABLE[ch])
    .normalize('NFKD')
    // Combining diacritical marks, left over from NFKD splitting "é" into "e" + "´".
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Makes a slug unique against the gallery by adding `-2`, `-3`, … so a second
 * card for the same city never overwrites the first one's thumbnail.
 *
 * @param base - The slug from `slugify`.
 * @param taken - Slugs already in cities.json.
 * @returns `base` itself if free, otherwise the first free numbered variant.
 */
export function uniqueSlug(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

/**
 * Finds the first image in an answer. GitHub inserts a dragged-in file as an
 * HTML `<img>` tag today and as markdown `![](…)` in older issues, and people
 * may paste either, so both are recognised and whichever comes first wins.
 *
 * @param text - The screenshot answer.
 * @returns The image's URL as written, or null if there is no image.
 */
export function findImageUrl(text: string): string | null {
  const markdown = /!\[[^\]]*\]\(\s*<?([^\s)>]+)>?(?:\s+["'][^)]*["'])?\s*\)/.exec(text);
  const html = /<img\b[^>]*?\ssrc\s*=\s*(["'])(.*?)\1/i.exec(text);
  const candidates = [
    markdown && { at: markdown.index, url: markdown[1] },
    html && { at: html.index, url: html[2] },
  ].filter((c): c is { at: number; url: string } => c !== null);
  if (candidates.length === 0) return null;
  return candidates.reduce((a, b) => (b.at < a.at ? b : a)).url.trim();
}

/**
 * True when a URL points at a file uploaded to GitHub through an issue. The
 * workflow downloads this URL with a write token in the job, so it must never
 * be pointed at an arbitrary server. The check parses the URL instead of
 * comparing prefixes so tricks like `https://github.com/user-attachments@evil.example/`
 * or `/user-attachments/../` are judged by where they really lead.
 *
 * @param url - The candidate screenshot URL.
 * @returns Whether it is an https GitHub upload URL.
 */
export function isAllowedScreenshotUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return false;
  return SCREENSHOT_HOSTS.some(
    ({ host, pathPrefix }) => parsed.hostname === host && parsed.pathname.startsWith(pathPrefix) && parsed.pathname !== pathPrefix,
  );
}

/** Entry fields as the submitter knows them: the form's own question labels. */
const FIELD_LABELS: Readonly<Record<string, string>> = {
  ...FORM_LABELS,
  // The slug is made from the city name, so a slug problem is a city problem.
  slug: FORM_LABELS.city,
  image: FORM_LABELS.screenshot,
};

/**
 * Rewords a `validateCity` message for someone who filled in the form and has
 * never seen cities.json: `"lookFor[3]" must be …` becomes
 * `**Things locals will spot** (item 4) must be …`. Only the field name
 * changes, so the rule itself is still stated by the validator alone.
 *
 * @param message - One problem from `validateCity`.
 * @returns The same problem in terms of the form.
 */
function inFormTerms(message: string): string {
  return message.replace(/"(\w+)(?:\[(\d+)\])?"/, (whole, key: string, index?: string) => {
    const label = FIELD_LABELS[key];
    if (!label) return whole;
    return `**${label}**${index === undefined ? '' : ` (item ${Number(index) + 1})`}`;
  });
}

/**
 * Parses an "Add my city" issue body into a gallery entry, the screenshot to
 * fetch, and every problem found, all at once, so the submitter can fix
 * everything in a single edit.
 *
 * @param body - The issue body as GitHub stores it (null for an empty issue).
 * @param existingSlugs - Slugs already in cities.json, to keep the new one unique.
 * @returns The entry, the screenshot URL and plain-language problems.
 */
export function parseIssueForm(body: string | null, existingSlugs: Iterable<string>): IssueSubmission {
  const sections = splitSections(body ?? '');
  const answer = (label: string): string => sections.get(label) ?? '';

  const city = oneLine(answer(FORM_LABELS.city));
  const slug = uniqueSlug(slugify(city) || FALLBACK_SLUG, new Set(existingSlugs));
  const entry: GalleryCity = {
    slug,
    city,
    region: oneLine(answer(FORM_LABELS.region)),
    madeBy: oneLine(answer(FORM_LABELS.madeBy)),
    playUrl: oneLine(answer(FORM_LABELS.playUrl)),
    repoUrl: oneLine(answer(FORM_LABELS.repoUrl)),
    lookFor: parseLookFor(answer(FORM_LABELS.lookFor)),
    // The bot always converts the screenshot to JPEG, whatever was uploaded.
    image: `${slug}.jpg`,
  };

  const problems = validateCity(entry).map(inFormTerms);

  const imageUrl = findImageUrl(answer(FORM_LABELS.screenshot));
  let screenshotUrl: string | null = null;
  if (imageUrl === null) {
    problems.push(`**${FORM_LABELS.screenshot}**: no image found. Drag a screenshot of your game into the Screenshot box.`);
  } else if (!isAllowedScreenshotUrl(imageUrl)) {
    problems.push(
      `**${FORM_LABELS.screenshot}**: the image has to be uploaded into the issue itself (drag the file into the Screenshot box). Links to images on other websites can't be used.`,
    );
  } else {
    screenshotUrl = imageUrl;
  }

  return { entry, screenshotUrl, problems };
}
