import { createHmac } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { db, pool } from "../src/db/client.js";
import { githubMembers, githubRepoPermissions, githubTeamMemberships, webhookDeliveries } from "../src/db/schema.js";
import { createGithubClient } from "../src/github/client.js";
import { verifySignature } from "../src/webhooks/signature.js";
import { testApp } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { FakeGithub } from "./helpers/fake-github.js";

const SECRET = "webhook-secret-for-tests-0123456789";

function sign(body: string, secret = SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function appWith(gh: FakeGithub, rateLimit = 1000) {
  return testApp({
    webhookSecret: SECRET,
    github: { octokit: createGithubClient("t", { fetch: gh.fetch, retry: { sleep: async () => {} } }), org: "acme" },
    webhookRateLimitPerMinute: rateLimit,
  });
}

function deliver(app: ReturnType<typeof testApp>, event: string, payload: object, deliveryId: string, signature?: string) {
  const body = JSON.stringify(payload);
  return request(app)
    .post("/webhooks/github")
    .set("content-type", "application/json")
    .set("x-github-event", event)
    .set("x-github-delivery", deliveryId)
    .set("x-hub-signature-256", signature ?? sign(body))
    .send(body);
}

const collaborators = [
  { login: "Ann", permissions: { admin: false, maintain: false, push: true, triage: true, pull: true } },
  { login: "outsider", permissions: { pull: true } },
];

beforeEach(resetDb);
afterAll(async () => {
  await pool.end();
});

describe("verifySignature", () => {
  it("accepts the right HMAC and rejects anything else", () => {
    const body = Buffer.from('{"a":1}');
    expect(verifySignature(body, sign('{"a":1}'), SECRET)).toBe(true);
    expect(verifySignature(body, sign('{"a":1}', "wrong-secret"), SECRET)).toBe(false);
    expect(verifySignature(body, "sha256=short", SECRET)).toBe(false);
    expect(verifySignature(body, undefined, SECRET)).toBe(false);
    expect(verifySignature(body, sign('{"a":1}').replace("sha256=", "sha1="), SECRET)).toBe(false);
  });
});

describe("POST /webhooks/github", () => {
  it("rejects a missing or wrong signature with 401 and records nothing", async () => {
    const app = appWith(new FakeGithub());
    const res = await deliver(app, "ping", { zen: "hi" }, "d1", sign("{}", "not-the-secret"));
    expect(res.status).toBe(401);

    const noSig = await request(app)
      .post("/webhooks/github")
      .set("content-type", "application/json")
      .set("x-github-event", "ping")
      .set("x-github-delivery", "d2")
      .send("{}");
    expect(noSig.status).toBe(401);
    expect(await db.select().from(webhookDeliveries)).toHaveLength(0);
  });

  it("verifies the raw bytes: the same JSON with different whitespace fails", async () => {
    const app = appWith(new FakeGithub());
    const signed = '{"zen":"hi"}';
    const sent = '{ "zen": "hi" }';
    const res = await request(app)
      .post("/webhooks/github")
      .set("content-type", "application/json")
      .set("x-github-event", "ping")
      .set("x-github-delivery", "d1")
      .set("x-hub-signature-256", sign(signed))
      .send(sent);
    expect(res.status).toBe(401);
  });

  it("answers 503 when no webhook secret is configured", async () => {
    const res = await request(testApp()).post("/webhooks/github").set("content-type", "application/json").send("{}");
    expect(res.status).toBe(503);
  });

  it("member event: resyncs that repo's collaborators", async () => {
    await db.insert(githubRepoPermissions).values([
      { repo: "api", login: "old-collaborator", permission: "admin" },
      { repo: "web", login: "untouched", permission: "read" },
    ]);
    const gh = new FakeGithub().on("/repos/acme/api/collaborators?affiliation=all", collaborators);

    const res = await deliver(appWith(gh), "member", { action: "added", repository: { name: "api" } }, "d1");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "processed", detail: "repo api: 2 permissions" });
    const rows = await db.select().from(githubRepoPermissions).orderBy(asc(githubRepoPermissions.login));
    expect(rows.map((r) => `${r.repo} ${r.login} ${r.permission}`)).toEqual([
      "api ann write",
      "api outsider read",
      "web untouched read", // other repos are not touched
    ]);
  });

  it("membership event: resyncs that team", async () => {
    await db.insert(githubTeamMemberships).values({ teamSlug: "engineering", login: "removed-person" });
    const gh = new FakeGithub().on("/orgs/acme/teams/engineering/members", [{ login: "Ann", id: 1 }]);

    const res = await deliver(appWith(gh), "membership", { action: "removed", team: { slug: "engineering" } }, "d1");

    expect(res.body.status).toBe("processed");
    expect((await db.select().from(githubTeamMemberships)).map((t) => t.login)).toEqual(["ann"]);
  });

  it("organization member_removed: removes the member and their access", async () => {
    await db.insert(githubMembers).values({ login: "bob", githubId: 2, orgRole: "member" });
    await db.insert(githubTeamMemberships).values({ teamSlug: "engineering", login: "bob" });
    await db.insert(githubRepoPermissions).values({ repo: "api", login: "bob", permission: "write" });
    const gh = new FakeGithub(); // membership lookup returns 404: not a member any more

    const res = await deliver(appWith(gh), "organization", { action: "member_removed", membership: { user: { login: "Bob" } } }, "d1");

    expect(res.body).toEqual({ status: "processed", detail: "member bob: removed" });
    expect(await db.select().from(githubMembers)).toHaveLength(0);
    expect(await db.select().from(githubTeamMemberships)).toHaveLength(0);
    expect(await db.select().from(githubRepoPermissions)).toHaveLength(0);
  });

  it("organization member_added: stores the member with their role", async () => {
    const gh = new FakeGithub().on("/orgs/acme/memberships/carol", {
      state: "active",
      role: "admin",
      user: { login: "Carol", id: 3 },
    } as unknown as unknown[]);

    await deliver(appWith(gh), "organization", { action: "member_added", membership: { user: { login: "carol" } } }, "d1");

    expect(await db.select().from(githubMembers)).toEqual([expect.objectContaining({ login: "carol", orgRole: "admin" })]);
  });

  it("deduplicates by X-GitHub-Delivery: the same delivery is processed once", async () => {
    const gh = new FakeGithub().on("/repos/acme/api/collaborators?affiliation=all", collaborators);
    const app = appWith(gh);
    const payload = { action: "added", repository: { name: "api" } };

    const first = await deliver(app, "member", payload, "same-id");
    const second = await deliver(app, "member", payload, "same-id");

    expect(first.body.status).toBe("processed");
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ status: "duplicate" });
    expect(gh.calls).toHaveLength(1); // GitHub was only called for the first one
    const [row] = await db.select().from(webhookDeliveries);
    expect(row).toMatchObject({ deliveryId: "same-id", event: "member", action: "added", status: "processed", attempts: 1 });
  });

  it("deduplicates concurrent copies of the same delivery", async () => {
    const gh = new FakeGithub().on("/repos/acme/api/collaborators?affiliation=all", collaborators);
    const app = appWith(gh);
    const payload = { action: "added", repository: { name: "api" } };

    const results = await Promise.all([1, 2, 3].map(() => deliver(app, "member", payload, "race-id")));

    expect(results.filter((r) => r.body.status === "processed")).toHaveLength(1);
    expect(results.filter((r) => r.body.status === "duplicate")).toHaveLength(2);
  });

  it("a failed delivery is marked failed and processed again when redelivered", async () => {
    const gh = new FakeGithub()
      .on("/repos/acme/api/collaborators?affiliation=all", collaborators)
      .failNext("/repos/acme/api/collaborators?affiliation=all", { status: 403 });
    const app = appWith(gh);
    const payload = { action: "added", repository: { name: "api" } };

    const first = await deliver(app, "member", payload, "d1");
    expect(first.status).toBe(500);
    expect((await db.select().from(webhookDeliveries))[0]).toMatchObject({ status: "failed", attempts: 1 });

    const redelivered = await deliver(app, "member", payload, "d1");
    expect(redelivered.body.status).toBe("processed");
    expect((await db.select().from(webhookDeliveries))[0]).toMatchObject({ status: "processed", attempts: 2, error: null });
  });

  it("records unhandled events and ping as ignored", async () => {
    const app = appWith(new FakeGithub());
    expect((await deliver(app, "ping", { zen: "hi" }, "p1")).body.status).toBe("ignored");
    expect((await deliver(app, "push", { ref: "refs/heads/main" }, "p2")).body.status).toBe("ignored");
    const rows = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.status, "ignored"));
    expect(rows).toHaveLength(2);
  });

  it("rate limits with 429 and RateLimit headers", async () => {
    const app = appWith(new FakeGithub(), 2);
    await deliver(app, "ping", {}, "r1");
    await deliver(app, "ping", {}, "r2");
    const third = await deliver(app, "ping", {}, "r3");

    expect(third.status).toBe(429);
    expect(third.headers["ratelimit-policy"]).toBeDefined();
  });

  it("rejects valid signatures with missing GitHub headers or invalid JSON", async () => {
    const app = appWith(new FakeGithub());
    const noDelivery = await request(app)
      .post("/webhooks/github")
      .set("content-type", "application/json")
      .set("x-github-event", "ping")
      .set("x-hub-signature-256", sign("{}"))
      .send("{}");
    expect(noDelivery.status).toBe(400);

    const badJson = await request(app)
      .post("/webhooks/github")
      .set("content-type", "application/json")
      .set("x-github-event", "ping")
      .set("x-github-delivery", "j1")
      .set("x-hub-signature-256", sign("{not json"))
      .send("{not json");
    expect(badJson.status).toBe(400);
  });
});
