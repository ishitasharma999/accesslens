import { describe, expect, it } from "vitest";
import { evaluateDrift, type DriftInputs } from "../src/drift/rules.js";
import type { RolesPolicy } from "../src/policy/roles.js";

const policy: RolesPolicy = {
  engineer: { maxRepoPermission: "write", allowedTeams: ["engineering"], orgAdminAllowed: false },
  manager: { maxRepoPermission: "admin", allowedTeams: ["engineering", "leads"], orgAdminAllowed: true },
};

const TODAY = "2026-12-18";

function inputs(overrides: Partial<DriftInputs>): DriftInputs {
  return { employees: [], members: [], teamMemberships: [], repoPermissions: [], ...overrides };
}

const employee = (login: string, role = "engineer", status = "active", endDate: string | null = null) => ({
  email: `${login}@example.com`,
  role,
  status,
  endDate,
  githubLogin: login,
});

describe("evaluateDrift", () => {
  it("returns nothing when access matches policy", () => {
    const result = evaluateDrift(
      inputs({
        employees: [employee("ann")],
        members: [{ login: "ann", orgRole: "member" }],
        teamMemberships: [{ teamSlug: "engineering", login: "ann" }],
        repoPermissions: [{ repo: "api", login: "ann", permission: "write" }],
      }),
      policy,
      TODAY,
    );
    expect(result).toEqual([]);
  });

  it("UNMAPPED_ACCOUNT for members and outside collaborators unknown to HR", () => {
    const result = evaluateDrift(
      inputs({
        members: [{ login: "ghost", orgRole: "member" }],
        repoPermissions: [{ repo: "api", login: "outsider", permission: "read" }],
      }),
      policy,
      TODAY,
    );
    expect(result.map((f) => [f.rule, f.login, f.resource])).toEqual([
      ["UNMAPPED_ACCOUNT", "ghost", "org"],
      ["UNMAPPED_ACCOUNT", "outsider", "org"],
    ]);
  });

  it("ORPHANED_ACCOUNT for terminated employees and for a past end_date, and nothing else for them", () => {
    const result = evaluateDrift(
      inputs({
        employees: [employee("gone", "engineer", "terminated", "2026-11-30"), employee("leaving", "engineer", "active", "2026-12-01")],
        members: [
          { login: "gone", orgRole: "admin" },
          { login: "leaving", orgRole: "member" },
        ],
        repoPermissions: [{ repo: "api", login: "gone", permission: "admin" }],
      }),
      policy,
      TODAY,
    );
    expect(result.map((f) => [f.rule, f.login])).toEqual([
      ["ORPHANED_ACCOUNT", "gone"],
      ["ORPHANED_ACCOUNT", "leaving"],
    ]);
  });

  it("an end_date today or in the future is not orphaned yet", () => {
    const result = evaluateDrift(
      inputs({ employees: [employee("lastday", "engineer", "active", TODAY)], members: [{ login: "lastday", orgRole: "member" }] }),
      policy,
      TODAY,
    );
    expect(result).toEqual([]);
  });

  it("PRIVILEGE_CREEP for excess repo permission and for teams outside the role", () => {
    const result = evaluateDrift(
      inputs({
        employees: [employee("ann")],
        members: [{ login: "ann", orgRole: "member" }],
        teamMemberships: [
          { teamSlug: "engineering", login: "ann" },
          { teamSlug: "leads", login: "ann" },
        ],
        repoPermissions: [
          { repo: "api", login: "ann", permission: "admin" },
          { repo: "web", login: "ann", permission: "write" },
        ],
      }),
      policy,
      TODAY,
    );
    expect(result).toEqual([
      {
        rule: "PRIVILEGE_CREEP",
        login: "ann",
        resource: "repo:api",
        severity: "high",
        details: { role: "engineer", actual: "admin", allowed: "write" },
      },
      {
        rule: "PRIVILEGE_CREEP",
        login: "ann",
        resource: "team:leads",
        severity: "medium",
        details: { role: "engineer", team: "leads", allowedTeams: ["engineering"] },
      },
    ]);
  });

  it("STALE_ADMIN for an org admin whose role does not allow it, not for one whose role does", () => {
    const result = evaluateDrift(
      inputs({
        employees: [employee("ann"), employee("boss", "manager")],
        members: [
          { login: "ann", orgRole: "admin" },
          { login: "boss", orgRole: "admin" },
        ],
      }),
      policy,
      TODAY,
    );
    expect(result.map((f) => [f.rule, f.login, f.resource])).toEqual([["STALE_ADMIN", "ann", "org-admin"]]);
  });

  it("throws if an employee's role is missing from the policy", () => {
    expect(() =>
      evaluateDrift(inputs({ employees: [employee("ann", "astronaut")], members: [{ login: "ann", orgRole: "member" }] }), policy, TODAY),
    ).toThrow(/astronaut/);
  });
});

describe("severity", () => {
  it("rates each finding by risk", () => {
    const result = evaluateDrift(
      inputs({
        employees: [employee("gone", "engineer", "terminated", "2026-11-30"), employee("ann")],
        members: [
          { login: "gone", orgRole: "member" },
          { login: "ann", orgRole: "admin" },
          { login: "ghost-admin", orgRole: "admin" },
          { login: "ghost", orgRole: "member" },
        ],
        repoPermissions: [{ repo: "web", login: "ann", permission: "maintain" }],
      }),
      policy,
      TODAY,
    );
    expect(result.map((f) => `${f.rule} ${f.login} ${f.severity}`)).toEqual([
      "PRIVILEGE_CREEP ann medium",
      "STALE_ADMIN ann high",
      "UNMAPPED_ACCOUNT ghost high",
      "UNMAPPED_ACCOUNT ghost-admin critical",
      "ORPHANED_ACCOUNT gone critical",
    ]);
  });
});
