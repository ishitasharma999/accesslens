import { eq } from "drizzle-orm";
import { verifyToken } from "../auth/jwt.js";
import type { Db } from "../db/client.js";
import { users, type UserRole } from "../db/schema.js";

export interface CurrentUser {
  id: number;
  email: string;
  role: UserRole;
}

export interface GraphQLContext {
  db: Db;
  jwtSecret: string;
  user: CurrentUser | null; // null = not logged in
}

// Shared by GraphQL and the REST routes: turn an Authorization header into the
// current user, or null. A missing or invalid token is not an error here; the
// caller decides whether anonymous access is allowed.
export async function userFromAuthorization(header: string | null | undefined, db: Db, jwtSecret: string): Promise<CurrentUser | null> {
  const token = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : null;
  if (!token) return null;

  const claims = await verifyToken(token, jwtSecret);
  if (!claims) return null;

  // Load the user on every request instead of trusting a role inside the
  // token: a deleted user or a role change takes effect immediately.
  const [row] = await db
    .select({ id: users.id, email: users.email, role: users.role })
    .from(users)
    .where(eq(users.id, claims.userId));
  return row ?? null;
}

// Runs once per GraphQL request.
export async function buildContext(request: Request, db: Db, jwtSecret: string): Promise<GraphQLContext> {
  return { db, jwtSecret, user: await userFromAuthorization(request.headers.get("authorization"), db, jwtSecret) };
}
