/**
 * Hash router.
 *   #/login  (Mgl ID; also the OIDC return target: #/login?state=…&status=…&result=…)
 *   #/today  #/today/YYYY-MM-DD
 *   #/documents  (default type=normal)  #/documents?type=all|daily|normal
 *   #/tasks
 *   #/review
 *   #/tags  #/tags/:tag
 *   #/search  (alias → documents, opens search panel)
 *   #/trash
 *   #/settings
 *   #/ime-dev  (dev build only — IME user overlay tester)
 *   #/doc/:id
 */
const listeners = new Set();

export function parseRoute(hash = location.hash) {
  const raw = hash.replace(/^#/, '') || '/today';
  const [pathPart, queryPart = ''] = raw.split('?');
  const parts = pathPart.split('/').filter(Boolean);
  const query = Object.fromEntries(new URLSearchParams(queryPart));
  const name = parts[0] || 'today';
  return { name, params: parts.slice(1).map(decodeURIComponent), query, path: raw };
}

export function navigate(path, { replace = false } = {}) {
  const hash = `#${path.startsWith('/') ? path : `/${path}`}`;
  if (location.hash === hash) {
    listeners.forEach((fn) => fn(parseRoute(hash)));
    return;
  }
  if (replace) {
    history.replaceState(null, '', hash);
    listeners.forEach((fn) => fn(parseRoute(hash)));
  } else {
    location.hash = hash;
  }
}

export function onRoute(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const DATE_TITLE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function docPath({ id, type = 'normal', title = '', blockId = null } = {}) {
  const q = blockId ? `?block=${encodeURIComponent(blockId)}` : '';
  if (title && type === 'daily') {
    return `/today/${encodeURIComponent(title)}${q}`;
  }
  return `/doc/${encodeURIComponent(id)}${q}`;
}

export function docHref(target) {
  return `#${docPath(target)}`;
}

globalThis.window?.addEventListener('hashchange', () => {
  const route = parseRoute();
  listeners.forEach((fn) => fn(route));
});
