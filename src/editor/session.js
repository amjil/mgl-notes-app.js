/**
 * One open document: block-editor + IME + debounced persist + wiki links.
 * Mirrors notes-app.editor.view/document-editor: ~2 s debounce → diff → ops,
 * flush on leave and before every pull, reload when remote ops touch the document.
 */
import { createBlockEditor } from 'block-editor';
import { applyBlockChanges, getBlocks } from '../services/notes.js';
import { storeImageFile, warmAssetUrls } from '../services/assets.js';
import { clearLinksForIds, handleLinkTap, rebuildLinksForRows } from '../services/links.js';
import { diffRows, nextSnapshot, rowsToTree, treeToRows } from './bridge.js';
import { createTablePlugin } from './table.js';
import { createPlaceholderPlugin } from './placeholder.js';
import { createImagePlugin, pickImageFile, setPendingImageData } from './image.js';
import { createBookmarkPlugin, promptBookmark, setPendingBookmark } from './bookmark.js';
import { createFlashcardPlugin } from './flashcard.js';
import { createCodeBlockPlugin } from './code.js';
import { attachAutocomplete } from './autocomplete.js';
import { attachMarkdownShortcuts } from './markdown-shortcuts.js';
import { attachSelectionToolbar } from './selection-toolbar.js';
import { attachBlockSelection } from './block-selection.js';
import { moveBlockSibling } from './tree-ops.js';
import { decorateHost, hydrateBlockRefTitles, WIKI_SEL } from './wiki.js';
import {
  attachEditorIme,
  commitPending,
  dismissActiveComposition,
  dismissOwnedIme,
  isImeComposing,
} from '../ime/index.js';
import { isQuotaError } from '../db/idb.js';
import { onBeforePull } from '../sync/sync.js';
import { emit, on } from '../events.js';
import { t } from '../i18n.js';
import { toast } from '../ui/toast.js';
import { parseExportLine } from '../services/export.js';
import { debounce, newId, normalizeMongolianText } from '../util.js';

const PERSIST_DEBOUNCE_MS = 2000;
const DECORATE_MS = 120;

