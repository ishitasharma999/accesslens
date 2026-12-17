import express, { type Express, type NextFunction, type Request, type Response } from "express";
import type { Db } from "./db/client.js";
import { createGraphqlHandler } from "./graphql/yoga.js";

// Everything the app needs from the outside world is passed in.
// Production passes real implementations; tests can pass fakes.
export interface AppDeps {
  db: Db;
  pingDb: () => Promise<void>;
  jwtSecret: string;
}

// Build the Express app without starting a server.
// Tests import this and call it through Supertest, no port needed.
export function createApp(deps: AppDeps): Express {
  const app = express();

  // GraphQL first: Yoga reads the request body itself, so it must see it
  // before any Express body parser consumes it.
  const graphql = createGraphqlHandler(deps.db, deps.jwtSecret);
  app.use(graphql.graphqlEndpoint, graphql);

  app.use(express.json());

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
