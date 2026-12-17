import { desc, eq } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { requireRole } from "../auth/guards.js";
import { reviewCampaigns, reviewItems, type ReviewDecision } from "../db/schema.js";
import { AppError } from "../lib/errors.js";
import {
  campaignProgress,
  closeCampaign,
  createCampaign,
  decideItem,
  listItems,
  reassignItem,
} from "../reviews/service.js";
import type { GraphQLContext } from "./context.js";

export const reviewTypeDefs = /* GraphQL */ `
  enum CampaignStatus {
    OPEN
    CLOSED
  }
  enum ReviewDecision {
    APPROVE
    REVOKE
  }

  type CampaignProgress {
    total: Int!
    decided: Int!
    approved: Int!
    revoked: Int!
  }

  type ReviewCampaign {
    id: ID!
    name: String!
    status: CampaignStatus!
    createdAt: String!
    closedAt: String
    progress: CampaignProgress!
    "Reviewers only see the items assigned to them"
    items(pendingOnly: Boolean = false): [ReviewItem!]!
  }

  type ReviewItem {
    id: ID!
    campaignId: ID!
    login: String!
    resource: String!
    access: String!
    employeeEmail: String
    employeeRole: String
    employeeStatus: String
    reviewerId: ID!
    decision: ReviewDecision
    justification: String
    decidedAt: String
  }

  input CreateCampaignInput {
    name: String!
    reviewerIds: [ID!]!
  }

  extend type Query {
    campaigns: [ReviewCampaign!]!
    campaign(id: ID!): ReviewCampaign
    "Items assigned to the logged-in reviewer"
    myReviewItems(pendingOnly: Boolean = true): [ReviewItem!]!
  }

  extend type Mutation {
    createCampaign(input: CreateCampaignInput!): ReviewCampaign!
    decideReviewItem(itemId: ID!, decision: ReviewDecision!, justification: String!): ReviewItem!
    reassignReviewItem(itemId: ID!, reviewerId: ID!): ReviewItem!
    closeCampaign(id: ID!): ReviewCampaign!
  }
`;

const ROLES = {
  manageCampaigns: ["admin"],
  readCampaigns: ["admin", "reviewer", "auditor"],
  decide: ["admin", "reviewer"],
} as const;

type CampaignRow = typeof reviewCampaigns.$inferSelect;
type ItemRow = typeof reviewItems.$inferSelect;

const toCampaign = (c: CampaignRow) => ({
  ...c,
  id: String(c.id),
  createdAt: c.createdAt.toISOString(),
  closedAt: c.closedAt?.toISOString() ?? null,
});

const toItem = (i: ItemRow) => ({
  ...i,
  id: String(i.id),
  campaignId: String(i.campaignId),
  reviewerId: String(i.reviewerId),
  decidedAt: i.decidedAt?.toISOString() ?? null,
});

function parseId(id: string, what: string): number {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) {
    throw new GraphQLError(`Invalid ${what} id`, { extensions: { code: "BAD_USER_INPUT" } });
  }
  return n;
}

// Turn business errors into GraphQL errors with the same code; rethrow the rest
// so they are masked as unexpected.
async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AppError) {
      throw new GraphQLError(err.message, { extensions: { code: err.code } });
    }
    throw err;
  }
}

export const reviewResolvers = {
  CampaignStatus: { OPEN: "open", CLOSED: "closed" },
  ReviewDecision: { APPROVE: "approve", REVOKE: "revoke" },

  ReviewCampaign: {
    progress: (campaign: { id: string }, _args: unknown, ctx: GraphQLContext) => campaignProgress(ctx.db, Number(campaign.id)),
    items: async (campaign: { id: string }, args: { pendingOnly: boolean }, ctx: GraphQLContext) => {
      const user = requireRole(ctx, [...ROLES.readCampaigns]);
      const rows = await listItems(ctx.db, {
        campaignId: Number(campaign.id),
        // A reviewer sees only their own queue; admins and auditors see everything.
        reviewerId: user.role === "reviewer" ? user.id : undefined,
        pendingOnly: args.pendingOnly,
      });
      return rows.map(toItem);
    },
  },

  Query: {
    campaigns: async (_p: unknown, _a: unknown, ctx: GraphQLContext) => {
      requireRole(ctx, [...ROLES.readCampaigns]);
      const rows = await ctx.db.select().from(reviewCampaigns).orderBy(desc(reviewCampaigns.id));
      return rows.map(toCampaign);
    },
    campaign: async (_p: unknown, args: { id: string }, ctx: GraphQLContext) => {
      requireRole(ctx, [...ROLES.readCampaigns]);
      const id = Number(args.id);
      if (!Number.isInteger(id) || id <= 0) return null;
      const [row] = await ctx.db.select().from(reviewCampaigns).where(eq(reviewCampaigns.id, id));
      return row ? toCampaign(row) : null;
    },
    myReviewItems: async (_p: unknown, args: { pendingOnly: boolean }, ctx: GraphQLContext) => {
      const user = requireRole(ctx, [...ROLES.decide]);
      const rows = await listItems(ctx.db, { reviewerId: user.id, pendingOnly: args.pendingOnly });
      return rows.map(toItem);
    },
  },

  Mutation: {
    createCampaign: (_p: unknown, args: { input: { name: string; reviewerIds: string[] } }, ctx: GraphQLContext) =>
      run(async () => {
        const user = requireRole(ctx, [...ROLES.manageCampaigns]);
        const { campaignId } = await createCampaign(ctx.db, {
          name: args.input.name,
          createdBy: user.id,
          reviewerIds: args.input.reviewerIds.map((id) => parseId(id, "reviewer")),
        });
        const [row] = await ctx.db.select().from(reviewCampaigns).where(eq(reviewCampaigns.id, campaignId));
        return toCampaign(row!);
      }),

    decideReviewItem: (
      _p: unknown,
      args: { itemId: string; decision: ReviewDecision; justification: string },
      ctx: GraphQLContext,
    ) =>
      run(async () => {
        const user = requireRole(ctx, [...ROLES.decide]);
        const item = await decideItem(ctx.db, {
          itemId: parseId(args.itemId, "item"),
          userId: user.id,
          decision: args.decision,
          justification: args.justification,
        });
        return toItem(item);
      }),

    reassignReviewItem: (_p: unknown, args: { itemId: string; reviewerId: string }, ctx: GraphQLContext) =>
      run(async () => {
        const user = requireRole(ctx, [...ROLES.manageCampaigns]);
        const item = await reassignItem(ctx.db, {
          itemId: parseId(args.itemId, "item"),
          reviewerId: parseId(args.reviewerId, "reviewer"),
          actorId: user.id,
        });
        return toItem(item);
      }),

    closeCampaign: (_p: unknown, args: { id: string }, ctx: GraphQLContext) =>
      run(async () => {
        const user = requireRole(ctx, [...ROLES.manageCampaigns]);
        return toCampaign(await closeCampaign(ctx.db, parseId(args.id, "campaign"), user.id));
      }),
  },
};
