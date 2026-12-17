import { and, count, eq, gt } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { auditLog } from "../db/schema.js";

// After this many failed logins for one email within the window, further
// attempts for that email are refused without checking the password.
export const MAX_FAILED_LOGINS = 5;
export const LOCKOUT_WINDOW_MS = 15 * 60_000;

// Failed logins are already in the audit log (action auth.login_failed,
// entity_id = the email), so the lockout needs no table of its own.
export async function isLockedOut(db: Db, email: string, now = new Date()): Promise<boolean> {
  const since = new Date(now.getTime() - LOCKOUT_WINDOW_MS);
  const [row] = await db
    .select({ failures: count() })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.action, "auth.login_failed"),
        eq(auditLog.entityId, email.trim().toLowerCase()),
        gt(auditLog.occurredAt, since),
      ),
    );
  return (row?.failures ?? 0) >= MAX_FAILED_LOGINS;
}
