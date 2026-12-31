import { portal } from 'mgl-common-ui';
import {
  createDocument,
  deleteDocument,
  getDocument,
  listChildDocuments,
  listDocumentExcerpts,
  listDocuments,
  moveDocument,
  updateDocumentTitle,
} from '../services/notes.js';
import { pickAndImportDocument } from '../services/export.js';
import { createNoteActions } from '../ui/note-actions.js';
import { attachFieldIme, commitPending, dismissActiveComposition } from '../ime/index.js';
import { on } from '../events.js';
import { navigate } from '../router.js';
import { isConflictTitle, t } from '../i18n.js';
import { confirmDialog } from '../ui/confirm.js';
import { createBacklinksPanel } from '../ui/backlinks.js';
import { toast } from '../ui/toast.js';
import { isQuotaError } from '../db/idb.js';
import { debounce, h, shortDate, trapFocus } from '../util.js';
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

const TITLE_DEBOUNCE_MS = 600;

export async function mountEditor(container, { params = [], query = {} } = {}) {
  const id = params[0];
  const doc = id ? await getDocument(id) : null;
  if (!doc || doc.deleted_at) {
    container.replaceChildren(h('section', { class: 'page mn-surface' },
      h('div', { class: 'page-inner mn-columns' },
        h('p', { class: 'doc-list__empty' }, t('empty')),
        h('a', { class: 'btn', href: '#/documents' }, t('back')))));
    return { destroy() {} };
  }
  if (doc.type === 'daily') {
    navigate(`/today/${encodeURIComponent(doc.title)}`, { replace: true });
    return { destroy() {} };
  }

  const initialReading = query.edit !== '1';
  if (query.edit === '1') {
    const paramsObj = new URLSearchParams(location.hash.split('?')[1] || '');
    paramsObj.delete('edit');
    const qs = paramsObj.toString();
    history.replaceState(null, '', `#/doc/${encodeURIComponent(id)}${qs ? `?${qs}` : ''}`);
  }

  let alive = true;
  let deleted = false;
  let dismissSubdocIndex = false;
  let closeActiveModal = null;

  async function pickAndMoveParent() {
    const all = (await listDocuments({ type: 'normal' })).filter((d) => d.id !== id);
    if (!alive) return undefined;
    // Exclude descendants to prevent parent cycles
    const byParent = new Map();
    all.forEach((d) => {
      const pid = d.parent_id || null;
      if (!byParent.has(pid)) byParent.set(pid, []);
      byParent.get(pid).push(d);
    });
    const descendants = new Set();
    const walk = (pid) => {
      (byParent.get(pid) || []).forEach((c) => {
        descendants.add(c.id);
        walk(c.id);
      });
    };
    walk(id);
    const candidates = all.filter((d) => !descendants.has(d.id));

    return new Promise((resolve) => {
      let settled = false;
      let releaseTrap = () => {};
      const onKey = (e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        close(undefined);
      };
      const cancel = () => close(undefined);
      const close = (val) => {
        if (settled) return;
        settled = true;
        if (closeActiveModal === cancel) closeActiveModal = null;
        window.removeEventListener('keydown', onKey, true);
        releaseTrap();
        root.remove();
        resolve(val);
      };
      const listEl = h('div', { class: 'cmd-palette__list', role: 'listbox' },
        h('button', {
          type: 'button',
          class: `cmd-palette__item${!doc.parent_id ? ' is-active' : ''}`,
          onclick: () => close(null),
        }, h('span', { class: 'cmd-palette__label' }, t('moveRoot'))),
        ...candidates.map((cand) => h('button', {
          type: 'button',
          class: `cmd-palette__item${cand.id === doc.parent_id ? ' is-active' : ''}`,
          onclick: () => close(cand.id),
        }, h('span', { class: 'cmd-palette__label' }, cand.title || t('untitled')))));

      const panel = h('div', { class: 'cmd-palette', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('moveDocument') },
        h('div', { class: 'cmd-palette__input', style: 'display:flex;align-items:center;font-weight:600' }, t('moveDocument')),
        listEl);
      const root = h('div', {
        class: 'cmd-palette-backdrop',
        onclick: (e) => { if (e.target === root) close(undefined); },
      }, panel);
      closeActiveModal = cancel;
      portal(root);
      window.addEventListener('keydown', onKey, true);
      releaseTrap = trapFocus(panel);
      (listEl.querySelector('.is-active') || listEl.querySelector('button'))?.focus();
    });
  }

  const input = h('input', {
    class: 'mn-input note-title',
    type: 'text',
    value: doc.title || '',
    readonly: initialReading,
    placeholder: t('titlePlaceholder'),
    'aria-label': t('titlePlaceholder'),
    spellcheck: 'false',
    lang: 'mn-Mong',
  });

  const conflictBanner = h('div', {
    class: 'conflict-banner',
    title: t('conflictNotice'),
    hidden: !isConflictTitle(doc.title),
  }, t('conflictBadge'));

  const backlinks = createBacklinksPanel(doc.title || '', { excludeDocumentId: id });
  const childrenEl = h('div', { class: 'note-children', hidden: true });
  const subdocIndexEl = h('div', { class: 'note-subdoc-index', hidden: true });

  function isEditorContentEmpty() {
    try {
      const tree = view?.session?.editor?.getBlocks?.() || [];
      if (tree.length === 0) return true;
      if (tree.length > 1) return false;
      const first = tree[0];
      const hasChildren = Array.isArray(first.children) && first.children.length > 0;
      const isPlainPara = !first.type || first.type === 'paragraph';
      const text = String(first.text || first.html || '').replace(/<[^>]*>/g, '').replace(/\u200b/g, '').trim();
      return isPlainPara && !hasChildren && text.length === 0;
    } catch {
      return false;
    }
  }

  let cachedKids = [];

  function syncSubdocIndexVisibility() {
    const showIndex = !dismissSubdocIndex && cachedKids.length > 0 && isEditorContentEmpty();
    subdocIndexEl.hidden = !showIndex;
    childrenEl.hidden = showIndex || cachedKids.length === 0;
  }

  let committedLinkTitle = (doc.title || '').trim();
  let nativeTitleComposing = false;
  let view = null;
  let titleIme = null;

  const titleImeComposing = () => {
    if (nativeTitleComposing) return true;
    const s = titleIme?.ime?.getState?.();
    return Boolean(s && (s.composition || s.composing));
  };

  const saveTitle = async ({ rewriteLinks = false } = {}) => {
    if (deleted) return;
    if (!rewriteLinks && titleImeComposing()) return;
    const title = input.value.trim();
    try {
      await updateDocumentTitle(id, title, {
        rewriteLinks,
        fromTitle: rewriteLinks ? committedLinkTitle : null,
      });
    } catch (e) {
      console.error('[editor] title save failed', e);
      toast(isQuotaError(e) ? t('storageFull') : t('saveFailed'), { kind: 'error', ms: 5000 });
      return;
    }
    if (rewriteLinks) committedLinkTitle = title;
    conflictBanner.hidden = !isConflictTitle(title);
    backlinks.setTitle(title);
  };

  const saveSoon = debounce(() => { void saveTitle({ rewriteLinks: false }); }, TITLE_DEBOUNCE_MS);
  input.addEventListener('compositionstart', () => { nativeTitleComposing = true; });
  input.addEventListener('compositionend', () => {
    nativeTitleComposing = false;
    saveSoon();
  });
  input.addEventListener('input', saveSoon);
  input.addEventListener('blur', async () => {
    saveSoon.cancel();
    if (titleIme) await commitPending(titleIme.ime);
    await saveTitle({ rewriteLinks: true });
  });

  async function flushBeforeExport() {
    if (titleIme) await commitPending(titleIme.ime);
    saveSoon.cancel();
    await saveTitle({ rewriteLinks: true });
    await view?.session?.flush?.();
  }

  const actions = createNoteActions({
    documentId: id,
    initialReading,
    getView: () => view,
    beforeExport: flushBeforeExport,
    beforeExportItems: [
      {
        label: t('newSubDocument'),
        onClick: async () => {
          const child = await createDocument({ title: '', type: 'normal', parentId: id });
          navigate(`/doc/${child.id}?edit=1`);
        },
      },
      {
        label: t('moveDocument'),
        onClick: async () => {
          const nextParentId = await pickAndMoveParent();
          if (nextParentId === undefined || !alive) return;
          const moved = await moveDocument(id, nextParentId);
          if (moved && alive) navigate(`/doc/${id}`, { replace: true });
        },
      },
    ],
    afterShareItems: [
      {
        label: t('import'),
        onClick: async () => {
          try {
            const imported = await pickAndImportDocument({ parentId: id });
            if (!imported) return;
            toast(t('importDone'));
            navigate(`/doc/${imported.id}`);
          } catch {
            toast(t('importFailed'), { kind: 'error' });
          }
        },
      },
      {
        label: t('delete'),
        danger: true,
        onClick: async () => {
          const ok = await confirmDialog({
            title: t('confirmDeleteTitle'),
            body: t('confirmDeleteBody'),
            confirmLabel: t('delete'),
            danger: true,
          });
          if (!ok || !alive) return;
          deleted = true;
          saveSoon.cancel();
          await deleteDocument(id);
          navigate('/documents', { replace: true });
        },
      },
    ],
  });

  const syncReadButton = (isReading) => {
    actions.syncReading(isReading);
    input.readOnly = isReading;
    if (isReading && document.activeElement === input) input.blur();
    titleIme?.refresh?.();
  };

  let parentLink = null;
  if (doc.parent_id) {
    const parent = await getDocument(doc.parent_id);
    if (parent && !parent.deleted_at) {
      parentLink = h('a', {
        class: 'note-parent-link',
        href: `#/doc/${parent.id}`,
        title: t('parentDocument'),
      }, parent.title || t('untitled'));
    }
  }

  async function refreshChildren() {
    const kids = await listChildDocuments(id);
    if (!alive) return;
    cachedKids = kids;
    if (!cachedKids.length) {
      childrenEl.hidden = true;
      childrenEl.replaceChildren();
      subdocIndexEl.hidden = true;
      subdocIndexEl.replaceChildren();
      return;
    }

    const excerpts = await listDocumentExcerpts(cachedKids.map((c) => c.id));
    if (!alive) return;

    childrenEl.replaceChildren(
      h('span', { class: 'note-children__label' }, t('childDocuments')),
      ...cachedKids.map((child) => h('a', {
        class: 'note-children__item',
        href: `#/doc/${child.id}`,
        title: child.title || t('untitled'),
      }, child.title || t('untitled'))),
      h('button', {
        type: 'button',
        class: 'note-children__add btn btn--ghost',
        title: t('newSubDocument'),
        onclick: async () => {
          const child = await createDocument({ title: '', type: 'normal', parentId: id });
          navigate(`/doc/${child.id}?edit=1`);
        },
      }, '＋'));

    subdocIndexEl.replaceChildren(
      h('div', { class: 'note-subdoc-index__head' },
        h('div', { class: 'note-subdoc-index__heading' },
          h('h2', { class: 'note-subdoc-index__title' }, t('childDocuments')),
          h('span', { class: 'note-subdoc-index__count' }, String(cachedKids.length))),
        h('button', {
          type: 'button',
          class: 'btn btn--primary',
          onclick: () => {
            dismissSubdocIndex = true;
            syncSubdocIndexVisibility();
            view?.setReading(false);
            view?.session?.focus?.();
          },
        }, t('exitReading')),
        h('button', {
          type: 'button',
          class: 'btn btn--ghost',
          onclick: async () => {
            const child = await createDocument({ title: '', type: 'normal', parentId: id });
            navigate(`/doc/${child.id}?edit=1`);
          },
        }, h('span', { class: 'btn__icon' }, '＋'), t('newSubDocument'))),
      h('div', { class: 'doc-list note-subdoc-index__list' },
        ...cachedKids.map((child) => {
          const excerpt = excerpts.get(child.id) || '';
          return h('article', { class: `doc-card${excerpt ? ' has-excerpt' : ''}` },
            h('a', { class: 'doc-card__open', href: `#/doc/${child.id}` },
              h('span', { class: 'doc-card__lead' },
                h('span', { class: `doc-card__title${child.title ? '' : ' is-untitled'}` },
                  child.title || t('untitled')),
                h('span', { class: 'doc-card__meta mn-upright' },
                  shortDate(child.edited_at || child.updated_at))),
              excerpt ? h('span', { class: 'doc-card__excerpt' }, excerpt) : null));
        })));

    syncSubdocIndexVisibility();
  }

  const head = [
    h('a', { class: 'btn btn--ghost note-back-btn', href: '#/documents', title: t('back') }, arrowSvg('left')),
    parentLink,
    input,
    conflictBanner,
    childrenEl,
    h('div', { class: 'note-view__spacer' }),
    actions.root,
  ].filter(Boolean);

  view = mountNoteView(container, {
    head,
    documentId: id,
    focusBlockId: query.block || null,
    initialReading,
    onReadingChange: syncReadButton,
  });
  const editorHost = container.querySelector('.note-view__editor');
  editorHost?.append(subdocIndexEl);
  container.querySelector('.note-view')?.append(backlinks.root);
  const onEditorInput = () => syncSubdocIndexVisibility();
  editorHost?.addEventListener('input', onEditorInput);

  titleIme = attachFieldIme(input, { keepSelector: '.note-view__head' });
  input.addEventListener('keydown', async (e) => {
    if (e.key === 'Enter' && !e.defaultPrevented && !e.isComposing && !titleImeComposing()) {
      e.preventDefault();
      dismissActiveComposition();
      saveSoon.cancel();
      await saveTitle({ rewriteLinks: true });
      dismissSubdocIndex = true;
      syncSubdocIndexVisibility();
      view.session.focus();
    }
  });

  const off = on('documents-changed', async () => {
    if (!alive || deleted) return;
    const latest = await getDocument(id);
    if (!alive || deleted) return;
    if (!latest || latest.deleted_at) {
      deleted = true;
      navigate('/documents', { replace: true });
      return;
    }
    if (document.activeElement !== input && latest.title !== input.value) {
      input.value = latest.title || '';
      committedLinkTitle = (latest.title || '').trim();
      conflictBanner.hidden = !isConflictTitle(latest.title);
      backlinks.setTitle(latest.title || '');
    }
    void refreshChildren();
  });
  const offLinks = on('blocks-changed', () => {
    if (alive) void backlinks.refresh();
  });

  view.session.ready.then(async () => {
    if (!alive) return;
    await refreshChildren();
    if (alive && !view.isReading() && !doc.title && !cachedKids.length) input.focus();
  });

  return {
    async destroy() {
      alive = false;
      closeActiveModal?.();
      actions.destroy();
      editorHost?.removeEventListener('input', onEditorInput);
      off();
      offLinks();
      backlinks.destroy?.();
      saveSoon.cancel();
      if (!deleted) {
        await commitPending(titleIme.ime);
        await saveTitle({ rewriteLinks: true });
      }
      titleIme.destroy();
      await view.destroy({ flush: !deleted });
    },
  };
}
