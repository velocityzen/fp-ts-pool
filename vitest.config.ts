import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      include: ["lib/**/*.ts"],
      // every line and branch of lib is tested; keep it that way
      thresholds: { 100: true },
    },
    typecheck: {
      enabled: true,
      // covers lib and tests; tsconfig.json only covers lib
      tsconfig: "./tsconfig.eslint.json",
    },
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["tests/*.test.ts"],
        },
      },
    ],
  },
});
