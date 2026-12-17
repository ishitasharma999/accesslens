import { inArray, notInArray, sql } from "drizzle-orm";
import { appendAudit } from "../audit/log.js";
import type { Db } from "../db/client.js";
import { employees } from "../db/schema.js";
import type { RosterRow } from "./parse.js";

export interface ImportSummary {
  inserted: number;
  updated: number;
  removed: number;
}

// The CSV is the full HR roster, so the table is made to match it exactly:
// new emails are inserted, known emails updated, emails missing from the file removed.
// Everything happens in one transaction: either the whole roster is applied or none of it.
export async function importRoster(db: Db, rows: RosterRow[], actor = "system:cli"): Promise<ImportSummary> {
  return db.transaction(async (tx) => {
    const emails = rows.map((r) => r.email);

    // Which of these emails exist already? Lets us report inserted vs updated.
    const existing =
      emails.length === 0
        ? []
        : await tx.select({ email: employees.email }).from(employees).where(inArray(employees.email, emails));
    const existingEmails = new Set(existing.map((e) => e.email));

    // Remove people no longer in the roster first, so their github_login is
    // free before a new row claims it (github_login is unique).
    const removed =
      emails.length === 0
        ? await tx.delete(employees).returning({ id: employees.id })
        : await tx.delete(employees).where(notInArray(employees.email, emails)).returning({ id: employees.id });

    if (rows.length > 0) {
      await tx
        .insert(employees)
        .values(rows)
        .onConflictDoUpdate({
          target: employees.email,
          // "excluded" is the row we tried to insert.
          set: {
            name: sql`excluded.name`,
            role: sql`excluded.role`,
            status: sql`excluded.status`,
            endDate: sql`excluded.end_date`,
            githubLogin: sql`excluded.github_login`,
            updatedAt: sql`now()`,
          },
        });
    }

    const summary = {
      inserted: rows.length - existingEmails.size,
      updated: existingEmails.size,
      removed: removed.length,
    };
    await appendAudit(tx, { actor, action: "roster.imported", entityType: "roster", entityId: "hr", data: summary });
    return summary;
  });
}
