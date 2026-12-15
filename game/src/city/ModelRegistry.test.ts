import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// Registers the code-built landmarks the way the game does at startup.
import '../cities';
import { PROP_IDS } from '../world/PropKit';
import { codeLandmark, codeLandmarksOf, parseModelRef } from './ModelRegistry';

describe('parseModelRef', () => {
  it('reads the four forms', () => {
    expect(parseModelRef('kit/xmas-tree')).toEqual({ kind: 'kit', id: 'xmas-tree' });
    expect(parseModelRef('glb:City_Hall.v2.glb')).toEqual({ kind: 'glb', file: 'City_Hall.v2.glb' });
    expect(parseModelRef('winnipeg/union-bank-tower')).toEqual({ kind: 'code', slug: 'winnipeg', id: 'union-bank-tower' });
    expect(parseModelRef('st-johns/the-rooms')).toEqual({ kind: 'code', slug: 'st-johns', id: 'the-rooms' });
  });

  it('refuses anything else, including paths out of the models folder', () => {
    for (const bad of ['', 'kit', 'Kit/Tree', 'winnipeg/', 'a/b/c', 'glb:../secret.glb', 'glb:models/x.glb', 'glb:x.gltf', 'glb:.glb']) {
      expect(parseModelRef(bad), bad).toBeNull();
    }
  });
});

describe('the model library', () => {
  const docs = readFileSync(new URL('../../../docs/CITY_PACKS.md', import.meta.url), 'utf8');
  const winnipeg = codeLandmarksOf('winnipeg');

  it('registers all fifteen Winnipeg landmarks', () => {
    expect(winnipeg).toHaveLength(15);
    expect(codeLandmark({ slug: 'winnipeg', id: 'manitoba-legislature' })?.festiveGrounds).toBeDefined();
    expect(codeLandmark({ slug: 'winnipeg', id: 'nope' })).toBeUndefined();
  });

  it('is listed in full in docs/CITY_PACKS.md', () => {
    for (const [id, landmark] of winnipeg) expect(docs).toContain(`| \`${id}\` | ${landmark.name} |`);
    for (const id of PROP_IDS) expect(docs).toContain(`\`${id}\``);
  });
});
