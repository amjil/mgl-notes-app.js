/**
 * Spaced repetition (SM-2) service over `flashcard` blocks.
 * Grades: 0 = Again, 1 = Hard, 2 = Good, 3 = Easy.
 * Backward-compatible with existing data_json (`front`, `back`, `reps`, `interval`, `ease`, `due`);
 * optional additive fields: `hint`, `bidirectional`, `suspended`, `lapses`, `rev` (reverse SM-2 state).
 */
import { getAll, req, transaction } from '../db/idb.js';
import { decodeDataJson } from '../editor/bridge.js';
import { tagTargetsFromText } from '../editor/wiki.js';
import { makeOperation } from '../sync/ops.js';
import { emit } from '../events.js';
import { addDays, dateTitle, nowIso } from '../util.js';

/** Scheduling fields that make up one SM-2 state (forward = top level, reverse = `data.rev`). */
const SCHED_KEYS = ['reps', 'interval', 'ease', 'lapses', 'due', 'last_reviewed_at'];

/**
 * Compute next SM-2 scheduling state for a card.
 * @param {{ reps?: number, interval?: number, ease?: number, lapses?: number }} state
 * @param {0|1|2|3} grade
 * @param {Date} [now]
 */
export function scheduleSm2(state = {}, grade = 2, now = new Date()) {
  let reps = Number(state.reps) || 0;
  let interval = Number(state.interval) || 0;
  let ease = Number(state.ease) || 2.5;
  let lapses = Number(state.lapses) || 0;

  if (grade === 0) {
    if (reps > 0) lapses += 1;
    reps = 0;
    interval = 1;
    ease = Math.max(1.3, ease - 0.2);
  } else {
    if (reps === 0) {
      interval = grade === 3 ? 4 : 1;
    } else if (reps === 1) {
      interval = grade === 1 ? 2 : (grade === 3 ? 6 : 4);
    } else {
      const mult = grade === 1 ? 1.2 : (grade === 3 ? ease * 1.3 : ease);
      interval = Math.max(interval + 1, Math.round(interval * mult));
    }
    reps += 1;
    if (grade === 1) ease = Math.max(1.3, ease - 0.15);
    else if (grade === 3) ease += 0.15;
  }

  const due = dateTitle(addDays(now, interval));
  return {
    reps,
    interval,
    ease: Math.round(ease * 100) / 100,
    lapses,
    due,
    last_reviewed_at: now.toISOString(),
  };
}

/** Human-readable compact interval label (e.g. "1d", "2w", "3mo", "1.5y"). */
export function formatInterval(days) {
  const d = Math.max(1, Number(days) || 1);
  if (d < 14) return `${d}d`;
  if (d < 60) return `${Math.round(d / 7)}w`;
  if (d < 365) return `${Math.round(d / 30)}mo`;
  return `${(d / 365).toFixed(1).replace(/\.0$/, '')}y`;
}

/** Classify card mastery for badges and summary stats. */
export function cardStage(state = {}, today = dateTitle()) {
  const reps = Number(state.reps) || 0;
  const interval = Number(state.interval) || 0;
  const due = state.due || null;
  if (reps === 0 && !state.last_reviewed_at) return 'new';
  if (due && due <= today) return 'due';
  if (interval >= 21) return 'mastered';
  return 'learning';
}

function makeReviewItem(block, doc, data, docTags, dir, today) {
  const isReverse = dir === 'reverse';
  const sched = isReverse ? (data.rev || {}) : data;
  const front = String(data.front ?? block.text ?? '').trim();
  const back = String(data.back ?? '').trim();
  const hint = String(data.hint ?? '').trim();
  const due = sched.due || today;
  const reps = Number(sched.reps) || 0;
  const interval = Number(sched.interval) || 0;
  const ease = Number(sched.ease) || 2.5;
  const lapses = Number(sched.lapses) || 0;
  const lastReviewedAt = sched.last_reviewed_at || null;
  const cardTags = new Set([
    ...docTags,
    ...tagTargetsFromText(front),
    ...tagTargetsFromText(back),
  ]);

  return {
    key: `${block.id}:${dir}`,
    blockId: block.id,
    documentId: doc.id,
    docTitle: doc.title || '',
    docType: doc.type || 'normal',
    dir,
    bidirectional: Boolean(data.bidirectional),
    suspended: Boolean(data.suspended),
    front: isReverse ? back : front,
    back: isReverse ? front : back,
    hint,
    due,
    interval,
    ease,
    reps,
    lapses,
    last_reviewed_at: lastReviewedAt,
    stage: cardStage({ reps, interval, due, last_reviewed_at: lastReviewedAt }, today),
    tags: [...cardTags],
  };
}

