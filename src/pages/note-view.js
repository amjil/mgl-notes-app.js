import { createEditorSession } from '../editor/session.js';
import { h } from '../util.js';

/**
 * Shared layout for a document: a vertical header column on the left,
 * the block editor (its own horizontal scroller) filling the rest.
 */
export function mountNoteView(container, {
  head,
  documentId,
  focusBlockId = null,
  initialReading = false,
  onReadingChange = null,
} = {}) {
  let reading = Boolean(initialReading);
  const editorHost = h('div', { class: 'note-view__editor' });
  const view = h('section', { class: `note-view${reading ? ' is-reading' : ''}` },
    h('header', { class: 'note-view__head', dataset: { mnScrollY: '' } }, head),
    editorHost);
  container.replaceChildren(view);

  const session = createEditorSession(editorHost, documentId, {
    focusBlockId,
    initialReadOnly: reading,
  });
  const scroller = editorHost.querySelector('.editor-content');
  let alive = true;

  // Deep-link ?block=... -> scroll the vertical column into view and flash it.
  session.ready.then(() => {
    if (!alive || !focusBlockId) return;
    const target = editorHost.querySelector(
      `.block-wrapper[data-block-id="${CSS.escape(focusBlockId)}"]`,
    );
    if (!target) return;
    target.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    target.classList.add('is-block-flash');
    setTimeout(() => target.classList.remove('is-block-flash'), 1600);
  });

  // mgl-common-ui leaves editable surfaces alone, so map the vertical wheel here.
  const onWheel = (e) => {
    if (e.ctrlKey || e.shiftKey || !scroller) return;
    if (Math.abs(e.deltaX) >= Math.abs(e.deltaY) || !e.deltaY) return;
    if (e.target.closest && e.target.closest('.mgl-cell, .mgl-code-block__pre, [data-mn-scroll-y]')) return;
    const delta = e.deltaMode === 1 ? e.deltaY * 24 : e.deltaY;
    const max = scroller.scrollWidth - scroller.clientWidth;
    if ((delta < 0 && scroller.scrollLeft <= 0) || (delta > 0 && scroller.scrollLeft >= max - 1)) return;
    scroller.scrollLeft += delta;
    e.preventDefault();
  };
  scroller?.addEventListener('wheel', onWheel, { passive: false });

  const onKey = (e) => {
    if (e.key === 'Escape' && !e.defaultPrevented && reading) {
      setReading(false);
    }
  };
  window.addEventListener('keydown', onKey);

  function setReading(on) {
    const next = Boolean(on);
    if (reading === next) return;
    reading = next;
    view.classList.toggle('is-reading', reading);
    session.setReadOnly(reading);
    onReadingChange?.(reading);
  }

  return {
    session,
    setReading,
    isReading: () => reading,
    async destroy(opts) {
      alive = false;
      window.removeEventListener('keydown', onKey);
      scroller?.removeEventListener('wheel', onWheel);
      await session.destroy(opts);
    },
  };
}
