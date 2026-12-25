import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { HunkOriginState, LineTraceState } from '../../core/store/repo-store';
import { FileHistory } from './file-history';

describe('FileHistory', () => {
  it('says when the search for the origin of lines has not seen all files', async () => {
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
    const fixture = TestBed.createComponent(FileHistory);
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
    fixture.componentRef.setInput('path', 'a.md');
    fixture.componentRef.setInput('tipRef', 'main');
    fixture.componentRef.setInput('commits', [commit]);
    fixture.componentRef.setInput('status', 'ready');
    fixture.componentRef.setInput('trace', {
      status: 'ready',
      path: 'a.md',
      anchorSha: commit.sha,
      range,
      commits: [commit],
      hits: [{ commit, range, path: 'a.md' }],
      scanned: 1,
      truncated: false,
      origin: { sha: commit.sha, range },
    } satisfies LineTraceState);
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
