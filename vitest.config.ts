import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    pool: "forks",
    poolOptions: {
      forks: {
        execArgv: ["--experimental-sqlite", "--no-warnings=ExperimentalWarning"],
      },
    },
  },
});
