import { eq } from "drizzle-orm";
import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { recordAudit } from "../audit/log.js";
import { signToken } from "../auth/jwt.js";
import type { Db } from "../db/client.js";
import { users } from "../db/schema.js";

// One-click demo for visitors of the public site.
//
// The demo account's password is never published: the server looks the user up
// by DEMO_USER_EMAIL and issues a normal token for it. So nobody can lock the
// demo out by guessing passwords, and the credentials cannot leak from the page.
//
// Only an AUDITOR is ever handed out (read-only: findings, runs, roster, audit
// verify, AI explanations). If the configured email belongs to an admin or a
// reviewer, the endpoint refuses, so a configuration mistake cannot give the
// public write access.
export function createDemoRouter(db: Db, jwtSecret: string, demoUserEmail: string | undefined): Router {
  const router = Router();

  // Lets the landing page decide whether to show the "Start demo" button.
  router.get("/", (_req, res) => {
    res.json({ enabled: Boolean(demoUserEmail) });
  });

  router.post(
    "/session",
    // Tokens are cheap to mint; still, no reason to let one IP mint thousands.
    rateLimit({
      windowMs: 60_000,
      limit: 10,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      message: { error: "too_many_requests" },
    }),
    async (_req, res) => {
      if (!demoUserEmail) {
        res.status(404).json({ error: "demo_disabled" });
        return;
      }
      const [user] = await db.select().from(users).where(eq(users.email, demoUserEmail.trim().toLowerCase()));
      if (!user || user.role !== "auditor") {
        console.error("demo: DEMO_USER_EMAIL does not name an existing auditor; refusing to issue a demo session");
        res.status(503).json({ error: "demo_unavailable" });
        return;
      }
      await recordAudit(db, {
        actor: `user:${user.id}`,
        action: "auth.demo_session",
        entityType: "user",
        entityId: String(user.id),
      });
      res.json({
        token: await signToken(user.id, jwtSecret),
        user: { name: user.name, role: user.role.toUpperCase() },
      });
    },
  );

  return router;
}
