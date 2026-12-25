// @ts-expect-error TypeScript cannot type an import by its attributes
import source from '../public/sw.js' with { loader: 'text' };

const ORIGIN = 'https://app.test';

/** The worker only looks at these parts of a request. */
interface FakeRequest {
  readonly url: string;
  readonly method: string;
  readonly mode: string;
}

const absolute = (request: FakeRequest | string): string =>
  new URL(typeof request === 'string' ? request : request.url, ORIGIN).href;

class FakeCache {
  readonly entries = new Map<string, Response>();

  constructor(private readonly fetch: (path: string) => Promise<Response>) {}

  async add(path: string): Promise<void> {
    await this.put(path, await this.fetch(path));
  }
  async match(request: FakeRequest | string): Promise<Response | undefined> {
    return this.entries.get(absolute(request))?.clone();
  }
  async put(request: FakeRequest | string, response: Response): Promise<void> {
    this.entries.set(absolute(request), response);
  }
  async delete(request: FakeRequest | string): Promise<boolean> {
    return this.entries.delete(absolute(request));
  }
  async keys(): Promise<{ url: string }[]> {
    return [...this.entries.keys()].map((url) => ({ url }));
  }
}

/** One build of the app, as deployed: its shell and the files it consists of. */
function build(id: string): Record<string, string> {
  return {
    '/index.html': `<html><head><link rel="stylesheet" href="styles-${id}.css"><link rel="modulepreload" href="chunk-${id}.js"></head><body><app-root></app-root><script src="main-${id}.js" type="module"></script></body></html>`,
    [`/main-${id}.js`]: `main of ${id}`,
    [`/styles-${id}.css`]: `styles of ${id}`,
    [`/chunk-${id}.js`]: `chunk of ${id}`,
    [`/route-${id}.js`]: `route of ${id}`, // loaded lazily, so the shell does not name it
    '/icon.svg': '<svg></svg>',
    '/manifest.webmanifest': '{}',
  };
}

