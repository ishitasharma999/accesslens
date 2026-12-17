import express, { type Express, type NextFunction, type Request, type Response } from "express";

// Build the Express app without starting a server.
// Tests import this and call it through Supertest, no port needed.
export function createApp(): Express {
  const app = express();

  app.use(express.json());

  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok" });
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
