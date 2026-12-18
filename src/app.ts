import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { fileURLToPath } from "node:url";
import { createAuditRouter } from "./audit/router.js";
import { createDemoRouter } from "./demo/router.js";
import type { Db } from "./db/client.js";
import type { LlmConfig } from "./graphql/context.js";
import { createGraphqlHandler } from "./graphql/yoga.js";
import type { GithubTarget } from "./webhooks/handle-event.js";
import { createWebhookRouter } from "./webhooks/router.js";

const MAX_GRAPHQL_BODY_BYTES = 100_000;

// The home page and its assets. "../public" works from src/ (tests, tsx) and from dist/ (production).
const PUBLIC_DIR = fileURLToPath(new URL("../public/", import.meta.url));

// The home page loads only its own CSS and JS and only talks to this server.
// A strict Content-Security-Policy means that even if some data on the page
// contained markup, the browser would refuse to run injected scripts.
const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

// Everything the app needs from the outside world is passed in.
// Production passes real implementations; tests can pass fakes.
export interface AppDeps {
  db: Db;
  pingDb: () => Promise<void>;
  jwtSecret: string;
  webhookSecret?: string;
  github?: GithubTarget | null; // for webhook-triggered resyncs
  webhookRateLimitPerMinute?: number;
  graphqlRateLimitPerMinute?: number;
  // Behind a proxy (Render), the client IP is in X-Forwarded-For. Only trust that
  // header when there really is a proxy, or clients could fake their IP to
  // dodge the rate limit.
  trustProxy?: boolean;
  llm?: LlmConfig | null; // risk explanations; null when no API key
  demoUserEmail?: string; // an auditor handed out by the home page's "Start demo"; unset = no demo
}

// Build the Express app without starting a server.
// Tests import this and call it through Supertest, no port needed.
export function createApp(deps: AppDeps): Express {
  const app = express();
  // Do not advertise the framework in every response header.
  app.disable("x-powered-by");
  if (deps.trustProxy) {
    app.set("trust proxy", 1); // exactly one proxy hop in front of us
  }

  // Webhooks before express.json(): signature verification needs the raw body.
  app.use(
    "/webhooks",
    createWebhookRouter({
      db: deps.db,
      secret: deps.webhookSecret,
      github: deps.github ?? null,
      rateLimitPerMinute: deps.webhookRateLimitPerMinute,
    }),
  );

  // GraphQL before express.json() too: Yoga reads the request body itself, so it must see it
  // before any Express body parser consumes it.
  const graphql = createGraphqlHandler(deps.db, deps.jwtSecret, deps.llm ?? null);
  app.use(
    graphql.graphqlEndpoint,
    // GraphQL operations are small; refuse oversized bodies before reading them.
    (req: Request, res: Response, next: NextFunction) => {
      const length = Number(req.get("content-length") ?? 0);
      if (length > MAX_GRAPHQL_BODY_BYTES) {
        res.status(413).json({ errors: [{ message: "Request too large", extensions: { code: "PAYLOAD_TOO_LARGE" } }] });
        return;
      }
      next();
    },
    // Per-IP ceiling for the whole API; login has its own per-email lockout on top.
    rateLimit({
      windowMs: 60_000,
      limit: deps.graphqlRateLimitPerMinute ?? 300,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      message: { errors: [{ message: "Too many requests", extensions: { code: "TOO_MANY_REQUESTS" } }] },
    }),
    graphql,
  );

  app.use(express.json());

  app.use("/audit", createAuditRouter(deps.db, deps.jwtSecret));
  app.use("/demo", createDemoRouter(deps.db, deps.jwtSecret, deps.demoUserEmail));

  // Home page: what AccessLens is, how it works, and a one-click read-only demo.
  app.get("/", (_req, res) => {
    res.set("Content-Security-Policy", PAGE_CSP);
    res.sendFile("index.html", { root: PUBLIC_DIR });
  });
  app.use("/assets", express.static(`${PUBLIC_DIR}assets`, { index: false, maxAge: "1h" }));

  // Liveness and readiness in one: 200 only if the database answers.
  // Render stops routing traffic to an instance that returns 503.
  app.get("/healthz", async (_req, res) => {
    try {
      await deps.pingDb();
      res.json({ status: "ok", db: "ok" });
    } catch (err) {
      console.error("healthz: database check failed", err);
      res.status(503).json({ status: "degraded", db: "down" });
    }
  });

  // Anything that did not match a route above.
  app.use((_req, res) => {
    res.status(404).json({ error: "not_found" });
  });

  // Express 5 forwards rejected promises from async handlers here automatically.
  // The 4 arguments are what tell Express this is an error handler.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error(err);
    res.status(500).json({ error: "internal_error" });
  });

  return app;
}
