/**
 * Multi-block selection & batch actions (copy / cut / delete / convert type)
 * for the vertical-lr block editor.
 */
import { portal } from 'mgl-common-ui';
import { editablePlainText } from './wiki.js';
import { t } from '../i18n.js';
import { toast } from '../ui/toast.js';
import { h } from '../util.js';

const CONVERT_TYPES = [
  { type: 'paragraph', label: '¶', title: 'Paragraph' },
  { type: 'heading-2', label: 'H2', title: 'Heading' },
  { type: 'task', label: '☑', title: 'Task' },
  { type: 'list-item', label: '•', title: 'List' },
  { type: 'ordered-list-item', label: '1.', title: 'Ordered List' },
  { type: 'blockquote', label: '❝', title: 'Quote' },
];

export function attachBlockSelection(host, editor, {
  isReadOnly = () => false,
  onMutate = () => {},
} = {}) {
  let selectedWrappers = [];
  let anchorWrapper = null;
  let dragging = false;
  let bar = null;

  function wrapperForNode(node) {
    const el = node?.nodeType === 1 ? node : node?.parentElement;
    return el?.closest?.('.block-wrapper');
  }

  function crossBlockNativeSelection(sel = window.getSelection()) {
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    const start = wrapperForNode(range.startContainer);
    const end = wrapperForNode(range.endContainer);
    if (!start || !end || start === end) return null;
    if (!host.contains(start) || !host.contains(end)) return null;
    return { start, end };
  }

  function topLevelOrSiblingWrappers(startWrapper, endWrapper) {
    if (!startWrapper || !endWrapper) return [];
    // Same parent: take the sibling range. Otherwise lift both to the top-level container.
    const container = host.querySelector('.editor-content') || host;
    const sameParent = startWrapper.parentElement === endWrapper.parentElement
      && startWrapper.parentElement;
    const scope = sameParent || container;
    const all = Array.from(scope.children).filter((el) => el.classList?.contains('block-wrapper'));
    const a = sameParent ? startWrapper : startWrapper.closest('.editor-content > .block-wrapper') || startWrapper;
    const b = sameParent ? endWrapper : endWrapper.closest('.editor-content > .block-wrapper') || endWrapper;
    const i1 = all.indexOf(a);
    const i2 = all.indexOf(b);
    if (i1 === -1 || i2 === -1) return [startWrapper];
    return all.slice(Math.min(i1, i2), Math.max(i1, i2) + 1);
  }

  function clearSelection() {
    if (!selectedWrappers.length) return;
    selectedWrappers.forEach((w) => w.classList.remove('is-block-selected'));
    selectedWrappers = [];
    anchorWrapper = null;
    host.classList.remove('has-block-selection');
    hideBar();
  }

  function applySelection(wrappers) {
    selectedWrappers.forEach((w) => w.classList.remove('is-block-selected'));
    selectedWrappers = wrappers.filter((w) => w && host.contains(w));
    if (selectedWrappers.length === 0) {
      host.classList.remove('has-block-selection');
      hideBar();
      return;
    }
    host.classList.add('has-block-selection');
    selectedWrappers.forEach((w) => w.classList.add('is-block-selected'));
    window.getSelection()?.removeAllRanges();
    showBar();
  }

  // -------------------------------------------------------------------------
  // Batch actions: copy / delete / convert block type
  // -------------------------------------------------------------------------

  function readMultilineText(el) {
    if (!el) return '';
    const clone = el.cloneNode(true);
    clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
    clone.querySelectorAll('div, p').forEach((node) => {
      if (node.previousSibling) node.before('\n');
    });
    return clone.textContent.replace(/\u200b/g, '').replace(/\r\n/g, '\n');
  }

  function serializeSelectedText() {
    return selectedWrappers.map((w) => {
      const type = w.dataset.blockType || 'paragraph';
      if (type === 'code') {
        const lang = (w.querySelector('.mgl-code-block__lang')?.value || '').trim();
        const code = readMultilineText(w.querySelector('.mgl-code-block__pre'));
        return `\`\`\`${lang}\n${code}\n\`\`\``;
      }
      if (type === 'flashcard') {
        const front = readMultilineText(w.querySelector('.fc-front')).trim();
        const back = readMultilineText(w.querySelector('.fc-back')).trim();
        return back ? `Q: ${front}\nA: ${back}` : `Q: ${front}`;
      }
      const content = w.querySelector(':scope > .block-content, :scope > .toggle-header > .toggle-title');
      const text = editablePlainText(content).trim();
      if (type === 'divider') return '---';
      if (type === 'heading-1') return `# ${text}`;
      if (type === 'heading-2') return `## ${text}`;
      if (type === 'heading-3') return `### ${text}`;
      if (type === 'task') {
        const checked = w.querySelector(
          ':scope > .block-content > input[type="checkbox"], :scope > input[type="checkbox"]',
        )?.checked;
        return `${checked ? '[x]' : '[ ]'} ${text}`;
      }
      if (type === 'list-item') return `• ${text}`;
      if (type === 'ordered-list-item') return `1. ${text}`;
      if (type === 'blockquote') return `> ${text}`;
      return text;
    }).filter(Boolean).join('\n');
  }

  async function copySelectedBlocks() {
    if (!selectedWrappers.length) return;
    const text = serializeSelectedText();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      toast(t('exportDone'));
    } catch {
      /* fallback handled by copy event */
    }
  }

  function deleteSelectedBlocks() {
    if (isReadOnly() || !selectedWrappers.length) return;
    const toRemove = [...selectedWrappers];
    const first = toRemove[0];
    const nextFocusTarget = first.previousElementSibling || toRemove[toRemove.length - 1].nextElementSibling;
    clearSelection();

    toRemove.forEach((w) => w.remove());

    // If the editor is now empty, keep a single blank paragraph.
    const container = host.querySelector('.editor-content');
    if (container && !container.querySelector('.block-wrapper')) {
      editor.setBlocks([{ type: 'paragraph', text: '' }]);
    } else if (nextFocusTarget) {
      const editable = nextFocusTarget.querySelector('.block-content[contenteditable="true"], .toggle-title');
      editable?.focus({ preventScroll: true });
    }
    onMutate();
  }

  function convertSelectedBlocks(targetType) {
    if (isReadOnly() || !selectedWrappers.length) return;
    // Read the current tree, retarget the selected block ids, and write it back.
    const selectedIds = new Set(selectedWrappers.map((w) => w.dataset.blockId).filter(Boolean));
    if (!selectedIds.size) return;

    const ATOMIC = new Set(['divider', 'table', 'image', 'bookmark', 'flashcard', 'code', 'unsupported']);
    const walk = (nodes) => nodes.map((node) => {
      const next = { ...node };
      if (selectedIds.has(node.id) && !ATOMIC.has(node.type)) {
        next.type = targetType;
        if (targetType === 'task' && next.checked === undefined) next.checked = false;
      }
      if (Array.isArray(node.children) && node.children.length) {
        next.children = walk(node.children);
      }
      return next;
    });

    const nextTree = walk(editor.getBlocks());
    editor.setBlocks(nextTree);
    onMutate();

    // Re-highlight the converted blocks.
    const restored = Array.from(host.querySelectorAll('.block-wrapper'))
      .filter((w) => selectedIds.has(w.dataset.blockId));
    applySelection(restored);
  }

  // -------------------------------------------------------------------------
  // Floating batch-action toolbar
  // -------------------------------------------------------------------------

  function hideBar() {
    if (bar) bar.hidden = true;
  }

  function ensureBar() {
    if (bar) return bar;
    const countEl = h('span', { class: 'block-sel-bar__count' }, '0');
    const typeBtns = CONVERT_TYPES.map((item) => h('button', {
      type: 'button',
      class: 'sel-toolbar__btn',
      title: item.title,
      onmousedown: (e) => e.preventDefault(),
      onclick: () => convertSelectedBlocks(item.type),
    }, item.label));

    const copyBtn = h('button', {
      type: 'button',
      class: 'sel-toolbar__btn',
      title: t('exportText'),
      onmousedown: (e) => e.preventDefault(),
      onclick: () => { void copySelectedBlocks(); },
    }, '⎘');

    const delBtn = h('button', {
      type: 'button',
      class: 'sel-toolbar__btn block-sel-bar__danger',
      title: t('batchDelete'),
      onmousedown: (e) => e.preventDefault(),
      onclick: () => deleteSelectedBlocks(),
    }, '✕');

    const clearBtn = h('button', {
      type: 'button',
      class: 'sel-toolbar__btn',
      title: t('clearSelection'),
      onmousedown: (e) => e.preventDefault(),
      onclick: () => clearSelection(),
    }, 'Esc');

    bar = h('div', {
      class: 'sel-toolbar block-sel-bar',
      role: 'toolbar',
      hidden: true,
    },
      countEl,
      h('div', { class: 'sel-toolbar__group' }, ...typeBtns),
      h('div', { class: 'sel-toolbar__group' }, copyBtn, delBtn, clearBtn));

    portal(bar);
    return bar;
  }

  function showBar() {
    if (isReadOnly() || !selectedWrappers.length) {
      hideBar();
      return;
    }
    const el = ensureBar();
    const countEl = el.querySelector('.block-sel-bar__count');
    if (countEl) countEl.textContent = `${selectedWrappers.length}`;
    el.hidden = false;
  }

  // -------------------------------------------------------------------------
  // Pointer and keyboard: Shift+click, cross-block drag, two-stage ⌘/Ctrl+A, delete/copy
  // -------------------------------------------------------------------------

  const onPointerDown = (e) => {
    if (e.button != null && e.button !== 0) return;
    if (bar && bar.contains(e.target)) return;

    const wrapper = e.target.closest?.('.block-wrapper');
    if (!wrapper || !host.contains(wrapper)) {
      clearSelection();
      return;
    }

    // Shift+click: extend from the anchor (or focused) block to the clicked block.
    if (e.shiftKey) {
      const currentActive = anchorWrapper
        || document.activeElement?.closest?.('.block-wrapper');
      if (currentActive && currentActive !== wrapper && host.contains(currentActive)) {
        e.preventDefault();
        anchorWrapper = currentActive;
        applySelection(topLevelOrSiblingWrappers(anchorWrapper, wrapper));
        return;
      }
    }

    clearSelection();
    anchorWrapper = wrapper;
    dragging = true;
  };

  const onPointerMove = (e) => {
    if (!dragging || !anchorWrapper) return;
    const target = document.elementFromPoint(e.clientX, e.clientY);
    const overWrapper = target?.closest?.('.block-wrapper');
    if (!overWrapper || !host.contains(overWrapper)) return;

    // Once the pointer leaves the start block, switch to a multi-block selection.
    if (overWrapper !== anchorWrapper) {
      applySelection(topLevelOrSiblingWrappers(anchorWrapper, overWrapper));
    } else if (selectedWrappers.length > 0) {
      applySelection([anchorWrapper]);
    }
  };

  const onPointerUp = () => {
    dragging = false;
  };

  let selChangeRaf = 0;
  const onSelectionChange = () => {
    if (isReadOnly() || dragging || selectedWrappers.length) return;
    if (selChangeRaf) return;
    selChangeRaf = requestAnimationFrame(() => {
      selChangeRaf = 0;
      const cross = crossBlockNativeSelection();
      if (!cross) return;
      applySelection(topLevelOrSiblingWrappers(cross.start, cross.end));
    });
  };

  function isExternalInputActive() {
    const active = document.activeElement;
    if (!active || active === document.body) return false;
    if (host.contains(active) || (bar && bar.contains(active))) return false;
    return active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable;
  }

  const onDocPointerDown = (e) => {
    if (!selectedWrappers.length) return;
    if (host.contains(e.target) || (bar && bar.contains(e.target))) return;
    clearSelection();
  };

  const onKeyDown = (e) => {
    if (isReadOnly() || isExternalInputActive()) return;

    const cross = !selectedWrappers.length ? crossBlockNativeSelection() : null;
    if (cross && (e.key === 'Enter' || e.key === 'Backspace' || e.key === 'Delete')) {
      e.preventDefault();
      applySelection(topLevelOrSiblingWrappers(cross.start, cross.end));
      deleteSelectedBlocks();
      return;
    }

    const mod = e.metaKey || e.ctrlKey;

    // 1. Two-stage ⌘/Ctrl+A: if the current block is already fully selected, or blocks are selected, select every top-level block.
    if (mod && e.key.toLowerCase() === 'a') {
      const container = host.querySelector('.editor-content');
      if (!container) return;
      if (selectedWrappers.length > 0) {
        e.preventDefault();
        applySelection(Array.from(container.querySelectorAll(':scope > .block-wrapper')));
        return;
      }
      const sel = window.getSelection();
      const node = sel?.anchorNode;
      const editable = (node?.nodeType === 1 ? node : node?.parentElement)
        ?.closest?.('.block-content[contenteditable="true"], .toggle-title');
      if (editable && host.contains(editable)) {
        const fullLen = editablePlainText(editable).length;
        const selLen = sel.toString().replace(/\u200b/g, '').length;
        if (fullLen === 0 || selLen >= fullLen) {
          e.preventDefault();
          applySelection(Array.from(container.querySelectorAll(':scope > .block-wrapper')));
        }
      }
      return;
    }

    if (!selectedWrappers.length) return;

    // 2. Keyboard handling while multiple blocks are selected.
    if (e.key === 'Escape') {
      e.preventDefault();
      clearSelection();
    } else if (e.key === 'Enter' || e.key === 'Backspace' || e.key === 'Delete') {
      e.preventDefault();
      deleteSelectedBlocks();
    } else if (e.shiftKey && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
      e.preventDefault();
      const last = selectedWrappers[selectedWrappers.length - 1];
      const first = selectedWrappers[0];
      const edge = anchorWrapper === first ? last : first;
      const next = e.key === 'ArrowRight'
        ? edge.nextElementSibling
        : edge.previousElementSibling;
      if (next && next.classList.contains('block-wrapper')) {
        applySelection(topLevelOrSiblingWrappers(anchorWrapper || first, next));
      }
    }
  };

  const onCopy = (e) => {
    if (!selectedWrappers.length || !e.clipboardData || isExternalInputActive()) return;
    const text = serializeSelectedText();
    e.clipboardData.setData('text/plain', text);
    e.preventDefault();
    toast(t('exportDone'));
  };

  const onCut = (e) => {
    if (isReadOnly() || !selectedWrappers.length || !e.clipboardData || isExternalInputActive()) return;
    const text = serializeSelectedText();
    e.clipboardData.setData('text/plain', text);
    e.preventDefault();
    deleteSelectedBlocks();
  };

  host.addEventListener('pointerdown', onPointerDown);
  document.addEventListener('pointerdown', onDocPointerDown, true);
  document.addEventListener('selectionchange', onSelectionChange);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp, true);
  window.addEventListener('pointercancel', onPointerUp, true);
  window.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('copy', onCopy, true);
  document.addEventListener('cut', onCut, true);

  return {
    clear: clearSelection,
    hasSelection: () => selectedWrappers.length > 0,
    destroy() {
      clearSelection();
      host.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('pointerdown', onDocPointerDown, true);
      document.removeEventListener('selectionchange', onSelectionChange);
      if (selChangeRaf) cancelAnimationFrame(selChangeRaf);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerUp, true);
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('copy', onCopy, true);
      document.removeEventListener('cut', onCut, true);
      bar?.remove();
      bar = null;
    },
  };
}
