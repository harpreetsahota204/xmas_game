#!/usr/bin/env node
/**
 * Fetches and processes the game's sound effects for the browser.
 *
 * Reads `assets/sounds.manifest.json`, downloads each source WAV once into
 * `assets/.cache/audio/` (gitignored), then uses ffmpeg to make each take
 * game-ready and writes `public/sfx/<cue>-<n>.mp3`:
 *
 *   1. trim leading silence (a late-starting sound feels laggy)
 *   2. cap length to `maxSeconds` with a 120 ms fade-out
 *   3. downmix to mono, peak-normalize to the cue's `peakDb`
 *   4. encode MP3 (VBR ~130 kbps) — small and decodable in every browser
 *
 * Also writes `public/sfx/index.json` ({ cueId: [file, …] }) for the runtime
 * loader. Requires ffmpeg on PATH. Usage: node scripts/build-sounds.mjs
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = path.join(root, 'assets', 'sounds.manifest.json');
const cacheDir = path.join(root, 'assets', '.cache', 'audio');
const outDir = path.join(root, 'public', 'sfx');

/** Runs ffmpeg quietly, returning stdout (stderr surfaces on failure). */
function run(command, args) {
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * Measures a file's peak level in dBFS with ffmpeg's volumedetect filter
 * (which reports on stderr, hence spawnSync rather than execFileSync).
 */
function peakDb(file) {
  const { stderr, status } = spawnSync('ffmpeg', ['-v', 'info', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], {
    encoding: 'utf8',
  });
  const match = /max_volume: (-?[\d.]+) dB/.exec(stderr);
  if (status !== 0 || !match) throw new Error(`${file}: could not measure peak level`);
  return Number(match[1]);
}

async function main() {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  await mkdir(cacheDir, { recursive: true });
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const index = {};

  for (const cue of manifest.cues) {
    index[cue.id] = [];
    for (const [n, take] of cue.takes.entries()) {
      // Stage 1: fetch the lossless source once.
      const source = path.join(cacheDir, `${take}.wav`);
      if (!existsSync(source)) {
        const response = await fetch(`${manifest.sourceBase}${take}.wav`);
        if (!response.ok) throw new Error(`${take}: download failed (${response.status})`);
        await writeFile(source, Buffer.from(await response.arrayBuffer()));
      }

      // Stage 2: trim lead-in silence, cap length with a fade, downmix to mono.
      // The silence threshold is relative to the take's own peak (30 dB
      // below it): source levels span ~28 dB, so a fixed threshold would
      // either keep dead air on loud takes or delete quiet takes entirely.
      const trimmed = path.join(cacheDir, `${take}.${cue.id}.trimmed.wav`);
      const fadeStart = Math.max(0, cue.maxSeconds - 0.12);
      const silenceDb = Math.max(-80, peakDb(source) - 30);
      run('ffmpeg', [
        '-y', '-v', 'error', '-i', source,
        '-af',
        [
          `silenceremove=start_periods=1:start_threshold=${silenceDb.toFixed(1)}dB:start_silence=0.005`,
          `atrim=0:${cue.maxSeconds}`,
          `afade=t=out:st=${fadeStart}:d=0.12`,
        ].join(','),
        '-ac', '1', trimmed,
      ]);

      // Stage 3: peak-normalize to the cue's level (sources vary by ~28 dB).
      const measured = peakDb(trimmed);
      const gain = cue.peakDb - measured;

      // Stage 4: encode MP3.
      const file = `${cue.id}-${n + 1}.mp3`;
      run('ffmpeg', [
        '-y', '-v', 'error', '-i', trimmed,
        '-af', `volume=${gain.toFixed(2)}dB`,
        '-codec:a', 'libmp3lame', '-q:a', '4', path.join(outDir, file),
      ]);
      index[cue.id].push(file);
      console.log(`${cue.id.padEnd(7)} ${take.padEnd(24)} peak ${measured.toFixed(1)} -> ${cue.peakDb} dB  -> ${file}`);
    }
  }

  await writeFile(path.join(outDir, 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
