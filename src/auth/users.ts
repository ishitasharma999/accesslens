import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { users, type UserRole } from "../db/schema.js";
import { hashPassword, verifyPassword } from "./password.js";

export async function createUser(
  db: Db,
  input: { email: string; name: string; password: string; role: UserRole },
): Promise<typeof users.$inferSelect> {
  const [user] = await db
    .insert(users)
    .values({
      email: input.email.trim().toLowerCase(),
      name: input.name.trim(),
      passwordHash: await hashPassword(input.password),
      role: input.role,
    })
    .returning();
  return user!;
}

// Computed once: verifying against it when the email does not exist makes the
// "no such user" path take as long as the "wrong password" path, so response
// time does not reveal which emails have accounts.
let dummyHash: Promise<string> | undefined;

export async function authenticate(db: Db, email: string, password: string): Promise<typeof users.$inferSelect | null> {
  const [user] = await db.select().from(users).where(eq(users.email, email.trim().toLowerCase()));
  if (!user) {
    dummyHash ??= hashPassword("not-a-real-password");
    await verifyPassword(password, await dummyHash);
    return null;
  }
  return (await verifyPassword(password, user.passwordHash)) ? user : null;
}
