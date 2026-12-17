import type { Express } from "express";
import { createApp, type AppDeps } from "../../src/app.js";
import { config } from "../../src/config.js";
import { db, pingDb } from "../../src/db/client.js";

// The real app wired to the test database. Override any dependency per test.
export function testApp(overrides: Partial<AppDeps> = {}): Express {
  return createApp({ db, pingDb, jwtSecret: config.JWT_SECRET, graphqlRateLimitPerMinute: 100_000, ...overrides });
}
