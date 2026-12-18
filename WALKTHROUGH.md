# AccessLens walkthrough

One section per build step. Each section explains what was added, why, and how to talk about it in an interview.

---

## Step 1: Scaffold

Goal: a minimal TypeScript + Express 5 service that typechecks, runs, and has one passing test. Everything later plugs into this.

### Files added

| File | Purpose |
| --- | --- |
| `.nvmrc` | Pins Node 22 (`nvm use` reads it) |
| `.gitignore` | Keeps `node_modules`, `dist`, `.env` and logs out of git |
| `.env.example` | Documents every env var with safe placeholder values |
| `package.json` | Dependencies and scripts |
| `tsconfig.json` | TypeScript settings for typecheck (src + tests) |
| `tsconfig.build.json` | TypeScript settings for the production build (src only) |
| `vitest.config.ts` | Test runner config |
| `src/config.ts` | Loads and validates env vars |
| `src/app.ts` | Builds the Express app (`createApp`) |
| `src/server.ts` | Starts the HTTP server and handles shutdown |
| `test/healthz.test.ts` | First tests, via Supertest |

### `.nvmrc`
Contains `22`. CI, Render and teammates all run the same major version, so "works on my machine" bugs from Node differences go away. `package.json` also has `"engines": { "node": ">=22" }` which documents the same thing for npm.

### `.gitignore`
- `.env` and `.env.*` are ignored, but `!.env.example` re-includes the example file. Secrets never reach git; the list of required variables does.
- `dist/` is build output and is always regenerated, so it does not belong in git.

### `.env.example`
Right now only `PORT` and `NODE_ENV`. Every later step that adds a variable (database URL, GitHub token, JWT secret) adds a placeholder here too. A new developer copies it to `.env` and fills in real values.

### `package.json`
- `"type": "module"`: the project uses ES modules (`import`/`export`), the modern Node standard. One consequence: relative imports must include the `.js` extension (`./app.js`), even in `.ts` files, because that is the filename that exists after compiling. TypeScript resolves `./app.js` back to `app.ts` at typecheck time.
- Runtime dependencies: `express` (v5) and `zod` (validation).
- Dev dependencies: `typescript`, `tsx` (runs TS directly in dev, no build step), `vitest` (tests), `supertest` (HTTP calls against the app in tests), plus type packages.
- Scripts:
  - `dev`: `tsx watch src/server.ts` restarts on file changes.
  - `build`: compiles `src` to `dist` with `tsconfig.build.json`.
  - `start`: runs compiled JS. Production runs plain `node`, not `tsx`, so there is no compiler in the hot path.
  - `typecheck`: `tsc --noEmit` checks types without writing files. CI will run this.
  - `test`: `vitest run` runs once and exits (CI friendly). `test:watch` is for local development.

### `tsconfig.json`
- `module` and `moduleResolution` are `NodeNext`: TypeScript follows the exact same rules Node uses for ES modules, so if it typechecks, Node can load it.
- `strict: true`: turns on all strict checks (no implicit `any`, strict null checks, and so on).
- `noUncheckedIndexedAccess: true`: `arr[0]` has type `T | undefined`, not `T`. This matters later when parsing CSV rows and API responses, where a missing element is a real possibility.
- `include` covers `src`, `test` and `vitest.config.ts`, so the typecheck script checks tests too.

### `tsconfig.build.json`
Extends the main config but only includes `src` and sets `rootDir: "src"`. Result: `src/server.ts` compiles to `dist/server.js` (not `dist/src/server.js`), and test files never end up in the production build.

### `vitest.config.ts`
Only says where tests live and that they run in a Node environment. Vitest was chosen over Jest because it supports TypeScript and ES modules with no extra setup.

### `src/config.ts`
```ts
if (existsSync(".env")) {
  process.loadEnvFile(".env");
}
```
Node 22 can read `.env` files itself, so no `dotenv` dependency. The `existsSync` check matters because in production (Render) there is no `.env` file: variables come from the platform, and `loadEnvFile` would throw on a missing file.

```ts
const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
});
```
- Env vars are always strings. `z.coerce.number()` converts `"3000"` to `3000`, then `.int().positive()` rejects things like `"abc"` or `"-1"`.
- `z.enum` means a typo like `NODE_ENV=prod` fails loudly instead of silently acting like development.

```ts
export const config: Config = envSchema.parse(process.env);
```
"Fail fast": validation runs once at startup. A misconfigured deploy crashes immediately with a message naming the bad variable, instead of booting and failing on the first request that needs it. The rest of the code imports `config`, which is fully typed, instead of reading `process.env` (all `string | undefined`) everywhere.

### `src/app.ts`
The key design choice: **build the app in one file, start the server in another.**
`createApp()` returns a configured Express app but never calls `listen`. Tests pass the app straight to Supertest, which handles requests in memory with no real port. So tests are fast, can run in parallel, and never collide on a port.

- `express.json()`: parses JSON request bodies. (The GitHub webhook route in Step 8 will need the raw body for signature checks; that will be handled there.)
- `GET /healthz` returns `{ "status": "ok" }`. Render uses this to decide if the service is alive. In Step 2 it also checks the database.
- 404 handler: any request that matched no route gets JSON `{ "error": "not_found" }` instead of Express's default HTML page. An API should answer in one format.
- Error handler: it has 4 parameters `(err, req, res, next)`, and that count is how Express recognizes an error handler. In **Express 5**, if an `async` route handler throws or returns a rejected promise, Express forwards the error here automatically. In Express 4 you had to wrap every async handler in try/catch or a helper; forgetting meant a hung request or a crashed process. That is one of the main reasons to use v5. The response is a generic `internal_error` so stack traces and internals never leak to clients; the real error goes to the server log.

### `src/server.ts`
- Imports `config` (which validates env) and `createApp`, then calls `listen`.
- Graceful shutdown: Render, Docker and Kubernetes stop a service by sending `SIGTERM`. `server.close()` stops accepting new connections but lets in-flight requests finish, then the process exits. Without this, a deploy could cut off requests halfway. `SIGINT` (Ctrl+C) goes through the same path locally. In Step 2 this is also where the database pool will be closed.

### `test/healthz.test.ts`
Two tests:
1. `GET /healthz` returns 200 and `{ status: "ok" }`.
2. An unknown path returns a JSON 404, proving the fallback handler is wired.

`request(createApp())` gives each test a fresh app, so tests share no state.

### Verification
- `npm run typecheck`: passes.
- `npm test`: 2 of 2 tests pass.
- `npm run build`, then `node dist/server.js` with `PORT=3456` and a request to `/healthz` returned `{"status":"ok"}`.
- Git repo initialized on `main` with the local-only identity (`git config --local`).

### Interview angles
- **Why separate `app.ts` and `server.ts`?** Testability: Supertest drives the app in memory, no ports, no real server lifecycle in tests.
- **Why validate config with zod at startup?** Fail fast, one typed source of truth, misconfig shows up at deploy time not at 3am.
- **Why Express 5?** Native async error handling: rejected promises reach the error middleware without wrappers.
- **Why compile for production instead of running tsx?** Smaller, faster start, no compiler dependency at runtime, and the build itself is a check.
- **What does graceful shutdown buy you?** Zero dropped requests during deploys and restarts.

---

## Step 2: Docker Postgres, Drizzle schema, first migration, DB-aware /healthz

Goal: a real database locally, a typed schema, versioned SQL migrations, and a health check that tells the truth about the database.

### Files added or changed

| File | Purpose |
| --- | --- |
| `docker-compose.yml` | Runs Postgres 17 locally |
| `docker/postgres-init/01-create-test-db.sql` | Creates the separate `accesslens_test` database |
| `drizzle.config.ts` | Tells drizzle-kit where the schema is and where to write migrations |
| `src/db/schema.ts` | Table definitions in TypeScript |
| `drizzle/0000_init.sql` | Generated SQL migration (committed) |
| `src/db/client.ts` | Connection pool, Drizzle instance, `pingDb()` |
| `src/db/migrate.ts` | `runMigrations(url)` used by the CLI script and by tests |
| `src/scripts/migrate.ts` | `npm run db:migrate` entry point |
| `src/config.ts` | Adds `DATABASE_URL`, `TEST_DATABASE_URL`, picks the right one |
| `src/app.ts`, `src/server.ts` | `/healthz` checks the DB, dependencies are injected, pool closes on shutdown |
| `vitest.config.ts`, `test/global-setup.ts` | Tests run against `accesslens_test`, migrated once before the run |
| `test/healthz.test.ts`, `test/schema.test.ts` | Healthy, degraded, 404 and schema tests |
| `.gitattributes` | Stores files with LF line endings regardless of OS |

### `docker-compose.yml`
- `postgres:17`, user/password/db all `accesslens`. These are local-only throwaway credentials, so they are fine in git; production uses Neon with a real secret.
- `volumes: pgdata` keeps data across container restarts.
- `./docker/postgres-init` is mounted into `/docker-entrypoint-initdb.d`. The official image runs every `.sql` there **once**, when the data directory is first created. We use it to create `accesslens_test`. (If you ever need to rerun it: `docker compose down -v` deletes the volume.)
- `healthcheck` with `pg_isready` lets `npm run db:up` (`docker compose up -d --wait`) return only when Postgres is actually accepting connections, not just when the container started.

### Why a separate test database?
Integration tests insert and delete rows. Pointing them at a separate database means tests can never wipe dev data, and dev data can never make tests pass by accident.

### `src/config.ts`
- `DATABASE_URL` is required and must be a valid URL (`z.url()`).
- `loadConfig()` returns `databaseUrl`: `TEST_DATABASE_URL` when `NODE_ENV=test`, otherwise `DATABASE_URL`. It throws if tests run without a test URL. This one function is the **only** place that decides which database to use, so there is no way for a test to quietly hit the dev database.

### `src/db/schema.ts`
Drizzle schemas are plain TypeScript. From them we get both the SQL migration (via drizzle-kit) and fully typed queries.

Tables in this step:
- `employees`: the HR roster. `email` is unique (natural key for upserts in Step 3). `github_login` is unique but nullable: two employees cannot claim the same GitHub account, but an employee may have none. `status` is limited to `active`/`terminated` with a **CHECK constraint**, so bad data is rejected by the database itself, not just by app code.
- `github_members`: one row per org member. `login` is the primary key; `github_id` is also stored because logins can be renamed but ids never change.
- `github_team_memberships`: composite primary key `(team_slug, login)`, so a person cannot be in the same team twice.
- `github_repo_permissions`: composite primary key `(repo, login)` with the effective permission, limited by CHECK to GitHub's five levels.

Tables for later features (findings, users, campaigns, audit log, webhook deliveries) are added in their own steps with their own migrations. That way the git history shows how the schema evolved, which is how real projects work.

Why `text` + CHECK instead of Postgres `enum` types? Adding a value to a Postgres enum is awkward to roll back, while a CHECK constraint can be dropped and recreated in one migration.

### Migrations: `drizzle.config.ts`, `drizzle/`, `src/db/migrate.ts`
- `npm run db:generate` (drizzle-kit) compares `schema.ts` with the last snapshot in `drizzle/meta` and writes a new numbered SQL file. The SQL is committed and reviewed like code: you can read exactly what will run in production.
- `runMigrations(url)` applies files that have not run yet and records them in `drizzle.__drizzle_migrations`, so running it twice is a no-op.
- It opens **one** dedicated `pg.Client` and closes it in `finally`, so the migrate script exits cleanly and test setup does not leak connections.
- `npm run db:migrate` targets dev, `npm run db:migrate:test` targets the test DB.

### `src/db/client.ts`
- `pg.Pool` with `max: 10`: connections are expensive to open (TCP + TLS + auth), so the pool keeps a few open and lends them to queries.
- `connectionTimeoutMillis: 5000`: if the DB is unreachable, a query fails after 5 seconds instead of hanging forever, so `/healthz` answers quickly.
- `pool.on("error", ...)`: **this was a real bug found in the smoke test.** When Postgres was stopped, the pool emitted an `error` event for its idle connections. In Node, an `error` event with no listener crashes the process. With the listener, the server stays up, `/healthz` returns 503 while the DB is down and 200 once it is back, with no restart.
- `pingDb()` runs `select 1`, the cheapest query that proves the DB answers.

### `src/app.ts`: dependency injection
`createApp(deps)` now takes `{ pingDb }`. Production passes the real one; the test for the failure path passes a function that throws. This is dependency injection without a framework: just function arguments. It lets us test "database down" without actually stopping Postgres.

`/healthz` returns `200 {status:"ok", db:"ok"}` or `503 {status:"degraded", db:"down"}`. 503 means "temporarily unable", which is what load balancers (Render included) look for to stop routing traffic to an instance.

### `src/server.ts`
On shutdown, after `server.close()` lets in-flight requests finish, `pool.end()` closes DB connections cleanly so Postgres does not see abrupt disconnects.

