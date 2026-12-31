import { defineConfig } from '@playwright/test';

const inCi = !!process.env['CI'];

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: true,
  forbidOnly: inCi,
  expect: { timeout: 10_000 },
  reporter: inCi ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    // The server takes a free port and says which, so that runs in two checkouts do not meet.
    baseURL: `http://localhost:${process.env['E2E_PORT']}`,
    trace: 'retain-on-failure',
    // The app shows all days in UTC. When the test commits were made, it was the next one there.
    timezoneId: 'Pacific/Kiritimati',
    // Only `offline.spec.ts` is about it, and it would answer requests ahead of `page.route`.
    serviceWorkers: 'block',
    // A browser that is there already, in place of the one Playwright installs.
    launchOptions: { executablePath: process.env['CHROMIUM_PATH'] },
  },
  webServer: {
    // In CI the build is a step of its own.
    command: `${inCi ? '' : 'npm run build && '}node e2e/server.mjs dist/time-trace-repo-viewer/browser`,
    wait: { stdout: /Listening on port (?<e2e_port>\d+)\n/ },
  },
});
