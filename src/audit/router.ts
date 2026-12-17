import { Router } from "express";
import type { Db } from "../db/client.js";
import { userFromAuthorization } from "../graphql/context.js";
import { verifyAuditChain } from "./log.js";

// GET /audit/verify: walk the chain and report the first broken entry.
// Admins and auditors only (it reads the whole log).
export function createAuditRouter(db: Db, jwtSecret: string): Router {
  const router = Router();

  router.get("/verify", async (req, res) => {
    const user = await userFromAuthorization(req.get("authorization"), db, jwtSecret);
    if (!user) {
      res.status(401).json({ error: "unauthenticated" });
      return;
    }
    if (user.role !== "admin" && user.role !== "auditor") {
      res.status(403).json({ error: "forbidden" });
      return;
    }

    const result = await verifyAuditChain(db);
    // 200 either way: the check itself worked. "valid" says whether the log is intact.
    res.json(result);
  });

  return router;
}
