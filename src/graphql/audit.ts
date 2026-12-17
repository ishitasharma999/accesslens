import { desc, lt } from "drizzle-orm";
import { requireRole } from "../auth/guards.js";
import { verifyAuditChain } from "../audit/log.js";
import { auditLog } from "../db/schema.js";
import type { GraphQLContext } from "./context.js";

export const auditTypeDefs = /* GraphQL */ `
  type AuditEntry {
    id: ID!
    occurredAt: String!
    actor: String!
    action: String!
    entityType: String!
    entityId: String!
    "Entry data, as a JSON string"
    data: String!
    prevHash: String!
    hash: String!
  }

  type AuditVerification {
    valid: Boolean!
    checked: Int!
    "Set when valid: the latest hash, worth recording outside this database"
    headHash: String
    "Set when not valid"
    firstBrokenId: ID
    reason: String
  }

  extend type Query {
    "Newest first. Pass the last id you received as beforeId to get the next page."
    auditLog(limit: Int = 50, beforeId: ID): [AuditEntry!]!
    verifyAuditLog: AuditVerification!
  }
`;

const READ_AUDIT = ["admin", "auditor"] as const;

export const auditResolvers = {
  Query: {
    auditLog: async (_p: unknown, args: { limit: number; beforeId?: string }, ctx: GraphQLContext) => {
      requireRole(ctx, [...READ_AUDIT]);
      const limit = Math.min(Math.max(args.limit, 1), 200);
      const before = Number(args.beforeId);
      const rows = await ctx.db
        .select()
        .from(auditLog)
        .where(Number.isInteger(before) && before > 0 ? lt(auditLog.id, before) : undefined)
        .orderBy(desc(auditLog.id))
        .limit(limit);
      return rows.map((r) => ({ ...r, id: String(r.id), occurredAt: r.occurredAt.toISOString(), data: JSON.stringify(r.data) }));
    },
    verifyAuditLog: async (_p: unknown, _a: unknown, ctx: GraphQLContext) => {
      requireRole(ctx, [...READ_AUDIT]);
      const result = await verifyAuditChain(ctx.db);
      return result.valid ? result : { ...result, firstBrokenId: String(result.firstBrokenId) };
    },
  },
};
