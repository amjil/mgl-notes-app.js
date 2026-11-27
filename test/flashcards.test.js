import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><body></body>');
globalThis.document = dom.window.document;
after(() => dom.window.close());

const {
  applySchedToCard,
  buildFlashcardOverview,
  cardStage,
  filterFlashcards,
  formatInterval,
  scheduleSm2,
} = await import('../src/services/flashcards.js');
const { rowsToTree, treeToRows } = await import('../src/editor/bridge.js');

const row = (over) => ({
  id: 'b1', document_id: 'd1', parent_id: null, type: 'paragraph', text: '',
  checked: false, data_json: null, order_index: 1000, ...over,
});

const NOW = new Date(2026, 10, 27, 12, 0, 0);

test('scheduleSm2: first reviews, lapses and ease floor', () => {
  const good = scheduleSm2({}, 2, NOW);
  assert.equal(good.reps, 1);
  assert.equal(good.interval, 1);
  assert.equal(good.due, '2026-11-28');
  assert.equal(scheduleSm2({}, 3, NOW).interval, 4);

  const second = scheduleSm2({ reps: 1, interval: 1, ease: 2.5 }, 2, NOW);
  assert.equal(second.interval, 4);

  const lapsed = scheduleSm2({ reps: 5, interval: 20, ease: 1.4, lapses: 1 }, 0, NOW);
  assert.equal(lapsed.reps, 0);
  assert.equal(lapsed.interval, 1);
  assert.equal(lapsed.lapses, 2);
  assert.equal(lapsed.ease, 1.3);

  // failing a card that is still new is not a lapse
  assert.equal(scheduleSm2({ reps: 0 }, 0, NOW).lapses, 0);
});

test('formatInterval is honest about days and scales up', () => {
  assert.equal(formatInterval(1), '1d');
  assert.equal(formatInterval(13), '13d');
  assert.equal(formatInterval(14), '2w');
  assert.equal(formatInterval(90), '3mo');
  assert.equal(formatInterval(365), '1y');
  assert.equal(formatInterval(548), '1.5y');
});

test('cardStage classification', () => {
  const today = '2026-11-27';
  assert.equal(cardStage({}, today), 'new');
  assert.equal(cardStage({ reps: 2, interval: 4, due: '2026-11-27', last_reviewed_at: 'x' }, today), 'due');
  assert.equal(cardStage({ reps: 3, interval: 30, due: '2026-12-30', last_reviewed_at: 'x' }, today), 'mastered');
  assert.equal(cardStage({ reps: 1, interval: 1, due: '2026-11-28', last_reviewed_at: 'x' }, today), 'learning');
});

const item = (over) => ({
  key: 'k', blockId: 'b', documentId: 'd1', docTitle: 'Doc', dir: 'forward',
  due: '2026-11-27', stage: 'due', tags: [], last_reviewed_at: null, ...over,
});

test('filterFlashcards + buildFlashcardOverview over in-memory cards', () => {
  const today = '2026-11-27';
  const cards = [
    item({ key: 'a:forward', due: '2026-11-20', tags: ['x'] }),
    item({ key: 'b:forward', documentId: 'd2', docTitle: 'Other', due: '2026-12-05', stage: 'learning', tags: ['x', 'y'] }),
    item({ key: 'c:forward', stage: 'new', due: today }),
  ];
  assert.deepEqual(filterFlashcards(cards, { dueOnly: true, today }).map((c) => c.key), ['a:forward', 'c:forward']);
  assert.deepEqual(filterFlashcards(cards, { tag: 'y', today }).map((c) => c.key), ['b:forward']);
  assert.deepEqual(filterFlashcards(cards, { documentId: 'd2', today }).map((c) => c.key), ['b:forward']);

  const ov = buildFlashcardOverview(cards, today);
  assert.equal(ov.stats.total, 3);
  assert.equal(ov.stats.due, 2);
  assert.equal(ov.stats.newCount, 1);
  assert.deepEqual(ov.tagDecks.find((d) => d.tag === 'x'), { tag: 'x', total: 2, due: 1 });
  assert.equal(ov.docDecks.length, 2);
});

test('applySchedToCard updates stage from the new schedule', () => {
  const next = applySchedToCard(item({ stage: 'new', reps: 0 }), scheduleSm2({}, 3, NOW), '2026-11-27');
  assert.equal(next.stage, 'learning');
  assert.equal(next.interval, 4);
});

test('flashcard bridge: turning optional flags off removes them, SM-2 state is kept', () => {
  const rows = [row({
    id: 'fc1',
    type: 'flashcard',
    text: 'Q',
    data_json: JSON.stringify({
      data: {
        front: 'Q', back: 'A', hint: 'h', bidirectional: true, suspended: true,
        reps: 3, interval: 6, ease: 2.6, lapses: 1, due: '2026-12-01',
        rev: { reps: 1, interval: 1, ease: 2.5, due: '2026-11-28' },
      },
    }),
  })];
  const { tree, snapshot } = rowsToTree(rows);

  // simulate what the editor plugin reads back after the user cleared hint / switched toggles off
  const { hint, bidirectional, suspended, ...kept } = tree[0].data;
  tree[0].data = { ...kept, back: 'A2' };

  const saved = JSON.parse(treeToRows(tree, snapshot)[0].data_json).data;
  assert.equal(saved.back, 'A2');
  assert.ok(!('hint' in saved));
  assert.ok(!('bidirectional' in saved));
  assert.ok(!('suspended' in saved));
  assert.equal(saved.reps, 3);
  assert.equal(saved.lapses, 1);
  assert.deepEqual(saved.rev, { reps: 1, interval: 1, ease: 2.5, due: '2026-11-28' });
});
