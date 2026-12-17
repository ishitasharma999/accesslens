import { asc, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { db, pool } from "../src/db/client.js";
import { driftRuns, findings, githubMembers, githubRepoPermissions } from "../src/db/schema.js";
import { DRIFT_LOCK_KEY, runDrift } from "../src/drift/run.js";
import type { RolesPolicy } from "../src/policy/roles.js";
import { resetDb } from "./helpers/db.js";
import { seedDriftScenario } from "./helpers/seed.js";

const policy: RolesPolicy = {
  engineer: { maxRepoPermission: "write", allowedTeams: ["engineering"], orgAdminAllowed: false },
};
const base = { policy, today: "2026-12-18", retry: { sleep: async () => {} } };

beforeEach(async () => {
  await resetDb();
  await seedDriftScenario();
});
afterAll(async () => {
  await pool.end();
});

async function openFindings() {
  const rows = await db.select().from(findings).where(eq(findings.status, "open")).orderBy(asc(findings.rule), asc(findings.login));
  return rows.map((f) => `${f.rule} ${f.login} ${f.resource}`);
}

describe("runDrift", () => {
  it("creates one finding per problem and records the run", async () => {
    const result = await runDrift(pool, { ...base, runKey: "k1" });

    expect(result.status).toBe("succeeded");
    expect(await openFindings()).toEqual([
      "ORPHANED_ACCOUNT bob org",
      "PRIVILEGE_CREEP ann repo:api",
      "STALE_ADMIN carl org-admin",
      "UNMAPPED_ACCOUNT ghost org",
    ]);
    const [run] = await db.select().from(driftRuns);
    expect(run).toMatchObject({ runKey: "k1", status: "succeeded", attempts: 1 });
    expect(run?.summary).toMatchObject({ opened: 4, totalOpen: 4 });
  });

  it("is idempotent per run_key: the same key does not run twice", async () => {
    await runDrift(pool, { ...base, runKey: "k1" });
    const second = await runDrift(pool, { ...base, runKey: "k1" });

    expect(second.status).toBe("skipped_duplicate");
    expect(await db.select().from(driftRuns)).toHaveLength(1);
  });

  it("upserts: a new run keeps one row per finding and its first_seen_at", async () => {
    await runDrift(pool, { ...base, runKey: "k1" });
    const before = await db.select().from(findings).orderBy(asc(findings.id));
    const result = await runDrift(pool, { ...base, runKey: "k2" });
    const after = await db.select().from(findings).orderBy(asc(findings.id));

    expect(result.status === "succeeded" && result.summary).toMatchObject({ opened: 0, stillOpen: 4 });
    expect(after).toHaveLength(4);
    expect(after.map((f) => f.firstSeenAt)).toEqual(before.map((f) => f.firstSeenAt));
  });

  it("resolves findings that are fixed and reopens them if they come back", async () => {
    await runDrift(pool, { ...base, runKey: "k1" });

    // Someone removes ann's admin on api and removes ghost from the org.
    await db.delete(githubRepoPermissions);
    await db.delete(githubMembers).where(eq(githubMembers.login, "ghost"));
    const fixed = await runDrift(pool, { ...base, runKey: "k2" });
    expect(fixed.status === "succeeded" && fixed.summary).toMatchObject({ resolved: 2, totalOpen: 2 });

    // ann gets admin again.
    await db.insert(githubRepoPermissions).values({ repo: "api", login: "ann", permission: "admin" });
    const back = await runDrift(pool, { ...base, runKey: "k3" });
    expect(back.status === "succeeded" && back.summary).toMatchObject({ reopened: 1 });

    const [creep] = await db.select().from(findings).where(eq(findings.rule, "PRIVILEGE_CREEP"));
    expect(creep).toMatchObject({ status: "open", resolvedAt: null });
  });

  it("skips when another instance holds the advisory lock", async () => {
    const other = await pool.connect();
    try {
      await other.query("select pg_advisory_lock($1)", [DRIFT_LOCK_KEY]);
      const result = await runDrift(pool, { ...base, runKey: "k1" });
      expect(result.status).toBe("skipped_locked");
      expect(await db.select().from(findings)).toHaveLength(0);
    } finally {
      await other.query("select pg_advisory_unlock($1)", [DRIFT_LOCK_KEY]);
      other.release();
    }
  });

  it("retries, records a failure, and lets the same run_key succeed later", async () => {
    // Policy missing the "engineer" role makes every attempt fail.
    await expect(runDrift(pool, { ...base, policy: {}, runKey: "k1" })).rejects.toThrow(/engineer/);
    const [failed] = await db.select().from(driftRuns);
    expect(failed).toMatchObject({ status: "failed", attempts: 3 });
    expect(failed?.error).toMatch(/engineer/);
    expect(await db.select().from(findings)).toHaveLength(0);

    const retried = await runDrift(pool, { ...base, runKey: "k1" });
    expect(retried.status).toBe("succeeded");
  });

  it("takes over a run left 'running' by a crashed process", async () => {
    await db.insert(driftRuns).values({ runKey: "k1", status: "running", attempts: 1 });
    const result = await runDrift(pool, { ...base, runKey: "k1" });
    expect(result.status).toBe("succeeded");
  });

  it("releases the lock afterwards so the next run can start", async () => {
    await runDrift(pool, { ...base, runKey: "k1" });
    const next = await runDrift(pool, { ...base, runKey: "k2" });
    expect(next.status).toBe("succeeded");
  });
});

describe("runDrift severity", () => {
  it("stores the severity from the rules and updates it on later runs", async () => {
    await runDrift(pool, { ...base, runKey: "k1" });
    const rows = await db.select().from(findings).orderBy(asc(findings.rule));
    expect(rows.map((f) => `${f.rule} ${f.severity}`)).toEqual([
      "ORPHANED_ACCOUNT critical",
      "PRIVILEGE_CREEP high",
      "STALE_ADMIN high",
      "UNMAPPED_ACCOUNT high",
    ]);

    // ann goes from admin to maintain: still creep, but lower severity.
    await db.update(githubRepoPermissions).set({ permission: "maintain" });
    await runDrift(pool, { ...base, runKey: "k2" });
    const [creep] = await db.select().from(findings).where(eq(findings.rule, "PRIVILEGE_CREEP"));
    expect(creep?.severity).toBe("medium");
  });
});
