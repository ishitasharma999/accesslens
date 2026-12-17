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

// Runs once per request. A missing or invalid token is not an error here:
// the request continues as anonymous, and resolvers that need a user refuse.
export async function buildContext(request: Request, db: Db, jwtSecret: string): Promise<GraphQLContext> {
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : null;

  let user: CurrentUser | null = null;
  if (token) {
    const claims = await verifyToken(token, jwtSecret);
    if (claims) {
      // Load the user on every request instead of trusting a role inside the
      // token: a deleted user or a role change takes effect immediately.
      const [row] = await db
        .select({ id: users.id, email: users.email, role: users.role })
        .from(users)
        .where(eq(users.id, claims.userId));
      user = row ?? null;
    }
  }

  return { db, jwtSecret, user };
}