### Tests
- `vitest.config.ts` loads `.env`, sets `NODE_ENV=test` for workers (so `config.ts` picks the test DB), registers `globalSetup`, and sets `fileParallelism: false` because integration test files share one database.
- `test/global-setup.ts` runs migrations on the test DB once before any test file.
- `healthz.test.ts`: real DB returns 200, fake failing ping returns 503, unknown route returns 404.
- `schema.test.ts`: the four tables exist after migrations, and the CHECK constraint rejects `status = 'on_holiday'`.
- Each file calls `pool.end()` in `afterAll` so workers exit cleanly.

### `.gitattributes`
`* text=auto eol=lf` stores every text file with LF endings in git. Without it, Windows checkouts convert to CRLF and diffs fill with line-ending noise; CI on Linux would also see different bytes.

### Known dev-only audit warning
`npm audit` reports moderate advisories in an old `esbuild` pulled in by `drizzle-kit`. The advisory is about esbuild's dev server, which we never run, and drizzle-kit is a devDependency that is not installed in production. Accepted and documented rather than forcing a breaking downgrade.

### Verification
- `npm run db:up` starts Postgres and waits for healthy.
- `npm run db:migrate` applies `0000_init.sql` to dev; tests migrate the test DB automatically.
- `npm run typecheck`: passes. `npm test`: 5 of 5 pass.
- Manual: `/healthz` returned 200; after `docker stop accesslens-postgres` it returned 503 without the process crashing; after `docker start` it returned 200 again.

### Interview angles
- **How do you run migrations safely?** Generated SQL is committed and reviewed, a migrations table makes them idempotent, and they run as a separate step before the app starts.
- **Why both a CHECK constraint and app validation?** The DB is the last line of defense; any client, script or bug that bypasses app code still cannot write invalid data.
- **What should a health check do?** Prove the dependencies the service needs actually work, answer fast, and use 503 so the platform can react.
- **Tell me about a bug you found.** The unhandled `pool` `error` event: an outage of a dependency should degrade the service, not kill it.

---

## Step 3: Roster CSV import and roles.json policy

Goal: load the HR roster (who works here, in which role, still employed or not) and the access policy (what each role is allowed to have). These are the two "should" inputs; the GitHub sync in Step 4 is the "is". Drift = the difference.

### Files added or changed

| File | Purpose |
| --- | --- |
| `policy/roles.json` | Role to max repo permission, allowed teams, org admin allowed |
| `data/roster.sample.csv` | Sample roster with fake company emails |
| `src/policy/permissions.ts` | Permission levels and ranking (`exceeds`) |
| `src/policy/roles.ts` | Loads and validates `roles.json` with zod |
| `src/roster/parse.ts` | Parses and validates the CSV, collects every error with line numbers |
| `src/roster/import.ts` | Applies the roster to the `employees` table in one transaction |
| `src/scripts/import-roster.ts` | `npm run roster:import -- <file>` |
| `test/helpers/db.ts` | `resetDb()` truncates tables between integration tests |
| `test/roles-policy.test.ts`, `test/roster-parse.test.ts`, `test/roster-import.test.ts` | Tests |

### `policy/roles.json`
```json
"engineer": { "maxRepoPermission": "write", "allowedTeams": ["engineering"], "orgAdminAllowed": false }
```
Policy is data, not code: security or compliance can change what a role may have through a reviewed pull request to one JSON file, with no code change. Each field feeds a drift rule in Step 5: `maxRepoPermission` drives PRIVILEGE_CREEP, `orgAdminAllowed` drives STALE_ADMIN, `allowedTeams` drives team-based creep.

### `src/policy/permissions.ts`
GitHub has five repo permission levels. They are stored in an array from lowest to highest, so the array index is the rank:
```ts
export const PERMISSION_LEVELS = ["read", "triage", "write", "maintain", "admin"] as const;
```
`as const` makes TypeScript treat the array as a fixed tuple of literal strings, so `Permission` is the union `"read" | "triage" | ...` derived from one source of truth. `exceeds(actual, allowed)` compares ranks. One list used by the zod schema, the DB CHECK constraint values and the drift engine means they cannot disagree.

### `src/policy/roles.ts`
- `parseRolesPolicy(json)` validates the structure with zod: every role needs all three fields, `maxRepoPermission` must be one of the five levels, and there must be at least one role.
- `loadRolesPolicy(path)` reads the file and calls the parser. Splitting "read the file" from "validate the value" lets tests validate objects directly without temp files.
- If the policy is invalid the app refuses to use it. A broken policy file silently allowing everything would be the worst possible failure for a security tool.

