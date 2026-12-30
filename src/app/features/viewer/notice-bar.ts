import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';

/** A line above the content: what the reader should know about it, or what has failed. */
@Component({
  selector: 'app-notice-bar',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class:
      'block shrink-0 border-b border-amber-400/30 bg-amber-400/10 px-4 py-1.5 text-xs text-amber-300',
  },
  template: `
    <ng-content />
    @if (retryable()) {
      <button
        type="button"
        class="ml-1 font-medium underline underline-offset-2 transition hover:text-amber-100"
        (click)="retry.emit()"
      >
        Try again
      </button>
    }
  `,
})
export class NoticeBar {
  /** Whether trying again can help. */
  readonly retryable = input(false);
  readonly retry = output<void>();
}
