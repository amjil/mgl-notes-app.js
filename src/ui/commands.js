/**
 * Command palette (⌘/Ctrl+K). Same command list drives desktop shortcuts
 * and the mobile-friendly searchable sheet. Typing also searches documents.
 */
import { portal } from 'mgl-common-ui';
import { h, trapFocus } from '../util.js';
import { t } from '../i18n.js';
import { setTheme, theme } from '../prefs.js';
import { docPath, navigate } from '../router.js';
import { syncNow } from '../sync/sync.js';
import { attachFieldIme, dismissActiveComposition, toggleImeMode } from '../ime/index.js';
import { createDocument, listDocuments } from '../services/notes.js';
import { pickAndImportDocument } from '../services/export.js';
import { searchNotes } from '../search/index.js';
import { canInstall, promptInstall } from '../pwa.js';
import { toast } from './toast.js';

const THEME_CYCLE = ['auto', 'light', 'dark'];

const SHORTCUT_LIST = [
  ['⌘ / Ctrl + K', 'commands'],
  ['⌘ / Ctrl + N', 'newDocument'],
  ['⌘ / Ctrl + .', 'shortcutToggleFold'],
  ['⌘ / Ctrl + Z', 'undo'],
  ['⌘ / Ctrl + ⇧ + Z', 'redo'],
  ['Alt + ← / →', 'shortcutMoveBlock'],
  ['Tab / ⇧ + Tab', 'shortcutIndent'],
  ['⌘ / Ctrl + Click', 'shortcutOpenLink'],
];

export function openShortcutsDialog() {
  let releaseTrap = () => {};
  const close = () => {
    window.removeEventListener('keydown', onKey, true);
    releaseTrap();
    root.remove();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  };

  const rows = SHORTCUT_LIST.map(([keys, labelKey]) => h('div', { class: 'cmd-palette__item' },
    h('span', { class: 'cmd-palette__label' }, t(labelKey)),
    h('span', { class: 'cmd-palette__hint mn-upright' }, keys)));

  const panel = h('div', {
    class: 'cmd-palette',
    role: 'dialog',
    'aria-label': t('shortcuts'),
    onclick: (e) => e.stopPropagation(),
  },
    h('div', { class: 'cmd-palette__input', style: 'display:flex;align-items:center;font-weight:600' }, t('shortcuts')),
    h('div', { class: 'cmd-palette__list' }, ...rows));

  const root = h('div', { class: 'cmd-palette-backdrop', onclick: close }, panel);
  window.addEventListener('keydown', onKey, true);
  portal(root);
  releaseTrap = trapFocus(panel);
}

let open = false;
let host = null;
let paletteReleaseTrap = () => {};
/** @type {{ destroy: () => void, ime?: import('mgl-web-ime').MglIME } | null} */
let fieldIme = null;

function openDoc(doc) {
  navigate(docPath(doc));
}

function commands() {
  const list = [
    { id: 'today', label: t('today'), run: () => navigate('/today') },
    { id: 'documents', label: t('documents'), run: () => navigate('/documents') },
    { id: 'tasks', label: t('tasks'), run: () => navigate('/tasks') },
    { id: 'review', label: t('review'), run: () => navigate('/review') },
    { id: 'tags', label: t('tags'), run: () => navigate('/tags') },
    { id: 'graph', label: t('graph'), run: () => navigate('/graph') },
    { id: 'search', label: t('search'), run: () => navigate('/documents?search=1') },
    { id: 'trash', label: t('trash'), run: () => navigate('/trash') },
    { id: 'settings', label: t('settings'), run: () => navigate('/settings') },
    ...(import.meta.env.DEV ? [{
      id: 'ime-dev',
      label: '[DEV] IME user_words',
      run: () => navigate('/ime-dev'),
    }] : []),
    {
      id: 'new',
      label: t('newDocument'),
      run: async () => {
        const doc = await createDocument({ title: '', type: 'normal' });
        navigate(`/doc/${doc.id}?edit=1`);
      },
    },
    {
      id: 'import',
      label: t('import'),
      run: async () => {
        try {
          const doc = await pickAndImportDocument();
          if (!doc) return;
          toast(t('importDone'));
          navigate(`/doc/${doc.id}`);
        } catch {
          toast(t('importFailed'), { kind: 'error' });
        }
      },
    },
    { id: 'shortcuts', label: t('shortcuts'), run: () => openShortcutsDialog() },
    { id: 'sync', label: t('sync'), run: () => syncNow() },
    { id: 'ime', label: t('imeToggle'), run: () => toggleImeMode() },
    {
      id: 'theme',
      label: t('theme'),
      run: () => {
        const cur = theme();
        const next = THEME_CYCLE[(THEME_CYCLE.indexOf(cur) + 1) % THEME_CYCLE.length];
        setTheme(next);
        toast(next === 'auto' ? t('themeAuto') : next === 'light' ? t('themeLight') : t('themeDark'));
      },
    },
  ];
  if (canInstall()) {
    list.push({ id: 'install', label: t('installApp'), run: () => promptInstall() });
  }
  return list;
}

