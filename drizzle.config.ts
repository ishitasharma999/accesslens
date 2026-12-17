import { defineConfig } from "drizzle-kit";

// Used only by drizzle-kit (the CLI that generates SQL migration files
// from src/db/schema.ts). The app never imports this file.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
});
