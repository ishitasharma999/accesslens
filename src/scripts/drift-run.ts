import { pool } from "../db/client.js";
import { runDrift } from "../drift/run.js";
import { loadRolesPolicy } from "../policy/roles.js";

// Usage: npm run drift:run                 (a unique manual run)
//        npm run drift:run -- my-run-key   (idempotent: a key that succeeded is skipped)
const runKey = process.argv[2] ?? `manual:${new Date().toISOString()}`;

try {
  const result = await runDrift(pool, { runKey, policy: loadRolesPolicy() });
  console.log(JSON.stringify({ runKey, ...result }, null, 2));
} catch (err) {
  console.error(`Drift run ${runKey} failed:`, err);
  process.exitCode = 1;
} finally {
  await pool.end();
}
