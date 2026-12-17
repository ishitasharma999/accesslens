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

// ----- Small fetchers, used by the full sync and by webhook-triggered resyncs -----
// paginate() follows the Link header until the last page, 100 items per page.
// Logins are lowercased: they are case-insensitive and the roster is lowercased too.

export async function fetchTeamMembers(octokit: Octokit, org: string, teamSlug: string) {
  const members = await octokit.paginate(octokit.rest.teams.listMembersInOrg, { org, team_slug: teamSlug, per_page: 100 });
  return members.map((m) => ({ teamSlug, login: m.login.toLowerCase() }));
}

// Everyone who can access the repo and their effective permission.
// affiliation=all includes access through org base permission, teams and
// direct grants (outside collaborators too), which is what an auditor cares about.
export async function fetchRepoPermissions(octokit: Octokit, org: string, repo: string) {
  const collaborators = await octokit.paginate(octokit.rest.repos.listCollaborators, {
    owner: org,
    repo,
    affiliation: "all",
    per_page: 100,
  });
  const result: GithubSnapshot["repoPermissions"] = [];
  for (const c of collaborators) {
    const permission = highestPermission(c.permissions ?? {});
    if (permission) result.push({ repo, login: c.login.toLowerCase(), permission });
  }
  return result;
}

// One person's org membership, or null if they are not a member (GitHub answers 404).
export async function fetchMembership(octokit: Octokit, org: string, login: string) {
  try {
    const { data } = await octokit.rest.orgs.getMembershipForUser({ org, username: login });
    if (data.state !== "active" || !data.user) return null; // a pending invitation is not access yet
    return { login: data.user.login.toLowerCase(), githubId: data.user.id, orgRole: data.role === "admin" ? ("admin" as const) : ("member" as const) };
  } catch (err) {
    if ((err as { status?: number }).status === 404) return null;
    throw err;
  }
}

// Read who has access to the whole org right now. Read-only: makes no changes on GitHub.
export async function fetchSnapshot(octokit: Octokit, org: string): Promise<GithubSnapshot> {
  // Org members, and separately the admins, to know each member's org role.
  const allMembers = await octokit.paginate(octokit.rest.orgs.listMembers, { org, per_page: 100 });
  const admins = await octokit.paginate(octokit.rest.orgs.listMembers, { org, role: "admin", per_page: 100 });
  const adminLogins = new Set(admins.map((m) => m.login.toLowerCase()));
  const members = allMembers.map((m) => {
    const login = m.login.toLowerCase();
    return { login, githubId: m.id, orgRole: adminLogins.has(login) ? ("admin" as const) : ("member" as const) };
  });

  const teams = await octokit.paginate(octokit.rest.teams.list, { org, per_page: 100 });
  const teamMemberships: GithubSnapshot["teamMemberships"] = [];
  for (const team of teams) {
    teamMemberships.push(...(await fetchTeamMembers(octokit, org, team.slug)));
  }

  const repos = await octokit.paginate(octokit.rest.repos.listForOrg, { org, type: "all", per_page: 100 });
  const repoPermissions: GithubSnapshot["repoPermissions"] = [];
  for (const repo of repos) {
    repoPermissions.push(...(await fetchRepoPermissions(octokit, org, repo.name)));
  }

  return { members, teamMemberships, repoPermissions };
}
