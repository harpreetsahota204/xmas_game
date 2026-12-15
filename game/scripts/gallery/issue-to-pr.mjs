/**
 * Step 1 of the gallery bot (.github/workflows/gallery-from-issue.yml): turns
 * the "Add my city" issue that triggered the workflow into the two files a
 * gallery pull request adds.
 *
 * - Reads the issue from the event file at GITHUB_EVENT_PATH. The issue body is
 *   untrusted text from anyone with a GitHub account, so it only ever reaches
 *   this script as data, never through a `${{ }}` expression in a shell line.
 * - Parses it with src/gallery/issueForm.ts (validated by the same
 *   `validateCity` CI runs), downloads the screenshot from GitHub's upload
 *   storage, and converts it to a 960×540 centre-cropped JPEG under the
 *   gallery's size limit with ImageMagick (installed by the workflow).
 * - Appends the entry to public/gallery/cities.json and writes
 *   public/gallery/<slug>.jpg.
 * - Leaves its result in RUNNER_TEMP for the later steps: gallery-bot.json
 *   (the entry, or the problems to show the submitter) and gallery-commit.txt.
 *
 * Exits 1 when the submission has problems, so the tests and push are skipped
 * and publish.mjs comments with the problems instead.
 *
 * Run from game/. Imports TypeScript directly, which needs Node 22.18+ (type
 * stripping on by default).
 *
 * Test-only: set GALLERY_SCREENSHOT_FILE to a local image path to skip the
 * download; everything after the download runs unchanged.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GALLERY_LIMITS } from '../../src/gallery/cities.ts';
import { parseIssueForm } from '../../src/gallery/issueForm.ts';

const GALLERY_DIR = fileURLToPath(new URL('../../public/gallery/', import.meta.url));
const CITIES_JSON = join(GALLERY_DIR, 'cities.json');

/** GitHub caps image uploads at 10 MB; anything bigger is not a real upload. */
const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;
/** GitHub upload URLs redirect once or twice to signed storage URLs. */
const MAX_REDIRECTS = 5;
const DOWNLOAD_TIMEOUT_MS = 30_000;

const THUMB_SIZE = '960x540';
/** Tried in order until the JPEG fits GALLERY_LIMITS.imageMaxBytes. */
const JPEG_QUALITIES = [85, 78, 70, 62, 54, 46, 38];

/**
 * Caps on what ImageMagick may allocate, so a small file that decodes to an
 * enormous image (a "decompression bomb") fails fast instead of exhausting the
 * runner. Sizes use the SI suffixes both ImageMagick 6 (Ubuntu's apt package)
 * and 7 accept.
 */
const MAGICK_LIMITS = [
  '-limit', 'memory', '256MB',
  '-limit', 'map', '512MB',
  '-limit', 'disk', '1GB',
  '-limit', 'width', '20000',
  '-limit', 'height', '20000',
];

/** A problem the submitter can fix by editing the issue (as opposed to a bug). */
class SubmissionProblem extends Error {}

/**
 * Reads a required environment variable, failing loudly when the script is
 * run outside the workflow without it.
 *
 * @param {string} name - Variable name.
 * @returns {string} Its value.
 */
function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/**
 * Downloads the screenshot, following redirects by hand so every hop can be
 * held to https, and stops reading as soon as the size cap is passed rather
 * than buffering whatever a server sends. No token is sent: uploads to a
 * public repo's issues are publicly readable.
 *
 * @param {string} url - An allowed GitHub upload URL (checked by the parser).
 * @returns {Promise<Buffer>} The file's bytes.
 */
async function download(url) {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const res = await fetch(current, {
      redirect: 'manual',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      headers: { 'user-agent': 'xmas-game-gallery-bot' },
    });
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel();
      const next = new URL(location, current);
      if (next.protocol !== 'https:') throw new SubmissionProblem(screenshotProblem("couldn't be downloaded safely"));
      current = next.href;
      continue;
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new SubmissionProblem(screenshotProblem(`couldn't be downloaded (GitHub answered ${res.status})`));
    }
    if (Number(res.headers.get('content-length')) > MAX_DOWNLOAD_BYTES) {
      await res.body.cancel();
      throw new SubmissionProblem(screenshotProblem('is over 10 MB'));
    }
    const chunks = [];
    let total = 0;
    // Leaving the loop by throwing cancels the stream, so an oversized body
    // stops downloading at the cap.
    for await (const chunk of res.body) {
      total += chunk.length;
      if (total > MAX_DOWNLOAD_BYTES) throw new SubmissionProblem(screenshotProblem('is over 10 MB'));
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  throw new SubmissionProblem(screenshotProblem("couldn't be downloaded (too many redirects)"));
}

/**
 * Words a screenshot problem the way the parser words its problems, with the
 * fix the submitter can make.
 *
 * @param {string} what - What went wrong, completing "The screenshot …".
 * @returns {string} The problem line for the issue comment.
 */
