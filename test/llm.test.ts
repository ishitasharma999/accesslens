import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { db, pool } from "../src/db/client.js";
import { auditLog, employees, findings } from "../src/db/schema.js";
import { runDrift } from "../src/drift/run.js";
import { callModel, PiiLeakError } from "../src/llm/call-model.js";
import { explainRisk } from "../src/llm/explain-risk.js";
import { findKnownPii, Pseudonymizer } from "../src/llm/pseudonymize.js";
import type { RolesPolicy } from "../src/policy/roles.js";
import { testApp } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { FakeLlm, text, toolUse } from "./helpers/fake-llm.js";
import { gql } from "./helpers/graphql.js";
import { seedDriftScenario } from "./helpers/seed.js";
import { userWithToken } from "./helpers/users.js";

const policy: RolesPolicy = {
  engineer: { maxRepoPermission: "write", allowedTeams: ["engineering"], orgAdminAllowed: false },
};

// Every personal value in the seeded scenario (see helpers/seed.ts). If any of
// these appears in anything sent to the model, the test fails.
const SEEDED_PII = ["ann", "bob", "carl", "ghost", "ann@example.com", "bob@example.com", "carl@example.com", "Ann", "Bob", "Carl"];

function assertNoPii(requests: unknown[]) {
  for (const req of requests) {
    const json = JSON.stringify(req);
    const leaked = findKnownPii(json, SEEDED_PII.map((v) => v.toLowerCase()));
    expect(leaked, `PII "${leaked}" was sent to the model`).toBeNull();
  }
}

// Read the pseudonym the model was given for the finding's user.
function userPseudonym(req: { messages: { content?: unknown }[] }): string {
  const first = JSON.stringify(req.messages[0]?.content);
  return /USER_\d+/.exec(first)![0];
}

beforeEach(async () => {
  await resetDb();
  await seedDriftScenario();
  await runDrift(pool, { runKey: "seed", policy, today: "2026-12-18" });
});
afterAll(async () => {
  await pool.end();
});

describe("Pseudonymizer", () => {
  const p = new Pseudonymizer([
    { name: "Ann Lee", email: "ann.lee@example.com", login: "ann-l" },
    { name: "Rao, Kavya", email: "kavya@example.com", login: null },
    { login: "ann-l" }, // same person seen again via GitHub
  ]);

  it("gives all identifiers of one person the same pseudonym", () => {
    expect(p.redact("ann-l is Ann Lee <ann.lee@example.com>")).toBe("USER_1 is USER_1 <USER_1>");
    expect(p.redact("Kavya Rao kavya@example.com")).toBe("USER_2 USER_2 USER_2");
  });

  it("matches case-insensitively but only whole words", () => {
    expect(p.redact("ANN signed the annual report")).toBe("USER_1 signed the annual report");
  });

  it("does not treat a name part that is a word of our own prompt as identifying", () => {
    const own = new Pseudonymizer(
      [{ name: "Prod Admin", email: "ops@example.com" }, { name: "Policy Smith", login: "psmith" }],
      "Explain whether org admin is allowed by the role policy.",
    );
    // "admin" and "policy" stay untouched in our own text...
    expect(own.redact("whether org admin is allowed by the role policy")).toBe("whether org admin is allowed by the role policy");
    expect(own.knownValues()).not.toContain("admin");
    expect(own.knownValues()).not.toContain("policy");
    // ...but the full names, the other name parts, emails and logins are still protected.
    expect(own.redact("Prod Admin, ops@example.com, Policy Smith, Smith, psmith, prod")).toBe(
      "USER_1, USER_1, USER_2, USER_2, USER_2, USER_1",
    );
  });

  it("maps pseudonyms back to logins for the human reader", () => {
    expect(p.restore("USER_1 should lose admin")).toBe("ann-l should lose admin");
    expect(p.loginForPseudonym("user_1")).toBe("ann-l");
  });
});

