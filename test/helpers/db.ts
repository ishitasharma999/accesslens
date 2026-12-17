import { sql } from "drizzle-orm";
import { db } from "../../src/db/client.js";

// Empty every app table so each test starts clean. The table list is read
// from Postgres, so new tables from later migrations are included
// automatically. Drizzle's own migrations table lives in the "drizzle" schema
// and is not touched. TRUNCATE is much faster than DELETE, and
// RESTART IDENTITY resets serial ids.
export async function resetDb(): Promise<void> {
  const result = await db.execute<{ tablename: string }>(
    sql`select tablename from pg_tables where schemaname = 'public'`,
  );
  const tables = result.rows.map((r) => `"${r.tablename}"`).join(", ");
  if (tables) {
    await db.execute(sql.raw(`truncate table ${tables} restart identity cascade`));
  }
}
