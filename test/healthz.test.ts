import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { pool } from "../src/db/client.js";
import { testApp } from "./helpers/app.js";

afterAll(async () => {
  await pool.end();
});

describe("GET /healthz", () => {
  it("returns 200 when the real test database answers", async () => {
    const res = await request(testApp()).get("/healthz");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok", db: "ok" });
  });

  it("returns 503 when the database is down", async () => {
    const failingPing = async () => {
      throw new Error("connection refused");
    };
    const res = await request(testApp({ pingDb: failingPing })).get("/healthz");

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: "degraded", db: "down" });
  });
});

describe("unknown routes", () => {
  it("return a JSON 404", async () => {
    const res = await request(testApp()).get("/does-not-exist");

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "not_found" });
  });
});
