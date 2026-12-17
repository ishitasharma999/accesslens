import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

if (existsSync(".env")) {
  process.loadEnvFile(".env");
}

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Runs once before all test files: brings the test database schema up to date.
    globalSetup: ["test/global-setup.ts"],
    // Forces config.ts to pick TEST_DATABASE_URL inside test workers.
    env: { NODE_ENV: "test" },
    // Integration tests share one database, so run test files one at a time.
    fileParallelism: false,
  },
});
