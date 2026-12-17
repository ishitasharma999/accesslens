import { and, count, eq, gt } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { auditLog } from "../db/schema.js";

// Each explanation is a paid model call (several, with tool use). One GraphQL
// request can repeat a mutation under different aliases, and mutations run one
// after another, so without a cap a single request could trigger dozens of calls.
export const EXPLANATIONS_PER_HOUR = 20;

// Counted from the audit log entries explainRisk already writes.
export async function explanationsLeft(db: Db, actor: string, now = new Date()): Promise<number> {
  const since = new Date(now.getTime() - 60 * 60_000);
  const [row] = await db
    .select({ used: count() })
    .from(auditLog)
    .where(and(eq(auditLog.action, "finding.explained"), eq(auditLog.actor, actor), gt(auditLog.occurredAt, since)));
  return Math.max(0, EXPLANATIONS_PER_HOUR - (row?.used ?? 0));
}
