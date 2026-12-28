import { apiBase } from '../config.js';
import { clearSession, token } from '../session.js';

export class ApiError extends Error {
  constructor(message, { status = 0, body = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }

  get network() {
    return this.status === 0;
  }
}

export function errorMessage(body, status) {
  if (body && typeof body === 'object') {
    if (typeof body.error === 'string') return body.error;
    if (body.error && typeof body.error.message === 'string') return body.error.message;
    if (typeof body.message === 'string') return body.message;
    if (body.errors) return JSON.stringify(body.errors);
  }
  return `HTTP ${status}`;
}

export async function fetchWithTimeout(url, init, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = timeoutMs > 0
    ? setTimeout(() => controller.abort(new Error('Request timeout')), timeoutMs)
    : 0;
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (e) {
    throw new ApiError('Cannot reach sync server', { status: 0, body: String(e) });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function request(path, {
  method = 'GET',
  body,
  auth = true,
  query,
  timeoutMs = 15000,
} = {}) {
  const url = new URL(apiBase() + path);
  Object.entries(query || {}).forEach(([k, v]) => {
    if (v != null) url.searchParams.set(k, String(v));
  });

  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (auth && token()) headers.Authorization = `Bearer ${token()}`;

  const res = await fetchWithTimeout(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, timeoutMs);

  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }

  // Only expire a real session; bare 401s (no bearer) must not toast "session expired" on the login page.
  if (res.status === 401 && auth && token()) clearSession('expired');
  if (!res.ok) throw new ApiError(errorMessage(data, res.status), { status: res.status, body: data });
  return data;
}
