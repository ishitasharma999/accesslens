import { config } from "./config.js";
import { createApp } from "./app.js";
import { pingDb, pool } from "./db/client.js";

const app = createApp({ pingDb });

const server = app.listen(config.PORT, () => {
  console.log(`AccessLens listening on http://localhost:${config.PORT} (${config.NODE_ENV})`);
});

// Render and Docker send SIGTERM on shutdown. Stop taking new
// connections, let in-flight requests finish, then close the DB pool.
function shutdown(signal: string): void {
  console.log(`${signal} received, shutting down`);
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
