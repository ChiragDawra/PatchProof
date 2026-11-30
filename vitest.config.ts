import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: [
      "packages/*/test/**/*.test.ts",
      "apps/web/test/**/*.test.ts",
      "apps/api/test/**/*.test.ts",
      "tests/contract/**/*.test.ts",
      "tests/trap/**/*.test.ts",
    ],
  },
});
