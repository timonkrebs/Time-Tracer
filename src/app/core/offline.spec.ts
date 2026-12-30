import { ApplicationRef, Component, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, Routes, provideRouter } from '@angular/router';

import { keepForOffline } from './offline';

@Component({ template: '' })
class Page {}

const gone = () => Promise.reject(new TypeError('Failed to fetch dynamically imported module'));

describe('keepForOffline', () => {
  const postMessage = vi.fn();
  const register = vi.fn(async () => undefined);
  const workers = {
    register,
    ready: Promise.resolve({ active: { postMessage } }),
  } as unknown as ServiceWorkerContainer;
  let loaded: string[];

  beforeEach(() => {
    loaded = ['/main.js', '/styles.css', '/icon.svg'].map((path) => location.origin + path);
    loaded.push('https://cdn.example.com/elsewhere.js');
    vi.spyOn(performance, 'getEntriesByType').mockImplementation(() =>
      loaded.map((name) => ({ name }) as PerformanceEntry),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    postMessage.mockReset();
  });

  /** Opens the first page of an app with these routes. */
  async function start(routes: Routes): Promise<ApplicationRef> {
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideRouter(routes)],
      rethrowApplicationErrors: false,
    });
    await TestBed.inject(Router)
      .navigateByUrl('/')
      .catch(() => undefined);
    return TestBed.inject(ApplicationRef);
  }

  it('names the files of the app to the worker, once every page is loaded', async () => {
    const loadComponent = async () => {
      loaded.push(`${location.origin}/other.js`);
      return Page;
    };
    const app = await start([
      { path: '', component: Page },
      { path: 'other', loadComponent },
    ]);

    await keepForOffline(app, workers);

    expect(register).toHaveBeenCalledWith('sw.js');
    const files = ['/main.js', '/styles.css', '/other.js'].map((path) => location.origin + path);
    expect(postMessage.mock.calls).toEqual([[files]]);
  });

  it('waits for the stylesheet, which does not hold up the app', async () => {
    const state = vi.spyOn(document, 'readyState', 'get').mockReturnValue('interactive');
    loaded = [`${location.origin}/main.js`];
    const done = keepForOffline(await start([{ path: '', component: Page }]), workers);
    await new Promise((resolve) => setTimeout(resolve));
    expect(postMessage).not.toHaveBeenCalled();

    loaded.push(`${location.origin}/styles.css`);
    state.mockReturnValue('complete');
    window.dispatchEvent(new Event('load'));
    await done;
    expect(postMessage.mock.calls).toEqual([[loaded]]);
  });

  it('names nothing while a page is missing, whether the first or another', async () => {
    await keepForOffline(await start([{ path: '', loadComponent: gone }]), workers);
    expect(postMessage).not.toHaveBeenCalled();

    TestBed.resetTestingModule();
    const app = await start([
      { path: '', component: Page },
      { path: 'other', loadComponent: gone },
    ]);
    await expect(keepForOffline(app, workers)).rejects.toThrow('Failed to fetch');
    expect(postMessage).not.toHaveBeenCalled();
  });
});
