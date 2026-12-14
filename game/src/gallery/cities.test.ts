/**
 * Guards the city gallery. The first suite checks the real
 * `public/gallery/cities.json`, so a contributor's PR fails CI with a readable
 * list of problems instead of shipping a broken card. The second pins the
 * validator's rules on hand-made entries.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GALLERY_LIMITS, validateCity, validateGallery, type GalleryCity } from './cities';

const GALLERY_DIR = fileURLToPath(new URL('../../public/gallery/', import.meta.url));

describe('public/gallery/cities.json', () => {
  const raw = readFileSync(`${GALLERY_DIR}cities.json`, 'utf8');
  const data: unknown = JSON.parse(raw);
  const { cities, problems } = validateGallery(data);

  it('has no invalid entries', () => {
    // Printing the list makes the CI log tell the contributor exactly what to fix.
    expect(problems).toEqual([]);
  });

  it('keeps the original Winnipeg game listed', () => {
    expect(cities.find((c) => c.original)?.slug).toBe('winnipeg');
  });

  it.each(cities.map((c) => [c.slug, c.image] as const))('%s has a light thumbnail on disk', (_slug, image) => {
    const path = `${GALLERY_DIR}${image}`;
    expect(existsSync(path), `missing public/gallery/${image}`).toBe(true);
    expect(statSync(path).size, `public/gallery/${image} is over 300 KB`).toBeLessThanOrEqual(
      GALLERY_LIMITS.imageMaxBytes,
    );
  });
});

describe('validateCity', () => {
  const good: GalleryCity = {
    slug: 'st-johns',
    city: "St. John's",
    region: 'Newfoundland, Canada',
    madeBy: 'The Pikes',
    playUrl: 'https://example.github.io/xmas_game/',
    repoUrl: 'https://github.com/example/xmas_game',
    lookFor: ['Jellybean Row'],
    image: 'st-johns.webp',
  };

  it('accepts a complete entry', () => {
    expect(validateCity(good)).toEqual([]);
  });

  it('refuses links that are not https', () => {
    expect(validateCity({ ...good, playUrl: 'javascript:alert(1)' })).toContain('"playUrl" must be an https:// link');
    expect(validateCity({ ...good, repoUrl: 'http://github.com/x/y' })).toContain('"repoUrl" must be an https:// link');
  });

  it('keeps the image inside public/gallery/', () => {
    expect(validateCity({ ...good, image: '../index.html' })).toHaveLength(1);
    expect(validateCity({ ...good, image: 'shot.gif' })).toHaveLength(1);
  });

  it('limits the look-for list to three short items', () => {
    expect(validateCity({ ...good, lookFor: [] })).toHaveLength(1);
    expect(validateCity({ ...good, lookFor: ['a', 'b', 'c', 'd'] })).toHaveLength(1);
    expect(validateCity({ ...good, lookFor: ['x'.repeat(61)] })).toHaveLength(1);
  });

  it('reports every problem at once', () => {
    expect(validateCity({ slug: 'Bad Slug' }).length).toBeGreaterThan(5);
  });
});

describe('validateGallery', () => {
  const city = (slug: string, original?: boolean): GalleryCity => ({
    slug,
    city: 'Town',
    region: 'Somewhere',
    madeBy: 'Someone',
    playUrl: 'https://example.com/',
    repoUrl: 'https://example.com/repo',
    lookFor: ['A thing'],
    image: `${slug}.webp`,
    ...(original === undefined ? {} : { original }),
  });

  it('drops duplicate slugs but keeps the first', () => {
    const result = validateGallery([city('a'), city('a')]);
    expect(result.cities).toHaveLength(1);
    expect(result.problems).toEqual(['entry 2 (a): slug "a" is already used']);
  });

  it('allows only one original', () => {
    expect(validateGallery([city('a', true), city('b', true)]).problems).toContain(
      'only one entry may set "original": true',
    );
  });

  it('skips a bad entry without losing the good ones', () => {
    const result = validateGallery([city('a'), { slug: 'b' }, city('c')]);
    expect(result.cities.map((c) => c.slug)).toEqual(['a', 'c']);
  });

  it('rejects a file that is not an array', () => {
    expect(validateGallery({}).problems).toEqual(['cities.json must be a JSON array']);
  });
});
