import { WritableSignal, signal } from '@angular/core';

import { CommitInfo, RepoProviderError, toRepoProviderError } from '../models';

/** `idle` until a history is asked for. An `error` leaves the loaded pages in place. */
export type HistoryStatus = 'idle' | 'loading' | 'loading-more' | 'ready' | 'error';

/** What is loaded of one path's history. */
export interface PathHistory {
  /** Newest first. */
  readonly commits: readonly CommitInfo[];
  /** Pages in {@link commits}; 0 until the first has arrived, even an empty one. */
  readonly pages: number;
  /** Whether there are older commits than these. */
  readonly hasMore: boolean;
  readonly status: HistoryStatus;
  /** Why the last request failed, if it did; stands until the next one. */
  readonly error: RepoProviderError | null;
}

/** Whether somebody wants another page, given all commits there are by then. */
type Wanted = (commits: readonly CommitInfo[]) => boolean;

/** One request, or a sequence of them, on its way for a path. */
interface Run {
  /** Those who may want more than a single page. */
  readonly wanted: Wanted[];
  result: Promise<PathHistory>;
}

const NOT_LOADED: PathHistory = {
  commits: [],
  pages: 0,
  hasMore: false,
  status: 'idle',
  error: null,
};

/** Where a listing starts: at a commit, or at the snapshot on screen (null). */
type Start = string | null;

/**
 * The commit listings of single paths, page by page: one place for everybody
 * who needs them (the history panel, blame, traces, folder scans). They start at
 * the snapshot unless another commit is given. A listing has at most one request on
 * its way, and whoever asks for it meanwhile waits for that one. A failure does not
 * reject; it is part of the history, next to the pages that did arrive.
 */
export class HistoryLoader {
  /** Lazily-created reactive cell per listing, by path and start. */
  private readonly cells = new Map<string, Map<Start, WritableSignal<PathHistory>>>();
  private readonly running = new Map<WritableSignal<PathHistory>, Run>();

  constructor(
    private readonly pageSize: number,
    private readonly fetchPage: (
      path: string,
      page: number,
      from: Start,
    ) => Promise<readonly CommitInfo[]>,
    /** Told about newly loaded commits once they are part of a listing. */
    private readonly onLoaded: (path: string, commits: readonly CommitInfo[], from: Start) => void,
  ) {}

  /** The history of `path` as far as it is loaded. Signal-backed — reactive in views. */
  of(path: string | null, from: Start = null): PathHistory {
    return path === null ? NOT_LOADED : this.cell(path, from)();
  }

  /** Every path with at least the first page of the listing from the snapshot. */
  loaded(): [string, PathHistory][] {
    return [...this.cells.keys()]
      .map((path): [string, PathHistory] => [path, this.of(path)])
      .filter(([, history]) => history.pages > 0);
  }

  /** The listings of `path` that are loaded, as far as they are, with their start. */
  listings(path: string): [Start, PathHistory][] {
    return [...(this.cells.get(path) ?? [])]
      .map(([from, cell]): [Start, PathHistory] => [from, cell()])
      .filter(([, history]) => history.pages > 0);
  }

  /** Makes sure the first page is there. Pages at hand are good, even if a later one failed. */
  load(path: string, from: Start = null): Promise<PathHistory> {
    const history = this.of(path, from);
    return history.pages > 0 ? Promise.resolve(history) : this.fetch(path, from);
  }

  /** Loads the page after those at hand, if there is one. */
  loadMore(path: string, from: Start = null): Promise<PathHistory> {
    return this.fetch(path, from);
  }

  /**
   * Loads the next page, and then page after page for as long as they are `wanted`,
   * or the end is reached. They become visible together, so that dependents (blame,
   * the steppers) recompute once instead of once per page.
   */
  loadWhile(path: string, wanted: Wanted): Promise<PathHistory> {
    return this.fetch(path, null, wanted);
  }

  /** Forgets all histories; answers that are still on their way are dropped. */
  clear(): void {
    this.running.clear();
    for (const listings of this.cells.values()) {
      for (const cell of listings.values()) cell.set(NOT_LOADED); // for whoever shows one
    }
    this.cells.clear();
  }

  private fetch(path: string, from: Start, wanted?: Wanted): Promise<PathHistory> {
    const cell = this.cell(path, from);
    const running = this.running.get(cell);
    if (running) {
      if (wanted) running.wanted.push(wanted);
      return running.result;
    }
    const history = cell();
    if (history.pages > 0 && !history.hasMore) return Promise.resolve(history);

    const run: Run = { wanted: wanted ? [wanted] : [], result: Promise.resolve(history) };
    this.running.set(cell, run);
    run.result = this.fetchPages(path, from, cell, run);
    return run.result;
  }

  private async fetchPages(
    path: string,
    from: Start,
    cell: WritableSignal<PathHistory>,
    run: Run,
  ): Promise<PathHistory> {
    const known = cell();
    const commits = [...known.commits];
    const listed = new Set(commits.map((commit) => commit.sha));
    let { pages, hasMore } = known;
    let error: RepoProviderError | null = null;
    const status = pages === 0 ? 'loading' : 'loading-more';
    cell.set({ ...known, status, error: null });
    try {
      do {
        const page = await this.fetchPage(path, pages + 1, from);
        if (this.running.get(cell) !== run) return NOT_LOADED; // cleared meanwhile
        // A commit pushed since the last page moves the others on to the next one.
        for (const commit of page) if (!listed.has(commit.sha)) commits.push(commit);
        for (const commit of page) listed.add(commit.sha);
        pages++;
        hasMore = page.length === this.pageSize;
      } while (hasMore && run.wanted.some((wanted) => wanted(commits)));
    } catch (reason) {
      if (this.running.get(cell) !== run) return NOT_LOADED;
      error = toRepoProviderError(reason);
    }

    this.running.delete(cell);
    const history: PathHistory = {
      // A new list also when the last page was empty: that settles what was open.
      commits: pages > known.pages ? commits : known.commits,
      pages,
      hasMore,
      status: error === null ? 'ready' : 'error',
      error,
    };
    cell.set(history);
    if (pages > known.pages) this.onLoaded(path, commits.slice(known.commits.length), from);
    return history;
  }

  private cell(path: string, from: Start): WritableSignal<PathHistory> {
    let listings = this.cells.get(path);
    if (!listings) this.cells.set(path, (listings = new Map()));
    let cell = listings.get(from);
    if (!cell) listings.set(from, (cell = signal(NOT_LOADED)));
    return cell;
  }
}
