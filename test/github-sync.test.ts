import { asc } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { db, pool } from "../src/db/client.js";
import { githubMembers, githubRepoPermissions, githubTeamMemberships } from "../src/db/schema.js";
import { createGithubClient } from "../src/github/client.js";
import { highestPermission } from "../src/github/snapshot.js";
import { syncGithub } from "../src/github/sync.js";
import { FakeGithub } from "./helpers/fake-github.js";
import { resetDb } from "./helpers/db.js";

// A small org: 3 members over 2 pages, one admin, one team, two repos.
function fakeOrg(): FakeGithub {
  return new FakeGithub()
    .on("/orgs/acme/members", [{ login: "Alice", id: 1 }, { login: "bob", id: 2 }], [{ login: "carol", id: 3 }])
    .on("/orgs/acme/members?role=admin", [{ login: "Alice", id: 1 }])
    .on("/orgs/acme/teams", [{ slug: "engineering" }])
    .on("/orgs/acme/teams/engineering/members", [{ login: "bob", id: 2 }, { login: "carol", id: 3 }])
    .on("/orgs/acme/repos?type=all", [{ name: "api" }], [{ name: "web" }])
    .on("/repos/acme/api/collaborators?affiliation=all", [
      { login: "Alice", permissions: { admin: true, maintain: true, push: true, triage: true, pull: true } },
      { login: "bob", permissions: { admin: false, maintain: false, push: true, triage: true, pull: true } },
    ])
    .on("/repos/acme/web/collaborators?affiliation=all", [
      { login: "outside-dev", permissions: { admin: false, maintain: false, push: false, triage: false, pull: true } },
    ]);
}

const noWait = { sleep: async () => {} };

beforeEach(resetDb);
afterAll(async () => {
  await pool.end();
});

describe("syncGithub", () => {
  it("follows pagination, lowercases logins and stores the snapshot", async () => {
    const gh = fakeOrg();
    const summary = await syncGithub(db, createGithubClient("t", { fetch: gh.fetch, retry: noWait }), "acme");

    expect(summary).toEqual({ members: 3, teamMemberships: 2, repoPermissions: 3 });
    // Page 2 of members and of repos was requested.
    expect(gh.calls).toContain("/orgs/acme/members#2");
    expect(gh.calls).toContain("/orgs/acme/repos?type=all#2");

    const members = await db.select().from(githubMembers).orderBy(asc(githubMembers.login));
    expect(members.map((m) => [m.login, m.orgRole])).toEqual([
      ["alice", "admin"],
      ["bob", "member"],
      ["carol", "member"],
    ]);

    const perms = await db.select().from(githubRepoPermissions).orderBy(asc(githubRepoPermissions.login));
    expect(perms.map((p) => [p.repo, p.login, p.permission])).toEqual([
      ["api", "alice", "admin"],
      ["api", "bob", "write"],
      ["web", "outside-dev", "read"],
    ]);

    const teams = await db.select().from(githubTeamMemberships);
    expect(teams).toHaveLength(2);
  });

  it("replaces the previous snapshot: removed access disappears", async () => {
    await syncGithub(db, createGithubClient("t", { fetch: fakeOrg().fetch, retry: noWait }), "acme");

    // bob left the org and lost repo access.
    const after = fakeOrg()
      .on("/orgs/acme/members", [{ login: "Alice", id: 1 }, { login: "carol", id: 3 }])
      .on("/orgs/acme/teams/engineering/members", [{ login: "carol", id: 3 }])
      .on("/repos/acme/api/collaborators?affiliation=all", [
        { login: "Alice", permissions: { admin: true, maintain: true, push: true, triage: true, pull: true } },
      ]);
    const summary = await syncGithub(db, createGithubClient("t", { fetch: after.fetch, retry: noWait }), "acme");

    expect(summary).toEqual({ members: 2, teamMemberships: 1, repoPermissions: 2 });
    const logins = (await db.select().from(githubMembers)).map((m) => m.login).sort();
    expect(logins).toEqual(["alice", "carol"]);
  });

  it("keeps the old snapshot if GitHub fails partway through", async () => {
    await syncGithub(db, createGithubClient("t", { fetch: fakeOrg().fetch, retry: noWait }), "acme");

    // Teams endpoint returns 403 (no permission): not retried, sync aborts.
    const broken = fakeOrg().failNext("/orgs/acme/teams", { status: 403 });
    await expect(
      syncGithub(db, createGithubClient("t", { fetch: broken.fetch, retry: noWait }), "acme"),
    ).rejects.toMatchObject({ status: 403 });

    expect(await db.select().from(githubMembers)).toHaveLength(3);
    expect(await db.select().from(githubRepoPermissions)).toHaveLength(3);
  });

  it("survives a transient 503 in the middle of pagination", async () => {
    const gh = fakeOrg().failNext("/orgs/acme/repos?type=all", { status: 503 });
    const summary = await syncGithub(db, createGithubClient("t", { fetch: gh.fetch, retry: noWait }), "acme");
    expect(summary.repoPermissions).toBe(3);
  });
});

describe("highestPermission", () => {
  it("maps GitHub permission flags to the highest level", () => {
    expect(highestPermission({ pull: true, triage: true, push: true })).toBe("write");
    expect(highestPermission({ pull: true })).toBe("read");
    expect(highestPermission({})).toBeNull();
  });
});
