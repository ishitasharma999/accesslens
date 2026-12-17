# AccessLens: rules for Claude

## Rules
- No em dashes anywhere: code, comments, docs, commit messages, README.
- Windows machine (Dell). Use commands that work in PowerShell or Git Bash. Node 22 via nvm-windows. Add .nvmrc with 22.
- Git identity is local to this repo only: user.name "Ishita Sharma", user.email "ishitasharma.dev09@gmail.com". Never use --global.
- Never commit .env. Keep .env.example updated with placeholder values. The user pastes real secrets into .env themselves; never ask for secrets in chat.
- Work ONE step at a time from the build map. After each step: run typecheck and tests, show what changed, then append a section to WALKTHROUGH.md that explains every file, every non-obvious line, and why each design choice was made, written so the user can explain it in a backend interview. Then commit (one commit per step) and push to origin main, and continue to the next step without waiting (user authorized autonomous building on 2026-12-18).
- GitHub: pushing to ishitasharma999/accesslens and managing its settings, secrets and Actions is authorized. Remote URL must include the user (https://ishitasharma999@github.com/...) because another saved GitHub login exists on this machine. Still ask before anything destructive (force push, deleting repos or branches, dropping prod data).
- If a step is blocked on something only the user can provide (a secret, an account), build and test everything that does not need it, note the blocker in BLOCKERS.md, and move on.
- The user builds this to learn it: keep code small and readable, and prefer explicit code over clever abstractions.

## Project
AccessLens, an access review and privilege drift engine (repo name: accesslens, public on GitHub user ishitasharma999).
SOC 2 needs periodic user access reviews. AccessLens syncs who has access to a GitHub org, compares it to an HR roster, flags orphaned accounts (left the company, still has access), unmapped accounts, privilege creep (more access than the role allows) and stale admins, runs a reviewer approve/revoke workflow, and keeps a tamper-evident audit log.

## Stack (must match the CV exactly)
- Node.js 22 + TypeScript 5, Express 5, GraphQL Yoga mounted at /graphql, REST for /healthz and /webhooks/github
- PostgreSQL: Docker (postgres:17) locally with a separate accesslens_test DB; Neon in prod; Drizzle ORM + drizzle-kit SQL migrations; pg driver
- GitHub REST via Octokit with a fine-grained PAT on the test org: members, org roles, teams, effective repo permissions; pagination; retries with backoff; rate-limit headers respected
- Webhooks: HMAC SHA-256 verified on the raw body with timingSafeEqual, dedupe by X-GitHub-Delivery (primary key), express-rate-limit, targeted resync; scheduled full sync is the source of truth for outages
- HR roster CSV: name, email, role, status, end_date, github_login; policy/roles.json maps role to max repo permission, allowed teams, org admin allowed; validated with zod
- Drift engine: rules ORPHANED_ACCOUNT, UNMAPPED_ACCOUNT, PRIVILEGE_CREEP, STALE_ADMIN; findings upserted on unique (rule, login, resource); scheduled runs with a unique run_key for idempotency, a Postgres advisory lock so only one instance runs, retries with backoff
- One backward-compatible migration: add findings.severity NOT NULL DEFAULT 'medium' (expand/contract)
- Auth: scrypt password hashes, JWT via jose, roles admin / reviewer / auditor enforced in GraphQL resolvers
- Review workflow: campaigns snapshot current grants, reviewer assignments, approve/revoke with justification, only the assigned reviewer can decide
- Audit log: append-only, hash = sha256(prev_hash + canonical JSON with sorted keys), advisory lock on insert so the chain never forks, GET /audit/verify returns the first broken id, a test that edits a row with raw SQL and proves verify catches it
- LLM: explainRisk(findingId) with Claude tool calling (tools getUserAccess, getRolePolicy). Replace names, emails and GitHub logins with pseudonyms before any model call; one callModel wrapper that throws if any known PII is in the outgoing request; a test with a mocked client that fails if PII leaks
- Tests: Vitest + Supertest, unit + integration against accesslens_test, migrations run in globalSetup
- GitHub Actions CI with a Postgres service container: typecheck, migrate, test
- Deploy: Render (free web service) + Neon, GraphQL playground enabled in prod
- README: Mermaid architecture diagram, data model, drift rules, hash-chain design, redaction approach, how webhooks handle duplicates and outages

## Build map
Day 1: 1 scaffold; 2 Docker Postgres, Drizzle schema, first migration, DB-aware /healthz; 3 roster CSV import + roles.json; 4 GitHub sync; 5 drift engine + scheduler; 6 backward-compatible migration; 7 auth, GraphQL schema, tests.
Day 2: 8 webhooks; 9 review workflow; 10 hash-chained audit log + verify + tamper test; 11 LLM explain + PII leak test; 12 CI; 13 deploy; 14 README, then 3 interview talking points on the hardest backend decisions and likely interview questions with answers, saved as INTERVIEW.md.

## Progress
- [x] Step 1 scaffold
- [ ] Step 2 Docker Postgres, Drizzle schema, first migration, DB-aware /healthz
