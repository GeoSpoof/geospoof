import { defineConfig } from "@playwright/test";

/**
 * Real-browser suite: the built Chromium extension (dist/) in Playwright's
 * Chromium. Run with `npm run test:e2e`, which builds first. See docs/MAINTENANCE.md ("Real-browser tests").
 */
export default defineConfig({
  testDir: "tests/e2e",
  testMatch: "*.spec.ts",
  // Each test launches its own persistent context with the extension.
  fullyParallel: true,
  workers: process.env.CI ? 2 : undefined,
  retries: 0,
  forbidOnly: !!process.env.CI,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI
    ? [["list"], ["html", { open: "never" }], ["github"]]
    : [["list"], ["html", { open: "never" }]],
  use: {
    trace: "retain-on-failure",
  },
});
