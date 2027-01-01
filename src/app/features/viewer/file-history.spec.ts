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
    hits: [{ commit, range, path: 'a.md', isOrigin: true }],
    scanned: 1,
    truncated: false,
    origin: { sha: commit.sha, path: 'a.md', range },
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

  it('says with which commit the lines begin, which need not be the last one', async () => {
    const cem = { ...commit, sha: 'c'.repeat(40), authorName: 'Cem' };
    const hits = [trace.hits[0], { ...trace.hits[0], commit: cem, isOrigin: false }];
    fixture.componentRef.setInput('trace', { ...trace, hits });
    await fixture.whenStable();

    const entries = [...(fixture.nativeElement as HTMLElement).querySelectorAll('button')]
      .map((button) => button.textContent!)
      .filter((text) => /Ada|Cem/.test(text));
    expect(entries.map((text) => text.includes('Introduced these lines'))).toEqual([true, false]);
  });

  it('says which lines it looks for elsewhere, if they begin in several commits', async () => {
    const cem = { ...commit, sha: 'c'.repeat(40), authorName: 'Cem' };
    const hits = [trace.hits[0], { ...trace.hits[0], commit: cem }];
    const shown = async (state: LineTraceState) => {
      fixture.componentRef.setInput('trace', state);
      await fixture.whenStable();
      return fixture.nativeElement.textContent.replace(/\s+/g, ' ');
    };
    const origin = { sha: commit.sha, path: 'a.md', range: { start: 3, end: 8 } };
    const about = `For lines 3–8 at ${commit.sha.slice(0, 7)}: Where did these lines come from?`;
    expect(await shown({ ...trace, hits, origin })).toContain(about);
    const later = { ...trace.hits[0], commit: cem, isOrigin: false };
    expect(await shown({ ...trace, hits: [later, trace.hits[0]], origin })).not.toContain(
      'For lines',
    );
  });

  it.each([
    ['Search older commits', undefined],
    ['Try again', 'limit reached'],
  ])('has a trace that has paused go on with "%s"', async (label, message) => {
    const traceOlder = vi.fn();
    fixture.componentInstance.traceOlder.subscribe(traceOlder);
    fixture.componentRef.setInput('trace', { ...trace, truncated: true, origin: null, message });
    await fixture.whenStable();

    const buttons = [...(fixture.nativeElement as HTMLElement).querySelectorAll('button')];
    buttons.find((button) => button.textContent?.trim() === label)!.click();
    expect(traceOlder).toHaveBeenCalledOnce();
  });

  it('brings the viewed commit into view, moving nothing but the list', async () => {
    const { nativeElement: panel } = fixture;
    const list = () => panel.querySelector('.overflow-y-auto') as HTMLElement;
    // Shows 100 pixels of entries of 50 each, the first of which is "Current version".
    const rects = vi.spyOn(Element.prototype, 'getBoundingClientRect');
    rects.mockImplementation(function (this: Element) {
      if (this === list()) return { top: 0, bottom: 100 } as DOMRect;
      const place = [...list().querySelectorAll('button')].findIndex((entry) => entry === this);
      const top = place * 50 - list().scrollTop;
      return { top, bottom: top + 50 } as DOMRect;
    });
    const show = async (selected: string | null, length: number): Promise<void> => {
      const entry = (_: unknown, i: number) => ({ ...commit, sha: `sha${i}` });
      fixture.componentRef.setInput('commits', Array.from({ length }, entry));
      fixture.componentRef.setInput('selectedSha', selected);
      await fixture.whenStable();
    };

    await show('sha4', 3);
    expect(list().scrollTop).toBe(0); // not listed yet
    await show('sha4', 5);
    expect(list().scrollTop).toBe(200);
    list().scrollTop = 0;
    await show('sha4', 9);
    expect(list().scrollTop).toBe(0); // where the reader went to load them
    await show('sha0', 9);
    expect(list().scrollTop).toBe(0); // in sight as it is
    await show('sha5', 9);
    expect(list().scrollTop).toBe(250);
    await show('sha1', 9);
    expect(list().scrollTop).toBe(100);

    fixture.componentRef.setInput('trace', trace); // in place of the commits
    await show('sha7', 9);
    expect(list().scrollTop).toBe(100);
    fixture.componentRef.setInput('trace', null);
    await fixture.whenStable();
    expect(list().scrollTop).toBe(350);

    await show(null, 9); // the current version
    expect(list().scrollTop).toBe(0);
    list().scrollTop = 300;
    await show(null, 12);
    expect(list().scrollTop).toBe(300); // where the reader went to load older ones
    fixture.componentRef.setInput('path', 'b.md'); // the history of which is at hand, too
    await fixture.whenStable();
    expect(list().scrollTop).toBe(0);
    rects.mockRestore();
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
