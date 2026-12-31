/**
 * Spaced Repetition Review page (#/review).
 * Features:
 *   - Deck filtering (All / by Document / by #tag)
 *   - Live due / new / reviewed-today counters, thin progress bar
 *   - Tap-to-reveal answer, optional Hint reveal, bidirectional indicator
 *   - Deep-link source jump (?block=...) to edit the card in place
 *   - Undo (Z) for accidental grades + session summary report
 * Shortcuts: Space/Enter = Reveal, H = Hint, 1-4 = Grade, Z = Undo.
 *
 * All cards are loaded once into memory; grading, undo and suspend update that list locally,
 * so counters stay live without re-scanning IndexedDB after every answer.
 */
import { enhanceSelect } from 'mgl-common-ui';
import {
  applySchedToCard,
  buildFlashcardOverview,
  filterFlashcards,
  formatInterval,
  listFlashcards,
  recordFlashcardReview,
  scheduleSm2,
  setFlashcardSuspended,
  undoFlashcardReview,
} from '../services/flashcards.js';
import { on } from '../events.js';
import { docHref } from '../router.js';
import { t } from '../i18n.js';
import { toast } from '../ui/toast.js';
import { h } from '../util.js';

function pauseIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('aria-hidden', 'true');
  for (const x of ['6', '14']) {
    const r = document.createElementNS(ns, 'rect');
    r.setAttribute('x', x);
    r.setAttribute('y', '5');
    r.setAttribute('width', '4');
    r.setAttribute('height', '14');
    r.setAttribute('rx', '1');
    svg.append(r);
  }
  return svg;
}

