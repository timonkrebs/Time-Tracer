import { expect, expectBlameOf, openFile, openFolder, test } from './test';

test.use({ serviceWorkers: 'allow' });

test('starts without a network', async ({ page, context, repository }) => {
  await page.goto('/');
  // The service worker has the app once it keeps the page. See public/sw.js.
  await expect
    .poll(() => page.evaluate(async () => !!(await caches.match('/index.html'))))
    .toBe(true);
  await openFolder(page, repository);
  await openFile(page, 'bread.md');
  await expectBlameOf(page, repository, 'bread.md');

  await context.setOffline(true);
  await page.reload();
  await page.getByRole('button', { name: 'Reconnect folder' }).click();
  await expectBlameOf(page, repository, 'bread.md');
});
