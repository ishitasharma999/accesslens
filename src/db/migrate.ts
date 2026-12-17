import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

// Applies every SQL file in ./drizzle that has not run yet.
// Drizzle records applied migrations in the drizzle.__drizzle_migrations table,
// so running this twice is safe.
export async function runMigrations(databaseUrl: string, migrationsFolder = "drizzle"): Promise<void> {
  // A dedicated single connection, closed when done, so this works as a
  // one-off command and inside test setup.
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await migrate(drizzle(client), { migrationsFolder });
  } finally {
    await client.end();
  }
}
