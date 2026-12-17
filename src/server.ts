import { config } from "./config.js";
import { createApp } from "./app.js";

const app = createApp();

const server = app.listen(config.PORT, () => {
  console.log(`AccessLens listening on http://localhost:${config.PORT} (${config.NODE_ENV})`);
});

// Render and Docker send SIGTERM on shutdown. Stop taking new
// connections and let in-flight requests finish before exiting.
function shutdown(signal: string): void {
  console.log(`${signal} received, shutting down`);
  server.close(() => process.exit(0));
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
