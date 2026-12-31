import { rmSync } from 'node:fs';

import { Page, test as base, expect } from '@playwright/test';

import { Repository, recipes } from './repository';

export { expect };

export const test = base.extend<object, { repository: Repository }>({
  repository: [
    async ({}, use) => {
      const repository = recipes();
      await use(repository);
      rmSync(repository.folder, { recursive: true });
    },
    { scope: 'worker' },
  ],

  page: async ({ page, context }, use) => {
    // No test depends on the network. What it needs from there, it has to answer itself.
    await context.route(
      ({ hostname }) => hostname !== 'localhost',
      (route) => route.abort(),
    );
    // Nor does any leave an error behind, even if the page looks right.
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      const isAboutFile = message.text().startsWith('Failed to load resource');
      if (message.type() === 'error' && !isAboutFile) errors.push(message.text());
    });
    await use(page);
    expect(errors, 'errors on the page').toEqual([]);
  },
});

/** Opens a repository from the start page, as a local folder. */
export async function openFolder(page: Page, repository: Repository): Promise<void> {
  // The dialog for picking a folder belongs to the system, where a test cannot click. So the
  // browser gets a copy of the repository in its own storage, and the "dialog" picks that.
  await page.addInitScript(() => {
    const showDirectoryPicker = async (): Promise<FileSystemDirectoryHandle> =>
      (await navigator.storage.getDirectory()).getDirectoryHandle('recipes');
    Object.assign(window, { showDirectoryPicker });
  });
  await page.goto('/');
  await page.evaluate(async (files) => {
    for (const { path, base64 } of files) {
      const parents = ['recipes', ...path.split('/')];
      const name = parents.pop()!;
      let folder = await navigator.storage.getDirectory();
      for (const parent of parents) {
        folder = await folder.getDirectoryHandle(parent, { create: true });
      }
      const file = await (await folder.getFileHandle(name, { create: true })).createWritable();
      await file.write(Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)));
      await file.close();
    }
  }, repository.gitFiles());

  await page.getByRole('button', { name: 'Open a local repository folder' }).click();
  await expect(page).toHaveURL('/local/recipes');
}

export async function openFile(page: Page, name: string): Promise<void> {
  await page.locator('app-file-tree').getByRole('button', { name }).click();
}

/** Waits until the file on the page credits every line to the commit that git blame names. */
export async function expectBlameOf(
  page: Page,
  repository: Repository,
  path: string,
  ref = 'HEAD',
): Promise<void> {
  const shown = (): Promise<string[]> =>
    page.getByRole('button', { name: /^Select line/ }).evaluateAll((buttons) =>
      buttons.map((button) => {
        const [blame, , text] = button.parentElement!.parentElement!.children;
        const title = blame.querySelector('button')?.title ?? '';
        return `${/^[0-9a-f]{7}(?= · )/m.exec(title)?.[0]} ${text.textContent}`;
      }),
    );
  await expect
    .poll(shown)
    .toEqual(repository.blame(path, ref).map(({ sha, text }) => `${sha.slice(0, 7)} ${text}`));
}
