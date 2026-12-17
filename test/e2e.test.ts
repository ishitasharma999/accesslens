import { readFileSync } from "node:fs";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, pool } from "../src/db/client.js";
import { runDrift } from "../src/drift/run.js";
import { createGithubClient } from "../src/github/client.js";
import { syncGithub } from "../src/github/sync.js";
import { loadRolesPolicy } from "../src/policy/roles.js";
import { importRoster } from "../src/roster/import.js";
import { parseRoster } from "../src/roster/parse.js";
import { testApp } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { FakeGithub } from "./helpers/fake-github.js";
import { gql } from "./helpers/graphql.js";
import { userWithToken } from "./helpers/users.js";

// The whole product, end to end, the way it is used: the real roster file and
// policy, a GitHub org (faked at the HTTP level), the scheduled drift run,
// then a full review through GraphQL and a final audit verification.

const perms = (level: "read" | "write" | "admin") => ({
  pull: true,
  triage: level !== "read",
  push: level !== "read",
  maintain: level === "admin",
  admin: level === "admin",
});

function fakeOrg(): FakeGithub {
  return new FakeGithub()
    .on("/orgs/acme/members", [
      { login: "ishitasharma999", id: 1 },
      { login: "ishitasharmahs", id: 2 },
      { login: "random-contractor", id: 3 },
    ])
    .on("/orgs/acme/members?role=admin", [{ login: "ishitasharma999", id: 1 }])
    .on("/orgs/acme/teams", [{ slug: "engineering" }, { slug: "leads" }])
    .on("/orgs/acme/teams/engineering/members", [{ login: "ishitasharma999", id: 1 }, { login: "ishitasharmahs", id: 2 }])
    .on("/orgs/acme/teams/leads/members", [{ login: "ishitasharma999", id: 1 }])
    .on("/orgs/acme/repos?type=all", [{ name: "api" }])
    .on("/repos/acme/api/collaborators?affiliation=all", [
      { login: "ishitasharma999", permissions: perms("admin") },
      { login: "ishitasharmahs", permissions: perms("write") },
      { login: "random-contractor", permissions: perms("read") },
    ]);
}

const app = testApp();
let admin: Awaited<ReturnType<typeof userWithToken>>;
let reviewer: Awaited<ReturnType<typeof userWithToken>>;
let auditor: Awaited<ReturnType<typeof userWithToken>>;

beforeAll(async () => {
  await resetDb();
  admin = await userWithToken("admin");
  reviewer = await userWithToken("reviewer");
  auditor = await userWithToken("auditor");
});
afterAll(async () => {
  await pool.end();
});

describe("end to end", () => {
  it("1. imports the sample roster", async () => {
    const parsed = parseRoster(readFileSync("data/roster.sample.csv", "utf8"), loadRolesPolicy());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(await importRoster(db, parsed.rows)).toEqual({ inserted: 5, updated: 0, removed: 0 });
  });

  it("2. syncs the GitHub org", async () => {
    const octokit = createGithubClient("t", { fetch: fakeOrg().fetch, retry: { sleep: async () => {} } });
    expect(await syncGithub(db, octokit, "acme")).toEqual({ members: 3, teamMemberships: 3, repoPermissions: 3 });
  });

  it("3. a drift run finds the leaver and the unknown account", async () => {
    const result = await runDrift(pool, { runKey: "e2e", policy: loadRolesPolicy(), today: "2026-12-18" });
    expect(result.status).toBe("succeeded");

    const res = await gql(app, `{ findings(status: OPEN) { rule login resource severity } }`, {}, auditor.token);
    const found = res.data.findings.map((f: { rule: string; login: string }) => `${f.rule} ${f.login}`).sort();
    // The manager (ishitasharma999) is allowed admin and the leads team: no finding.
    expect(found).toEqual(["ORPHANED_ACCOUNT ishitasharmahs", "UNMAPPED_ACCOUNT random-contractor"]);
  });

  it("4. runs a full review campaign through GraphQL", async () => {
    const created = await gql(
      app,
      `mutation ($input: CreateCampaignInput!) { createCampaign(input: $input) { id progress { total } } }`,
      { input: { name: "Q4 2026", reviewerIds: [String(reviewer.user.id)] } },
      admin.token,
    );
    expect(created.errors).toBeUndefined();
    const campaignId = created.data.createCampaign.id;
    // 3 org memberships + 3 team memberships + 3 repo permissions
    expect(created.data.createCampaign.progress.total).toBe(9);

    const items = (await gql(app, `{ myReviewItems { id login employeeStatus } }`, {}, reviewer.token)).data.myReviewItems;
    for (const item of items) {
      const keep = item.employeeStatus === "active";
      const res = await gql(
        app,
        `mutation ($id: ID!, $d: ReviewDecision!, $j: String!) { decideReviewItem(itemId: $id, decision: $d, justification: $j) { id } }`,
        { id: item.id, d: keep ? "APPROVE" : "REVOKE", j: keep ? "Active employee, access matches role" : "Left the company or unknown" },
        reviewer.token,
      );
      expect(res.errors).toBeUndefined();
    }

    const closed = await gql(
      app,
      `mutation ($id: ID!) { closeCampaign(id: $id) { status progress { approved revoked } } }`,
      { id: campaignId },
      admin.token,
    );
    expect(closed.data.closeCampaign).toEqual({ status: "CLOSED", progress: { approved: 4, revoked: 5 } });
  });

  it("5. the audit trail is complete and intact", async () => {
    const verify = await request(app).get("/audit/verify").set("authorization", `Bearer ${auditor.token}`);
    expect(verify.body.valid).toBe(true);

    const log = await gql(app, `{ auditLog(limit: 200) { action } }`, {}, auditor.token);
    const actions = new Set(log.data.auditLog.map((e: { action: string }) => e.action));
    for (const expected of ["user.created", "roster.imported", "github.synced", "drift.completed", "campaign.created", "review.decided", "campaign.closed"]) {
      expect(actions).toContain(expected);
    }
  });
});
