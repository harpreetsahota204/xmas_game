#!/usr/bin/env node
/**
 * Builds the background-music set from raw downloads.
 *
 * Raw tracks go in the repo-root `music/` folder (gitignored). This script:
 *   1. hashes every file and skips exact duplicates (e.g. "track (1).mp3")
 *   2. keeps `assets/music.manifest.json` in sync: new files get a DRAFT
 *      entry (id, title and artist guessed from Pixabay's
 *      "artist-title-ID.mp3" naming) for a human to correct; entries are
 *      never overwritten, so corrections stick
 *   3. re-encodes each manifest track to 112 kbps stereo MP3 in
 *      `public/music/<id>.mp3` (lo-fi holds up well at this rate; players
 *      stream only the one track playing, ~1.3–2.6 MB)
 *   4. writes `public/music/index.json` (id, file, title, artist, credit)
 *
 * Requires ffmpeg. Usage: node scripts/build-music.mjs
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rawDir = path.resolve(root, '..', 'music');
const manifestPath = path.join(root, 'assets', 'music.manifest.json');
const outDir = path.join(root, 'public', 'music');

/** Title-cases a hyphenated slug ("deck-the-halls" -> "Deck The Halls"). */
const titleCase = (slug) => slug.split(/[-_]/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');

/** Guesses credit fields from "artist-title-words-123456.mp3" (Pixabay naming). */
function draftEntry(file) {
  const base = file.replace(/\.mp3$/i, '').replace(/\s*\(\d+\)$/, '');
  const match = /^(.*)-(\d+)$/.exec(base);
  const slug = match ? match[1] : base;
  const sourceId = match ? match[2] : null;
  const [artist, ...titleParts] = slug.split('-');
  return {
    id: slug,
    file,
    title: titleCase(titleParts.join('-')) || titleCase(slug),
    artist: titleCase(artist),
    source: 'Pixabay',
    sourceId,
    license: 'Pixabay Content License',
    licenseUrl: 'https://pixabay.com/service/license-summary/',
    draft: true,
  };
}

async function main() {
  if (!existsSync(rawDir)) throw new Error(`No raw music folder at ${rawDir}`);
  const manifest = existsSync(manifestPath)
    ? JSON.parse(await readFile(manifestPath, 'utf8'))
    : { $comment: 'Background music. Generated drafts are edited by hand; see scripts/build-music.mjs.', tracks: [] };

  // Stage 1+2: dedupe raw files by content and add drafts for new ones.
  const seen = new Map();
  // Plain names sort before browser copies like "name (1).mp3", so the
  // canonical file is the one kept when two are identical.
  const files = (await readdir(rawDir)).filter((f) => /\.mp3$/i.test(f));
  files.sort((a, b) => Number(/\(\d+\)/.test(a)) - Number(/\(\d+\)/.test(b)) || a.localeCompare(b));
  for (const file of files) {
    const hash = createHash('sha256').update(await readFile(path.join(rawDir, file))).digest('hex');
    if (seen.has(hash)) {
      console.log(`skip duplicate: ${file} (same as ${seen.get(hash)})`);
      continue;
    }
    seen.set(hash, file);
    if (!manifest.tracks.some((t) => t.file === file)) {
      const entry = draftEntry(file);
      // Same artist + title twice (two different 'Jingle Bells'): keep ids
      // unique by appending the source id, or the second overwrites the first.
      if (manifest.tracks.some((t) => t.id === entry.id) && entry.sourceId) entry.id = `${entry.id}-${entry.sourceId}`;
      manifest.tracks.push(entry);
    }
  }
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  // Stage 3+4: encode and index.
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const index = [];
  for (const track of manifest.tracks) {
    const source = path.join(rawDir, track.file);
    if (!existsSync(source)) {
      console.warn(`missing raw file, skipped: ${track.file}`);
      continue;
    }
    const file = `${track.id}.mp3`;
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', source, '-vn', '-map_metadata', '-1', '-codec:a', 'libmp3lame', '-b:a', '112k', path.join(outDir, file)]);
    index.push({ id: track.id, file, title: track.title, artist: track.artist, credit: `${track.title} — ${track.artist} (${track.source})` });
  }
  await writeFile(path.join(outDir, 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
  console.log(`${index.length} tracks -> public/music/`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