function closePalette() {
  open = false;
  paletteReleaseTrap();
  paletteReleaseTrap = () => {};
  fieldIme?.destroy?.();
  fieldIme = null;
  host?.remove();
  host = null;
}

function imeComposing() {
  const s = fieldIme?.ime?.getState?.();
  if (!s) return false;
  return Boolean(s.composition || s.composing);
}

function docItem(doc, { hint = '' } = {}) {
  const title = doc.title || t('untitled');
  return {
    id: `doc:${doc.id}`,
    label: title,
    hint,
    kind: 'doc',
    run: () => openDoc(doc),
  };
}

export function openCommandPalette() {
  if (open) {
    closePalette();
    return;
  }
  open = true;
  const staticCmds = commands();
  let filtered = staticCmds;
  let active = 0;
  let seq = 0;

  const input = h('input', {
    class: 'cmd-palette__input',
    type: 'text',
    placeholder: t('commandPlaceholder'),
    autocomplete: 'off',
    spellcheck: 'false',
    lang: 'mn-Mong',
  });
  const listEl = h('div', { class: 'cmd-palette__list', role: 'listbox', dataset: { mnScrollX: '' } });
  const panel = h('div', { class: 'cmd-palette', role: 'dialog', 'aria-label': t('commands') },
    input, listEl);
  panel.addEventListener('click', (e) => e.stopPropagation());
  const backdrop = h('div', { class: 'cmd-palette-backdrop', onclick: closePalette }, panel);
  host = backdrop;
  portal(backdrop);
  paletteReleaseTrap = trapFocus(panel);
  fieldIme = attachFieldIme(input, { keepSelector: '.cmd-palette' });
  input.focus();

  const render = () => {
    listEl.replaceChildren(...filtered.map((cmd, i) => {
      const label = h('span', { class: 'cmd-palette__label' }, cmd.label);
      const hint = cmd.hint
        ? h('span', { class: 'cmd-palette__hint' }, cmd.hint)
        : null;
      const el = h('button', {
        type: 'button',
        class: `cmd-palette__item${i === active ? ' is-active' : ''}${cmd.kind === 'doc' ? ' cmd-palette__item--doc' : ''}`,
        role: 'option',
        'aria-selected': i === active ? 'true' : 'false',
        onclick: () => { void run(cmd); },
      }, label, hint);
      return el;
    }));
    listEl.querySelector('.cmd-palette__item.is-active')?.scrollIntoView?.({
      inline: 'nearest',
      block: 'nearest',
      behavior: 'smooth',
    });
  };

  const run = async (cmd) => {
    closePalette();
    await cmd.run();
  };

  const refresh = async () => {
    const q = input.value.trim();
    const token = ++seq;
    const qLow = q.toLowerCase();
    const cmds = q
      ? staticCmds.filter((c) => c.label.toLowerCase().includes(qLow) || c.id.includes(qLow))
      : staticCmds;

    let docs = [];
    if (q) {
      const hits = await searchNotes(q);
      if (token !== seq || !open) return;
      docs = hits.slice(0, 8).map((hit) => docItem(hit, { hint: hit.snippet || t('openDocument') }));
    } else {
      const recent = await listDocuments();
      if (token !== seq || !open) return;
      docs = recent.slice(0, 6).map((d) => docItem(d, { hint: t('recentDocuments') }));
    }

    filtered = [...docs, ...cmds];
    active = 0;
    render();
  };

  let nativeComposing = false;
  input.addEventListener('compositionstart', () => { nativeComposing = true; });
  input.addEventListener('compositionend', () => {
    nativeComposing = false;
    void refresh();
  });
  input.addEventListener('input', () => {
    if (nativeComposing || imeComposing()) return;
    void refresh();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closePalette();
      return;
    }
    // Let the IME own navigation / commit while composing.
    if (e.defaultPrevented || imeComposing()) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      e.preventDefault();
      active = Math.min(filtered.length - 1, active + 1);
      render();
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      e.preventDefault();
      active = Math.max(0, active - 1);
      render();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      dismissActiveComposition();
      if (filtered[active]) void run(filtered[active]);
    }
  });

  void refresh();
}

export function installCommandShortcuts() {
  window.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openCommandPalette();
      return;
    }
    if (mod && e.key.toLowerCase() === 'n' && !e.shiftKey) {
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || document.activeElement?.isContentEditable) return;
      e.preventDefault();
      void createDocument({ title: '', type: 'normal' }).then((doc) => navigate(`/doc/${doc.id}?edit=1`));
      return;
    }
    if (mod && (e.key === '/' || e.key === '?')) {
      e.preventDefault();
      openShortcutsDialog();
    }
  });
}
