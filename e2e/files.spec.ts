import { serveAsGitHub } from './github';
import { expect, expectBlameOf, openFile, openFolder, test } from './test';

test('credits the lines in a local folder like git blame', async ({ page, repository }) => {
  await openFolder(page, repository);
  await openFile(page, 'bread.md');
  await expectBlameOf(page, repository, 'bread.md');
  await openFile(page, 'notes');
  await openFile(page, 'kitchen.md');
  await expectBlameOf(page, repository, 'notes/kitchen.md');
});

test('credits the lines in a repository on GitHub like git blame', async ({ page, repository }) => {
  await serveAsGitHub(page, repository);
  await page.goto('/');
  await page.getByLabel('Repository URL').fill('https://github.com/acme/recipes');
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await openFile(page, 'bread.md');
  await expectBlameOf(page, repository, 'bread.md');
});

test('credits the lines of a renamed file like git blame, and leads to its old name', async ({
  page,
  repository,
}) => {
  await serveAsGitHub(page, repository);
  await page.goto('/r/acme/recipes?path=notes/kitchen.md');
  await expectBlameOf(page, repository, 'notes/kitchen.md');

  await page.getByRole('button', { name: '06.03.2023 Ada' }).click();
  await expect(page.getByText('Viewing at')).toContainText('Bake bread');
  await expect(page.locator('app-diff-view')).toContainText('notes/oven.md');
  await expect(page.locator('app-diff-view')).toContainText('It takes ten minutes to heat up.');

  // The link still knows the present name.
  await page.reload();
  await page.getByRole('button', { name: 'Back to main' }).click();
  await expectBlameOf(page, repository, 'notes/kitchen.md');
});

test('steps back and forth through the versions of a file', async ({ page, repository }) => {
  const older = page.getByRole('button', { name: '← Older' });
  const newer = page.getByRole('button', { name: 'Newer →' });
  const viewed = page.getByText('Viewing at');
  const changes = page.locator('app-diff-view');
  await openFolder(page, repository);
  await openFile(page, 'bread.md');

  for (const [message, counts] of [
    ['Bake a bigger one', '+2−2'],
    ['Bake it until it is brown', '+1−1'],
    ['Use yeast', '+1−0'],
    ['Bake bread', '+8−0'],
  ]) {
    await older.click();
    await expect(viewed).toContainText(message);
    await expect(changes).toContainText(counts);
  }
  await expect(older).toBeDisabled();

  await page.getByRole('button', { name: 'File', exact: true }).click();
  for (const message of ['Use yeast', 'Bake it until it is brown', 'Bake a bigger one']) {
    await newer.click();
    await expect(viewed).toContainText(message);
    await expectBlameOf(page, repository, 'bread.md', `:/${message}`);
  }
  await newer.click();
  await expect(page.getByText('Current version · main')).toBeVisible();
});

test('scrolls to the line of a link', async ({ page, repository }) => {
  await openFolder(page, repository);
  await page.goto('/local/recipes?path=notes/shops.txt&line=2500');
  // After a reload, the browser gives access to a folder only on a click.
  await page.getByRole('button', { name: 'Reconnect folder' }).click();
  // Only with blame is the page complete, and it must not have lost its place on the way.
  await expect(page.getByRole('button', { name: '04.11.2024 Cleo' }).first()).toBeVisible();
  const row = page.getByText('Shop 2500', { exact: true }).locator('..');
  await expect(row).toBeInViewport();
  await expect(row.getByRole('button', { name: 'Select line 2500' })).toBeVisible();
  // The mark lies above all the rows, and only its place says which of them it means.
  const [top, marked] = await row.evaluate((element) =>
    [element, document.querySelector('app-file-view .ring-inset')!].map(
      (each) => each.getBoundingClientRect().top,
    ),
  );
  expect(marked).toBe(top);
});
