export function newId() {
  try {
    if (globalThis.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch {
    /* non-secure origin */
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function nowIso() {
  return new Date().toISOString();
}

/** Local calendar date as YYYY-MM-DD (daily document title). */
export function dateTitle(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function parseDateTitle(title) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(title || ''));
  if (!m) return null;
  const date = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(date.getTime()) ? null : date;
}

export function addDays(date, n) {
  const next = new Date(date);
  next.setDate(next.getDate() + n);
  return next;
}

export function escapeHtml(text) {
  return String(text == null ? '' : text).replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
}

/** Key-sorted JSON so semantically equal values compare equal. */
export function canonicalJson(value) {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out = {};
    Object.keys(value).sort().forEach((k) => {
      if (value[k] !== undefined) out[k] = sortKeys(value[k]);
    });
    return out;
  }
  return value;
}

export function debounce(fn, ms) {
  let timer = 0;
  const wrapped = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
  wrapped.cancel = () => clearTimeout(timer);
  return wrapped;
}

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  Object.entries(attrs || {}).forEach(([key, value]) => {
    if (value == null || value === false) return;
    if (key === 'class') el.className = value;
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
    else if (key === 'text') el.textContent = value;
    else el.setAttribute(key, value === true ? '' : value);
  });
  children.flat().forEach((child) => {
    if (child == null || child === false) return;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  });
  return el;
}

/**
 * Normalize traditional Mongolian text:
 * 1. Collapse runs of repeated FVS1..FVS3 (\u180B-\u180D) and MVS (\u180E)
 * 2. Drop a stray MVS that was placed after a plain space before a case suffix
 */
export function normalizeMongolianText(text) {
  if (!text) return '';
  return String(text)
    .replace(/([\u180B-\u180E])\1+/g, '$1')
    .replace(/(^|[\s\n\u202F])[\u180B-\u180E]+/g, '$1');
}

/**
 * Trap Tab / Shift+Tab inside a modal and return the unbind function.
 */
export function trapFocus(container) {
  const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  const onKeyDown = (e) => {
    if (e.key !== 'Tab') return;
    const nodes = Array.from(container.querySelectorAll(FOCUSABLE)).filter(
      (el) => !el.hidden && el.offsetParent !== null,
    );
    if (!nodes.length) return;
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };
  container.addEventListener('keydown', onKeyDown);
  return () => container.removeEventListener('keydown', onKeyDown);
}

/** ISO timestamp -> YYYY-MM-DD (or '' when empty/invalid). */
export function shortDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : dateTitle(d);
}

export function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** Read plain multiline text from a contenteditable element, preserving <br>/<div>/<p> breaks. */
export function readMultilineText(el) {
  if (!el) return '';
  const clone = el.cloneNode(true);
  clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
  clone.querySelectorAll('div, p').forEach((node) => {
    if (node.previousSibling) node.before('\n');
  });
  return clone.textContent.replace(/\u200b/g, '').replace(/\r\n/g, '\n');
}

export function compareCellKeys(a, b) {
  const [c1, r1] = String(a).split(',').map(Number);
  const [c2, r2] = String(b).split(',').map(Number);
  return c1 - c2 || r1 - r2;
}

/** Map physical arrow keys to vertical-lr caret movement inside table cells / flashcards. */
export function handleVerticalArrowKey(e) {
  if (e.altKey || e.metaKey || e.ctrlKey) return false;
  if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return false;
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount || typeof sel.modify !== 'function') return false;
  e.preventDefault();
  e.stopPropagation();
  const alter = e.shiftKey ? 'extend' : 'move';
  const forward = e.key === 'ArrowDown' || e.key === 'ArrowRight';
  const unit = (e.key === 'ArrowUp' || e.key === 'ArrowDown') ? 'character' : 'line';
  sel.modify(alter, forward ? 'forward' : 'backward', unit);
  return true;
}

const SAFE_URL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);

/** Return trimmed URL if its scheme is http/https/mailto/tel, otherwise ''. */
export function safeUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    return SAFE_URL_PROTOCOLS.has(u.protocol) ? s : '';
  } catch {
    return '';
  }
}
