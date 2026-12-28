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

  async function flush() {
    await commitPending(imeHandle.ime);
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

    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return;
    const node = sel.anchorNode;
    const el = node?.nodeType === 1 ? node : node?.parentElement;
    const wrapper = el?.closest?.('.block-wrapper');
    if (!wrapper || !host.contains(wrapper)) return;

    const parent = wrapper.parentNode;
    if (!parent) return;

    const targetSibling = e.key === 'ArrowLeft'
      ? wrapper.previousElementSibling
      : wrapper.nextElementSibling;
    if (!targetSibling || !targetSibling.classList.contains('block-wrapper')) return;

    e.preventDefault();
    if (e.key === 'ArrowLeft') {
      parent.insertBefore(wrapper, targetSibling);
    } else {
      parent.insertBefore(targetSibling, wrapper);
    }

    // 恢复光标焦点并标记为脏数据以触发持久化
    const editable = wrapper.querySelector('.block-content[contenteditable="true"], .toggle-title');
    editable?.focus({ preventScroll: true });
    markDirty();
  };
  host.addEventListener('keydown', onBlockMoveKey);

  decorateToolbar(host, editor, insertImageFromFile);

  const offPull = onBeforePull(() => flush());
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

  // Undo/redo buttons are built into block-editor; only give them the notes icons and localized titles
  [['undo', '↶'], ['redo', '↷']].forEach(([action, label]) => {
    const btn = toolbar.querySelector(`button[data-action="${action}"]`);
    if (!btn) return;
    btn.textContent = label;
    btn.title = t(action);
  });

  // Mobile-only "done" button: dismiss the keyboard and restore the nav chrome.
  const doneBtn = document.createElement('button');
  doneBtn.type = 'button';
  doneBtn.className = 'toolbar-kb-done';
  doneBtn.title = t('confirm');
  doneBtn.textContent = '✓';
  doneBtn.addEventListener('mousedown', (e) => e.preventDefault());
  doneBtn.addEventListener('click', (e) => {
    e.preventDefault();
    dismissOwnedIme();
    document.activeElement?.blur?.();
  });
  toolbar.prepend(doneBtn);
}
