import { createHash } from "node:crypto";
import { asc, desc, gt, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { auditLog } from "../db/schema.js";
import { canonicalJson } from "./canonical.js";

// The first row has no predecessor; it points at 64 zeros.
export const GENESIS_HASH = "0".repeat(64);

// Advisory lock id for audit writes (any fixed number, different from the drift lock).
const AUDIT_LOCK_KEY = 728_301_456;

export interface AuditEntry {
  actor: string;
  action: string;
  entityType: string;
  entityId: string;
  data?: Record<string, unknown>;
}

// The fields that are hashed. occurredAt is part of it, so timestamps cannot
// be changed either. The row id is not: the chain itself (prev_hash) fixes the order.
function contentOf(row: { occurredAt: Date; actor: string; action: string; entityType: string; entityId: string; data: unknown }) {
  return {
    occurredAt: row.occurredAt.toISOString(),
    actor: row.actor,
    action: row.action,
    entityType: row.entityType,
    entityId: row.entityId,
    data: row.data,
  };
}

// hash = sha256(prev_hash + canonical JSON of the content)
export function computeHash(prevHash: string, content: ReturnType<typeof contentOf>): string {
  return createHash("sha256").update(prevHash).update(canonicalJson(content)).digest("hex");
}

// Append one entry. Must run inside the caller's transaction, so the action and
// its audit record commit (or roll back) together.
export async function appendAudit(tx: Tx, entry: AuditEntry): Promise<{ id: number; hash: string }> {
  // Serialize all audit writers. Without this, two transactions could both read
  // the same last hash and both append after it: a fork. The lock is held until
  // this transaction commits, so the next writer sees our row as the last one.
  // (The unique prev_hash constraint would also reject a fork; the lock makes
  // writers wait instead of fail.)
  await tx.execute(sql`select pg_advisory_xact_lock(${AUDIT_LOCK_KEY})`);

  const [last] = await tx.select({ hash: auditLog.hash }).from(auditLog).orderBy(desc(auditLog.id)).limit(1);
  const prevHash = last?.hash ?? GENESIS_HASH;

  // Millisecond precision: exactly what a JS Date holds and Postgres stores,
  // so the value read back during verification is identical.
  const occurredAt = new Date();
  const data = entry.data ?? {};
  const hash = computeHash(prevHash, contentOf({ ...entry, occurredAt, data }));

  const [row] = await tx
    .insert(auditLog)
    .values({ ...entry, data, occurredAt, prevHash, hash })
    .returning({ id: auditLog.id, hash: auditLog.hash });
  return row!;
}

// For actions that are not already in a transaction (for example a login).
export async function recordAudit(db: Db, entry: AuditEntry) {
  return db.transaction((tx) => appendAudit(tx, entry));
}

export type VerifyResult =
  | { valid: true; checked: number; headHash: string }
  | { valid: false; checked: number; firstBrokenId: number; reason: string };

// Walk the whole chain in id order and recompute every hash.
// Reads in pages of 1000 (keyset pagination on id), so memory stays flat
// however long the log gets.
export async function verifyAuditChain(db: Db, pageSize = 1000): Promise<VerifyResult> {
  let expectedPrev = GENESIS_HASH;
  let lastId = 0;
  let checked = 0;

  for (;;) {
    const page = await db.select().from(auditLog).where(gt(auditLog.id, lastId)).orderBy(asc(auditLog.id)).limit(pageSize);
    if (page.length === 0) break;

    for (const row of page) {
      // A deleted, inserted or reordered row breaks the link to the previous one.
      if (row.prevHash !== expectedPrev) {
        return { valid: false, checked, firstBrokenId: row.id, reason: "prev_hash does not match the previous entry" };
      }
      // An edited row no longer matches its own hash.
      if (computeHash(row.prevHash, contentOf(row)) !== row.hash) {
        return { valid: false, checked, firstBrokenId: row.id, reason: "hash does not match the entry's content" };
      }
      expectedPrev = row.hash;
      lastId = row.id;
      checked++;
    }
  }

  // The latest hash. Recording it somewhere outside this database (a ticket,
  // a log service) also lets you detect rows deleted from the end of the chain.
  return { valid: true, checked, headHash: expectedPrev };
}
