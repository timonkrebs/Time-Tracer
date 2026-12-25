/**
 * Time Tracer service worker — an offline app-shell for the client-only app.
 *
 * Hand-rolled (no build-time precache manifest) so it works with hashed asset
 * filenames: same-origin static assets are cached as they are loaded and served
 * stale-while-revalidate, and navigations fall back to the cached shell when
 * offline so deep links keep booting. A tab says when its app has started, and
 * which files that took (`src/app/core/offline.ts`). Only then does its shell
 * replace the cached one, so that this one never names a file that is missing.
 * A shell that has changed means a new build; the files the host has dropped
 * with it are then dropped here, too.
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

/** The shell that each tab was given, until its app has started. */
const opened = new Map();

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      try {
        await (await caches.open(CACHE)).add('/manifest.webmanifest');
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

// One after another: while the files of the build before are dropped, a tab that has it
// would still find them, and put its page back.
let keeping = Promise.resolve();
self.addEventListener('message', (event) => {
  keeping = keeping.catch(() => {}).then(() => keepBuild(event.source.id, event.data));
  event.waitUntil(keeping);
});

/** Navigations: fresh when online, the cached shell when offline (SPA fallback). */
async function networkFirstShell(event) {
  let shell;
  try {
    // For "Back" and restored tabs the browser would take the page from its own
    // cache, and with it a build whose files the host may no longer have. It has to
    // follow a redirect itself: it refuses a page that was redirected here.
    shell = await fetch(event.request.url, { cache: 'no-cache', redirect: 'manual' });
  } catch {
    const cache = await caches.open(CACHE);
    shell = (await cache.match(APP_SHELL)) || Response.error();
  }
  opened.set(event.resultingClientId, shell.clone());
  return shell;
}

/** Makes the build that has started in a tab the one that starts offline. */
async function keepBuild(tab, files) {
  const cache = await caches.open(CACHE);
  // On the first visit they were loaded before there was a worker to cache them.
  const kept = await Promise.all(
    files.map(
      async (file) => (await cache.match(file)) || keepFile(cache, file, await fetch(file)),
    ),
  );
  // Nor does a worker know the page of a tab when it was stopped since. The host may
  // have the one of the next build by now.
  const shell = opened.get(tab) || (await fetch('/'));
  opened.delete(tab);
  if (!kept.every(Boolean) || !(await isShellOf(files, shell))) return;

  const previous = await cache.match(APP_SHELL);
  const isNewBuild = previous && (await previous.text()) !== (await shell.clone().text());
  await cache.put(APP_SHELL, shell);
  if (isNewBuild) await dropMissingFiles(cache, files);
}

/** Caches a file, and says whether the host still has it. */
async function keepFile(cache, request, response) {
  const found = response.status === 200 && !isShell(response);
  if (found) await cache.put(request, response);
  return found;
}

/** Drops the files that neither this build has loaded nor the host still has. */
async function dropMissingFiles(cache, files) {
  const own = [...files, new URL(APP_SHELL, self.location.origin).href];
  const others = (await cache.keys()).filter(({ url }) => !own.includes(url));
  await Promise.allSettled(
    others.map(async (file) => {
      const response = await fetch(file.url, { method: 'HEAD', cache: 'no-store' });
      if (response.status === 404 || isShell(response)) await cache.delete(file);
    }),
  );
}

/** The host answers an address it does not know with the shell, not with a 404. */
function isShell(response) {
  return response.ok && (response.headers.get('content-type') || '').includes('text/html');
}

/** Whether a response is a shell of the app that these files are enough for. */
async function isShellOf(files, response) {
  const names = (await response.clone().text()).matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g);
  const named = [...names]
    .map(([, name]) => new URL(name, self.location.origin).href)
    .filter((url) => url.startsWith(self.location.origin));
  return named.length > 0 && named.every((url) => files.includes(url));
}

/** Static assets: serve cached immediately, refresh the cache in the background. */
async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request);
  const network = fetch(request)
    .then((response) => {
      void keepFile(cache, request, response.clone());
      return response;
    })
    .catch(() => cached);
  return cached || network;
}
