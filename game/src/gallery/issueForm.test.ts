/**
 * Pins how the gallery bot reads an "Add my city" issue. The bodies below are
 * shaped exactly like GitHub renders issue-form answers (`### <label>`, a blank
 * line, the answer, `_No response_` when empty), including the `<img>` tag a
 * drag-and-drop upload produces, so these tests stand in for real submissions.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  FORM_LABELS,
  findImageUrl,
  isAllowedScreenshotUrl,
  parseIssueForm,
  parseLookFor,
  slugify,
  uniqueSlug,
} from './issueForm';

const UPLOAD = 'https://github.com/user-attachments/assets/3f6c2b1e-8d4a-4c9b-9f1e-2a7d5c0b6e41';

/** Answers keyed by form label; any label left out is rendered as `_No response_`. */
type Answers = Partial<Record<keyof typeof FORM_LABELS, string>>;

const STJOHNS: Answers = {
  city: "St. John's",
  region: 'Newfoundland, Canada',
  madeBy: 'The Pike family',
  playUrl: 'https://pikes.github.io/xmas_game/',
  repoUrl: 'https://github.com/pikes/xmas_game',
  lookFor: 'Jellybean Row\nThe view from Signal Hill',
  screenshot: `<img width="1920" height="1080" alt="Image" src="${UPLOAD}" />`,
};

/**
 * Renders answers the way GitHub writes an issue-form body, checkboxes included.
 *
 * @param answers - Answers by field; missing ones become `_No response_`.
 * @returns The issue body markdown.
 */
function issueBody(answers: Answers): string {
  const sections = (Object.keys(FORM_LABELS) as Array<keyof typeof FORM_LABELS>).map(
    (key) => `### ${FORM_LABELS[key]}\n\n${answers[key] ?? '_No response_'}`,
  );
  sections.push(
    '### Before you submit\n\n- [X] The game is family-friendly and the play link works.\n- [X] It contains no private details like children\'s names or a home address.',
  );
  return sections.join('\n\n');
}

