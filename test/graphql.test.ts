import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { db, pool } from "../src/db/client.js";
import { users } from "../src/db/schema.js";
import { runDrift } from "../src/drift/run.js";
import { testApp } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { gql } from "./helpers/graphql.js";
import { seedDriftScenario } from "./helpers/seed.js";
import { TEST_PASSWORD, userWithToken } from "./helpers/users.js";

const app = testApp();
const policy = { engineer: { maxRepoPermission: "write" as const, allowedTeams: ["engineering"], orgAdminAllowed: false } };

beforeEach(async () => {
  await resetDb();
  await seedDriftScenario();
  await runDrift(pool, { runKey: "seed", policy, today: "2026-12-18" });
});
afterAll(async () => {
  await pool.end();
});

const FINDINGS = /* GraphQL */ `
  query ($severity: Severity, $status: FindingStatus) {
    findings(severity: $severity, status: $status) {
      id
      rule
      login
      resource
      severity
      status
      details
      firstSeenAt
    }
  }
`;

describe("login", () => {
  it("returns a token that works for me", async () => {
    await userWithToken("reviewer", "rev@example.com");
    const login = await gql(app, `mutation { login(email: "REV@example.com", password: "${TEST_PASSWORD}") { token user { email role } } }`);
    expect(login.data.login.user).toEqual({ email: "rev@example.com", role: "REVIEWER" });

    const me = await gql(app, "{ me { email role } }", {}, login.data.login.token);
    expect(me.data.me).toEqual({ email: "rev@example.com", role: "REVIEWER" });
  });

  it("gives the same error for a wrong password and an unknown email", async () => {
    await userWithToken("admin");
    const wrongPassword = await gql(app, `mutation { login(email: "admin@example.com", password: "nope") { token } }`);
    const unknownEmail = await gql(app, `mutation { login(email: "who@example.com", password: "nope") { token } }`);

    expect(wrongPassword.errors?.[0]).toMatchObject({ message: "Invalid email or password", extensions: { code: "UNAUTHENTICATED" } });
    expect(unknownEmail.errors?.[0]?.message).toBe(wrongPassword.errors?.[0]?.message);
  });
});

describe("authentication", () => {
  it("me is null without a token", async () => {
    expect((await gql(app, "{ me { id } }")).data.me).toBeNull();
  });

  it("protected queries refuse anonymous requests", async () => {
    const res = await gql(app, FINDINGS);
    expect(res.errors?.[0]?.extensions?.code).toBe("UNAUTHENTICATED");
  });

  it("an invalid token is treated as anonymous", async () => {
    const res = await gql(app, FINDINGS, {}, "not-a-token");
    expect(res.errors?.[0]?.extensions?.code).toBe("UNAUTHENTICATED");
  });

  it("a deleted user's token stops working immediately", async () => {
    const { user, token } = await userWithToken("auditor");
    await db.delete(users).where(eq(users.id, user.id));
    const res = await gql(app, FINDINGS, {}, token);
    expect(res.errors?.[0]?.extensions?.code).toBe("UNAUTHENTICATED");
  });
});

describe("findings query", () => {
  it("returns findings with enums in GraphQL form and filters by severity", async () => {
    const { token } = await userWithToken("reviewer");
    const all = await gql(app, FINDINGS, {}, token);
    expect(all.data.findings).toHaveLength(4);

    const critical = await gql(app, FINDINGS, { severity: "CRITICAL" }, token);
    expect(critical.data.findings).toEqual([
      expect.objectContaining({ rule: "ORPHANED_ACCOUNT", login: "bob", severity: "CRITICAL", status: "OPEN" }),
    ]);
    expect(JSON.parse(critical.data.findings[0].details)).toMatchObject({ status: "terminated" });
    expect(new Date(critical.data.findings[0].firstSeenAt).toString()).not.toBe("Invalid Date");
  });

  it("finding(id) returns null for ids that do not exist or are not numbers", async () => {
    const { token } = await userWithToken("auditor");
    expect((await gql(app, `{ finding(id: "999") { id } }`, {}, token)).data.finding).toBeNull();
    expect((await gql(app, `{ finding(id: "abc") { id } }`, {}, token)).data.finding).toBeNull();
  });
});

describe("role-based access", () => {
  const cases: [string, string, Record<string, boolean>][] = [
    ["users", "{ users { id } }", { admin: true, reviewer: false, auditor: false }],
    ["employees", "{ employees { id } }", { admin: true, reviewer: false, auditor: true }],
    ["driftRuns", "{ driftRuns { id status } }", { admin: true, reviewer: false, auditor: true }],
    ["findings", "{ findings { id } }", { admin: true, reviewer: true, auditor: true }],
  ];

  for (const [name, query, allowed] of cases) {
    for (const role of ["admin", "reviewer", "auditor"] as const) {
      it(`${role} ${allowed[role] ? "can" : "cannot"} read ${name}`, async () => {
        const { token } = await userWithToken(role);
        const res = await gql(app, query, {}, token);
        if (allowed[role]) {
          expect(res.errors).toBeUndefined();
        } else {
          expect(res.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
        }
      });
    }
  }

  it("a role change takes effect on the next request without a new token", async () => {
    const { user, token } = await userWithToken("reviewer");
    expect((await gql(app, "{ users { id } }", {}, token)).errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
    await db.update(users).set({ role: "admin" }).where(eq(users.id, user.id));
    expect((await gql(app, "{ users { id } }", {}, token)).errors).toBeUndefined();
  });
});

describe("createUser", () => {
  const CREATE = /* GraphQL */ `
    mutation ($input: CreateUserInput!) {
      createUser(input: $input) { email role }
    }
  `;

  it("lets an admin create a user who can then log in", async () => {
    const { token } = await userWithToken("admin");
    const res = await gql(
      app,
      CREATE,
      { input: { email: "New@Example.com", name: "New", password: "long-enough-password", role: "AUDITOR" } },
      token,
    );
    expect(res.data.createUser).toEqual({ email: "new@example.com", role: "AUDITOR" });

    const login = await gql(app, `mutation { login(email: "new@example.com", password: "long-enough-password") { token } }`);
    expect(login.data.login.token).toEqual(expect.any(String));
  });

  it("rejects a short password and a duplicate email", async () => {
    const { token } = await userWithToken("admin");
    const short = await gql(app, CREATE, { input: { email: "a@example.com", name: "A", password: "short", role: "AUDITOR" } }, token);
    expect(short.errors?.[0]?.extensions?.code).toBe("BAD_USER_INPUT");

    const dup = await gql(
      app,
      CREATE,
      { input: { email: "admin@example.com", name: "A", password: "long-enough-password", role: "AUDITOR" } },
      token,
    );
    expect(dup.errors?.[0]?.message).toContain("already exists");
  });

  it("a reviewer cannot create users", async () => {
    const { token } = await userWithToken("reviewer");
    const res = await gql(
      app,
      CREATE,
      { input: { email: "x@example.com", name: "X", password: "long-enough-password", role: "ADMIN" } },
      token,
    );
    expect(res.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
  });
});

describe("error masking", () => {
  it("does not leak internal errors", async () => {
    const { token } = await userWithToken("admin");
    const broken = testApp({
      db: {
        ...db,
        select: () => {
          throw new Error("connection string postgres://secret@host leaked");
        },
      } as unknown as typeof db,
    });
    const res = await gql(broken, "{ users { id } }", {}, token);
    expect(res.errors?.[0]?.message).toBe("Unexpected error.");
    expect(JSON.stringify(res)).not.toContain("secret");
  });
});