export function createEditorSession(host, documentId, { focusBlockId = null, initialReadOnly = false } = {}) {
  let readOnly = Boolean(initialReadOnly);
  host.classList.add('note-editor');
  host.classList.toggle('is-readonly', readOnly);
  const editor = createBlockEditor(host, {
    mode: 'notes',
    showPrint: false,
    builtin: false,
    isComposing: () => isImeComposing(),
    onHistoryApply: () => {
      dismissActiveComposition();
      markDirty();
      scheduleDecorate();
      imeHandle.refresh();
    },
    plugins: [
      createTablePlugin(),
      createPlaceholderPlugin(),
      createImagePlugin(),
      createBookmarkPlugin(),
      createFlashcardPlugin(),
      createCodeBlockPlugin(),
    ],
    onChange: () => {
      if (decorating) return;
      markDirty();
      scheduleDecorate();
    },
  });
  let snapshot = new Map();
  let dirty = false;
  let timer = 0;
  let chain = Promise.resolve();
  let destroyed = false;
  let loaded = false;
  let pendingFocus = focusBlockId || null;
  let lastErrorToastAt = 0;
  let pendingRemoteReload = false;

  const imeHandle = attachEditorIme(host, editor, {
    keepSelector: '.note-editor .toolbar, .wiki-ac, .sel-toolbar, .block-sel-bar',
  });
  const ac = attachAutocomplete(host);
  const md = attachMarkdownShortcuts(host, editor);
  const selBar = attachSelectionToolbar(host, { isReadOnly: () => readOnly });
  const blockSel = attachBlockSelection(host, editor, {
    isReadOnly: () => readOnly,
    onMutate: () => {
      markDirty();
      scheduleDecorate();
      imeHandle.refresh();
    },
  });
  let pointerDown = false;
  let decorating = false;

  const scheduleDecorate = debounce(() => {
    if (destroyed || !loaded || pointerDown || decorating) return;
    // Skip while the user has an active range selection (anchor or focus).
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) {
      const a = sel.anchorNode;
      const f = sel.focusNode;
      if ((a && host.contains(a)) || (f && host.contains(f))) return;
    }
    decorating = true;
    try {
      // Decorations are presentation only: keep them out of the undo history
      editor.withoutHistory(() => decorateHost(host));
      void hydrateBlockRefTitles(host);
    } finally {
      // Allow MutationObserver-driven onChange from wrapping to settle first.
      setTimeout(() => { decorating = false; }, 0);
    }
  }, DECORATE_MS);

  function markDirty() {
    if (destroyed || !loaded || decorating) return;
    dirty = true;
    clearTimeout(timer);
    timer = setTimeout(() => { void persist(); }, PERSIST_DEBOUNCE_MS);
  }

  function persist() {
    clearTimeout(timer);
    if (!dirty || destroyed) return chain;
    dirty = false;
    // Snapshot blocks synchronously so pagehide/DOM teardown can't race the queue.
    const currentBlocks = editor.getBlocks();
    const run = async () => {
      const rows = treeToRows(currentBlocks, snapshot);
      const changes = diffRows(rows, snapshot);
      try {
        await applyBlockChanges(documentId, changes);
        snapshot = nextSnapshot(rows, snapshot);
        const linkRows = [
          ...(changes.created || []).map((r) => ({ id: r.id, text: r.text || '' })),
          ...(changes.updated || []).map(({ row }) => ({ id: row.id, text: row.text || '' })),
        ];
        if (changes.deleted?.length) await clearLinksForIds(changes.deleted);
        if (linkRows.length) await rebuildLinksForRows(linkRows);

        if (pendingRemoteReload && !dirty && !destroyed) {
          pendingRemoteReload = false;
          await load();
        }
        return true;
      } catch (e) {
        dirty = true;
        console.error('[editor] persist failed', e);
        const now = Date.now();
        if (now - lastErrorToastAt > 6000) {
          lastErrorToastAt = now;
          const msg = isQuotaError(e) ? t('storageFull') : t('saveFailed');
          toast(msg, { kind: 'error', ms: 5000 });
          emit('sync-status', { status: 'error', message: msg });
        }
        return false;
      }
    };
    chain = chain.catch(() => null).then(run);
    return chain;
  }

  async function flush({ commitIme = true } = {}) {
    if (commitIme) {
      await commitPending(imeHandle.ime);
    } else if (isImeComposing()) {
      return chain;
    }
    return persist();
  }

  function caretBlockId() {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return null;
    const node = sel.anchorNode;
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    const wrapper = el && el.closest && el.closest('.block-wrapper');
    return wrapper && host.contains(wrapper) ? wrapper.dataset.blockId : null;
  }

  async function load() {
    const rows = await getBlocks(documentId);
    if (destroyed) return;
    await warmAssetUrls(rows);
    if (destroyed) return;
    const built = rowsToTree(rows);
    snapshot = built.snapshot;
    const scroller = host.querySelector('.editor-content');
    const scrollLeft = scroller ? scroller.scrollLeft : 0;
    const activeId = host.contains(document.activeElement) ? caretBlockId() : null;
    editor.setBlocks(built.tree.length ? built.tree : [{ type: 'paragraph', text: '' }]);
    loaded = true;
    applyReadOnly();
    editor.withoutHistory(() => decorateHost(host));
    void hydrateBlockRefTitles(host);
    editor.clearHistory();
    imeHandle.refresh();
    if (scroller) scroller.scrollLeft = scrollLeft;
    if (activeId) {
      focusBlock(activeId, { preventScroll: true });
    } else if (pendingFocus) {
      focusBlock(pendingFocus);
      pendingFocus = null;
    }
  }

  function focusBlock(blockId, { preventScroll = false } = {}) {
    if (!blockId) return false;
    const wrapper = host.querySelector(`.block-wrapper[data-block-id="${CSS.escape(blockId)}"]`);
    if (!wrapper) return false;
    if (!preventScroll) {
      wrapper.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
    }
    const target = wrapper.querySelector(':scope > .block-content');
    if (!readOnly && target && target.isContentEditable) {
      target.focus({ preventScroll: true });
      const range = document.createRange();
      range.selectNodeContents(target);
      range.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
    return true;
  }

  const onPointerDown = (e) => {
    if (e.button != null && e.button !== 0) return;
    pointerDown = true;
    scheduleDecorate.cancel?.();
  };
  const onPointerUp = () => {
    if (!pointerDown) return;
    pointerDown = false;
    // Defer: let the browser finalize the selection before we consider decorate.
    scheduleDecorate();
  };
  // Capture on window so drag-select that starts in the editor is tracked even
  // when the pointer leaves the host mid-gesture.
  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('pointerup', onPointerUp, true);
  window.addEventListener('pointercancel', onPointerUp, true);

  const coarse = window.matchMedia('(pointer: coarse)').matches;
  const onClick = (e) => {
    const wiki = e.target.closest?.(WIKI_SEL);
    if (!wiki || !host.contains(wiki)) return;
    // Desktop: plain click opens in read-only mode; ⌘/Ctrl-click opens in edit mode. Touch: tap always opens.
    if (!readOnly && !coarse && !(e.metaKey || e.ctrlKey)) return;
    e.preventDefault();
    e.stopPropagation();
    if (wiki.classList.contains('wiki-link')) void handleLinkTap(wiki.dataset.wiki);
    else if (wiki.classList.contains('wiki-tag')) void handleLinkTap({ type: 'tag', tag: wiki.dataset.tag });
    else if (wiki.classList.contains('wiki-block-ref')) void handleLinkTap({ type: 'block', id: wiki.dataset.block });
  };
  host.addEventListener('click', onClick);

  // Plain-text copy so wiki spans / vertical-lr selection still land on the clipboard.
  const onCopy = (e) => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return;
    const anchor = sel.anchorNode;
    if (!anchor || !host.contains(anchor.nodeType === 1 ? anchor : anchor.parentElement)) return;
    const text = sel.toString().replace(/\u200b/g, '');
    if (!text || !e.clipboardData) return;
    e.clipboardData.setData('text/plain', text);
    e.preventDefault();
  };
  host.addEventListener('copy', onCopy);

  async function insertImageFromFile(file) {
    try {
      const stored = await storeImageFile(file);
      setPendingImageData({
        'asset-id': stored['asset-id'],
        url: stored.url || undefined,
        width: stored.width,
        height: stored.height,
      });
      editor.insertBlock('image');
    } catch (err) {
      console.error('[editor] image insert failed', err);
      toast(t('imageError'), { kind: 'error' });
    }
  }

  const onPasteCapture = (e) => {
    if (readOnly) return;
    const cd = e.clipboardData;
    if (!cd) return;

    const files = Array.from(cd.files || []);
    let imgFile = files.find((f) => f.type.startsWith('image/'));
    if (!imgFile && cd.items) {
      const item = Array.from(cd.items).find((i) => i.type.startsWith('image/'));
      if (item) imgFile = item.getAsFile();
    }
    if (imgFile) {
      e.preventDefault();
      e.stopPropagation();
      void insertImageFromFile(imgFile);
      return;
    }

    const rawText = cd.getData('text/plain');
    if (!rawText) return;
    const cleaned = normalizeMongolianText(rawText).replace(/\r\n/g, '\n');
    const lines = cleaned.split('\n').map((l) => l.trimEnd());

    if (lines.length <= 1) {
      if (cleaned !== rawText) {
        e.preventDefault();
        e.stopPropagation();
        document.execCommand('insertText', false, cleaned);
      }
      return;
    }

    const activeEl = document.activeElement;
    if (activeEl?.closest?.('.mgl-cell, .mgl-code-block')) return;

    const nonEmptyLines = lines.filter((l, idx) => l.length > 0 || idx === 0);
    const parsedSpecs = nonEmptyLines.map((line) => parseExportLine(line));
    const hasRichMarkdown = parsedSpecs.some((spec) => spec.type !== 'paragraph');

    // Plain multi-line text: let block-editor's handlePaste split at caret & preserve nesting
    if (!hasRichMarkdown) return;

    e.preventDefault();
    e.stopPropagation();
    const parsedBlocks = parsedSpecs.map((spec) => ({
      id: newId(),
      type: spec.type === 'todo' ? 'task' : spec.type,
      text: spec.text,
      checked: Boolean(spec.checked),
      data: spec.data_json ? (JSON.parse(spec.data_json).data || undefined) : undefined,
      children: [],
    }));

    const currentTree = editor.getBlocks();
    const curId = caretBlockId();

    const insertInTree = (nodes) => {
      const idx = nodes.findIndex((b) => b.id === curId);
      if (idx !== -1) {
        const curBlock = nodes[idx];
        const isCurEmpty = !curBlock.text && (!curBlock.children || !curBlock.children.length);
        if (isCurEmpty) nodes.splice(idx, 1, ...parsedBlocks);
        else nodes.splice(idx + 1, 0, ...parsedBlocks);
        return true;
      }
      return nodes.some((b) => Array.isArray(b.children) && insertInTree(b.children));
    };

    if (!curId || !insertInTree(currentTree)) {
      currentTree.push(...parsedBlocks);
    }
    editor.setBlocks(currentTree);
    editor.withoutHistory(() => decorateHost(host));
    imeHandle.refresh();
    markDirty();
  };

  const onDragOver = (e) => {
    if (readOnly) return;
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
    }
  };

  const onDrop = (e) => {
    if (readOnly) return;
    const files = Array.from(e.dataTransfer?.files || []);
    const imgFile = files.find((f) => f.type.startsWith('image/'));
    if (!imgFile) return;
    e.preventDefault();
    void insertImageFromFile(imgFile);
  };

  host.addEventListener('paste', onPasteCapture, true);
  host.addEventListener('dragover', onDragOver);
  host.addEventListener('drop', onDrop);

  const onBlockMoveKey = (e) => {
    if (readOnly || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;

    const blockId = caretBlockId();
    if (!blockId) return;

    const dir = e.key === 'ArrowLeft' ? -1 : 1;
    const { nodes, moved } = moveBlockSibling(editor.getBlocks(), blockId, dir);
    if (!moved) return;

    e.preventDefault();
    dismissActiveComposition();
    editor.setBlocks(nodes);
    focusBlock(blockId, { preventScroll: true });
    markDirty();
    scheduleDecorate();
    imeHandle.refresh();
  };
  host.addEventListener('keydown', onBlockMoveKey);

  decorateToolbar(host, editor, insertImageFromFile);

  const BACKGROUND_PULL_REASONS = new Set(['interval', 'online', 'visibility']);
  const offPull = onBeforePull((ctx) => flush({
    commitIme: !BACKGROUND_PULL_REASONS.has(ctx?.reason),
  }));
  const offRemote = on('blocks-changed', ({ documentIds }) => {
    if (destroyed || !documentIds || !documentIds.has(documentId)) return;
    if (dirty) {
      pendingRemoteReload = true;
      return;
    }
    chain = chain.catch(() => null).then(load);
  });
  const onHide = () => {
    if (document.visibilityState === 'hidden') void flush();
  };
  const onUnload = () => { void flush(); };
  document.addEventListener('visibilitychange', onHide);
  window.addEventListener('pagehide', onUnload);

  function applyReadOnly() {
    host.classList.toggle('is-readonly', readOnly);
    const toolbar = host.querySelector('.toolbar');
    if (toolbar) toolbar.hidden = readOnly;
    editor.setReadOnly(readOnly);
    host.querySelectorAll('.mgl-cell, .mgl-flashcard__field, .mgl-code-block__pre').forEach((el) => {
      el.setAttribute('contenteditable', readOnly ? 'false' : 'true');
    });
    host.querySelectorAll('.mgl-code-block__lang').forEach((el) => {
      el.readOnly = readOnly;
    });
    if (readOnly) {
      selBar.hide();
      blockSel.clear();
      dismissOwnedIme();
      if (host.contains(document.activeElement)) {
        document.activeElement?.blur?.();
      }
    }
    imeHandle.refresh();
  }

  const ready = load();

  return {
    editor,
    ready,
    flush,
    focus() {
      if (!readOnly) editor.focus();
    },
    revealBlock(blockId) {
      return focusBlock(blockId);
    },
    setReadOnly(value) {
      readOnly = Boolean(value);
      applyReadOnly();
    },
    isReadOnly() {
      return readOnly;
    },
    async destroy({ flush: shouldFlush = true } = {}) {
      if (destroyed) return;
      if (shouldFlush) await flush();
      destroyed = true;
      clearTimeout(timer);
      scheduleDecorate.cancel?.();
      offPull();
      offRemote();
      host.removeEventListener('click', onClick);
      host.removeEventListener('copy', onCopy);
      host.removeEventListener('paste', onPasteCapture, true);
      host.removeEventListener('dragover', onDragOver);
      host.removeEventListener('drop', onDrop);
      host.removeEventListener('keydown', onBlockMoveKey);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerUp, true);
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', onUnload);
      ac.destroy();
      md.destroy();
      selBar.destroy();
      blockSel.destroy();
      imeHandle.destroy();
      editor.destroy?.();
      host.replaceChildren();
    },
  };
}

