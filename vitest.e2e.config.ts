import { defineConfig } from "vitest/config";

// Docker-backed end-to-end suite (pnpm test:e2e). Kept out of `pnpm test` because it needs the
// worker image and a running daemon; the CI docker job runs it explicitly.
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/e2e/**/*.e2e.test.ts"],
    testTimeout: 300_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
