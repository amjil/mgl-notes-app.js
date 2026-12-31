import test from 'node:test';
import assert from 'node:assert/strict';

import { EN, MN } from '../src/i18n.js';

const CYRILLIC_RE = /[\u0400-\u04FF]/;
const FULLWIDTH_CJK_PUNCT_RE = /[？。，、；：（）「」『』]/;
// Valid MVS (\u180E) only separates a word-final Mongolian A (\u1820) or E (\u1821).
const INVALID_MVS_RE = /\u180E(?![\u1820\u1821](?:$|[\s᠃?!.,…()[\]—-]))/u;

test('MN and EN dictionaries have identical key sets and non-empty strings', () => {
  const mnKeys = Object.keys(MN).sort();
  const enKeys = Object.keys(EN).sort();
  assert.deepEqual(mnKeys, enKeys);

  for (const key of mnKeys) {
    assert.equal(typeof MN[key], 'string', `MN.${key} must be a string`);
    assert.ok(MN[key].trim().length > 0, `MN.${key} must not be empty`);
    assert.equal(typeof EN[key], 'string', `EN.${key} must be a string`);
    assert.ok(EN[key].trim().length > 0, `EN.${key} must not be empty`);
  }
});

test('MN dictionary contains no Cyrillic, no CJK fullwidth punctuation, no mid-word MVS, and no U+202F', () => {
  for (const [key, val] of Object.entries(MN)) {
    assert.equal(CYRILLIC_RE.test(val), false, `MN.${key} contains Cyrillic: ${val}`);
    assert.equal(FULLWIDTH_CJK_PUNCT_RE.test(val), false, `MN.${key} contains CJK punctuation: ${val}`);
    assert.equal(INVALID_MVS_RE.test(val), false, `MN.${key} has misplaced MVS: ${val}`);
    assert.equal(val.includes('\u202F'), false, `MN.${key} contains U+202F: ${val}`);
  }
});
