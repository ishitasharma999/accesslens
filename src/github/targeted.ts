import type { Octokit } from "@octokit/rest";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { githubMembers, githubRepoPermissions, githubTeamMemberships } from "../db/schema.js";
import { fetchMembership, fetchRepoPermissions, fetchTeamMembers } from "./snapshot.js";

// Targeted resyncs refresh one slice of the snapshot after a webhook, instead
// of the whole org. Same pattern as the full sync, at a smaller scale: read
// from GitHub first, then replace just that slice in one transaction.

export async function resyncRepo(db: Db, octokit: Octokit, org: string, repo: string): Promise<number> {
  const rows = await fetchRepoPermissions(octokit, org, repo);
  await db.transaction(async (tx) => {
    await tx.delete(githubRepoPermissions).where(eq(githubRepoPermissions.repo, repo));
    if (rows.length > 0) await tx.insert(githubRepoPermissions).values(rows);
  });
  return rows.length;
}

export async function resyncTeam(db: Db, octokit: Octokit, org: string, teamSlug: string): Promise<number> {
  const rows = await fetchTeamMembers(octokit, org, teamSlug);
  await db.transaction(async (tx) => {
    await tx.delete(githubTeamMemberships).where(eq(githubTeamMemberships.teamSlug, teamSlug));
    if (rows.length > 0) await tx.insert(githubTeamMemberships).values(rows);
  });
  return rows.length;
}

// Refresh one person's org membership and role. If they are no longer a member,
// remove them and their team memberships. Their repo permissions are removed
// too: leaving the org removes member access, and any remaining outside
// collaborator access is restored by the next full sync.
export async function resyncMember(db: Db, octokit: Octokit, org: string, rawLogin: string): Promise<"member" | "removed"> {
  const login = rawLogin.toLowerCase();
  const membership = await fetchMembership(octokit, org, login);
  await db.transaction(async (tx) => {
    if (membership) {
      await tx
        .insert(githubMembers)
        .values(membership)
        .onConflictDoUpdate({ target: githubMembers.login, set: { orgRole: membership.orgRole, githubId: membership.githubId } });
    } else {
      await tx.delete(githubMembers).where(eq(githubMembers.login, login));
      await tx.delete(githubTeamMemberships).where(eq(githubTeamMemberships.login, login));
      await tx.delete(githubRepoPermissions).where(eq(githubRepoPermissions.login, login));
    }
  });
  return membership ? "member" : "removed";
}
