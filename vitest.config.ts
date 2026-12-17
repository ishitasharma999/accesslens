import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

if (existsSync(".env")) {
  process.loadEnvFile(".env");
}

export default defineConfig({
  // graphql 17 ships a "development" build and a default build. In test mode
  // Vite adds the "development" condition, so our code got the development
  // build while Node loaded the default build for graphql-yoga: two different
  // GraphQLError classes, and Yoga masked our errors as unexpected. Using Vite's
  // default conditions with "production" makes both load the same file.
  ssr: {
    resolve: {
      conditions: ["module", "node", "production"],
    },
  },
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
