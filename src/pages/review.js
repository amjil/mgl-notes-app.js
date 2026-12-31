/**
 * Spaced Repetition Review page (#/review).
 * Three-zone vertical-lr card layout + full-screen detail reader for narrow mobile screens.
 * Shortcuts: Space/Enter = Reveal, H = Hint, 1-4 = Grade, Z = Undo, Esc = Close detail.
 */
import { enhanceSelect, portal } from 'mgl-common-ui';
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
import { h, trapFocus } from '../util.js';

function svgIcon(paths, size = 14, { fill = 'none', stroke = 'currentColor', strokeWidth = '2' } = {}) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', fill);
  if (stroke) {
    svg.setAttribute('stroke', stroke);
    svg.setAttribute('stroke-width', strokeWidth);
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
  }
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

function createPauseIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('aria-hidden', 'true');
  for (const x of ['6', '14']) {
    const rect = document.createElementNS(ns, 'rect');
    rect.setAttribute('x', x);
    rect.setAttribute('y', '5');
    rect.setAttribute('width', '4');
    rect.setAttribute('height', '14');
    rect.setAttribute('rx', '1');
    svg.append(rect);
  }
  return svg;
}

function createUndoIcon() {
  return svgIcon(['M9 14 4 9l5-5', 'M20 20v-7a4 4 0 0 0-4-4H4'], 15);
}

function createExpandIcon() {
  return svgIcon(['M15 3h6v6', 'M9 21H3v-6', 'M21 3l-7 7', 'M3 21l7-7'], 13, { strokeWidth: '1.9' });
}

function createCloseIcon() {
  return svgIcon(['M18 6 6 18', 'M6 6l12 12'], 16);
}

function mapWheelToHorizontal(scroller, e) {
  if (e.ctrlKey || e.shiftKey || !scroller) return;
  if (Math.abs(e.deltaX) >= Math.abs(e.deltaY) || !e.deltaY) return;
  const delta = e.deltaMode === 1 ? e.deltaY * 24 : e.deltaY;
  const max = scroller.scrollWidth - scroller.clientWidth;
  if (max <= 1) return;
  if ((delta < 0 && scroller.scrollLeft <= 0) || (delta > 0 && scroller.scrollLeft >= max - 1)) return;
  scroller.scrollLeft += delta;
  e.preventDefault();
}

