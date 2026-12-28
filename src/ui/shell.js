/**
 * App frame after Nomio / xamt layout: a slim horizontal shell with a quiet
 * typography-first vertical rail and a main area. On mobile chrome the rail
 * becomes a drawer (hidden until the menu button or an edge swipe).
 */
import { portal } from 'mgl-common-ui';
import { h } from '../util.js';
import { t } from '../i18n.js';
import { on } from '../events.js';
import { currentUser, onSessionChange } from '../session.js';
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

function createSvgIcon(paths, size = 15) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

function isMongolian(text) {
  return /[\u1800-\u18AF]/.test(String(text || ''));
}

function userDisplayName(user) {
  if (!user) return 'Notes';
  return (
    user.display_name
    || user.name
    || user.username
    || (user.email ? String(user.email).split('@')[0] : '')
    || 'Notes'
  );
}

function userSubLabel(user, display) {
  if (!user) return '';
  if (user.username && user.username !== display) return `@${user.username}`;
  if (user.email && user.email !== display) return user.email;
  return '';
}

function avatarInitial(name) {
  const s = String(name || '').trim();
  if (!s) return 'N';
  const chars = Array.from(s);
  const first = chars[0];
  if (!first) return 'N';
  const cp = first.codePointAt(0) ?? 0;
  if (cp >= 0x1800 && cp <= 0x18af) {
    const next = chars[1]?.codePointAt(0) ?? 0;
    if ((next >= 0x180b && next <= 0x180d) || next === 0x180f) {
      return first + chars[1];
    }
    return first;
  }
  return first.toUpperCase();
}