export function mountReview(container) {
  let allCards = []; // every non-suspended review item (source of truth for counters)
  let queue = [];
  let index = 0;
  let revealed = false;
  let hintShown = false;
  let practiceAll = false;
  let deckFilter = { kind: 'all', value: '' }; // kind: 'all' | 'doc' | 'tag'
  let alive = true;
  let busy = false;
  let mutationSeq = 0; // bumps on every local change; lets stale background refreshes be dropped
  let selectApi = null;

  // Session telemetry & undo history
  const firstTry = new Map(); // card key -> passed on the first attempt this session
  const undoStack = []; // [{ card, index, prevSched, grade, readded, firstAttempt }]

  const progressEl = h('span', { class: 'note-date mn-upright' }, '0 / 0');
  const statsEl = h('div', { class: 'review-stats' });
  const deckSelectHost = h('div', { class: 'review-deck-host' });

  const undoBtn = h('button', {
    type: 'button',
    class: 'btn review-undo',
    title: `${t('undo')} (Z)`,
    disabled: true,
    onclick: () => void handleUndo(),
  }, '↶');

  const stage = h('div', { class: 'review-stage' });

  const head = h('header', { class: 'note-view__head', dataset: { mnScrollY: '' } },
    h('h1', { class: 'page-head__title' }, t('review')),
    progressEl,
    deckSelectHost,
    statsEl,
    undoBtn);

  const body = h('section', { class: 'page mn-surface note-view__body' },
    h('div', { class: 'page-inner mn-columns' }, stage));

  container.replaceChildren(h('div', { class: 'note-view' }, head, body));

  function syncUndoBtn() {
    undoBtn.disabled = undoStack.length === 0;
  }

  function renderOverview() {
    const { stats, docDecks, tagDecks } = buildFlashcardOverview(allCards);
    statsEl.replaceChildren(
      h('span', { class: 'review-stat review-stat--due' },
        h('span', { class: 'review-stat__num mn-upright' }, String(stats.due)),
        h('span', { class: 'review-stat__lbl' }, t('reviewDue'))),
      h('span', { class: 'review-stat review-stat--new' },
        h('span', { class: 'review-stat__num mn-upright' }, String(stats.newCount)),
        h('span', { class: 'review-stat__lbl' }, t('reviewNew'))),
      h('span', { class: 'review-stat review-stat--done' },
        h('span', { class: 'review-stat__num mn-upright' }, String(stats.reviewedToday)),
        h('span', { class: 'review-stat__lbl' }, t('today'))),
    );

    selectApi?.destroy?.();
    selectApi = null;

    // Drop a stale filter whose deck no longer exists (e.g. all its cards were suspended).
    if (deckFilter.kind === 'doc' && !docDecks.some((d) => d.id === deckFilter.value)) {
      deckFilter = { kind: 'all', value: '' };
    } else if (deckFilter.kind === 'tag' && !tagDecks.some((d) => d.tag === deckFilter.value)) {
      deckFilter = { kind: 'all', value: '' };
    }

    const curValue = deckFilter.kind === 'all' ? 'all' : `${deckFilter.kind}:${deckFilter.value}`;
    const options = [
      h('option', { value: 'all', selected: curValue === 'all' }, `${t('all')} (${stats.due}/${stats.total})`),
      ...docDecks.map((d) => h('option', {
        value: `doc:${d.id}`,
        selected: curValue === `doc:${d.id}`,
      }, `${d.title || t('untitled')} (${d.due}/${d.total})`)),
      ...tagDecks.map((tg) => h('option', {
        value: `tag:${tg.tag}`,
        selected: curValue === `tag:${tg.tag}`,
      }, `#${tg.tag} (${tg.due}/${tg.total})`)),
    ];

    const select = h('select', {
      class: 'mn-select review-deck-select',
      'aria-label': t('reviewDeck'),
      onchange: () => {
        const val = select.value;
        if (val === 'all') deckFilter = { kind: 'all', value: '' };
        else if (val.startsWith('doc:')) deckFilter = { kind: 'doc', value: val.slice(4) };
        else if (val.startsWith('tag:')) deckFilter = { kind: 'tag', value: val.slice(4) };
        practiceAll = false;
        rebuildQueue();
      },
    }, ...options);

    deckSelectHost.replaceChildren(select);
    selectApi = enhanceSelect(select, { portal: true });
  }

  function rebuildQueue() {
    queue = filterFlashcards(allCards, {
      dueOnly: !practiceAll,
      documentId: deckFilter.kind === 'doc' ? deckFilter.value : '',
      tag: deckFilter.kind === 'tag' ? deckFilter.value : '',
    });
    index = 0;
    revealed = false;
    hintShown = false;
    undoStack.length = 0;
    firstTry.clear();
    syncUndoBtn();
    render();
  }

  async function loadAll({ resetQueue = true } = {}) {
    const seq = mutationSeq;
    const cards = await listFlashcards({ dueOnly: false });
    if (!alive || seq !== mutationSeq) return;
    allCards = cards;
    renderOverview();
    if (resetQueue) rebuildQueue();
  }

  function replaceInAll(card) {
    const i = allCards.findIndex((c) => c.key === card.key);
    if (i !== -1) allCards[i] = card;
  }

  function advance(nextIndex) {
    index = nextIndex;
    revealed = false;
    hintShown = false;
    syncUndoBtn();
    renderOverview();
    render();
  }

  async function gradeCurrent(grade) {
    if (busy) return;
    const card = queue[index];
    if (!card) return;
    busy = true;
    try {
      const res = await recordFlashcardReview(card.blockId, grade, { dir: card.dir });
      if (!alive) return;
      mutationSeq += 1;

      if (!res) {
        // Block was deleted elsewhere: drop it from the session.
        allCards = allCards.filter((c) => c.blockId !== card.blockId);
        queue = queue.filter((c, i) => i < index || c.blockId !== card.blockId);
        renderOverview();
        render();
        return;
      }

      const updated = applySchedToCard(card, res.nextSched);
      replaceInAll(updated);

      let readded = false;
      if (grade === 0) {
        // Re-queue a failed card a few slots later (or at the end) so it is retried this session.
        queue.splice(Math.min(queue.length, index + 4), 0, updated);
        readded = true;
      }
      const firstAttempt = !firstTry.has(card.key);
      if (firstAttempt) firstTry.set(card.key, grade > 0);
      undoStack.push({ card, index, prevSched: res.prevSched, grade, readded, firstAttempt });
      advance(index + 1);
    } finally {
      busy = false;
    }
  }

  async function handleUndo() {
    if (busy || !undoStack.length) return;
    busy = true;
    try {
      const last = undoStack.pop();
      await undoFlashcardReview(last.card.blockId, last.prevSched, { dir: last.card.dir });
      if (!alive) return;
      mutationSeq += 1;
      replaceInAll(last.card);
      if (last.readded) {
        const dupIdx = queue.findIndex((c, i) => i > last.index && c.key === last.card.key);
        if (dupIdx !== -1) queue.splice(dupIdx, 1);
      }
      if (last.firstAttempt) firstTry.delete(last.card.key);
      advance(last.index);
    } finally {
      busy = false;
    }
  }

  async function handleSuspendCurrent() {
    const card = queue[index];
    if (!card || busy) return;
    busy = true;
    try {
      await setFlashcardSuspended(card.blockId, true);
      if (!alive) return;
      mutationSeq += 1;
      allCards = allCards.filter((c) => c.blockId !== card.blockId);
      queue = queue.filter((c, i) => i < index || c.blockId !== card.blockId);
      for (let i = undoStack.length - 1; i >= 0; i -= 1) {
        if (undoStack[i].card.blockId === card.blockId) undoStack.splice(i, 1);
      }
      syncUndoBtn();
      revealed = false;
      hintShown = false;
      toast(t('fcSuspended'));
      renderOverview();
      render();
    } finally {
      busy = false;
    }
  }

  function renderDone(total) {
    progressEl.textContent = `${total} / ${total}`;
    const reviewed = firstTry.size;
    const passed = [...firstTry.values()].filter(Boolean).length;
    const accuracy = reviewed > 0 ? Math.round((passed / reviewed) * 100) : 0;

    stage.replaceChildren(
      h('div', { class: 'review-done' },
        h('div', { class: 'review-done__badge', 'aria-hidden': 'true' }, '✓'),
        h('p', { class: 'review-done__title' }, t('reviewDone')),
        reviewed > 0
          ? h('div', { class: 'review-done__summary' },
            h('span', { class: 'chip' }, `${t('review')}: ${reviewed}`),
            h('span', { class: 'chip is-active' }, `${t('reviewAccuracy')}: ${accuracy}%`))
          : null,
        h('div', { class: 'page-head__group' },
          h('button', {
            type: 'button',
            class: 'btn btn--primary',
            onclick: () => {
              practiceAll = true;
              rebuildQueue();
            },
          }, t('reviewAll')),
          deckFilter.kind !== 'all'
            ? h('button', {
              type: 'button',
              class: 'btn btn--ghost',
              onclick: () => {
                deckFilter = { kind: 'all', value: '' };
                practiceAll = false;
                renderOverview();
                rebuildQueue();
              },
            }, t('all'))
            : null)),
    );
  }

  function render() {
    const total = queue.length;
    if (index >= total) {
      renderDone(total);
      return;
    }

    // Progress: count the current card as half-done once its answer is revealed.
    const pct = total > 0
      ? Math.min(100, Math.round(((index + (revealed ? 0.5 : 0)) / total) * 100))
      : 100;
    progressEl.textContent = `${index + 1} / ${total}`;
    const card = queue[index];

    const progressBar = h('div', { class: 'review-progress', 'aria-hidden': 'true' },
      h('div', { class: 'review-progress__fill', style: `width: ${pct}%` }));

    const stageLabel = card.stage === 'new'
      ? t('reviewNew')
      : card.stage === 'mastered'
        ? t('reviewMastered')
        : t('reviewDue');

    const metaHead = h('div', { class: 'review-card__meta' },
      h('a', {
        class: 'review-card__source',
        href: docHref({ id: card.documentId, type: card.docType, title: card.docTitle, blockId: card.blockId }),
        title: card.docTitle || t('untitled'),
      }, card.docTitle || t('untitled')),
      h('span', { class: `review-pill review-pill--${card.stage}` }, stageLabel),
      card.dir === 'reverse'
        ? h('span', { class: 'review-pill review-pill--rev' }, '⇄')
        : null,
      h('button', {
        type: 'button',
        class: 'btn btn--ghost review-card__suspend',
        title: t('fcSuspend'),
        'aria-label': t('fcSuspend'),
        onclick: (e) => {
          e.stopPropagation();
          void handleSuspendCurrent();
        },
      }, pauseIcon()));

    const frontEl = h('div', { class: 'review-card__front' },
      h('span', { class: 'review-card__side-tag' }, card.dir === 'reverse' ? 'A' : 'Q'),
      h('div', { class: 'review-card__text' }, card.front || t('empty')));

    let hintEl = null;
    if (card.hint) {
      hintEl = hintShown
        ? h('div', { class: 'review-card__hint' },
          h('span', { class: 'review-card__side-tag review-card__side-tag--hint' }, '?'),
          h('div', { class: 'review-card__hint-text' }, card.hint))
        : h('button', {
          type: 'button',
          class: 'btn btn--ghost review-card__hint-btn',
          title: 'H',
          onclick: (e) => {
            e.stopPropagation();
            hintShown = true;
            render();
          },
        }, `? ${t('fcHint')}`);
    }

    const backEl = revealed
      ? h('div', { class: 'review-card__back' },
        h('span', { class: 'review-card__side-tag review-card__side-tag--back' }, card.dir === 'reverse' ? 'Q' : 'A'),
        h('div', { class: 'review-card__text' }, card.back || t('empty')))
      : null;

    const actions = !revealed
      ? h('div', { class: 'review-card__reveal-wrap' },
        h('button', {
          type: 'button',
          class: 'btn btn--primary review-card__reveal',
          onclick: (e) => {
            e.stopPropagation();
            revealed = true;
            render();
          },
        }, t('reviewShowAnswer')),
        h('span', { class: 'review-card__kbd', 'aria-hidden': 'true' }, 'Space'))
      : h('div', { class: 'review-card__grades' },
        ...[
          { grade: 0, key: '1', label: t('gradeAgain'), cls: 'review-grade-btn--again' },
          { grade: 1, key: '2', label: t('gradeHard'), cls: 'review-grade-btn--hard' },
          { grade: 2, key: '3', label: t('gradeGood'), cls: 'review-grade-btn--good' },
          { grade: 3, key: '4', label: t('gradeEasy'), cls: 'review-grade-btn--easy' },
        ].map(({ grade, key, label, cls }) => {
          const preview = scheduleSm2(card, grade);
          return h('button', {
            type: 'button',
            class: `btn review-grade-btn ${cls}`,
            onclick: (e) => {
              e.stopPropagation();
              void gradeCurrent(grade);
            },
          },
            h('span', { class: 'review-grade-btn__key' }, key),
            h('span', { class: 'review-grade-btn__label' }, label),
            h('span', { class: 'review-grade-btn__days' }, formatInterval(preview.interval)));
        }));

    const cardEl = h('article', {
      class: `review-card${revealed ? ' is-revealed' : ''}`,
      onclick: (e) => {
        if (revealed) return;
        if (e.target.closest?.('a, button')) return;
        revealed = true;
        render();
      },
    },
      progressBar,
      metaHead,
      frontEl,
      hintEl,
      backEl,
      actions);

    stage.replaceChildren(cardEl);
  }

  const onKey = (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
    if ((e.key === 'z' || e.key === 'Z') && undoStack.length) {
      e.preventDefault();
      void handleUndo();
      return;
    }
    if (index >= queue.length) return;
    if (!revealed && (e.key === ' ' || e.key === 'Enter')) {
      e.preventDefault();
      revealed = true;
      render();
    } else if (!revealed && (e.key === 'h' || e.key === 'H') && queue[index]?.hint && !hintShown) {
      e.preventDefault();
      hintShown = true;
      render();
    } else if (revealed && ['1', '2', '3', '4'].includes(e.key)) {
      e.preventDefault();
      void gradeCurrent(Number(e.key) - 1);
    }
  };

  // Refresh counters when documents change elsewhere (sync/edit) without disturbing the session queue.
  const offDocs = on('documents-changed', () => {
    if (alive && !busy) void loadAll({ resetQueue: false });
  });

  window.addEventListener('keydown', onKey);
  void loadAll();

  return {
    destroy() {
      alive = false;
      selectApi?.destroy?.();
      offDocs();
      window.removeEventListener('keydown', onKey);
    },
  };
}
