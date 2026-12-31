/**
 * Shared header actions (Read/Edit toggle + `⋯` overflow menu) for editor & today pages.
 */
import { exportDocument, shareDocument } from '../services/export.js';
import { t } from '../i18n.js';
import { toast } from './toast.js';
import { h } from '../util.js';

export function createNoteActions({
  documentId,
  initialReading = false,
  getView,
  beforeExport = async () => { await getView()?.session?.flush?.(); },
  beforeExportItems = [],
  afterShareItems = [],
} = {}) {
  const readBtn = h('button', {
    type: 'button',
    class: 'btn btn--ghost note-read-btn',
    title: initialReading ? t('exitReading') : t('readingMode'),
    onclick: () => {
      const view = getView?.();
      if (view) view.setReading(!view.isReading());
    },
  }, initialReading ? t('exitReading') : t('readingMode'));

  const syncReading = (isReading) => {
    readBtn.textContent = isReading ? t('exitReading') : t('readingMode');
    readBtn.title = readBtn.textContent;
  };

  let more = null;
  const makeItem = ({ label, danger = false, onClick }) => h('button', {
    type: 'button',
    class: `note-more__item${danger ? ' note-more__item--danger' : ''}`,
    onclick: async () => {
      if (more) more.open = false;
      await onClick?.();
    },
  }, label);

  const exportItems = [
    {
      label: t('exportText'),
      onClick: async () => {
        await beforeExport();
        await exportDocument(documentId, 'text');
        toast(t('exportDone'));
      },
    },
    {
      label: t('exportHtml'),
      onClick: async () => {
        await beforeExport();
        await exportDocument(documentId, 'html');
        toast(t('exportDone'));
      },
    },
    {
      label: t('share'),
      onClick: async () => {
        try {
          await beforeExport();
          const shared = await shareDocument(documentId);
          if (!shared) toast(t('exportDone'));
        } catch (e) {
          if (e?.name !== 'AbortError') toast(t('shareFailed'), { kind: 'error' });
        }
      },
    },
  ];

  const menuItems = [
    ...beforeExportItems,
    ...exportItems,
    ...afterShareItems,
  ].map(makeItem);

  more = h('details', { class: 'note-more' },
    h('summary', { class: 'btn btn--ghost', title: t('more') }, '⋯'),
    h('div', { class: 'note-more__menu', dataset: { mnScrollX: '' } }, ...menuItems));

  const onOutsidePointer = (e) => {
    if (more.open && !more.contains(e.target)) more.open = false;
  };
  const onKeyDown = (e) => {
    if (e.key === 'Escape' && more.open) {
      e.preventDefault();
      more.open = false;
    }
  };
  document.addEventListener('pointerdown', onOutsidePointer, true);
  window.addEventListener('keydown', onKeyDown);

  return {
    root: h('div', { class: 'note-view__actions' }, readBtn, more),
    readBtn,
    more,
    syncReading,
    destroy() {
      document.removeEventListener('pointerdown', onOutsidePointer, true);
      window.removeEventListener('keydown', onKeyDown);
    },
  };
}
