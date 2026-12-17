import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type pg from "pg";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { driftRuns } from "../db/schema.js";
import { appendAudit } from "../audit/log.js";
import { retry, type RetryConfig } from "../lib/retry.js";
import type { RolesPolicy } from "../policy/roles.js";
import { evaluateDrift } from "./rules.js";
import { applyFindings, loadDriftInputs, type DriftSummary } from "./store.js";

// Any fixed 64-bit number, shared by every instance of the app.
// Postgres advisory locks are named by numbers, not strings.
export const DRIFT_LOCK_KEY = 728_301_455;

export type DriftRunResult =
  | { status: "succeeded"; runId: number; summary: DriftSummary }
  | { status: "skipped_duplicate"; runId: number } // this run_key already succeeded
  | { status: "skipped_locked" }; // another instance is running right now

export interface RunDriftOptions {
  runKey: string;
  policy: RolesPolicy;
  today?: string; // YYYY-MM-DD, defaults to the current UTC date
  retry?: Partial<RetryConfig>;
  // Runs after the lock is taken, before evaluating (the scheduler uses it for the GitHub sync).
  prepare?: () => Promise<void>;
}

export async function runDrift(pool: pg.Pool, options: RunDriftOptions): Promise<DriftRunResult> {
  // Session-level advisory locks belong to one connection, so take one connection
  // from the pool and run everything on it.
  const client = await pool.connect();
  try {
    const { rows } = await client.query<{ locked: boolean }>("select pg_try_advisory_lock($1) as locked", [DRIFT_LOCK_KEY]);
    if (!rows[0]?.locked) {
      return { status: "skipped_locked" };
    }

    try {
      return await runLocked(drizzle(client, { schema }), options);
    } finally {
      await client.query("select pg_advisory_unlock($1)", [DRIFT_LOCK_KEY]);
    }
  } finally {
    client.release();
  }
}

async function runLocked(db: Db, options: RunDriftOptions): Promise<DriftRunResult> {
  // Idempotency: a run_key that already succeeded is never run again.
  const [previous] = await db.select().from(driftRuns).where(eq(driftRuns.runKey, options.runKey));
  if (previous?.status === "succeeded") {
    return { status: "skipped_duplicate", runId: previous.id };
  }

  // New key: insert. Failed (or crashed while 'running') key: take it over.
  // We hold the lock, so a 'running' row here can only be from a crashed process.
  const [run] = await db
    .insert(driftRuns)
    .values({ runKey: options.runKey, status: "running" })
    .onConflictDoUpdate({
      target: driftRuns.runKey,
      set: { status: "running", error: null, startedAt: sql`now()`, finishedAt: null },
    })
    .returning({ id: driftRuns.id });
  const runId = run!.id;

  try {
    if (options.prepare) {
      await options.prepare();
    }

    const today = options.today ?? new Date().toISOString().slice(0, 10);
    const summary = await retry(
      async () => {
        await db.update(driftRuns).set({ attempts: sql`${driftRuns.attempts} + 1` }).where(eq(driftRuns.id, runId));
        // Read and write in one transaction: findings always match one consistent snapshot.
        return db.transaction(async (tx) => {
          const inputs = await loadDriftInputs(tx);
          const found = evaluateDrift(inputs, options.policy, today);
          const summary = await applyFindings(tx, found);
          await appendAudit(tx, {
            actor: "system:drift",
            action: "drift.completed",
            entityType: "drift_run",
            entityId: options.runKey,
            data: summary,
          });
          return summary;
        });
      },
      {
        attempts: 3,
        baseDelayMs: 2000,
        onRetry: (err, attempt, delayMs) =>
          console.warn(`drift ${options.runKey}: attempt ${attempt} failed (${(err as Error).message}), retrying in ${delayMs}ms`),
        ...options.retry,
      },
    );

    await db
      .update(driftRuns)
      .set({ status: "succeeded", finishedAt: sql`now()`, summary })
      .where(eq(driftRuns.id, runId));
    return { status: "succeeded", runId, summary };
  } catch (err) {
    await db
      .update(driftRuns)
      .set({ status: "failed", finishedAt: sql`now()`, error: (err as Error).message })
      .where(eq(driftRuns.id, runId));
    throw err;
  }
}
