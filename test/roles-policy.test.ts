import { describe, expect, it } from "vitest";
import { exceeds } from "../src/policy/permissions.js";
import { loadRolesPolicy, parseRolesPolicy } from "../src/policy/roles.js";

describe("roles policy", () => {
  it("loads the real policy/roles.json", () => {
    const policy = loadRolesPolicy();
    expect(policy.engineer).toEqual({ maxRepoPermission: "write", allowedTeams: ["engineering"], orgAdminAllowed: false });
  });

  it("rejects an unknown permission level", () => {
    expect(() =>
      parseRolesPolicy({ roles: { engineer: { maxRepoPermission: "owner", allowedTeams: [], orgAdminAllowed: false } } }),
    ).toThrow();
  });

  it("rejects a role with a missing field", () => {
    expect(() => parseRolesPolicy({ roles: { engineer: { maxRepoPermission: "read", allowedTeams: [] } } })).toThrow();
  });

  it("rejects an empty roles object", () => {
    expect(() => parseRolesPolicy({ roles: {} })).toThrow();
  });
});

describe("permission ranking", () => {
  it("orders read < triage < write < maintain < admin", () => {
    expect(exceeds("admin", "write")).toBe(true);
    expect(exceeds("write", "write")).toBe(false);
    expect(exceeds("triage", "write")).toBe(false);
  });
});
