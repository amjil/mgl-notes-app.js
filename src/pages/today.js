import { portal } from 'mgl-common-ui';
import { ensureDaily, findDailyByTitle, listDocuments } from '../services/notes.js';
import { exportDocument, shareDocument } from '../services/export.js';
import { firstSync } from '../sync/sync.js';
import { loggedIn } from '../session.js';
import { on } from '../events.js';
import { navigate } from '../router.js';
import { t } from '../i18n.js';
import { dailyTemplateLines } from '../prefs.js';
import { addDays, dateTitle, h, parseDateTitle, trapFocus } from '../util.js';
import { createBacklinksPanel } from '../ui/backlinks.js';
import { toast } from '../ui/toast.js';
import { mountNoteView } from './note-view.js';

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

  const readBtn = h('button', {
    type: 'button',
    class: 'btn btn--ghost note-read-btn',
    title: initialReading ? t('exitReading') : t('readingMode'),
    onclick: () => {
      if (!view) return;
      view.setReading(!view.isReading());
    },
  }, initialReading ? t('exitReading') : t('readingMode'));

  const syncReadButton = (isReading) => {
    readBtn.textContent = isReading ? t('exitReading') : t('readingMode');
    readBtn.title = readBtn.textContent;
  };

  const more = h('details', { class: 'note-more' },
    h('summary', { class: 'btn btn--ghost', title: t('more') }, '⋯'),
    h('div', { class: 'note-more__menu', dataset: { mnScrollX: '' } },
      h('button', {
        type: 'button',
        class: 'note-more__item',
        onclick: async () => {
          more.open = false;
          await view?.session?.flush?.();
          await exportDocument(doc.id, 'text');
          toast(t('exportDone'));
        },
      }, t('exportText')),
      h('button', {
        type: 'button',
        class: 'note-more__item',
        onclick: async () => {
          more.open = false;
          await view?.session?.flush?.();
          await exportDocument(doc.id, 'html');
          toast(t('exportDone'));
        },
      }, t('exportHtml')),
      h('button', {
        type: 'button',
        class: 'note-more__item',
        onclick: async () => {
          more.open = false;
          try {
            await view?.session?.flush?.();
            const shared = await shareDocument(doc.id);
            if (!shared) toast(t('exportDone'));
          } catch (e) {
            if (e?.name !== 'AbortError') toast(t('shareFailed'), { kind: 'error' });
          }
        },
      }, t('share'))));

  const onOutsideMorePointer = (e) => {
    if (more.open && !more.contains(e.target)) more.open = false;
  };
  const onMoreEsc = (e) => {
    if (e.key === 'Escape' && more.open) {
      e.preventDefault();
      more.open = false;
    }
  };
  document.addEventListener('pointerdown', onOutsideMorePointer, true);
  window.addEventListener('keydown', onMoreEsc);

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
        h('span', { class: 'btn__icon' }, '←'), t('prevDay')),
      isToday ? null : h('button', { type: 'button', class: 'btn btn--ghost', onclick: () => navigate('/today') }, t('backToToday')),
      h('button', { type: 'button', class: 'btn btn--ghost', title: t('nextDay'), onclick: () => go(addDays(date, 1)) },
        h('span', { class: 'btn__icon' }, '→'), t('nextDay'))),
    h('div', { class: 'note-view__spacer' }),
    h('div', { class: 'note-view__actions' }, readBtn, more),
  ];

  view = mountNoteView(container, {
    head,
    documentId: doc.id,
    focusBlockId: query.block || null,
    initialReading,
    onReadingChange: syncReadButton,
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
      document.removeEventListener('pointerdown', onOutsideMorePointer, true);
      window.removeEventListener('keydown', onMoreEsc);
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
