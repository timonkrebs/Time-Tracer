import { Page } from '@playwright/test';

import { Repository } from './repository';

const API = 'https://api.github.com/repos/acme/recipes';

/** Stands in for GitHub: answers what the app asks about `acme/recipes` from a folder. */
export async function serveAsGitHub(page: Page, repository: Repository): Promise<void> {
  const answer = (address: string, json: (url: URL) => unknown): Promise<unknown> =>
    page.route(address, (route) => route.fulfill({ json: json(new URL(route.request().url())) }));
  /** The part of an address behind `folder`. */
  const after = (folder: string, { pathname }: URL): string =>
    decodeURIComponent(pathname.slice(new URL(`${API}/${folder}/`).pathname.length));
  const person = ([name, email, date]: string[]): object => ({ name, email, date });
  const file = (object: string): object => ({
    type: 'file',
    sha: repository.git('rev-parse', object).trim(),
    size: Number(repository.git('cat-file', '-s', object)),
    encoding: 'base64',
    content: Buffer.from(repository.git('cat-file', 'blob', object)).toString('base64'),
  });

  await answer(API, () => ({
    name: 'recipes',
    full_name: 'acme/recipes',
    owner: { login: 'acme' },
    default_branch: 'main',
    html_url: 'https://github.com/acme/recipes',
  }));
  await answer(`${API}/git/trees/heads%2Fmain?recursive=1`, () => ({
    sha: repository.git('rev-parse', 'main').trim(),
    truncated: false,
    tree: repository
      .git('ls-tree', '-r', '-t', 'main')
      .trim()
      .split('\n')
      .map((line) => /^\d+ (\w+) (\w+)\t(.*)$/.exec(line)!)
      .map(([, type, sha, path]) => ({ type, sha, path })),
  }));
  await answer(`${API}/git/blobs/*`, (url) => file(after('git/blobs', url)));
  await answer(`${API}/contents/**`, (url) =>
    file(`${url.searchParams.get('ref')}:${after('contents', url)}`),
  );
  await answer(`${API}/commits?*`, ({ searchParams: asked }) => {
    const count = Number(asked.get('per_page'));
    const skipped = (Number(asked.get('page') ?? 1) - 1) * count;
    const format = '--format=%H%x00%P%x00%s%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI';
    const range = [`--max-count=${count}`, `--skip=${skipped}`, asked.get('sha')!];
    return repository
      .git('log', format, ...range, '--', asked.get('path')!)
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\0'))
      .map(([sha, parents, message, ...people]) => ({
        sha,
        commit: { message, author: person(people), committer: person(people.slice(3)) },
        parents: parents
          .split(' ')
          .filter(Boolean)
          .map((parent) => ({ sha: parent })),
      }));
  });
  await answer(`${API}/commits/*`, (url) => {
    const sha = after('commits', url);
    const changes = repository.git('show', '--format=', '--name-status', '--find-renames', sha);
    const status = { A: 'added', D: 'removed', M: 'modified', R: 'renamed' };
    return {
      sha,
      files: changes
        .trim()
        .split('\n')
        .map((line) => line.split('\t'))
        .map(([letter, ...paths]) => ({
          filename: paths.pop(),
          status: status[letter[0] as keyof typeof status],
          previous_filename: paths.pop(),
        })),
    };
  });
}
