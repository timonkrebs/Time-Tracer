import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { FileState } from '../../core/models';
import { splitLines } from '../../core/util/diff';
import { FileView } from './file-view';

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

  it('says why the older lines could not be traced further', async () => {
    fixture.componentRef.setInput('state', textState(2));
    const blame = { status: 'ready', lines: ['older', 'older'], truncated: true, processed: 30 };
    fixture.componentRef.setInput('blame', blame);
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).toContain('load older commits');

    expect(fixture.nativeElement.querySelector('app-notice-bar button')).toBeNull();

    let retried: string | undefined;
    fixture.componentInstance.retry.subscribe((path) => (retried = path));
    fixture.componentRef.setInput('blame', { ...blame, status: 'error', message: 'limit reached' });
    await fixture.whenStable();
    const notice = fixture.nativeElement.querySelector('[role="alert"]') as HTMLElement;
    expect(notice.textContent).toContain('limit reached');
    notice.querySelector('button')!.click();
    expect(retried).toBe('big.ts');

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
