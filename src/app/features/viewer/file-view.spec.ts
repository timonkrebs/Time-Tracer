import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { FileState } from '../../core/models';
import { splitLines } from '../../core/util/diff';
import { FileView } from './file-view';

const owner = {
  commit: {
    sha: 'a'.repeat(40),
    message: 'change things',
    summary: 'change things',
    authorName: 'Ada',
    authorEmail: null,
    authoredAt: '2026-01-01T00:00:00Z',
    htmlUrl: '',
    parentShas: [],
  },
  path: 'old.ts',
  line: 7,
};

function fileState(text: string): FileState {
  return {
    status: 'ready',
    path: 'big.ts',
    file: { kind: 'text', path: 'big.ts', sha: 's', size: text.length, text },
  };
}

function textState(lineCount: number): FileState {
  return fileState(Array.from({ length: lineCount }, (_, i) => `line ${i + 1}`).join('\n'));
}

function blameRowCount(fixture: ComponentFixture<FileView>): number {
  // Blame rows are the per-line flex divs carrying the hover background.
  return (fixture.nativeElement as HTMLElement).querySelectorAll('div[class*="hover:bg-overlay"]')
    .length;
}

describe('FileView blame virtualization', () => {
  let fixture: ComponentFixture<FileView>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [FileView],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();
    fixture = TestBed.createComponent(FileView);
    fixture.componentRef.setInput('blameActive', true);
  });

  it('renders one row per line for a small blamed file', async () => {
    fixture.componentRef.setInput('state', textState(20));
    await fixture.whenStable();

    expect(blameRowCount(fixture)).toBe(20);
  });

  it('renders only a window of rows for a very large blamed file', async () => {
    fixture.componentRef.setInput('state', textState(5000));
    await fixture.whenStable();

    const rendered = blameRowCount(fixture);
    expect(rendered).toBeGreaterThan(0);
    // A tiny fraction of the file is in the DOM, not all 5000 rows.
    expect(rendered).toBeLessThan(300);
  });

  it('says why lines are not attributed, and offers what can be done about it', async () => {
    const show = async (blame: object): Promise<void> => {
      fixture.componentRef.setInput('blame', {
        truncated: false,
        lines: ['older', owner],
        ...blame,
      });
      await fixture.whenStable();
    };
    const clicks: unknown[] = [];
    fixture.componentInstance.retry.subscribe((path) => clicks.push(['retry', path]));
    fixture.componentInstance.blameOlder.subscribe((path) => clicks.push(['older', path]));
    fixture.componentInstance.blameSelect.subscribe((target) => clicks.push(target));
    const notice = (): HTMLElement => fixture.nativeElement.querySelector('app-notice-bar');
    fixture.componentRef.setInput('state', textState(2));

    await show({ status: 'ready', truncated: true });
    expect(notice().textContent).toContain('come from commits further back');
    notice().querySelector('button')!.click(); // "Look further back"
    for (const cell of fixture.nativeElement.querySelectorAll('.blame-tooltip')) cell.click();
    const origin = { sha: owner.commit.sha, path: 'old.ts', line: 7 };
    expect(clicks).toEqual([['older', 'big.ts'], ['older', 'big.ts'], origin]);

    // It stays while blame goes on, and so does the focus, but another click is in vain.
    const button = notice().querySelector('button')!;
    button.focus();
    clicks.length = 0;
    await show({ status: 'computing', truncated: true });
    expect(notice().getAttribute('role')).toBe('status');
    expect(notice().textContent).toContain('Looking further back…');
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    button.click();
    expect(clicks).toEqual([]);
    await show({ status: 'computing' }); // for the first time
    expect(notice()).toBeNull();

    await show({ status: 'unavailable', message: 'not part of the history' });
    expect(notice().textContent).toContain('not part of the history');
    expect(notice().querySelector('button')).toBeNull();

    clicks.length = 0;
    await show({ status: 'error', message: 'limit reached' });
    expect(notice().getAttribute('role')).toBe('alert');
    expect(notice().textContent).toContain('limit reached');
    notice().querySelector('button')!.click(); // "Try again"
    expect(clicks).toEqual([['retry', 'big.ts']]);

    fixture.componentRef.setInput('blameActive', false);
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('app-notice-bar')).toBeNull();
  });

  // Blame is computed on `splitLines` and matched to the rows by line number.
  for (const [name, text] of [
    ['LF', 'a\nb\n'],
    ['CRLF', 'a\r\nb\r\n'],
    ['CRLF applied twice', 'a\r\r\nb\r\r\n'],
    ['a stray CR inside a line', 'a\rb\nc\n'],
    ['no newline at the end', 'a\nb'],
  ]) {
    it(`shows the same lines as the analysis counts: ${name}`, async () => {
      fixture.componentRef.setInput('state', fileState(text));
      await fixture.whenStable();

      expect(blameRowCount(fixture)).toBe(splitLines(text).length);
    });
  }
});
