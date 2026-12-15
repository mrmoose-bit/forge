import { defineConfig } from "vitest/config";

/**
 * Postgres integration tests (worker queue, leases, recovery, events, RLS,
 * shared rate limiting). Run via `pnpm test:db`, which provisions a
 * throwaway database and sets FORGE_TEST_DATABASE_URL.
 */
export default defineConfig({
  test: {
    include: ["apps/*/src/**/*.int.test.ts", "tests/integration/**/*.int.test.ts"],
    // Tests share one database and truncate it: run files sequentially.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
