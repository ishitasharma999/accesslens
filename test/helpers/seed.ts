import { db } from "../../src/db/client.js";
import { employees, githubMembers, githubRepoPermissions, githubTeamMemberships } from "../../src/db/schema.js";

// A small org with one problem of each kind:
//   ann   engineer, admin on repo api      -> PRIVILEGE_CREEP (repo:api)
//   bob   terminated, still a member       -> ORPHANED_ACCOUNT
//   carl  engineer but org admin           -> STALE_ADMIN
//   ghost member unknown to HR             -> UNMAPPED_ACCOUNT
export async function seedDriftScenario(): Promise<void> {
  await db.insert(employees).values([
    { email: "ann@example.com", name: "Ann", role: "engineer", status: "active", githubLogin: "ann" },
    { email: "bob@example.com", name: "Bob", role: "engineer", status: "terminated", endDate: "2026-11-30", githubLogin: "bob" },
    { email: "carl@example.com", name: "Carl", role: "engineer", status: "active", githubLogin: "carl" },
  ]);
  await db.insert(githubMembers).values([
    { login: "ann", githubId: 1, orgRole: "member" },
    { login: "bob", githubId: 2, orgRole: "member" },
    { login: "carl", githubId: 3, orgRole: "admin" },
    { login: "ghost", githubId: 4, orgRole: "member" },
  ]);
  await db.insert(githubTeamMemberships).values([{ teamSlug: "engineering", login: "ann" }]);
  await db.insert(githubRepoPermissions).values([{ repo: "api", login: "ann", permission: "admin" }]);
}
