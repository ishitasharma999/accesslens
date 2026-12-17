import type { Octokit } from "@octokit/rest";
import type { Permission } from "../policy/permissions.js";

export interface GithubSnapshot {
  members: { login: string; githubId: number; orgRole: "admin" | "member" }[];
  teamMemberships: { teamSlug: string; login: string }[];
  repoPermissions: { repo: string; login: string; permission: Permission }[];
}

// GitHub returns permissions as booleans; the highest true one is the effective level.
export function highestPermission(p: {
  admin?: boolean;
  maintain?: boolean;
  push?: boolean;
  triage?: boolean;
  pull?: boolean;
}): Permission | null {
  if (p.admin) return "admin";
  if (p.maintain) return "maintain";
  if (p.push) return "write";
  if (p.triage) return "triage";
  if (p.pull) return "read";
  return null;
}

// Read who has access to the org right now. Read-only: makes no changes on GitHub.
// paginate() follows the Link header until the last page, 100 items per page.
export async function fetchSnapshot(octokit: Octokit, org: string): Promise<GithubSnapshot> {
  // Org members, and separately the admins, to know each member's org role.
  const allMembers = await octokit.paginate(octokit.rest.orgs.listMembers, { org, per_page: 100 });
  const admins = await octokit.paginate(octokit.rest.orgs.listMembers, { org, role: "admin", per_page: 100 });
  const adminLogins = new Set(admins.map((m) => m.login.toLowerCase()));

  const members = allMembers.map((m) => {
    const login = m.login.toLowerCase(); // logins are case-insensitive; the roster is lowercased too
    return { login, githubId: m.id, orgRole: adminLogins.has(login) ? ("admin" as const) : ("member" as const) };
  });

  // Teams and their members.
  const teams = await octokit.paginate(octokit.rest.teams.list, { org, per_page: 100 });
  const teamMemberships: GithubSnapshot["teamMemberships"] = [];
  for (const team of teams) {
    const teamMembers = await octokit.paginate(octokit.rest.teams.listMembersInOrg, {
      org,
      team_slug: team.slug,
      per_page: 100,
    });
    for (const m of teamMembers) {
      teamMemberships.push({ teamSlug: team.slug, login: m.login.toLowerCase() });
    }
  }

  // Every repo and the effective permission of everyone who can access it.
  // affiliation=all includes access through org base permission, teams and
  // direct grants (outside collaborators too), which is what an auditor cares about.
  const repos = await octokit.paginate(octokit.rest.repos.listForOrg, { org, type: "all", per_page: 100 });
  const repoPermissions: GithubSnapshot["repoPermissions"] = [];
  for (const repo of repos) {
    const collaborators = await octokit.paginate(octokit.rest.repos.listCollaborators, {
      owner: org,
      repo: repo.name,
      affiliation: "all",
      per_page: 100,
    });
    for (const c of collaborators) {
      const permission = highestPermission(c.permissions ?? {});
      if (permission) {
        repoPermissions.push({ repo: repo.name, login: c.login.toLowerCase(), permission });
      }
    }
  }

  return { members, teamMemberships, repoPermissions };
}
