import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { users, type UserRole } from "../db/schema.js";
import { appendAudit } from "../audit/log.js";
import { hashPassword, verifyPassword } from "./password.js";

// actor: who is creating the user, for the audit log ("user:1", "system:cli").
export async function createUser(
  db: Db,
  input: { email: string; name: string; password: string; role: UserRole },
  actor: string,
): Promise<typeof users.$inferSelect> {
  const passwordHash = await hashPassword(input.password); // slow; done before the transaction
  return db.transaction(async (tx) => {
    const [user] = await tx
      .insert(users)
      .values({ email: input.email.trim().toLowerCase(), name: input.name.trim(), passwordHash, role: input.role })
      .returning();
    await appendAudit(tx, {
      actor,
      action: "user.created",
      entityType: "user",
      entityId: String(user!.id),
      data: { email: user!.email, role: user!.role }, // never the password or its hash
    });
    return user!;
  });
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
