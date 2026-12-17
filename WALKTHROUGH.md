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
