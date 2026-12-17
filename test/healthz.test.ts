import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { pingDb, pool } from "../src/db/client.js";

afterAll(async () => {
  await pool.end();
});

describe("GET /healthz", () => {
  it("returns 200 when the real test database answers", async () => {
    const res = await request(createApp({ pingDb })).get("/healthz");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok", db: "ok" });
  });

  it("returns 503 when the database is down", async () => {
    const failingPing = async () => {
      throw new Error("connection refused");
    };
    const res = await request(createApp({ pingDb: failingPing })).get("/healthz");

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: "degraded", db: "down" });
  });
});

describe("unknown routes", () => {
  it("return a JSON 404", async () => {
    const res = await request(createApp({ pingDb })).get("/does-not-exist");

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "not_found" });
  });
});
