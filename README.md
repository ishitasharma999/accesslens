# AccessLens

[![CI](https://github.com/ishitasharma999/accesslens/actions/workflows/ci.yml/badge.svg)](https://github.com/ishitasharma999/accesslens/actions/workflows/ci.yml)

An access review and privilege drift engine for GitHub organizations.

**Live:** https://accesslens-1w0t.onrender.com. The home page explains the project in plain language and has a **one-click read-only demo**: start a session, see the findings, ask the AI to explain one, and verify the audit log, no account or GraphQL knowledge needed. The live demo runs on a made-up company (`data/sample-org`, loaded with `npm run demo:load`) that shows all four kinds of drift; the GitHub sync itself was verified against a real test org. Developers can use [GraphiQL](https://accesslens-1w0t.onrender.com/graphql), which opens with example queries. Free tier: the first request after a quiet period takes up to a minute while the service wakes up.

SOC 2 asks companies to review periodically who has access to what. AccessLens syncs who actually has access to a GitHub org, compares it with the HR roster and a role policy, flags **orphaned accounts** (people who left but still have access), **unmapped accounts**, **privilege creep** and **stale admins**, runs a reviewer **approve/revoke workflow**, and records everything in a **tamper-evident audit log**. An optional LLM feature explains a finding in plain language without any personal data leaving the server.

**Stack:** Node.js 22, TypeScript 5, Express 5, GraphQL Yoga, PostgreSQL 17 (Neon in production), Drizzle ORM, Octokit, zod, jose, Vitest + Supertest, GitHub Actions, Render.

---

## Architecture

```mermaid
flowchart LR
    subgraph Sources
        GH[GitHub org<br/>REST API]
        HR[HR roster CSV]
        POL[policy/roles.json]
    end

    subgraph AccessLens
        WH["POST /webhooks/github<br/>rate limit, HMAC, dedupe"]
        SYNC[GitHub sync<br/>full + targeted]
        SCHED[Scheduler<br/>run_key + advisory lock]
        DRIFT[Drift engine<br/>4 rules]
        GQL["GraphQL /graphql<br/>JWT + roles"]
        REV[Review workflow]
        AUD[Audit log<br/>hash chain]
        LLM[explainRisk<br/>pseudonymize + PII guard]
    end

    DB[(PostgreSQL)]
    CLAUDE[Anthropic API]

    GH -- webhooks --> WH --> SYNC
    SCHED --> SYNC
    SYNC -- "Octokit: paginated, retries" --> GH
    HR -- "npm run roster:import" --> DB
    POL --> DRIFT
    SCHED --> DRIFT
    SYNC --> DB
    DRIFT --> DB
    GQL --> REV --> DB
    GQL --> LLM -- pseudonyms only --> CLAUDE
    REV --> AUD
    DRIFT --> AUD
    SYNC --> AUD
    AUD --> DB
    GQL -- "GET /audit/verify" --> AUD
```

- **REST** for machine endpoints: `GET /healthz`, `POST /webhooks/github`, `GET /audit/verify`.
- **GraphQL** at `/graphql` for everything a person does (GraphiQL playground enabled in every environment).
- One process: HTTP server plus an in-process scheduler. Correct with several instances thanks to the advisory lock and run keys.

---

## Data model

```mermaid
erDiagram
    employees {
        serial id PK
        text email UK
        text name
        text role
        text status "active | terminated"
        date end_date
        text github_login UK
    }
    github_members {
        text login PK
        bigint github_id UK
        text org_role "admin | member"
    }
    github_team_memberships {
        text team_slug PK
        text login PK
    }
    github_repo_permissions {
        text repo PK
        text login PK
        text permission "read..admin"
    }
    findings {
        serial id PK
        text rule
        text login
        text resource
        text severity "low..critical"
        text status "open | resolved"
        jsonb details
        timestamptz first_seen_at
        timestamptz last_seen_at
    }
    drift_runs {
        serial id PK
        text run_key UK
        text status
        int attempts
        jsonb summary
    }
    users {
        serial id PK
        text email UK
        text password_hash "scrypt"
        text role "admin | reviewer | auditor"
    }
    review_campaigns {
        serial id PK
        text name
        text status "open | closed"
        int created_by FK
    }
    review_items {
        serial id PK
        int campaign_id FK
        text login
        text resource
        text access
        int reviewer_id FK
        text decision "approve | revoke"
        text justification
    }
    audit_log {
        bigserial id PK
        timestamptz occurred_at
        text actor
        text action
        jsonb data
        text prev_hash UK
        text hash UK
    }
    webhook_deliveries {
        text delivery_id PK
        text event
        text status
        int attempts
    }

    users ||--o{ review_campaigns : creates
    review_campaigns ||--o{ review_items : contains
    users ||--o{ review_items : reviews
    employees |o--o| github_members : "github_login = login"
```

`findings` has a unique `(rule, login, resource)`; `review_items` a unique `(campaign_id, login, resource)`. CHECK constraints guard every enum-like column, and a decision without a justification is rejected by the database itself.

---

## Drift rules

Evaluated by a pure function over the roster, the policy and the latest GitHub snapshot. Every login with any access (org members **and** repo collaborators) is checked.

| Rule | Fires when | Resource | Severity |
| --- | --- | --- | --- |
| `UNMAPPED_ACCOUNT` | An account has access but no employee claims that GitHub login | `org` | `critical` if org admin, else `high` |
| `ORPHANED_ACCOUNT` | The employee is `terminated`, or their `end_date` has passed | `org` | `critical` |
| `PRIVILEGE_CREEP` | A repo permission above the role's `maxRepoPermission`, or a team outside `allowedTeams` | `repo:<name>`, `team:<slug>` | `high` for repo admin, else `medium` |
| `STALE_ADMIN` | Org admin while the role has `orgAdminAllowed: false` | `org-admin` | `high` |

Findings are **upserted** on `(rule, login, resource)`: one row per problem however many runs see it, keeping `first_seen_at`. Problems no longer found are marked `resolved` (never deleted); problems that come back are reopened.

Scheduled runs are safe with any number of instances:
- a **Postgres advisory lock** lets one instance run at a time (`skipped_locked` for the others), released automatically if the process dies;
- a unique **`run_key`** per time window (`drift:60m:2026-12-18T14:00:00.000Z`) makes each window run once (`skipped_duplicate`), while failed or crashed runs are taken over and retried;
- **retries with exponential backoff** handle transient errors.

`findings.severity` was added with a **backward-compatible expand/contract migration**: `ADD COLUMN ... NOT NULL DEFAULT 'medium'` (metadata only on Postgres 11+, old code keeps inserting) plus a CHECK added `NOT VALID` and validated in a later migration with a weaker lock. A test applies the old migrations to a scratch database, writes old-style rows, applies the rest, and checks old reads and writes still work.

---

## Review workflow

1. An admin creates a campaign with a list of reviewers. All current grants (org membership, teams, repo permissions) and the matching HR data are **copied** into `review_items`: a point-in-time record that later syncs cannot change.
2. All grants of one login go to the same reviewer (round-robin across reviewers).
3. **Only the assigned reviewer** can approve or revoke, with a justification of at least 10 characters. Admins can reassign undecided items but cannot decide for others. The rule is one conditional `UPDATE ... WHERE id = ? AND reviewer_id = ? AND decision IS NULL AND campaign open`, so concurrent decisions cannot both win. Decisions are final.
4. A campaign closes only when every item is decided.

---

## Audit log: hash chain

Every important action writes an entry **in the same transaction** as the action: logins (successful and failed), user creation, campaigns, every decision with its justification, drift runs, roster imports and GitHub syncs.

```
hash = sha256( prev_hash + canonicalJSON({ occurredAt, actor, action, entityType, entityId, data }) )
```

- The first entry's `prev_hash` is 64 zeros. Each hash covers the previous one, so editing, deleting, inserting or reordering any entry breaks the chain from that point on; re-hashing an edited row still breaks the next row's link.
- **Canonical JSON** (keys sorted at every level, no whitespace) because Postgres `jsonb` reorders keys: the bytes hashed when writing and when verifying must match.
- Writers take `pg_advisory_xact_lock` so two concurrent appends cannot both chain onto the same predecessor, and `prev_hash` is **unique** so a fork is impossible at the schema level.
- A trigger rejects `UPDATE` and `DELETE` on `audit_log` (prevention). The chain detects tampering by someone who can bypass the trigger (detection).
- `GET /audit/verify` (admin or auditor) walks the chain with keyset pagination and returns `{ valid: true, checked, headHash }` or `{ valid: false, firstBrokenId, reason }`. Tests disable the trigger, edit, backdate, delete and re-hash rows with raw SQL, and assert the exact first broken id.
- Limitation: deleting the newest entries leaves a consistent chain. Recording `headHash` outside the database (anchoring) detects that.

---

## LLM explanations and redaction

`explainFindingRisk(findingId)` asks Claude (`claude-haiku-5-5`, the cheapest current model) to explain a finding. The model looks up facts through two strict tools, `get_user_access` and `get_role_policy`, in a manual tool-use loop.

- **Pseudonymization**: every name, name part, email and GitHub login known to the system is replaced by one pseudonym per person (`USER_3`). Tool inputs are mapped back to real logins on the server; tool results are redacted again before they are returned to the model; the final answer is mapped back for the reader.
- **Guard**: `callModel` is the only function that talks to the model. It serializes everything we send (system prompt, tools, the finding, tool results) and throws `PiiLeakError` **before** sending if any known value appears (case-insensitive, whole word). It fails closed, and its error message never contains the value.
- **Test**: a recording fake client plays a full tool-use conversation; the test fails if any seeded name, email or login appears in any request. Another test plants personal data inside the finding's details to prove it is caught.
- Refusals are handled (`stop_reason: "refusal"`), with server-side fallback enabled; the audit entry records the model and tools used, never prompt or answer text.
- Cost control: at most 20 explanations per user per hour (counted from the audit log), so one request cannot repeat the mutation under many aliases to run up the bill.

---

## Webhooks: duplicates and outages

`POST /webhooks/github`, in this order:
1. **Rate limit** (`express-rate-limit`, per real client IP; `trust proxy` only in production behind Render's proxy).
2. **Raw body**: the route is mounted before any JSON parser, because the signature covers the exact bytes.
3. **HMAC SHA-256** of the raw body with the shared secret, compared with `timingSafeEqual`. Invalid: `401` and nothing is written.
4. **Deduplication** on `X-GitHub-Delivery`, the primary key of `webhook_deliveries`. One `INSERT ... ON CONFLICT DO UPDATE ... WHERE status = 'failed' RETURNING` claims a delivery: new ones are processed, already processed ones return `200 {"status":"duplicate"}`, failed ones can be redelivered and retried. Concurrent copies are processed exactly once (tested).
5. **Targeted resync**: instead of trusting the payload, re-read the affected repo, team or member from GitHub and replace that slice in one transaction.

**Outages**: webhooks only make detection faster. If the app was down, a delivery failed, or an event type is not handled, the **scheduled full sync** rebuilds the whole snapshot from GitHub and is the source of truth. The full sync reads everything before writing and replaces the snapshot in one transaction, so a failed sync never leaves partial data.

GitHub API calls are paginated (`Link` headers) and retried: `Retry-After` first, then `x-ratelimit-reset` when the rate limit is used up, exponential backoff with jitter for 5xx and network errors, no retry for permanent errors, and a cap on total wait.

---

## Auth and roles

- Passwords: **scrypt** with a per-password salt, parameters stored with the hash, `timingSafeEqual`. Login gives the same error and the same timing for unknown email and wrong password.
- Brute force: after 5 failed logins for one email within 15 minutes, that email is locked out until the window passes (counted from the audit log, checked before the password). `/graphql` also has a per-IP rate limit.
- Tokens: **JWT via jose**, HS256 pinned, issuer, audience and 1 hour expiry checked. The user is loaded on every request, so role changes and deletions apply immediately.
- Roles enforced **in GraphQL resolvers**:

| | admin | reviewer | auditor |
| --- | --- | --- | --- |
| Findings | read | read | read |
| Roster, drift runs, audit log, verify | read | - | read |
| Campaigns | create, close, reassign | decide own items | read |
| Users | manage | - | - |
| Explain a finding (LLM) | yes | yes | yes |

---

## Running locally

Requirements: Node 22 (`nvm use`), Docker.

```bash
npm install
cp .env.example .env            # then fill in values; JWT_SECRET is required
npm run db:up                   # Postgres 17 in Docker (also creates accesslens_test)
npm run db:migrate
npm run roster:import -- data/roster.sample.csv
npm run user:create -- you@example.com "Your Name" admin   # prints a password once
npm run demo:load               # optional: the made-up company used by the live demo
npm run dev                     # http://localhost:3000/graphql
```

With `GITHUB_ORG` and `GITHUB_TOKEN` (a fine-grained, read-only token scoped to the org) set: `npm run github:sync`, then `npm run drift:run`. The scheduler runs both every hour while the server is up.

| Command | What it does |
| --- | --- |
| `npm test` | Unit and integration tests against `accesslens_test` (migrations run in Vitest `globalSetup`) |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build` / `npm run start:prod` | Compile, then migrate and start |
| `npm run db:generate` | Generate a SQL migration from `src/db/schema.ts` |

## Deployment

Render (free web service, `render.yaml`) with Neon Postgres. `start:prod` applies migrations before the server starts, and Render only routes traffic once `/healthz` (which checks the database) returns 200. Neon's **direct** connection string is used, not the pooled one, because the drift scheduler holds a session-level advisory lock.

## CI

GitHub Actions with a Postgres 17 service container: `npm ci`, typecheck, migrate from scratch, test, build.

## Project docs

- `WALKTHROUGH.md`: every file and design decision, step by step.
- `INTERVIEW.md`: the hardest backend decisions and likely interview questions.
