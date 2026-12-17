import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import { config } from "../config.js";
import * as schema from "./schema.js";

// One connection pool for the whole process. Each query borrows a
// connection and returns it, so we never open a connection per request.
export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 10,
  // Fail fast instead of hanging if the database is unreachable.
  connectionTimeoutMillis: 5000,
});

// If Postgres restarts or drops an idle connection, the pool emits 'error'.
// An 'error' event with no listener crashes the whole Node process, so we log
// it instead. The pool discards the broken connection and opens a new one
// on the next query, and /healthz reports 503 until the database is back.
pool.on("error", (err) => {
  console.error("postgres pool: idle client error", err.message);
});

export const db = drizzle(pool, { schema });
// The query API, whether it runs on the pool or on one borrowed connection.
export type Db = NodePgDatabase<typeof schema>;
// The object a transaction callback receives: same query API, one connection.
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// Cheapest possible query: proves we can reach Postgres and run SQL.
export async function pingDb(): Promise<void> {
  await pool.query("select 1");
}
