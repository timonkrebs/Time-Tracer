import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { FolderOwnershipState } from '../../core/store/repo-store';
import { resolveAuthors } from '../../core/util/identity';
import { OwnedLine, OwnershipSummary, summarizeOwnership } from '../../core/util/ownership';
import { OwnershipPanel } from './ownership-panel';

function line(authorName: string): OwnedLine {
  return { commit: { sha: authorName, authorName, authoredAt: '2020-01-01T00:00:00Z' } };
}

/** Everybody goes by the name in their commits. */
const summarize = (lines: readonly OwnedLine[]): OwnershipSummary =>
  summarizeOwnership(lines, resolveAuthors([]));

const FILE_SUMMARY = summarize([line('Ada'), line('Ada'), line('Ada'), line('Bob')]);

describe('OwnershipPanel', () => {
  let fixture: ComponentFixture<OwnershipPanel>;
  let scanned: number;
  let scannedAll: number;
  let cleared: number;
  let closed: number;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [OwnershipPanel],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();

    fixture = TestBed.createComponent(OwnershipPanel);
    fixture.componentRef.setInput('path', 'src/app/main.ts');
    fixture.componentRef.setInput('folderPath', 'src/app');
    scanned = scannedAll = cleared = closed = 0;
    fixture.componentInstance.scanFolder.subscribe(() => scanned++);
    fixture.componentInstance.scanAll.subscribe(() => scannedAll++);
    fixture.componentInstance.clearFolder.subscribe(() => cleared++);
    fixture.componentInstance.closed.subscribe(() => closed++);
    await fixture.whenStable();
  });

  function text(): string {
    return (fixture.nativeElement.textContent ?? '').replace(/\s+/g, ' ');
  }

  function button(label: string): HTMLButtonElement | undefined {
    return Array.from(fixture.nativeElement.querySelectorAll('button') as HTMLButtonElement[]).find(
      (b) => b.textContent?.includes(label),
    );
  }

  it('shows the file name and a prompt before blame is folded', () => {
    expect(text()).toContain('main.ts');
    expect(text()).toContain('Annotating this file');
  });

  it('surfaces the reason when blame is unavailable rather than annotating forever', async () => {
    const blame = { status: 'unavailable', lines: [], truncated: false, place: -1, processed: 0 };
    const message = 'Blame is only available for text files.';
    fixture.componentRef.setInput('blame', { ...blame, message });
    await fixture.whenStable();
    expect(text()).toContain(message);
    expect(text()).not.toContain('Annotating this file');
    expect(button('Try again')).toBeUndefined();

    // Blame can also stop on its way.
    let retried = 0;
    fixture.componentInstance.retryFile.subscribe(() => retried++);
    fixture.componentRef.setInput('blame', { ...blame, status: 'error', message: 'limit reached' });
    fixture.componentRef.setInput('fileSummary', { ...FILE_SUMMARY, pendingLines: 2 });
    await fixture.whenStable();
    expect(text()).toMatch(/limit reached.*Ada.* lines attributed/);
    expect(text()).not.toContain('still computing');
    button('Try again')!.click();
    expect(retried).toBe(1);

    fixture.componentRef.setInput('blame', { ...blame, status: 'computing' });
    await fixture.whenStable();
    expect(text()).toContain('2 still computing');
  });

  it('goes further back for lines without an author, one click at a time', async () => {
    let clicks = 0;
    fixture.componentInstance.blameOlder.subscribe(() => clicks++);
    const blame = { status: 'ready', lines: [], truncated: true, place: 0, processed: 30 };
    fixture.componentRef.setInput('blame', blame);
    fixture.componentRef.setInput('fileSummary', summarize(['older', 'older']));
    await fixture.whenStable();
    expect(text()).toContain('All lines come from commits further back.');
    button('Look further back')!.click();
    expect(clicks).toBe(1);

    fixture.componentRef.setInput('fileSummary', summarize([line('Ada'), 'older']));
    await fixture.whenStable();
    expect(text()).toContain('1 of 2 lines attributed · 1 from commits further back');

    fixture.componentRef.setInput('blame', { ...blame, status: 'computing' });
    await fixture.whenStable();
    button('Looking further back…')!.click();
    expect(clicks).toBe(1);

    fixture.componentRef.setInput('blame', { ...blame, truncated: false });
    await fixture.whenStable();
    expect(button('further back')).toBeUndefined();
  });

  it.each([
    ['none', [null, null], /Folder/],
    ['some', [null, line('Ada')], /1 of 2 lines attributed.*Folder.*1 of 2 lines attributed/],
  ])(
    'expects no more when %s of the lines have got an author in the end',
    async (_, lines, all) => {
      const message = 'An older version of this file is too large to be read here.';
      const blame = { status: 'ready', lines, truncated: false, place: 0, processed: 5, message };
      fixture.componentRef.setInput('blame', blame);
      fixture.componentRef.setInput('fileSummary', summarize(lines));
      const scan = {
        filesTotal: 1,
        filesScanned: 1,
        matchedTotal: 1,
        capped: false,
        files: ['a.ts'],
      };
      const folder = { status: 'ready', path: 'src/app', summary: summarize(lines), ...scan };
      fixture.componentRef.setInput('folder', folder);
      await fixture.whenStable();

      expect(text()).toContain(message);
      expect(text()).toMatch(all);
      expect(text()).not.toMatch(/Annotating|still computing|Nothing to attribute/);
    },
  );

  it('renders per-author shares and the bus factor once a summary is set', async () => {
    fixture.componentRef.setInput('fileSummary', FILE_SUMMARY);
    await fixture.whenStable();
    const t = text();
    expect(t).toContain('Ada');
    expect(t).toContain('Bob');
    expect(t).toContain('Bus factor 1'); // Ada owns 75%
  });

  it('says where and why a folder scan has stopped, and goes on when asked to', async () => {
    const stopped: FolderOwnershipState = {
      status: 'error',
      path: 'src/app',
      summary: FILE_SUMMARY,
      filesTotal: 3,
      filesScanned: 1,
      matchedTotal: 5,
      capped: true,
      files: ['a.ts', 'b.ts', 'c.ts'],
      message: 'GitHub rate limit reached.',
    };
    fixture.componentRef.setInput('folder', stopped);
    await fixture.whenStable();

    expect(text()).toContain('Stopped after 1 of 3 files');
    const message = fixture.nativeElement.querySelector('[role="alert"]') as HTMLElement;
    expect(message.textContent).toContain('GitHub rate limit reached.');
    expect(text()).toContain('Ada'); // what it has found stays
    expect(button('CSV')).toBeUndefined();

    button('Try again')!.click();
    expect([scanned, scannedAll]).toEqual([1, 0]);
    fixture.componentRef.setInput('folder', { ...stopped, matchedTotal: 3, capped: false });
    await fixture.whenStable();
    button('Try again')!.click();
    expect([scanned, scannedAll]).toEqual([1, 1]); // it was a scan of every file
  });

  it('calls the code of a folder recent only once every file was read', async () => {
    const folder: FolderOwnershipState = {
      status: 'error',
      path: 'src/app',
      summary: FILE_SUMMARY,
      riskFiles: [],
      filesTotal: 2,
      filesScanned: 0,
      matchedTotal: 2,
      capped: false,
      files: ['src/app/a.ts', 'src/app/b.ts'],
    };
    fixture.componentRef.setInput('folder', folder);
    await fixture.whenStable();
    button('Risk')!.click();
    await fixture.whenStable();
    expect(text()).not.toContain('No files at risk');

    fixture.componentRef.setInput('folder', { ...folder, status: 'ready', filesScanned: 2 });
    await fixture.whenStable();
    expect(text()).toContain('No files at risk');
  });

  it('names the unattributed remainder in exports instead of reporting as complete', async () => {
    // Capture the downloaded blobs instead of letting the <a download> fire.
    const blobs: Blob[] = [];
    const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
    URL.createObjectURL = (blob) => {
      blobs.push(blob as Blob);
      return 'blob:test';
    };
    URL.revokeObjectURL = () => {};
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    try {
      const lines = [line('Ada'), 'older' as const, 'older' as const, null];
      const blame = { lines, truncated: true, place: 0, processed: 30 };
      fixture.componentRef.setInput('blame', { ...blame, status: 'computing' });
      fixture.componentRef.setInput('fileSummary', summarize(lines));
      await fixture.whenStable();
      expect(button('CSV')).toBeUndefined(); // the last line may still get an author

      fixture.componentRef.setInput('blame', { ...blame, status: 'ready' });
      await fixture.whenStable();
      button('CSV')!.click();
      button('JSON')!.click();
      const [csv, json] = await Promise.all(blobs.map((b) => b.text()));

      // Author shares cover only attributed lines; the remainder must be visible
      // in the export, not silently dropped.
      expect(csv).toContain('(unattributed: from commits further back),2');
      expect(csv).toContain('(unattributed: an older version is too large to be read),1');
      expect(JSON.parse(json)).toMatchObject({ olderLines: 2, unreadableLines: 1 });

      fixture.componentRef.setInput('fileSummary', FILE_SUMMARY); // every line has an author
      await fixture.whenStable();
      button('CSV')!.click();
      expect(await blobs.at(-1)!.text()).not.toContain('unattributed');
    } finally {
      URL.createObjectURL = original.create;
      URL.revokeObjectURL = original.revoke;
      click.mockRestore();
    }
  });

  it('offers a folder scan and emits when triggered', async () => {
    const scan = button('Scan this folder');
    expect(scan).toBeTruthy();
    scan!.click();
    expect(scanned).toBe(1);
  });

  it('renders a folder result for the current folder, with a clear action', async () => {
    const folder: FolderOwnershipState = {
      status: 'ready',
      path: 'src/app',
      summary: FILE_SUMMARY,
      filesTotal: 2,
      filesScanned: 2,
      matchedTotal: 2,
      capped: false,
      files: ['src/app/a.ts', 'src/app/b.ts'],
    };
    fixture.componentRef.setInput('folder', folder);
    await fixture.whenStable();
    expect(text()).toContain('2 files scanned');

    button('Clear')!.click();
    expect(cleared).toBe(1);
  });

  it('shows a cache-folded folder chart with no clear action', async () => {
    const folder: FolderOwnershipState = {
      status: 'ready',
      path: 'src/app',
      summary: FILE_SUMMARY,
      filesTotal: 2,
      filesScanned: 2,
      matchedTotal: 2,
      capped: false,
      files: ['src/app/a.ts', 'src/app/b.ts'],
      fromCache: true,
    };
    fixture.componentRef.setInput('folder', folder);
    await fixture.whenStable();

    // The chart is shown straight away — neither the opt-in prompt nor a Clear
    // (there is nothing to clear: it is data already on hand).
    expect(text()).toContain('2 files scanned');
    expect(button('Scan this folder')).toBeFalsy();
    expect(button('Clear')).toBeFalsy();
  });

  it('still offers an uncapped scan on a capped cache-folded chart', async () => {
    const folder: FolderOwnershipState = {
      status: 'ready',
      path: 'src/app',
      summary: FILE_SUMMARY,
      filesTotal: 2,
      filesScanned: 2,
      matchedTotal: 5,
      capped: true,
      files: ['src/app/a.ts', 'src/app/b.ts'],
      fromCache: true,
    };
    fixture.componentRef.setInput('folder', folder);
    await fixture.whenStable();

    expect(button('Clear')).toBeFalsy();
    button('Scan all 5 files')!.click();
    expect(scannedAll).toBe(1);
  });

  it('tooltips the scanned files and offers an uncapped scan when capped', async () => {
    const folder: FolderOwnershipState = {
      status: 'ready',
      path: 'src/app',
      summary: FILE_SUMMARY,
      filesTotal: 2,
      filesScanned: 2,
      matchedTotal: 5,
      capped: true,
      files: ['src/app/a.ts', 'src/app/b.ts'],
    };
    fixture.componentRef.setInput('folder', folder);
    await fixture.whenStable();

    // The "files scanned" line lists the scanned files in its tooltip.
    const tip = fixture.nativeElement.querySelector('.cursor-help') as HTMLElement;
    expect(tip.getAttribute('title')).toBe('src/app/a.ts\nsrc/app/b.ts');
    expect(text()).toContain('largest 2 of 5');

    const scanAll = button('Scan all 5 files');
    expect(scanAll).toBeTruthy();
    scanAll!.click();
    expect(scannedAll).toBe(1);
  });

  it('offers an uncapped scan up front when the folder exceeds the cap', async () => {
    fixture.componentRef.setInput('folderCap', 30);
    fixture.componentRef.setInput('folderFileCount', 42);
    await fixture.whenStable();

    const scanAll = button('Scan all 42');
    expect(scanAll).toBeTruthy();
    scanAll!.click();
    expect(scannedAll).toBe(1);
  });

  it('ignores a folder result from a different folder', async () => {
    const folder: FolderOwnershipState = {
      status: 'ready',
      path: 'docs',
      summary: FILE_SUMMARY,
      filesTotal: 1,
      filesScanned: 1,
      matchedTotal: 1,
      capped: false,
      files: ['docs/readme.md'],
    };
    fixture.componentRef.setInput('folder', folder);
    await fixture.whenStable();
    // Still showing the scan prompt, not the stale result.
    expect(button('Scan this folder')).toBeTruthy();
  });

  it('emits closed from the header button', () => {
    const close = fixture.nativeElement.querySelector(
      '[aria-label="Close ownership panel"]',
    ) as HTMLButtonElement;
    close.click();
    expect(closed).toBe(1);
  });
});
