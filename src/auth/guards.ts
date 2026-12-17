import { GraphQLError } from "graphql";
import type { UserRole } from "../db/schema.js";
import type { GraphQLContext, CurrentUser } from "../graphql/context.js";

// Throw a GraphQL error with a machine-readable code clients can branch on.
export function requireUser(ctx: GraphQLContext): CurrentUser {
  if (!ctx.user) {
    throw new GraphQLError("You must be logged in", { extensions: { code: "UNAUTHENTICATED", http: { status: 401 } } });
  }
  return ctx.user;
}

export function requireRole(ctx: GraphQLContext, allowed: UserRole[]): CurrentUser {
  const user = requireUser(ctx);
  if (!allowed.includes(user.role)) {
    throw new GraphQLError(`This needs one of the roles: ${allowed.join(", ")}`, {
      extensions: { code: "FORBIDDEN", http: { status: 403 } },
    });
  }
  return user;
}
