import { Injectable, inject } from '@angular/core';

import {
  CommitFileChange,
  CommitInfo,
  FullCommit,
  ParsedRepoUrl,
  RepoBranchList,
  RepoFile,
  RepoMetadata,
  RepoProviderError,
  RepoSlug,
  RepoTag,
  RepoTagList,
  RepoTree,
  TreeEntry,
  isCommitId,
} from '../../models';
import { base64ToBytes, bytesToUtf8, isProbablyBinary } from '../../util/decode';
import { AccessTokens } from '../access-tokens';
import { GitProvider, RepoWebLinks } from '../git-provider';
import { stripTrailingSlash } from '../url-util';
import { parseGitlabUrl } from './gitlab-url';

const PUBLIC_HOST = 'https://gitlab.com';

/** Files above this size are not fetched; the UI links to GitLab instead. */
const MAX_FILE_SIZE_BYTES = 2_000_000;

/** Tree pages are 100 entries; stop after this many pages and mark truncated. */
const MAX_TREE_PAGES = 50;

/** Branch pages are 100 entries; stop after this many pages and mark truncated. */
const MAX_BRANCH_PAGES = 10;

/** Tag pages are 100 entries; GitLab lists newest-updated first. */
const MAX_TAG_PAGES = 3;

interface GitlabProjectResponse {
  path: string;
  path_with_namespace: string;
  description: string | null;
  default_branch: string;
  web_url: string;
  star_count: number;
  forked_from_project?: unknown;
  namespace: { full_path: string };
}

interface GitlabTreeItem {
  id: string;
  name: string;
  type: 'tree' | 'blob' | 'commit';
  path: string;
}

interface GitlabFileResponse {
  blob_id: string;
  size: number;
  encoding: string;
  content: string;
  /** The same as the first commit of `git log <ref> -- <path>`. */
  last_commit_id: string;
}

interface GitlabCommitResponse {
  id: string;
  message: string;
  title: string;
  author_name: string;
  author_email: string | null;
  authored_date: string;
  web_url: string;
  parent_ids: string[];
}

interface GitlabDiffItem {
  old_path: string;
  new_path: string;
  new_file: boolean;
  renamed_file: boolean;
  deleted_file: boolean;
}

/**
 * Reads repositories through GitLab's REST API (v4). Projects are addressed
 * by their URL-encoded full path, which also covers nested groups. The same
 * implementation serves self-hosted GitLab instances: when the slug carries a
 * custom `host`, requests go to that host's `/api/v4` base. A stored personal
 * access token (sent as `PRIVATE-TOKEN`) raises rate limits and unlocks
 * private projects.
 */
@Injectable({ providedIn: 'root' })
export class GitlabProvider implements GitProvider {
  readonly id = 'gitlab';
  readonly label = 'GitLab';
  readonly namesMaker = true;

  private readonly tokens = inject(AccessTokens);

  canHandle(input: string): boolean {
    return this.parseUrl(input) !== null;
  }

  parseUrl(input: string): ParsedRepoUrl | null {
    return parseGitlabUrl(input);
  }

  /** Parses a repo reference on a self-hosted GitLab host. */
  parseHostedUrl(input: string, host: string): ParsedRepoUrl | null {
    return parseGitlabUrl(input, host);
  }

  async getMetadata(slug: RepoSlug): Promise<RepoMetadata> {
    const data = await this.request<GitlabProjectResponse>(slug, `/projects/${projectId(slug)}`, {
      notFound: 'Project not found — it may not exist or it may be private.',
    });
    return {
      owner: data.namespace.full_path,
      name: data.path,
      fullName: data.path_with_namespace,
      description: data.description,
      defaultBranch: data.default_branch,
      htmlUrl: data.web_url,
      starCount: data.star_count,
      isFork: data.forked_from_project !== undefined,
    };
  }

  async listBranches(slug: RepoSlug): Promise<RepoBranchList> {
    const names: string[] = [];
    for (let page = 1; ; page++) {
      const data = await this.request<{ name: string }[]>(
        slug,
        `/projects/${projectId(slug)}/repository/branches?per_page=100&page=${page}`,
        { notFound: 'Project not found — it may not exist or it may be private.' },
      );
      for (const branch of data) names.push(branch.name);
      if (data.length < 100) return { names, truncated: false };
      if (page >= MAX_BRANCH_PAGES) return { names, truncated: true };
    }
  }

