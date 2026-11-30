/**
 * App frame after Nomio / xamt layout: a slim horizontal shell with a quiet
 * typography-first vertical rail and a main area. On mobile chrome the rail
 * becomes a drawer (hidden until the menu button or an edge swipe).
 */
import { h } from '../util.js';
import { t } from '../i18n.js';
import { on } from '../events.js';
import { imeMode, onImeModeChange, preferVirtualIme, toggleImeMode } from '../ime/index.js';
import { syncNow } from '../sync/sync.js';
import { openCommandPalette } from './commands.js';
import { canInstall, onInstallAvailable, promptInstall } from '../pwa.js';

const EDGE = 28;
const SWIPE_DISTANCE = 60;
const SWIPE_DRIFT = 50;

const NAV = [
  { id: 'today', href: '#/today', label: () => t('today') },
  { id: 'documents', href: '#/documents', label: () => t('documents') },
  { id: 'tasks', href: '#/tasks', label: () => t('tasks') },
  { id: 'review', href: '#/review', label: () => t('review') },
  { id: 'tags', href: '#/tags', label: () => t('tags') },
  { id: 'graph', href: '#/graph', label: () => t('graphNav') },
  { id: 'trash', href: '#/trash', label: () => t('trash') },
  { id: 'settings', href: '#/settings', label: () => t('settings') },
];

function createLogoutIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const path1 = document.createElementNS(ns, 'path');
  path1.setAttribute('d', 'M6 2.5H3.5a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1H6');
  const path2 = document.createElementNS(ns, 'path');
  path2.setAttribute('d', 'M10.5 11.2 13.5 8l-3-3.2M13.2 8H6');
  svg.append(path1, path2);
  return svg;
}

