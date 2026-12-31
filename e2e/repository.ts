import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

/** A line of a file, and who git says it comes from. */
export interface BlamedLine {
  readonly sha: string;
  readonly author: string;
  /** `dd.mm.yyyy`, as the app shows it. */
  readonly day: string;
  readonly text: string;
}

/**
 * A repository made by git itself, which can then say what the app should show.
 * It is the same on every computer, whatever the clock and the settings of git.
 */
export class Repository {
  constructor(private readonly folder: string) {
    this.git('init', '--quiet', '--initial-branch=main');
  }

  commit(day: string, author: string, message: string, files: Record<string, string> = {}): void {
    for (const [path, text] of Object.entries(files)) {
      const file = join(this.folder, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
    this.git('add', '--all', '--force'); // whatever the user's own ignore file says
    this.run(['commit', '--quiet', '--message', message], {
      GIT_AUTHOR_NAME: author,
      GIT_AUTHOR_EMAIL: `${author.toLowerCase()}@example.com`,
      GIT_AUTHOR_DATE: `${day}T12:00:00Z`,
      // As after a rebase. The app should name the author, and the day they wrote it.
      GIT_COMMITTER_NAME: 'Dora',
      GIT_COMMITTER_EMAIL: 'dora@example.com',
      GIT_COMMITTER_DATE: '2025-02-01T12:00:00Z',
    });
  }

  git(...args: string[]): string {
    return this.run(args);
  }

  blame(path: string, ref = 'HEAD'): BlamedLine[] {
    // One line of the file after the other: its commit, facts about that, a tab, the text.
    return this.git('blame', '--line-porcelain', ref, '--', path)
      .split(/\n(?=[0-9a-f]{40} )/)
      .map((line) => ({
        sha: line.slice(0, 40),
        author: /^author (.*)$/m.exec(line)![1],
        day: new Date(Number(/^author-time (.*)$/m.exec(line)![1]) * 1000)
          .toISOString()
          .replace(/^(\d+)-(\d+)-(\d+)T.*/, '$3.$2.$1'),
        text: /^\t(.*)$/m.exec(line)![1],
      }));
  }

  /** What the browser gets to see of the folder: `.git`, without the files being worked on. */
  gitFiles(): { path: string; base64: string }[] {
    return readdirSync(join(this.folder, '.git'), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((file) => ({
        path: relative(this.folder, file).split(sep).join('/'),
        base64: readFileSync(file, 'base64'),
      }));
  }

  private run(args: string[], env: Record<string, string> = {}): string {
    // In a git hook, GIT_DIR and its like stand for the repository of this project.
    const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'));
    return execFileSync('git', args, {
      cwd: this.folder,
      encoding: 'utf8',
      env: {
        ...Object.fromEntries(inherited),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        // The formats that the app can read, should git one day take others by default.
        GIT_DEFAULT_HASH: 'sha1',
        GIT_DEFAULT_REF_FORMAT: 'files',
        ...env,
      },
    });
  }
}

/** A short history: lines by three authors from three years, a renamed file and a long one. */
export function recipes(folder: string): Repository {
  const repository = new Repository(folder);
  const bread = `# Bread

500 g flour
350 g water
10 g salt

Mix everything and let it rest for an hour.
Bake it for 45 minutes.
`;
  const withYeast = bread.replace('10 g salt', '10 g salt\n5 g yeast');
  const brown = withYeast.replace('45 minutes', '40 minutes at 230 °C, until it is brown');
  const bigger = brown.replace('500 g', '600 g').replace('350 g', '420 g');
  const oven = 'It takes ten minutes to heat up.\n';
  const shops = Array.from({ length: 3000 }, (_, index) => `Shop ${index + 1}\n`).join('');

  repository.commit('2023-03-06', 'Ada', 'Bake bread', {
    'bread.md': bread,
    'notes/oven.md': oven,
  });
  repository.commit('2023-09-11', 'Ben', 'Use yeast', { 'bread.md': withYeast });
  repository.commit('2024-02-05', 'Cleo', 'Bake it until it is brown', { 'bread.md': brown });
  repository.git('mv', 'notes/oven.md', 'notes/kitchen.md');
  repository.commit('2024-07-15', 'Ben', 'Take notes on the whole kitchen', {
    'notes/kitchen.md': `${oven}The fridge is too small.\n`,
  });
  repository.commit('2024-11-04', 'Cleo', 'List the shops', { 'notes/shops.txt': shops });
  // What is there by now goes into a pack, as in a clone. What comes later does not.
  repository.git('gc', '--quiet');
  repository.commit('2025-01-20', 'Ben', 'Bake a bigger one', { 'bread.md': bigger });
  return repository;
}
