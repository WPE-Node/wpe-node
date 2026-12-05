import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/node/**/*.ts", "src/shared/**/*.ts", "src/page/**/*.ts"],
      thresholds: {
        autoUpdate: (new_threshold) => Math.floor(new_threshold),
        lines: 80,
        statements: 78,
        functions: 64,
        branches: 70,
      },
    },
  },
});
