import { sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { db, pool } from "../src/db/client.js";
import { employees } from "../src/db/schema.js";

afterAll(async () => {
  await pool.end();
});

describe("database schema", () => {
  it("has the step 2 tables after migrations", async () => {
    const result = await db.execute<{ table_name: string }>(sql`
      select table_name from information_schema.tables
      where table_schema = 'public' order by table_name
    `);
    const names = result.rows.map((r) => r.table_name);

    expect(names).toEqual(
      expect.arrayContaining(["employees", "github_members", "github_repo_permissions", "github_team_memberships"]),
    );
  });

  it("rejects an invalid employee status through the CHECK constraint", async () => {
    await expect(
      db.insert(employees).values({ email: "x@example.com", name: "X", role: "engineer", status: "on_holiday" }),
    ).rejects.toThrow();
  });
});
