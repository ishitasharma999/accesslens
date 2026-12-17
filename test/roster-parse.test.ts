import { describe, expect, it } from "vitest";
import type { RolesPolicy } from "../src/policy/roles.js";
import { parseRoster } from "../src/roster/parse.js";

const policy: RolesPolicy = {
  engineer: { maxRepoPermission: "write", allowedTeams: ["engineering"], orgAdminAllowed: false },
};

const HEADER = "name,email,role,status,end_date,github_login";

function csv(...lines: string[]): string {
  return [HEADER, ...lines].join("\n");
}

describe("parseRoster", () => {
  it("parses valid rows and normalizes case and empty cells", () => {
    const result = parseRoster(
      csv("Asha Rao,Asha@Example.com,engineer,ACTIVE,,Asha-R", '"Lee, Sam",sam@example.com,engineer,terminated,2026-11-30,'),
      policy,
    );

    expect(result).toEqual({
      ok: true,
      rows: [
        { name: "Asha Rao", email: "asha@example.com", role: "engineer", status: "active", endDate: null, githubLogin: "asha-r" },
        { name: "Lee, Sam", email: "sam@example.com", role: "engineer", status: "terminated", endDate: "2026-11-30", githubLogin: null },
      ],
    });
  });

  it("rejects a wrong header", () => {
    const result = parseRoster("name,email\nA,a@example.com", policy);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.line).toBe(1);
  });

  it("reports every problem with its line number", () => {
    const result = parseRoster(
      csv(
        "A,not-an-email,engineer,active,,", // line 2: bad email
        "B,b@example.com,wizard,active,,", // line 3: unknown role
        "C,c@example.com,engineer,on_leave,,", // line 4: bad status
        "D,d@example.com,engineer,active,2026-02-30,", // line 5: impossible date
        "E,e@example.com,engineer,terminated,,", // line 6: terminated without end_date
        "F,f@example.com,engineer,active,,bad_login!", // line 7: invalid login
      ),
      policy,
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.map((e) => e.line)).toEqual([2, 3, 4, 5, 6, 7]);
    expect(result.errors[1]?.message).toContain('role "wizard"');
    expect(result.errors[4]?.message).toContain("end_date");
  });

  it("rejects duplicate emails and duplicate GitHub logins (case-insensitive)", () => {
    const result = parseRoster(
      csv(
        "A,a@example.com,engineer,active,,octo",
        "B,A@EXAMPLE.COM,engineer,active,,",
        "C,c@example.com,engineer,active,,OCTO",
      ),
      policy,
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual([
      { line: 3, message: "email a@example.com already used on line 2" },
      { line: 4, message: "github_login octo already used on line 2" },
    ]);
  });

  it("rejects a row with the wrong number of columns", () => {
    const result = parseRoster(csv("A,a@example.com,engineer,active"), policy);
    expect(result.ok).toBe(false);
  });

  it("reports malformed CSV instead of throwing", () => {
    const result = parseRoster(csv('"unclosed,a@example.com,engineer,active,,'), policy);
    expect(result.ok).toBe(false);
  });
});

describe("parseRoster error collection", () => {
  it("reports an unknown role even when the same row has other errors", () => {
    const result = parseRoster(csv("A,not-an-email,wizard,active,,"), policy);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.map((e) => e.message)).toEqual([
      "email is not a valid email",
      'role "wizard" is not defined in policy/roles.json',
    ]);
  });

  it("does not treat built-in object keys like toString as roles", () => {
    const result = parseRoster(csv("A,a@example.com,toString,active,,"), policy);
    expect(result.ok).toBe(false);
  });
});