const TOOLBAR_SVGS = {
  undo: '<path d="M9 14 4 9l5-5"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/>',
  redo: '<path d="m15 14 5-5-5-5"/><path d="M4 20v-7a4 4 0 0 1 4-4h12"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  paragraph: '<path d="M13 4v16"/><path d="M17 4v16"/><path d="M19 4H9.5a4.5 4.5 0 0 0 0 9H13"/>',
  'list-item': '<circle cx="4.5" cy="6" r="1.3" fill="currentColor" stroke="none"/><circle cx="4.5" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="4.5" cy="18" r="1.3" fill="currentColor" stroke="none"/><path d="M9 6h11M9 12h11M9 18h11"/>',
  'ordered-list-item': '<path d="M4 6h2v4M4 10h2M4 14h2.5l-2.5 4h2.5"/><path d="M10 6h10M10 12h10M10 18h10"/>',
  task: '<rect x="3.5" y="4.5" width="17" height="15" rx="3"/><path d="m8.5 12 2.5 2.5 4.8-5"/>',
  blockquote: '<path d="M10 8H5.5A1.5 1.5 0 0 0 4 9.5V13a1.5 1.5 0 0 0 1.5 1.5H8v1.5a2 2 0 0 1-2 2"/><path d="M20 8h-4.5A1.5 1.5 0 0 0 14 9.5V13a1.5 1.5 0 0 0 1.5 1.5H18v1.5a2 2 0 0 1-2 2"/>',
  callout: '<circle cx="12" cy="12" r="9"/><path d="M12 8h.01M12 11v5"/>',
  toggle: '<path d="m9 6 6 6-6 6"/>',
  divider: '<path d="M4 12h16"/>',
  table: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M3.5 10h17M9.5 4.5v15M14.5 4.5v15"/>',
  image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m20.5 15.5-5-5L6 19.5"/>',
  bookmark: '<path d="M6 4.5h12a1 1 0 0 1 1 1V20l-7-4-7 4V5.5a1 1 0 0 1 1-1Z"/>',
  flashcard: '<rect x="3.5" y="6" width="17" height="13" rx="2.5"/><path d="M7 3.5h10M8.5 12.5h7"/>',
  code: '<path d="m8 8-4 4 4 4"/><path d="m16 8 4 4-4 4"/><path d="m13.5 6-3 12"/>',
  indent: '<path d="M3 6h18M11 12h10M3 18h18"/><path d="m3 9 4 3-4 3"/>',
  outdent: '<path d="M3 6h18M11 12h10M3 18h18"/><path d="m7 9-4 3 4 3"/>',
  done: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
};