export function mountReview(container) {
  let allCards = [];
  let queue = [];
  let index = 0;
  let revealed = false;
  let hintShown = false;
  let practiceAll = false;
  let deckFilter = { kind: 'all', value: '' };
  let alive = true;
  let busy = false;
  let mutationSeq = 0;
  let selectApi = null;

  // Full-screen detail reader state
  let detailApi = null; // { close, render }

  const firstTry = new Map();
  const undoStack = [];

  const progressEl = h('span', { class: 'note-date mn-upright review-progress-text' }, '0 / 0');
  const statsEl = h('div', { class: 'review-stats' });
  const deckSelectHost = h('div', { class: 'review-deck-host' });

  const undoBtn = h('button', {
    type: 'button',
    class: 'btn btn--ghost review-undo',
    title: `${t('undo')} (Z)`,
    'aria-label': t('undo'),
    disabled: true,
    onclick: () => void handleUndo(),
  }, createUndoIcon());

  const stage = h('div', { class: 'review-stage' });

  const head = h('header', { class: 'note-view__head review-head', dataset: { mnScrollY: '' } },
    h('h1', { class: 'page-head__title' }, t('review')),
    progressEl,
    deckSelectHost,
    statsEl,
    h('div', { class: 'note-view__spacer' }),
    undoBtn);

  const body = h('section', { class: 'note-view__body review-body' }, stage);

  container.replaceChildren(h('div', { class: 'note-view review-view' }, head, body));

  const onStageWheel = (e) => {
    const scroller = e.target.closest?.('.review-card__content');
    if (scroller) mapWheelToHorizontal(scroller, e);
  };
  stage.addEventListener('wheel', onStageWheel, { passive: false });

  function closeDetail() {
    if (!detailApi) return;
    const api = detailApi;
    detailApi = null;
    api.close();
  }

  function openDetail(focusSection = 'front') {
    const card = queue[index];
    if (!card) return;
    if (detailApi) {
      detailApi.render(focusSection);
      return;
    }

    const headEl = h('header', { class: 'review-detail__head', dataset: { mnScrollY: '' } });
    const contentEl = h('div', { class: 'review-detail__body' });
    contentEl.addEventListener('wheel', (e) => mapWheelToHorizontal(contentEl, e), { passive: false });

    const panel = h('div', {
      class: 'review-detail',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': t('reviewDetail'),
      onclick: (e) => e.stopPropagation(),
    }, headEl, contentEl);

    const backdrop = h('div', {
      class: 'review-detail-backdrop',
      onclick: () => closeDetail(),
    }, panel);

    portal(backdrop);
    const releaseTrap = trapFocus(panel);

    const renderDetail = (targetSection = null) => {
      const cur = queue[index];
      if (!cur) {
        closeDetail();
        return;
      }

      const closeBtn = h('button', {
        type: 'button',
        class: 'btn btn--ghost review-detail__close',
        title: t('close'),
        'aria-label': t('close'),
        onclick: () => closeDetail(),
      }, createCloseIcon());

      const jumpBtn = (sec, label) => h('button', {
        type: 'button',
        class: `btn btn--ghost review-detail__jump${targetSection === sec ? ' is-active' : ''}`,
        onclick: () => {
          const el = contentEl.querySelector(`[data-detail-sec="${sec}"]`);
          el?.scrollIntoView?.({ behavior: 'smooth', inline: 'start', block: 'nearest' });
        },
      }, label);

      const sourceLink = h('a', {
        class: 'review-detail__source',
        href: docHref({ id: cur.documentId, type: cur.docType, title: cur.docTitle, blockId: cur.blockId }),
        title: cur.docTitle || t('untitled'),
        onclick: () => closeDetail(),
      }, cur.docTitle || t('untitled'));

      const revealBtn = !revealed
        ? h('button', {
          type: 'button',
          class: 'btn btn--primary review-detail__reveal',
          onclick: () => revealCurrent(),
        }, t('reviewShowAnswer'))
        : null;

      headEl.replaceChildren(
        ...[
          closeBtn,
          jumpBtn('front', cur.dir === 'reverse' ? 'A' : 'Q'),
          cur.hint && hintShown ? jumpBtn('hint', '?') : null,
          revealed ? jumpBtn('back', cur.dir === 'reverse' ? 'Q' : 'A') : null,
          sourceLink,
          h('div', { class: 'note-view__spacer' }),
          revealBtn,
        ].filter(Boolean),
      );

      const frontSec = h('section', { class: 'review-detail__sec review-detail__sec--front', dataset: { detailSec: 'front' } },
        h('span', { class: 'review-card__side-tag' }, cur.dir === 'reverse' ? 'A' : 'Q'),
        h('div', { class: 'review-detail__text' }, cur.front || t('empty')));

      const hintSec = cur.hint
        ? (hintShown
          ? h('section', { class: 'review-detail__sec review-detail__sec--hint', dataset: { detailSec: 'hint' } },
            h('span', { class: 'review-card__side-tag review-card__side-tag--hint' }, '?'),
            h('div', { class: 'review-detail__text' }, cur.hint))
          : h('button', {
            type: 'button',
            class: 'btn btn--ghost review-detail__hint-btn',
            onclick: () => {
              hintShown = true;
              render();
              renderDetail('hint');
            },
          }, h('span', { class: 'btn__icon' }, '?'), t('fcHint')))
        : null;

      const backSec = revealed
        ? h('section', { class: 'review-detail__sec review-detail__sec--back', dataset: { detailSec: 'back' } },
          h('span', { class: 'review-card__side-tag review-card__side-tag--back' }, cur.dir === 'reverse' ? 'Q' : 'A'),
          h('div', { class: 'review-detail__text' }, cur.back || t('empty')))
        : null;

      contentEl.replaceChildren(...[frontSec, hintSec, backSec].filter(Boolean));

      if (targetSection) {
        requestAnimationFrame(() => {
          const el = contentEl.querySelector(`[data-detail-sec="${targetSection}"]`);
          el?.scrollIntoView?.({ behavior: 'auto', inline: 'start', block: 'nearest' });
        });
      }
    };

    detailApi = {
      render: renderDetail,
      close() {
        releaseTrap();
        backdrop.remove();
      },
    };

    renderDetail(focusSection);
    headEl.querySelector('.review-detail__close')?.focus?.();
  }

  function syncUndoBtn() {
    undoBtn.disabled = undoStack.length === 0;
  }

  function renderOverview() {
    const { stats, docDecks, tagDecks } = buildFlashcardOverview(allCards);
    statsEl.replaceChildren(
      h('span', { class: 'review-stat review-stat--due' },
        h('span', { class: 'review-stat__dot', 'aria-hidden': 'true' }),
        h('span', { class: 'review-stat__num mn-upright' }, String(stats.due)),
        h('span', { class: 'review-stat__lbl' }, t('reviewDue'))),
      h('span', { class: 'review-stat review-stat--new' },
        h('span', { class: 'review-stat__dot', 'aria-hidden': 'true' }),
        h('span', { class: 'review-stat__num mn-upright' }, String(stats.newCount)),
        h('span', { class: 'review-stat__lbl' }, t('reviewNew'))),
      h('span', { class: 'review-stat review-stat--done' },
        h('span', { class: 'review-stat__dot', 'aria-hidden': 'true' }),
        h('span', { class: 'review-stat__num mn-upright' }, String(stats.reviewedToday)),
        h('span', { class: 'review-stat__lbl' }, t('today'))),
    );

    selectApi?.destroy?.();
    selectApi = null;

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
    closeDetail();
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
    closeDetail();
    index = nextIndex;
    revealed = false;
    hintShown = false;
    syncUndoBtn();
    renderOverview();
    render();
  }

  function revealCurrent() {
    if (revealed || index >= queue.length) return;
    revealed = true;
    render();
    if (detailApi) {
      detailApi.render('back');
    } else {
      requestAnimationFrame(() => {
        const back = stage.querySelector('.review-card__back');
        back?.scrollIntoView?.({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
      });
    }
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
        closeDetail();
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
      closeDetail();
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
    closeDetail();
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

  function makeSectionBar(tagText, tagCls, sectionKey) {
    return h('div', { class: 'review-card__sec-bar' },
      h('span', { class: `review-card__side-tag ${tagCls}`.trim() }, tagText),
      h('button', {
        type: 'button',
        class: 'review-card__expand',
        title: t('reviewDetail'),
        'aria-label': t('reviewDetail'),
        onclick: (e) => {
          e.stopPropagation();
          openDetail(sectionKey);
        },
      }, createExpandIcon()));
  }

  function maybeOpenDetail(sectionKey, e) {
    if (!revealed) return;
    if (e.target.closest?.('a, button')) return;
    if (window.getSelection?.()?.toString()) return;
    openDetail(sectionKey);
  }

  function render() {
    const total = queue.length;
    if (index >= total) {
      renderDone(total);
      return;
    }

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

    const metaSpine = h('div', { class: 'review-card__meta' },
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
      }, createPauseIcon()));

    const frontEl = h('div', {
      class: `review-card__front${revealed ? ' is-expandable' : ''}`,
      onclick: (e) => maybeOpenDetail('front', e),
    },
      makeSectionBar(card.dir === 'reverse' ? 'A' : 'Q', '', 'front'),
      h('div', { class: 'review-card__text' }, card.front || t('empty')));

    let hintEl = null;
    if (card.hint) {
      hintEl = hintShown
        ? h('div', {
          class: `review-card__hint${revealed ? ' is-expandable' : ''}`,
          onclick: (e) => maybeOpenDetail('hint', e),
        },
          makeSectionBar('?', 'review-card__side-tag--hint', 'hint'),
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
        }, h('span', { class: 'btn__icon' }, '?'), t('fcHint'));
    }

    const backEl = revealed
      ? h('div', {
        class: 'review-card__back is-expandable',
        onclick: (e) => maybeOpenDetail('back', e),
      },
        makeSectionBar(card.dir === 'reverse' ? 'Q' : 'A', 'review-card__side-tag--back', 'back'),
        h('div', { class: 'review-card__text' }, card.back || t('empty')))
      : null;

    const contentArea = h('div', {
      class: 'review-card__content',
      onclick: (e) => {
        if (revealed) return;
        if (e.target.closest?.('a, button')) return;
        revealCurrent();
      },
    }, frontEl, hintEl, backEl);

    const dock = h('div', { class: 'review-card__dock' },
      !revealed
        ? h('div', { class: 'review-card__reveal-wrap' },
          h('button', {
            type: 'button',
            class: 'btn btn--primary review-card__reveal',
            onclick: (e) => {
              e.stopPropagation();
              revealCurrent();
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
              h('span', { class: 'review-grade-btn__key', 'aria-hidden': 'true' }, key),
              h('span', { class: 'review-grade-btn__label' }, label),
              h('span', { class: 'review-grade-btn__days' }, formatInterval(preview.interval)));
          })));

    const cardEl = h('article', {
      class: `review-card${revealed ? ' is-revealed' : ''}`,
    },
      progressBar,
      metaSpine,
      contentArea,
      dock);

    stage.replaceChildren(cardEl);
  }

  const onKey = (e) => {
    if (e.key === 'Escape' && detailApi) {
      e.preventDefault();
      e.stopPropagation();
      closeDetail();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
    if ((e.key === 'z' || e.key === 'Z') && undoStack.length && !detailApi) {
      e.preventDefault();
      void handleUndo();
      return;
    }
    if (index >= queue.length) return;
    if (!revealed && (e.key === ' ' || e.key === 'Enter')) {
      e.preventDefault();
      revealCurrent();
    } else if (!revealed && (e.key === 'h' || e.key === 'H') && queue[index]?.hint && !hintShown) {
      e.preventDefault();
      hintShown = true;
      render();
      detailApi?.render('hint');
    } else if (revealed && ['1', '2', '3', '4'].includes(e.key)) {
      e.preventDefault();
      void gradeCurrent(Number(e.key) - 1);
    }
  };

  const offDocs = on('documents-changed', () => {
    if (alive && !busy) void loadAll({ resetQueue: false });
  });

  window.addEventListener('keydown', onKey, true);
  void loadAll();

  return {
    destroy() {
      alive = false;
      closeDetail();
      selectApi?.destroy?.();
      offDocs();
      stage.removeEventListener('wheel', onStageWheel);
      window.removeEventListener('keydown', onKey, true);
    },
  };
}
