import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { employees, findings, githubMembers, githubRepoPermissions, githubTeamMemberships } from "../db/schema.js";
import type { DriftFinding, DriftInputs } from "./rules.js";

// The transaction object has the same query API as Db.
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export async function loadDriftInputs(tx: Tx): Promise<DriftInputs> {
  return {
    employees: await tx.select().from(employees),
    members: await tx.select().from(githubMembers),
    teamMemberships: await tx.select().from(githubTeamMemberships),
    repoPermissions: await tx.select().from(githubRepoPermissions),
  };
}

export interface DriftSummary {
  opened: number; // never seen before
  reopened: number; // was resolved, is back
  stillOpen: number; // already open, seen again
  resolved: number; // was open, not found any more
  totalOpen: number;
  [key: string]: number;
}

const keyOf = (f: { rule: string; login: string; resource: string }) => `${f.rule}|${f.login}|${f.resource}`;

// Make the findings table reflect the latest evaluation:
// upsert everything found now, resolve open findings that were not found.
export async function applyFindings(tx: Tx, found: DriftFinding[]): Promise<DriftSummary> {
  const existing = await tx
    .select({ id: findings.id, rule: findings.rule, login: findings.login, resource: findings.resource, status: findings.status })
    .from(findings);
  const existingByKey = new Map(existing.map((f) => [keyOf(f), f]));

  let opened = 0;
  let reopened = 0;
  let stillOpen = 0;
  for (const f of found) {
    const before = existingByKey.get(keyOf(f));
    if (!before) opened++;
    else if (before.status === "resolved") reopened++;
    else stillOpen++;
  }

  if (found.length > 0) {
    // ON CONFLICT on the unique (rule, login, resource): the same problem
    // keeps one row and its first_seen_at, however many runs see it.
    await tx
      .insert(findings)
      .values(
        found.map((f) => ({ rule: f.rule, login: f.login, resource: f.resource, severity: f.severity, details: f.details })),
      )
      .onConflictDoUpdate({
        target: [findings.rule, findings.login, findings.resource],
        set: {
          details: sql`excluded.details`,
          severity: sql`excluded.severity`,
          lastSeenAt: sql`now()`,
          status: "open",
          resolvedAt: null,
        },
      });
  }

  const foundKeys = new Set(found.map(keyOf));
  const toResolve = existing.filter((f) => f.status === "open" && !foundKeys.has(keyOf(f))).map((f) => f.id);
  if (toResolve.length > 0) {
    await tx
      .update(findings)
      .set({ status: "resolved", resolvedAt: sql`now()` })
      .where(and(inArray(findings.id, toResolve), eq(findings.status, "open")));
  }

  return { opened, reopened, stillOpen, resolved: toResolve.length, totalOpen: found.length };
}