function screenshotProblem(what) {
  return `**Screenshot**: the image ${what}. Try dragging a PNG or JPEG screenshot into the Screenshot box again.`;
}

/**
 * Identifies the image format from the file's first bytes. The bytes come from
 * a stranger, and ImageMagick can parse dozens of formats (some of them
 * scriptable), so only these four are accepted, and the format found here is
 * named explicitly to ImageMagick instead of letting it guess.
 *
 * @param {Buffer} bytes - The downloaded file.
 * @returns {'png' | 'jpeg' | 'gif' | 'webp' | null} The ImageMagick coder, or null if not an accepted image.
 */
function sniffImage(bytes) {
  const ascii = (start, end) => bytes.subarray(start, end).toString('latin1');
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  return null;
}

/**
 * Converts the screenshot to the gallery's thumbnail: scaled to cover
 * 960×540, centre-cropped to exactly that, transparency flattened onto white,
 * metadata stripped (phone screenshots can carry location data), saved as
 * JPEG at the highest quality that fits the size limit.
 *
 * @param {Buffer} bytes - The screenshot file.
 * @param {string} outPath - Where to write the JPEG.
 * @returns {number} The JPEG quality used.
 */
function writeThumbnail(bytes, outPath) {
  const format = sniffImage(bytes);
  if (!format) throw new SubmissionProblem(screenshotProblem("isn't a PNG, JPEG, GIF or WebP file"));

  const work = mkdtempSync(join(tmpdir(), 'gallery-bot-'));
  try {
    const input = join(work, 'upload');
    const output = join(work, 'thumb.jpg');
    writeFileSync(input, bytes);
    for (const quality of JPEG_QUALITIES) {
      try {
        execFileSync(
          'convert',
          [
            ...MAGICK_LIMITS,
            // "<coder>:<file>[0]": decode as the sniffed format only, first frame only (GIFs).
            `${format}:${input}[0]`,
            '-auto-orient',
            '-resize', `${THUMB_SIZE}^`,
            '-gravity', 'center',
            '-extent', THUMB_SIZE,
            '-background', 'white',
            '-alpha', 'remove',
            '-alpha', 'off',
            '-strip',
            '-sampling-factor', '4:2:0',
            '-interlace', 'Plane',
            '-quality', String(quality),
            `jpeg:${output}`,
          ],
          { stdio: ['ignore', 'ignore', 'pipe'] },
        );
      } catch (err) {
        console.error(String(err.stderr ?? err));
        throw new SubmissionProblem(screenshotProblem("couldn't be opened as an image"));
      }
      if (statSync(output).size <= GALLERY_LIMITS.imageMaxBytes) {
        copyFileSync(output, outPath);
        return quality;
      }
    }
    throw new SubmissionProblem(screenshotProblem("couldn't be made small enough for the gallery"));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Builds the entry and its thumbnail, or explains why not.
 *
 * @returns {Promise<void>}
 */
async function main() {
  const stateDir = requireEnv('RUNNER_TEMP');
  const { issue } = JSON.parse(readFileSync(requireEnv('GITHUB_EVENT_PATH'), 'utf8'));
  const cities = JSON.parse(readFileSync(CITIES_JSON, 'utf8'));
  const writeState = (state) => writeFileSync(join(stateDir, 'gallery-bot.json'), `${JSON.stringify(state, null, 2)}\n`);

  const parsed = parseIssueForm(issue.body, cities.map((c) => c.slug));
  let problems = parsed.problems;
  if (problems.length === 0) {
    try {
      const bytes = process.env.GALLERY_SCREENSHOT_FILE
        ? readFileSync(process.env.GALLERY_SCREENSHOT_FILE)
        : await download(parsed.screenshotUrl);
      const quality = writeThumbnail(bytes, join(GALLERY_DIR, parsed.entry.image));
      console.log(`thumbnail: public/gallery/${parsed.entry.image} (JPEG quality ${quality})`);
    } catch (err) {
      if (!(err instanceof SubmissionProblem)) throw err;
      problems = [err.message];
    }
  }

  if (problems.length > 0) {
    writeState({ problems });
    console.error(`The submission needs fixing:\n- ${problems.join('\n- ')}`);
    process.exitCode = 1;
    return;
  }

  cities.push(parsed.entry);
  writeFileSync(CITIES_JSON, `${JSON.stringify(cities, null, 2)}\n`);
  writeState({ problems: [], entry: parsed.entry });
  writeFileSync(
    join(stateDir, 'gallery-commit.txt'),
    `gallery: add ${parsed.entry.city}\n\nFrom issue #${issue.number}, submitted by ${issue.user.login}.\n`,
  );
  console.log(`added "${parsed.entry.slug}" to public/gallery/cities.json`);
}

await main();