### `src/roster/parse.ts`
Responsibilities, in order:
1. **Parse CSV with a real parser** (`csv-parse`). Splitting on commas breaks on `"Rao, Kavya"`; quoting rules are exactly the kind of thing not to hand-roll. `bom: true` strips the invisible byte-order mark Excel adds to UTF-8 files. Malformed CSV (an unclosed quote) is caught and returned as an error instead of crashing.
2. **Check the header** exactly, so a reordered or renamed column fails loudly instead of putting emails into the name field.
3. **Validate each row with zod**:
   - email and GitHub login are trimmed and lowercased, because both are case-insensitive. Without this, `Asha@Example.com` and `asha@example.com` would be two employees.
   - `status` must be `active` or `terminated`.
   - `end_date` must be a real calendar date. The regex alone would accept `2026-02-30`; the check converts it to a `Date` and confirms it round-trips to the same string.
   - GitHub login format is checked (letters, digits, single hyphens, max 39 characters, GitHub's own rules).
   - Empty cells become `null`.
   - A cross-field rule: a terminated employee must have an `end_date`.
4. **Check the role exists in the policy.** This uses `Object.hasOwn(policy, role)`, not `role in policy`. `in` also looks up the prototype chain, so a role named `toString` or `constructor` would have been accepted. The first version used `in`; a test with role `toString` now guards against it.
   The role check runs on the raw value even when other fields failed, so a row with a bad email **and** an unknown role reports both.
5. **Cross-row checks**: duplicate emails and duplicate GitHub logins, reporting which earlier line had the value first.

The return type is a discriminated union:
```ts
{ ok: true; rows: RosterRow[] } | { ok: false; errors: RosterError[] }
```
After checking `result.ok`, TypeScript knows which fields exist. Errors are values, not exceptions, because bad input is an expected outcome, not a bug. Every error is collected (not just the first) so HR fixes the file in one pass.

### `src/roster/import.ts`
The CSV is the **complete** roster, so the import makes the table match it exactly ("snapshot sync"):
- emails in the file and in the table: updated
- emails only in the file: inserted
- emails only in the table: removed

Key decisions:
- **One transaction.** If anything fails, nothing changes. Tested by importing two rows that claim the same login: the unique constraint fails and the earlier delete is rolled back.
- **Upsert with `ON CONFLICT (email) DO UPDATE`.** One statement inserts or updates each row; `excluded.*` refers to the values we tried to insert. This avoids a read-then-write race.
- **Delete before upsert.** `github_login` is unique. If someone left and a new hire got the same login, inserting first would collide with the old row. Deleting the leavers first frees the login.
- Inserted vs updated counts come from reading which emails already existed, inside the same transaction. A plain, explicit query instead of Postgres tricks.
- Why delete leavers instead of keeping them? HR still lists terminated people with `status=terminated` and an `end_date` (that is what ORPHANED_ACCOUNT needs). Someone completely absent from HR's file is unknown to HR, and their GitHub account should show up as UNMAPPED.

### `src/scripts/import-roster.ts`
Loads the policy, parses the file, prints every error with its line number and exits with code 1 if invalid (nothing imported), otherwise imports and prints the summary. Exit codes matter: CI or a scheduled job can tell success from failure.

### Tests
- `resetDb()` truncates all tables before each integration test (`TRUNCATE ... RESTART IDENTITY CASCADE`), so tests do not depend on each other or on run order.
- Parser unit tests (no database): normalization, quoted commas, wrong header, every error type with line numbers, duplicates in any letter case, wrong column count, malformed CSV, unknown role reported alongside other errors, `toString` as a role.
- Policy tests: real file loads, unknown permission, missing field and empty roles rejected, permission ranking.
- Import integration tests: the sample file imports, insert/update/remove counts, a freed login can be reused, and rollback on failure.

### Verification
- `npm run typecheck`: passes. `npm test`: 22 of 22 pass.
- `npm run roster:import -- data/roster.sample.csv` twice: `5 inserted`, then `5 updated`.
- A bad file was rejected with every problem listed and nothing imported.

### Interview angles
- **How do you make an import safe?** Validate everything first and report all errors, then apply in one transaction; partial imports are worse than none.
- **Why lowercase emails and logins?** Identity matching is the core of the product; case differences would create false "unmapped" findings.
- **Why is policy JSON and not code?** Non-engineers can change it through review, it is auditable, and it is validated at load time.
- **A subtle bug you caught?** `in` vs `Object.hasOwn`: prototype keys like `toString` passed the role check.

---

## Step 4: GitHub sync

Goal: read who actually has access in the GitHub org (members, org admins, teams, effective repo permissions) and store it as a consistent snapshot. Reliability matters more than speed: pagination, retries with backoff, and respecting rate limits.

### Files added or changed

| File | Purpose |
| --- | --- |
| `src/github/client.ts` | Octokit client with a retry and rate-limit hook on every request |
| `src/github/snapshot.ts` | `fetchSnapshot()`: reads members, admins, teams, repo permissions |
| `src/github/save-snapshot.ts` | `saveSnapshot()`: replaces the stored snapshot in one transaction |
| `src/github/sync.ts` | `syncGithub()`: fetch everything, then save |
| `src/scripts/github-sync.ts` | `npm run github:sync` |
| `src/config.ts` | Optional `GITHUB_ORG`, `GITHUB_TOKEN` |
| `test/helpers/fake-github.ts` | In-memory GitHub API used as Octokit's `fetch` |
| `test/github-client.test.ts`, `test/github-sync.test.ts` | Tests |

### Which GitHub endpoints, and why
- `GET /orgs/{org}/members` (all) and `?role=admin`: the member list does not include roles, so admins are fetched separately and matched by login.
- `GET /orgs/{org}/teams`, then `GET /orgs/{org}/teams/{slug}/members` for each team.
- `GET /orgs/{org}/repos`, then `GET /repos/{org}/{repo}/collaborators?affiliation=all` for each repo. `affiliation=all` returns everyone who can access the repo **for any reason**: org base permission, team membership, or a direct grant, including outside collaborators who are not org members. Each entry has the **effective** permission, which is what an access review must judge. Computing it ourselves from teams plus base permission plus direct grants would be complex and easy to get wrong.
- GitHub reports permissions as booleans (`admin`, `maintain`, `push`, `triage`, `pull`). `highestPermission()` picks the highest true one and maps `push` to `write` and `pull` to `read`, GitHub's names in the UI.

The token is a **fine-grained PAT** scoped to the test org with read-only permissions. Least privilege: the sync can see access but cannot change anything.

### Pagination
GitHub returns at most 100 items per page and puts the next page's URL in the `Link` header (`<...&page=2>; rel="next"`). `octokit.paginate()` follows those links until there is no `next`. We request `per_page: 100` to minimize the number of calls (and rate limit used). The tests serve members and repos over two pages and assert that page 2 was requested.

### Retries, backoff and rate limits (`src/github/client.ts`)
`octokit.hook.wrap("request", ...)` wraps **every** HTTP request, including each page of a paginated list, so retry logic lives in one place instead of around every call.

`retryDelayMs(error, attempt)` decides, in this order:
1. **`Retry-After` header present** (secondary rate limit or 429): wait exactly that long. The server knows best.
2. **Primary rate limit exhausted** (`403`/`429` with `x-ratelimit-remaining: 0`): wait until `x-ratelimit-reset` (a Unix timestamp) plus one second.
3. **Transient failure** (network error, 429, any 5xx): exponential backoff `base * 2^(attempt-1)` (1s, 2s, 4s) plus random **jitter**. Jitter spreads retries out so many clients that failed together do not all retry at the same instant (the "thundering herd").
4. **Anything else** (400, 401, 404, a 403 that is a real permission error): no retry. It will fail the same way again; retrying wastes time and rate limit.

Guards: `maxAttempts` (4 total), and `maxWaitMs` (60s). If GitHub says "wait an hour", we fail now with a clear error instead of hanging a job for an hour; the next scheduled sync picks up.

`sleep` is injectable. Tests pass a no-op (or a spy) so retry tests run instantly and can assert how many times we waited.

### Never write a half-read snapshot (`sync.ts`, `save-snapshot.ts`)
`syncGithub` reads **everything** from GitHub first, in memory, and only then writes. If any call fails after retries, it throws before touching the database, so a failed sync can never wipe good data with a partial one. Tested: a 403 on the teams endpoint leaves the previous snapshot intact.

`saveSnapshot` deletes the old rows and inserts the new ones **in one transaction**. Because of Postgres MVCC (each transaction sees a consistent snapshot of committed data), other connections, like the drift engine, keep seeing the old snapshot until `COMMIT`, then see the new one. Nobody ever reads a mix.

Why "replace everything" instead of diffing? It is simple and obviously correct: removed access disappears automatically (tested: a member who left is gone after the next sync). For a test org of this size it is cheap. Webhooks in Step 8 add targeted, incremental resyncs, and this full sync stays the **source of truth** that repairs anything a missed webhook got wrong.

Logins are lowercased on the way in, matching the roster import, because GitHub logins are case-insensitive.

### Testing with a fake GitHub (`test/helpers/fake-github.ts`)
Instead of mocking Octokit's methods, the tests give Octokit a fake `fetch`. The real Octokit code still runs: URL building, headers, error classes, `Link` header parsing in `paginate`. Only the network is replaced. The fake:
- serves registered pages and adds a correct `Link` header when there are more pages;
- can make the next N calls to a route fail with a given status and headers;
- records every call (`path#page`) so tests can assert on retries and pagination.

Tests cover: `Retry-After`, rate-limit reset, exponential backoff ranges, no retry on 404/401/permission 403, retry then success, giving up after `maxAttempts`, refusing to sleep beyond `maxWaitMs`, full sync with pagination and lowercasing, snapshot replacement, failure leaves old data, and a transient 503 mid-sync.

### Verification
- `npm run typecheck`: passes. `npm test`: 35 of 35 pass.
- `npm run github:sync` without credentials exits with code 1 and a clear message.
- Real run (2026-12-18) against the test org `accesslens-test-ishita` (2 private repos, team `platform`, 1 member plus a pending invite): "1 members, 1 team memberships, 2 repo permissions". The drift run that followed opened 1 finding.

### Interview angles
- **How do you handle rate limits?** Respect `Retry-After` first, then `x-ratelimit-remaining`/`reset`, exponential backoff with jitter for transient errors, never retry permanent errors, and cap total wait.
- **What if the sync fails halfway?** Read fully, then write in one transaction. Readers see old or new, never partial.
- **Why effective permissions from `collaborators?affiliation=all`?** It is what GitHub actually enforces, including team and base permissions; re-deriving it is error-prone.
- **How do you test code that calls an external API?** Swap the transport (`fetch`), keep the real client logic, and script failures deterministically.

---

## Step 5: Drift engine and scheduler

Goal: compare "should" (roster + policy) with "is" (GitHub snapshot), store each problem once, and run this on a schedule safely even with several app instances.

### Files added or changed

| File | Purpose |
| --- | --- |
| `src/db/schema.ts`, `drizzle/0001_findings_and_drift_runs.sql` | `findings` and `drift_runs` tables |
| `src/drift/rules.ts` | `evaluateDrift()`: the four rules as a pure function |
| `src/drift/store.ts` | Load inputs, upsert/resolve findings |
| `src/drift/run.ts` | `runDrift()`: advisory lock, run_key idempotency, retries, run bookkeeping |
| `src/drift/scheduler.ts` | `runKeyFor()` and `startScheduler()` |
| `src/jobs/scheduled-drift.ts` | The scheduled job: GitHub sync, then drift |
| `src/lib/retry.ts` | Small generic retry with exponential backoff |
| `src/scripts/drift-run.ts` | `npm run drift:run [-- run-key]` |
| `src/server.ts`, `src/config.ts` | Start/stop the scheduler; `SCHEDULER_ENABLED`, `DRIFT_INTERVAL_MINUTES` |
| `src/db/client.ts` | `Db` is now `NodePgDatabase<typeof schema>` so code works on the pool or one connection |

### The four rules (`src/drift/rules.ts`)
For every login with **any** access (org members plus repo collaborators, so outside collaborators are included):
1. **UNMAPPED_ACCOUNT**: no employee has this `github_login`. Someone has access and HR cannot say who they are.
2. **ORPHANED_ACCOUNT**: the employee is `terminated`, or their `end_date` is before today (HR sometimes forgets to flip the status). The account should be removed entirely, so no further rules are reported for that login; listing every excess permission of a leaver would be noise.
3. **PRIVILEGE_CREEP**: an active employee has a repo permission above their role's `maxRepoPermission` (`resource = repo:<name>`), or is in a team not in the role's `allowedTeams` (`resource = team:<slug>`).
4. **STALE_ADMIN**: an active employee is an org admin (owner) but their role has `orgAdminAllowed: false`. Typically left over from a past role or a one-time task. (GitHub's org audit log, which would show actual admin activity, needs Enterprise, so "stale" here means "no longer justified by role".)

`evaluateDrift(inputs, policy, today)` is a **pure function**: no database, no clock (today is a parameter). That makes each rule trivially unit-testable and the results deterministic. If an employee's role is missing from the policy it throws rather than skipping the person: silently skipping would hide access from the review.

`details` (jsonb) stores the evidence, e.g. `{ role: "engineer", actual: "admin", allowed: "write" }`, so a reviewer sees why without recomputing.

### Findings table and upsert (`src/drift/store.ts`)
- Unique constraint on `(rule, login, resource)`: the identity of a problem. The same problem found in 100 runs is **one row**, with `first_seen_at` kept from the first time and `last_seen_at` updated each time. This is what makes "how long has this been open" answerable.
- Upsert: `INSERT ... ON CONFLICT (rule, login, resource) DO UPDATE SET last_seen_at = now(), details = excluded.details, status = 'open', resolved_at = null`. The last two reopen a finding that was resolved and came back.
- Open findings not found in this run are marked `resolved` with `resolved_at`. Nothing is deleted: the history is evidence for auditors.
- Summary counts (`opened`, `reopened`, `stillOpen`, `resolved`, `totalOpen`) are stored on the run.
- Reading inputs and writing findings happen in **one transaction**, so findings always correspond to one consistent snapshot of the data.

### Running safely (`src/drift/run.ts`)
Three separate protections, each for a different failure:

1. **Postgres advisory lock: only one instance runs at a time.** With two app instances (or a manual run during a scheduled one), both would evaluate and upsert concurrently. `pg_try_advisory_lock(728301455)` is a lock on an arbitrary number, held by one database session. `try` means "do not wait": if someone else has it, return `skipped_locked` immediately. Advisory locks belong to a **connection**, so the run borrows one connection from the pool (`pool.connect()`) and does everything on it, then `pg_advisory_unlock` in `finally`. If the process crashes, Postgres drops the connection and the lock is released automatically, so a crash can never leave the lock stuck. That is the big advantage over a "locked" flag in a table.

2. **`run_key`: the same run never happens twice.** The scheduler names each time window, e.g. `drift:60m:2026-12-18T14:00:00.000Z`. `drift_runs.run_key` is unique. Inside the lock, if that key already `succeeded`, return `skipped_duplicate`. If it `failed`, or is stuck `running` (a crashed process: we hold the lock, so nobody else can be running it), the run takes the row over and tries again. This is idempotency: calling it twice has the same effect as calling it once.

3. **Retries with backoff: transient errors do not lose a run.** Evaluation runs inside `retry()` (3 attempts, 2s then 4s). Each attempt increments `attempts`. If all fail, the row becomes `failed` with the error message and the error is rethrown. Because the key did not succeed, the next scheduler tick in the same window tries again.

The order matters: **lock first, then check the key.** Checking the key without the lock would let two instances both see "not run yet" and both run it.

`prepare()` runs after the lock is taken, so the GitHub sync in the scheduled job is also protected by the lock and not duplicated across instances.

### Scheduler (`src/drift/scheduler.ts`, `src/jobs/scheduled-drift.ts`)
- `runKeyFor(now, interval)` floors the time to the window start. Every instance computes the same key for the same window.
- `startScheduler` runs a tick immediately and then **every minute**. Most ticks are cheap no-ops (`skipped_duplicate`). Ticking more often than the interval means a run that failed at 14:00 is retried at 14:01 instead of waiting until 15:00.
- A `busy` flag stops one process from overlapping its own ticks. The advisory lock covers other processes.
- A tick never throws (errors are logged), so one bad run cannot kill the scheduler. `timer.unref()` lets the process exit even though the interval exists; `stop()` is called on shutdown.
- The job loads `roles.json` on every run, so policy changes apply without a restart. If GitHub is not configured or the sync fails, drift still runs on the last good snapshot.
- Enabled by default except in tests (`SCHEDULER_ENABLED` overrides). In-process scheduling is fine for a single Render service; the lock and run keys make it correct even if it is scaled to several instances.

### `src/db/client.ts`: the `Db` type
`Db` was `typeof db`, which includes the pool as `$client`. A Drizzle instance on one borrowed connection has a different `$client`, so it did not fit. `Db = NodePgDatabase<typeof schema>` is just the query API, which both satisfy.

### Tests
- `drift-rules.test.ts` (pure): no findings when compliant; unmapped members and outside collaborators; orphaned by status and by past end date (and no other findings for them); end date today is not orphaned; repo and team creep with exact details; stale admin vs allowed admin; unknown role throws.
- `drift-run.test.ts` (Postgres): seeded scenario produces exactly the four expected findings; same key is skipped; repeated runs keep one row and the original `first_seen_at`; fixed problems resolve and come back as reopened; a held advisory lock gives `skipped_locked`; a failing run records `failed` with `attempts = 3` and the same key later succeeds; a stale `running` row is taken over; the lock is released after a run.
- `scheduler.test.ts` (fake timers): window keys, immediate run plus one per minute, a failing job does not stop the scheduler, no overlapping ticks.
- `retry.test.ts`: delays double, last error rethrown.

### Verification
- `npm run typecheck`: passes. `npm test`: 55 of 55 pass.
- `npm run drift:run -- demo-1` twice on the dev DB: `succeeded`, then `skipped_duplicate`.
- Starting the server: the scheduler runs immediately and logs the result; without a GitHub token it says it is using the stored snapshot.

### Interview angles
- **How do you make a scheduled job safe with multiple instances?** Advisory lock for mutual exclusion, unique run key for idempotency, retries for transient failures, and a run table for visibility.
- **Why an advisory lock instead of a lock row?** It is released automatically when the session dies, so a crash cannot leave it held.
- **Why lock before checking the run key?** Check-then-act without the lock is a race.
- **How do you avoid duplicate findings?** A unique constraint on the finding's identity plus `ON CONFLICT DO UPDATE`.
- **Why keep resolved findings?** Audit evidence: when it was found, when it was fixed, whether it came back.

---

## Step 6: Backward-compatible migration (findings.severity)

Goal: add `findings.severity NOT NULL DEFAULT 'medium'` in a way that never breaks the running app, using the expand/contract pattern.

### Files added or changed

| File | Purpose |
| --- | --- |
| `src/db/schema.ts` | `severity` column, `SEVERITIES`, CHECK constraint |
| `drizzle/0002_add_findings_severity.sql` | Expand: add column with default, constraint `NOT VALID` |
| `drizzle/0003_validate_findings_severity.sql` | Later release: `VALIDATE CONSTRAINT` |
| `src/drift/rules.ts`, `src/drift/store.ts` | Each finding gets a severity; upsert writes it |
| `src/db/migrate.ts` | `runMigrations(url, folder)` so a test can apply a subset |
| `test/migration-severity.test.ts` | Proves compatibility on a database with existing data |

### The problem
In production, a deploy is not instant. Migrations run, then new app instances start while old ones are still serving traffic (Render does this for zero-downtime deploys). For a while **old code runs against the new schema**. And if the deploy is rolled back, old code runs against the new schema indefinitely. So every migration must work with the previous version of the code.

### Expand/contract
Change the schema in steps that are each compatible with both the code before and after:
1. **Expand**: add the new thing in a way old code does not notice.
2. **Migrate code**: deploy code that uses it.
3. **Contract**: once no old code is left, remove or tighten what is no longer needed.

### `0002_add_findings_severity.sql` (expand)
```sql
ALTER TABLE "findings" ADD COLUMN "severity" text DEFAULT 'medium' NOT NULL;
ALTER TABLE "findings" ADD CONSTRAINT "findings_severity_check" CHECK (...) NOT VALID;
```
- **Why the default makes `NOT NULL` safe**: old code inserts findings without mentioning `severity`. Without a default those inserts would fail with a NOT NULL violation the moment the migration ran. With the default, they get `'medium'`.
- **Why it is fast**: since Postgres 11, adding a column with a **constant** default does not rewrite the table. Postgres stores the default in the catalog and returns it for old rows. The `ALTER` takes a brief exclusive lock but finishes in milliseconds even on a huge table. (A volatile default like `now()` or `random()` would still rewrite every row.)
- **Why `NOT VALID`**: a plain `ADD CONSTRAINT CHECK` scans every existing row while holding an `ACCESS EXCLUSIVE` lock, which blocks all reads and writes for the duration. `NOT VALID` enforces the rule for new and updated rows immediately but skips the scan.

### `0003_validate_findings_severity.sql` (later release)
```sql
ALTER TABLE "findings" VALIDATE CONSTRAINT "findings_severity_check";
```
`VALIDATE` scans existing rows with a weaker `SHARE UPDATE EXCLUSIVE` lock, so normal reads and writes continue during the scan.

An honest detail: Drizzle's migrator applies all pending migrations in **one transaction**. On a fresh database (tests, CI, the first Neon deploy) 0002 and 0003 run together, which is fine on a small or empty table. The lock benefit applies when they ship in **separate deploys**, which is why they are separate files: in a real team 0002 goes out with release N and 0003 with release N+1.

### Code changes
- `evaluateDrift` assigns a severity per finding:
  - ORPHANED_ACCOUNT: `critical` (a former employee can still read or push code)
  - UNMAPPED_ACCOUNT: `critical` if the unknown account is an org admin, else `high`
  - STALE_ADMIN: `high`
  - PRIVILEGE_CREEP: `high` for repo admin, `medium` otherwise and for teams
- The upsert writes `severity` and updates it on conflict (`severity = excluded.severity`), so existing rows that got `'medium'` from the default are corrected on the next drift run. That is the backfill: no separate data migration needed, and it happens through normal code paths.

### Test: `test/migration-severity.test.ts`
This tests the migration the way production experiences it:
1. Creates a scratch database `accesslens_migration_check`.
2. Builds a copy of `drizzle/` whose journal stops after `0001` and applies it: the **old** schema.
3. Inserts a finding the way the old code did (no severity).
4. Applies **all** migrations: the deploy.
5. Asserts: the old row reads `medium`; an old-style insert (no severity) still succeeds; an invalid severity is rejected by `findings_severity_check`; and `pg_constraint.convalidated` is true (0003 ran).
6. Drops the scratch database.

Plus rule tests for each severity and a drift test showing a severity change (admin to maintain) updates the existing row from `high` to `medium`.

### Verification
- `npm run typecheck`: passes. `npm test`: 58 of 58 pass.
- Dev database migrated; `\d findings` shows `severity text not null default 'medium'` and the CHECK constraint.
- `drizzle-kit generate` reports no pending schema changes, so the hand-edited SQL and the TypeScript schema agree.

### Interview angles
- **What makes a migration backward compatible?** Old code must keep working against the new schema: add things with defaults, never rename or drop in the same release that stops using them.
- **Why is ADD COLUMN with a default fast now?** Postgres 11+ stores a constant default in the catalog instead of rewriting rows.
- **How do you add a constraint to a big table without downtime?** `ADD CONSTRAINT ... NOT VALID`, then `VALIDATE CONSTRAINT` separately with a weaker lock.
- **What would the contract phase look like here?** For example dropping the default once every writer sets severity explicitly, or for a rename: add new column, dual-write, backfill, switch reads, stop writing old, drop old. Each in its own deploy.
- **How did you test it?** Applied the old migrations to a scratch database, wrote old-style data, applied the new ones, and asserted old reads and writes still work.

---

## Step 7: Auth, GraphQL schema and tests

Goal: users log in with a password, get a JWT, and query a GraphQL API at `/graphql` where each resolver enforces the caller's role (admin, reviewer, auditor).

### Files added or changed

| File | Purpose |
| --- | --- |
| `src/db/schema.ts`, `drizzle/0004_users.sql` | `users` table with role CHECK |
| `src/auth/password.ts` | scrypt hashing and constant-time verification |
| `src/auth/jwt.ts` | Sign and verify JWTs with `jose` |
| `src/auth/users.ts` | `createUser`, `authenticate` |
| `src/auth/guards.ts` | `requireUser`, `requireRole` |
| `src/graphql/context.ts` | Per-request context: db, current user from the Bearer token |
| `src/graphql/schema.ts` | SDL type definitions and resolvers |
| `src/graphql/yoga.ts` | GraphQL Yoga handler, GraphiQL, error masking |
| `src/app.ts`, `src/server.ts` | Mount `/graphql`; app now receives `db` and `jwtSecret` |
| `src/config.ts` | `JWT_SECRET` (required, at least 32 chars) |
| `src/scripts/create-user.ts` | `npm run user:create -- <email> <name> <role>` |
| `vitest.config.ts` | Module resolution fix (see below) |
| `test/auth.test.ts`, `test/graphql.test.ts`, `test/helpers/*` | Tests and helpers |

### Passwords: scrypt (`src/auth/password.ts`)
- Never store passwords; store a **slow, salted hash**. General hashes like SHA-256 are designed to be fast, which helps an attacker guess billions per second from a leaked table. **scrypt** is deliberately expensive in CPU and **memory** (`N=16384, r=8`: about 16 MB per hash), which makes GPU and ASIC guessing costly. It is built into Node (`node:crypto`), so no native dependency.
- A random 16-byte **salt** per password means equal passwords have different hashes, and precomputed tables are useless.
- Stored format `scrypt$N$r$p$salt$hash`: the parameters are saved with the hash, so the cost can be raised later and old hashes still verify.
- **`timingSafeEqual`** compares hashes in constant time. A normal `===` stops at the first different byte, and response timing could leak how much of a guess was right.
- A malformed stored value returns `false` instead of throwing.

### Tokens: JWT with jose (`src/auth/jwt.ts`)
- After login the client gets a JWT and sends `Authorization: Bearer <token>`. The server does not store sessions.
- Claims: `sub` (user id), `iss`, `aud`, `iat`, `exp` (1 hour). Verification checks the signature, expiry, issuer and audience.
- `algorithms: ["HS256"]` is pinned. The classic JWT attack is a token with `alg: none` (no signature) or an algorithm confusion; pinning rejects them. A test sends an unsigned `alg: none` token.
- HS256 (one shared secret) fits because the same service issues and verifies. With separate verifiers you would use RS256/EdDSA so verifiers only hold a public key.
- `JWT_SECRET` is validated at startup (at least 32 characters). The local one was generated randomly into `.env`.
- Short lifetime limits the damage of a stolen token. A refresh-token flow is the next step if sessions need to last longer.

### Login (`src/auth/users.ts`)
- Email is lowercased on create and on login.
- **The same error for "no such email" and "wrong password"** (`Invalid email or password`), so the API does not reveal which emails have accounts.
- **Timing too**: if the email does not exist, we still run a scrypt verification against a dummy hash. Otherwise "unknown email" would answer in ~1 ms and "wrong password" in ~50 ms, and an attacker could enumerate accounts by timing.

### Who is calling (`src/graphql/context.ts`)
Yoga builds a context per request: read the Bearer token, verify it, then **load the user from the database** by id. Trusting a role baked into the token would mean a demoted or deleted user keeps their power until the token expires; loading per request makes changes immediate (tested: role change and deletion). The cost is one primary-key lookup per request. An invalid token is not an error at this point; the request is simply anonymous and protected resolvers refuse it.

### Authorization in resolvers (`src/auth/guards.ts`, `src/graphql/schema.ts`)
- `requireUser` throws `UNAUTHENTICATED`; `requireRole(ctx, [...])` throws `FORBIDDEN`. Codes are in `extensions.code`, so clients can branch on them instead of parsing messages.
- Every resolver states its rule through one `ROLES` table:
  - admin: everything, including user management
  - reviewer: findings (and later their assigned reviews)
  - auditor: read-only findings, drift runs and roster
- Authorization lives **in the resolvers** (next to the data access), not only in the HTTP layer, because in GraphQL one request can ask for many fields; each field must protect itself.
- A test matrix checks every role against every protected query.

### Schema design (`src/graphql/schema.ts`)
- SDL first (`typeDefs`), readable as the API contract.
- Enums are UPPER_CASE in GraphQL (convention) and lower case in the database. Yoga's enum resolver maps (`Severity: { HIGH: "high", ... }`) translate both ways automatically, for outputs and for arguments.
- Timestamps are ISO 8601 strings and `details` is a JSON string. Mapping functions (`toFinding`, `toUser`) shape rows explicitly, so a column added to the database never leaks into the API by accident (for example `password_hash` can never be returned: `toUser` picks fields).
- `findings` supports filters (status, rule, severity, login), built as a list of SQL conditions.
- `driftRuns(limit)` is clamped to 1..100 so a client cannot request an unbounded list.
- IDs that are not positive integers return `null` instead of a database error.
- `createUser` validates input with zod (email format, password at least 12 characters) and returns `BAD_USER_INPUT` for bad input or a duplicate email.

### Error masking (`src/graphql/yoga.ts`)
`maskedErrors: true`: an unexpected exception (bug, database error) reaches the client only as `"Unexpected error."`; the details go to the server log. Errors we throw on purpose as `GraphQLError` pass through. A test injects a database error whose message contains a fake connection string and asserts it does not appear in the response.

### A real problem found: two copies of GraphQLError in tests (`vitest.config.ts`)
In tests, every intentional error came back masked as `INTERNAL_SERVER_ERROR`, while the real server (checked with curl) returned `UNAUTHENTICATED` correctly. Cause: graphql 17 publishes a development build and a default build. In test mode Vite adds the `development` export condition, so **our** code imported the development build, while Node loaded the default build for graphql-yoga. Two different `GraphQLError` classes existed, Yoga's `instanceof GraphQLError` check failed, and it masked our errors. Fix: tell Vite to resolve with `production` instead of `development`, so both sides load the same file. (A first attempt that added the `import` condition broke the `pg` package's CommonJS/ESM interop, so the change was kept minimal.) This class of issue is called the **dual package hazard**.

### GraphiQL
Yoga serves the GraphiQL playground on `GET /graphql` for browsers, in every environment (the deployed demo is meant to be explorable). It only gives a UI; every query still goes through the same auth.

### Bootstrapping the first admin
`createUser` needs an admin, so the first admin is created from the command line: `npm run user:create -- admin@accesslens.example "Local Admin" admin`. It generates a random password and prints it once. (The local dev admin's credentials are in `.env`, which is not committed.)

### Test helpers
- `testApp()` builds the real app wired to the test database, with overridable dependencies.
- `userWithToken(role)` creates a user and a valid token.
- `gql(app, query, variables, token)` posts a GraphQL operation through Supertest.
- `resetDb()` now reads the table list from `pg_tables`, so tables from future migrations are cleaned automatically.

### Verification
- `npm run typecheck`: passes. `npm test`: 92 of 92 pass.
- Manual: created an admin, logged in through `/graphql` on the running server, queried `me` and `employees` with the token, and `GET /graphql` with `accept: text/html` serves GraphiQL.

### Interview angles
- **How do you store passwords?** scrypt with per-password salt, parameters stored with the hash, constant-time comparison.
- **How do you prevent user enumeration on login?** Same message for both failures and equal timing via a dummy hash check.
- **JWT pitfalls?** Pin the algorithm, check `exp`/`iss`/`aud`, keep lifetimes short, and do not trust embedded roles for authorization decisions that must be revocable.
- **Where does authorization live in GraphQL?** In resolvers, per field, because one request can touch many fields.
- **How do you avoid leaking internals?** Error masking for unexpected errors, explicit codes for expected ones, and explicit row-to-API mapping so sensitive columns are never exposed.
- **Tell me about a confusing bug.** The dual package hazard: same library loaded twice, `instanceof` silently false.

---

## Step 8: GitHub webhooks

Goal: react to access changes within seconds instead of waiting for the hourly sync, without trusting anything that is not provably from GitHub, and without processing the same event twice.

### Files added or changed

| File | Purpose |
| --- | --- |
| `src/db/schema.ts`, `drizzle/0005_webhook_deliveries.sql` | `webhook_deliveries` table, `delivery_id` primary key |
| `src/webhooks/signature.ts` | HMAC SHA-256 verification with `timingSafeEqual` |
| `src/webhooks/router.ts` | `POST /webhooks/github`: rate limit, raw body, signature, dedupe, process |
| `src/webhooks/handle-event.ts` | Maps each GitHub event to the smallest resync |
| `src/github/targeted.ts` | `resyncRepo`, `resyncTeam`, `resyncMember` |
| `src/github/snapshot.ts` | Split into small fetchers reused by full and targeted sync |
| `src/app.ts`, `src/server.ts`, `src/config.ts` | Mount the router before body parsers, `trust proxy`, `GITHUB_WEBHOOK_SECRET` |
| `test/webhooks.test.ts` | Tests |

### The pipeline, in order (`src/webhooks/router.ts`)
Each step is cheaper than the next, so bad requests are rejected as early and cheaply as possible.

1. **Rate limit** (`express-rate-limit`, 120 requests per minute per IP). First because it costs almost nothing and protects the HMAC computation and database behind it from floods. Responses include standard `RateLimit` headers; over the limit returns `429`.
2. **Raw body** (`express.raw`). The router is mounted **before** `express.json()`. The signature is computed over the exact bytes GitHub sent; if JSON were parsed and re-serialized, whitespace or key order could change and valid signatures would fail. A test proves it: the same JSON with different spacing is rejected. Body size is capped at 5 MB.
3. **Signature** (`verifySignature`): GitHub sends `X-Hub-Signature-256: sha256=<hex>`, an HMAC SHA-256 of the body keyed with the shared webhook secret. We compute the same HMAC and compare with **`timingSafeEqual`** (constant time, so an attacker cannot discover the signature byte by byte from timing). Lengths are checked first because `timingSafeEqual` throws on different lengths. Invalid or missing: `401`, and **nothing is written**.
4. **Headers and JSON**: `X-GitHub-Delivery` and `X-GitHub-Event` are required (`400` otherwise); invalid JSON is `400`.
5. **Deduplicate** on `X-GitHub-Delivery` (see below).
6. **Process** with a targeted resync, then record the outcome.

### Deduplication with a primary key
GitHub may deliver the same event more than once (retries after timeouts, manual "Redeliver" in the UI). `delivery_id` is the **primary key** of `webhook_deliveries`, and claiming a delivery is one statement:
```sql
INSERT INTO webhook_deliveries (...) VALUES (...)
ON CONFLICT (delivery_id) DO UPDATE SET status = 'received', attempts = attempts + 1, error = null
WHERE webhook_deliveries.status = 'failed'
RETURNING delivery_id;
```
- New delivery: inserted, a row comes back, we process it.
- Already processed (or being processed): the `WHERE` is false, no row comes back, we answer `200 {"status":"duplicate"}` without doing anything. `200` (not an error) because from GitHub's side the delivery was handled.
- Previously **failed**: the row is claimed again and processed, so a manual redelivery after an outage actually retries.

Why not "SELECT, then INSERT if missing"? Two copies arriving at the same moment would both see "missing". The primary key makes the database the referee: exactly one insert wins. A test fires three copies concurrently and asserts exactly one is processed.

### Targeted resync (`src/webhooks/handle-event.ts`, `src/github/targeted.ts`)
Webhook payloads say **what** changed but are not a reliable source of the **resulting** state (events can arrive out of order, and one change can affect effective permissions in ways the payload does not show). So instead of applying the payload, we **re-read the affected slice from GitHub** and replace it:
- `member`, `team_add`, `repository` events: re-read that repo's collaborators (effective permissions) and replace that repo's rows.
- `membership` (team member added or removed): re-read that team's members.
- `organization` (`member_added`, `member_removed`, `member_invited`): re-read that person's membership. Not a member (404) or only invited: delete them and their team and repo rows. Otherwise upsert with their current role.
- `ping` and everything else: recorded as `ignored`.

Each resync reads first, then replaces only its slice in one transaction, the same pattern as the full sync, so other repos and teams are untouched (tested).

### Outages: the full sync is the source of truth
Webhooks are an optimization, not the source of truth. If the app was down, GitHub's delivery failed, a delivery was ignored, or an event type is not handled (e.g. a deleted repo, team permission changes), the next **scheduled full sync** (Step 5) rebuilds the whole snapshot and repairs everything. That is why a processing failure is recorded as `failed` with the error and answered with `500` (visible in GitHub's delivery log), but the system stays correct without anyone acting on it.

### `trust proxy`
On Render, requests reach the app through a proxy, so the client IP is in `X-Forwarded-For`. `app.set("trust proxy", 1)` (production only) tells Express to use it, so the rate limiter limits real clients instead of the proxy. It is **not** enabled locally: without a proxy, trusting that header would let any client fake its IP to dodge the limit.

### Why answer synchronously?
The resync is one or two small GitHub calls, well within GitHub's 10-second webhook timeout. Processing inline means the HTTP status reflects the real outcome. At larger scale this would become "store and acknowledge, process from a queue", and the `webhook_deliveries` table is already the shape of that queue.

### Tests (`test/webhooks.test.ts`)
Signature unit tests (right, wrong secret, wrong length, missing, wrong algorithm prefix); 401 with nothing recorded; raw-bytes test; 503 when not configured; each event type resyncs the right slice using the fake GitHub; removal deletes member, team and repo rows; sequential duplicate processed once (and GitHub called once); concurrent duplicates processed once; failed then redelivered is reprocessed with `attempts = 2`; `ping` and unknown events recorded as ignored; 429 with `RateLimit` headers; 400 for missing headers and invalid JSON.

### Verification
- `npm run typecheck`: passes. `npm test`: 106 of 106 pass.
- Manual against the running server with the real secret from `.env`: a signed `ping` returned `200 ignored`, the same delivery id again returned `200 duplicate`, a bad signature returned `401`.
- The live GitHub org webhook is registered after deploy (Step 13), pointing at the public URL.

### Interview angles
- **How do you verify a webhook?** HMAC over the raw body with a shared secret, constant-time comparison, reject before any side effect.
- **How do you handle duplicates?** Idempotency key (`X-GitHub-Delivery`) as a primary key; the database arbitrates races; failed deliveries can be reclaimed.
- **Why re-fetch instead of applying the payload?** Ordering and effective-permission semantics; re-reading converges to the truth.
- **What if webhooks are missed?** The scheduled full sync is the source of truth; webhooks only make detection faster.
- **Why rate limit a webhook endpoint, and why does `trust proxy` matter?** It is public; limiting must be by the real client IP, which behind a proxy comes from `X-Forwarded-For`, which must only be trusted when a proxy exists.

---

## Step 9: Review workflow

Goal: the periodic **user access review** SOC 2 asks for. An admin opens a campaign that freezes everyone's current access; each grant is assigned to a reviewer; the assigned reviewer approves or revokes it with a written justification; the campaign closes only when everything is decided.

### Files added or changed

| File | Purpose |
| --- | --- |
| `src/db/schema.ts`, `drizzle/0006_review_campaigns.sql` | `review_campaigns`, `review_items` |
| `src/reviews/service.ts` | `createCampaign`, `decideItem`, `reassignItem`, `closeCampaign`, `campaignProgress`, `listItems` |
| `src/lib/errors.ts` | `AppError` with a code, independent of GraphQL |
| `src/graphql/reviews.ts` | Review types, queries and mutations |
| `src/graphql/schema.ts` | Combines base and review type definitions and resolvers |
| `test/reviews.test.ts` | Tests |

### Data model
- `review_campaigns`: name, `open`/`closed`, who created it, when it closed.
- `review_items`: one row per grant: `login`, `resource` (`org`, `team:<slug>`, `repo:<name>`), `access` (`admin`, `member`, `write`...), a **copy** of the HR data (email, role, status), the assigned `reviewer_id`, and the `decision`, `justification`, `decided_at`.
- Unique `(campaign_id, login, resource)`: a grant appears once per campaign.
- Foreign keys to `users` and `review_campaigns` with **no cascade delete**: review evidence must never disappear because a campaign or user row was removed; the database refuses instead.
- Index on `reviewer_id` for "my queue" lookups.
- Two CHECK constraints: `decision` is `approve`/`revoke` or null, and **a decision always has a non-blank justification and a timestamp**. A test bypasses the service and writes directly with Drizzle; the database still refuses.

### Why snapshot the grants?
An access review is evidence that "on date X, person Y reviewed access Z and decided D". If items pointed at the live `github_*` tables, the next sync would change or delete what was reviewed. Copying the grants (and the HR data) at creation makes the campaign a **point-in-time record**. Tested: deleting all members after creation leaves the items intact.

### Reviewer assignment
`createCampaign(name, reviewerIds)`:
- Reviewers must exist and have role `reviewer` or `admin` (auditors are read-only by design; separation of duties).
- All grants of one login go to **the same reviewer**, so one person judges someone's whole access in context. Logins are sorted and spread round-robin across the reviewers.
- Everything happens in one transaction: either the campaign and all its items exist, or nothing.
- With no data to review, it refuses (`BAD_USER_INPUT`) instead of creating an empty campaign.
- `reassignReviewItem` (admin) moves an **undecided** item to another reviewer.

### Deciding: one conditional UPDATE (`decideItem`)
```sql
UPDATE review_items SET decision = ..., justification = ..., decided_at = now()
WHERE id = $item AND reviewer_id = $me AND decision IS NULL
  AND EXISTS (SELECT 1 FROM review_campaigns WHERE id = campaign_id AND status = 'open')
RETURNING *;
```
All four rules (right item, **assigned reviewer only**, not decided yet, campaign open) are in the `WHERE`. This is atomic: if two requests race, Postgres row locking lets only one update match `decision IS NULL`; the other updates zero rows. A test runs two decisions concurrently and asserts exactly one succeeds. Compare with "SELECT the item, check in code, then UPDATE": two requests could both pass the check.

Only when zero rows were updated does the code read the item to explain **why** (`NOT_FOUND`, `FORBIDDEN` for a different reviewer, `CONFLICT` for closed or already decided). The fast path is one query.

"Only the assigned reviewer" applies to admins too: an admin can reassign, but cannot decide someone else's item. That keeps the record honest about who made each decision.

Decisions are **final**: changing an answer after the fact would undermine the evidence. A justification needs at least 10 characters after trimming (`"   ok   "` is rejected).

### Closing (`closeCampaign`)
- Refuses while any item is undecided (`CONFLICT: 6 item(s) are still undecided`): a review with gaps is not complete evidence.
- `SELECT ... FOR UPDATE` locks the campaign row inside the transaction so the check and the close happen together.
- After closing, decisions are refused (the `EXISTS ... status = 'open'` condition).

### Visibility
- Admins and auditors see every item of a campaign.
- Reviewers see **only their own items** (`ReviewCampaign.items` filters by `reviewer_id` for the reviewer role) and have `myReviewItems` as their work queue.
- `progress` (total, decided, approved, revoked) is computed in SQL with `count(*) FILTER (WHERE ...)`, one query instead of loading rows.

### Errors without coupling (`src/lib/errors.ts`)
The service throws `AppError(message, code)` and knows nothing about GraphQL. The resolver wrapper `run()` converts `AppError` into a `GraphQLError` with the same code; anything else is rethrown and masked as unexpected. The same service could back a REST API or a CLI unchanged.

### Schema modularity
`createSchema({ typeDefs: [base, reviews], resolvers: [base, reviews] })`. The review module uses `extend type Query` / `extend type Mutation` to add its fields, so each feature owns its part of the API.

### What revoke does (and does not) do
A `revoke` decision records that access must be removed; it does not call GitHub, because the sync token is read-only on purpose (least privilege). Remediation is done by an org owner, and the next sync plus drift run show whether the access is actually gone. Auditors compare closed campaigns' revoke lists against later snapshots.

### Tests (`test/reviews.test.ts`)
Snapshot size and content, one reviewer per login, HR data copied, frozen after later changes, only admins create, auditors cannot be reviewers, assigned reviewer can approve, other reviewers **and admins and auditors** cannot decide, blank justification rejected, decisions final, concurrent decisions (one wins), database CHECK holds even when code is bypassed, unknown item, reviewer-only visibility, closing refused with pending items then succeeds with correct counts, no decisions after closing, reassignment moves the right to decide.

### Verification
- `npm run typecheck`: passes. `npm test`: 119 of 119 pass.

### Interview angles
- **How do you enforce "only the assigned reviewer can decide" safely?** Put every rule in the `WHERE` of one `UPDATE ... RETURNING`; zero rows means refused. No check-then-act race.
- **Why snapshot instead of referencing live data?** Reviews are evidence of a point in time; live data changes.
- **Why are decisions final and justified, enforced in the database?** Integrity of the audit trail must not depend on every code path being correct.
- **How do you keep business logic independent of the API layer?** Domain errors with codes, converted at the edge.

---

## Step 10: Hash-chained audit log, verify endpoint and tamper test

Goal: an audit log an auditor can trust. Entries cannot be changed through normal means, and if someone with database owner rights changes, deletes or reorders entries anyway, verification pinpoints the first broken entry.

### Files added or changed

| File | Purpose |
| --- | --- |
| `src/db/schema.ts`, `drizzle/0007_audit_log.sql` | `audit_log` table |
| `drizzle/0008_audit_log_append_only.sql` | Trigger that rejects UPDATE and DELETE |
| `src/audit/canonical.ts` | Canonical JSON (sorted keys, no whitespace) |
| `src/audit/log.ts` | `appendAudit` (advisory lock, hash), `recordAudit`, `verifyAuditChain` |
| `src/audit/router.ts` | `GET /audit/verify` (admin, auditor) |
| `src/graphql/audit.ts` | `auditLog` (paged) and `verifyAuditLog` queries |
| `src/graphql/context.ts` | `userFromAuthorization()` shared by GraphQL and REST |
| `src/reviews/service.ts`, `src/auth/users.ts`, `src/graphql/schema.ts`, `src/drift/run.ts`, `src/roster/import.ts`, `src/github/save-snapshot.ts` | Write audit entries |
| `test/audit.test.ts` (+ a test in `reviews.test.ts`) | Tests |

### The chain
Each row stores `prev_hash` (the previous row's hash) and its own `hash`:
```
hash = sha256(prev_hash + canonicalJson({ occurredAt, actor, action, entityType, entityId, data }))
```
The first row's `prev_hash` is 64 zeros (the genesis value). Because each hash covers the previous hash, every entry commits to the **entire history before it**:
- **Edit** a row: its recomputed hash no longer matches its stored `hash`.
- **Edit and re-hash** it (an attacker who knows the scheme): its hash changes, so the **next** row's `prev_hash` no longer matches. To hide it, they would have to rewrite every later row too.
- **Delete** or **insert** a row: the next row's `prev_hash` points at something that is not the previous row.

The `id` is not hashed; the order is defined by the chain itself. `occurredAt` is hashed, so timestamps cannot be backdated.

### Canonical JSON (`src/audit/canonical.ts`)
Hashing needs exactly the same bytes when writing and when verifying. Two traps:
1. `JSON.stringify` keeps keys in insertion order, so `{a,b}` and `{b,a}` hash differently.
2. Postgres `jsonb` **reorders keys** when storing (and removes whitespace). Data read back is the same object but its keys come out in another order.

Canonical JSON sorts keys at every level and uses no whitespace, so the original object and the round-tripped one produce the same string. `occurredAt` is created in the app with millisecond precision (what a JS `Date` holds), so the value read back from `timestamptz` is identical too.

### Writing: one advisory lock so the chain never forks (`appendAudit`)
Appending is "read the last hash, compute, insert". Two transactions doing this at the same time would both read the same last hash and both insert after it: a **fork**. So `appendAudit` first takes `pg_advisory_xact_lock(...)`:
- a **transaction-level** advisory lock: released automatically at commit or rollback;
- held until commit, so the next writer reads our row as the last one; ids are assigned in lock order, so id order equals chain order.

Belt and braces: `prev_hash` has a **unique constraint**, so even code that skipped the lock could not create two rows with the same predecessor. A test runs 20 appends concurrently and verifies a single valid chain.

Trade-off: audited writes are serialized. For this workload (human decisions, hourly jobs) that is negligible; at very high volume you would batch or shard chains.

### Same transaction as the action
`appendAudit(tx, ...)` must be called with the caller's transaction. The decision and its audit record commit together or not at all: there is never a decision without a record, or a record of something that rolled back. What is recorded:

| Action | Actor | Where |
| --- | --- | --- |
| `user.created` | `user:<admin id>` or `system:cli` | `createUser` |
| `auth.login_succeeded` / `auth.login_failed` | user or `anonymous` | `login` mutation |
| `campaign.created`, `review.decided`, `review.reassigned`, `campaign.closed` | `user:<id>` | review service |
| `drift.completed` | `system:drift` | drift run transaction |
| `roster.imported` | `system:cli` | roster import transaction |
| `github.synced` | `system:github-sync` | full sync transaction |

`review.decided` stores the decision **and the justification**. `user.created` stores email and role, never the password hash (tested).

A design tension worth naming: an append-only log keeps personal data (like the email in a failed login) forever, which can conflict with deletion requests under privacy laws. Common answers are storing only identifiers or keyed hashes of personal fields, and keeping the mapping elsewhere where it can be deleted.

### Append-only in the database (`0008_audit_log_append_only.sql`)
A `BEFORE UPDATE OR DELETE` trigger raises `audit_log is append-only`. This stops bugs, scripts and careless SQL regardless of which code path is used. It is a **prevention** layer; the hash chain is the **detection** layer for someone who can bypass prevention (a database owner can disable triggers). Production hardening would also give the app's database role only `INSERT` and `SELECT` on this table. (TRUNCATE is not blocked so tests can reset the table.)

### Verifying (`verifyAuditChain`)
Walks the log in id order and, for each row, checks `prev_hash` equals the previous row's hash and recomputes the row's hash. The first failure returns `{ valid: false, firstBrokenId, reason, checked }`. It reads in pages of 1000 using **keyset pagination** (`WHERE id > last ORDER BY id LIMIT 1000`), which stays fast at any depth, unlike `OFFSET` which scans everything it skips. Memory stays flat.

On success it returns the `headHash`. One thing a chain alone cannot detect is **deleting the newest rows** (the remaining chain is still consistent). The fix is anchoring: periodically record the head hash somewhere outside this database (a ticket, a log service, an email); a later head that does not extend the recorded one proves truncation.

### Endpoints
- `GET /audit/verify` (REST, as specified): Bearer token, admin or auditor only (401/403 otherwise). Returns `200` with the result either way: the check worked; `valid` says whether the log is intact.
- GraphQL `verifyAuditLog` and `auditLog(limit, beforeId)` (newest first, keyset paging) for admins and auditors.
- `userFromAuthorization()` was extracted from the GraphQL context so REST and GraphQL authenticate identically.

### Tests (`test/audit.test.ts`)
- Canonical JSON: sorted at every level, insertion order irrelevant, undefined dropped.
- Chain links to genesis and each previous hash; empty log valid; verification across pages; 20 concurrent writers produce one valid chain.
- Trigger blocks UPDATE and DELETE.
- **Tamper tests with raw SQL** (trigger disabled first, like a database owner would): an edited `data` field is reported at exactly that id; a backdated timestamp is detected; a deleted row is reported at the next id; an edited row **with a correctly recomputed hash** is reported at the next id.
- Logins, failed logins and user creation are recorded and the chain verifies; no password hash in entries.
- `/audit/verify`: 401 without token, 403 for reviewers, valid then `firstBrokenId: 2` after tampering.
- GraphQL paging and verification; reviewers forbidden.
- In `reviews.test.ts`: campaign creation, every decision (with actor and justification) and closing are logged in order and the chain verifies.

### Verification
- `npm run typecheck`: passes. `npm test`: 137 of 137 pass.
- Manual: on the running server, `GET /audit/verify` with the admin token returned `{"valid":true,...}`; without a token, 401.

### Interview angles
- **How does a hash chain make a log tamper-evident?** Each hash covers the previous hash, so any change breaks every later link; you would have to rewrite the rest of history.
- **Why canonical JSON?** Hashes need byte-identical input; jsonb and JS key order differ.
- **How do you stop concurrent appends from forking?** A transaction-scoped advisory lock serializes writers, and a unique `prev_hash` makes a fork impossible at the schema level.
- **Prevention vs detection?** Trigger (and privileges) prevent; the chain detects what prevention cannot stop.
- **What can a hash chain not detect, and how do you fix it?** Truncation of the newest entries; anchor the head hash externally.
- **Why write the audit row in the same transaction as the action?** Atomicity: no action without its record, no record of an action that did not happen.

---

## Step 11: LLM risk explanations with PII protection

Goal: a reviewer can ask "why is this finding risky and what should I do?" and get a short explanation from Claude, which looks up the facts itself through tools. No name, email or GitHub login ever leaves the server, and this is enforced by code and proven by a test.

### Files added or changed

| File | Purpose |
| --- | --- |
| `src/llm/pseudonymize.ts` | `Pseudonymizer`: real identifiers to `USER_n` and back; `findKnownPii` |
| `src/llm/call-model.ts` | `callModel`: the only function that talks to the model; throws `PiiLeakError` on any known PII |
| `src/llm/explain-risk.ts` | `explainRisk(findingId)`: manual tool-use loop with `get_user_access` and `get_role_policy` |
| `src/graphql/explain.ts` | `explainFindingRisk(findingId)` mutation |
| `src/config.ts`, `src/server.ts`, `src/app.ts`, `src/graphql/context.ts`, `src/graphql/yoga.ts` | Optional `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`; client passed through the context |
| `test/helpers/fake-llm.ts`, `test/llm.test.ts` | Scripted fake client and the leak tests |

### How a request flows
1. Load the finding.
2. Build a `Pseudonymizer` from **everyone we hold data about**: roster (name, email, login), GitHub members and collaborators, app users.
3. Send the finding with the user replaced by `USER_n` and every string redacted.
4. The model calls tools with pseudonyms (`get_user_access({ user: "USER_3" })`). We map the pseudonym back to the real login, query the database, and redact the result before returning it.
5. When the model finishes (`end_turn`), its text is mapped back (`USER_3` to the real login) for the human reader.
6. An audit entry `finding.explained` records who asked, the model and which tools were called. No prompt or answer text goes into the log.

### Pseudonymization (`src/llm/pseudonymize.ts`)
- **One pseudonym per person.** Name, email and login of the same person all become `USER_3`, so the model can still connect "this account" and "this employee" without knowing who it is.
- Name **parts** are pseudonymized too (a first name alone identifies people in a small company). Names are split on spaces and commas (`"Rao, Kavya"`).
- Values shorter than 3 characters are skipped (too likely to match ordinary text).
- Matching is case-insensitive and **whole word** (Unicode-aware lookarounds): `ann` is replaced, `annual` is not.
- Longest values are replaced first, so an email is replaced whole before a name inside it could match.
- Repo and team names are not personal data and are kept; tool results are still redacted in case someone named a repo after a person.

### Defense in depth: `callModel` (`src/llm/call-model.ts`)
Pseudonymization is the main control. But one forgotten code path (a new field added to a prompt, a debug string) would leak silently. So **every** request goes through one function that serializes it and checks it against every known value. If anything matches, it throws `PiiLeakError` **before** calling the API; the client is never invoked. Its error message never includes the matched value (error messages end up in logs).

A real design decision came up while testing: the guard blocked a request because a test user was named "reviewer" and the system prompt contains the word "reviewer". People named "Will", "Mark" or "Grant" would collide with English words in the same way. The resolution:
- The guard checks **everything we send**: system prompt, tool definitions, the finding, tool results.
- It does **not** check the model's own previous replies (assistant turns), which are free prose and can only contain what the model already received.
- It **fails closed**: a false positive blocks the call (the user sees `PII_BLOCKED`) rather than risking a leak. Test users now have names that cannot collide with words.

### Why a manual tool-use loop
The SDK has a beta Tool Runner that runs the loop for you. Here a manual loop is better: every request must pass through `callModel`, tool calls need pseudonym translation, and the number of turns is capped (8). The loop:
```
call model
  refusal      -> MODEL_REFUSED error
  max_tokens   -> error (answer was cut off)
  tool_use     -> run every tool_use block, send all results back in ONE user message
  pause_turn   -> continue
  end_turn     -> join the text blocks, restore pseudonyms, audit, return
```
The assistant's **full** `content` is appended to the history each turn (it includes thinking blocks, which must be passed back unchanged).

### Model and request settings
- Model `claude-haiku-5-5` (configurable with `ANTHROPIC_MODEL`). It started as `claude-opus-5-5`; for a short explanation the cheapest model is enough, at $0.10 / $0.50 per million input / output tokens, about 40x less than Opus 5.5. With the 20-per-user-per-hour cap and prepaid credits with auto-reload off, the worst case cost is bounded by the credit balance.
- Thinking is always on for this model; depth is controlled with `output_config.effort`, set explicitly to `medium`.
- Tools use `strict: true` with `additionalProperties: false`, so tool inputs always match the schema. Inputs are still validated with zod: never trust model output blindly.
- `fallbacks: "default"` (beta `server-side-fallback-2026-07-01`): if a safety classifier declines, the API retries on a fallback model inside the same call. If the whole chain declines, `stop_reason` is `refusal`.
- `max_tokens: 16000`, non-streaming (the answer is short and returned in one GraphQL response).

### Tools
- `get_user_access({ user })`: org role, teams, repo permissions, and HR role/status/end date for one pseudonym. An unknown pseudonym returns a `tool_result` with `is_error: true` so the model can recover, instead of crashing the loop.
- `get_role_policy({ role })`: the role's allowed maximum permission, teams and org admin flag. Uses `Object.hasOwn` (same prototype-key lesson as Step 3).

### GraphQL: `explainFindingRisk(findingId)`
- A **mutation**, not a query: it costs money and writes an audit entry, and GraphQL clients may retry or prefetch queries freely.
- Any logged-in role can call it. Without `ANTHROPIC_API_KEY` it answers `SERVICE_UNAVAILABLE`; the rest of the app works without a key.
- `PiiLeakError` is returned as `PII_BLOCKED` (a safe, expected refusal), `AppError`s keep their codes, anything else is masked.

### Tests (`test/llm.test.ts`)
The fake client (`test/helpers/fake-llm.ts`) plays a script and **records every request** it receives.
- **The leak test**: a full three-turn run (two tool calls, then an answer). Every recorded request is serialized and checked against every seeded name, email and login. It fails if any appears. It also checks the tool results sent back were correct, the tools were strict, the fallback was enabled, and the answer came back with the real login.
- A second leak test plants a name and an email inside the finding's `details`, where a careless implementation would forward them; still nothing leaks.
- Guard tests: a request with `BOB` (any case) throws and the client is never called; the error message does not contain the value; assistant prose with a name-like word passes while the same word in our content is blocked.
- Pseudonymizer: one pseudonym per person, whole-word matching, restore.
- Unknown pseudonym gives an error tool result; refusal gives `MODEL_REFUSED` and no audit entry; success writes `finding.explained` without personal data.
- GraphQL: `SERVICE_UNAVAILABLE` without a key, `UNAUTHENTICATED` anonymously, the explanation for a reviewer.

### Verification
- `npm run typecheck`: passes. `npm test`: 150 of 150 pass.
- A live call needs `ANTHROPIC_API_KEY` in `.env` (not set yet). All logic is covered by the mocked client; the live call only adds the real model's wording.

### Interview angles
- **How do you keep PII away from an LLM?** Pseudonymize with a reversible mapping, keep the mapping server-side, and enforce it with a single choke point that refuses to send anything containing known values. Test it with a recording fake client.
- **Why both pseudonymization and a guard?** The first is the mechanism; the second catches the bug where someone bypasses it. Fail closed.
- **What false positives did you hit and how did you decide?** Names that are common words; check only content we produce, never leak the value in errors, and block rather than risk it.
- **Why a manual loop instead of the SDK runner?** Every request must pass the guard, tool inputs need translation, and turns are capped.
- **How do you test LLM features deterministically?** Inject the client, script its replies, record its inputs, and assert on what was sent, not on model wording.

---

## Step 12: CI with GitHub Actions

Goal: every push and pull request is checked automatically on a clean machine against a real Postgres: typecheck, migrations, the full test suite, and the production build.

### File: `.github/workflows/ci.yml`

**Triggers**: pushes to `main` and every pull request.

**`concurrency` with `cancel-in-progress`**: if you push twice quickly, the first run is cancelled; only the latest commit matters, and it saves runner minutes.

**`permissions: contents: read`**: the workflow's automatic token can only read the code. If a dependency were compromised during `npm ci`, it could not push code, create releases or change settings with that token. Least privilege, as with the GitHub sync token.

**`timeout-minutes: 15`**: a hung test (for example waiting on a lock) fails the run instead of burning up to six hours.

**Postgres service container**: `services.postgres` starts `postgres:17` (the same major version as local Docker and Neon) next to the job, with port 5432 mapped. The `--health-cmd pg_isready` options make GitHub wait until Postgres accepts connections before the first step runs, avoiding flaky "connection refused" failures at startup.

**Environment**: `DATABASE_URL`, `TEST_DATABASE_URL`, and a `JWT_SECRET` that is obviously CI-only. None of these are real secrets: the database only exists for the length of the job. Real secrets (production database, API keys) are never needed for tests, which is also why the GitHub and Anthropic clients are injected and faked in tests.

**Steps**
1. `actions/checkout`, `actions/setup-node` with `node-version-file: .nvmrc` (one source of truth for the Node version: `.nvmrc` is used locally, in CI, and on Render) and npm caching keyed on the lockfile.
2. `npm ci`: installs exactly what `package-lock.json` pins and fails if `package.json` and the lockfile disagree. `npm install` could silently resolve newer versions, so CI could test different code than you ran locally.
3. `npm run typecheck`.
4. Create `accesslens_test` with `psql` (locally the Docker init script does this).
5. `npm run db:migrate` and `npm run db:migrate:test`: applying every migration from scratch on an empty database proves the migration history is complete and in order. (The test `globalSetup` would migrate the test database anyway; running it as its own step makes a migration failure show up as a clearly named failed step.)
6. `npm test`: all unit and integration tests against the real Postgres, including the scratch-database migration test, advisory locks, triggers and concurrency tests. These are the parts mocks could not prove.
7. `npm run build`: the production build compiles (it uses `tsconfig.build.json`, which differs from the typecheck config).

### Verification
- The first run on GitHub (commit `7d4a185`) passed every step in 49 seconds: install, typecheck, create database, migrate, 150 tests, build.
- `npm ci` and `npm run build` were also run locally first.

### Interview angles
- **Why a real database in CI instead of mocks?** Constraints, triggers, advisory locks, `ON CONFLICT` and transaction behavior are exactly what mocks would get wrong; a service container makes it cheap.
- **Why `npm ci`?** Reproducible installs from the lockfile; fails on drift.
- **How do you keep CI secure?** Read-only token, no production secrets in CI, throwaway credentials for throwaway services.
- **How do you avoid flaky CI?** Health-checked services, deterministic tests (fake clocks, fake GitHub, fake LLM), isolated test database, no network calls to third parties.

---

## Step 13: Deploy (Render + Neon)

Status: live at https://accesslens-1w0t.onrender.com since 2026-12-18.

### How the live deploy was done
- **Neon**: one project `accesslens` in `aws-eu-central-1` (Frankfurt), Postgres 17, created through the Neon API. The direct (non-pooler) connection string became the service's `DATABASE_URL`.
- **Render**: the web service was created through the Render API with the same settings as `render.yaml` (free plan, region `frankfurt`, same region as the database, so queries do not cross a continent). The API key is scoped to services, deploys, monitoring and workspace read; it cannot touch anything else in the account.
- Environment: `DATABASE_URL`, `GITHUB_ORG`, `GITHUB_TOKEN` and a random `GITHUB_WEBHOOK_SECRET` set through the API; `JWT_SECRET` generated by Render.
- The first deploy built, ran all migrations against the empty Neon database, passed `/healthz` and went live in under a minute.
- The first admin was created with `npm run user:create` pointed at the Neon database from a laptop (the same bootstrap as locally), and a GraphQL `login` against the live URL returned a token.
- Checked live: `GET /healthz` returns `{"status":"ok","db":"ok"}`, GraphQL answers.
- **LLM in production**: the Anthropic key lives in its own Console workspace with a **$5 monthly spend limit**, on prepaid credits with no payment method, so the worst case is the limit, never a bill. Together with the model choice (Haiku 5.5) and the 20-per-user-per-hour quota, cost stays bounded even on a public URL; only accounts an admin creates can call it anyway.
- **Auto-deploy**: the Render GitHub app is installed on this one repository only, and the service's auto-deploy trigger is `checksPass`: a push to `main` deploys only after the CI workflow is green.

### A real incident: the PII guard blocked production (and was right to)
The first live `explainFindingRisk` call failed with `PII_BLOCKED`. Cause: the first admin had been created with the display name "Prod Admin". The pseudonymizer treats every part of an app user's name as identifying (a first name alone identifies people in a small company), so "admin" became a protected value, and "admin" also appears in the system prompt and tool descriptions ("whether org admin is allowed"). The leak guard saw a "known personal value" in the outgoing request and refused.

The guard failed **closed**, which is the correct behavior: a false positive costs one blocked explanation, a false negative would send personal data to a third party. The fix was data, not code: the admin was renamed to a person-like name. Lesson for operators: give users real names, not role words, because names are treated as personal data everywhere in the LLM path.

### Files added or changed

| File | Purpose |
| --- | --- |
| `render.yaml` | Render Blueprint: the web service as code |
| `package.json` | `start:prod`: run migrations, then start the server |

### `render.yaml`
- `runtime: node`, `plan: free`, deploys `main` automatically (`autoDeploy`), so a push that passed CI goes live.
- `buildCommand: npm ci --include=dev && npm run build`. With `NODE_ENV=production`, npm skips dev dependencies, but TypeScript is one and is needed to build; `--include=dev` keeps it for the build step only. The running app uses plain `node` on compiled JS.
- `startCommand: npm run start:prod` = `node dist/scripts/migrate.js && node dist/server.js`. Migrations run before the new version starts. If one fails, the new version never starts and Render keeps the old one serving. Because every migration is backward compatible (Step 6), the old version keeps working on the migrated schema during the switch.
- `healthCheckPath: /healthz`: Render only routes traffic to the new instance after `/healthz` returns 200, which (Step 2) requires the database to answer. A deploy with a wrong `DATABASE_URL` never receives traffic.
- Secrets are not in the file. `sync: false` means "set in the dashboard or API"; `JWT_SECRET` uses `generateValue: true`, so Render creates a random secret that nobody ever sees or copies.
- `NODE_VERSION: 22` pins the runtime to the same major as `.nvmrc` and CI.

### Neon: the direct connection string, not the pooled one
Neon offers two hosts: a pooled one (`...-pooler...`, PgBouncer in **transaction** mode) and a direct one. In transaction pooling, each transaction may run on a different server connection, so **session-level** state does not survive between statements. The drift run (Step 5) holds a session-level advisory lock across several transactions on one connection; through a transaction pooler the unlock could run on a different backend than the lock. The audit log uses a transaction-level lock (safe either way). So `DATABASE_URL` must be Neon's **direct** connection string. With 10 pooled connections in the app (`pg.Pool`, `max: 10`) this is well within Neon's limits. Neon requires TLS; the connection string carries `sslmode=require`, which `pg` honors.

### Free tier behavior and the scheduler
Render's free web services sleep after about 15 minutes without traffic. While asleep, the in-process scheduler does not run. That is acceptable by design:
- On wake-up the scheduler ticks immediately, computes the current window's `run_key`, and runs if that window has not succeeded yet (Step 5), so it catches up on the next request.
- GitHub webhooks are HTTP requests, so they wake the service.
- The full sync remains the source of truth for anything missed while asleep.
On a paid instance (always on) or with several instances, nothing changes: advisory lock and run keys already handle concurrency.

### Production mode checks done locally
`npm run build`, then `npm run start:prod` with `NODE_ENV=production` against a brand-new empty database:
- migrations applied from zero (`Migrations applied (production database)`),
- `/healthz` returned `{"status":"ok","db":"ok"}`,
- GraphiQL served on `GET /graphql` (enabled in production on purpose),
- an anonymous `findings` query returned `UNAUTHENTICATED`.

### Remaining once keys are available
1. Create the Neon project and database through the Neon API; take the direct connection string.
2. Create the Render web service from the repo through the Render API with the env vars above.
3. Wait for the deploy and check `/healthz` on the public URL.
4. Create the first admin (`npm run user:create`) against the production database.
5. Register the GitHub org webhook (`member`, `membership`, `organization`, `repository`, `team_add` events) pointing at `https://<service>/webhooks/github` with the webhook secret.

---

## Step 14: README and interview notes

### `README.md`
Written for someone opening the repo for the first time (a recruiter, an interviewer, a reviewer):
- what the product does and why SOC 2 needs it, with a CI badge;
- a **Mermaid architecture diagram** (GitHub renders Mermaid in Markdown natively): sources, the webhook path, sync, scheduler, drift engine, GraphQL, review workflow, audit log, LLM path, and which endpoints are REST vs GraphQL;
- a **Mermaid ER diagram** of the data model with keys and the main constraints;
- the **drift rules** as a table (condition, resource, severity), plus how scheduled runs stay correct (advisory lock, run keys, retries) and the expand/contract severity migration;
- the **review workflow** rules;
- the **hash-chain design** (formula, canonical JSON, fork prevention, trigger vs detection, verify endpoint, the truncation limitation);
- the **redaction approach** for the LLM feature (pseudonyms, the `callModel` guard, the leak test);
- **webhooks**: the order of checks, deduplication by delivery id, targeted resync, and how outages are covered by the full sync;
- auth and a role matrix, local setup commands, deployment and CI notes.

### `INTERVIEW.md`
Three talking points on the hardest decisions, each as problem, what I did, the detail that matters, and the trade-off:
1. a scheduled job that is correct with any number of instances;
2. a tamper-evident audit log;
3. webhooks for speed with the full sync as the source of truth.
Followed by likely interview questions with answers: GraphQL vs REST, authorization placement, password storage and enumeration, JWT pitfalls, zero-downtime migrations, concurrent decisions, snapshots, rate limits, PII and LLMs, testing external dependencies, real database in tests, database outages, scaling changes, and the most confusing bug.

Both files describe what the code actually does; every claim is backed by a test or a verification step earlier in this walkthrough.

---

## Improvement: login brute-force protection

Found during a review pass after the build: nothing limited password guessing on the `login` mutation.

### Files added or changed

| File | Purpose |
| --- | --- |
| `src/auth/lockout.ts` | `isLockedOut(db, email, now)` |
| `src/graphql/schema.ts` | `login` checks the lockout first; locked attempts are audited as `auth.login_locked` |
| `src/app.ts` | Per-IP rate limit on `/graphql`; `x-powered-by` disabled |
| `src/db/schema.ts`, `drizzle/0009_audit_log_lookup_index.sql` | Index on `audit_log (action, entity_id, occurred_at)` |
| `test/login-protection.test.ts` | Tests |

### Design
- **Per-email lockout**: 5 failed logins for one email within 15 minutes and further attempts for that email are refused with `TOO_MANY_ATTEMPTS` (HTTP 429) until the oldest failures leave the window. It is checked **before** the password, so a correct guess during the lockout does not get in.
- **No new table**: failed logins are already recorded in the audit log (`auth.login_failed`, `entity_id` = email), so the lockout is a `count(*)` over the last 15 minutes. The new composite index `(action, entity_id, occurred_at)` makes that an index range scan instead of a table scan.
- **Per-IP rate limit** on `/graphql` (300 requests per minute) as a coarse ceiling for all operations; the per-email lockout handles slow, distributed guessing against one account, the per-IP limit handles one client hammering many accounts.
- Trade-off: an attacker can deliberately lock someone out for 15 minutes by failing on purpose. A short, self-expiring window keeps that a nuisance rather than a denial of service; the alternative (no lockout) lets passwords be guessed.
- `app.disable("x-powered-by")`: stop announcing the framework in every response.
- `isLockedOut` takes `now` as a parameter so the window expiry is tested without waiting 15 minutes (the audit log is append-only, so tests cannot backdate rows).

### Tests
Lockout after 5 failures even with the right password (and a `auth.login_locked` audit entry), other emails unaffected, expiry after the window, 429 past the per-IP GraphQL limit, no `X-Powered-By` header.

### Verification
`npm run typecheck`: passes. `npm test`: 155 of 155 pass.

---

## Improvement: per-user quota for LLM explanations

Found during a review pass: GraphQL lets one request call the same mutation many times under different **aliases** (`a: explainFindingRisk(...) b: explainFindingRisk(...) ...`). Each call is one or more paid model requests, so a single HTTP request (which the per-IP rate limit counts once) could run up a large bill.

### Files added or changed

| File | Purpose |
| --- | --- |
| `src/llm/quota.ts` | `explanationsLeft(db, actor, now)`: 20 per user per rolling hour |
| `src/graphql/explain.ts` | Checks the quota before each explanation; `TOO_MANY_REQUESTS` (429) when used up |
| `test/llm.test.ts` | Quota test |

### Design
- The quota counts the `finding.explained` audit entries for this user in the last hour, the same "derive it from the audit log" pattern as the login lockout. No new table, and the numbers an auditor sees are the numbers enforced.
- The check runs before **each** explanation. Mutations execute one after another, and each successful explanation writes its audit entry before the next one starts, so the count is accurate even within one request.
- A detail the test revealed: `explainFindingRisk` returns a non-null type, so when one aliased call fails, GraphQL nulls the whole result and does not run the remaining mutations. The first refused call ends the request.
- Per user, not global: one heavy user cannot use up everyone's allowance.

### Tests
One request with 23 aliased calls produces exactly 20 model requests and one `TOO_MANY_REQUESTS` error; another user still gets an explanation.

### Verification
`npm run typecheck`: passes. `npm test`: 156 of 156 pass.

---

## Improvement: input size limits

Found during a review pass: a failed login writes the attempted email into the audit log, which is append-only and kept forever, and nothing limited its length. One request could store megabytes permanently. Password length was also unbounded, and scrypt's cost grows with input size.

### Changes
- `login` rejects an email longer than 254 characters (the maximum length of a valid address) or a password longer than 1024 with `BAD_USER_INPUT`, **before** anything is audited or hashed. `createUser` caps passwords at 1024 too.
- `/graphql` refuses bodies over 100 KB with `413` based on `Content-Length`, before Yoga reads them. Real operations are a few KB.
- Known gap: a chunked upload without a `Content-Length` header is not caught by this check. On Render the proxy in front of the app limits request sizes; a stricter version would count bytes while streaming the body.

### Tests (`test/login-protection.test.ts`)
A 5 KB email is rejected and the audit log stays empty; a 5 KB password is rejected; a 150 KB GraphQL body gets `413`.

### Verification
`npm run typecheck`: passes. `npm test`: 159 of 159 pass.

---

## Improvement: end-to-end test of the whole product

`test/e2e.test.ts` runs the product the way it is used, in order, sharing one database:
1. Import the real `data/roster.sample.csv` with the real `policy/roles.json`.
2. Sync a GitHub org (faked at the HTTP level, so the real Octokit client, pagination and retry code run).
3. Run drift: exactly two findings, the leaver still in the org (`ORPHANED_ACCOUNT`) and the unknown contractor (`UNMAPPED_ACCOUNT`); the manager's admin rights are allowed by policy and produce nothing.
4. Through GraphQL only: create a campaign (9 frozen grants), the reviewer decides every item, the admin closes it (4 approved, 5 revoked).
5. `GET /audit/verify` is valid, and the log contains every expected action from user creation to campaign closing.

Unit and integration tests prove each part; this proves the parts fit together (for example, that the roster lowercases logins the same way the sync does, or that the campaign snapshot sees what the sync wrote). It passed on the first run.

### Verification
`npm test`: 164 of 164 pass.

---

## Improvement: home page guide and one-click demo

Before this, opening the live URL returned `{"error":"not_found"}`. A visitor (a recruiter, an interviewer) had no idea what the project does, and trying it meant learning GraphQL and having an account. Now `/` explains the project and lets anyone try it in four clicks.

### Files added or changed
| File | Purpose |
| --- | --- |
| `public/index.html` | The guide: the problem, how it works in six steps, the four drift rules with examples, roles, the "Try it" panel, developer links |
| `public/assets/guide.css` | Styling, light and dark mode, readable on a phone |
| `public/assets/guide.js` | The "Try it" panel: start a demo session, list findings, explain one, verify the audit log |
| `src/demo/router.ts` | `GET /demo` (is a demo configured?) and `POST /demo/session` (issue a token for the demo auditor) |
| `src/graphql/default-query.ts` | What GraphiQL shows on first open: a short guide and four named example operations |
| `src/app.ts` | Serves `/` with a strict Content-Security-Policy, `/assets/*` as static files, mounts `/demo` |
| `src/config.ts`, `src/server.ts`, `render.yaml`, `.env.example` | New optional `DEMO_USER_EMAIL` |
| `test/landing.test.ts` | 7 tests: page, assets, no directory listing or path traversal, GraphiQL guide, demo on and off, demo refuses non-auditors |

### No build step, no framework
The page is one HTML file, one CSS file and one small JS file. A React build would add a toolchain, a second `package.json` worth of dependencies and a build step in CI for a page with four buttons. Plain files are served by `express.static` and are readable by anyone opening the repo.

### The demo session: no password on the page
The obvious version prints a demo email and password on the page. That has two problems: anyone can lock the account out by typing wrong passwords on purpose (the login lockout from the brute-force protection works per email), and the password ends up in screenshots and caches forever.

Instead `POST /demo/session` looks up the user named by `DEMO_USER_EMAIL` and signs a normal JWT for it. The visitor never sees a password, so there is nothing to guess or leak. Every session is written to the audit log as `auth.demo_session`, which is also why step 4 of the panel shows the log growing.

### Read-only by construction
The endpoint refuses (`503 demo_unavailable`) unless the configured user exists **and is an auditor**. If someone sets `DEMO_USER_EMAIL` to an admin by mistake, the public does not get admin rights: the safe outcome is enforced in code, not left to configuration. Tested for admin, reviewer and a missing user. Auditors can read findings, runs, the roster and the audit check, and ask for explanations, but every write (users, campaigns, decisions) answers `FORBIDDEN`.

### Cost stays bounded
All visitors share the one demo user, so they share its quota of 20 explanations per hour. On top of that the Anthropic workspace has a $5 monthly limit. A busy day for the demo costs cents, and the worst case is the limit.

### Content-Security-Policy on the page
`script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'`, and more. The page loads only its own files and only talks to this server, so even if a value from GitHub or from the model contained markup, the browser would refuse to run injected script. `guide.js` also never uses `innerHTML`: every value goes in with `textContent`, and the model's `**bold**` and `` `code` `` are turned into elements, not parsed as HTML. Two layers, because either one alone can be undone by a future edit.

### Static files safely
`express.static` is mounted on `/assets` only, with `index: false` so a folder is never listed. Tests request `/assets/..%2Findex.html` and `/assets/..%2F..%2Fpackage.json` and get 404: the static middleware normalizes paths and refuses to leave its folder.

### Paths that work in tests and in production
`new URL("../public/", import.meta.url)` resolves relative to the module file itself. From `src/app.ts` (tests, `tsx`) and from `dist/app.js` (production) both land on the repository's `public/` folder, without depending on the current working directory.

### Verification
- `npm run typecheck`, `npm run build`: pass. `npm test`: 173 of 173 pass.
- Manual, on a local production build with a demo auditor: started the demo, listed findings, got a real AI explanation, verified the audit log (intact, including the new demo session entries).

### Interview angles
- **Why not just publish demo credentials?** Lockout abuse and leakage; a server-issued session for a fixed read-only user has neither problem.
- **How do you stop a configuration mistake from becoming a security hole?** The endpoint checks the role itself and fails closed.
- **XSS on a page that shows model output?** No `innerHTML`, plus a strict CSP: defense in depth.

---

## Improvement: name parts that are words of our own prompt

Testing the demo locally hit the same `PII_BLOCKED` as the production incident in Step 13, this time because the local admin's name also contained "Admin". Renaming users fixes one database, not the design: any user named, say, "Policy" or "Role" would switch the AI feature off for everyone.

### The rule
`Pseudonymizer` now takes our own fixed text (system prompt plus tool definitions). A **single part** of a name that is also a word in that text is not treated as identifying on its own. Full names, emails, logins and all other name parts are protected exactly as before.

Why this is safe: the guard exists to stop data about people from reaching the model. Our own prompt is written by us and contains no one's data, so a word that already appears in it cannot reveal anything by appearing again. Redacting it would also have mangled the prompt ("whether org USER_4 is allowed").

### Tests (`test/llm.test.ts`)
- Unit: with names "Prod Admin" and "Policy Smith", "admin" and "policy" are not known values and our text passes through unchanged, while "Prod Admin", "prod", "Policy Smith", "Smith", the email and the login are all still replaced.
- Integration: an app user renamed to "Prod Admin" through raw SQL; `explainRisk` completes the full three-turn tool loop, nothing personal is sent, and the full name and email are still absent from every request.

### Verification
`npm test`: 173 of 173 pass. Locally, the Explain button that failed before now returns an explanation.


## Improvement: a sample company for the live demo

The real test GitHub org has one member, so the live demo showed a single finding. A drift engine is easier to judge when you can see every rule fire.

### What was added
- `data/sample-org/roster.csv` (7 people) and `data/sample-org/github-snapshot.json` (6 members, 3 teams, 4 repos plus an outside collaborator). Every login starts with `sample-` and every email ends in `.example`, so nobody mistakes it for real data.
- `src/demo/sample-org.ts`: reads both files (the snapshot is validated with zod, the roster with the normal `parseRoster`), then uses the same `importRoster` and `saveSnapshot` as the real pipeline. No separate code path.
- `saveSnapshot` takes an `actor`, so the audit log says `system:sample-data` instead of pretending it was a GitHub sync.
- `npm run demo:load` loads it and runs a drift check. It refuses when `GITHUB_ORG` and `GITHUB_TOKEN` are set, because the hourly sync would replace the sample snapshot (`--force` overrides).

### What the data shows
| Person | Situation | Finding |
| --- | --- | --- |
| Maya, Ravi | access matches their role | none |
| Daniel | terminated, still has write on `api` | ORPHANED_ACCOUNT, critical |
| Lena | contractor whose end date passed, HR never set terminated | ORPHANED_ACCOUNT, critical |
| Sofia | engineer with admin on `payments`, and in the `security` team | PRIVILEGE_CREEP, high and medium |
| Tom | security engineer who is still an org owner | STALE_ADMIN, high |
| `sample-build-bot`, `sample-old-freelancer` | access, but not in the roster | UNMAPPED_ACCOUNT, high |
| Grace | no GitHub account | none |

### Production
On Render, `GITHUB_ORG` and `GITHUB_TOKEN` were removed so the scheduler keeps evaluating the stored sample snapshot every hour. To go back to the real org: set both again; the next hourly run syncs GitHub and the drift run resolves the sample findings automatically.

### Test (`test/sample-org.test.ts`)
Loads the sample, runs drift, and checks the exact list of 7 findings, that the two clean people produce none, and that the audit chain is still valid. If someone edits the sample files or the policy and breaks the demo, CI fails.

### Interview angle
"The demo data goes through the same import and snapshot code as production data, and a test pins the expected findings, so the demo cannot silently drift from what the engine does."

## Improvement: a menu bar on the home page

A visitor who clicked "Try the live demo" landed in the middle of a long page with no sign that other sections existed. Now a menu bar stays at the top (`position: sticky`): the brand link goes back to the top, and one link per section. A small scroll listener in `guide.js` highlights the section on screen (`aria-current`), so you always know where you are.

### Cache busting
`/assets` is served with `maxAge: 1h`, so a returning visitor got the new HTML with the old CSS and saw an unstyled menu. The asset links now carry `?v=2`; a changed URL is a new cache entry, so browsers fetch it at once. Bump the number whenever `guide.css` or `guide.js` changes. (The alternative, a content hash in the file name, needs a build step this page deliberately does not have.)