describe("callModel guard", () => {
  it("throws before sending if any known value is in the request, in any case", async () => {
    const llm = new FakeLlm([() => ({ content: [text("hi")], stop_reason: "end_turn" })]);
    const request = { model: "m", max_tokens: 10, messages: [{ role: "user" as const, content: "why does BOB still have access?" }] };

    await expect(callModel(llm, request, ["bob"])).rejects.toBeInstanceOf(PiiLeakError);
    expect(llm.requests).toHaveLength(0); // nothing left the process
  });

  it("never includes the leaked value in the error message", async () => {
    const llm = new FakeLlm([]);
    const err = await callModel(llm, { model: "m", max_tokens: 10, messages: [{ role: "user", content: "carl@example.com" }] }, [
      "carl@example.com",
    ]).then(
      () => null,
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(PiiLeakError);
    expect(err?.message).not.toContain("carl");
  });

  it("checks what we send, not the model's own earlier replies", async () => {
    const llm = new FakeLlm([() => ({ content: [text("ok")], stop_reason: "end_turn" })]);
    // Someone is named "Will"; the model wrote "will" in an earlier turn.
    const request = {
      model: "m",
      max_tokens: 10,
      messages: [
        { role: "user" as const, content: "explain USER_1" },
        { role: "assistant" as const, content: "This will need a closer look." },
        { role: "user" as const, content: "continue" },
      ],
    };
    await callModel(llm, request, ["will"]);
    expect(llm.requests).toHaveLength(1);

    // But the same word in content we send is still blocked.
    await expect(
      callModel(llm, { ...request, messages: [{ role: "user" as const, content: "Will has admin" }] }, ["will"]),
    ).rejects.toBeInstanceOf(PiiLeakError);
  });

  it("sends clean requests", async () => {
    const llm = new FakeLlm([() => ({ content: [text("ok")], stop_reason: "end_turn" })]);
    await callModel(llm, { model: "m", max_tokens: 10, messages: [{ role: "user", content: "USER_1 has admin" }] }, ["bob"]);
    expect(llm.requests).toHaveLength(1);
  });
});

describe("explainRisk with a mocked model", () => {
  async function creepFinding() {
    const [f] = await db.select().from(findings).where(eq(findings.rule, "PRIVILEGE_CREEP"));
    return f!;
  }

  function scriptedLlm() {
    return new FakeLlm([
      // Turn 1: look up the user named in the finding.
      (req) => ({ content: [toolUse("t1", "get_user_access", { user: userPseudonym(req) })], stop_reason: "tool_use" }),
      // Turn 2: look up their role's policy.
      () => ({ content: [toolUse("t2", "get_role_policy", { role: "engineer" })], stop_reason: "tool_use" }),
      // Turn 3: answer, referring to the user by pseudonym.
      (req) => ({
        content: [text(`${userPseudonym(req)} is an engineer with admin on repo api; engineers may only have write. Reduce to write.`)],
        stop_reason: "end_turn",
      }),
    ]);
  }

  it("runs the tool loop, sends no personal data at all, and restores the login in the answer", async () => {
    const finding = await creepFinding();
    const llm = scriptedLlm();

    const result = await explainRisk({ db, client: llm, model: "claude-haiku-5-5", policy, actor: "user:1" }, finding.id);

    // THE leak test: nothing in any of the 3 requests contains a name, email or login.
    expect(llm.requests).toHaveLength(3);
    assertNoPii(llm.requests);

    expect(result.toolCalls).toEqual(["get_user_access", "get_role_policy"]);
    expect(result.explanation).toBe("ann is an engineer with admin on repo api; engineers may only have write. Reduce to write.");

    // The tool results that went back to the model were correct, and pseudonymized.
    const toolResult = JSON.stringify(llm.requests[1]?.messages.at(-1));
    expect(toolResult).toContain('\\"permission\\":\\"admin\\"');
    expect(toolResult).toContain('\\"role\\":\\"engineer\\"');

    // Request shape: model, tools are strict, fallback enabled.
    const first = llm.requests[0]!;
    expect(first.model).toBe("claude-haiku-5-5");
    expect(first.tools?.every((t) => "strict" in t && t.strict === true)).toBe(true);
    expect(first.fallbacks).toBe("default");
  });

  it("also keeps PII out when the finding details and tool results contain names", async () => {
    // Put a person's name and email into places a careless implementation would forward as-is.
    await db.update(findings).set({ details: { note: "Flagged by Bob (bob@example.com) for Carl" } });
    await db.update(employees).set({ role: "engineer" }).where(eq(employees.githubLogin, "ann"));
    const finding = await creepFinding();
    const llm = scriptedLlm();

    await explainRisk({ db, client: llm, model: "m", policy, actor: "user:1" }, finding.id);
    assertNoPii(llm.requests);
  });

  it("still works when an app user's name contains a word of the prompt (the Prod Admin incident)", async () => {
    // In production an admin named "Prod Admin" made every request look like a leak,
    // because "admin" is in the system prompt and tool descriptions.
    await userWithToken("admin", "ops@example.com");
    await db.execute(sql`update users set name = 'Prod Admin' where email = 'ops@example.com'`);
    const finding = await creepFinding();
    const llm = scriptedLlm();

    const result = await explainRisk({ db, client: llm, model: "m", policy, actor: "user:1" }, finding.id);

    expect(llm.requests).toHaveLength(3);
    assertNoPii(llm.requests);
    // The admin's full name and email are still guarded: neither was sent.
    expect(findKnownPii(JSON.stringify(llm.requests), ["prod admin", "ops@example.com", "prod"])).toBeNull();
    expect(result.toolCalls).toEqual(["get_user_access", "get_role_policy"]);
  });

  it("an unknown pseudonym from the model gets an error tool result, not a crash", async () => {
    const finding = await creepFinding();
    const llm = new FakeLlm([
      () => ({ content: [toolUse("t1", "get_user_access", { user: "USER_999" })], stop_reason: "tool_use" }),
      () => ({ content: [text("Could not look that user up.")], stop_reason: "end_turn" }),
    ]);
    await explainRisk({ db, client: llm, model: "m", policy, actor: "user:1" }, finding.id);
    const lastToolResult = (llm.requests[1]?.messages.at(-1)?.content as { is_error?: boolean }[])[0];
    expect(lastToolResult?.is_error).toBe(true);
  });

  it("reports a refusal and records an audit entry only on success", async () => {
    const finding = await creepFinding();
    const refusing = new FakeLlm([() => ({ content: [], stop_reason: "refusal" })]);
    await expect(explainRisk({ db, client: refusing, model: "m", policy, actor: "user:1" }, finding.id)).rejects.toMatchObject({
      code: "MODEL_REFUSED",
    });
    expect(await db.select().from(auditLog).where(eq(auditLog.action, "finding.explained"))).toHaveLength(0);

    await explainRisk({ db, client: scriptedLlm(), model: "m", policy, actor: "user:7" }, finding.id);
    const [entry] = await db.select().from(auditLog).where(eq(auditLog.action, "finding.explained"));
    expect(entry).toMatchObject({ actor: "user:7", entityId: String(finding.id) });
    expect(JSON.stringify(entry?.data)).not.toContain("ann");
  });
});

describe("explainFindingRisk mutation", () => {
  const MUTATION = `mutation ($id: ID!) { explainFindingRisk(findingId: $id) { explanation toolCalls } }`;

  it("answers SERVICE_UNAVAILABLE without an API key", async () => {
    const { token } = await userWithToken("reviewer");
    const res = await gql(testApp(), MUTATION, { id: "1" }, token);
    expect(res.errors?.[0]?.extensions?.code).toBe("SERVICE_UNAVAILABLE");
  });

  it("returns the explanation for a logged-in reviewer and refuses anonymous callers", async () => {
    const [f] = await db.select().from(findings).where(eq(findings.rule, "PRIVILEGE_CREEP"));
    const llm = new FakeLlm([() => ({ content: [text("Reduce to write.")], stop_reason: "end_turn" })]);
    const app = testApp({ llm: { client: llm, model: "claude-haiku-5-5" } });

    expect((await gql(app, MUTATION, { id: String(f!.id) })).errors?.[0]?.extensions?.code).toBe("UNAUTHENTICATED");

    const { token } = await userWithToken("reviewer");
    const res = await gql(app, MUTATION, { id: String(f!.id) }, token);
    expect(res.errors).toBeUndefined();
    expect(res.data.explainFindingRisk).toEqual({ explanation: "Reduce to write.", toolCalls: [] });
  });
});

describe("explanation quota", () => {
  it("stops one user after the hourly limit, even inside a single aliased request", async () => {
    const { EXPLANATIONS_PER_HOUR } = await import("../src/llm/quota.js");
    const [f] = await db.select().from(findings).where(eq(findings.rule, "PRIVILEGE_CREEP"));
    const replies = Array.from({ length: EXPLANATIONS_PER_HOUR + 5 }, () => () => ({
      content: [text("ok")],
      stop_reason: "end_turn" as const,
    }));
    const llm = new FakeLlm(replies);
    const app = testApp({ llm: { client: llm, model: "m" } });
    const { token } = await userWithToken("reviewer");

    // One request, EXPLANATIONS_PER_HOUR + 3 aliased calls.
    const fields = Array.from({ length: EXPLANATIONS_PER_HOUR + 3 }, (_, i) => `e${i}: explainFindingRisk(findingId: "${f!.id}") { explanation }`);
    const res = await gql(app, `mutation { ${fields.join(" ")} }`, {}, token);

    expect(llm.requests).toHaveLength(EXPLANATIONS_PER_HOUR);
    // The field is non-null, so the first refusal nulls the whole result and
    // GraphQL stops running the remaining aliased mutations.
    expect(res.errors?.map((e) => e.extensions?.code)).toEqual(["TOO_MANY_REQUESTS"]);

    // Another user still has their own quota.
    const other = await userWithToken("auditor");
    const ok = await gql(app, `mutation { explainFindingRisk(findingId: "${f!.id}") { explanation } }`, {}, other.token);
    expect(ok.errors).toBeUndefined();
  });
});
