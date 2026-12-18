import { existsSync } from "node:fs";
import { z } from "zod";

// Load .env into process.env if it exists. Node 22 has this built in,
// so we do not need the dotenv package. Variables already set in the
// real environment win over the file.
if (existsSync(".env")) {
  process.loadEnvFile(".env");
}

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.url(),
  // Only required when running tests.
  TEST_DATABASE_URL: z.url().optional(),
  // Optional so the API can start without them; the sync checks before running.
  // An empty value in .env ("GITHUB_TOKEN=") counts as not set.
  GITHUB_ORG: z.string().optional().transform((v) => v || undefined),
  GITHUB_TOKEN: z.string().optional().transform((v) => v || undefined),
  // Signs login tokens. Long and random; generate with:
  // node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  // Shared secret configured on the GitHub org webhook. Optional: without it
  // the webhook endpoint answers 503.
  GITHUB_WEBHOOK_SECRET: z.string().optional().transform((v) => v || undefined),
  // LLM risk explanations (step 11). Optional: without a key the feature answers
  // "not configured" and everything else works.
  ANTHROPIC_API_KEY: z.string().optional().transform((v) => v || undefined),
  ANTHROPIC_MODEL: z.string().default("claude-haiku-5-5"),
  // Scheduled sync + drift. Defaults to on, except in tests.
  // Email of an AUDITOR account the home page hands out as a one-click demo. Unset = no demo.
  DEMO_USER_EMAIL: z.string().optional().transform((v) => v || undefined),
  SCHEDULER_ENABLED: z.enum(["true", "false"]).optional(),
  DRIFT_INTERVAL_MINUTES: z.coerce.number().int().min(1).default(60),
});

export type Config = z.infer<typeof envSchema> & { databaseUrl: string; schedulerEnabled: boolean };

function loadConfig(): Config {
  const env = envSchema.parse(process.env);

  // Tests always run against the separate test database.
  let databaseUrl = env.DATABASE_URL;
  if (env.NODE_ENV === "test") {
    if (!env.TEST_DATABASE_URL) {
      throw new Error("TEST_DATABASE_URL must be set when NODE_ENV=test");
    }
    databaseUrl = env.TEST_DATABASE_URL;
  }

  const schedulerEnabled =
    env.SCHEDULER_ENABLED !== undefined ? env.SCHEDULER_ENABLED === "true" : env.NODE_ENV !== "test";

  return { ...env, databaseUrl, schedulerEnabled };
}

// Parse once at startup. A bad value crashes the process immediately
// with a clear message instead of failing later in a random place.
export const config: Config = loadConfig();
