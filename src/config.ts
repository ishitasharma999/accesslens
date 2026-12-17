import { existsSync } from "node:fs";
import { z } from "zod";

// Load .env into process.env if it exists. Node 22 has this built in,
// so we do not need the dotenv package.
if (existsSync(".env")) {
  process.loadEnvFile(".env");
}

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
});

export type Config = z.infer<typeof envSchema>;

// Parse once at startup. A bad value crashes the process immediately
// with a clear message instead of failing later in a random place.
export const config: Config = envSchema.parse(process.env);
