import type { Octokit } from "@octokit/rest";
import type { Db } from "../db/client.js";
import { saveSnapshot, type SyncSummary } from "./save-snapshot.js";
import { fetchSnapshot } from "./snapshot.js";

// Full sync: read everything from GitHub first, then write in one transaction.
// If any GitHub call fails (after retries) nothing is written, so a partial
// read can never wipe good data.
export async function syncGithub(db: Db, octokit: Octokit, org: string): Promise<SyncSummary> {
  const snapshot = await fetchSnapshot(octokit, org);
  return saveSnapshot(db, snapshot);
}
