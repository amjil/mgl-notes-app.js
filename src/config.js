const KEY = 'mgl.apiBase';
const IME_KEY = 'mgl.imeBase';

function clean(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

function isBlockedMixedContent(url) {
  try {
    if (globalThis.location?.protocol !== 'https:') return false;
    const u = new URL(url);
    return u.protocol === 'http:' && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1';
  } catch {
    return false;
  }
}

function normalizeScheme(raw) {
  if (!raw || raw === 'off') return raw;
  const scheme = globalThis.location?.protocol === 'https:' ? 'https' : 'http';
  return /^https?:\/\//i.test(raw) ? raw : `${scheme}://${raw}`;
}

const DEFAULT_API_BASE = 'http://100.64.0.6:4001';

export function defaultApiBase() {
  const env = clean(import.meta.env?.VITE_API_BASE);
  if (env) return env;
  if (globalThis.location?.protocol === 'https:' && globalThis.location?.origin) {
    return clean(globalThis.location.origin);
  }
  return DEFAULT_API_BASE;
}

export function apiBase() {
  const stored = clean(localStorage.getItem(KEY));
  if (stored && !isBlockedMixedContent(stored)) return stored;
  return defaultApiBase();
}

export function setApiBase(url) {
  const v = clean(url);
  if (v) localStorage.setItem(KEY, v);
  else localStorage.removeItem(KEY);
}

const DEFAULT_IME_BASE_URL = 'http://100.64.0.6:3003';
const DEFAULT_HTTPS_IME_BASE_URL = 'https://ime.amjil.net';

export function defaultImeBaseUrl() {
  const env = clean(import.meta.env?.VITE_IME_BASE_URL);
  if (env) return env;
  if (globalThis.location?.protocol === 'https:') {
    return DEFAULT_HTTPS_IME_BASE_URL;
  }
  return DEFAULT_IME_BASE_URL;
}

export function imeBaseUrl() {
  const stored = clean(localStorage.getItem(IME_KEY));
  if (stored === 'off') return null;
  if (stored) {
    const fullStored = normalizeScheme(stored);
    if (!isBlockedMixedContent(fullStored)) return fullStored;
  }
  const raw = defaultImeBaseUrl();
  if (raw === 'off') return null;
  const full = normalizeScheme(raw);
  if (isBlockedMixedContent(full)) return null;
  return full;
}

export function setImeBaseUrl(url) {
  const v = clean(url);
  if (v) localStorage.setItem(IME_KEY, v);
  else localStorage.removeItem(IME_KEY);
}
