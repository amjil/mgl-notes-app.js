import { enhanceSelect } from 'mgl-common-ui';
import { apiBase, imeBaseUrl, setApiBase, setImeBaseUrl } from '../config.js';
import { estimateStorageUsage, getAllByIndex } from '../db/idb.js';
import { on } from '../events.js';
import { locale, setLocale, t } from '../i18n.js';
import {
  dailyTemplate,
  fontScale,
  imeDefault,
  setDailyTemplate,
  setFontScale,
  setImeDefault,
  setTheme,
  theme,
} from '../prefs.js';
import { attachFieldIme, commitPending, dismissOwnedIme, resetImeProvider } from '../ime/index.js';
import { canInstall, isIosSafari, isStandalone, onInstallAvailable, promptInstall } from '../pwa.js';
import { exportAllBackup, pickAndRestoreBackup } from '../services/export.js';
import { toast } from '../ui/toast.js';
import { confirmDialog } from '../ui/confirm.js';
import { h } from '../util.js';

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function mountSettings(container) {
  const selectApis = [];
  let alive = true;

  const serverInput = h('input', {
    class: 'mn-input mn-input-latin settings__input',
    type: 'url',
    value: apiBase(),
    spellcheck: 'false',
    autocomplete: 'off',
  });

  const imeServerInput = h('input', {
    class: 'mn-input mn-input-latin settings__input',
    type: 'text',
    value: imeBaseUrl() || 'off',
    placeholder: t('imeServerPlaceholder'),
    spellcheck: 'false',
    autocomplete: 'off',
  });

  const fontSelect = h('select', { class: 'mn-select settings__select' },
    [0.9, 1, 1.1, 1.25].map((n) => h('option', {
      value: String(n),
      selected: Math.abs(fontScale() - n) < 0.01,
    }, `${Math.round(n * 100)}%`)));

  const imeSelect = h('select', { class: 'mn-select settings__select' },
    h('option', { value: 'mongol', selected: imeDefault() === 'mongol' }, t('langMn')),
    h('option', { value: 'latin', selected: imeDefault() === 'latin' }, 'Latin'),
    h('option', { value: 'system', selected: imeDefault() === 'system' }, t('imeSystem')));

  const langSelect = h('select', { class: 'mn-select settings__select' },
    h('option', { value: 'mn', selected: locale() === 'mn' }, t('langMn')),
    h('option', { value: 'en', selected: locale() === 'en' }, t('langEn')));

  const themeSelect = h('select', { class: 'mn-select settings__select' },
    h('option', { value: 'auto', selected: theme() === 'auto' }, t('themeAuto')),
    h('option', { value: 'light', selected: theme() === 'light' }, `☀ ${t('themeLight')}`),
    h('option', { value: 'dark', selected: theme() === 'dark' }, `☾ ${t('themeDark')}`));

  const templateInput = h('textarea', {
    class: 'mn-input settings__textarea',
    rows: '6',
    spellcheck: 'false',
    lang: 'mn-Mong',
    placeholder: t('dailyTemplateHint'),
  });
  templateInput.value = dailyTemplate();

  const storageStatusEl = h('span', { class: 'settings__hint settings__hint--latin' }, '…');
  const pendingStatusEl = h('span', { class: 'settings__hint' }, '…');

  async function refreshDiagnostics() {
    try {
      const [stat, unsynced] = await Promise.all([
        estimateStorageUsage(),
        getAllByIndex('operations', 'synced', 0).catch(() => []),
      ]);
      if (!alive) return;
      if (stat && stat.quota > 0) {
        const pct = Math.min(100, Math.round(stat.ratio * 100));
        storageStatusEl.textContent = `${formatBytes(stat.usage)} / ${formatBytes(stat.quota)} (${pct}%)`;
      } else {
        storageStatusEl.textContent = '—';
      }
      pendingStatusEl.textContent = `${t('pendingSyncOps')}: ${unsynced.length}`;
    } catch {
      if (!alive) return;
      storageStatusEl.textContent = '—';
      pendingStatusEl.textContent = '—';
    }
  }

  const standalone = isStandalone();
  const installHint = !standalone && isIosSafari() ? t('iosInstallHint') : null;

  const installBtn = h('button', {
    type: 'button',
    class: 'btn btn--primary',
    disabled: standalone || !canInstall(),
    onclick: async () => {
      const ok = await promptInstall();
      if (ok) toast(t('installDone'));
    },
  }, standalone ? t('installDone') : t('installApp'));

  const offInstall = onInstallAvailable((available) => {
    installBtn.disabled = standalone || !available;
  });

  const backupBtn = h('button', {
    type: 'button',
    class: 'btn btn--ghost',
    onclick: async () => {
      try {
        backupBtn.disabled = true;
        await exportAllBackup();
        toast(t('exportDone'));
      } catch {
        toast(t('exportFailed'), { kind: 'error' });
      } finally {
        backupBtn.disabled = false;
      }
    },
  }, t('exportAll'));

  const restoreBackupBtn = h('button', {
    type: 'button',
    class: 'btn btn--ghost',
    onclick: async () => {
      const ok = await confirmDialog({
        title: t('restoreBackup'),
        body: t('restoreBackupBody'),
        confirmLabel: t('import'),
        danger: true,
      });
      if (!ok) return;
      try {
        const res = await pickAndRestoreBackup();
        if (res) {
          toast(t('importDone'));
          void refreshDiagnostics();
        }
      } catch {
        toast(t('importFailed'), { kind: 'error' });
      }
    },
  }, t('import'));

  let templateIme = null;

  const saveBtn = h('button', {
    type: 'button',
    class: 'btn btn--primary',
    onclick: async () => {
      if (templateIme) await commitPending(templateIme.ime);
      dismissOwnedIme();
      setApiBase(serverInput.value);
      setImeBaseUrl(imeServerInput.value);
      resetImeProvider();
      setFontScale(fontSelect.value);
      setImeDefault(imeSelect.value);
      setTheme(themeSelect.value);
      setDailyTemplate(templateInput.value);
      setLocale(langSelect.value);
      toast(t('settingsSaved'));
    },
  }, t('settingsSave'));

  const row = (label, control, hint = null, tag = 'label') => h(tag, { class: 'settings__row' },
    h('span', { class: 'settings__label' }, label),
    h('div', { class: 'settings__control' },
      control,
      hint ? h('span', { class: 'settings__hint' }, hint) : null));

  const head = h('header', { class: 'note-view__head', dataset: { mnScrollY: '' } },
    h('h1', { class: 'page-head__title' }, t('settings')));

  const body = h('section', { class: 'page mn-surface note-view__body' },
    h('div', { class: 'page-inner mn-columns' },
      h('div', { class: 'settings' },
        row(t('language'), langSelect),
        row(t('server'), serverInput),
        row(t('imeServer'), imeServerInput, t('imeServerHint')),
        row(t('fontSize'), fontSelect),
        row(t('imeDefault'), imeSelect),
        row(t('theme'), themeSelect),
        row(t('dailyTemplate'), templateInput),
        row(t('storageUsage'), h('div', { class: 'settings__control' }, storageStatusEl, pendingStatusEl), null, 'div'),
        row(t('installApp'), installBtn, installHint),
        row(`${t('exportAll')} / ${t('import')}`, h('div', { class: 'page-head__group' }, backupBtn, restoreBackupBtn), null, 'div'),
        h('div', { class: 'settings__actions' }, saveBtn))));

  container.replaceChildren(h('div', { class: 'note-view' }, head, body));
  // Built-in Mongolian IME for the daily-note template (vertical <textarea>).
  templateIme = attachFieldIme(templateInput, { keepSelector: '.settings__actions' });
  // enhanceSelect needs a parent node to wrap the native <select>.
  selectApis.push(
    enhanceSelect(fontSelect),
    enhanceSelect(imeSelect),
    enhanceSelect(langSelect),
    enhanceSelect(themeSelect),
  );

  const offSync = on('sync-status', () => { void refreshDiagnostics(); });
  const offLocal = on('local-change', () => { void refreshDiagnostics(); });
  void refreshDiagnostics();

  return {
    destroy() {
      alive = false;
      offInstall();
      offSync();
      offLocal();
      templateIme.destroy();
      selectApis.forEach((api) => api.destroy?.());
    },
  };
}
