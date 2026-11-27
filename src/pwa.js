/**
 * Register the service worker (production) and surface install / update UX.
 * Waiting workers never force-reload active editing sessions automatically.
 */
import { t } from './i18n.js';
import { toast } from './ui/toast.js';

let deferredPrompt = null;
let waitingWorker = null;
let reloadOnControllerChange = false;
const installListeners = new Set();

export function onInstallAvailable(fn) {
  installListeners.add(fn);
  if (deferredPrompt) fn(true);
  return () => installListeners.delete(fn);
}

export function canInstall() {
  return !!deferredPrompt;
}

export async function promptInstall() {
  if (!deferredPrompt) return false;
  const prompt = deferredPrompt;
  deferredPrompt = null;
  installListeners.forEach((fn) => fn(false));
  prompt.prompt();
  const { outcome } = await prompt.userChoice;
  return outcome === 'accepted';
}

/** Explicitly activate a waiting service worker and reload when safe. */
export function applyUpdate() {
  if (!waitingWorker) return false;
  reloadOnControllerChange = true;
  waitingWorker.postMessage({ type: 'SKIP_WAITING' });
  return true;
}

function setPrompt(e) {
  e.preventDefault();
  deferredPrompt = e;
  installListeners.forEach((fn) => fn(true));
}

export function initPwa() {
  window.addEventListener('beforeinstallprompt', setPrompt);
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    installListeners.forEach((fn) => fn(false));
    toast(t('installDone'));
  });

  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;

  let refreshing = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!reloadOnControllerChange || refreshing) return;
    refreshing = true;
    window.location.reload();
  });

  const notifyWaiting = (worker) => {
    if (!worker || worker.state !== 'installed' || !navigator.serviceWorker.controller) return;
    if (waitingWorker === worker) return;
    waitingWorker = worker;
    // Wait until the user reopens the app (or explicitly calls applyUpdate) so edits are never lost.
    toast(t('updateReady'), { ms: 6000 });
  };

  navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).then((reg) => {
    notifyWaiting(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const worker = reg.installing;
      if (!worker) return;
      worker.addEventListener('statechange', () => notifyWaiting(worker));
    });
  }).catch((e) => {
    console.warn('[pwa] sw register failed', e);
  });
}
