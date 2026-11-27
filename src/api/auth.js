import { ApiError, request } from './client.js';
import { sha256 } from './sha256.js';
import { clearSession, setSession } from '../session.js';

/**
 * Sign-in goes through Mgl ID (OpenID Connect) only. The notes server is the
 * confidential OIDC client; this app uses PKCE against the server:
 *
 *   start    → authorize_url + state   (we keep state + code_verifier)
 *   browser  → mgl-id → server callback → redirect back to `#/login?state&status&result`
 *   exchange → { token, user }         (single use)
 */

const PENDING_KEY = 'mgl.oidc';
const POLL_INTERVAL_MS = 1500;
const POLL_MAX_TRIES = 8;

export class OidcError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'OidcError';
    this.code = code;
  }
}

export function base64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function newCodeVerifier() {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function pkceChallenge(verifier) {
  const bytes = new TextEncoder().encode(verifier);
  // crypto.subtle only exists in secure contexts (https / localhost). Over plain
  // http on a LAN or Tailnet IP it is undefined, so use the pure-JS fallback.
  if (globalThis.crypto?.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return base64url(new Uint8Array(digest));
  }
  return base64url(sha256(bytes));
}

export function oidcRedirectUri() {
  return `${location.origin}${location.pathname}#/login`;
}

function savePending(value) {
  sessionStorage.setItem(PENDING_KEY, JSON.stringify(value));
}

function loadPending() {
  try {
    return JSON.parse(sessionStorage.getItem(PENDING_KEY) || 'null');
  } catch {
    return null;
  }
}

function clearPending() {
  sessionStorage.removeItem(PENDING_KEY);
}

/** Whether the server has Mgl ID login enabled. Network errors bubble up. */
export async function oidcConfig() {
  try {
    const res = await request('/api/auth/oidc/config', { auth: false });
    return !!res?.enabled;
  } catch (e) {
    if (e instanceof ApiError && e.status === 503) return false;
    throw e;
  }
}

/** Ask the server for an authorize URL. Returns the URL to navigate to. */
export async function startOidcLogin() {
  const verifier = newCodeVerifier();
  const res = await request('/api/auth/oidc/start', {
    method: 'POST',
    auth: false,
    body: {
      code_challenge: await pkceChallenge(verifier),
      redirect_uri: oidcRedirectUri(),
    },
  });
  savePending({ state: res.state, verifier });
  return res.authorize_url;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function exchange(state, verifier) {
  for (let i = 0; i < POLL_MAX_TRIES; i += 1) {
    let res;
    try {
      res = await request('/api/auth/oidc/exchange', {
        method: 'POST',
        auth: false,
        body: { state, code_verifier: verifier },
      });
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      if (e.status === 401) throw new OidcError(e.body?.code || 'login_failed', e.message);
      if (e.status === 404) throw new OidcError('invalid_state', e.message);
      if (e.status === 410) throw new OidcError('expired', e.message);
      throw e;
    }
    if (res?.token && res.user) return res;
    if (!res?.pending) throw new OidcError('invalid_response');
    await sleep(POLL_INTERVAL_MS);
  }
  throw new OidcError('expired');
}

const inflight = new Map();

/**
 * Finish the browser round trip using the query appended to the redirect URI.
 * Resolves with the signed-in user; rejects with `OidcError` (`.code`).
 */
export function finishOidcLogin({ state, status, result }) {
  if (inflight.has(state)) return inflight.get(state);
  const p = (async () => {
    const pending = loadPending();
    if (!state || !pending || pending.state !== state) throw new OidcError('invalid_state');
    let shouldClear = true;
    try {
      if (status !== 'ok') throw new OidcError(result || 'login_failed');
      const res = await exchange(state, pending.verifier);
      setSession(res.token, res.user);
      return res.user;
    } catch (e) {
      // Preserve PKCE verifier on transient network failures so a reload/retry can complete exchange.
      if (e instanceof ApiError && e.network) shouldClear = false;
      throw e;
    } finally {
      if (shouldClear) clearPending();
    }
  })();
  inflight.set(state, p);
  p.then(() => inflight.delete(state), () => inflight.delete(state));
  return p;
}

export async function logout() {
  try {
    await request('/api/auth/logout', { method: 'POST' });
  } catch {
    /* the local session is dropped either way */
  }
  clearSession('logout');
}

export async function me() {
  const res = await request('/api/auth/me');
  return res.user;
}
