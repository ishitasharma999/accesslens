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
