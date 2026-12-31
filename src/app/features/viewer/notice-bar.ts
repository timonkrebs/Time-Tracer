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
    @if (action(); as label) {
      <button
        type="button"
        class="ml-1 font-medium underline underline-offset-2 transition hover:text-amber-100 aria-disabled:no-underline aria-disabled:opacity-70"
        [attr.aria-disabled]="busy() || null"
        (click)="busy() || act.emit()"
      >
        {{ label }}
      </button>
    }
  `,
})
export class NoticeBar {
  /** What the reader can do about it, as the label of a button. */
  readonly action = input<string | null>(null);
  /** Whether that is on its way. The button stays, so that it keeps the focus. */
  readonly busy = input(false);
  readonly act = output<void>();
}
