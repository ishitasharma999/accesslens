import { appendAudit } from "../audit/log.js";
import type { Db } from "../db/client.js";
import { githubMembers, githubRepoPermissions, githubTeamMemberships } from "../db/schema.js";
import type { GithubSnapshot } from "./snapshot.js";

export interface SyncSummary {
  members: number;
  teamMemberships: number;
  repoPermissions: number;
}

// Replace the stored GitHub snapshot with a fresh one, atomically.
// Inside the transaction the old rows are deleted and the new ones inserted;
// other connections keep seeing the old snapshot until COMMIT, so the drift
// engine never reads a half-written state.
// actor says who wrote it: the GitHub sync, or the sample data loader.
export async function saveSnapshot(db: Db, snapshot: GithubSnapshot, actor = "system:github-sync"): Promise<SyncSummary> {
  await db.transaction(async (tx) => {
    await tx.delete(githubRepoPermissions);
    await tx.delete(githubTeamMemberships);
    await tx.delete(githubMembers);

    if (snapshot.members.length > 0) {
      await tx.insert(githubMembers).values(snapshot.members);
    }
    if (snapshot.teamMemberships.length > 0) {
      await tx.insert(githubTeamMemberships).values(snapshot.teamMemberships);
    }
    if (snapshot.repoPermissions.length > 0) {
      await tx.insert(githubRepoPermissions).values(snapshot.repoPermissions);
    }
    await appendAudit(tx, {
      actor,
      action: "github.synced",
      entityType: "github_snapshot",
      entityId: "org",
      data: {
        members: snapshot.members.length,
        teamMemberships: snapshot.teamMemberships.length,
        repoPermissions: snapshot.repoPermissions.length,
      },
    });
  });

  return {
    members: snapshot.members.length,
    teamMemberships: snapshot.teamMemberships.length,
    repoPermissions: snapshot.repoPermissions.length,
  };
}
