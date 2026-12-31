import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { commitPending } from '../src/ime/commit.js';
import { moveBlockSibling, removeBlocksByIds } from '../src/editor/tree-ops.js';

function memoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    clear: () => m.clear(),
  };
}

const origStorage = globalThis.localStorage;
const origLocation = globalThis.location;

beforeEach(() => {
  globalThis.localStorage = memoryStorage();
});

after(() => {
  globalThis.localStorage = origStorage;
  globalThis.location = origLocation;
});

test('commitPending commits active composition and clears candidates', async () => {
  let committed = 0;
  let dismissed = 0;
  let hidden = 0;
  const ime = {
    getState: () => ({ enabled: true, composition: 'mgl', candidates: ['ᠮᠣᠩᠭᠣᠯ'], candidateVisible: true }),
    core: {
      commitCurrent: async () => { committed += 1; },
      dismissComposition: () => { dismissed += 1; },
    },
    hideCandidates: () => { hidden += 1; },
    candidatesEl: { visible: true },
  };

  const res = await commitPending(ime);
  assert.equal(res, true);
  assert.equal(committed, 1);
  assert.equal(dismissed, 1);
  assert.equal(hidden, 1);
  assert.equal(ime.candidatesEl.visible, false);
});

test('commitPending never inserts next-word predictions when composition is empty', async () => {
  let committed = 0;
  let dismissed = 0;
  const ime = {
    getState: () => ({ enabled: true, composition: '', candidates: ['ᠪᠠᠶᠢᠨ᠎ᠠ'], candidateVisible: true }),
    core: {
      commitCurrent: async () => { committed += 1; },
      dismissComposition: () => { dismissed += 1; },
    },
    hideCandidates: () => {},
    candidatesEl: { visible: true },
  };

  const res = await commitPending(ime);
  assert.equal(res, false);
  assert.equal(committed, 0);
  assert.equal(dismissed, 1);
  assert.equal(ime.candidatesEl.visible, false);
});

test('commitPending no-ops when IME is disabled', async () => {
  let committed = 0;
  const ime = {
    getState: () => ({ enabled: false, composition: 'abc', candidates: [] }),
    core: { commitCurrent: async () => { committed += 1; } },
  };
  assert.equal(await commitPending(ime), false);
  assert.equal(committed, 0);
});

test('imeBaseUrl defaults to https://ime.amjil.net on HTTPS and ignores stale http:// storage', async () => {
  const { imeBaseUrl, setImeBaseUrl } = await import('../src/config.js');
  globalThis.location = { protocol: 'https:', origin: 'https://notes.amjil.net' };

  assert.equal(imeBaseUrl(), 'https://ime.amjil.net');

  // Stale LAN http URL stored earlier must not break HTTPS cloud IME.
  setImeBaseUrl('http://100.64.0.6:3003');
  assert.equal(imeBaseUrl(), 'https://ime.amjil.net');

  // Explicit "off" remains honored.
  setImeBaseUrl('off');
  assert.equal(imeBaseUrl(), null);

  // Explicit HTTPS custom URL is honored.
  setImeBaseUrl('https://custom-ime.amjil.net/');
  assert.equal(imeBaseUrl(), 'https://custom-ime.amjil.net');
});

test('removeBlocksByIds removes selected top-level and nested blocks without mutating input', () => {
  const tree = [
    { id: 'a', type: 'paragraph', text: 'A', children: [{ id: 'a1', type: 'paragraph', text: 'A1', children: [] }] },
    { id: 'b', type: 'paragraph', text: 'B', children: [] },
    { id: 'c', type: 'paragraph', text: 'C', children: [{ id: 'c1', type: 'paragraph', text: 'C1', children: [] }] },
  ];
  const { nodes, removed } = removeBlocksByIds(tree, new Set(['b', 'c1']));
  assert.equal(removed, 2);
  assert.deepEqual(nodes.map((n) => n.id), ['a', 'c']);
  assert.deepEqual(nodes[1].children, []);
  assert.equal(tree.length, 3);
});

test('moveBlockSibling reorders siblings at root and nested levels and guards boundaries', () => {
  const tree = [
    { id: '1', children: [{ id: '1a', children: [] }, { id: '1b', children: [] }] },
    { id: '2', children: [] },
    { id: '3', children: [] },
  ];

  const r1 = moveBlockSibling(tree, '2', -1);
  assert.equal(r1.moved, true);
  assert.deepEqual(r1.nodes.map((n) => n.id), ['2', '1', '3']);

  const r2 = moveBlockSibling(tree, '1', -1);
  assert.equal(r2.moved, false);

  const r3 = moveBlockSibling(tree, '1a', 1);
  assert.equal(r3.moved, true);
  assert.deepEqual(r3.nodes[0].children.map((n) => n.id), ['1b', '1a']);
});
