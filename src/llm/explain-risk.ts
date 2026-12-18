import type Anthropic from "@anthropic-ai/sdk";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../audit/log.js";
import type { Db } from "../db/client.js";
import {
  employees,
  findings,
  githubMembers,
  githubRepoPermissions,
  githubTeamMemberships,
  users,
} from "../db/schema.js";
import { AppError } from "../lib/errors.js";
import type { RolesPolicy } from "../policy/roles.js";
import { callModel, type LlmClient } from "./call-model.js";
import { Pseudonymizer } from "./pseudonymize.js";

type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type Tool = Anthropic.Beta.Messages.BetaTool;
type ToolResult = Anthropic.Beta.Messages.BetaToolResultBlockParam;

export interface ExplainDeps {
  db: Db;
  client: LlmClient;
  model: string;
  policy: RolesPolicy;
  actor: string; // for the audit log
}

export interface RiskExplanation {
  findingId: number;
  explanation: string;
  model: string;
  toolCalls: string[];
}

const MAX_TURNS = 8;

const SYSTEM_PROMPT = `You explain access-control findings to a security reviewer preparing a SOC 2 access review.
People are identified only by pseudonyms such as USER_3. Never guess who a pseudonym is.
Use the tools to look up the person's current access and the policy for their role before answering.
Answer in plain text under 180 words with three short parts: what the finding means, why it is a risk, and the recommended action.`;

