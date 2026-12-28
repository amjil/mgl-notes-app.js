import { clientsClaim } from 'workbox-core';
import {
  cleanupOutdatedCaches,
  createHandlerBoundToURL,
  precacheAndRoute,
} from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { CacheFirst, NetworkOnly } from 'workbox-strategies';
import { CacheableResponsePlugin } from 'workbox-cacheable-response';
import { ExpirationPlugin } from 'workbox-expiration';

cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST);
clientsClaim();

function isSameOrigin(url) {
  return url.origin === self.location.origin;
}

// Offline SPA fallback for Notes hash routes
registerRoute(
  new NavigationRoute(createHandlerBoundToURL('/index.html'), {
    denylist: [
      /^\/api\//,
      /^\/auth\//,
      /^\/oauth\//,
      /^\/health$/,
      /^\/ready$/,
    ],
  }),
);

// Same-origin API / OAuth endpoints always bypass cache
registerRoute(
  ({ url }) => (
    isSameOrigin(url)
    && (url.pathname.startsWith('/api/')
      || url.pathname.startsWith('/auth/')
      || url.pathname.startsWith('/oauth/'))
  ),
  new NetworkOnly(),
);

// Traditional Mongolian fonts: Cache-First so offline vertical text never falls back
registerRoute(
  ({ url }) => isSameOrigin(url) && /\.(?:woff2?|ttf|otf)$/i.test(url.pathname),
  new CacheFirst({
    cacheName: 'mgl-notes-fonts',
    plugins: [
      new CacheableResponsePlugin({ statuses: [0, 200] }),
      new ExpirationPlugin({ maxEntries: 20, maxAgeSeconds: 365 * 24 * 60 * 60 }),
    ],
  }),
);

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});
