import { config } from "../config.js";
import { db, pool } from "../db/client.js";
import { loadSampleOrg } from "../demo/sample-org.js";
import { runDrift } from "../drift/run.js";
import { loadRolesPolicy } from "../policy/roles.js";

// Usage: npm run demo:load
// Loads the made-up company from data/sample-org and runs a drift check.
// The scheduler re-reads GitHub every hour when GITHUB_ORG and GITHUB_TOKEN
// are set, which would replace the sample snapshot, so refuse in that case.
if (config.GITHUB_ORG && config.GITHUB_TOKEN && process.argv[2] !== "--force") {
  console.error("GITHUB_ORG and GITHUB_TOKEN are set: the next GitHub sync would overwrite the sample data.");
  console.error("Unset them on the server first, or pass --force to load anyway.");
  process.exit(1);
}

try {
  const policy = loadRolesPolicy();
  const loaded = await loadSampleOrg(db, policy);
  console.log("Sample org loaded:", JSON.stringify(loaded));
  const result = await runDrift(pool, { runKey: `sample-org:${new Date().toISOString()}`, policy });
  console.log("Drift run:", JSON.stringify(result));
} catch (err) {
  console.error("Loading the sample org failed:", err);
  process.exitCode = 1;
} finally {
  await pool.end();
}
