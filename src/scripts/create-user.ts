import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { createUser } from "../auth/users.js";
import { db, pool } from "../db/client.js";
import { USER_ROLES, users, type UserRole } from "../db/schema.js";

// Bootstraps users from the command line (the first admin cannot be created
// through GraphQL, because createUser needs an admin).
// Usage: npm run user:create -- <email> <name> <admin|reviewer|auditor>
// A random password is generated and printed once.
const [email, name, role] = process.argv.slice(2);

if (!email || !name || !role || !USER_ROLES.includes(role as UserRole)) {
  console.error(`Usage: npm run user:create -- <email> <name> <${USER_ROLES.join("|")}>`);
  process.exit(1);
}

try {
  const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, email.toLowerCase()));
  if (existing) {
    console.error(`A user with email ${email} already exists`);
    process.exitCode = 1;
  } else {
    const password = randomBytes(18).toString("base64url");
    const user = await createUser(db, { email, name, password, role: role as UserRole }, "system:cli");
    console.log(`Created ${user.role} ${user.email} (id ${user.id})`);
    console.log(`Password (shown once, store it somewhere safe): ${password}`);
  }
} finally {
  await pool.end();
}
