import { config } from "../config.js";
import { db, pool } from "../db/client.js";
import { runDrift } from "../drift/run.js";
import { createGithubClient } from "../github/client.js";
import { syncGithub } from "../github/sync.js";
import { loadRolesPolicy } from "../policy/roles.js";

// One scheduled run: refresh the GitHub snapshot (if configured), then evaluate drift.
export async function scheduledDriftJob(runKey: string): Promise<void> {
  const result = await runDrift(pool, {
    runKey,
    // Read the policy each run, so an updated roles.json applies without a restart.
    policy: loadRolesPolicy(),
    prepare: async () => {
      if (!config.GITHUB_ORG || !config.GITHUB_TOKEN) {
        console.warn("scheduler: GITHUB_ORG/GITHUB_TOKEN not set, using the stored snapshot");
        return;
      }
      try {
        const s = await syncGithub(db, createGithubClient(config.GITHUB_TOKEN), config.GITHUB_ORG);
        console.log(`scheduler: GitHub sync done (${s.members} members, ${s.repoPermissions} repo permissions)`);
      } catch (err) {
        // The last good snapshot is still in the database; evaluate against it.
        console.error("scheduler: GitHub sync failed, using the stored snapshot", err);
      }
    },
  });

  if (result.status === "succeeded") {
    console.log(`scheduler: drift ${runKey} done`, result.summary);
  } else if (result.status === "skipped_locked") {
    console.log(`scheduler: drift ${runKey} skipped, another instance holds the lock`);
  }
}