  async listTags(slug: RepoSlug): Promise<RepoTagList> {
    const tags: RepoTag[] = [];
    for (let page = 1; ; page++) {
      const data = await this.request<{ name: string; commit: { id: string } }[]>(
        slug,
        `/projects/${projectId(slug)}/repository/tags?per_page=100&page=${page}`,
        { notFound: 'Project not found — it may not exist or it may be private.' },
      );
      for (const tag of data) tags.push({ name: tag.name, sha: tag.commit.id });
      if (data.length < 100) return { tags, truncated: false };
      if (page >= MAX_TAG_PAGES) return { tags, truncated: true };
    }
  }

  async getTree(slug: RepoSlug, ref: string): Promise<RepoTree> {
    const commit = isCommitId(ref) ? ref : await this.commitOf(slug, ref);
    const entries: TreeEntry[] = [];
    let truncated = false;
    for (let page = 1; ; page++) {
      const items = await this.request<GitlabTreeItem[]>(
        slug,
        `/projects/${projectId(slug)}/repository/tree?recursive=true&per_page=100&page=${page}&ref=${encodeURIComponent(commit ?? ref)}`,
        { notFound: `Ref "${ref}" was not found in this project.`, notFoundKind: 'invalid-ref' },
      );
      for (const item of items) {
        entries.push({
          path: item.path,
          name: item.name,
          kind: item.type === 'blob' ? 'file' : item.type === 'tree' ? 'dir' : 'submodule',
          sha: item.id,
        });
      }
      if (items.length < 100) break;
      if (page >= MAX_TREE_PAGES) {
        truncated = true;
        break;
      }
    }
    if (entries.length === 0) {
      // GitLab answers an empty repository with an empty tree, not an error.
      throw new RepoProviderError('This repository is empty.', 'empty-repo');
    }
    return { entries, truncated, commit };
  }

  /** The commit that a branch has come to. If there is none, the list of its files says why. */
  private async commitOf(slug: RepoSlug, ref: string): Promise<string | undefined> {
    try {
      return (await this.getCommit(slug, ref)).sha;
    } catch (error) {
      if ((error as RepoProviderError).kind === 'not-found') return undefined;
      throw error;
    }
  }

  getFile(slug: RepoSlug, { path }: TreeEntry, ref: string): Promise<RepoFile> {
    return this.getFileAtRef(slug, path, ref); // a blob alone does not say who made it
  }

  async getFileAtRef(slug: RepoSlug, path: string, ref: string): Promise<RepoFile> {
    const data = await this.request<GitlabFileResponse>(
      slug,
      `/projects/${projectId(slug)}/repository/files/${encodeURIComponent(path)}?ref=${encodeURIComponent(ref)}`,
      {
        notFound: `"${path}" does not exist at ${ref.slice(0, 7)} — it may have been added later or deleted by this commit.`,
      },
    );
    const facts = { path, sha: data.blob_id, size: data.size, maker: data.last_commit_id };
    if (data.size > MAX_FILE_SIZE_BYTES) return { kind: 'too-large', ...facts };
    if (data.encoding !== 'base64') {
      throw new RepoProviderError(`Unexpected encoding "${data.encoding}" for ${path}.`, 'unknown');
    }
    const bytes = base64ToBytes(data.content);
    if (isProbablyBinary(bytes)) return { kind: 'binary', ...facts };
    return { kind: 'text', ...facts, text: bytesToUtf8(bytes) };
  }

  async listCommits(
    slug: RepoSlug,
    options: { ref?: string; path?: string; perPage?: number; page?: number } = {},
  ): Promise<CommitInfo[]> {
    const params = new URLSearchParams();
    if (options.ref) params.set('ref_name', options.ref);
    if (options.path) {
      params.set('path', options.path);
      // It would go on under older names otherwise, and leave out all merges. Servers from
      // before 18.10 do not know the parameter: what they list is no line of ancestors.
      params.set('follow', 'false');
    }
    params.set('per_page', String(options.perPage ?? 30));
    if (options.page) params.set('page', String(options.page));

    const data = await this.request<GitlabCommitResponse[]>(
      slug,
      `/projects/${projectId(slug)}/repository/commits?${params}`,
      { notFound: 'No commit history found for this ref or path.' },
    );
    return data.map(mapCommit);
  }

  async getCommit(slug: RepoSlug, sha: string): Promise<FullCommit> {
    const data = await this.request<GitlabCommitResponse>(
      slug,
      `/projects/${projectId(slug)}/repository/commits/${encodeURIComponent(sha)}`,
      { notFound: `Commit ${sha.slice(0, 7)} was not found in this project.` },
    );
    return mapCommit(data);
  }

