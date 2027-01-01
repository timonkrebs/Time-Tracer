import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  signal,
  untracked,
} from '@angular/core';
import { Title } from '@angular/platform-browser';
import { ActivatedRoute, Params, Router, RouterLink } from '@angular/router';

import { LocalRepos } from '../../core/git/local/local-repos';
import {
  FileState,
  RepoErrorKind,
  RepoProviderError,
  toRepoProviderError,
} from '../../core/models';
import {
  CO_CHANGE_COMMIT_CAP,
  FOLDER_OWNERSHIP_CAP,
  FolderOwnershipState,
  HunkOriginCandidate,
  RenameCandidate,
  RepoStore,
} from '../../core/store/repo-store';
import { LineTraceHit } from '../../core/store/trace-walk';
import { LineRange, formatLineRange, parseLineRange } from '../../core/util/line-range';
import { plural } from '../../core/util/plural';
import { relativeTime, shortSha } from '../../core/util/relative-time';
import { readStorage, writeStorage } from '../../core/util/storage';
import { ThemeToggle } from '../shared/theme-toggle';
import { LineOrigin } from './blame-annotation';
import { BranchExplorer } from './branch-explorer';
import { BranchPicker } from './branch-picker';
import { DiffView } from './diff-view';
import { FileFinder } from './file-finder';
import { FileHistory } from './file-history';
import { FileTree } from './file-tree';
import { FileView } from './file-view';
import { INSIGHTS_TABS, InsightsTab, InsightsView } from './insights-view';
import { NoticeBar } from './notice-bar';
import { OwnershipPanel } from './ownership-panel';

const TREE_WIDTH_KEY = 'time-tracer.tree-width';
const TREE_WIDTH_DEFAULT = 300;
const TREE_WIDTH_MIN = 200;
const TREE_WIDTH_MAX = 600;
const VIEW_MODE_KEY = 'time-tracer.view-mode';
const HISTORY_OPEN_KEY = 'time-tracer.history-open';
const TREE_COLLAPSED_KEY = 'time-tracer.tree-collapsed';
const OWNERS_OPEN_KEY = 'time-tracer.owners-open';
/** Digits of a commit id, unless it is shortened. */
const FULL_SHA = 40;

/** A step that waits for what it has to look up, or that could not be taken. */
interface OpenStep {
  /** Why it could not be taken. */
  readonly error?: RepoProviderError;
  /** Tries it once more. */
  readonly again: () => void;
}

/** What a link says of a version of its file, taken back: the current one. */
const AT_THE_TIP = { at: null, as: null, view: null, line: null, base: null };

/**
 * `/r/:owner/:repo?ref=…&path=…&at=…&view=…&blame=…` — the split-pane
 * repository viewer.
 *
 * The route is the source of truth: owner/repo/ref drive `RepoStore.loadRepo`,
 * `path` drives file selection, `at` views that file at a historical commit
 * (under the name in `as`, if it had another one there),
 * `view` picks file vs. changes mode and `blame=0` disables line annotations —
 * so deep links, refreshes and browser back/forward all behave like real
 * navigation, including steps through time.
 */