const TEXT_TO_ICON_KEY = {
  text: 'paragraph',
  p: 'paragraph',
  paragraph: 'paragraph',
  link: 'link',
  '• list': 'list-item',
  list: 'list-item',
  '1. list': 'ordered-list-item',
  '1.': 'ordered-list-item',
  task: 'task',
  todo: 'task',
  quote: 'blockquote',
  callout: 'callout',
  toggle: 'toggle',
  divider: 'divider',
  '---': 'divider',
  hr: 'divider',
  table: 'table',
  '⊞': 'table',
  image: 'image',
  img: 'image',
  bookmark: 'bookmark',
  flashcard: 'flashcard',
  '🗂': 'flashcard',
  code: 'code',
  '</>': 'code',
  '»': 'indent',
  '«': 'outdent',
  indent: 'indent',
  outdent: 'outdent',
};

function toolbarSvg(paths) {
  return `<svg class="toolbar-svg" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}

function decorateToolbar(host, editor, insertImageFromFile) {
  const toolbar = host.querySelector('.toolbar');
  if (!toolbar) return;

  toolbar.addEventListener('click', async (e) => {
    const btn = e.target.closest?.('button');
    if (!btn || !toolbar.contains(btn)) return;

    if (btn.dataset.block === 'image') {
      e.preventDefault();
      e.stopImmediatePropagation();
      const file = await pickImageFile();
      if (!file) return;
      await insertImageFromFile(file);
      return;
    }

    if (btn.dataset.block === 'bookmark') {
      e.preventDefault();
      e.stopImmediatePropagation();
      const data = await promptBookmark();
      if (!data) return;
      setPendingBookmark(data);
      editor.insertBlock('bookmark');
    }
  }, true);

  // Upgrade toolbar buttons to crisp unified icons while keeping B/I/U/H1-H3 as clean glyphs
  toolbar.querySelectorAll('button').forEach((btn) => {
    const rawLabel = (btn.textContent || '').trim();
    const low = rawLabel.toLowerCase();
    const key = btn.dataset.block
      || btn.dataset.action
      || btn.dataset.cmd
      || btn.dataset.format
      || TEXT_TO_ICON_KEY[low]
      || '';

    if (key === 'undo' || key === 'redo') btn.title = t(key);
    else if (key === 'link') btn.title = t('fmtLink');
    else if (key === 'image') btn.title = t('image');
    else if (key === 'bookmark') btn.title = t('bookmark');
    else if (!btn.title && rawLabel) btn.title = rawLabel;

    if (TOOLBAR_SVGS[key]) {
      btn.innerHTML = toolbarSvg(TOOLBAR_SVGS[key]);
      btn.classList.add('is-icon-btn');
      if (btn.title) btn.setAttribute('aria-label', btn.title);
    } else if (/^(?:b|i|u|h[1-3])$/i.test(rawLabel)) {
      btn.classList.add('is-typo-btn');
    }
  });

  // Mobile-only "done" button: dismiss the keyboard and restore the nav chrome.
  const doneBtn = document.createElement('button');
  doneBtn.type = 'button';
  doneBtn.className = 'toolbar-kb-done is-icon-btn';
  doneBtn.title = t('confirm');
  doneBtn.setAttribute('aria-label', t('confirm'));
  doneBtn.innerHTML = toolbarSvg(TOOLBAR_SVGS.done);
  doneBtn.addEventListener('mousedown', (e) => e.preventDefault());
  doneBtn.addEventListener('click', (e) => {
    e.preventDefault();
    dismissOwnedIme();
    document.activeElement?.blur?.();
  });
  toolbar.prepend(doneBtn);
}
