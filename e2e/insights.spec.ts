import { Page } from '@playwright/test';

import { BlamedLine } from './repository';
import { expect, openFolder, test } from './test';

async function analyze(page: Page, analysis: string): Promise<void> {
  await page.getByRole('button', { name: 'Repository insights' }).click();
  await page.getByRole('button', { name: analysis }).click();
}

// A web worker works out the figures. Where there is none, or where it does not load, the
// page has to do that itself.
const CASES = {
  'in a web worker': { byWorker: true, prepare: async () => {} },
  'without web workers': {
    byWorker: false,
    prepare: (page: Page) => page.addInitScript('delete window.Worker'),
  },
  'when the web worker does not load': {
    byWorker: false,
    prepare: (page: Page) => page.route('**/worker-*.js', (route) => route.abort()),
  },
};
for (const [where, { byWorker, prepare }] of Object.entries(CASES)) {
  test(`finds the hotspots ${where}`, async ({ page, repository }) => {
    // The figures alone do not tell who worked them out, so the worker leaves a mark.
    await page.addInitScript(() => {
      window.Worker = class extends Worker {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options);
          this.addEventListener('message', ({ data }) => {
            document.documentElement.toggleAttribute('data-by-worker', 'result' in data);
          });
        }
      };
    });
    await prepare(page);
    await openFolder(page, repository);
    await analyze(page, 'Analyze recent history');
    await expect(page.locator('app-insights-view').getByRole('listitem')).toHaveText([
      /bread\.md\s*4×/,
      /shops\.txt\s*1×/,
      /kitchen\.md\s*2×/,
    ]);
    await expect(page.locator('html[data-by-worker]')).toHaveCount(byWorker ? 1 : 0);
  });
}

test('counts the lines by author and year like git blame', async ({ page, repository }) => {
  const lines = ['bread.md', 'notes/kitchen.md', 'notes/shops.txt'].flatMap((path) =>
    repository.blame(path),
  );
  const count = (counts: (line: BlamedLine) => boolean): number => lines.filter(counts).length;

  await openFolder(page, repository);
  await analyze(page, 'Analyze code age & survival');
  await expect(page.locator('app-insights-view').getByRole('listitem')).toHaveText(
    ['Cleo', 'Ada', 'Ben'].map(
      (author) => new RegExp(`${author}\\s*${count((line) => line.author === author)} ·`),
    ),
  );
  await expect(page.locator('app-insights-view [data-chart-title^="Surviving"] title')).toHaveText(
    ['2023', '2024', '2025'].map(
      (year) => `${year} — ${count((line) => line.day.endsWith(year))} lines now`,
    ),
  );
});