/** Return a copy of a review item with a freshly computed SM-2 state applied. */
export function applySchedToCard(card, sched, today = dateTitle()) {
  const next = { ...card, ...sched };
  next.stage = cardStage(next, today);
  return next;
}

const STAGE_WEIGHT = { due: 0, new: 1, learning: 2, mastered: 3 };

function sortCards(cards) {
  return cards.sort((a, b) => (
    (STAGE_WEIGHT[a.stage] - STAGE_WEIGHT[b.stage])
    || a.due.localeCompare(b.due)
    || a.key.localeCompare(b.key)
  ));
}

/**
 * Pure filter over review items (no IO). Supports `dueOnly`, `documentId`, `tag`.
 * Returns a new, sorted array.
 */
export function filterFlashcards(cards, {
  dueOnly = false,
  documentId = '',
  tag = '',
  today = dateTitle(),
} = {}) {
  return sortCards(cards.filter((c) => {
    if (documentId && c.documentId !== documentId) return false;
    if (tag && !c.tags.includes(tag)) return false;
    if (dueOnly && c.due > today) return false;
    return true;
  }));
}

/**
 * List flashcard review items across live documents.
 * Supports optional filtering by `dueOnly`, `documentId`, `tag`, and `includeSuspended`.
 */
export async function listFlashcards({
  dueOnly = false,
  documentId = '',
  tag = '',
  includeSuspended = false,
  today = dateTitle(),
} = {}) {
  const [docs, blocks] = await Promise.all([
    getAll('documents'),
    getAll('blocks'),
  ]);
  const docById = new Map(docs.filter((d) => !d.deleted_at).map((d) => [d.id, d]));

  // Collect document-level #tags in one pass so deck filtering needs no extra IDB queries.
  const tagsByDoc = new Map();
  blocks.forEach((b) => {
    if (!b || b.deleted_at || !b.text || !docById.has(b.document_id)) return;
    const found = tagTargetsFromText(b.text);
    if (!found.length) return;
    let set = tagsByDoc.get(b.document_id);
    if (!set) {
      set = new Set();
      tagsByDoc.set(b.document_id, set);
    }
    found.forEach((tg) => set.add(tg));
  });

  const cards = [];
  blocks.forEach((b) => {
    if (!b || b.deleted_at || b.type !== 'flashcard') return;
    const doc = docById.get(b.document_id);
    if (!doc) return;

    const extra = decodeDataJson(b.data_json);
    const data = extra.data || {};
    if (!includeSuspended && data.suspended) return;

    const front = String(data.front ?? b.text ?? '').trim();
    const back = String(data.back ?? '').trim();
    if (!front && !back) return;

    const docTags = tagsByDoc.get(doc.id) || new Set();
    cards.push(makeReviewItem(b, doc, data, docTags, 'forward', today));
    if (data.bidirectional && front && back) {
      cards.push(makeReviewItem(b, doc, data, docTags, 'reverse', today));
    }
  });

  return filterFlashcards(cards, { dueOnly, documentId, tag, today });
}

/**
 * Pure aggregation of review stats and available decks (by document and #tag).
 * Lets callers keep stats live from an in-memory card list without re-scanning IndexedDB.
 */
export function buildFlashcardOverview(cards, today = dateTitle()) {
  const docsMap = new Map();
  const tagsMap = new Map();
  const stats = { total: cards.length, due: 0, newCount: 0, mastered: 0, reviewedToday: 0 };

  cards.forEach((c) => {
    const isDue = c.due <= today;
    if (isDue) stats.due += 1;
    if (c.stage === 'new') stats.newCount += 1;
    if (c.stage === 'mastered') stats.mastered += 1;
    if (c.last_reviewed_at && dateTitle(new Date(c.last_reviewed_at)) === today) {
      stats.reviewedToday += 1;
    }

    let dEntry = docsMap.get(c.documentId);
    if (!dEntry) {
      dEntry = { id: c.documentId, title: c.docTitle || '', total: 0, due: 0 };
      docsMap.set(c.documentId, dEntry);
    }
    dEntry.total += 1;
    if (isDue) dEntry.due += 1;

    c.tags.forEach((tg) => {
      let tEntry = tagsMap.get(tg);
      if (!tEntry) {
        tEntry = { tag: tg, total: 0, due: 0 };
        tagsMap.set(tg, tEntry);
      }
      tEntry.total += 1;
      if (isDue) tEntry.due += 1;
    });
  });

  return {
    stats,
    docDecks: [...docsMap.values()].sort((a, b) => b.due - a.due || a.title.localeCompare(b.title)),
    tagDecks: [...tagsMap.values()].sort((a, b) => b.due - a.due || a.tag.localeCompare(b.tag)),
  };
}

