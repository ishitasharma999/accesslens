import { asc, sql } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { canonicalJson } from "../src/audit/canonical.js";
import { GENESIS_HASH, recordAudit, verifyAuditChain } from "../src/audit/log.js";
import { db, pool } from "../src/db/client.js";
import { auditLog } from "../src/db/schema.js";
import { testApp } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { gql } from "./helpers/graphql.js";
import { TEST_PASSWORD, userWithToken } from "./helpers/users.js";

const app = testApp();

beforeEach(resetDb);
afterAll(async () => {
  await pool.end();
});

async function writeEntries(n: number) {
  for (let i = 1; i <= n; i++) {
    await recordAudit(db, { actor: "system:test", action: "test.event", entityType: "thing", entityId: String(i), data: { n: i, nested: { b: 2, a: 1 } } });
  }
}

// Simulates someone with database owner rights: switch off the append-only
// trigger, run raw SQL, switch it back on.
async function tamper(statement: string) {
  await db.execute(sql.raw(`alter table audit_log disable trigger audit_log_no_update_or_delete`));
  try {
    await db.execute(sql.raw(statement));
  } finally {
    await db.execute(sql.raw(`alter table audit_log enable trigger audit_log_no_update_or_delete`));
  }
}

describe("canonicalJson", () => {
  it("sorts keys at every level and has no whitespace", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}');
  });

  it("gives the same string regardless of key insertion order", () => {
    expect(canonicalJson({ x: 1, y: 2 })).toBe(canonicalJson({ y: 2, x: 1 }));
  });

  it("drops undefined properties like JSON.stringify", () => {
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
  });
});

describe("hash chain", () => {
  it("links every entry to the previous one, starting from the genesis hash", async () => {
    await writeEntries(3);
    const rows = await db.select().from(auditLog).orderBy(asc(auditLog.id));

    expect(rows[0]?.prevHash).toBe(GENESIS_HASH);
    expect(rows[1]?.prevHash).toBe(rows[0]?.hash);
    expect(rows[2]?.prevHash).toBe(rows[1]?.hash);
    expect(await verifyAuditChain(db)).toEqual({ valid: true, checked: 3, headHash: rows[2]?.hash });
  });

  it("an empty log is valid", async () => {
    expect(await verifyAuditChain(db)).toEqual({ valid: true, checked: 0, headHash: GENESIS_HASH });
  });

  it("verifies across pages", async () => {
    await writeEntries(7);
    expect(await verifyAuditChain(db, 3)).toMatchObject({ valid: true, checked: 7 });
  });

  it("concurrent writers never fork the chain", async () => {
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => recordAudit(db, { actor: "system:test", action: "race", entityType: "t", entityId: String(i) })),
    );
    expect(await verifyAuditChain(db)).toMatchObject({ valid: true, checked: 20 });
  });
});

describe("append-only trigger", () => {
  it("blocks UPDATE and DELETE", async () => {
    await writeEntries(1);
    // Drizzle wraps the Postgres error; the trigger's message is in `cause`.
    await expect(db.execute(sql`update audit_log set actor = 'someone-else'`)).rejects.toMatchObject({
      cause: { message: "audit_log is append-only: UPDATE is not allowed" },
    });
    await expect(db.execute(sql`delete from audit_log`)).rejects.toMatchObject({
      cause: { message: "audit_log is append-only: DELETE is not allowed" },
    });
  });
});

