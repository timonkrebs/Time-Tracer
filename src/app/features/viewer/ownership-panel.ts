import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';

import { BlameState, FolderOwnershipState } from '../../core/store/repo-store';
import { CSV_MIME, JSON_MIME, fileSlug, round, toCsv, toJson } from '../../core/util/data-export';
import { downloadText } from '../../core/util/download';
import { FileRisk, OwnershipSummary } from '../../core/util/ownership';
import { basename } from '../../core/util/path-label';
import { plural, pluralNoun } from '../../core/util/plural';
import { relativeTime, shortDate } from '../../core/util/relative-time';

/** Top authors shown before collapsing the rest into a "+N more" line. */
const MAX_AUTHORS = 8;

/** Renders one {@link OwnershipSummary}: bus factor, last touched, author bars. */
@Component({
  selector: 'app-ownership-summary',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (summary().attributedLines === 0) {
      <p class="text-xs text-zinc-600">
        @if (summary().olderLines > 0) {
          All lines come from commits further back.
        } @else if (summary().pendingLines === 0) {
          Nothing to attribute.
        } @else if (!stopped()) {
          Annotating…
        }
      </p>
    } @else {
      <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-500">
        <span
          class="rounded-full border border-zinc-700 bg-zinc-800/60 px-2 py-0.5 text-zinc-300"
          [title]="
            'The fewest authors who together wrote more than half of the ' +
            summary().attributedLines +
            ' attributed lines.'
          "
        >
          Bus factor {{ summary().busFactor }}
        </span>
        @if (summary().latest; as latest) {
          <span title="Most recent commit among these lines">
            Last touched {{ date(latest.authoredAt) }} by {{ latest.authorName }}
          </span>
        }
      </div>

      <ul class="mt-2 space-y-1.5">
        @for (author of topAuthors(); track author.id) {
          <li>
            <div class="flex items-baseline gap-2 text-xs">
              <span class="min-w-0 flex-1 truncate text-zinc-200" [title]="author.name">{{
                author.name
              }}</span>
              <span class="shrink-0 tabular-nums text-zinc-500">{{ percent(author.share) }}%</span>
            </div>
            <div class="mt-0.5 flex items-center gap-2">
              <div class="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-800">
                <div
                  class="h-full rounded-full bg-indigo-500"
                  [style.width.%]="percent(author.share)"
                ></div>
              </div>
              <span class="w-24 shrink-0 text-right text-[10px] text-zinc-600">
                {{ plural(author.lines, 'line') }}
              </span>
            </div>
          </li>
        }
      </ul>
      @if (extraAuthors() > 0) {
        <p class="mt-1.5 text-[11px] text-zinc-600">+{{ extraAuthors() }} more</p>
      }
      @if (summary().olderLines > 0 || summary().pendingLines > 0) {
        <p class="mt-2 text-[11px] text-zinc-600">
          {{ summary().attributedLines }} of {{ summary().totalLines }}
          {{ pluralNoun(summary().totalLines, 'line') }} attributed
          @if (summary().pendingLines > 0 && !stopped()) {
            · {{ summary().pendingLines }} still computing
          }
          @if (summary().olderLines > 0) {
            · {{ summary().olderLines }} from commits further back
          }
        </p>
      }
    }
  `,
})
export class OwnershipSummaryView {
  readonly summary = input.required<OwnershipSummary>();
  /** Whether the lines without an author stay without one. */
  readonly stopped = input(false);

  protected readonly plural = plural;
  protected readonly pluralNoun = pluralNoun;
  protected readonly topAuthors = computed(() => this.summary().authors.slice(0, MAX_AUTHORS));
  protected readonly extraAuthors = computed(() =>
    Math.max(0, this.summary().authors.length - MAX_AUTHORS),
  );

  protected percent(share: number): number {
    return Math.round(share * 100);
  }

  protected date(iso: string): string {
    return `${shortDate(iso)} (${relativeTime(iso)})`;
  }
}

/**
 * "Owners" side panel: who wrote the selected file (folded from its blame),
 * and — on demand — who owns its folder. The folder scan blames many files,
 * so it is opt-in and capped.
 */
@Component({
  selector: 'app-ownership-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [OwnershipSummaryView],
  host: { class: 'flex h-full flex-col bg-zinc-950' },
  template: `
    <header class="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-800 bg-zinc-900 px-3">
      <svg
        class="size-3.5 text-indigo-300/80"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
        <circle cx="9" cy="7" r="4" />
        <path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13A4 4 0 0 1 16 11" />
      </svg>
      <span class="text-xs font-semibold tracking-wide text-zinc-200 uppercase">Ownership</span>
      <span class="flex-1"></span>
      <button
        type="button"
        class="rounded p-1 text-zinc-500 transition hover:bg-zinc-800 hover:text-zinc-200"
        (click)="closed.emit()"
        aria-label="Close ownership panel"
      >
        <svg
          class="size-4"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          aria-hidden="true"
        >
          <path d="M18 6 6 18M6 6l12 12" />
        </svg>
      </button>
    </header>

    <div class="slim-scrollbar min-h-0 flex-1 overflow-y-auto px-3 py-3">
      @if (path()) {
        <section>
          <h3 class="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">This file</h3>
          <p class="mt-0.5 mb-2 truncate font-mono text-xs text-zinc-400" [title]="path()">
            {{ baseName() }}
          </p>
          @if (blame()?.message; as notice) {
            <p
              [attr.role]="blameFailed() ? 'alert' : null"
              class="mb-2 text-xs"
              [class]="blameFailed() ? 'text-rose-400' : 'text-zinc-600'"
            >
              {{ notice }}
            </p>
            @if (blameFailed()) {
              <button
                type="button"
                class="mb-2 rounded border border-zinc-700 px-2 py-1 text-[11px] text-zinc-300 transition hover:border-zinc-500"
                (click)="retryFile.emit()"
              >
                Try again
              </button>
            }
          }
          @if (fileSummary(); as s) {
            <app-ownership-summary [summary]="s" [stopped]="blame()?.status !== 'computing'" />
            @if (blame()?.truncated) {
              @let looking = blame()?.status === 'computing';
              <button
                type="button"
                class="mt-2 rounded border border-zinc-700 px-2 py-1 text-[11px] text-zinc-300 transition hover:border-zinc-500 aria-disabled:opacity-60"
                [attr.aria-disabled]="looking || null"
                (click)="looking || blameOlder.emit()"
              >
                {{ looking ? 'Looking further back…' : 'Look further back' }}
              </button>
            }
            @if (fileRisk(); as r) {
              @if (r.attributedLines > 0) {
                <p class="mt-2 text-[11px] leading-4 text-zinc-500">
                  <span class="text-zinc-300">{{ percent(r.staleShare) }}% stale</span> —
                  age-weighted across {{ r.attributedLines }} attributed lines (older edits weigh
                  more).
                </p>
                @if (r.owner; as o) {
                  <p class="mt-0.5 text-[11px] text-zinc-600">
                    Mostly {{ o.name }}, last here {{ rel(o.lastAuthoredAt) }}.
                  </p>
                }
              }
            }
            <!-- Export waits for the blame to finish: a mid-computation
                 breakdown misattributes the lines still pending. -->
            @if (s.authors.length && (s.pendingLines === 0 || blame()?.status === 'ready')) {
              <div class="mt-2 flex items-center gap-1.5 text-[10px] text-zinc-600">
                <span>Export</span>
                <button
                  type="button"
                  class="rounded border border-zinc-700 px-1.5 py-0.5 text-zinc-400 transition hover:border-zinc-500 hover:text-zinc-200"
                  (click)="exportFile('csv')"
                  title="Download this file's author breakdown as CSV"
                >
                  CSV
                </button>
                <button
                  type="button"
                  class="rounded border border-zinc-700 px-1.5 py-0.5 text-zinc-400 transition hover:border-zinc-500 hover:text-zinc-200"
                  (click)="exportFile('json')"
                  title="Download this file's author breakdown as JSON"
                >
                  JSON
                </button>
              </div>
            }
          } @else if (!blame()?.message) {
            <p class="text-xs text-zinc-600">Annotating this file…</p>
          }
        </section>

        <section class="mt-5 border-t border-zinc-800/70 pt-4">
          <h3 class="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
            Folder · {{ folderLabel() }}
          </h3>
          @if (historicalView()) {
            <p
              class="mt-0.5 text-[10px] text-zinc-600"
              title="Folder ownership always reads the branch tip; the file section above follows the commit you are viewing."
            >
              at branch tip — not the viewed commit
            </p>
          }
          @if (currentFolder(); as fo) {
            <p class="mt-1 mb-2 text-[11px] text-zinc-600">
              @if (fo.status === 'computing') {
                Scanning {{ fo.filesScanned }}/{{ fo.filesTotal }}
                {{ pluralNoun(fo.filesTotal, 'file') }}…
              } @else if (fo.status === 'error') {
                Stopped after {{ fo.filesScanned }} of {{ plural(fo.filesTotal, 'file') }}
              } @else {
                <span
                  class="cursor-help underline decoration-dotted underline-offset-2"
                  [title]="tooltip(fo.files)"
                  >{{ plural(fo.filesScanned, 'file') }} scanned</span
                >{{ fo.capped ? ' · largest ' + fo.filesTotal + ' of ' + fo.matchedTotal : '' }}
              }
            </p>
            @if (fo.message) {
              <p
                [attr.role]="fo.status === 'error' ? 'alert' : null"
                class="mb-2 text-xs"
                [class]="fo.status === 'error' ? 'text-rose-400' : 'text-zinc-600'"
              >
                {{ fo.message }}
              </p>
            }
            <div class="mb-2 flex gap-3 text-[11px]">
              <button
                type="button"
                class="border-b pb-0.5 transition"
                [class]="
                  folderTab() === 'authors'
                    ? 'border-indigo-400 text-zinc-200'
                    : 'border-transparent text-zinc-500 hover:text-zinc-300'
                "
                (click)="folderTab.set('authors')"
              >
                Authors
              </button>
              <button
                type="button"
                class="border-b pb-0.5 transition"
                [class]="
                  folderTab() === 'risk'
                    ? 'border-indigo-400 text-zinc-200'
                    : 'border-transparent text-zinc-500 hover:text-zinc-300'
                "
                (click)="folderTab.set('risk')"
              >
                Risk
              </button>
            </div>
            @if (folderTab() === 'authors') {
              <app-ownership-summary [summary]="fo.summary" [stopped]="true" />
            } @else {
              <p class="mb-2 text-[11px] leading-4 text-zinc-500">
                Files most at risk of knowledge loss — those whose code has gone stale (old,
                rarely-touched lines whose original authors have likely moved on).
              </p>
              @if (folderRisk().length) {
                <ul class="space-y-1.5">
                  @for (f of folderRisk(); track f.path) {
                    <li>
                      <div class="flex items-baseline gap-2 text-xs">
                        <span
                          class="min-w-0 flex-1 truncate font-mono text-zinc-200"
                          [title]="f.path"
                          >{{ base(f.path) }}</span
                        >
                        <span class="shrink-0 tabular-nums text-zinc-500"
                          >{{ percent(f.staleShare) }}%</span
                        >
                      </div>
                      <div class="mt-0.5 flex items-center gap-2">
                        <div class="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-800">
                          <div
                            class="h-full rounded-full bg-indigo-500"
                            [style.width.%]="riskBar(f)"
                          ></div>
                        </div>
                        <span
                          class="w-24 shrink-0 truncate text-right text-[10px] text-zinc-600"
                          [title]="f.owner ? 'mostly ' + f.owner.name : ''"
                        >
                          @if (f.owner) {
                            {{ f.owner.name }}
                          } @else {
                            {{ plural(round(f.staleLines), 'line') }}
                          }
                        </span>
                      </div>
                    </li>
                  }
                </ul>
                <p class="mt-2 text-[10px] leading-4 text-zinc-600">
                  Ranked by staleness × √lines — each line ages on a ~2-year half-life (older edits
                  weigh more), averaged per file, then scaled by √(line count) so size counts
                  without dominating.
                </p>
              } @else if (fo.status === 'ready') {
                <p class="text-xs text-zinc-600">No files at risk — the code here is recent.</p>
              }
            }
            @if (folderExportable()) {
              <div class="mt-3 flex items-center gap-1.5 text-[10px] text-zinc-600">
                <span>Export {{ folderTab() }}</span>
                <button
                  type="button"
                  class="rounded border border-zinc-700 px-1.5 py-0.5 text-zinc-400 transition hover:border-zinc-500 hover:text-zinc-200"
                  (click)="exportFolder('csv')"
                  [title]="'Download the folder ' + folderTab() + ' as CSV'"
                >
                  CSV
                </button>
                <button
                  type="button"
                  class="rounded border border-zinc-700 px-1.5 py-0.5 text-zinc-400 transition hover:border-zinc-500 hover:text-zinc-200"
                  (click)="exportFolder('json')"
                  [title]="'Download the folder ' + folderTab() + ' as JSON'"
                >
                  JSON
                </button>
              </div>
            }
            @if (fo.capped || !fo.fromCache) {
              <div class="mt-3 flex flex-wrap items-center gap-2">
                @if (fo.status === 'error') {
                  <button
                    type="button"
                    class="rounded border border-zinc-700 px-2 py-1 text-[11px] text-zinc-300 transition hover:border-zinc-500"
                    (click)="fo.capped ? scanFolder.emit() : scanAll.emit()"
                  >
                    Try again
                  </button>
                }
                @if (fo.capped) {
                  <button
                    type="button"
                    class="rounded border border-indigo-400/30 bg-indigo-500/10 px-2 py-1 text-[11px] font-medium text-indigo-200 transition hover:bg-indigo-500/20"
                    (click)="scanAll.emit()"
                  >
                    Scan all {{ plural(fo.matchedTotal, 'file') }}
                  </button>
                }
                <!-- A chart folded from cache has nothing to clear; only an
                     explicit scan offers a Clear (which also cancels it). -->
                @if (!fo.fromCache) {
                  <button
                    type="button"
                    class="rounded border border-zinc-700 px-2 py-1 text-[11px] text-zinc-400 transition hover:border-zinc-500 hover:text-zinc-200"
                    (click)="clearFolder.emit()"
                  >
                    Clear
                  </button>
                }
              </div>
            }
          } @else {
            <p class="mt-1 mb-2 text-[11px] leading-4 text-zinc-600">
              Blame the files under this folder (subfolders included, up to {{ folderCap() }},
              largest first) and combine them — one history walk per file, so it can use a lot of
              API requests.
            </p>
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                class="rounded-lg border border-indigo-400/30 bg-indigo-500/10 px-3 py-1.5 text-xs font-medium text-indigo-200 transition hover:bg-indigo-500/20"
                (click)="scanFolder.emit()"
              >
                Scan this folder
              </button>
              @if (folderFileCount() > folderCap()) {
                <button
                  type="button"
                  class="rounded-lg border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 transition hover:border-zinc-500 hover:text-zinc-100"
                  (click)="scanAll.emit()"
                >
                  Scan all {{ folderFileCount() }}
                </button>
              }
            </div>
          }
        </section>
      } @else {
        <p class="text-xs text-zinc-600">Select a file to see who owns it.</p>
      }
    </div>
  `,
})
export class OwnershipPanel {
  /** Selected file path; null when nothing is selected. */
  readonly path = input<string | null>(null);
  /** Repository display name — only used to name exported files. */
  readonly repoName = input<string>('repository');
  readonly fileSummary = input<OwnershipSummary | null>(null);
  /** Knowledge-loss risk of the selected file (orphaned lines), or null. */
  readonly fileRisk = input<FileRisk | null>(null);
  /** The blame of the selected file, for its state: the figures come with the summary. */
  readonly blame = input<BlameState | null>(null);
  /** Parent folder of the selected file ('' for the repository root). */
  readonly folderPath = input<string>('');
  readonly folder = input<FolderOwnershipState | null>(null);
  readonly folderCap = input<number>(30);
  /** Total files under the folder (so the prompt can offer an uncapped scan). */
  readonly folderFileCount = input<number>(0);
  /**
   * True while the viewer shows a historical revision. The file section above
   * follows that commit, but the folder scan always reads the branch tip —
   * flagged so the two aren't read as one point in time.
   */
  readonly historicalView = input(false);

  readonly closed = output<void>();
  /** The blame of the selected file has failed and should be tried again. */
  readonly retryFile = output<void>();
  /** The blame of the selected file should go on with the commits before those it has read. */
  readonly blameOlder = output<void>();
  readonly scanFolder = output<void>();
  /** Request an uncapped scan of every file under the folder. */
  readonly scanAll = output<void>();
  readonly clearFolder = output<void>();

  protected readonly plural = plural;
  protected readonly pluralNoun = pluralNoun;

  protected readonly blameFailed = computed(() => this.blame()?.status === 'error');

  /** Authors vs. Risk view of the scanned folder. */
  protected readonly folderTab = signal<'authors' | 'risk'>('authors');

  /** Newline-joined file list for the "files scanned" tooltip. */
  protected tooltip(files: readonly string[]): string {
    return files.join('\n');
  }

  protected percent(share: number): number {
    return Math.round(share * 100);
  }

  protected round(value: number): number {
    return Math.round(value);
  }

  protected rel(iso: string): string {
    return relativeTime(iso);
  }

  protected readonly base = basename;

  /** Width (%) of a file's risk bar, relative to the riskiest in the folder. */
  protected riskBar(file: FileRisk): number {
    const max = this.folderRiskMax();
    if (max <= 0 || file.riskScore <= 0) return 0;
    return Math.max(3, (file.riskScore / max) * 100);
  }

  protected readonly baseName = computed(() => basename(this.path() ?? ''));

  protected readonly folderLabel = computed(() => {
    const folder = this.folderPath();
    return folder ? basename(folder) : 'repository root';
  });

  /** The folder result, but only when it is for the file's current folder. */
  protected readonly currentFolder = computed(() => {
    const folder = this.folder();
    return folder && folder.path === this.folderPath() ? folder : null;
  });

  /** Files of the current folder ranked by risk (empty until scanned). */
  protected readonly folderRisk = computed<readonly FileRisk[]>(
    () => this.currentFolder()?.riskFiles ?? [],
  );
  /** Largest risk score in the folder, for scaling the risk bars. */
  protected readonly folderRiskMax = computed(() =>
    this.folderRisk().reduce((max, file) => Math.max(max, file.riskScore), 0),
  );

  /**
   * Whether the active folder tab (authors/risk) has rows to export. Gated on
   * the scan finishing — a mid-scan export looks complete but only covers the
   * files attributed so far.
   */
  protected readonly folderExportable = computed(() => {
    const folder = this.currentFolder();
    if (!folder || folder.status !== 'ready') return false;
    return this.folderTab() === 'risk'
      ? this.folderRisk().length > 0
      : folder.summary.authors.length > 0;
  });

  /** Exports the selected file's author breakdown as CSV or JSON. */
  protected exportFile(format: 'csv' | 'json'): void {
    const summary = this.fileSummary();
    if (!summary) return;
    const name = `${fileSlug(this.repoName())}-${fileSlug(this.baseName())}-owners`;
    if (format === 'csv') downloadText(`${name}.csv`, CSV_MIME, ownersToCsv(summary));
    else downloadText(`${name}.json`, JSON_MIME, toJson(ownersToJson(summary)));
  }

  /** Exports the scanned folder's active tab (authors or risk) as CSV or JSON. */
  protected exportFolder(format: 'csv' | 'json'): void {
    const folder = this.currentFolder();
    if (!folder) return;
    const base = `${fileSlug(this.repoName())}-${fileSlug(this.folderLabel())}-folder`;
    if (this.folderTab() === 'risk') {
      const files = this.folderRisk();
      if (format === 'csv') downloadText(`${base}-risk.csv`, CSV_MIME, riskToCsv(files));
      else downloadText(`${base}-risk.json`, JSON_MIME, toJson(riskToJson(files)));
    } else if (format === 'csv') {
      downloadText(`${base}-authors.csv`, CSV_MIME, ownersToCsv(folder.summary));
    } else {
      downloadText(`${base}-authors.json`, JSON_MIME, toJson(ownersToJson(folder.summary)));
    }
  }
}

/** An author-share table (per file or folder) as CSV. */
function ownersToCsv(summary: OwnershipSummary): string {
  const rows: unknown[][] = summary.authors.map((a) => [
    a.name,
    a.lines,
    round(a.share, 4),
    a.lastAuthoredAt,
    a.lastSha,
  ]);
  // Lines without an author would otherwise silently vanish — the shares above
  // cover only attributed lines, so name the remainder.
  const remainder = [
    ['from commits further back', summary.olderLines],
    ['an older version is too large to be read', summary.pendingLines],
  ] as const;
  for (const [reason, lines] of remainder) {
    if (lines > 0) rows.push([`(unattributed: ${reason})`, lines, '', '', '']);
  }
  return toCsv(['author', 'lines', 'share', 'lastAuthoredAt', 'lastSha'], rows);
}

/** An author-share summary (per file or folder) as a JSON-friendly object. */
function ownersToJson(summary: OwnershipSummary) {
  return {
    attributedLines: summary.attributedLines,
    // Author shares exclude lines from commits further back, and those whose author is
    // hidden behind a version that is too large to be read.
    olderLines: summary.olderLines,
    unreadableLines: summary.pendingLines,
    totalLines: summary.totalLines,
    busFactor: summary.busFactor,
    latest: summary.latest,
    authors: summary.authors.map((a) => ({
      name: a.name,
      lines: a.lines,
      share: round(a.share, 4),
      lastAuthoredAt: a.lastAuthoredAt,
      lastSha: a.lastSha,
    })),
  };
}

/** A folder's knowledge-risk files as CSV. */
function riskToCsv(files: readonly FileRisk[]): string {
  return toCsv(
    ['path', 'staleShare', 'riskScore', 'attributedLines', 'owner', 'ownerLastAuthoredAt'],
    files.map((f) => [
      f.path,
      round(f.staleShare, 4),
      round(f.riskScore),
      f.attributedLines,
      f.owner?.name ?? '',
      f.owner?.lastAuthoredAt ?? '',
    ]),
  );
}

/** A folder's knowledge-risk files as JSON-friendly objects. */
function riskToJson(files: readonly FileRisk[]) {
  return files.map((f) => ({
    path: f.path,
    staleShare: round(f.staleShare, 4),
    riskScore: round(f.riskScore),
    attributedLines: f.attributedLines,
    owner: f.owner?.name ?? null,
    ownerLastAuthoredAt: f.owner?.lastAuthoredAt ?? null,
  }));
}
