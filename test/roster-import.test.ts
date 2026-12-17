import { readFileSync } from "node:fs";
import { asc } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { db, pool } from "../src/db/client.js";
import { employees } from "../src/db/schema.js";
import { loadRolesPolicy } from "../src/policy/roles.js";
import { importRoster } from "../src/roster/import.js";
import { parseRoster, type RosterRow } from "../src/roster/parse.js";
import { resetDb } from "./helpers/db.js";

const row = (overrides: Partial<RosterRow>): RosterRow => ({
  name: "Test Person",
  email: "test@example.com",
  role: "engineer",
  status: "active",
  endDate: null,
  githubLogin: null,
  ...overrides,
});

beforeEach(resetDb);
afterAll(async () => {
  await pool.end();
});

describe("importRoster", () => {
  it("imports the sample roster file", async () => {
    const result = parseRoster(readFileSync("data/roster.sample.csv", "utf8"), loadRolesPolicy());
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const summary = await importRoster(db, result.rows);
    expect(summary).toEqual({ inserted: 5, updated: 0, removed: 0 });
  });

  it("inserts new people, updates known ones and removes people missing from the file", async () => {
    await importRoster(db, [
      row({ email: "a@example.com", githubLogin: "a-login" }),
      row({ email: "b@example.com" }),
    ]);

    const summary = await importRoster(db, [
      row({ email: "a@example.com", status: "terminated", endDate: "2026-12-01", githubLogin: "a-login" }),
      row({ email: "c@example.com" }),
    ]);

    expect(summary).toEqual({ inserted: 1, updated: 1, removed: 1 });
    const all = await db.select().from(employees).orderBy(asc(employees.email));
    expect(all.map((e) => [e.email, e.status, e.endDate])).toEqual([
      ["a@example.com", "terminated", "2026-12-01"],
      ["c@example.com", "active", null],
    ]);
  });

  it("lets a new person take a GitHub login freed by someone who left", async () => {
    await importRoster(db, [row({ email: "old@example.com", githubLogin: "shared" })]);
    const summary = await importRoster(db, [row({ email: "new@example.com", githubLogin: "shared" })]);

    expect(summary).toEqual({ inserted: 1, updated: 0, removed: 1 });
  });

  it("is all or nothing: a database error rolls back the whole import", async () => {
    await importRoster(db, [row({ email: "keep@example.com" })]);

    // Two rows claiming one login pass type checks but break the unique constraint.
    await expect(
      importRoster(db, [
        row({ email: "x@example.com", githubLogin: "dup" }),
        row({ email: "y@example.com", githubLogin: "dup" }),
      ]),
    ).rejects.toThrow();

    // The delete of keep@example.com inside the failed transaction was rolled back.
    const all = await db.select({ email: employees.email }).from(employees);
    expect(all).toEqual([{ email: "keep@example.com" }]);
  });
});
