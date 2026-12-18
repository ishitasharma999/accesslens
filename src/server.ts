import Anthropic from "@anthropic-ai/sdk";
import { config } from "./config.js";
import { createApp } from "./app.js";
import { db, pingDb, pool } from "./db/client.js";
import { startScheduler, type Scheduler } from "./drift/scheduler.js";
import { createGithubClient } from "./github/client.js";
import { scheduledDriftJob } from "./jobs/scheduled-drift.js";

const github =
  config.GITHUB_ORG && config.GITHUB_TOKEN
    ? { octokit: createGithubClient(config.GITHUB_TOKEN), org: config.GITHUB_ORG }
    : null;

// The Anthropic client is created only when a key is configured.
const llm = config.ANTHROPIC_API_KEY
  ? { client: new Anthropic({ apiKey: config.ANTHROPIC_API_KEY }), model: config.ANTHROPIC_MODEL }
  : null;

const app = createApp({
  db,
  pingDb,
  jwtSecret: config.JWT_SECRET,
  webhookSecret: config.GITHUB_WEBHOOK_SECRET,
  github,
  trustProxy: config.NODE_ENV === "production",
  llm,
  demoUserEmail: config.DEMO_USER_EMAIL,
});

const server = app.listen(config.PORT, () => {
  console.log(`AccessLens listening on http://localhost:${config.PORT} (${config.NODE_ENV})`);
});

let scheduler: Scheduler | undefined;
if (config.schedulerEnabled) {
  scheduler = startScheduler(config.DRIFT_INTERVAL_MINUTES, scheduledDriftJob);
  console.log(`Scheduler on: GitHub sync + drift every ${config.DRIFT_INTERVAL_MINUTES} minutes`);
}

// Render and Docker send SIGTERM on shutdown. Stop taking new
// connections, let in-flight requests finish, then close the DB pool.
function shutdown(signal: string): void {
  console.log(`${signal} received, shutting down`);
  scheduler?.stop();
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
