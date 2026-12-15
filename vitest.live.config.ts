import { defineConfig } from "vitest/config";

/** Opt-in live provider smoke tests. Run with `pnpm test:live`; never in CI. */
export default defineConfig({
  test: {
    include: ["tests/live/**/*.live.test.ts"],
    environment: "node",
    testTimeout: 120_000,
  },
});