@Component({
  selector: 'app-viewer-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    RouterLink,
    BranchExplorer,
    BranchPicker,
    FileTree,
    FileView,
    FileHistory,
    DiffView,
    FileFinder,
    NoticeBar,
    OwnershipPanel,
    InsightsView,
    ThemeToggle,
  ],
  host: { class: 'block h-full', '(document:keydown)': 'onGlobalKeydown($event)' },
  template: `
    <div class="flex h-full flex-col" [class.select-none]="dragging()">
      <header
        class="flex h-12 shrink-0 items-center gap-3 border-b border-zinc-800 bg-zinc-900 px-4"
      >
        @if (store.phase() === 'ready') {
          <button
            type="button"
            class="-ml-1 shrink-0 rounded p-1.5 transition"
            [class]="
              treeCollapsed()
                ? 'text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100'
                : 'bg-indigo-500/20 text-indigo-200'
            "
            (click)="toggleTree()"
            [attr.aria-label]="treeCollapsed() ? 'Show file tree' : 'Hide file tree'"
            [attr.aria-pressed]="!treeCollapsed()"
            [title]="treeCollapsed() ? 'Show file tree (t)' : 'Hide file tree (t)'"
          >
            <svg
              class="size-4"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <path d="M9 3v18" />
            </svg>
          </button>
          <button
            type="button"
            class="shrink-0 rounded p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
            (click)="openFinder()"
            aria-label="Find a file"
            title="Find a file (Ctrl/⌘ P)"
          >
            <svg
              class="size-4"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m21 21-4.3-4.3" />
            </svg>
          </button>
          <button
            type="button"
            class="shrink-0 rounded p-1.5 transition"
            [class]="
              insightsMode()
                ? 'bg-indigo-500/20 text-indigo-200'
                : 'text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100'
            "
            (click)="toggleInsights()"
            aria-label="Repository insights"
            [attr.aria-pressed]="insightsMode()"
            title="Insights — files that change together"
          >
            <svg
              class="size-4"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M3 3v18h18" />
              <path d="m7 14 4-4 3 3 5-5" />
            </svg>
          </button>
          <button
            type="button"
            class="shrink-0 rounded p-1.5 transition"
            [class]="
              graphMode()
                ? 'bg-indigo-500/20 text-indigo-200'
                : 'text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100'
            "
            (click)="toggleGraph()"
            aria-label="Branch Explorer"
            [attr.aria-pressed]="graphMode()"
            title="Branch Explorer — branches and merges as a commit graph (g)"
          >
            <svg
              class="size-4"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <circle cx="18" cy="18" r="3" />
              <circle cx="6" cy="6" r="3" />
              <path d="M6 21V9a9 9 0 0 0 9 9" />
            </svg>
          </button>
        }
        <a
          routerLink="/"
          class="shrink-0 text-sm font-semibold tracking-tight text-zinc-100 transition hover:text-zinc-50"
        >
          Time Tracer
        </a>

        <span class="text-zinc-700">/</span>

        <div class="flex min-w-0 items-center gap-2">
          @if (store.linksFor(); as links) {
            <a
              class="truncate font-mono text-sm text-zinc-300 transition hover:text-zinc-50 hover:underline"
              [href]="links.repoUrl"
              target="_blank"
              rel="noopener noreferrer"
              >{{ store.metadata()?.fullName ?? owner() + '/' + repo() }}</a
            >
          } @else {
            <span class="truncate font-mono text-sm text-zinc-300">{{ owner() }}/{{ repo() }}</span>
          }
          @if (store.ref(); as currentRef) {
            <app-branch-picker
              [ref]="currentRef"
              [defaultBranch]="store.metadata()?.defaultBranch ?? null"
              [state]="store.branches()"
              (load)="store.loadBranches()"
              (refSelect)="onRefSelect($event)"
            />
          }
          @if (provider() === 'local' && store.phase() === 'ready') {
            <button
              type="button"
              class="shrink-0 rounded p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
              (click)="reconnectLocal()"
              aria-label="Reload folder"
              title="Read the folder again, to see the commits made since it was opened"
            >
              <svg
                class="size-4"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M21 12a9 9 0 1 1-2.6-6.4L21 8" />
                <path d="M21 3v5h-5" />
              </svg>
            </button>
          }
        </div>

        <span class="flex-1"></span>

        @if (store.phase() === 'ready') {
          <span class="hidden shrink-0 text-xs text-zinc-500 md:block">
            {{ plural(store.fileCount(), 'file') }} · {{ plural(store.dirCount(), 'folder') }}
          </span>
          @if (store.truncated()) {
            <span
              class="shrink-0 rounded-full border border-amber-400/40 bg-amber-400/10 px-2 py-0.5 text-[11px] text-amber-300"
              title="The provider truncated the tree listing — some files may be missing."
            >
              partial tree
            </span>
          }
          @if (store.incomplete()) {
            <span
              class="shrink-0 rounded-full border border-amber-400/40 bg-amber-400/10 px-2 py-0.5 text-[11px] text-amber-300"
              [title]="
                store.error()?.message ??
                'The provider blocked further loading — some data may be missing.'
              "
            >
              not fully loaded
            </span>
          }
        }

        <app-theme-toggle />
        <a
          href="https://github.com/timonkrebs/Time-Tracer/issues"
          target="_blank"
          rel="noopener noreferrer"
          class="shrink-0 rounded p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
          aria-label="Report an issue on GitHub"
          title="Report an issue on GitHub"
        >
          <svg class="size-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path
              d="M12 .5C5.7.5.5 5.7.5 12c0 5.1 3.3 9.4 7.9 10.9.6.1.8-.3.8-.6 0-.3 0-1 0-2-3.2.7-3.9-1.5-3.9-1.5-.5-1.3-1.3-1.7-1.3-1.7-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.7-1.6-2.6-.3-5.3-1.3-5.3-5.7 0-1.3.5-2.3 1.2-3.1-.1-.3-.5-1.5.1-3.1 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0C17 4.6 18 4.9 18 4.9c.6 1.6.2 2.8.1 3.1.8.8 1.2 1.8 1.2 3.1 0 4.4-2.7 5.4-5.3 5.7.4.4.8 1.1.8 2.3 0 1.6 0 3 0 3.4 0 .3.2.7.8.6 4.6-1.5 7.9-5.8 7.9-10.9C23.5 5.7 18.3.5 12 .5z"
            />
          </svg>
        </a>
        <a
          routerLink="/"
          class="shrink-0 rounded-lg border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 transition hover:border-zinc-500 hover:text-zinc-100"
        >
          New repository
        </a>
      </header>

      @if (openStep(); as step) {
        @if (step.error; as error) {
          <app-notice-bar
            role="alert"
            [action]="canRecover(error) ? 'Try again' : null"
            (act)="step.again()"
          >
            {{ error.message }}
          </app-notice-bar>
        } @else {
          <!-- Fades in, so that quick answers do not make it flicker. -->
          <div
            class="relative z-10 h-0 transition-opacity delay-300 duration-300 starting:opacity-0"
            role="progressbar"
            aria-label="Looking it up"
          >
            <div class="h-0.5 animate-pulse bg-indigo-400"></div>
          </div>
        }
      }
      @if (store.phase() === 'error') {
        <div class="flex flex-1 items-center justify-center px-6">
          <div
            class="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900/50 p-8 text-center"
          >
            <div
              class="mx-auto mb-4 flex size-11 items-center justify-center rounded-full border border-rose-400/30 bg-rose-500/10 text-rose-300"
            >
              <svg
                class="size-5"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path
                  d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"
                />
                <path d="M12 9v4m0 4h.01" />
              </svg>
            </div>
            <h2 class="text-base font-semibold text-zinc-100">{{ errorTitle() }}</h2>
            <p class="mt-2 text-sm leading-6 text-zinc-400">{{ store.error()?.message }}</p>
            <div class="mt-6 flex flex-wrap items-center justify-center gap-3">
              @if (provider() === 'local') {
                <button
                  type="button"
                  class="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-medium text-white transition hover:bg-indigo-400"
                  (click)="reconnectLocal()"
                >
                  Reconnect folder
                </button>
              } @else {
                <button
                  type="button"
                  class="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-medium text-white transition hover:bg-indigo-400"
                  (click)="store.retry()"
                >
                  Try again
                </button>
              }
              @if (store.canExplorePartial()) {
                <button
                  type="button"
                  class="rounded-lg border border-zinc-700 px-4 py-2 text-sm text-zinc-300 transition hover:border-zinc-500 hover:text-zinc-100"
                  (click)="exploreAnyway()"
                  title="Open the repository with what loaded before the provider blocked further requests."
                >
                  Explore anyway
                </button>
              }
              <a
                routerLink="/"
                class="rounded-lg border border-zinc-700 px-4 py-2 text-sm text-zinc-300 transition hover:border-zinc-500"
              >
                Another repository
              </a>
            </div>
          </div>
        </div>
      } @else if (store.phase() !== 'ready') {
        <div class="flex flex-1 flex-col items-center justify-center gap-4 text-zinc-400">
          <svg
            class="size-7 animate-spin text-indigo-300"
            viewBox="0 0 24 24"
            fill="none"
            aria-hidden="true"
          >
            <circle
              class="opacity-20"
              cx="12"
              cy="12"
              r="9"
              stroke="currentColor"
              stroke-width="3"
            />
            <path
              d="M21 12a9 9 0 0 0-9-9"
              stroke="currentColor"
              stroke-width="3"
              stroke-linecap="round"
            />
          </svg>
          <p class="text-sm">
            {{ store.phase() === 'tree' ? 'Loading file tree…' : 'Fetching repository metadata…' }}
          </p>
        </div>
      } @else {
        <div class="flex min-h-0 flex-1">
          @if (!treeCollapsed()) {
            <aside
              class="slim-scrollbar shrink-0 overflow-x-hidden overflow-y-auto border-r border-zinc-800 bg-zinc-950 py-2 pr-1 pl-1"
              [style.width.px]="treeWidth()"
            >
              @if (store.tree().length === 0) {
                <p class="px-3 py-2 text-xs text-zinc-600">This repository has no files.</p>
              } @else {
                <app-file-tree
                  [nodes]="store.tree()"
                  [selectedPath]="
                    insightsMode()
                      ? (store.coupleFocus()?.history?.scope?.focus ?? null)
                      : (path() ?? null)
                  "
                  [expanded]="store.expandedDirs()"
                  [metrics]="store.fileMetrics()"
                  (fileSelect)="onTreeFileSelect($event)"
                  (dirToggle)="store.toggleDir($event)"
                />
              }
            </aside>

            <div
              class="w-1 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-indigo-400/40"
              [class.bg-indigo-400/40]="dragging()"
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize file tree"
              (pointerdown)="onDragStart($event)"
              (pointermove)="onDragMove($event)"
              (pointerup)="onDragEnd()"
              (pointercancel)="onDragEnd()"
              (dblclick)="resetTreeWidth()"
            ></div>
          }

          @if (graphMode()) {
            <app-branch-explorer
              class="min-h-0 min-w-0 flex-1"
              [state]="store.branchGraph()"
              [sizes]="store.graphSizes()"
              [tags]="store.graphTags()"
              [commitFiles]="store.graphCommitFiles()"
              [branches]="store.branches()"
              [defaultBranch]="store.metadata()?.defaultBranch ?? null"
              (load)="store.loadBranchGraph(); store.loadGraphTags()"
              (loadMore)="store.loadMoreBranchGraph()"
              (loadSizes)="store.loadGraphSizes()"
              (resolveParents)="store.resolveGraphParents()"
              (filesRequest)="store.loadGraphCommitFiles($event)"
              (openFile)="onGraphOpenFile($event)"
              (addBranches)="store.addGraphBranches($event)"
              (loadBranches)="store.loadBranches()"
              (browse)="onGraphBrowse($event)"
            />
          } @else if (insightsMode()) {
            <app-insights-view
              class="min-h-0 min-w-0 flex-1"
              [state]="store.coChange()"
              [focus]="store.coupleFocus()"
              [survival]="store.survival()"
              [survivalAvailable]="store.hasLocalData()"
              [commitCap]="commitCap"
              [repoName]="repoLabel()"
              [cohortBucket]="store.cohortBucket()"
              [tab]="insightsTab()"
              (tabChange)="onInsightsTabChange($event)"
              (analyze)="store.computeCoChange()"
              (loadAll)="store.computeCoChange({ all: true })"
              (computeSurvival)="store.computeSurvival()"
              (cohortBucketChange)="store.setCohortBucket($event)"
              (clear)="onInsightsReset()"
              (focusFile)="store.computeCoChangeFor($event)"
              (clearFocus)="store.clearCoupleFocus()"
              (openFile)="onInsightsOpenFile($event)"
            />
          } @else {
            <section class="flex min-w-0 flex-1 flex-col bg-zinc-950">
              @if (atProblem(); as problem) {
                <app-notice-bar role="status">
                  {{ problem }} Showing the newest version.
                </app-notice-bar>
              }
              @if (store.selectedPath()) {
                <div
                  class="flex shrink-0 items-center gap-2 border-b px-4 py-1.5 text-xs"
                  [class]="
                    store.viewAt()
                      ? 'border-slate-500/30 bg-slate-500/10 text-slate-200'
                      : 'border-zinc-800 bg-zinc-900/40 text-zinc-400'
                  "
                >
                  <svg
                    class="size-3.5 shrink-0"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M3 12a9 9 0 1 0 3-6.7" />
                    <path d="M3 4v4h4" />
                    <path d="M12 7v5l3.5 2" />
                  </svg>
                  <span class="min-w-0 truncate">
                    @if (store.viewAt(); as at) {
                      Viewing at
                      @if (store.viewAtCommit(); as commit) {
                        <a
                          class="font-mono underline-offset-2 hover:underline"
                          [href]="commit.htmlUrl"
                          target="_blank"
                          rel="noopener noreferrer"
                          >{{ abbrev(at) }}</a
                        >
                        — {{ commit.summary }}
                        <span class="opacity-70">
                          · {{ commit.authorName }} · {{ when(commit.authoredAt) }}</span
                        >
                      } @else {
                        <span class="font-mono">{{ abbrev(at) }}</span>
                      }
                    } @else {
                      Current version
                      <span class="font-mono opacity-85">· {{ store.ref() }}</span>
                    }
                  </span>
                  <span class="flex-1"></span>
                  <button
                    type="button"
                    class="shrink-0 rounded border px-2 py-0.5 transition"
                    [class]="
                      ownersOpen()
                        ? 'border-indigo-400/40 bg-indigo-500/20 text-indigo-200'
                        : store.viewAt()
                          ? 'border-slate-400/30 hover:bg-slate-400/10'
                          : 'border-zinc-700 hover:bg-overlay/10'
                    "
                    [attr.aria-pressed]="ownersOpen()"
                    (click)="toggleOwners()"
                    title="Who wrote this file and folder — folded from blame (o)"
                  >
                    Owners
                  </button>
                  <div
                    class="flex shrink-0 overflow-hidden rounded border"
                    [class]="store.viewAt() ? 'border-slate-400/30' : 'border-zinc-700'"
                    role="group"
                    aria-label="View mode"
                  >
                    <button
                      type="button"
                      class="px-2 py-0.5 transition"
                      [class]="
                        !diffMode()
                          ? store.viewAt()
                            ? 'bg-slate-400/25 font-medium'
                            : 'bg-zinc-700/60 font-medium text-zinc-200'
                          : 'hover:bg-overlay/10'
                      "
                      (click)="setDiffMode(false)"
                    >
                      File
                    </button>
                    <button
                      type="button"
                      class="border-l px-2 py-0.5 transition disabled:cursor-not-allowed disabled:opacity-40"
                      [class]="
                        (store.viewAt() ? 'border-slate-400/30 ' : 'border-zinc-700 ') +
                        (diffMode() ? 'bg-slate-400/25 font-medium' : 'enabled:hover:bg-overlay/10')
                      "
                      [disabled]="!store.viewAt()"
                      [title]="
                        store.viewAt()
                          ? 'Show what this commit changed in the file'
                          : 'Step to a commit to see its changes'
                      "
                      (click)="setDiffMode(true)"
                    >
                      Changes
                    </button>
                  </div>
                  <button
                    type="button"
                    class="shrink-0 rounded border px-2 py-0.5 transition disabled:cursor-not-allowed disabled:opacity-40"
                    [class]="
                      store.viewAt()
                        ? 'border-slate-400/30 enabled:hover:bg-slate-400/10'
                        : 'border-zinc-700 enabled:hover:bg-overlay/10'
                    "
                    [disabled]="olderDisabled()"
                    (click)="stepOlder()"
                    title="One commit older (←)"
                  >
                    ← Older
                  </button>
                  <button
                    type="button"
                    class="shrink-0 rounded border px-2 py-0.5 transition disabled:cursor-not-allowed disabled:opacity-40"
                    [class]="
                      store.viewAt()
                        ? 'border-slate-400/30 enabled:hover:bg-slate-400/10'
                        : 'border-zinc-700 enabled:hover:bg-overlay/10'
                    "
                    [disabled]="!store.viewAt()"
                    (click)="stepNewer()"
                    [title]="
                      store.viewAt() ? 'One commit newer (→)' : 'Already at the newest version'
                    "
                  >
                    Newer →
                  </button>
                  @if (store.viewAt()) {
                    <button
                      type="button"
                      class="shrink-0 rounded bg-slate-400/15 px-2 py-0.5 font-medium transition hover:bg-slate-400/25"
                      (click)="goToCommit(null)"
                    >
                      Back to {{ store.ref() }}
                    </button>
                  }
                </div>
              }
              @if (diffMode()) {
                <app-diff-view
                  class="min-h-0 flex-1"
                  [state]="store.selectedDiff()"
                  [path]="store.selectedPath()"
                  [highlightLine]="lineNumber()"
                  [splitMode]="blameOn()"
                  [leftBlame]="leftBlame()"
                  [rightBlame]="rightBlame()"
                  [blameActive]="blameOn()"
                  [historyActive]="historyOpen()"
                  [highlightRange]="activeHighlightRange()"
                  (retry)="onDiffRetry()"
                  (before)="onHunkBefore($event)"
                  (trace)="onHunkTrace($event)"
                  (traceDeletion)="onHunkTraceDeletion($event)"
                  (blameToggle)="toggleBlame()"
                  (blameSelect)="onBlameSelect($event)"
                  (blameOlder)="onBlameOlder($event)"
                  (historyToggle)="toggleHistory()"
                  (comparisonClear)="onComparisonClear()"
                />
              } @else {
                <app-file-view
                  class="min-h-0 flex-1"
                  [state]="store.selectedFile() ?? awaitedFile()"
                  [links]="selectedFileLinks()"
                  [hostLabel]="store.providerLabel()"
                  [historyActive]="historyOpen()"
                  [blameActive]="blameOn()"
                  [blame]="store.selectedBlame()"
                  [viewKey]="store.viewAt()"
                  [highlightLine]="lineNumber()"
                  [highlightRange]="activeHighlightRange()"
                  (retry)="onFileRetry($event)"
                  (historyToggle)="toggleHistory()"
                  (blameToggle)="toggleBlame()"
                  (blameSelect)="onBlameSelect($event)"
                  (blameOlder)="onBlameOlder($event)"
                  (trace)="onFileTrace($event)"
                />
              }
            </section>

            @if (ownersOpen()) {
              <aside class="w-80 shrink-0 border-l border-zinc-800 bg-zinc-950">
                <app-ownership-panel
                  [path]="store.selectedPath()"
                  [repoName]="repoLabel()"
                  [fileSummary]="store.selectedOwnership()"
                  [fileRisk]="store.selectedFileRisk()"
                  [blame]="store.selectedBlame()"
                  [folderPath]="selectedFolder()"
                  [folder]="folderOwnershipView()"
                  [folderCap]="folderCap"
                  [folderFileCount]="folderFileCount()"
                  [historicalView]="!!store.viewAt()"
                  (closed)="toggleOwners()"
                  (retryFile)="onFileRetry(store.selectedPath()!)"
                  (blameOlder)="onBlameOlder(store.selectedPath()!)"
                  (scanFolder)="onScanFolder()"
                  (scanAll)="onScanAllFolder()"
                  (clearFolder)="store.clearFolderOwnership()"
                />
              </aside>
            }

            @if (historyOpen()) {
              <aside class="w-80 shrink-0 border-l border-zinc-800 bg-zinc-950">
                <app-file-history
                  [path]="store.selectedPath()"
                  [tipRef]="store.ref()"
                  [commits]="store.history()"
                  [status]="store.historyStatus()"
                  [error]="store.historyError()"
                  [hasMore]="store.historyHasMore()"
                  [selectedSha]="store.viewAt()"
                  [renames]="store.selectedRenames()"
                  [trace]="store.lineTrace()"
                  [origins]="store.traceOrigins()"
                  [related]="store.selectedRelated()"
                  (commitSelect)="goToCommit($event)"
                  (relatedSelect)="onFileSelect($event)"
                  (traceSelect)="onTraceSelect($event)"
                  (loadMore)="onLoadOlder(false)"
                  (loadAll)="onLoadOlder(true)"
                  (closed)="toggleHistory()"
                  (findRenames)="onFindRenames()"
                  (candidateSelect)="onCandidateSelect($event)"
                  (candidateDiff)="onCandidateDiff($event)"
                  (traceClear)="store.clearLineTrace()"
                  (traceOlder)="store.extendLineTrace()"
                  (searchOrigins)="store.searchTraceOrigins($event)"
                  (originSelect)="onOriginSelect($event)"
                  (originDiff)="onOriginDiff($event)"
                />
              </aside>
            }
          }
        </div>
      }

      @if (finderOpen() && store.phase() === 'ready') {
        <app-file-finder
          [files]="store.files()"
          (fileSelect)="onFinderSelect($event)"
          (closed)="finderOpen.set(false)"
        />
      }
    </div>
  `,
})
export class ViewerPage {
  protected readonly plural = plural;
  protected readonly store = inject(RepoStore);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly title = inject(Title);
  private readonly localRepos = inject(LocalRepos);

