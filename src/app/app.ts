import { Location } from '@angular/common';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationError, NavigationStart, Router, RouterOutlet } from '@angular/router';

/** Hosts the pages, and says so when one cannot be loaded. */
@Component({
  selector: 'app-root',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterOutlet],
  host: { class: 'block h-full' },
  template: `
    <router-outlet />
    @if (failedUrl(); as url) {
      <div
        role="alert"
        class="fixed inset-x-4 bottom-4 z-50 mx-auto flex max-w-lg items-center gap-4 rounded-xl border border-zinc-700 bg-zinc-900 p-4 text-sm leading-6 text-zinc-200 shadow-xl"
      >
        <p class="flex-1">This page could not be loaded. Check your connection, then try again.</p>
        <button
          type="button"
          class="shrink-0 rounded-lg bg-indigo-500 px-4 py-2 font-medium text-white transition hover:bg-indigo-400"
          (click)="tryAgain(url)"
        >
          Try again
        </button>
      </div>
    }
  `,
})
export class App {
  private readonly router = inject(Router);
  private readonly location = inject(Location);

  /** The address of a page that could not be loaded, until the next navigation. */
  protected readonly failedUrl = signal<string | null>(null);

  constructor() {
    this.router.events.pipe(takeUntilDestroyed()).subscribe((event) => {
      if (event instanceof NavigationStart) this.failedUrl.set(null);
      if (event instanceof NavigationError) {
        this.failedUrl.set(event.url);
        // The router returns to where it was. For the first page that is "/", so
        // that reloading the tab would not open what was asked for.
        if (!this.router.navigated) this.location.replaceState(event.url);
      }
    });
  }

  /** Loads the page from the host, as a deploy may have replaced the files of this build. */
  protected tryAgain(url: string): void {
    if (this.router.navigated) this.location.go(url);
    window.location.reload();
  }
}
