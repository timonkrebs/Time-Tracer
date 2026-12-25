import { Location } from '@angular/common';
import { Component, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';

import { App } from './app';

@Component({ template: 'an open page' })
class OpenPage {}

/** What the browser reports when the host no longer has the file of a page. */
const gone = () =>
  Promise.reject(new TypeError('Failed to fetch dynamically imported module: chunk-OLD.js'));

describe('App', () => {
  const reload = vi.fn();
  let fixture: ComponentFixture<App>;
  let router: Router;

  beforeEach(() => {
    vi.stubGlobal('location', { reload });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([
          { path: 'open', component: OpenPage },
          { path: 'gone', loadComponent: gone },
        ]),
      ],
      rethrowApplicationErrors: false,
    });
    router = TestBed.inject(Router);
    fixture = TestBed.createComponent(App);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    reload.mockReset();
  });

  const address = () => TestBed.inject(Location).path();
  const message = () => fixture.nativeElement.querySelector('[role="alert"]') as HTMLElement | null;

  async function openGone(): Promise<void> {
    await expect(router.navigateByUrl('/gone?path=a%20b.ts')).rejects.toThrow('Failed to fetch');
    await fixture.whenStable();
  }

  it('shows the page of the route', async () => {
    await router.navigateByUrl('/open');
    await fixture.whenStable();

    expect(fixture.nativeElement.textContent).toContain('an open page');
    expect(message()).toBeNull();
  });

  it('says that a page could not be loaded, and keeps the open one', async () => {
    await router.navigateByUrl('/open');
    await openGone();

    expect(message()?.textContent).toContain('could not be loaded');
    expect(fixture.nativeElement.textContent).toContain('an open page');
    expect(address()).toBe('/open');

    reload.mockImplementation(() => expect(address()).toBe('/gone?path=a%20b.ts'));
    message()!.querySelector('button')!.click();
    expect(reload).toHaveBeenCalledOnce();
  });

  it('keeps the address when the first page could not be loaded', async () => {
    await openGone();

    expect(message()?.textContent).toContain('could not be loaded');
    expect(address()).toBe('/gone?path=a%20b.ts');

    message()!.querySelector('button')!.click();
    expect(reload).toHaveBeenCalledOnce();
  });

  it('withdraws the message with the next navigation', async () => {
    await openGone();
    await router.navigateByUrl('/open');
    await fixture.whenStable();

    expect(message()).toBeNull();
  });
});