  /** Bound from the route by `withComponentInputBinding`. */
  readonly owner = input.required<string>();
  readonly repo = input.required<string>();
  /** Provider id, bound from the route's data (github/gitlab/local). */
  readonly provider = input('github');
  /** Custom instance origin for self-hosted GitHub/GitLab/Bitbucket Server. */
  readonly host = input<string | undefined>();
  readonly ref = input<string | undefined>();
  readonly path = input<string | undefined>();
  /** Commit sha the selected file is viewed at (time travel). */
  readonly at = input<string | undefined>();
  /** What the file was called at that commit, if not `path`, which is its name at the tip. */
  readonly as = input<string | undefined>();
  /** `diff` or `file`; absent falls back to the remembered preference. */
  readonly view = input<string | undefined>();
  /** `0` disables blame annotations; absent/default keeps them on. */
  readonly blame = input<string | undefined>();
  /** 1-based line to highlight and scroll to (file or changes view). */
  readonly line = input<string | undefined>();
  /** Predecessor path to diff the file against (a chosen rename candidate). */
  readonly base = input<string | undefined>();
  /**
   * Shows the repository Insights view instead of the file browser; the value
   * names the active tab (`hotspots`, `coupling`, …). `1` is a legacy alias
   * for `hotspots`; anything unrecognized keeps the view off.
   */
  readonly insights = input<string | undefined>();
  /** `1` shows the Branch Explorer (the commit graph) instead of the file browser. */
  readonly graph = input<string | undefined>();

