import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { verifyAuditChain } from "../src/audit/log.js";
import { db, pool } from "../src/db/client.js";
import { testApp } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { gql } from "./helpers/graphql.js";
import { userWithToken } from "./helpers/users.js";

beforeEach(resetDb);
afterAll(async () => {
  await pool.end();
});

describe("home page", () => {
  it("serves the guide as HTML with a strict Content-Security-Policy", async () => {
    const res = await request(testApp()).get("/");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/text\/html/);
    expect(res.text).toContain("<h1>AccessLens</h1>");
    expect(res.text).toContain("Start demo");
    const csp = res.headers["content-security-policy"];
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it("serves the page's CSS and JS", async () => {
    const app = testApp();
    const css = await request(app).get("/assets/guide.css");
    const js = await request(app).get("/assets/guide.js");

    expect(css.status).toBe(200);
    expect(css.headers["content-type"]).toMatch(/text\/css/);
    expect(js.status).toBe(200);
    expect(js.headers["content-type"]).toMatch(/javascript/);
  });

  it("does not list the assets folder or serve files outside it", async () => {
    const app = testApp();
    expect((await request(app).get("/assets/")).status).toBe(404);
    expect((await request(app).get("/assets/..%2Findex.html")).status).toBe(404);
    expect((await request(app).get("/assets/..%2F..%2Fpackage.json")).status).toBe(404);
  });
});

describe("GraphiQL", () => {
  it("opens with the guide and example queries", async () => {
    const res = await request(testApp()).get("/graphql").set("accept", "text/html");

    expect(res.status).toBe(200);
    expect(res.text).toContain("Welcome to the AccessLens API");
    expect(res.text).toContain("OpenFindings");
  });
});

describe("demo session", () => {
  it("is reported as disabled and refuses sessions when no demo user is configured", async () => {
    const app = testApp();

    expect((await request(app).get("/demo")).body).toEqual({ enabled: false });
    const res = await request(app).post("/demo/session");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "demo_disabled" });
  });

  it("hands out a working token for the configured auditor, and audits it", async () => {
    const { user } = await userWithToken("auditor", "demo@example.com");
    const app = testApp({ demoUserEmail: "Demo@Example.com" });

    expect((await request(app).get("/demo")).body).toEqual({ enabled: true });
    const res = await request(app).post("/demo/session");

    expect(res.status).toBe(200);
    expect(res.body.user).toEqual({ name: user.name, role: "AUDITOR" });
    expect(JSON.stringify(res.body)).not.toContain("passwordHash");

    // The token works and is the auditor: it can read findings...
    const me = await gql(app, "{ me { email role } findings { id } }", {}, res.body.token);
    expect(me.data.me).toEqual({ email: "demo@example.com", role: "AUDITOR" });
    expect(me.data.findings).toEqual([]);

    // ...but cannot do admin things.
    const create = await gql(
      app,
      `mutation { createUser(input: { email: "x@example.com", name: "Xavier", password: "a long enough password", role: ADMIN }) { id } }`,
      {},
      res.body.token,
    );
    expect(create.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");

    const verify = await verifyAuditChain(db);
    expect(verify.valid).toBe(true);
    expect(verify.checked).toBeGreaterThanOrEqual(2); // user created + demo session
  });

  it("refuses to hand out an admin or reviewer, even if configured", async () => {
    await userWithToken("admin", "boss@example.com");
    await userWithToken("reviewer", "rev@example.com");

    for (const email of ["boss@example.com", "rev@example.com", "nobody@example.com"]) {
      const res = await request(testApp({ demoUserEmail: email })).post("/demo/session");
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: "demo_unavailable" });
    }
  });
});
