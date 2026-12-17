import { signToken } from "../../src/auth/jwt.js";
import { createUser } from "../../src/auth/users.js";
import { config } from "../../src/config.js";
import { db } from "../../src/db/client.js";
import type { UserRole } from "../../src/db/schema.js";

export const TEST_PASSWORD = "correct horse battery staple";

// Create a user and return a valid token for them.
export async function userWithToken(role: UserRole, email = `${role}@example.com`) {
  // A name that cannot collide with ordinary words (the LLM leak guard matches names).
  const user = await createUser(db, { email, name: `Test${role[0]!.toUpperCase()}${role.slice(1)}`, password: TEST_PASSWORD, role }, "system:test");
  return { user, token: await signToken(user.id, config.JWT_SECRET) };
}
