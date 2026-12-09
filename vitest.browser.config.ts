import { defineConfig } from "vitest/config";

// The admin page in real browsers (Playwright): what a browser sends on its
// own (Origin, Referer, cookies) can't be tested with hand-set headers.
// Needs the browsers: `npx playwright install --with-deps chromium firefox webkit`.
// BROWSERS=chromium,firefox limits which run.
export default defineConfig({
  test: {
    include: ["test/browser/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
