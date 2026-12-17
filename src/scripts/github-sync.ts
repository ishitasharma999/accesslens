import { config } from "../config.js";
import { db, pool } from "../db/client.js";
import { createGithubClient } from "../github/client.js";
import { syncGithub } from "../github/sync.js";

// Usage: npm run github:sync   (needs GITHUB_ORG and GITHUB_TOKEN in .env)
if (!config.GITHUB_ORG || !config.GITHUB_TOKEN) {
  console.error("GITHUB_ORG and GITHUB_TOKEN must be set in .env");
  process.exit(1);
}

try {
  const summary = await syncGithub(db, createGithubClient(config.GITHUB_TOKEN), config.GITHUB_ORG);
  console.log(
    `GitHub sync done for ${config.GITHUB_ORG}: ${summary.members} members, ` +
      `${summary.teamMemberships} team memberships, ${summary.repoPermissions} repo permissions`,
  );
} catch (err) {
  console.error("GitHub sync failed, stored snapshot left unchanged:", err);
  process.exitCode = 1;
} finally {
  await pool.end();
}
