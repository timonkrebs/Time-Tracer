/**
 * Domain models for Time Tracer.
 *
 * Everything is keyed by {@link RepoSlug} (which repository) plus a git ref
 * (which point in time).
 */

/** Identifies a repository on a specific git hosting provider. */
export interface RepoSlug {
  /** Provider id, e.g. `github`. */
  readonly provider: string;
  readonly owner: string;
  readonly repo: string;
  /**
   * Base origin of a self-hosted / custom instance (GitHub Enterprise,
   * self-hosted GitLab, Bitbucket Server), e.g. `https://git.example.com`.
   * Absent for the public hosts (github.com, gitlab.com, bitbucket.org,
   * Azure DevOps), where the provider uses its built-in API base.
   */
  readonly host?: string;
}

/** Result of parsing user input (URL, `owner/repo` shorthand, …). */
export interface ParsedRepoUrl {
  readonly owner: string;
  readonly repo: string;
  /** Branch, tag or commit sha if the input pointed at one. */
  readonly ref?: string;
  /** File or directory path if the input pointed at one. */
  readonly path?: string;
  /** Custom instance origin, when parsed from a self-hosted URL. */
  readonly host?: string;
}

/** A `<ref>/<path>` split confirmed against the provider's actual refs. */
export interface RefResolution {
  readonly ref: string;
  /** Remaining path after the ref; absent when the ref consumed everything. */
  readonly path?: string;
}

/** Repository metadata as reported by the provider. */
export interface RepoMetadata {
  readonly owner: string;
  readonly name: string;
  /** `owner/name` */
  readonly fullName: string;
  readonly description: string | null;
  readonly defaultBranch: string;
  /** Web URL of the repository (for outbound links). */
  readonly htmlUrl: string;
  readonly starCount: number;
  readonly isFork: boolean;
}

/** The repository's branch names, for the viewer's branch selector. */
export interface RepoBranchList {
  /** Branch names (no `refs/heads/` prefix), in provider order. */
  readonly names: readonly string[];
  /** True when the repository has more branches than the listing cap. */
  readonly truncated: boolean;
}

/** A tag and the commit it points at (annotated tags dereferenced). */
export interface RepoTag {
  readonly name: string;
  /** Sha of the tagged commit. */
  readonly sha: string;
}

/** The repository's tags, for the Branch Explorer's tag chips. */
export interface RepoTagList {
  readonly tags: readonly RepoTag[];
  /** True when the repository holds more tags than the listing cap. */
  readonly truncated: boolean;
}

export type TreeEntryKind = 'file' | 'dir' | 'submodule';

/** One flat entry of a repository tree at a given ref. */
export interface TreeEntry {
  /** Full path from the repository root, e.g. `src/app/main.ts`. */
  readonly path: string;
  /** Last path segment. */
  readonly name: string;
  readonly kind: TreeEntryKind;
  /** Object sha (blob sha for files). */
  readonly sha: string;
  /** Size in bytes; only present for files. */
  readonly size?: number;
}

/** Nested tree node derived from the flat entries; `children` only for dirs. */
export interface TreeNode extends TreeEntry {
  readonly children?: readonly TreeNode[];
}

/** A repository tree snapshot at one ref. */
export interface RepoTree {
  readonly entries: readonly TreeEntry[];
  /** True when the provider could not return the complete tree. */
  readonly truncated: boolean;
  /** The commit that it belongs to, if the host names it. */
  readonly commit?: string;
}

/** Decoded content of a single file. */
export type RepoFile = {
  readonly path: string;
  readonly sha: string;
  readonly size: number;
  /** The commit that made this version, if the host says so (see `GitProvider.namesMaker`). */
  readonly maker?: string;
} & (
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'binary' }
  /** Files above the provider's/our size guard are not fetched. */
  | { readonly kind: 'too-large' }
);

/** A single commit. */
export interface CommitInfo {
  readonly sha: string;
  readonly message: string;
  /** First line of the message. */
  readonly summary: string;
  readonly authorName: string;
  readonly authorEmail: string | null;
  /** ISO 8601 author date. */
  readonly authoredAt: string;
  readonly htmlUrl: string;
  /**
   * The commits it was made from: none for a first commit, several for a merge. Null when
   * the host has not said, as Azure DevOps does wherever it lists commits.
   */
  readonly parentShas: readonly string[] | null;
}

/** A commit whose parents are known. */
export interface FullCommit extends CommitInfo {
  readonly parentShas: readonly string[];
}

export function isFull(commit: CommitInfo): commit is FullCommit {
  return commit.parentShas !== null;
}

/** Whether a ref is the whole id of a commit, and no branch or tag. */
export function isCommitId(ref: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(ref);
}

/** One file touched by a commit, as reported by the provider. */
export interface CommitFileChange {
  readonly path: string;
  /** `added` | `removed` | `modified` | `renamed` | `copied` | … */
  readonly status: string;
  /** Previous path for renames/copies, when the provider detected one. */
  readonly previousPath?: string;
  /** Lines added, when the provider reports per-file stats. */
  readonly additions?: number;
  /** Lines removed, when the provider reports per-file stats. */
  readonly deletions?: number;
}

/** Categorised provider failures so the UI can react specifically. */
export type RepoErrorKind =
  /**
   * The thing asked for does not exist — and nothing else: history walks read
   * it as "the file was not there yet". A failure that may hide an existing
   * thing (a refused login, an unreadable folder) needs another kind.
   */
  | 'not-found'
  /** The host refused access: no token, or one that is invalid or expired. */
  | 'unauthorized'
  /**
   * A local folder that cannot be read: its permission did not survive a reload
   * or was withdrawn, it was moved, or its drive is not connected.
   */
  | 'disconnected'
  | 'rate-limited'
  | 'invalid-ref'
  | 'empty-repo'
  | 'network'
  | 'unknown';

export class RepoProviderError extends Error {
  constructor(
    message: string,
    readonly kind: RepoErrorKind,
    /** When a rate limit resets, if the provider told us. */
    readonly rateLimitResetAt?: Date,
  ) {
    super(message);
    this.name = 'RepoProviderError';
  }
}

/** Narrows unknown errors to a RepoProviderError, wrapping if necessary. */
export function toRepoProviderError(error: unknown): RepoProviderError {
  if (error instanceof RepoProviderError) return error;
  if (error instanceof TypeError) {
    return new RepoProviderError('Network error — check your connection and try again.', 'network');
  }
  const message = error instanceof Error ? error.message : 'Something went wrong.';
  return new RepoProviderError(message, 'unknown');
}

/** Loading lifecycle of the repository currently shown in the viewer. */
export type RepoLoadPhase = 'idle' | 'metadata' | 'tree' | 'ready' | 'error';

/** Async state of one opened file, keyed by path in the store. */
export type FileState =
  | { readonly status: 'loading'; readonly path: string }
  | { readonly status: 'ready'; readonly path: string; readonly file: RepoFile }
  | {
      readonly status: 'error';
      readonly path: string;
      readonly message: string;
      /** Error category, so callers can react (e.g. not-found ⇒ file absent). */
      readonly kind: RepoErrorKind;
    };
