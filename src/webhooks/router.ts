import { eq, sql } from "drizzle-orm";
import express, { Router } from "express";
import { rateLimit } from "express-rate-limit";
import type { Db } from "../db/client.js";
import { webhookDeliveries } from "../db/schema.js";
import { handleEvent, type GithubTarget } from "./handle-event.js";
import { verifySignature } from "./signature.js";

export interface WebhookDeps {
  db: Db;
  secret: string | undefined; // undefined = webhooks not configured
  github: GithubTarget | null;
  rateLimitPerMinute?: number;
}

export function createWebhookRouter(deps: WebhookDeps): Router {
  const router = Router();

  router.post(
    "/github",
    // 1. Rate limit first: it is the cheapest check and protects everything after it.
    rateLimit({
      windowMs: 60_000,
      limit: deps.rateLimitPerMinute ?? 120,
      standardHeaders: "draft-8", // RateLimit headers tell well-behaved clients when to slow down
      legacyHeaders: false,
      message: { error: "too_many_requests" },
    }),
    // 2. Keep the body as raw bytes: the signature is over the exact bytes.
    express.raw({ type: "application/json", limit: "5mb" }),
    async (req, res) => {
      if (!deps.secret) {
        res.status(503).json({ error: "webhooks_not_configured" });
        return;
      }

      // 3. Authenticate: only GitHub knows the secret.
      const rawBody: unknown = req.body;
      if (!Buffer.isBuffer(rawBody) || !verifySignature(rawBody, req.get("x-hub-signature-256"), deps.secret)) {
        res.status(401).json({ error: "invalid_signature" });
        return;
      }

      const deliveryId = req.get("x-github-delivery");
      const event = req.get("x-github-event");
      if (!deliveryId || !event) {
        res.status(400).json({ error: "missing_github_headers" });
        return;
      }

      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
      } catch {
        res.status(400).json({ error: "invalid_json" });
        return;
      }
      const action = typeof payload.action === "string" ? payload.action : null;

      // 4. Deduplicate on the delivery id (primary key). GitHub can deliver the
      //    same event more than once (retries, manual redelivery).
      //    New id: inserted. Seen before and failed: claimed again for a retry.
      //    Seen before and done (or in progress): no row comes back, so skip.
      //    The primary key makes this safe even if two copies arrive at once.
      const claimed = await deps.db
        .insert(webhookDeliveries)
        .values({ deliveryId, event, action, status: "received" })
        .onConflictDoUpdate({
          target: webhookDeliveries.deliveryId,
          set: { status: "received", attempts: sql`${webhookDeliveries.attempts} + 1`, error: null },
          setWhere: sql`${webhookDeliveries.status} = 'failed'`,
        })
        .returning({ deliveryId: webhookDeliveries.deliveryId });

      if (claimed.length === 0) {
        res.status(200).json({ status: "duplicate" });
        return;
      }

      // 5. Process: a targeted resync of whatever changed.
      try {
        const result = await handleEvent(deps.db, deps.github, event, payload);
        await deps.db
          .update(webhookDeliveries)
          .set({ status: result.status, processedAt: sql`now()` })
          .where(eq(webhookDeliveries.deliveryId, deliveryId));
        res.status(200).json(result);
      } catch (err) {
        // Mark failed so a redelivery is processed again. Even if it never is,
        // the scheduled full sync repairs the snapshot.
        console.error(`webhook ${deliveryId} (${event}) failed`, err);
        await deps.db
          .update(webhookDeliveries)
          .set({ status: "failed", error: (err as Error).message, processedAt: sql`now()` })
          .where(eq(webhookDeliveries.deliveryId, deliveryId));
        res.status(500).json({ status: "failed" });
      }
    },
  );

  return router;
}
