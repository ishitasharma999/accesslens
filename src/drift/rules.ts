import type { DriftRule, Severity } from "../db/schema.js";
import { exceeds, type Permission } from "../policy/permissions.js";
import type { RolesPolicy } from "../policy/roles.js";

// Everything the rules need, already loaded from the database.
export interface DriftInputs {
  employees: { email: string; role: string; status: string; endDate: string | null; githubLogin: string | null }[];
  members: { login: string; orgRole: string }[];
  teamMemberships: { teamSlug: string; login: string }[];
  repoPermissions: { repo: string; login: string; permission: Permission }[];
}

export interface DriftFinding {
  rule: DriftRule;
  login: string;
  resource: string;
  severity: Severity;
  details: Record<string, unknown>;
}

// Pure function: same inputs, same findings. No database, no clock (today is
// passed in), so every rule is easy to unit test.
export function evaluateDrift(inputs: DriftInputs, policy: RolesPolicy, today: string): DriftFinding[] {
  const findings: DriftFinding[] = [];

  const employeeByLogin = new Map(
    inputs.employees.filter((e) => e.githubLogin !== null).map((e) => [e.githubLogin as string, e]),
  );

  // Everyone with any access: org members plus repo collaborators
  // (outside collaborators have repo access without being members).
  const loginsWithAccess = new Set([...inputs.members.map((m) => m.login), ...inputs.repoPermissions.map((p) => p.login)]);

  for (const login of [...loginsWithAccess].sort()) {
    const employee = employeeByLogin.get(login);

    // UNMAPPED_ACCOUNT: access, but HR does not know who this is.
    if (!employee) {
      const isAdmin = inputs.members.some((m) => m.login === login && m.orgRole === "admin");
      findings.push({
        rule: "UNMAPPED_ACCOUNT",
        login,
        resource: "org",
        // An unknown person who is an org owner is the worst case.
        severity: isAdmin ? "critical" : "high",
        details: { reason: "GitHub account with access is not linked to any employee in the HR roster" },
      });
      continue;
    }

    // ORPHANED_ACCOUNT: the person has left but still has access.
    // An end_date in the past counts even if HR forgot to set status=terminated.
    const hasLeft = employee.status === "terminated" || (employee.endDate !== null && employee.endDate < today);
    if (hasLeft) {
      findings.push({
        rule: "ORPHANED_ACCOUNT",
        login,
        resource: "org",
        severity: "critical", // a former employee can still read or push code
        details: { status: employee.status, endDate: employee.endDate, reason: "Employee has left but still has access" },
      });
      // The whole account should go; listing each excess permission too would be noise.
      continue;
    }

    const role = policy[employee.role];
    if (!role) {
      // The roster import rejects unknown roles, so this means the policy changed
      // under existing data. Fail the run loudly rather than skip the person.
      throw new Error(`Employee role "${employee.role}" is not defined in the roles policy`);
    }

    // PRIVILEGE_CREEP (repos): more permission on a repo than the role allows.
    for (const p of inputs.repoPermissions.filter((p) => p.login === login)) {
      if (exceeds(p.permission, role.maxRepoPermission)) {
        findings.push({
          rule: "PRIVILEGE_CREEP",
          login,
          resource: `repo:${p.repo}`,
          // Admin on a repo can change its settings and protections.
          severity: p.permission === "admin" ? "high" : "medium",
          details: { role: employee.role, actual: p.permission, allowed: role.maxRepoPermission },
        });
      }
    }

    // PRIVILEGE_CREEP (teams): in a team the role is not allowed to be in.
    for (const t of inputs.teamMemberships.filter((t) => t.login === login)) {
      if (!role.allowedTeams.includes(t.teamSlug)) {
        findings.push({
          rule: "PRIVILEGE_CREEP",
          login,
          resource: `team:${t.teamSlug}`,
          severity: "medium",
          details: { role: employee.role, team: t.teamSlug, allowedTeams: role.allowedTeams },
        });
      }
    }

    // STALE_ADMIN: still an org owner although the current role does not allow it,
    // typically left over from a past role or a one-off task.
    const isOrgAdmin = inputs.members.some((m) => m.login === login && m.orgRole === "admin");
    if (isOrgAdmin && !role.orgAdminAllowed) {
      findings.push({
        rule: "STALE_ADMIN",
        login,
        resource: "org-admin",
        severity: "high",
        details: { role: employee.role, reason: "Org admin, but the role does not allow org admin" },
      });
    }
  }

  return findings;
}