  protected readonly commitCap = CO_CHANGE_COMMIT_CAP;

  protected readonly treeWidth = signal(restoreTreeWidth());
  protected readonly dragging = signal(false);
  /** Remembered across files and sessions: once opened, History stays open. */
  protected readonly historyOpen = signal(restoreHistoryOpen());
  /** Remembered across sessions: the file tree can be collapsed to widen the view. */
  protected readonly treeCollapsed = signal(restoreTreeCollapsed());
  /** Quick-open file finder overlay (Ctrl/⌘ P). */
  protected readonly finderOpen = signal(false);
  /** Remembered across sessions: the "Owners" authorship panel. */
  protected readonly ownersOpen = signal(restoreOwnersOpen());
  protected readonly folderCap = FOLDER_OWNERSHIP_CAP;
  /** Remembered File/Changes choice; Changes is the default. */
  private readonly viewPref = signal<'file' | 'diff'>(restoreViewMode());
  private dragOrigin: { x: number; width: number } | null = null;
  /** The panel auto-opens only for the first `at` deep link, not every hop. */
  private historyAutoOpened = false;

  protected readonly diffMode = computed(() => {
    if (!this.store.viewAt()) return false;
    const view = this.view();
    return view ? view === 'diff' : this.viewPref() === 'diff';
  });

  /**
   * The `at` query param, accepted only when it can name a commit (7–64 hex
   * chars, not the all-zero null sha) and as long as it is not known to name
   * none. Anything else — a truncated link, a fabricated value — is dropped so
   * the viewer shows the newest version with a notice instead of a
   * navigable-looking dead state.
   */
  private readonly atParam = computed(() => {
    const at = this.at() || null;
    if (!at || this.atUnknown() !== null) return null;
    // Lower-cased: shas key caches and history lookups, which store lowercase.
    return /^[0-9a-f]{7,64}$/i.test(at) && !/^0+$/.test(at) ? at.toLowerCase() : null;
  });

  /** The path of the file at the version in the link. */
  private readonly pathThere = computed(() => (this.atParam() && this.as()) || this.path() || null);

  /** Why the id in the link stands for no commit, once this is known. */
  private readonly atUnknown = linkedSignal<string | null>(() => {
    this.at();
    this.store.phase(); // a repository that is loaded again may have it
    return null;
  });

  /** Why the link does not lead to the version it names. */
  protected readonly atProblem = computed(() => {
    if (!this.at() || this.atParam()) return null;
    return this.atUnknown() ?? "The commit in this link isn't a valid commit id.";
  });

  /** Whether the id in the link is a shortened one. Everything else compares full ones. */
  private readonly atShortened = computed(() => (this.atParam()?.length ?? FULL_SHA) < FULL_SHA);

  /**
   * Whether the repository is there, and the full id of the commit to view. Counts
   * as changed when the repository was loaded again, for that closes the file.
   */
  private readonly ready = computed(() => this.store.phase() === 'ready' && !this.atShortened(), {
    equal: () => false,
  });

  /** The file in the link, while the commit to view it at is looked up. */
  protected readonly awaitedFile = computed<FileState | null>(() => {
    const path = this.pathThere();
    return path && this.atShortened() && !this.openStep()?.error
      ? { status: 'loading', path }
      : null;
  });

  /** Blame is available in both views: gutter in File, split in Changes. */
  protected readonly blameOn = computed(() => this.blame() !== '0');

  /**
   * The repository Insights view replaces the file browser when on. The
   * Branch Explorer wins when a deep link carries both params, so the two
   * mutually exclusive toolbar toggles can never both read as pressed.
   */
  protected readonly insightsMode = computed(() => {
    if (this.graphMode()) return false;
    const raw = this.insights();
    return raw === '1' || (INSIGHTS_TABS as readonly string[]).includes(raw ?? '');
  });

  /** Insights and the Branch Explorer replace the file view. */
  private readonly fileViewShown = computed(() => !this.graphMode() && !this.insightsMode());

  /** Tab named by the `insights` param; the legacy `1` maps to hotspots. */
  protected readonly insightsTab = computed<InsightsTab>(() => {
    const raw = this.insights();
    return (INSIGHTS_TABS as readonly string[]).includes(raw ?? '')
      ? (raw as InsightsTab)
      : 'hotspots';
  });

  /** Last tab seen while the panel was open — restored on the next toggle. */
  private lastInsightsTab: InsightsTab = 'hotspots';

  /** The Branch Explorer replaces the file browser when on (it wins over Insights). */
  protected readonly graphMode = computed(() => this.graph() === '1');

  /** Display name of the repo, used to name exported files. */
  protected readonly repoLabel = computed(
    () => this.store.metadata()?.fullName ?? `${this.owner()}/${this.repo()}`,
  );

  /** Browser tab title: what is shown, then the repository. */
  protected readonly pageTitle = computed(() => {
    // Until the metadata arrives, name the repository as the URL does.
    const repo =
      this.store.metadata()?.fullName ??
      (this.provider() === 'local' ? this.repo() : `${this.owner()}/${this.repo()}`);
    const parts: string[] = [];
    if (this.graphMode()) parts.push('Branches');
    else if (this.insightsMode()) parts.push('Insights');
    else {
      const path = this.store.selectedPath();
      if (path) {
        const at = this.atParam();
        const name = path.slice(path.lastIndexOf('/') + 1);
        parts.push(at ? `${name} @ ${at.slice(0, 7)}` : name);
      }
    }
    if (repo) parts.push(repo);
    parts.push('Time Tracer');
    return parts.join(' · ');
  });

  /** Folder that the selected file is in today ('' for the repository root). */
  protected readonly selectedFolder = computed(() => {
    const path = this.path() ?? '';
    const slash = path.lastIndexOf('/');
    return slash >= 0 ? path.slice(0, slash) : '';
  });

  /**
   * The folder ownership the panel shows: an explicit scan result for the
   * selected folder when one is running or ready, otherwise whatever can be
   * folded from cached blame for free. So the "Folder · …" chart replaces the
   * "Scan this folder" prompt whenever the data is already there — networked
   * repositories included, without spending a single request.
   */
  protected readonly folderOwnershipView = computed<FolderOwnershipState | null>(() => {
    const folder = this.selectedFolder();
    const scan = this.store.folderOwnership();
    if (scan && scan.path === folder) return scan;
    return this.store.folderOwnershipFromCache(folder);
  });

  /** Files under the selected file's folder — drives the "scan all" option. */
  protected readonly folderFileCount = computed(() => {
    const folder = this.selectedFolder();
    const prefix = folder ? `${folder}/` : '';
    return this.store.files().filter((f) => f.path.startsWith(prefix)).length;
  });

  /** The `line` query param parsed as a range (`"18"` or `"18-19"`). */
  private readonly urlRange = computed<LineRange | null>(() => parseLineRange(this.line()));

  protected readonly lineNumber = computed<number | null>(() => this.urlRange()?.start ?? null);

  protected readonly activeHighlightRange = computed<LineRange | null>(() => {
    const trace = this.store.lineTrace();
    const path = this.store.selectedPath();
    const at = this.store.viewAt();
    if (trace && trace.status !== 'error' && path && at) {
      const hit = trace.hits.find((entry) => entry.path === path && entry.commit.sha === at);
      if (hit) return hit.range;
      if (trace.path === path && trace.anchorSha === at) return trace.range;
    }
    // No active trace for this version: fall back to the deep-linked range.
    return this.urlRange();
  });

  /** The version to blame for the diff's "before" (left) side: the one shown there. */
  protected readonly beforeBlameAnchor = computed<{ path: string; sha: string } | null>(() => {
    const diff = this.store.selectedDiff();
    if (diff?.status !== 'ready' || !diff.baseSha || !diff.basePath) return null;
    return { path: diff.basePath, sha: diff.baseSha };
  });

