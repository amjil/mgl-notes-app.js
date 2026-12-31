import { portal } from 'mgl-common-ui';
import { ensureDaily, findDailyByTitle, listDocuments } from '../services/notes.js';
import { firstSync } from '../sync/sync.js';
import { loggedIn } from '../session.js';
import { on } from '../events.js';
import { navigate } from '../router.js';
import { t } from '../i18n.js';
import { dailyTemplateLines } from '../prefs.js';
import { addDays, dateTitle, h, parseDateTitle, trapFocus } from '../util.js';
import { createBacklinksPanel } from '../ui/backlinks.js';
import { createNoteActions } from '../ui/note-actions.js';
import { mountNoteView } from './note-view.js';

function arrowSvg(dir) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const d = dir === 'left'
    ? 'M19 12H5M11 18l-6-6 6-6'
    : 'M5 12h14M13 6l6 6-6 6';
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', d);
  svg.append(p);
  return svg;
}

const FIRST_SYNC_WAIT_MS = 4000;

async function openCalendarPicker(initialDate, onPick, onRegisterClose) {
  const dailyDocs = await listDocuments({ type: 'daily' });
  const existingDates = new Set(dailyDocs.map((d) => d.title));

  let viewYear = initialDate.getFullYear();
  let viewMonth = initialDate.getMonth(); // 0-11
  const selectedKey = dateTitle(initialDate);
  const todayKey = dateTitle(new Date());

  const grid = h('div', { class: 'cal-picker__grid' });
  const monthLabel = h('span', { class: 'cal-picker__title' });

  let closed = false;
  let releaseTrap = () => {};
  const close = () => {
    if (closed) return;
    closed = true;
    onRegisterClose?.(null);
    window.removeEventListener('keydown', onKey, true);
    releaseTrap();
    backdrop.remove();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  };

  function renderMonth() {
    monthLabel.textContent = `${viewYear}-${String(viewMonth + 1).padStart(2, '0')}`;
    const firstDay = new Date(viewYear, viewMonth, 1).getDay();
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const cells = [];

    for (let i = 0; i < firstDay; i++) {
      cells.push(h('span', { class: 'cal-picker__cell is-pad' }));
    }
    for (let d = 1; d <= daysInMonth; d++) {
      const dt = new Date(viewYear, viewMonth, d);
      const key = dateTitle(dt);
      const hasNote = existingDates.has(key);
      const isSelected = key === selectedKey;
      const isTodayCell = key === todayKey;

      cells.push(h('button', {
        type: 'button',
        class: `cal-picker__cell${isSelected ? ' is-selected' : ''}${isTodayCell ? ' is-today' : ''}${hasNote ? ' has-note' : ''}`,
        onclick: () => {
          close();
          onPick(dt);
        },
      }, String(d)));
    }
    grid.replaceChildren(...cells);
  }

  const head = h('div', { class: 'cal-picker__head' },
    h('button', {
      type: 'button',
      class: 'btn btn--ghost cal-picker__nav',
      'aria-label': t('prevDay'),
      onclick: () => {
        viewMonth -= 1;
        if (viewMonth < 0) { viewMonth = 11; viewYear -= 1; }
        renderMonth();
      },
    }, '‹'),
    monthLabel,
    h('button', {
      type: 'button',
      class: 'btn btn--ghost cal-picker__nav',
      'aria-label': t('nextDay'),
      onclick: () => {
        viewMonth += 1;
        if (viewMonth > 11) { viewMonth = 0; viewYear += 1; }
        renderMonth();
      },
    }, '›'));

  const panel = h('div', {
    class: 'cal-picker',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': t('daily'),
    onclick: (e) => e.stopPropagation(),
  }, head, grid);

  const backdrop = h('div', {
    class: 'cmd-palette-backdrop',
    onclick: close,
  }, panel);

  renderMonth();
  onRegisterClose?.(close);
  window.addEventListener('keydown', onKey, true);
  portal(backdrop);
  releaseTrap = trapFocus(panel);
  (grid.querySelector('.is-selected, .is-today') || grid.querySelector('button'))?.focus();
}

/** Daily note for a date (default today); type "daily", title YYYY-MM-DD, not renamable. */
export async function mountToday(container, { params = [], query = {} } = {}) {
  const date = parseDateTitle(params[0]) || new Date();
  const title = dateTitle(date);
  const isToday = title === dateTitle();

  // Pull first so the daily note another device already created is reused.
  await Promise.race([firstSync(), new Promise((r) => setTimeout(r, FIRST_SYNC_WAIT_MS))]);
  if (!loggedIn()) return { destroy() {} };

  const existing = await findDailyByTitle(title);
  const doc = existing || await ensureDaily(title, { paragraphs: dailyTemplateLines() });
  const initialReading = Boolean(existing) && query.edit !== '1';

  let alive = true;
  let rollingOver = false;
  let closeCalendar = null;

  const go = (d) => navigate(`/today/${dateTitle(d)}`);
  let view = null;

  const actions = createNoteActions({
    documentId: doc.id,
    initialReading,
    getView: () => view,
  });

  const head = [
    h('h1', { class: 'page-head__title' }, isToday ? t('today') : t('daily')),
    h('button', {
      type: 'button',
      class: 'btn btn--ghost note-date mn-upright',
      onclick: () => {
        closeCalendar?.();
        void openCalendarPicker(date, go, (fn) => {
          closeCalendar = fn;
          if (!alive && fn) fn();
        });
      },
    }, title),
    h('div', { class: 'page-head__group' },
      h('button', { type: 'button', class: 'btn btn--ghost', title: t('prevDay'), onclick: () => go(addDays(date, -1)) },
        arrowSvg('left'), t('prevDay')),
      isToday ? null : h('button', { type: 'button', class: 'btn btn--ghost', onclick: () => navigate('/today') }, t('backToToday')),
      h('button', { type: 'button', class: 'btn btn--ghost', title: t('nextDay'), onclick: () => go(addDays(date, 1)) },
        arrowSvg('right'), t('nextDay'))),
    h('div', { class: 'note-view__spacer' }),
    actions.root,
  ];

  view = mountNoteView(container, {
    head,
    documentId: doc.id,
    focusBlockId: query.block || null,
    initialReading,
    onReadingChange: actions.syncReading,
  });
  const backlinks = createBacklinksPanel(title, { excludeDocumentId: doc.id });
  container.querySelector('.note-view')?.append(backlinks.root);
  const offLinks = on('blocks-changed', () => {
    if (alive) void backlinks.refresh();
  });

  const isDefaultTodayRoute = !params[0];

  const checkMidnightRollover = async () => {
    if (!alive || rollingOver || !isDefaultTodayRoute || document.visibilityState === 'hidden') return;
    const nowTitle = dateTitle(new Date());
    if (nowTitle !== title) {
      rollingOver = true;
      await view?.session?.flush?.();
      if (alive) navigate('/today', { replace: true });
    }
  };

  const midnightTimer = isDefaultTodayRoute
    ? setInterval(checkMidnightRollover, 60 * 1000)
    : 0;
  if (isDefaultTodayRoute) {
    document.addEventListener('visibilitychange', checkMidnightRollover);
  }

  return {
    async destroy() {
      alive = false;
      closeCalendar?.();
      actions.destroy();
      if (midnightTimer) clearInterval(midnightTimer);
      if (isDefaultTodayRoute) {
        document.removeEventListener('visibilitychange', checkMidnightRollover);
      }
      offLinks();
      backlinks.destroy?.();
      await view.destroy();
    },
  };
}
