import { runMigrations } from "../src/db/migrate.js";

export default async function setup(): Promise<void> {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    throw new Error("TEST_DATABASE_URL must be set to run tests (see .env.example)");
  }
  await runMigrations(url);
}
