import { expect, expectBlameOf, openFile, openFolder, test } from './test';

test.use({ serviceWorkers: 'allow' });

test('starts without a network', async ({ page, context, repository }) => {
  await page.goto('/');
  // The service worker has the app once it keeps the page, and it can only keep what is loaded
  // later if it is in control by then. See public/sw.js.
  const isReady = async (): Promise<boolean> =>
    !!navigator.serviceWorker.controller && !!(await caches.match('/index.html'));
  await expect.poll(() => page.evaluate(isReady)).toBe(true);
  await openFolder(page, repository);
  await openFile(page, 'bread.md');
  await expectBlameOf(page, repository, 'bread.md');

  await context.setOffline(true);
  await page.reload();
  await page.getByRole('button', { name: 'Reconnect folder' }).click();
  await expectBlameOf(page, repository, 'bread.md');
});