function statusLabelOf(status) {
  return {
    ok: t('syncOk'),
    idle: navigator.onLine === false ? t('syncOffline') : t('syncOk'),
    syncing: t('syncing'),
    error: t('syncError'),
    offline: t('syncOffline'),
  }[status] || t('syncOk');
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

  // ---------------------------------------------------------------------------
  // Profile button + bottom-right connection status dot + Nomio-style popover
  // ---------------------------------------------------------------------------
  let menuOpen = false;
  let syncState = navigator.onLine === false ? 'offline' : 'idle';
  let syncErrorMsg = '';

  const avatarContent = h('span', { class: 'app-avatar-inner' });
  const statusDot = h('span', {
    class: 'app-avatar-status',
    dataset: { status: syncState },
    'aria-hidden': 'true',
  });

  const avatarBtn = h('button', {
    type: 'button',
    class: 'app-avatar-btn',
    'aria-haspopup': 'menu',
    'aria-expanded': 'false',
    onclick: () => toggleMenu(),
  }, avatarContent);

  const avatarWrap = h('div', { class: 'app-avatar-wrap' }, avatarBtn, statusDot);

  const menuNameEl = h('span', { class: 'app-profile-menu__name' });
  const menuSubEl = h('span', { class: 'app-profile-menu__sub' });
  const menuConnDot = h('span', {
    class: 'app-profile-menu__conn-dot',
    dataset: { status: syncState },
  });
  const menuConnText = h('span', { class: 'app-profile-menu__conn-text' });
  const menuHead = h('div', { class: 'app-profile-menu__head' },
    menuNameEl,
    menuSubEl,
    h('span', { class: 'app-profile-menu__conn' }, menuConnDot, menuConnText),
  );

  // 1. IME mode toggle (cycles MN -> Latin -> System without closing menu)
  const imeGlyph = h('span', { class: 'app-profile-menu__glyph' });
  const imeLabel = h('span', { class: 'app-profile-menu__label' });
  const imeItem = h('button', {
    type: 'button',
    role: 'menuitem',
    class: 'app-profile-menu__item',
    onmousedown: (e) => e.preventDefault(),
    onclick: () => toggleImeMode(),
  }, imeGlyph, imeLabel);

  const renderIme = (mode) => {
    imeGlyph.textContent = mode === 'mongol' ? 'ᠮ' : mode === 'latin' ? 'A' : '⌨';
    imeGlyph.classList.toggle('is-script', mode === 'mongol');
    const text = mode === 'mongol' ? t('langMn') : mode === 'latin' ? 'Latin' : t('imeSystem');
    imeLabel.textContent = text;
    imeLabel.classList.toggle('is-sideways', !isMongolian(text));
    imeItem.title = mode === 'system' ? t('imeSystem') : t('imeToggle');
  };
  renderIme(imeMode());
  offs.push(onImeModeChange(renderIme));

  // 2. Command palette
  const cmdItem = h('button', {
    type: 'button',
    role: 'menuitem',
    class: 'app-profile-menu__item',
    onclick: () => {
      closeMenu();
      setDrawer(false);
      openCommandPalette();
    },
  },
    h('span', { class: 'app-profile-menu__glyph' }, '⌘'),
    h('span', {
      class: `app-profile-menu__label${isMongolian(t('commands')) ? '' : ' is-sideways'}`,
    }, t('commands')),
  );

  // 3. Sync now
  const syncItem = h('button', {
    type: 'button',
    role: 'menuitem',
    class: 'app-profile-menu__item',
    onclick: () => {
      closeMenu();
      setDrawer(false);
      syncNow();
    },
  },
    createSvgIcon([
      'M21 12a9 9 0 1 1-2.64-6.36',
      'M21 3v6h-6',
    ], 15),
    h('span', {
      class: `app-profile-menu__label${isMongolian(t('sync')) ? '' : ' is-sideways'}`,
    }, t('sync')),
  );

  // Optional: Install PWA (only visible when install prompt is available)
  const installItem = h('button', {
    type: 'button',
    role: 'menuitem',
    class: 'app-profile-menu__item',
    hidden: !canInstall(),
    onclick: () => {
      closeMenu();
      setDrawer(false);
      void promptInstall();
    },
  },
    createSvgIcon([
      'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4',
      'M7 10l5 5 5-5',
      'M12 15V3',
    ], 15),
    h('span', {
      class: `app-profile-menu__label${isMongolian(t('installApp')) ? '' : ' is-sideways'}`,
    }, t('installApp')),
  );
  offs.push(onInstallAvailable((available) => {
    installItem.hidden = !available;
  }));

  // 4. Logout
  const logoutItem = h('button', {
    type: 'button',
    role: 'menuitem',
    class: 'app-profile-menu__item is-danger',
    onclick: () => {
      closeMenu();
      setDrawer(false);
      onLogout();
    },
  },
    createSvgIcon([
      'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4',
      'M16 17l5-5-5-5',
      'M21 12H9',
    ], 15),
    h('span', {
      class: `app-profile-menu__label${isMongolian(t('logout')) ? '' : ' is-sideways'}`,
    }, t('logout')),
  );

  const menu = h('div', {
    class: 'app-profile-menu',
    role: 'menu',
    'aria-label': 'Account menu',
    hidden: true,
  },
    menuHead,
    h('div', { class: 'app-profile-menu__items' },
      imeItem,
      cmdItem,
      syncItem,
      installItem,
      logoutItem,
    ),
  );
  portal(menu);

  function renderUser(user = currentUser()) {
    const name = userDisplayName(user);
    const sub = userSubLabel(user, name);
    const initial = avatarInitial(name);

    avatarContent.replaceChildren();
    if (user?.avatar_url) {
      avatarContent.append(h('img', {
        class: 'app-avatar-img',
        src: user.avatar_url,
        alt: '',
      }));
    } else {
      avatarContent.append(h('span', {
        class: isMongolian(initial) ? 'app-avatar-mn' : '',
        'aria-hidden': 'true',
      }, initial));
    }

    menuNameEl.textContent = name;
    menuNameEl.classList.toggle('is-sideways', !isMongolian(name));

    menuSubEl.textContent = sub;
    menuSubEl.hidden = !sub;
    menuSubEl.classList.toggle('is-mn', isMongolian(sub));

    syncStatusUI();
  }

  function syncStatusUI() {
    const name = userDisplayName(currentUser());
    const statusText = statusLabelOf(syncState);
    const detail = syncErrorMsg && syncState === 'error'
      ? `${statusText}: ${syncErrorMsg}`
      : statusText;

    avatarBtn.title = `${name} · ${detail}`;
    avatarBtn.setAttribute('aria-label', avatarBtn.title);
    menuConnText.textContent = statusText;
    menuConnText.classList.toggle('is-sideways', !isMongolian(statusText));
    menuConnText.title = detail;
  }

  function renderSyncStatus(status, message = '') {
    syncState = status || 'idle';
    syncErrorMsg = message || '';
    statusDot.dataset.status = syncState;
    menuConnDot.dataset.status = syncState;
    syncStatusUI();
  }

  renderUser();
  renderSyncStatus(syncState);

  offs.push(onSessionChange(({ user }) => renderUser(user)));
  offs.push(on('sync-status', ({ status, message }) => renderSyncStatus(status, message)));

  const onOnline = () => {
    if (syncState === 'offline') renderSyncStatus('idle');
  };
  const onOffline = () => renderSyncStatus('offline');
  window.addEventListener('online', onOnline);
  window.addEventListener('offline', onOffline);
  offs.push(() => {
    window.removeEventListener('online', onOnline);
    window.removeEventListener('offline', onOffline);
  });

  function positionMenu() {
    const rect = avatarWrap.getBoundingClientRect();
    const vh = window.visualViewport?.height ?? window.innerHeight;
    const vw = window.visualViewport?.width ?? window.innerWidth;
    const left = Math.max(8, Math.round(rect.right + 10));
    const bottom = Math.max(10, Math.round(vh - rect.bottom));
    menu.style.left = `${left}px`;
    menu.style.bottom = `${bottom}px`;
    menu.style.maxWidth = `${Math.max(140, Math.round(vw - left - 12))}px`;
  }

  function closeMenu() {
    if (!menuOpen) return;
    menuOpen = false;
    menu.hidden = true;
    avatarBtn.classList.remove('is-active');
    avatarBtn.setAttribute('aria-expanded', 'false');
  }

  function openMenu() {
    menuOpen = true;
    menu.hidden = false;
    avatarBtn.classList.add('is-active');
    avatarBtn.setAttribute('aria-expanded', 'true');
    positionMenu();
  }

  function toggleMenu() {
    if (menuOpen) closeMenu();
    else openMenu();
  }

  const onDocPointerDown = (e) => {
    if (!menuOpen) return;
    if (avatarWrap.contains(e.target) || menu.contains(e.target)) return;
    closeMenu();
  };
  const onMenuResize = () => {
    if (menuOpen) positionMenu();
  };
  document.addEventListener('pointerdown', onDocPointerDown, true);
  window.addEventListener('resize', onMenuResize);
  window.visualViewport?.addEventListener('resize', onMenuResize);
  offs.push(() => {
    document.removeEventListener('pointerdown', onDocPointerDown, true);
    window.removeEventListener('resize', onMenuResize);
    window.visualViewport?.removeEventListener('resize', onMenuResize);
    menu.remove();
  });

  // ---------------------------------------------------------------------------
  // Rail & Mobile Drawer
  // ---------------------------------------------------------------------------
  const rail = h('aside', { class: 'app-rail mn-rail' },
    brand,
    h('div', { class: 'app-rail__rule' }),
    h('nav', { class: 'app-rail__links' }, links),
    h('div', { class: 'app-rail__foot' }, avatarWrap),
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
    if (!open) closeMenu();
  }

  const narrowMq = window.matchMedia('(max-width: 960px)');

  function isDrawerChrome() {
    return preferVirtualIme() || narrowMq.matches;
  }

  function syncChrome() {
    const drawer = isDrawerChrome();
    root.classList.toggle('is-drawer-chrome', drawer);
    if (!drawer) setDrawer(false);
    if (menuOpen) positionMenu();
  }
  syncChrome();
  window.addEventListener('resize', syncChrome);
  narrowMq.addEventListener?.('change', syncChrome);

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
    if (document.body.classList.contains('mgl-ime-mobile-open')) return;
    const touch = e.changedTouches[0];
    const dx = touch.clientX - s.x;
    if (Math.abs(touch.clientY - s.y) >= SWIPE_DRIFT) return;
    const open = root.classList.contains('is-drawer-open');
    if (open && dx < -SWIPE_DISTANCE) setDrawer(false);
    else if (!open && s.x < EDGE && dx > SWIPE_DISTANCE) setDrawer(true);
  }, { passive: true });

  const onKeyDown = (e) => {
    if (e.key !== 'Escape') return;
    if (menuOpen) {
      e.preventDefault();
      closeMenu();
    } else if (root.classList.contains('is-drawer-open')) {
      e.preventDefault();
      setDrawer(false);
    }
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
      closeMenu();
      offs.splice(0).forEach((fn) => fn());
      root.remove();
    },
  };
}