  async getCommitFiles(slug: RepoSlug, sha: string, parent?: string): Promise<CommitFileChange[]> {
    const repository = `/projects/${projectId(slug)}/repository`;
    const commit = encodeURIComponent(sha);
    const messages = { notFound: `Commit ${sha.slice(0, 7)} was not found in this project.` };
    const compared = async (from: string): Promise<GitlabDiffItem[]> => {
      const url = `${repository}/compare?from=${encodeURIComponent(from)}&to=${commit}&straight=true`;
      return (await this.request<{ diffs: GitlabDiffItem[] }>(slug, url, messages)).diffs;
    };
    const listed = async (): Promise<GitlabDiffItem[]> => {
      const items: GitlabDiffItem[] = [];
      for (let page = 1; ; page++) {
        const url = `${repository}/commits/${commit}/diff?per_page=100&page=${page}`;
        const batch = await this.request<GitlabDiffItem[]>(slug, url, messages);
        items.push(...batch);
        if (batch.length < 100) return items;
        if (page > 1) continue;
        // Of a large commit there are many pages, and still they leave files out. A comparison
        // has up to 3,000 in one answer, but there is none for the first commit of all, and some
        // take the host too long. When it only limits requests, that is no reason for the pages.
        const more = await compared(`${sha}^`).catch((error: RepoProviderError) => {
          if (error.kind === 'rate-limited') throw error;
          return [];
        });
        if (more.length >= items.length) return more;
      }
    };
    const items = await (parent ? compared(parent) : listed());
    return items.map((item) => ({
      path: item.new_path,
      status: item.new_file
        ? 'added'
        : item.deleted_file
          ? 'removed'
          : item.renamed_file
            ? 'renamed'
            : 'modified',
      ...(item.renamed_file && item.old_path !== item.new_path
        ? { previousPath: item.old_path }
        : {}),
    }));
  }

  webLinks(slug: RepoSlug, ref: string, path?: string): RepoWebLinks {
    const webBase = slug.host ? stripTrailingSlash(slug.host) : PUBLIC_HOST;
    const repoUrl = `${webBase}/${slug.owner}/${slug.repo}`;
    if (!path) return { repoUrl };
    const encodedPath = path.split('/').map(encodeURIComponent).join('/');
    const encodedRef = encodeURIComponent(ref);
    return {
      repoUrl,
      fileUrl: `${repoUrl}/-/blob/${encodedRef}/${encodedPath}`,
      rawFileUrl: `${repoUrl}/-/raw/${encodedRef}/${encodedPath}`,
    };
  }

  private async request<T>(
    slug: RepoSlug,
    apiPath: string,
    messages: { notFound: string; notFoundKind?: 'not-found' | 'invalid-ref' },
  ): Promise<T> {
    const token = this.tokens.tokenForSlug(slug);
    const init: RequestInit = token ? { headers: { 'PRIVATE-TOKEN': token } } : {};

    let response: Response;
    try {
      response = await fetch(`${apiBase(slug)}${apiPath}`, init);
    } catch {
      throw new RepoProviderError(
        'Could not reach the GitLab API — check your connection and try again.',
        'network',
      );
    }

    if (response.ok) {
      return (await response.json()) as T;
    }
    if (response.status === 401 || response.status === 403) {
      throw new RepoProviderError(
        token
          ? 'GitLab rejected the access token — check it on the start page, or clear it to browse anonymously.'
          : 'GitLab requires authentication for this project — add a personal access token on the start page.',
        'unauthorized',
      );
    }
    if (response.status === 429) {
      throw new RepoProviderError(
        token
          ? 'GitLab is rate-limiting requests — wait a bit and try again.'
          : 'GitLab is rate-limiting unauthenticated requests — wait a bit and try again, or add a personal access token (start page).',
        'rate-limited',
      );
    }
    if (response.status === 404) {
      throw new RepoProviderError(messages.notFound, messages.notFoundKind ?? 'not-found');
    }
    throw new RepoProviderError(
      `GitLab API request failed with status ${response.status}.`,
      'unknown',
    );
  }
}

/** REST base for a slug: gitlab.com, or a self-hosted instance's `/api/v4`. */
function apiBase(slug: RepoSlug): string {
  return `${slug.host ? stripTrailingSlash(slug.host) : PUBLIC_HOST}/api/v4`;
}

function projectId(slug: RepoSlug): string {
  return encodeURIComponent(`${slug.owner}/${slug.repo}`);
}

function mapCommit(item: GitlabCommitResponse): FullCommit {
  return {
    sha: item.id,
    message: item.message,
    summary: item.title || item.message.split('\n', 1)[0],
    authorName: item.author_name,
    authorEmail: item.author_email ?? null,
    authoredAt: item.authored_date,
    htmlUrl: item.web_url,
    parentShas: item.parent_ids,
  };
}