  /**
   * The versions whose blame is on screen: next to the lines, in the changes view on both
   * sides, and as figures in the Owners panel.
   */
  private readonly versionsToBlame = computed(() => {
    const path = this.store.selectedPath();
    if (path === null || !this.fileViewShown()) return [];
    const diff = this.diffMode() ? this.store.selectedDiff() : null;
    const head = diff?.status === 'ready' ? diff.headPath : path;
    const before = this.diffMode() ? this.beforeBlameAnchor() : null;
    const sha = this.store.viewAt();
    return [
      ...(this.ownersOpen() ? [{ path, sha }] : []),
      ...(this.blameOn() && head ? [{ path: head, sha }] : []),
      ...(this.blameOn() && before ? [before] : []),
    ];
  });

  protected readonly leftBlame = computed(() => {
    const anchor = this.beforeBlameAnchor();
    return anchor ? this.store.blameFor(anchor.path, anchor.sha) : null;
  });

  protected readonly rightBlame = computed(() => {
    const diff = this.store.selectedDiff();
    if (diff?.status !== 'ready') return this.store.selectedBlame();
    return diff.headPath ? this.store.blameFor(diff.headPath, diff.commit.sha) : null;
  });

  protected readonly selectedFileLinks = computed(() => {
    const path = this.store.selectedPath();
    if (!path) return null;
    return this.store.linksFor(path, this.store.viewAt());
  });

  /** The latest {@link step}, until it is taken, the reader moves on or the repository reloads. */
  protected readonly openStep = linkedSignal<OpenStep | null>(() => {
    this.router.lastSuccessfulNavigation();
    this.store.phase();
    return null;
  });

  /** Whether the latest step has failed for good. */
  private readonly stepInVain = computed(() => {
    const error = this.openStep()?.error;
    return error !== undefined && !this.canRecover(error);
  });

  /** Whether a step has found that nothing is older than the version on screen. */
  private readonly atFirst = linkedSignal(() => {
    this.router.lastSuccessfulNavigation();
    this.store.phase();
    return false;
  });

  /** Disabled only where it is known that nothing is older. Else the step finds out. */
  protected readonly olderDisabled = computed(() => {
    const complete = this.store.historyStatus() === 'ready' && !this.store.historyHasMore();
    const last = this.store.history().at(-1)?.sha ?? null;
    return this.atFirst() || (complete && last === this.store.viewAt());
  });

  protected readonly errorTitle = computed(() => {
    switch (this.store.error()?.kind) {
      case 'rate-limited':
        return `${this.store.providerLabel() ?? 'Host'} rate limit reached`;
      case 'not-found':
        return 'Repository not found';
      case 'unauthorized':
        return 'Access denied';
      case 'disconnected':
        return 'Folder needs reconnecting';
      case 'invalid-ref':
        return 'Ref not found';
      case 'empty-repo':
        return 'Empty repository';
      case 'network':
        return 'Network problem';
      default:
        return 'Something went wrong';
    }
  });

  constructor() {
    // Closing Insights drops its query param, so remember the tab while the
    // panel is open and reopen on it instead of resetting to Hotspots.
    effect(() => {
      if (this.insightsMode()) this.lastInsightsTab = this.insightsTab();
    });

    // A disconnected local folder shows the Reconnect button; read its stored
    // handle back now so the click's user activation isn't spent on IndexedDB.
    effect(() => {
      const disconnected = this.store.error()?.kind === 'disconnected';
      const repo = this.repo();
      untracked(() => {
        if (disconnected && this.provider() === 'local') void this.localRepos.preload(repo);
      });
    });
    effect(() => {
      const provider = this.provider() || 'github';
      const owner = this.owner();
      const repo = this.repo();
      const host = this.host() || undefined;
      const ref = this.ref() || undefined;
      untracked(() => {
        void this.store.loadRepo({ provider, owner, repo, ...(host ? { host } : {}) }, ref);
      });
    });

    // Looks the commit of the link up when its id is shortened, and when the file is
    // not there at a full one: perhaps there is no such commit.
    effect(() => {
      this.router.lastSuccessfulNavigation(); // which closes a look-up that is on its way
      const at = this.atParam();
      const file = this.store.selectedFile();
      const missing = file?.status === 'error' && !this.canRecover(file);
      const unsure = this.atShortened() || (missing && !this.store.viewAtCommit());
      const doubtful = this.store.phase() === 'ready' && unsure;
      const inVain = this.stepInVain(); // it may have been taken from that very commit
      untracked(() => {
        if (at && doubtful && (inVain || !this.openStep())) this.lookUpAt(at);
      });
    });

    effect(() => {
      const ready = this.ready();
      const path = this.pathThere();
      const file = this.path();
      const at = this.atParam();
      untracked(() => {
        if (!ready) return this.store.clearSelection(); // the file of another link
        if (path) {
          void this.store.openFile(path, at, file);
          if (at && !this.historyAutoOpened) {
            this.historyAutoOpened = true;
            this.historyOpen.set(true);
          }
        } else {
          this.store.clearSelection();
        }
      });
    });

    // History powers the steppers and blame, so load it for every selection.
    effect(() => {
      const phase = this.store.phase();
      const path = this.store.selectedPath();
      const at = this.store.viewAt();
      untracked(() => {
        if (phase === 'ready' && path) void this.store.loadHistory(path, at);
      });
    });

    effect(() => {
      const ready = this.ready();
      const diff = this.diffMode();
      const path = this.pathThere();
      const at = this.atParam();
      const base = this.base() || null;
      untracked(() => {
        // `base` only applies to the changes view; clear it otherwise.
        const against = diff ? base : null;
        this.store.setCompareBase(against);
        if (ready && diff && path && at) void this.store.loadDiff(path, at, against);
      });
    });

    // Blame can go on when more commits have been loaded.
    effect(() => {
      this.versionsToBlame();
      this.store.history();
      untracked(() => this.loadBlames());
    });

    // Whoever comes back still has the trace.
    inject(DestroyRef).onDestroy(() => this.store.leaveFile());

    // The viewer routes carry no static title (the router would re-apply it on
    // every query-param navigation), so this effect owns the tab title:
    // repository, plus the open file and pinned commit or the active panel.
    effect(() => {
      this.title.setTitle(this.pageTitle());
    });

    // A folder ownership result belongs to one folder; drop it (cancelling any
    // scan) once the selection moves to a different folder. For repositories
    // read entirely from local data — where the scan hits no network, so the
    // "request-heavy" reason to keep it opt-in falls away — eagerly compute it
    // for the selected file's folder, so the "Folder · …" chart appears without
    // a manual "Scan this folder".
    effect(() => {
      const folder = this.selectedFolder();
      const autoScan =
        this.store.hasLocalData() &&
        this.ownersOpen() &&
        this.store.phase() === 'ready' &&
        this.store.selectedPath() !== null;
      untracked(() => {
        const result = this.store.folderOwnership();
        if (result && result.path !== folder) this.store.clearFolderOwnership();
        if (autoScan && this.store.folderOwnership()?.path !== folder) {
          void this.store.computeFolderOwnership(folder);
        }
      });
    });

    // The Branch Explorer costs a single request, so it loads itself when
    // opened (or deep-linked) instead of hiding behind an extra click. The
    // tag chips are one more request (a no-op on providers without a tag
    // listing), loaded alongside.
    effect(() => {
      const phase = this.store.phase();
      const open = this.graphMode();
      untracked(() => {
        if (open && phase === 'ready') {
          void this.store.loadBranchGraph();
          void this.store.loadGraphTags();
        }
      });
    });

    // Local repositories read commit files from disk, so the graph's fill
    // levels cost no requests — size them eagerly (like the folder ownership
    // auto-scan); hosted repositories keep the opt-in button.
    effect(() => {
      const graph = this.store.branchGraph();
      const auto = this.graphMode() && this.store.hasLocalData();
      untracked(() => {
        if (auto && graph?.status === 'ready' && !this.store.graphSizes()) {
          void this.store.loadGraphSizes();
        }
      });
    });

    // Opening a repository always reveals the file tree — it is how you start
    // navigating a new codebase. A deliberate collapse still sticks while you
    // browse that same repo; only loading another one re-reveals it.
    effect(() => {
      const slug = this.store.slug();
      untracked(() => {
        if (slug && this.treeCollapsed()) {
          this.treeCollapsed.set(false);
          persistTreeCollapsed(false);
        }
      });
    });
  }

  /**
   * App-wide keyboard shortcuts (the viewer is otherwise mouse-driven):
   * Ctrl/⌘ P quick-open · ←/→ older/newer commit · b blame · h history ·
   * o owners · t file tree · g branch explorer · Esc closes the side panels.
   * Single-key shortcuts
   * are skipped while a field is focused or the finder overlay is open, and
   * never fire with a modifier held (so they don't shadow browser keys).
   */
  protected onGlobalKeydown(event: KeyboardEvent): void {
    if (this.store.phase() !== 'ready') return;

    // Ctrl/⌘ P opens the finder, overriding the browser print dialog — this one
    // works even while a field is focused.
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'p') {
      event.preventDefault();
      this.finderOpen.set(true);
      return;
    }