describe('parseIssueForm', () => {
  it('turns a complete submission into a valid entry', () => {
    const result = parseIssueForm(issueBody(STJOHNS), ['winnipeg']);
    expect(result.problems).toEqual([]);
    expect(result.screenshotUrl).toBe(UPLOAD);
    expect(result.entry).toEqual({
      slug: 'st-johns',
      city: "St. John's",
      region: 'Newfoundland, Canada',
      madeBy: 'The Pike family',
      playUrl: 'https://pikes.github.io/xmas_game/',
      repoUrl: 'https://github.com/pikes/xmas_game',
      lookFor: ['Jellybean Row', 'The view from Signal Hill'],
      image: 'st-johns.jpg',
    });
  });

  it('reads Windows line endings the same way', () => {
    const result = parseIssueForm(issueBody(STJOHNS).replace(/\n/g, '\r\n'), []);
    expect(result.problems).toEqual([]);
    expect(result.entry.lookFor).toEqual(['Jellybean Row', 'The view from Signal Hill']);
  });

  it('names every missing field by its form label', () => {
    const { city: _city, playUrl: _play, ...rest } = STJOHNS;
    const result = parseIssueForm(issueBody(rest), []);
    expect(result.problems).toEqual(['**City** is required', '**Link to play your game** must be an https:// link']);
  });

  it('treats _No response_ and a deleted section alike', () => {
    const noResponse = parseIssueForm(issueBody({ ...STJOHNS, region: '_No response_' }), []);
    const deleted = parseIssueForm(issueBody(STJOHNS).replace(/### Province\/state and country\n\nNewfoundland, Canada\n\n/, ''), []);
    expect(noResponse.entry.region).toBe('');
    expect(noResponse.problems).toEqual(['**Province/state and country** is required']);
    expect(deleted.problems).toEqual(noResponse.problems);
  });

  it('reports an empty issue all at once', () => {
    const result = parseIssueForm(null, []);
    expect(result.screenshotUrl).toBeNull();
    expect(result.problems).toHaveLength(7);
    expect(result.problems.at(-1)).toMatch(/^\*\*Screenshot\*\*: no image found/);
  });

  it('refuses more than three look-for lines', () => {
    const result = parseIssueForm(issueBody({ ...STJOHNS, lookFor: '- One\n- Two\n- Three\n- Four' }), []);
    expect(result.entry.lookFor).toEqual(['One', 'Two', 'Three', 'Four']);
    expect(result.problems).toEqual(['**Things locals will spot** must list 1 to 3 things']);
  });

  it('points at the look-for item that is too long', () => {
    const result = parseIssueForm(issueBody({ ...STJOHNS, lookFor: `Fine\n${'x'.repeat(61)}` }), []);
    expect(result.problems).toEqual(['**Things locals will spot** (item 2) must be at most 60 characters']);
  });

  it('refuses a screenshot hosted anywhere but GitHub uploads', () => {
    const result = parseIssueForm(issueBody({ ...STJOHNS, screenshot: '![shot](https://i.imgur.com/abc123.png)' }), []);
    expect(result.screenshotUrl).toBeNull();
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toMatch(/uploaded into the issue itself/);
  });

  it('asks for a screenshot when only text was given', () => {
    const result = parseIssueForm(issueBody({ ...STJOHNS, screenshot: 'see my game!' }), []);
    expect(result.problems).toEqual([
      '**Screenshot**: no image found. Drag a screenshot of your game into the Screenshot box.',
    ]);
  });

  it('numbers a duplicate slug instead of reusing it', () => {
    expect(parseIssueForm(issueBody(STJOHNS), ['winnipeg', 'st-johns']).entry).toMatchObject({
      slug: 'st-johns-2',
      image: 'st-johns-2.jpg',
    });
    expect(parseIssueForm(issueBody(STJOHNS), ['st-johns', 'st-johns-2']).entry.slug).toBe('st-johns-3');
  });

  it('strips accents from the slug but keeps them in the card', () => {
    const result = parseIssueForm(issueBody({ ...STJOHNS, city: 'Montréal', region: 'Québec, Canada' }), []);
    expect(result.problems).toEqual([]);
    expect(result.entry).toMatchObject({ slug: 'montreal', city: 'Montréal', region: 'Québec, Canada' });
  });

  it('keeps a hand-edited city name on one line', () => {
    const result = parseIssueForm(issueBody({ ...STJOHNS, city: 'Thunder\nBay ' }), []);
    expect(result.entry.city).toBe('Thunder Bay');
  });
});

describe('slugify', () => {
  it.each([
    ['Winnipeg', 'winnipeg'],
    ["St. John's", 'st-johns'],
    ['Zürich', 'zurich'],
    ['São Paulo', 'sao-paulo'],
    ['Łódź', 'lodz'],
    ['Ærøskøbing', 'aeroskobing'],
    ['  Winston-Salem  ', 'winston-salem'],
    ['東京', ''],
  ])('%s → "%s"', (city, slug) => {
    expect(slugify(city)).toBe(slug);
  });

  it('falls back to a usable slug when the name has no Latin letters', () => {
    expect(parseIssueForm(issueBody({ ...STJOHNS, city: '東京' }), []).entry.slug).toBe('city');
  });
});

describe('uniqueSlug', () => {
  it('leaves a free slug alone', () => {
    expect(uniqueSlug('regina', new Set(['winnipeg']))).toBe('regina');
  });
});

describe('parseLookFor', () => {
  it('drops blank lines and list markers', () => {
    expect(parseLookFor('\n* The Forks\n\n  2. Portage & Main  \n• Golden Boy\n')).toEqual([
      'The Forks',
      'Portage & Main',
      'Golden Boy',
    ]);
  });

  it('keeps a number that is part of the name', () => {
    expect(parseLookFor('7 Oaks House')).toEqual(['7 Oaks House']);
  });
});

describe('findImageUrl', () => {
  it('reads markdown and HTML images, whichever comes first', () => {
    expect(findImageUrl(`![Image](${UPLOAD})`)).toBe(UPLOAD);
    expect(findImageUrl(`<img src='${UPLOAD}' alt="x">`)).toBe(UPLOAD);
    expect(findImageUrl(`<img alt="a" src="${UPLOAD}"> then ![b](https://example.com/b.png)`)).toBe(UPLOAD);
    expect(findImageUrl(`![b](https://example.com/b.png) then <img src="${UPLOAD}">`)).toBe('https://example.com/b.png');
  });

  it('ignores plain links', () => {
    expect(findImageUrl(`[my screenshot](${UPLOAD})`)).toBeNull();
  });
});

describe('isAllowedScreenshotUrl', () => {
  it.each([
    [UPLOAD, true],
    ['https://user-images.githubusercontent.com/123/456-abc.png', true],
    ['http://github.com/user-attachments/assets/abc', false],
    ['https://github.com/user-attachments/', false],
    ['https://github.com/someone/repo/raw/main/shot.png', false],
    ['https://github.com/user-attachments/../someone/shot.png', false],
    ['https://github.com/user-attachments@evil.example/assets/abc', false],
    ['https://github.com.evil.example/user-attachments/assets/abc', false],
    ['https://github.com:8443/user-attachments/assets/abc', false],
    ['javascript:alert(1)', false],
    ['not a url', false],
  ])('%s → %s', (url, allowed) => {
    expect(isAllowedScreenshotUrl(url)).toBe(allowed);
  });
});

describe('the issue form', () => {
  it('still asks every question the parser reads, under the same label', () => {
    const form = readFileSync(
      fileURLToPath(new URL('../../../.github/ISSUE_TEMPLATE/add-your-city.yml', import.meta.url)),
      'utf8',
    );
    const labels = [...form.matchAll(/^\s+label:\s*(.+?)\s*$/gm)].map((m) => m[1]);
    expect(labels).toEqual(expect.arrayContaining(Object.values(FORM_LABELS)));
  });
});
