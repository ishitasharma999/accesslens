import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  employees,
  githubMembers,
  githubRepoPermissions,
  githubTeamMemberships,
  reviewCampaigns,
  reviewItems,
  users,
  type ReviewDecision,
} from "../db/schema.js";
import { appendAudit } from "../audit/log.js";
import { AppError } from "../lib/errors.js";

export const MIN_JUSTIFICATION_LENGTH = 10;

// Every current grant, flattened to (login, resource, access).
async function currentGrants(tx: Db) {
  const members = await tx.select().from(githubMembers);
  const teams = await tx.select().from(githubTeamMemberships);
  const repos = await tx.select().from(githubRepoPermissions);
  return [
    ...members.map((m) => ({ login: m.login, resource: "org", access: m.orgRole as string })),
    ...teams.map((t) => ({ login: t.login, resource: `team:${t.teamSlug}`, access: "member" })),
    ...repos.map((r) => ({ login: r.login, resource: `repo:${r.repo}`, access: r.permission as string })),
  ];
}

// Create a campaign and freeze a copy of all current access into it.
// Each login's grants all go to the same reviewer (so one person judges a
// person's whole access), spread round-robin over the given reviewers.
export async function createCampaign(
  db: Db,
  input: { name: string; createdBy: number; reviewerIds: number[] },
): Promise<{ campaignId: number; items: number }> {
  const name = input.name.trim();
  if (!name) throw new AppError("Campaign name is required", "BAD_USER_INPUT");
  const reviewerIds = [...new Set(input.reviewerIds)];
  if (reviewerIds.length === 0) throw new AppError("At least one reviewer is required", "BAD_USER_INPUT");

  return db.transaction(async (tx) => {
    // Reviewers must exist and be allowed to review (auditors are read-only).
    const reviewers = await tx.select({ id: users.id, role: users.role }).from(users).where(inArray(users.id, reviewerIds));
    const valid = reviewers.filter((r) => r.role === "reviewer" || r.role === "admin").map((r) => r.id);
    const invalid = reviewerIds.filter((id) => !valid.includes(id));
    if (invalid.length > 0) {
      throw new AppError(`Not valid reviewers (must be reviewer or admin users): ${invalid.join(", ")}`, "BAD_USER_INPUT");
    }

    const grants = await currentGrants(tx);
    if (grants.length === 0) {
      throw new AppError("There is no access to review; run a GitHub sync first", "BAD_USER_INPUT");
    }

    const [campaign] = await tx.insert(reviewCampaigns).values({ name, createdBy: input.createdBy }).returning();

    const roster = await tx.select().from(employees);
    const employeeByLogin = new Map(roster.filter((e) => e.githubLogin).map((e) => [e.githubLogin!, e]));

    const logins = [...new Set(grants.map((g) => g.login))].sort();
    const reviewerByLogin = new Map(logins.map((login, i) => [login, reviewerIds[i % reviewerIds.length]!]));

    await tx.insert(reviewItems).values(
      grants.map((g) => {
        const employee = employeeByLogin.get(g.login);
        return {
          campaignId: campaign!.id,
          login: g.login,
          resource: g.resource,
          access: g.access,
          employeeEmail: employee?.email ?? null,
          employeeRole: employee?.role ?? null,
          employeeStatus: employee?.status ?? null,
          reviewerId: reviewerByLogin.get(g.login)!,
        };
      }),
    );

    await appendAudit(tx, {
      actor: `user:${input.createdBy}`,
      action: "campaign.created",
      entityType: "campaign",
      entityId: String(campaign!.id),
      data: { name, items: grants.length, reviewerIds },
    });

    return { campaignId: campaign!.id, items: grants.length };
  });
}

// Record an approve or revoke decision. Only the assigned reviewer may decide,
// only while the campaign is open, and only once.
export async function decideItem(
  db: Db,
  input: { itemId: number; userId: number; decision: ReviewDecision; justification: string },
): Promise<typeof reviewItems.$inferSelect> {
  const justification = input.justification.trim();
  if (justification.length < MIN_JUSTIFICATION_LENGTH) {
    throw new AppError(`Justification must be at least ${MIN_JUSTIFICATION_LENGTH} characters`, "BAD_USER_INPUT");
  }

  // One conditional UPDATE: all the rules are in the WHERE clause, so two
  // simultaneous decisions on the same item cannot both succeed. The audit
  // entry is written in the same transaction: no decision without its record.
  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(reviewItems)
      .set({ decision: input.decision, justification, decidedAt: sql`now()` })
      .where(
        and(
          eq(reviewItems.id, input.itemId),
          eq(reviewItems.reviewerId, input.userId),
          isNull(reviewItems.decision),
          sql`exists (select 1 from ${reviewCampaigns} where ${reviewCampaigns.id} = ${reviewItems.campaignId} and ${reviewCampaigns.status} = 'open')`,
        ),
      )
      .returning();
    if (row) {
      await appendAudit(tx, {
        actor: `user:${input.userId}`,
        action: "review.decided",
        entityType: "review_item",
        entityId: String(row.id),
        data: {
          campaignId: row.campaignId,
          login: row.login,
          resource: row.resource,
          access: row.access,
          decision: row.decision,
          justification: row.justification,
        },
      });
    }
    return row;
  });
  if (updated) return updated;

  // Nothing was updated: find out which rule failed, for a useful error.
  const [item] = await db
    .select({ reviewerId: reviewItems.reviewerId, decision: reviewItems.decision, campaignStatus: reviewCampaigns.status })
    .from(reviewItems)
    .innerJoin(reviewCampaigns, eq(reviewCampaigns.id, reviewItems.campaignId))
    .where(eq(reviewItems.id, input.itemId));
  if (!item) throw new AppError("Review item not found", "NOT_FOUND");
  if (item.reviewerId !== input.userId) throw new AppError("Only the assigned reviewer can decide this item", "FORBIDDEN");
  if (item.campaignStatus !== "open") throw new AppError("The campaign is closed", "CONFLICT");
  throw new AppError("This item has already been decided", "CONFLICT");
}