describe("tamper detection (raw SQL, bypassing the trigger)", () => {
  it("an edited row is reported as the first broken id", async () => {
    await writeEntries(5);
    await tamper(`update audit_log set data = '{"n": 999}' where id = 3`);

    expect(await verifyAuditChain(db)).toEqual({
      valid: false,
      checked: 2,
      firstBrokenId: 3,
      reason: "hash does not match the entry's content",
    });
  });

  it("a changed timestamp is detected", async () => {
    await writeEntries(3);
    await tamper(`update audit_log set occurred_at = occurred_at - interval '1 day' where id = 2`);
    expect(await verifyAuditChain(db)).toMatchObject({ valid: false, firstBrokenId: 2 });
  });

  it("a deleted row breaks the link of the next one", async () => {
    await writeEntries(5);
    await tamper(`delete from audit_log where id = 3`);

    expect(await verifyAuditChain(db)).toMatchObject({ valid: false, firstBrokenId: 4, reason: "prev_hash does not match the previous entry" });
  });

  it("re-hashing an edited row does not help: the next row's link breaks", async () => {
    await writeEntries(4);
    // A smarter attacker edits row 2 and recomputes its hash correctly.
    const [row2] = await db.select().from(auditLog).where(sql`id = 2`);
    const { computeHash } = await import("../src/audit/log.js");
    const forgedData = { n: 2, nested: { a: 1, b: 2 }, extra: "forged" };
    const forgedHash = computeHash(row2!.prevHash, {
      occurredAt: row2!.occurredAt.toISOString(),
      actor: row2!.actor,
      action: row2!.action,
      entityType: row2!.entityType,
      entityId: row2!.entityId,
      data: forgedData,
    });
    await tamper(`update audit_log set data = '${JSON.stringify(forgedData)}', hash = '${forgedHash}' where id = 2`);

    expect(await verifyAuditChain(db)).toMatchObject({ valid: false, firstBrokenId: 3 });
  });
});

describe("actions write audit entries", () => {
  it("logins (success and failure) and user creation are recorded", async () => {
    await userWithToken("reviewer", "rev@example.com");
    await gql(app, `mutation { login(email: "rev@example.com", password: "${TEST_PASSWORD}") { token } }`);
    await gql(app, `mutation { login(email: "rev@example.com", password: "wrong") { token } }`);

    const actions = (await db.select().from(auditLog).orderBy(asc(auditLog.id))).map((r) => r.action);
    expect(actions).toEqual(["user.created", "auth.login_succeeded", "auth.login_failed"]);
    expect(await verifyAuditChain(db)).toMatchObject({ valid: true, checked: 3 });
  });

  it("the user.created entry never contains the password hash", async () => {
    await userWithToken("admin");
    const [entry] = await db.select().from(auditLog);
    expect(JSON.stringify(entry)).not.toContain("scrypt$");
  });
});

describe("GET /audit/verify", () => {
  it("requires an admin or auditor token", async () => {
    expect((await request(app).get("/audit/verify")).status).toBe(401);
    const { token } = await userWithToken("reviewer");
    expect((await request(app).get("/audit/verify").set("authorization", `Bearer ${token}`)).status).toBe(403);
  });

  it("returns valid for an intact log and the first broken id after tampering", async () => {
    const { token } = await userWithToken("auditor");
    await writeEntries(3);

    const ok = await request(app).get("/audit/verify").set("authorization", `Bearer ${token}`);
    expect(ok.body).toMatchObject({ valid: true, checked: 4 }); // 3 + user.created

    await tamper(`update audit_log set actor = 'user:999' where id = 2`);
    const broken = await request(app).get("/audit/verify").set("authorization", `Bearer ${token}`);
    expect(broken.status).toBe(200);
    expect(broken.body).toEqual({ valid: false, checked: 1, firstBrokenId: 2, reason: "hash does not match the entry's content" });
  });
});

describe("GraphQL audit queries", () => {
  it("auditors can read the log page by page and verify it; reviewers cannot", async () => {
    const auditor = await userWithToken("auditor");
    await writeEntries(4);

    const first = await gql(app, `{ auditLog(limit: 2) { id action } }`, {}, auditor.token);
    expect(first.data.auditLog.map((e: { id: string }) => e.id)).toEqual(["5", "4"]);
    const next = await gql(app, `{ auditLog(limit: 2, beforeId: "4") { id } }`, {}, auditor.token);
    expect(next.data.auditLog.map((e: { id: string }) => e.id)).toEqual(["3", "2"]);

    const verify = await gql(app, `{ verifyAuditLog { valid checked headHash } }`, {}, auditor.token);
    expect(verify.data.verifyAuditLog).toMatchObject({ valid: true, checked: 5 });

    const reviewer = await userWithToken("reviewer");
    expect((await gql(app, `{ auditLog { id } }`, {}, reviewer.token)).errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
  });
});
