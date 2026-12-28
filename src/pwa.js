/**
 * PWA lifecycle (vite-plugin-pwa injectManifest):
 * - Install prompt management (shared by shell, settings, command palette)
 * - Standalone & iOS Safari detection
 * - Non-intrusive offline & update-ready banners (flushes open editor before reload)
 */
import { registerSW } from 'virtual:pwa-register';
import { portal } from 'mgl-common-ui';
import { t } from './i18n.js';
import { toast } from './ui/toast.js';
import { h } from './util.js';

const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

let deferredPrompt = null;
let updateSwFn = null;
let beforeReloadHook = null;
let needRefresh = false;
let isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
let bannerEl = null;

const installListeners = new Set();

export function isStandalone() {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia?.('(display-mode: standalone)').matches === true
    || window.navigator.standalone === true
  );
}

export function isIosSafari() {
  if (typeof window === 'undefined') return false;
  const ua = window.navigator.userAgent;
  const isIOS = /iPhone|iPad|iPod/i.test(ua)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isSafari = /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS/i.test(ua);
  return isIOS && isSafari;
}

export function onInstallAvailable(fn) {
  installListeners.add(fn);
  if (deferredPrompt) fn(true);
  return () => installListeners.delete(fn);
}

export function canInstall() {
  return !!deferredPrompt && !isStandalone();
}

export async function promptInstall() {
  if (!deferredPrompt) return false;
  const prompt = deferredPrompt;
  deferredPrompt = null;
  installListeners.forEach((fn) => fn(false));
  await prompt.prompt();
  const { outcome } = await prompt.userChoice;
  return outcome === 'accepted';
}

export async function applyUpdate() {
  if (!updateSwFn) return false;
  needRefresh = false;
  renderBanner();
  try {
    await beforeReloadHook?.();
  } catch (e) {
    console.warn('[pwa] pre-reload flush failed', e);
  }
  await updateSwFn(true);
  return true;
}

function renderBanner() {
  if (!isOnline) {
    if (!bannerEl) {
      bannerEl = h('div', { class: 'app-pwa-banner', role: 'status' });
      portal(bannerEl);
    }
    bannerEl.className = 'mn-overlay app-pwa-banner is-offline';
    bannerEl.hidden = false;
    bannerEl.replaceChildren(h('span', {}, `Offline · ${t('syncOffline')}`));
    return;
  }

  if (needRefresh) {
    if (!bannerEl) {
      bannerEl = h('div', { class: 'app-pwa-banner', role: 'status' });
      portal(bannerEl);
    }
    bannerEl.className = 'mn-overlay app-pwa-banner';
    bannerEl.hidden = false;
    bannerEl.replaceChildren(
      h('span', {}, t('updateReady')),
      h('button', {
        type: 'button',
        class: 'app-pwa-btn primary',
        onclick: () => { void applyUpdate(); },
      }, 'Reload'),
      h('button', {
        type: 'button',
        class: 'app-pwa-btn',
        'aria-label': t('cancel'),
        onclick: () => {
          needRefresh = false;
          renderBanner();
        },
      }, '×'),
    );
    return;
  }

  if (bannerEl) {
    bannerEl.hidden = true;
    bannerEl.replaceChildren();
  }
}

function setPrompt(e) {
  e.preventDefault();
  deferredPrompt = e;
  installListeners.forEach((fn) => fn(true));
}

export function initPwa({ onBeforeReload } = {}) {
  beforeReloadHook = onBeforeReload || null;

  window.addEventListener('beforeinstallprompt', setPrompt);
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    installListeners.forEach((fn) => fn(false));
    toast(t('installDone'));
  });
  window.addEventListener('online', () => {
    isOnline = true;
    renderBanner();
  });
  window.addEventListener('offline', () => {
    isOnline = false;
    renderBanner();
  });

  renderBanner();

  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;

  updateSwFn = registerSW({
    immediate: true,
    onNeedRefresh() {
      needRefresh = true;
      renderBanner();
    },
    onOfflineReady() {
      /* App shell & fonts are cached and ready offline */
    },
    onRegisteredSW(_swUrl, registration) {
      if (!registration) return;
      window.setInterval(() => {
        if (document.visibilityState === 'visible' && navigator.onLine) {
          void registration.update();
        }
      }, UPDATE_CHECK_INTERVAL_MS);
    },
    onRegisterError(err) {
      console.warn('[pwa] sw register failed', err);
    },
  });
}
