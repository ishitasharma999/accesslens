import { GraphQLError } from "graphql";
import { requireRole } from "../auth/guards.js";
import { AppError } from "../lib/errors.js";
import { PiiLeakError } from "../llm/call-model.js";
import { explainRisk } from "../llm/explain-risk.js";
import { EXPLANATIONS_PER_HOUR, explanationsLeft } from "../llm/quota.js";
import { loadRolesPolicy } from "../policy/roles.js";
import type { GraphQLContext } from "./context.js";

export const explainTypeDefs = /* GraphQL */ `
  type RiskExplanation {
    findingId: ID!
    explanation: String!
    model: String!
    "Tools the model called while answering"
    toolCalls: [String!]!
  }

  extend type Mutation {
    "Ask the LLM to explain a finding. Personal data is pseudonymized before anything leaves the server."
    explainFindingRisk(findingId: ID!): RiskExplanation!
  }
`;

export const explainResolvers = {
  Mutation: {
    // A mutation, not a query: it costs money and writes an audit entry.
    explainFindingRisk: async (_p: unknown, args: { findingId: string }, ctx: GraphQLContext) => {
      const user = requireRole(ctx, ["admin", "reviewer", "auditor"]);
      if (!ctx.llm) {
        throw new GraphQLError("Risk explanations are not configured (no ANTHROPIC_API_KEY)", {
          extensions: { code: "SERVICE_UNAVAILABLE" },
        });
      }
      const actor = `user:${user.id}`;
      if ((await explanationsLeft(ctx.db, actor)) === 0) {
        throw new GraphQLError(`Limit of ${EXPLANATIONS_PER_HOUR} explanations per hour reached`, {
          extensions: { code: "TOO_MANY_REQUESTS", http: { status: 429 } },
        });
      }
      const findingId = Number(args.findingId);
      if (!Number.isInteger(findingId) || findingId <= 0) {
        throw new GraphQLError("Invalid finding id", { extensions: { code: "BAD_USER_INPUT" } });
      }

      try {
        const result = await explainRisk(
          { db: ctx.db, client: ctx.llm.client, model: ctx.llm.model, policy: loadRolesPolicy(), actor },
          findingId,
        );
        return { ...result, findingId: String(result.findingId) };
      } catch (err) {
        if (err instanceof AppError) {
          throw new GraphQLError(err.message, { extensions: { code: err.code } });
        }
        if (err instanceof PiiLeakError) {
          // Shown to the client on purpose: it is a safe, expected refusal, not a crash.
          throw new GraphQLError(err.message, { extensions: { code: "PII_BLOCKED" } });
        }
        throw err;
      }
    },
  },
};
