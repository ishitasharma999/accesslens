import { config } from "../config.js";
import { runMigrations } from "../db/migrate.js";

// Usage: npm run db:migrate          (DATABASE_URL)
//        npm run db:migrate -- --test (TEST_DATABASE_URL)
const useTestDb = process.argv.includes("--test");
const url = useTestDb ? config.TEST_DATABASE_URL : config.databaseUrl;

if (!url) {
  console.error("No database URL configured");
  process.exit(1);
}

await runMigrations(url);
console.log(`Migrations applied (${useTestDb ? "test" : config.NODE_ENV} database)`);
