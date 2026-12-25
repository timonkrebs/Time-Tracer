/**
 * Time Tracer service worker — an offline app-shell for the client-only app.
 *
 * Hand-rolled (no build-time precache manifest) so it works with hashed asset
 * filenames: the app shell is cached on install and with every page load,
 * same-origin static assets are served stale-while-revalidate, and navigations
 * fall back to the cached shell when offline so deep links keep booting. A shell
 * that has changed means a new build; the files the host has dropped with it are
 * then dropped here, too.
 *
 * It deliberately ignores cross-origin requests, so calls to the GitHub /
 * GitLab / Bitbucket / Azure DevOps APIs (and any self-hosted instance) are
 * never intercepted or cached — repository content still goes straight to the
 * provider and nowhere else.
 */
// Stays the same from build to build: a new name would empty the cache of the page
// that is just loading.
const VERSION = 'v1';
const CACHE = `time-tracer-${VERSION}`;
const APP_SHELL = '/index.html';

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      try {
        // Only for the first visit. After that each page load stores its own shell: one
        // whose files nobody has loaded yet would not start offline.
        if (!(await cache.match(APP_SHELL))) await storeShell(await fetch('/'));
        await cache.add('/manifest.webmanifest');
      } catch {
        /* non-fatal */
      }
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)));
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // Only same-origin assets are cached — never the provider APIs / repo content.
  if (url.origin !== self.location.origin) return;
  // Let the browser manage the worker script's own updates.
  if (url.pathname === '/sw.js') return;

  if (request.mode === 'navigate') {
    event.respondWith(networkFirstShell(event));
    return;
  }

  event.respondWith(staleWhileRevalidate(request));
});

/** Navigations: fresh when online, the cached shell when offline (SPA fallback). */
async function networkFirstShell(event) {
  try {
    // For "Back" and restored tabs the browser would take the page from its own
    // cache, and with it a build whose files the host may no longer have.
    const response = await fetch(event.request.url, { cache: 'no-cache', redirect: 'manual' });
    event.waitUntil(storeShell(response.clone()));
    return response;
  } catch {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(APP_SHELL);
    return cached || Response.error();
  }
}

/** Keeps the page of a navigation, unless it is something else: an icon, a login page. */
async function storeShell(response) {
  const html = isShell(response) ? await response.clone().text() : '';
  if (!html.includes('<app-root')) return;
  const cache = await caches.open(CACHE);
  const previous = await cache.match(APP_SHELL);
  const isNewBuild = previous && (await previous.text()) !== html;
  await cache.put(APP_SHELL, response);
  if (isNewBuild) await dropMissingFiles(cache);
}

/** Drops the files the host no longer has. Those that both builds use stay. */
async function dropMissingFiles(cache) {
  const shell = new URL(APP_SHELL, self.location.origin).href;
  const files = (await cache.keys()).filter(({ url }) => url !== shell);
  await Promise.allSettled(
    files.map(async (file) => {
      const response = await fetch(file.url, { method: 'HEAD', cache: 'no-store' });
      if (response.status === 404 || isShell(response)) await cache.delete(file);
    }),
  );
}

/** The host answers an address it does not know with the shell, not with a 404. */
function isShell(response) {
  return response.ok && (response.headers.get('content-type') || '').includes('text/html');
}

/** Static assets: serve cached immediately, refresh the cache in the background. */
async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request);
  const network = fetch(request)
    .then((response) => {
      if (response.status === 200 && !isShell(response)) cache.put(request, response.clone());
      return response;
    })
    .catch(() => cached);
  return cached || network;
}