describe('service worker', () => {
  /** What the host has. Like Netlify, it answers anything else with the shell. */
  let site: Record<string, string>;
  /** Answers the browser itself has kept, and gives out unless it is told to ask the host. */
  let kept: Record<string, string>;
  let online: boolean;
  let failing: (path: string) => boolean;
  /** Addresses that the host sends on to another one. */
  let moved: Record<string, string>;
  let requests: string[];
  let tabs: number;
  let caches: Map<string, FakeCache>;
  let listeners: Record<string, (event: unknown) => void>;

  const typeOf = (path: string): string =>
    path.endsWith('.js')
      ? 'text/javascript'
      : path.endsWith('.css')
        ? 'text/css'
        : path.endsWith('.svg')
          ? 'image/svg+xml'
          : path.endsWith('.webmanifest')
            ? 'application/manifest+json'
            : 'text/html; charset=utf-8';

  async function browserFetch(
    request: FakeRequest | string,
    init: RequestInit = {},
  ): Promise<Response> {
    const { pathname } = new URL(absolute(request));
    const answer = (body: string, path: string): Response =>
      new Response(body, { headers: { 'content-type': typeOf(path) } });
    if (pathname in kept && !init.cache) return answer(kept[pathname], pathname);
    if (!online || failing(pathname)) throw new TypeError('Failed to fetch');
    requests.push(`${init.method ?? 'GET'} ${pathname}`);
    if (pathname in moved) {
      if (init.redirect === 'manual') return new Response('', { status: 302 });
      return browserFetch(moved[pathname], init);
    }
    const path = pathname in site ? pathname : '/index.html';
    return path in site ? answer(site[path], path) : new Response('gone', { status: 404 });
  }

  /** Runs a listener to the end, including the work it leaves for after the answer. */
  async function dispatch(type: string, init: object = {}): Promise<Response | undefined> {
    const pending: Promise<unknown>[] = [];
    let answer: Promise<Response | undefined> | undefined;
    listeners[type]({
      ...init,
      waitUntil: (work: Promise<unknown>) => pending.push(work.catch(() => {})),
      respondWith: (response: Promise<Response | undefined>) => (answer = response),
    });
    const response = await answer;
    for (let i = 0; i < pending.length; i++) await pending[i];
    await new Promise((resolve) => setTimeout(resolve)); // unawaited cache writes
    return response;
  }

  const get = (path: string): Promise<Response | undefined> =>
    dispatch('fetch', { request: { url: ORIGIN + path, method: 'GET', mode: 'no-cors' } });
  const open = (path: string, tab = ''): Promise<Response | undefined> =>
    dispatch('fetch', {
      request: { url: ORIGIN + path, method: 'GET', mode: 'navigate' },
      resultingClientId: tab,
    });
  const text = async (response: Promise<Response | undefined>): Promise<string> =>
    (await (await response)?.text()) ?? 'nothing';
  const filesOf = (id: string): string[] =>
    [`main-${id}.js`, `chunk-${id}.js`, `styles-${id}.css`, `route-${id}.js`].map(
      (name) => `/${name}`,
    );
  /** What an app that has started tells the worker (see `keepForOffline`). */
  const report = (id: string, tab = ''): Promise<unknown> =>
    dispatch('message', { source: { id: tab }, data: filesOf(id).map((path) => ORIGIN + path) });
  /**
   * Loads the app as a browser does: the shell, the files it names, then the
   * chunk of the route. Returns the build that starts, if one does.
   */
  async function start(): Promise<string> {
    const tab = `tab-${++tabs}`;
    const id = /main-(\w+)\.js/.exec(await text(open('/r/acme/rocket', tab)))?.[1] ?? '';
    const files = await Promise.all(filesOf(id).map((path) => text(get(path)).catch(() => '')));
    if (!id || !files.every((file) => file.endsWith(`of ${id}`))) return 'nothing';
    await report(id, tab);
    return id;
  }
  const cached = (): string[] =>
    [...caches.values()].flatMap((cache) =>
      [...cache.entries.keys()].map((url) => url.slice(ORIGIN.length)),
    );

  async function startWorker(): Promise<void> {
    listeners = {};
    const self = {
      location: new URL('/sw.js', ORIGIN),
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        listeners[type] = listener;
      },
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    };
    const storage = {
      open: async (name: string) => {
        if (!caches.has(name)) caches.set(name, new FakeCache(browserFetch));
        return caches.get(name)!;
      },
      keys: async () => [...caches.keys()],
      delete: async (name: string) => caches.delete(name),
    };
    new Function('self', 'caches', 'fetch', source as string)(self, storage, browserFetch);
    await dispatch('install');
    await dispatch('activate');
  }

  beforeEach(async () => {
    site = build('A');
    kept = {};
    online = true;
    failing = () => false;
    moved = {};
    requests = [];
    tabs = 0;
    caches = new Map();
    await startWorker();
    expect(await start()).toBe('A');
  });

  describe('on the first visit', () => {
    beforeEach(async () => {
      caches = new Map();
      await startWorker();
    });

    it('keeps the app that was loaded without it', async () => {
      await report('A');
      online = false;
      expect(await start()).toBe('A');
    });

    it('keeps no other answer in place of the page', async () => {
      delete site['/index.html'];
      await report('A');
      expect(cached()).toContain('/main-A.js');
      expect(cached()).not.toContain('/index.html');
    });

    it('keeps no page whose files it did not get', async () => {
      failing = (path) => path === '/route-A.js';
      await report('A');
      expect(cached()).not.toContain('/index.html');
    });

    it.each(['main', 'styles'])(
      'keeps no page of the next build, which has other %s',
      async (name) => {
        site['/index.html'] = site['/index.html'].replace(`${name}-A`, `${name}-B`);
        await report('A');
        expect(cached()).toContain('/main-A.js');
        expect(cached()).not.toContain('/index.html');
      },
    );

    it('does not mind what others add to the page', async () => {
      const added = '<script src="https://stats.example.com/count.js"></script></body>';
      site['/index.html'] = site['/index.html'].replace('</body>', added);
      await report('A');
      expect(cached()).toContain('/index.html');
    });
  });

  it('starts the app offline, whatever address is opened', async () => {
    online = false;
    expect(await start()).toBe('A');
    expect(await text(open('/gl/any/where'))).toContain('main-A.js');
  });

  it('asks for the page once, and for no more than the page needs', async () => {
    requests = [];
    await start();
    expect(requests.sort()).toEqual([
      'GET /chunk-A.js',
      'GET /main-A.js',
      'GET /r/acme/rocket',
      'GET /route-A.js',
      'GET /styles-A.css',
    ]);
  });

  it('never takes the page that stands in for a missing file as that file', async () => {
    site = build('B'); // a deploy: the lazy chunks of A are gone
    await get('/other-A.js');
    expect(cached()).not.toContain('/other-A.js');

    // A file that is cached stays usable, although the host has only the page left.
    await get('/route-A.js');
    expect(await text(get('/route-A.js'))).toBe('route of A');
  });

  it('starts a new build offline right after its first visit', async () => {
    site = build('B');
    expect(await start()).toBe('B');
    online = false;
    expect(await start()).toBe('B');
  });

  it('starts the build before offline while the new one has not arrived', async () => {
    site = build('B');
    failing = (path) => path.includes('-B.');
    expect(await start()).toBe('nothing');
    online = false;
    expect(await start()).toBe('A');
  });

  it('does not go back to a build whose files are gone', async () => {
    await open('/', 'slow');
    site = build('B');
    expect(await start()).toBe('B');
    await report('A', 'slow');
    online = false;
    expect(await start()).toBe('B');
  });

  it('keeps a complete build when tabs of two builds start at the same time', async () => {
    await open('/', 'slow');
    site = build('B');
    await open('/', 'next');
    for (const path of filesOf('B')) await get(path);
    await Promise.all([report('B', 'next'), report('A', 'slow')]);
    online = false;
    expect(await start()).toBe('B');
  });

  it('goes on after a build that could not be kept', async () => {
    site = build('B');
    await open('/', 'next');
    online = false;
    await report('B', 'next'); // its files cannot be loaded
    online = true;
    expect(await start()).toBe('B');
    online = false;
    expect(await start()).toBe('B');
  });

  it('keeps a build complete although the next one is out before it has started', async () => {
    site = build('B');
    await open('/', 'slow');
    for (const path of filesOf('B')) await get(path);
    site = build('C');
    await report('B', 'slow');
    online = false;
    expect(await start()).toBe('B');
  });

  it('keeps the build before when a restart has made it forget the page of the tab', async () => {
    site = build('B');
    await open('/', 'slow');
    for (const path of filesOf('B')) await get(path);
    await startWorker();
    site = build('C');
    await report('B', 'slow');
    online = false;
    expect(await start()).toBe('A');
  });

  it('opens the new build for "Back" and restored tabs, too', async () => {
    kept = { '/r/acme/rocket': site['/index.html'] };
    site = build('B');
    expect(await start()).toBe('B');
    online = false;
    expect(await start()).toBe('B');
  });

  it('keeps the stored build complete when only the worker is new', async () => {
    site = build('B');
    await startWorker();
    online = false;
    expect(await start()).toBe('A');
  });

  it('drops the files a new build no longer has, and only those', async () => {
    site['/git.js'] = 'does not change';
    await get('/git.js');
    site = { ...build('B'), '/git.js': 'does not change' };
    await start();

    expect(cached().filter((path) => path.includes('-A.'))).toEqual([]);
    expect(cached()).toContain('/git.js');
    expect(cached()).toContain('/manifest.webmanifest');
  });

  it('keeps a file when the connection breaks off while it is looked for', async () => {
    site = build('B');
    failing = (path) => path === '/route-A.js';
    await start();
    expect(cached()).toContain('/route-A.js');
    expect(cached()).not.toContain('/chunk-A.js');
  });

  it('takes nothing but the app for its shell', async () => {
    await open('/icon.svg'); // opened by its address
    site['/index.html'] = '<html><body>Please log in</body></html>';
    await open('/');
    online = false;
    expect(await start()).toBe('A');
  });

  it('leaves redirects to the browser, which refuses a page that was redirected here', async () => {
    moved['/old'] = '/r/acme/rocket';
    expect((await open('/old'))?.status).toBe(302);
  });

  it('leaves other origins and its own script to the browser', () => {
    const answered = (url: string): boolean => {
      let seen = false;
      listeners['fetch']({
        request: { url, method: 'GET', mode: 'cors' },
        respondWith: () => (seen = true),
        waitUntil: () => {},
      });
      return seen;
    };
    expect(answered('https://api.github.com/repos/acme/rocket')).toBe(false);
    expect(answered(`${ORIGIN}/sw.js`)).toBe(false);
  });
});