// Move an undecided item to another reviewer (admin only, checked by the caller).
export async function reassignItem(db: Db, input: { itemId: number; reviewerId: number; actorId: number }) {
  const [reviewer] = await db.select({ role: users.role }).from(users).where(eq(users.id, input.reviewerId));
  if (!reviewer || (reviewer.role !== "reviewer" && reviewer.role !== "admin")) {
    throw new AppError("The new reviewer must be a reviewer or admin user", "BAD_USER_INPUT");
  }
  return db.transaction(async (tx) => {
    // Lock the item so the "from" reviewer we record is the one we replace.
    const [before] = await tx.select().from(reviewItems).where(eq(reviewItems.id, input.itemId)).for("update");
    if (!before || before.decision !== null) throw new AppError("Item not found or already decided", "CONFLICT");

    const [updated] = await tx
      .update(reviewItems)
      .set({ reviewerId: input.reviewerId })
      .where(eq(reviewItems.id, input.itemId))
      .returning();
    await appendAudit(tx, {
      actor: `user:${input.actorId}`,
      action: "review.reassigned",
      entityType: "review_item",
      entityId: String(input.itemId),
      data: { fromReviewerId: before.reviewerId, toReviewerId: input.reviewerId },
    });
    return updated!;
  });
}

// Close a campaign. Every item must be decided first: a review with gaps is not evidence.
export async function closeCampaign(db: Db, campaignId: number, actorId: number) {
  return db.transaction(async (tx) => {
    // FOR UPDATE locks the campaign row, so no decision can sneak in while we check.
    const [campaign] = await tx.select().from(reviewCampaigns).where(eq(reviewCampaigns.id, campaignId)).for("update");
    if (!campaign) throw new AppError("Campaign not found", "NOT_FOUND");
    if (campaign.status === "closed") throw new AppError("The campaign is already closed", "CONFLICT");

    const [pending] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(reviewItems)
      .where(and(eq(reviewItems.campaignId, campaignId), isNull(reviewItems.decision)));
    if (pending && pending.count > 0) {
      throw new AppError(`${pending.count} item(s) are still undecided`, "CONFLICT");
    }

    const [closed] = await tx
      .update(reviewCampaigns)
      .set({ status: "closed", closedAt: sql`now()` })
      .where(eq(reviewCampaigns.id, campaignId))
      .returning();
    const [counts] = await tx
      .select({
        approved: sql<number>`count(*) filter (where ${reviewItems.decision} = 'approve')::int`,
        revoked: sql<number>`count(*) filter (where ${reviewItems.decision} = 'revoke')::int`,
      })
      .from(reviewItems)
      .where(eq(reviewItems.campaignId, campaignId));
    await appendAudit(tx, {
      actor: `user:${actorId}`,
      action: "campaign.closed",
      entityType: "campaign",
      entityId: String(campaignId),
      data: { name: campaign.name, ...counts },
    });
    return closed!;
  });
}

export async function campaignProgress(db: Db, campaignId: number) {
  const [row] = await db
    .select({
      total: sql<number>`count(*)::int`,
      decided: sql<number>`count(${reviewItems.decision})::int`,
      approved: sql<number>`count(*) filter (where ${reviewItems.decision} = 'approve')::int`,
      revoked: sql<number>`count(*) filter (where ${reviewItems.decision} = 'revoke')::int`,
    })
    .from(reviewItems)
    .where(eq(reviewItems.campaignId, campaignId));
  return row ?? { total: 0, decided: 0, approved: 0, revoked: 0 };
}

export async function listItems(db: Db, filter: { campaignId?: number; reviewerId?: number; pendingOnly?: boolean }) {
  const conditions = [];
  if (filter.campaignId !== undefined) conditions.push(eq(reviewItems.campaignId, filter.campaignId));
  if (filter.reviewerId !== undefined) conditions.push(eq(reviewItems.reviewerId, filter.reviewerId));
  if (filter.pendingOnly) conditions.push(isNull(reviewItems.decision));
  return db
    .select()
    .from(reviewItems)
    .where(and(...conditions))
    .orderBy(asc(reviewItems.login), asc(reviewItems.resource));
}
