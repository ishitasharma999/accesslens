import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { isLockedOut, LOCKOUT_WINDOW_MS, MAX_FAILED_LOGINS } from "../src/auth/lockout.js";
import { db, pool } from "../src/db/client.js";
import { auditLog } from "../src/db/schema.js";
import { testApp } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { gql } from "./helpers/graphql.js";
import { TEST_PASSWORD, userWithToken } from "./helpers/users.js";

const app = testApp();
const login = (email: string, password: string) =>
  gql(app, `mutation ($e: String!, $p: String!) { login(email: $e, password: $p) { token } }`, { e: email, p: password });

beforeEach(resetDb);
afterAll(async () => {
  await pool.end();
});

describe("login lockout", () => {
  it(`locks an email after ${MAX_FAILED_LOGINS} failures, even for the correct password`, async () => {
    await userWithToken("admin", "target@example.com");
    for (let i = 0; i < MAX_FAILED_LOGINS; i++) {
      expect((await login("target@example.com", "wrong")).errors?.[0]?.extensions?.code).toBe("UNAUTHENTICATED");
    }

    const locked = await login("TARGET@example.com", TEST_PASSWORD);
    expect(locked.errors?.[0]?.extensions?.code).toBe("TOO_MANY_ATTEMPTS");
    expect(locked.data?.login).toBeUndefined();

    const lockedEntries = await db.select().from(auditLog).where(eq(auditLog.action, "auth.login_locked"));
    expect(lockedEntries).toHaveLength(1);
  });

  it("does not affect other emails", async () => {
    await userWithToken("admin", "other@example.com");
    for (let i = 0; i < MAX_FAILED_LOGINS; i++) await login("target@example.com", "wrong");
    expect((await login("other@example.com", TEST_PASSWORD)).data?.login?.token).toEqual(expect.any(String));
  });

  it("allows logins again once the failures are older than the window", async () => {
    for (let i = 0; i < MAX_FAILED_LOGINS; i++) await login("target@example.com", "wrong");
    expect(await isLockedOut(db, "target@example.com")).toBe(true);
    const later = new Date(Date.now() + LOCKOUT_WINDOW_MS + 1000);
    expect(await isLockedOut(db, "target@example.com", later)).toBe(false);
  });
});

describe("GraphQL rate limit", () => {
  it("returns 429 past the per-IP limit", async () => {
    const limited = testApp({ graphqlRateLimitPerMinute: 2 });
    const query = () => request(limited).post("/graphql").set("content-type", "application/json").send({ query: "{ me { id } }" });
    await query();
    await query();
    const third = await query();
    expect(third.status).toBe(429);
    expect(third.body.errors[0].extensions.code).toBe("TOO_MANY_REQUESTS");
  });

  it("does not send an X-Powered-By header", async () => {
    const res = await request(app).get("/healthz");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });
});

describe("input size limits", () => {
  it("rejects an oversized email without writing it to the audit log", async () => {
    const huge = `${"a".repeat(5000)}@example.com`;
    const res = await login(huge, "x");
    expect(res.errors?.[0]?.extensions?.code).toBe("BAD_USER_INPUT");
    expect(await db.select().from(auditLog)).toHaveLength(0);
  });

  it("rejects an oversized password before hashing", async () => {
    const res = await login("a@example.com", "p".repeat(5000));
    expect(res.errors?.[0]?.extensions?.code).toBe("BAD_USER_INPUT");
  });

  it("answers 413 for a GraphQL body over 100 KB", async () => {
    const body = JSON.stringify({ query: `{ me { id } } # ${"x".repeat(150_000)}` });
    const res = await request(app).post("/graphql").set("content-type", "application/json").send(body);
    expect(res.status).toBe(413);
  });
});