    // Leave alone: keys another handler already consumed (e.g. the finder's
    // Esc/arrows), keys typed into a field, anything while the finder is open,
    // and modifier combos.
    if (event.defaultPrevented || this.finderOpen() || isEditableTarget(event.target)) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;

    // The commit-stepping and panel keys act on the file view: elsewhere they would
    // change the hidden file (and ←/→ would steal the graph's keyboard scrolling).
    // Only the tree and Branch Explorer toggles stay global.
    if (!this.fileViewShown() && !['t', 'T', 'g', 'G'].includes(event.key)) return;

    switch (event.key) {
      case 'ArrowLeft':
        event.preventDefault();
        this.stepOlder();
        break;
      case 'ArrowRight':
        event.preventDefault();
        this.stepNewer();
        break;
      case 'b':
      case 'B':
        event.preventDefault();
        this.toggleBlame();
        break;
      case 'h':
      case 'H':
        event.preventDefault();
        this.toggleHistory();
        break;
      case 'o':
      case 'O':
        event.preventDefault();
        this.toggleOwners();
        break;
      case 't':
      case 'T':
        event.preventDefault();
        this.toggleTree();
        break;
      case 'g':
      case 'G':
        event.preventDefault();
        this.toggleGraph();
        break;
      case 'Escape':
        this.closePanels();
        break;
    }
  }

  /** Esc: dismiss the open side panels (owners, then history). */
  private closePanels(): void {
    if (this.ownersOpen()) this.toggleOwners();
    if (this.historyOpen()) this.toggleHistory();
  }

  protected openFinder(): void {
    this.finderOpen.set(true);
  }

  /** Shows or hides the repository Insights view (deep-linked via `?insights=<tab>`). */
  protected toggleInsights(): void {
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { insights: this.insightsMode() ? null : this.lastInsightsTab, graph: null },
      queryParamsHandling: 'merge',
    });
  }

  /** A tab switch inside Insights lands in the URL so deep links carry it. */
  protected onInsightsTabChange(tab: InsightsTab): void {
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { insights: tab },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  /** Shows or hides the Branch Explorer (deep-linked via `?graph=1`). */
  protected toggleGraph(): void {
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { graph: this.graphMode() ? null : '1', insights: null },
      queryParamsHandling: 'merge',
    });
  }

  /**
   * "Browse this commit" in the Branch Explorer: reload the repository with
   * that sha as its ref — the whole tree time-travels to the commit.
   */
  protected onGraphBrowse(sha: string): void {
    this.goToRef(sha, { ref: sha, graph: null });
  }

  /**
   * A changed file was picked in the Branch Explorer's detail bar: leave the
   * graph and open that file's diff at the commit — the same time-travel the
   * blame annotations use (`path` + `at` + `view=diff`). Renames/copies carry
   * their old side as `base`, so the diff shows the rename delta instead of a
   * full-file add (the same mechanism rename-candidate diffs use).
   *
   * A *merge* commit is part of the file's own history only when the file
   * differs from every parent (`git log -- path`). Anchoring `at` any other would
   * show a version the History panel cannot list and the steppers cannot reach.
   * Instead anchor at the most recent commit that actually touched the file
   * at/before the merge — the same rule rename candidates and deletion
   * traces use — which shows the real change the merge brought in.
   */
  protected onGraphOpenFile(target: {
    path: string;
    sha: string;
    previousPath?: string;
    merge: boolean;
  }): void {
    const { path, sha, previousPath } = target;
    const lookUp = async (): Promise<{ at: string; base?: string }> => {
      if (!target.merge) return { at: sha, base: previousPath };
      const at = (await this.store.lastTouch(path, sha))?.sha ?? sha;
      if (at === sha || !previousPath) return { at, base: previousPath };
      // A merge's file entry aggregates the whole merged branch, so its
      // rename origin belongs to the merge diff — not necessarily to the
      // commit re-anchored to (the branch may have renamed the file first
      // and edited it later). Carry a rename only as the anchored commit
      // itself reports it, else the diff would pair the new path with an
      // old path that no longer exists at that commit's parent.
      return { at, base: (await this.store.commitFileChange(path, at))?.previousPath };
    };
    void this.step(lookUp, ({ at, base }) => {
      // A commit that only entered the graph via "+ Add branch" may be
      // unreachable from the viewed ref — History (which lists the viewed
      // ref) could then never show `at`. Switch the ref to the branch the
      // commit was loaded from; commits from the viewed ref's own listing
      // leave it untouched.
      const source = this.store.graphCommitRef(sha);
      const refSwitch = source !== null && source !== this.store.ref() ? { ref: source } : {};
      void this.router.navigate([], {
        relativeTo: this.route,
        queryParams: {
          ...refSwitch,
          path,
          as: null,
          at,
          view: 'diff',
          graph: null,
          line: null,
          base: base ?? null,
        },
        queryParamsHandling: 'merge',
      });
    });
  }

  /** A file was picked in Insights: open it and leave the Insights view. */
  protected onInsightsOpenFile(path: string): void {
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { path, insights: null, ...AT_THE_TIP },
      queryParamsHandling: 'merge',
    });
  }

  /** Insights "Reset": drop the coupling/hotspot analysis and the survival walk. */
  protected onInsightsReset(): void {
    this.store.clearCoChange();
    this.store.clearSurvival();
  }

  /**
   * A branch was picked in the header selector: reload the repository at that
   * ref. The default branch is the URL's implicit ref, so picking it clears
   * the query param and keeps deep links canonical.
   */
  protected onRefSelect(ref: string): void {
    if (ref === this.store.ref()) return;
    this.goToRef(ref, { ref: ref === this.store.metadata()?.defaultBranch ? null : ref });
  }

  /**
   * The selected file survives the switch to another ref (it re-opens there), while
   * `at`/`view`/`line`/`base` belong to the previous ref's timeline and are dropped. Where
   * there is no file of its present name, it may still have the former one that is on screen.
   */
  private goToRef(ref: string, params: Params): void {
    const [path, shown] = [this.path(), this.pathThere()];
    const lookUp = async (): Promise<string | undefined> => {
      if (!path || !shown || shown === path || (await this.store.fileAt(path, ref))) return path;
      return (await this.store.fileAt(shown, ref)) ? shown : path;
    };
    void this.step(
      () => lookUp().catch(() => path), // the page says there why it cannot be read
      (path) => {
        void this.router.navigate([], {
          relativeTo: this.route,
          queryParams: { ...AT_THE_TIP, path, ...params },
          queryParamsHandling: 'merge',
        });
      },
    );
  }

  /** A file was picked in the finder: open it and dismiss the overlay. */
  protected onFinderSelect(path: string): void {
    this.finderOpen.set(false);
    this.onFileSelect(path);
  }

  /**
   * Tree clicks focus the co-change analysis while Insights is open, and open
   * the file otherwise.
   */
  protected onTreeFileSelect(path: string): void {
    if (this.insightsMode()) {
      void this.store.computeCoChangeFor(path);
      return;
    }
    this.onFileSelect(path);
  }

  protected onFileSelect(path: string): void {
    // Switching files always returns to the snapshot tip: `at`, `view` and
    // `line` belong to the previous file's timeline. Blame mode is sticky.
    // Opening a file also leaves the Insights and Branch Explorer views.
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { path, insights: null, graph: null, ...AT_THE_TIP },
      queryParamsHandling: 'merge',
    });
  }

  /**
   * Navigates the selected file to `sha` (or back to the tip when null),
   * applying the remembered File/Changes preference for commit views unless
   * a target view/line is given (line-targeted jumps pick their own view).
   */
  protected goToCommit(
    sha: string | null,
    options?: {
      path?: string;
      view?: 'file' | 'diff';
      line?: string;
      blame?: '1';
      /** What the file was called before, to compare with that. */
      base?: string;
    },
  ): void {
    const queryParams: Record<string, string | null> = {
      at: sha,
      as: sha && this.nameThere(options?.path ?? this.store.selectedPath()),
      view: sha ? (options?.view ?? this.viewPref()) : null,
      line: options?.line ?? null,
      // A comparison base belongs to one commit's changes; stepping drops it.
      base: options?.base ?? null,
    };
    if (options?.blame) queryParams['blame'] = options.blame;
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams,
      queryParamsHandling: 'merge',
    });
  }

  /** The `as` of a link to a version at which the open file has been called `path`. */
  private nameThere(path: string | null): string | null {
    return path === this.path() ? null : path;
  }

  /**
   * A blame annotation was clicked: show what that commit has changed at the line. When it
   * has renamed the file as well, only a comparison with the old name can tell.
   */
  protected onBlameSelect({ sha, path, line, previousPath }: LineOrigin): void {
    this.goToCommit(sha, { path, view: 'diff', line: String(line), base: previousPath });
  }

  /** The same for a commit that a trace has found, and the range that it has changed. */
  protected onTraceSelect({ commit, path, range, previousPath }: LineTraceHit): void {
    const line = formatLineRange(range);
    this.goToCommit(commit.sha, { path, view: 'diff', line, base: previousPath });
  }

  /**
   * "◂ Before" on a hunk: annotate the previous version at the hunk's old
   * position — one recursive step back in time. The target is the commit that
   * made that version rather than the raw parent, which often never touched the
   * file and so has no place in its timeline. When nothing earlier exists, fall
   * back to this version annotated instead of navigating into a void.
   */
  protected onHunkBefore(target: { oldStart: number; newStart: number }): void {
    const at = this.store.viewAt();
    if (!at) return;
    const diff = this.store.selectedDiff();
    if (diff?.status !== 'ready' || !diff.baseSha || !diff.basePath) {
      const line = String(Math.max(1, target.newStart));
      this.goToCommit(at, { view: 'file', blame: '1', line });
      return;
    }
    const { baseSha, basePath } = diff;
    void this.step(
      () => this.store.lastTouch(basePath, baseSha),
      (anchor) => {
        const line = String(Math.max(1, target.oldStart));
        const options = { path: basePath, view: 'file', blame: '1', line } as const;
        this.goToCommit(anchor?.sha ?? baseSha, options);
      },
    );
  }

  /**
   * Trace a new-side line range, anchored at the viewed commit. That side has another
   * name than the one on screen when the commit has given it to the file.
   */
  protected onHunkTrace(range: LineRange): void {
    const diff = this.store.selectedDiff();
    if (diff?.status !== 'ready' || !diff.headPath) return;
    if (!this.historyOpen()) this.toggleHistory();
    void this.store.startLineTrace(diff.headPath, diff.commit.sha, range);
    // Deep-link the traced range so reloads and shared links keep it.
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { line: formatLineRange(range) },
      queryParamsHandling: 'merge',
    });
  }

  /**
   * "Trace" on a deleted block. The lines no longer exist at this commit, so
   * anchoring here would only follow their surviving neighbours. Instead anchor
   * on the version just before the change — the last commit that touched the
   * file at/before the parent, which is guaranteed to be in its history — at the
   * removed lines' own positions, and navigate there so the traced lines are
   * shown as they were. The walk then follows the real lines back through time.
   */
  protected onHunkTraceDeletion(range: LineRange): void {
    const diff = this.store.selectedDiff();
    if (diff?.status !== 'ready' || !diff.baseSha || !diff.basePath) return;
    const { baseSha, basePath } = diff;
    void this.step(
      () => this.store.lastTouch(basePath, baseSha),
      (anchor) => {
        const anchorSha = anchor?.sha ?? baseSha;
        if (!this.historyOpen()) this.toggleHistory();
        void this.store.startLineTrace(basePath, anchorSha, range);
        void this.router.navigate([], {
          relativeTo: this.route,
          queryParams: {
            as: this.nameThere(basePath),
            at: anchorSha,
            view: 'file',
            line: formatLineRange(range),
            base: null,
          },
          queryParamsHandling: 'merge',
        });
      },
    );
  }

  /**
   * Trace a line range selected in the file view. The current version has no
   * commit to anchor against, so the range is pinned to the one that made it —
   * its content (and line numbers) match the tip — and the journey can begin
   * straight from the file you are reading.
   */
  protected onFileTrace(range: LineRange): void {
    const path = this.store.selectedPath();
    if (!path) return;
    const at = this.store.viewAt();
    const lookUp = async (): Promise<string | undefined> => {
      if (at) return at;
      await this.store.loadHistory(path);
      return (await this.store.lastTouch(path, this.store.ref() ?? 'HEAD'))?.sha;
    };
    void this.step(lookUp, (anchor) => {
      if (!anchor) return;
      if (!this.historyOpen()) this.toggleHistory();
      void this.store.startLineTrace(path, anchor, range);
      // Deep-link the traced range so reloads and shared links keep it.
      void this.router.navigate([], {
        relativeTo: this.route,
        queryParams: { line: formatLineRange(range) },
        queryParamsHandling: 'merge',
      });
    });
  }

  protected onFindRenames(): void {
    const path = this.store.selectedPath();
    if (path) void this.store.loadRenameCandidates(path);
  }

  /**
   * Continues the journey in a rename candidate: anchors at the last commit
   * that touched the candidate before the rename point, so history, blame
   * and the steppers all keep working in the predecessor's own timeline.
   */
  protected onCandidateSelect(candidate: RenameCandidate): void {
    const renames = this.store.selectedRenames();
    if (renames?.status !== 'ready') return;
    const { parentSha } = renames;
    void this.step(
      () => this.store.lastTouch(candidate.path, parentSha),
      (anchor) => {
        void this.router.navigate([], {
          relativeTo: this.route,
          queryParams: {
            as: this.nameThere(candidate.path),
            at: anchor?.sha ?? parentSha,
            view: this.viewPref(),
            blame: null,
            line: null,
            base: null,
          },
          queryParamsHandling: 'merge',
        });
      },
    );
  }

  /**
   * "Diff" on a rename candidate: compare the file at its creation (the oldest
   * commit of its recorded history) against the chosen predecessor, by setting
   * the `base` query param. The candidate lives at the creating commit's first
   * parent, so it becomes the diff's old side.
   */
  protected onCandidateDiff(candidate: RenameCandidate): void {
    const renames = this.store.selectedRenames();
    if (renames?.status !== 'ready') return;
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: {
        as: this.nameThere(this.store.selectedPath()),
        at: renames.endCommit.sha,
        view: 'diff',
        base: candidate.path,
        blame: null,
        line: null,
      },
      queryParamsHandling: 'merge',
    });
  }

  /** Drops the predecessor comparison, back to the commit's own changes. */
  protected onComparisonClear(): void {
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { base: null },
      queryParamsHandling: 'merge',
    });
  }

  /**
   * A hunk-origin candidate was picked: open that file as it was just
   * before the introducing commit, scrolled to the matched line. Anchored
   * at the candidate's own last touch (like rename candidates) so history,
   * blame and the steppers keep working in the source file's timeline.
   */
  protected onOriginSelect(candidate: HunkOriginCandidate): void {
    // Highlight the whole block at the match, sized from the traced range.
    const origin = this.store.lineTrace()?.origin;
    const span = origin ? origin.range.end - origin.range.start : 0;
    const range: LineRange = { start: candidate.line, end: candidate.line + span };
    void this.step(
      () => this.store.lastTouch(candidate.path, candidate.parentSha),
      (anchor) => {
        void this.router.navigate([], {
          relativeTo: this.route,
          queryParams: {
            path: candidate.path,
            as: null,
            at: anchor?.sha ?? candidate.parentSha,
            view: 'file',
            line: formatLineRange(range),
            base: null,
          },
          queryParamsHandling: 'merge',
        });
      },
    );
  }

  /**
   * "Diff" on a hunk-origin candidate: compare the introduced block against
   * the source it may have moved from. Mirrors the rename-candidate Diff — the
   * traced file at the introducing commit stays the head side and the candidate
   * at that commit's parent becomes the old side (set via `base`), so the lines
   * the two share line up as context while everything else reads as +/−. The
   * introduced range is highlighted on the new side. The trace and its origin
   * list survive (it has been at that path), so other candidates stay one click
   * away.
   */
  protected onOriginDiff(candidate: HunkOriginCandidate): void {
    const trace = this.store.lineTrace();
    if (trace?.status !== 'ready' || !trace.origin) return;
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: {
        as: this.nameThere(trace.origin.path),
        at: trace.origin.sha,
        view: 'diff',
        base: candidate.path,
        line: formatLineRange(trace.origin.range),
        blame: null,
      },
      queryParamsHandling: 'merge',
    });
  }

  /**
   * Switches the content pane between file and changes mode (URL-driven)
   * and remembers the choice for future commit views.
   */
  protected setDiffMode(enabled: boolean): void {
    if (!this.store.viewAt()) return; // no commit selected — nothing to switch
    const mode = enabled ? 'diff' : 'file';
    this.viewPref.set(mode);
    persistViewMode(mode);
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { view: mode },
      queryParamsHandling: 'merge',
    });
  }

  /**
   * Takes a step that has to look something up first. The reader stays where they
   * are until that is there, and learns why when it cannot be had. A late answer
   * must not take them away from where they have gone meanwhile, or from where
   * their next step leads, and `lookUp` can ask whether it is still `wanted`.
   */
  private async step<T>(
    lookUp: (wanted: () => boolean) => Promise<T>,
    take: (found: T) => void,
  ): Promise<void> {
    const step: OpenStep = { again: () => void this.step(lookUp, take) };
    this.openStep.set(step);
    let found: T;
    try {
      found = await lookUp(() => this.openStep() === step);
    } catch (reason) {
      const error = toRepoProviderError(reason);
      if (this.openStep() === step) this.openStep.set({ ...step, error });
      return;
    }
    if (this.openStep() !== step) return;
    this.openStep.set(null);
    take(found);
  }

  /** Puts the full id into the link, or gives up the one that stands for no commit. */
  private lookUpAt(at: string): void {
    const inVain = this.openStep();
    const lookUp = async (): Promise<{ sha?: string; unknown?: string }> => {
      try {
        return { sha: await this.store.fullSha(at) };
      } catch (reason) {
        const error = toRepoProviderError(reason);
        if (this.canRecover(error)) throw error;
        return { unknown: error.message };
      }
    };
    void this.step(lookUp, ({ sha, unknown }) => {
      if (unknown !== undefined) return this.atUnknown.set(unknown);
      if (sha === at) return this.openStep.set(inVain); // for another reason, which stands
      void this.router.navigate([], {
        relativeTo: this.route,
        queryParams: { at: sha },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      });
    });
  }

  /** Whether it can help to ask again: not for what does not exist. */
  protected canRecover({ kind }: { kind: RepoErrorKind }): boolean {
    return kind !== 'not-found' && kind !== 'invalid-ref';
  }

  /** Steps to the next-older commit, loading history pages on demand. */
  protected stepOlder(): void {
    const path = this.store.selectedPath();
    if (!path || this.olderDisabled()) return;
    const at = this.store.viewAt();
    void this.step(
      () => this.store.olderCommit(path, at),
      (older) => (older ? this.goToCommit(older.sha) : this.atFirst.set(true)),
    );
  }

  /** Steps to the next-newer commit, ending at the tip. */
  protected stepNewer(): void {
    const path = this.store.selectedPath();
    const at = this.store.viewAt();
    if (!path || !at) return;
    const isListed = (name: string | undefined): boolean =>
      this.store.files().some((file) => file.path === name);
    void this.step(
      async (wanted) => {
        const newer = await this.store.newerCommit(path, at, wanted);
        if (newer.sha === null && !isListed(newer.path) && isListed(this.path())) {
          // Lost under a former name: to go to the current version would leave others out.
          const message = `No later version is known under the name "${newer.path}".`;
          throw new RepoProviderError(message, 'not-found');
        }
        return newer;
      },
      ({ sha, path: name, base }) => {
        // The address may name another file, or one that is gone: this is what became of it.
        if (sha === null) this.onFileSelect(name);
        else this.goToCommit(sha, { path: name, base });
      },
    );
  }

  /**
   * Re-grants read permission to a persisted local folder (user gesture) and
   * reads it afresh. The URL brings back the file, commit and view.
   */
  protected async reconnectLocal(): Promise<void> {
    const name = this.repo();
    const ok = await this.localRepos.reconnect(name).catch(() => false);
    const canAskAgain = ok || (await this.localRepos.preload(name));
    // The permission prompt leaves time to move on to another repository.
    const shown = this.store.slug();
    if (shown?.provider !== 'local' || shown.repo !== name) return;
    if (ok) this.store.retry();
    else if (!canAskAgain) void this.router.navigate(['/']);
  }

  /** Shows what was loaded before the failure, under the address that names it. */
  protected exploreAnyway(): void {
    this.store.exploreAnyway();
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { ref: this.store.requestedRef() },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  protected toggleHistory(): void {
    this.historyOpen.update((open) => !open);
    writeStorage(HISTORY_OPEN_KEY, this.historyOpen() ? '1' : '0');
  }

  protected toggleOwners(): void {
    this.ownersOpen.update((open) => !open);
    writeStorage(OWNERS_OPEN_KEY, this.ownersOpen() ? '1' : '0');
  }

  /** Blames the selected file's folder (capped) and aggregates its authorship. */
  protected onScanFolder(): void {
    void this.store.computeFolderOwnership(this.selectedFolder());
  }

  /** Blames every file under the folder, no cap — the "load all" option. */
  protected onScanAllFolder(): void {
    void this.store.computeFolderOwnership(this.selectedFolder(), { all: true });
  }

  /** Hides or restores the file tree (the resized width is preserved). */
  protected toggleTree(): void {
    this.treeCollapsed.update((collapsed) => !collapsed);
    persistTreeCollapsed(this.treeCollapsed());
  }

  protected toggleBlame(): void {
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { blame: this.blameOn() ? '0' : null },
      queryParamsHandling: 'merge',
    });
  }

  /** Loads the blame on screen, as far as it is not there, and for as long as it is shown. */
  private loadBlames(): void {
    for (const { path, sha } of this.versionsToBlame()) {
      const isShown = (): boolean =>
        this.versionsToBlame().some((shown) => shown.path === path && shown.sha === sha);
      void this.store.loadBlame(path, sha, isShown);
    }
  }

  /** Has the blame on screen go further back in the history of `path`. */
  protected onBlameOlder(path: string): void {
    for (const shown of this.versionsToBlame()) {
      if (shown.path === path) this.store.blameFurther(path, shown.sha);
    }
    this.loadBlames();
  }

  /** Lists the next commits, or all of them. The blame on screen goes on with them. */
  protected onLoadOlder(all: boolean): void {
    if (this.openStep()?.error) this.openStep.set(null); // the panel has the news from now on
    const blamed = this.versionsToBlame().length > 0;
    void (all ? this.store.loadAllHistory(blamed) : this.store.loadMoreHistory(blamed));
  }

  /** Loads whatever of a file has failed: its content, its history, its blame. */
  protected onFileRetry(path: string): void {
    const at = this.store.viewAt();
    void this.store.openFile(path, at, this.path());
    void this.store.loadHistory(path, at);
    this.loadBlames();
  }

  /** Loads whatever of the changes has failed: the versions, the history, the blame. */
  protected onDiffRetry(): void {
    this.store.retryDiff();
    this.loadBlames();
  }

  protected abbrev(sha: string): string {
    return shortSha(sha);
  }

  protected when(iso: string): string {
    return relativeTime(iso);
  }

  protected onDragStart(event: PointerEvent): void {
    event.preventDefault();
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    this.dragOrigin = { x: event.clientX, width: this.treeWidth() };
    this.dragging.set(true);
  }

  protected onDragMove(event: PointerEvent): void {
    if (!this.dragOrigin) return;
    const width = this.dragOrigin.width + event.clientX - this.dragOrigin.x;
    this.treeWidth.set(Math.min(TREE_WIDTH_MAX, Math.max(TREE_WIDTH_MIN, width)));
  }

  protected onDragEnd(): void {
    if (!this.dragOrigin) return;
    this.dragOrigin = null;
    this.dragging.set(false);
    persistTreeWidth(this.treeWidth());
  }

  protected resetTreeWidth(): void {
    this.treeWidth.set(TREE_WIDTH_DEFAULT);
    persistTreeWidth(TREE_WIDTH_DEFAULT);
  }
}

