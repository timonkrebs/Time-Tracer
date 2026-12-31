import { serveAsGitHub } from './github';
import { expect, expectBlameOf, openFile, openFolder, test } from './test';

test('credits the lines in a local folder like git blame', async ({ page, repository }) => {
  await openFolder(page, repository);
  await openFile(page, 'bread.md');
  await expectBlameOf(page, repository, 'bread.md');
});

test('credits the lines in a repository on GitHub like git blame', async ({ page, repository }) => {
  await serveAsGitHub(page, repository);
  await page.goto('/');
  await page.getByLabel('Repository URL').fill('https://github.com/acme/recipes');
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await openFile(page, 'bread.md');
  await expectBlameOf(page, repository, 'bread.md');
});

test('steps back and forth through the versions of a file', async ({ page, repository }) => {
  const viewed = page.getByText('Viewing at');
  const changes = page.locator('app-diff-view');
  await openFolder(page, repository);
  await openFile(page, 'bread.md');

  await page.getByRole('button', { name: '← Older' }).click();
  await expect(viewed).toContainText('Bake a bigger one');
  await expect(changes).toContainText('+2−2');
  await page.getByRole('button', { name: '← Older' }).click();
  await expect(viewed).toContainText('Bake it until it is brown');
  await expect(changes).toContainText('+1−1');

  await page.getByRole('button', { name: 'File', exact: true }).click();
  await expectBlameOf(page, repository, 'bread.md', ':/Bake it until it is brown');

  await page.getByRole('button', { name: 'Newer →' }).click();
  await expect(viewed).toContainText('Bake a bigger one');
  await page.getByRole('button', { name: 'Newer →' }).click();
  await expect(page.getByText('Current version · main')).toBeVisible();
});

test('scrolls to the line of a link', async ({ page, repository }) => {
  await openFolder(page, repository);
  await page.goto('/local/recipes?path=notes/shops.txt&line=2500');
  // After a reload, the browser gives access to a folder only on a click.
  await page.getByRole('button', { name: 'Reconnect folder' }).click();
  await expect(page.getByRole('button', { name: 'Select line 2500' })).toBeInViewport();
});