/** Aggregate review stats and available decks (by document and #tag). */
export async function getFlashcardOverview(today = dateTitle()) {
  const all = await listFlashcards({ dueOnly: false, includeSuspended: false, today });
  return buildFlashcardOverview(all, today);
}

function pickSched(src) {
  const out = {};
  if (src && typeof src === 'object') {
    SCHED_KEYS.forEach((k) => { if (k in src) out[k] = src[k]; });
  }
  return out;
}

function notifyDocChanged(docId) {
  if (!docId) return;
  emit('blocks-changed', { documentIds: new Set([docId]) });
  emit('local-change', { documentIds: new Set([docId]) });
}

/**
 * Save SM-2 review result to IndexedDB and queue a `block_update` sync op.
 * Returns `{ prevSched, prevDataJson, nextSched }`; pass `prevSched` to `undoFlashcardReview`.
 * Returns `null` when the block no longer exists.
 */
export async function recordFlashcardReview(blockId, grade, { dir = 'forward' } = {}) {
  const now = nowIso();
  let docId = null;
  let result = null;

  await transaction(['blocks', 'operations'], 'readwrite', async (s) => {
    const blk = await req(s.blocks.get(blockId));
    if (!blk || blk.deleted_at) return;
    docId = blk.document_id;

    const extra = decodeDataJson(blk.data_json);
    const prevData = extra.data || {};
    const isReverse = dir === 'reverse';
    const baseSched = isReverse ? (prevData.rev || {}) : prevData;
    const nextSched = scheduleSm2(baseSched, grade, new Date());

    const nextData = {
      ...prevData,
      front: prevData.front ?? blk.text ?? '',
      back: prevData.back ?? '',
    };
    if (isReverse) nextData.rev = nextSched;
    else Object.assign(nextData, nextSched);

    const dataJson = JSON.stringify({ ...extra, data: nextData });
    s.blocks.put({ ...blk, data_json: dataJson, updated_at: now });
    s.operations.put(makeOperation('block', blockId, 'block_update', { data_json: dataJson }, now));
    result = {
      prevSched: pickSched(baseSched),
      prevDataJson: blk.data_json ?? null,
      nextSched,
    };
  });

  notifyDocChanged(docId);
  return result;
}

/**
 * Revert one review by restoring only the scheduling fields captured in `prevSched`,
 * so any edits made to the card's text in the meantime are preserved.
 */
export async function undoFlashcardReview(blockId, prevSched, { dir = 'forward' } = {}) {
  if (!blockId) return false;
  const now = nowIso();
  let docId = null;

  await transaction(['blocks', 'operations'], 'readwrite', async (s) => {
    const blk = await req(s.blocks.get(blockId));
    if (!blk || blk.deleted_at) return;
    docId = blk.document_id;

    const extra = decodeDataJson(blk.data_json);
    const nextData = { ...(extra.data || {}) };
    const prev = pickSched(prevSched);
    if (dir === 'reverse') {
      if (Object.keys(prev).length) nextData.rev = prev;
      else delete nextData.rev;
    } else {
      SCHED_KEYS.forEach((k) => { delete nextData[k]; });
      Object.assign(nextData, prev);
    }
    const dataJson = JSON.stringify({ ...extra, data: nextData });
    s.blocks.put({ ...blk, data_json: dataJson, updated_at: now });
    s.operations.put(makeOperation('block', blockId, 'block_update', { data_json: dataJson }, now));
  });

  notifyDocChanged(docId);
  return Boolean(docId);
}

/** Toggle suspended state on a flashcard block (skips it in review queues). */
export async function setFlashcardSuspended(blockId, suspended) {
  const now = nowIso();
  let docId = null;

  await transaction(['blocks', 'operations'], 'readwrite', async (s) => {
    const blk = await req(s.blocks.get(blockId));
    if (!blk || blk.deleted_at) return;
    docId = blk.document_id;
    const extra = decodeDataJson(blk.data_json);
    const nextData = { ...(extra.data || {}) };
    if (suspended) nextData.suspended = true;
    else delete nextData.suspended;
    const dataJson = JSON.stringify({ ...extra, data: nextData });
    s.blocks.put({ ...blk, data_json: dataJson, updated_at: now });
    s.operations.put(makeOperation('block', blockId, 'block_update', { data_json: dataJson }, now));
  });

  notifyDocChanged(docId);
}