// Strict schemas: the API guarantees tool inputs match them exactly.
const TOOLS: Tool[] = [
  {
    name: "get_user_access",
    description:
      "Current GitHub access of one person: org role, teams, repo permissions, and their HR role, status and end date. Takes the pseudonym (e.g. USER_3).",
    input_schema: {
      type: "object",
      properties: { user: { type: "string", description: "Pseudonym such as USER_3" } },
      required: ["user"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "get_role_policy",
    description: "What a role is allowed to have: highest repo permission, allowed teams, whether org admin is allowed.",
    input_schema: {
      type: "object",
      properties: { role: { type: "string", description: "Role name, e.g. engineer" } },
      required: ["role"],
      additionalProperties: false,
    },
    strict: true,
  },
];

// Build the pseudonym table from everyone we hold data about.
async function buildPseudonymizer(db: Db): Promise<Pseudonymizer> {
  const roster = await db.select().from(employees);
  const members = await db.select({ login: githubMembers.login }).from(githubMembers);
  const repoLogins = await db.select({ login: githubRepoPermissions.login }).from(githubRepoPermissions);
  const teamLogins = await db.select({ login: githubTeamMemberships.login }).from(githubTeamMemberships);
  const appUsers = await db.select({ name: users.name, email: users.email }).from(users);

  return new Pseudonymizer(
    [
      ...roster.map((e) => ({ name: e.name, email: e.email, login: e.githubLogin })),
      ...[...members, ...repoLogins, ...teamLogins].map((m) => ({ login: m.login })),
      ...appUsers,
    ],
    // Our own prompt text: words in it are never redacted as name parts.
    SYSTEM_PROMPT + JSON.stringify(TOOLS),
  );
}

async function runTool(
  name: string,
  input: unknown,
  db: Db,
  policy: RolesPolicy,
  pseudo: Pseudonymizer,
): Promise<{ content: string; isError: boolean }> {
  if (name === "get_user_access") {
    const parsed = z.object({ user: z.string() }).safeParse(input);
    const login = parsed.success ? pseudo.loginForPseudonym(parsed.data.user) : undefined;
    if (!login) return { content: "Unknown user pseudonym", isError: true };

    const [member] = await db.select().from(githubMembers).where(eq(githubMembers.login, login));
    const teams = await db.select().from(githubTeamMemberships).where(eq(githubTeamMemberships.login, login));
    const repos = await db.select().from(githubRepoPermissions).where(eq(githubRepoPermissions.login, login));
    const [employee] = await db.select().from(employees).where(eq(employees.githubLogin, login));

    const result = {
      user: pseudo.pseudonymForLogin(login),
      orgRole: member?.orgRole ?? "not an org member",
      teams: teams.map((t) => t.teamSlug),
      repos: repos.map((r) => ({ repo: r.repo, permission: r.permission })),
      hr: employee ? { role: employee.role, status: employee.status, endDate: employee.endDate } : "not in the HR roster",
    };
    // Redact again on the way out: repo or team names could contain a person's name.
    return { content: pseudo.redact(JSON.stringify(result)), isError: false };
  }

  if (name === "get_role_policy") {
    const parsed = z.object({ role: z.string() }).safeParse(input);
    if (!parsed.success || !Object.hasOwn(policy, parsed.data.role)) {
      return { content: `Unknown role. Known roles: ${Object.keys(policy).join(", ")}`, isError: true };
    }
    return { content: JSON.stringify({ role: parsed.data.role, ...policy[parsed.data.role] }), isError: false };
  }

  return { content: `Unknown tool ${name}`, isError: true };
}

// Ask the model to explain one finding, letting it look up access and policy
// through tools. A manual tool-use loop, so every request goes through
// callModel's PII guard.
export async function explainRisk(deps: ExplainDeps, findingId: number): Promise<RiskExplanation> {
  const [finding] = await deps.db.select().from(findings).where(eq(findings.id, findingId));
  if (!finding) throw new AppError("Finding not found", "NOT_FOUND");

  const pseudo = await buildPseudonymizer(deps.db);
  const knownPii = pseudo.knownValues();

  const findingForModel = pseudo.redactValue({
    rule: finding.rule,
    user: pseudo.pseudonymForLogin(finding.login),
    resource: finding.resource,
    severity: finding.severity,
    status: finding.status,
    details: finding.details,
    firstSeenAt: finding.firstSeenAt.toISOString(),
  });

  const messages: MessageParam[] = [
    { role: "user", content: `Explain this finding:\n${JSON.stringify(findingForModel, null, 2)}` },
  ];
  const toolCalls: string[] = [];

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const response = await callModel(
      deps.client,
      {
        model: deps.model,
        max_tokens: 16000,
        system: SYSTEM_PROMPT,
        tools: TOOLS,
        messages,
        // Adaptive thinking is on by default; effort set explicitly.
        output_config: { effort: "medium" },
        // If a safety classifier declines, the API retries on a fallback model in the same call.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      },
      knownPii,
    );

    if (response.stop_reason === "refusal") {
      throw new AppError("The model declined to explain this finding", "MODEL_REFUSED");
    }
    if (response.stop_reason === "max_tokens") {
      throw new Error("Model response was cut off (max_tokens)");
    }

    // Send the full content back, thinking blocks included, as the API requires.
    messages.push({ role: "assistant", content: response.content });

    if (response.stop_reason === "tool_use") {
      const results: ToolResult[] = [];
      for (const block of response.content) {
        if (block.type !== "tool_use") continue;
        toolCalls.push(block.name);
        const result = await runTool(block.name, block.input, deps.db, deps.policy, pseudo);
        results.push({ type: "tool_result", tool_use_id: block.id, content: result.content, is_error: result.isError });
      }
      // All results of one turn go back in one user message.
      messages.push({ role: "user", content: results });
      continue;
    }

    if (response.stop_reason === "pause_turn") {
      continue;
    }

    // end_turn (or stop_sequence): the answer is the text blocks.
    const text = response.content
      .filter((b): b is Anthropic.Beta.Messages.BetaTextBlock => b.type === "text")
      .map((b) => b.text)
      .join("\n")
      .trim();

    await recordAudit(deps.db, {
      actor: deps.actor,
      action: "finding.explained",
      entityType: "finding",
      entityId: String(findingId),
      // No prompt or answer text in the log, just what happened.
      data: { model: response.model, toolCalls },
    });

    return { findingId, explanation: pseudo.restore(text), model: response.model, toolCalls };
  }

  throw new Error(`Model did not finish within ${MAX_TURNS} turns`);
}