/** Whether the keydown target is a text field, so shortcuts shouldn't fire. */
function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  const tag = el?.tagName?.toLowerCase();
  return (
    tag === 'input' || tag === 'textarea' || tag === 'select' || el?.isContentEditable === true
  );
}

function restoreTreeWidth(): number {
  const stored = Number(readStorage(TREE_WIDTH_KEY));
  if (Number.isFinite(stored) && stored >= TREE_WIDTH_MIN && stored <= TREE_WIDTH_MAX) {
    return stored;
  }
  return TREE_WIDTH_DEFAULT;
}

function persistTreeWidth(width: number): void {
  writeStorage(TREE_WIDTH_KEY, String(width));
}

function restoreViewMode(): 'file' | 'diff' {
  const stored = readStorage(VIEW_MODE_KEY);
  if (stored === 'file' || stored === 'diff') return stored;
  return 'diff';
}

function persistViewMode(mode: 'file' | 'diff'): void {
  writeStorage(VIEW_MODE_KEY, mode);
}

function restoreHistoryOpen(): boolean {
  return readStorage(HISTORY_OPEN_KEY) === '1';
}

function restoreTreeCollapsed(): boolean {
  return readStorage(TREE_COLLAPSED_KEY) === '1';
}

function persistTreeCollapsed(collapsed: boolean): void {
  writeStorage(TREE_COLLAPSED_KEY, collapsed ? '1' : '0');
}

function restoreOwnersOpen(): boolean {
  return readStorage(OWNERS_OPEN_KEY) === '1';
}
