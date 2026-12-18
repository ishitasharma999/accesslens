import { asc, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { verifyAuditChain } from "../src/audit/log.js";
import { db, pool } from "../src/db/client.js";
import { findings } from "../src/db/schema.js";
import { loadSampleOrg } from "../src/demo/sample-org.js";
import { runDrift } from "../src/drift/run.js";
import { loadRolesPolicy } from "../src/policy/roles.js";
import { resetDb } from "./helpers/db.js";

const policy = loadRolesPolicy();

beforeEach(async () => {
  await resetDb();
});
afterAll(async () => {
  await pool.end();
});

describe("sample org for the public demo", () => {
  it("is valid and shows every kind of drift, with clean people staying clean", async () => {
    const loaded = await loadSampleOrg(db, policy);
    expect(loaded.roster.inserted).toBe(7);

    const result = await runDrift(pool, { runKey: "sample", policy, today: "2026-12-18" });
    expect(result.status).toBe("succeeded");

    const rows = await db
      .select()
      .from(findings)
      .where(eq(findings.status, "open"))
      .orderBy(asc(findings.rule), asc(findings.login), asc(findings.resource));
    expect(rows.map((f) => `${f.rule} ${f.login} ${f.resource} ${f.severity}`)).toEqual([
      "ORPHANED_ACCOUNT sample-daniel org critical",
      "ORPHANED_ACCOUNT sample-lena org critical",
      "PRIVILEGE_CREEP sample-sofia repo:payments high",
      "PRIVILEGE_CREEP sample-sofia team:security medium",
      "STALE_ADMIN sample-tom org-admin high",
      "UNMAPPED_ACCOUNT sample-build-bot org high",
      "UNMAPPED_ACCOUNT sample-old-freelancer org high",
    ]);
    // Maya and Ravi have exactly what their roles allow.
    expect(rows.some((f) => f.login === "sample-maya" || f.login === "sample-ravi")).toBe(false);

    expect((await verifyAuditChain(db)).valid).toBe(true);
  });
});
