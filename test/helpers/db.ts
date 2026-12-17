import { sql } from "drizzle-orm";
import { db } from "../../src/db/client.js";

// Empty every app table (not the migrations table) so each test starts clean.
// TRUNCATE is much faster than DELETE and RESTART IDENTITY resets serial ids.
export async function resetDb(): Promise<void> {
  await db.execute(sql`
    truncate table employees, github_members, github_team_memberships, github_repo_permissions, findings, drift_runs
    restart identity cascade
  `);
}
