import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { HunkOriginState, LineTraceState } from '../../core/store/repo-store';
import { FileHistory } from './file-history';

describe('FileHistory', () => {
  const commit = {
    sha: 'a'.repeat(40),
    message: 'move',
    summary: 'move',
    authorName: 'Ada',
    authorEmail: null,
    authoredAt: '2026-01-01T00:00:00Z',
    htmlUrl: '',
    parentShas: ['b'.repeat(40)],
  };
  const range = { start: 1, end: 2 };
  const trace: LineTraceState = {
    status: 'ready',
    path: 'a.md',
    anchorSha: commit.sha,
    range,
    commits: [commit],
    hits: [{ commit, range, path: 'a.md' }],
    scanned: 1,
    truncated: false,
    origin: { sha: commit.sha, range },
  };
  let fixture: ComponentFixture<FileHistory>;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
    fixture = TestBed.createComponent(FileHistory);
    fixture.componentRef.setInput('path', 'a.md');
    fixture.componentRef.setInput('tipRef', 'main');
    fixture.componentRef.setInput('commits', [commit]);
    fixture.componentRef.setInput('status', 'ready');
  });

  it.each([
    ['before the first page', [], false, 'Try again'],
    ['after it', [commit], true, 'Load older commits'],
  ])('says why the history stops %s, and offers to go on', async (_, commits, hasMore, label) => {
    const loadMore = vi.fn();
    fixture.componentInstance.loadMore.subscribe(loadMore);
    fixture.componentRef.setInput('commits', commits);
    fixture.componentRef.setInput('hasMore', hasMore);
    fixture.componentRef.setInput('status', 'error');
    fixture.componentRef.setInput('error', 'limit reached');
    await fixture.whenStable();

    const panel = fixture.nativeElement as HTMLElement;
    expect(panel.querySelector('[role="alert"]')?.textContent).toContain('limit reached');
    const buttons = [...panel.querySelectorAll('button')];
    buttons.find((button) => button.textContent?.includes(label))!.click();
    expect(loadMore).toHaveBeenCalledOnce();
  });

  it.each<Partial<LineTraceState>>([
    { status: 'error' }, // a version could not be read
    { status: 'ready', truncated: true, origin: null }, // nor the next page of the history
  ])('says why a trace has stopped, with the commits that it has found: %o', async (stopped) => {
    fixture.componentRef.setInput('trace', { ...trace, ...stopped, message: 'limit reached' });
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).toContain('limit reached');
    expect(fixture.nativeElement.textContent).toContain('Ada');
  });

  it('says when the search for the origin of lines has not seen all files', async () => {
    fixture.componentRef.setInput('trace', trace);
    const origins: HunkOriginState = {
      status: 'ready',
      scope: 'commit',
      candidates: [],
      scanned: 20,
      total: 20,
      capped: true,
    };
    fixture.componentRef.setInput('origins', origins);
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).toContain('Only the first 20 files');

    fixture.componentRef.setInput('origins', { ...origins, scanned: 3, total: 3, capped: false });
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).not.toContain('Only the first');
  });
});