export function createShell({ onLogout }) {
  const offs = [];

  const brand = h('a', {
    class: 'app-rail__brand',
    href: '#/today',
    title: t('appName'),
  }, t('appName'));

  const links = NAV.map((item) => h('a', {
    class: 'app-rail__link',
    href: item.href,
    dataset: { nav: item.id },
  }, h('span', { class: 'app-rail__label' }, item.label())));

  const imeBtn = h('button', {
    type: 'button',
    class: 'app-rail__btn app-rail__ime',
    title: t('imeToggle'),
    onmousedown: (e) => e.preventDefault(),
    onclick: () => toggleImeMode(),
  });
  const renderIme = (mode) => {
    imeBtn.textContent = mode === 'mongol' ? 'ᠮ' : mode === 'latin' ? 'A' : '⌨';
    imeBtn.classList.toggle('is-latin', mode !== 'mongol');
    imeBtn.title = mode === 'system' ? t('imeSystem') : t('imeToggle');
  };
  renderIme(imeMode());
  offs.push(onImeModeChange(renderIme));

  const syncBtn = h('button', {
    type: 'button',
    class: 'app-rail__btn app-sync',
    title: t('sync'),
    'aria-label': t('sync'),
    dataset: { status: 'idle' },
    onclick: () => syncNow(),
  }, h('span', { class: 'app-sync__dot' }));

  offs.push(on('sync-status', ({ status, message }) => {
    syncBtn.dataset.status = status;
    const label = {
      ok: t('syncOk'), syncing: t('syncing'), error: t('syncError'), offline: t('syncOffline'),
    }[status] || t('sync');
    syncBtn.title = message && status === 'error' ? `${label}: ${message}` : label;
  }));

  const cmdBtn = h('button', {
    type: 'button',
    class: 'app-rail__btn',
    title: t('commands'),
    'aria-label': t('commands'),
    onclick: () => openCommandPalette(),
  }, '⌘');

  const installBtn = h('button', {
    type: 'button',
    class: 'app-rail__btn app-rail__install',
    title: t('installApp'),
    'aria-label': t('installApp'),
    hidden: !canInstall(),
    onclick: () => { void promptInstall(); },
  }, '↓');
  offs.push(onInstallAvailable((available) => {
    installBtn.hidden = !available;
  }));

  const logoutBtn = h('button', {
    type: 'button',
    class: 'app-rail__btn app-rail__logout',
    title: t('logout'),
    'aria-label': t('logout'),
    onclick: () => onLogout(),
  }, createLogoutIcon());

  const rail = h('aside', { class: 'app-rail mn-rail' },
    brand,
    h('div', { class: 'app-rail__rule' }),
    h('nav', { class: 'app-rail__links' }, links),
    h('div', { class: 'app-rail__foot' }, imeBtn, cmdBtn, syncBtn, installBtn, logoutBtn),
  );

  const backdrop = h('div', { class: 'app-drawer-backdrop', onclick: () => setDrawer(false) });
  const menuBtn = h('button', {
    type: 'button',
    class: 'app-menu-btn',
    title: t('menu'),
    'aria-label': t('menu'),
    onclick: () => {
      if (document.body.classList.contains('mgl-ime-mobile-open')) return;
      setDrawer(true);
    },
  }, '☰');
  const main = h('main', { class: 'app-main' });
  const root = h('div', { class: 'app-shell mn-shell' }, rail, backdrop, main);

  function setDrawer(open) {
    root.classList.toggle('is-drawer-open', open);
  }

  const narrowMq = window.matchMedia('(max-width: 960px)');

  function isDrawerChrome() {
    // Match IME mobile profile, and keep width-only responsive drawer.
    return preferVirtualIme() || narrowMq.matches;
  }

  function syncChrome() {
    const drawer = isDrawerChrome();
    root.classList.toggle('is-drawer-chrome', drawer);
    if (!drawer) setDrawer(false);
  }
  syncChrome();
  window.addEventListener('resize', syncChrome);
  narrowMq.addEventListener?.('change', syncChrome);
  // Virtual keyboard up while editing: keep the nav rail closed.
  const onImeShow = () => setDrawer(false);
  document.addEventListener('mgl-ime-keyboard-show', onImeShow);

  offs.push(() => {
    window.removeEventListener('resize', syncChrome);
    narrowMq.removeEventListener?.('change', syncChrome);
    document.removeEventListener('mgl-ime-keyboard-show', onImeShow);
  });

  let start = null;
  root.addEventListener('touchstart', (e) => {
    if (!isDrawerChrome() || e.touches.length !== 1) {
      start = null;
      return;
    }
    start = { x: e.touches[0].clientX, y: e.touches[0].clientY, target: e.target };
  }, { passive: true });
  root.addEventListener('touchend', (e) => {
    const s = start;
    start = null;
    if (!s || !isDrawerChrome()) return;
    // Don't pull the nav over the editor while the virtual keyboard is up.
    if (document.body.classList.contains('mgl-ime-mobile-open')) return;
    const touch = e.changedTouches[0];
    const dx = touch.clientX - s.x;
    if (Math.abs(touch.clientY - s.y) >= SWIPE_DRIFT) return;
    const open = root.classList.contains('is-drawer-open');
    if (open && dx < -SWIPE_DISTANCE) setDrawer(false);
    else if (!open && s.x < EDGE && dx > SWIPE_DISTANCE) setDrawer(true);
  }, { passive: true });

  const onKeyDown = (e) => {
    if (e.key === 'Escape' && root.classList.contains('is-drawer-open')) setDrawer(false);
  };
  document.addEventListener('keydown', onKeyDown);
  offs.push(() => document.removeEventListener('keydown', onKeyDown));

  return {
    root,
    main,
    /** Sit the mobile menu control at the top of the page head column. */
    placeMenu() {
      const head = main.querySelector('.note-view__head');
      if (!head) return;
      if (head.firstElementChild !== menuBtn) head.prepend(menuBtn);
    },
    setActive(id) {
      links.forEach((a) => a.classList.toggle('is-active', a.dataset.nav === id));
      setDrawer(false);
      syncChrome();
    },
    destroy() {
      offs.splice(0).forEach((fn) => fn());
      root.remove();
    },
  };
}
