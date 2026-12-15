import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/src/**/*.test.ts", "apps/*/src/**/*.test.ts", "tests/unit/**/*.test.ts"],
    // Postgres integration tests run via `pnpm test:db` (vitest.integration.config.ts).
    exclude: ["**/node_modules/**", "**/*.int.test.ts"],
    environment: "node",
  },
});
