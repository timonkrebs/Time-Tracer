import { InjectionToken, Injectable, inject } from '@angular/core';

import {
  CommitFileChange,
  CommitInfo,
  FullCommit,
  ParsedRepoUrl,
  RefResolution,
  RepoBranchList,
  RepoFile,
  RepoMetadata,
  RepoSlug,
  RepoTagList,
  RepoTree,
  TreeEntry,
} from '../models';

/** Web links a provider can construct for a repo/ref/path (outbound UI links). */
export interface RepoWebLinks {
  readonly repoUrl: string;
  readonly fileUrl?: string;
  readonly rawFileUrl?: string;
}

/**
 * A git hosting provider the app can read public repositories from.
 *
 * All methods use unauthenticated APIs; errors are surfaced as
 * {@link RepoProviderError} so the UI can react per failure kind.
 */
export interface GitProvider {
  readonly id: string;
  readonly label: string;

  /** Whether this provider recognises the given user input. */
  canHandle(input: string): boolean;

  /** Parses user input into owner/repo (+ optional ref/path), or null. */
  parseUrl(input: string): ParsedRepoUrl | null;

  /**
   * Parses a repo reference on a self-hosted / custom instance at `host`
   * (GitHub Enterprise, self-hosted GitLab, Bitbucket Server). Accepts a full
   * URL on the host or a bare repo path; the result carries the host. Only
   * implemented by providers that support custom hosts.
   */
  parseHostedUrl?(input: string, host: string): ParsedRepoUrl | null;

  /**
   * Splits the combined `<ref>/<path>` tail of a tree/blob URL by matching it
   * against the repository's actual branches and tags, so refs containing `/`
   * (e.g. `feature/foo`) resolve correctly. Resolves to null when nothing
   * matches, in which case callers keep their existing first-segment split;
   * rejects when the refs could not be read.
   */
  resolveRefPath?(slug: RepoSlug, refAndPath: string): Promise<RefResolution | null>;

  /**
   * What `slug` is read from, where that can change under the same name: a local
   * folder that was picked or connected again. The object is only an identity —
   * a different one means that whatever was loaded before is out of date. Null
   * while nothing is connected.
   */
  sourceOf?(slug: RepoSlug): object | null;

  getMetadata(slug: RepoSlug): Promise<RepoMetadata>;

  /**
   * The repository's branch names — the choices of the viewer's branch
   * selector. Capped on providers whose APIs page (the cap is generous);
   * `truncated` says when the repository holds more.
   */
  listBranches(slug: RepoSlug): Promise<RepoBranchList>;

  /**
   * The repository's tags with the commits they point at (annotated tags
   * dereferenced to their target commit) — the Branch Explorer's tag chips.
   * Newest-leaning order and capped where the API pages, `truncated` says
   * when more exist. Optional capability, like {@link resolveRefPath}.
   */
  listTags?(slug: RepoSlug): Promise<RepoTagList>;

  /** Full recursive tree at `ref` (branch, tag or commit sha). */
  getTree(slug: RepoSlug, ref: string): Promise<RepoTree>;

  /** Content of one entry of the tree at `ref`; implementations apply a size guard. */
  getFile(slug: RepoSlug, entry: TreeEntry, ref: string): Promise<RepoFile>;

  /**
   * Content of `path` as it was at `ref` (typically a historical commit sha).
   * Rejects with kind `not-found` when the path does not exist at that ref —
   * e.g. before the file was added or after the commit that deleted it — and
   * with any other kind when it could not be read. (Only when a host hides the
   * whole repository is it `not-found`, too; `RepoStore` checks for that.)
   */
  getFileAtRef(slug: RepoSlug, path: string, ref: string): Promise<RepoFile>;

  /**
   * Whether {@link getFileAtRef} says which commit made the version ({@link RepoFile.maker}),
   * that is what {@link lastChange} would say. Where it does not, that takes a listing.
   */
  readonly namesMaker?: boolean;

  /**
   * Commits reachable from `ref`, newest first, optionally limited to those that have changed
   * `path`: a host simplifies that listing (see {@link lastChange}).
   */
  listCommits(
    slug: RepoSlug,
    options?: { ref?: string; path?: string; perPage?: number; page?: number },
  ): Promise<CommitInfo[]>;

  /**
   * The commit that made the version `path` has at `ref`, found the way `git
   * blame` finds it: a merge that has the version from a parent leaves the
   * question to the first such parent. Implemented by providers whose
   * {@link listCommits} names what every branch did to a path. The others
   * simplify a path's history like `git log -- <path>` does, so that the first
   * commit they list from `ref` is the answer.
   */
  lastChange?(slug: RepoSlug, path: string, ref: string): Promise<CommitInfo | null>;

  /**
   * The path that the file at `path` in the commit `sha` had at `parent`, if the commit has
   * renamed or moved it since. Looked for the way `git blame` does: among all files that the
   * commit has not got any more, the one with the same content, else the most similar one if
   * at least half of it is the same. Implemented by providers that can compare a commit with
   * all files of each of its parents; the others leave it to {@link getCommitFiles}.
   */
  previousPath?(slug: RepoSlug, path: string, sha: string, parent: string): Promise<string | null>;

  /**
   * A single commit, with its parents, by a sha that may be shortened where the host
   * knows such ones.
   */
  getCommit(slug: RepoSlug, sha: string): Promise<FullCommit>;

  /**
   * Optional bulk optimisation: precompute every path's commit history in one
   * pass, so a following burst of per-file {@link listCommits} calls is served
   * from cache. Implemented by providers backed by a full local object database
   * (the local folder reader), where asking per file would re-walk the whole
   * history each time. Networked providers omit it — they page over an API and
   * have nothing to precompute — so callers must treat it as best-effort.
   */
  primeHistories?(slug: RepoSlug, ref: string): Promise<void>;

  /**
   * Files touched by a commit, including provider-side rename detection
   * (`previousPath`): what is different from its `parent`, the first one if none is
   * given. Hosts leave out files of a very large commit, and most do not say so.
   */
  getCommitFiles(slug: RepoSlug, sha: string, parent?: string): Promise<CommitFileChange[]>;

  /** Outbound web links, or null when the provider has no web pendant. */
  webLinks(slug: RepoSlug, ref: string, path?: string): RepoWebLinks | null;
}

/** All registered git providers (multi token). */
export const GIT_PROVIDERS = new InjectionToken<readonly GitProvider[]>('GIT_PROVIDERS');

/** Looks up providers by id or by sniffing user input. */
@Injectable({ providedIn: 'root' })
export class ProviderRegistry {
  private readonly providers = inject(GIT_PROVIDERS);

  byId(id: string): GitProvider {
    const provider = this.providers.find((p) => p.id === id);
    if (!provider) throw new Error(`Unknown git provider: ${id}`);
    return provider;
  }

  /** First provider that recognises the input, or null. */
  forInput(input: string): GitProvider | null {
    return this.providers.find((p) => p.canHandle(input)) ?? null;
  }
}
