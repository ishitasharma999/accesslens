# AccessLens: interview notes

Three talking points on the hardest backend decisions, then likely questions with answers. Written in first person, to be said in my own words.

---

## Talking point 1: Making a scheduled job correct with any number of instances

**The problem.** Drift detection runs every hour inside the web process. On Render the service can restart at any moment, and if it is ever scaled to two instances, both schedulers fire at the same time. I needed exactly-once results without a separate job system.

**What I did.** Three independent protections, each for a different failure:
1. **Mutual exclusion with a Postgres advisory lock.** `pg_try_advisory_lock` on a fixed number, taken on one dedicated connection. If another instance holds it, this one returns `skipped_locked` immediately. I chose an advisory lock over a "locked" row because the lock belongs to the database session: if the process crashes, Postgres drops the connection and releases the lock. A row-based lock would stay stuck and need a timeout heuristic.
2. **Idempotency with a run key.** Each time window has a name like `drift:60m:2026-12-18T14:00:00.000Z`, and `drift_runs.run_key` is unique. Every instance computes the same key, so a window that already succeeded is skipped. A run that failed, or one left `running` by a crashed process, is taken over (we hold the lock, so nobody else can be running it).
3. **Retries with exponential backoff** for transient errors, with each attempt counted on the run row.

**The detail that matters.** The order: lock first, then check the run key. Checking the key without the lock is a check-then-act race where both instances see "not done yet".

**Making the result idempotent too.** Findings are upserted on a unique `(rule, login, resource)`, so running twice cannot duplicate findings; fixed problems are resolved, not deleted, and come back as reopened.

**Trade-off I can name.** Session-level advisory locks do not work through a transaction-mode connection pooler (PgBouncer, Neon's pooled host), because consecutive statements can run on different server connections. That is why production uses Neon's direct connection string.

---

## Talking point 2: A tamper-evident audit log

**The problem.** For SOC 2 the audit trail is the evidence. "We have a table" is not enough: an auditor wants to know that nobody, including someone with database access, quietly edited a decision.

**What I did.**
- **Hash chain**: `hash = sha256(prev_hash + canonical JSON of the entry)`. Every hash covers the previous one, so editing any entry breaks every later link, and even re-hashing the edited entry breaks the next one.
- **Canonical JSON** with sorted keys. This was a real trap: Postgres `jsonb` reorders keys when storing, so hashing `JSON.stringify` output would not match what verification reads back. Timestamps use millisecond precision so the stored value round-trips exactly.
- **No forks under concurrency**: appending is read-last-hash, compute, insert. Two concurrent writers would both chain onto the same predecessor. Each append takes a transaction-scoped advisory lock, and `prev_hash` is unique as a schema-level backstop.
- **Same transaction as the action**: a review decision and its audit entry commit or roll back together.
- **Prevention and detection**: a trigger blocks `UPDATE`/`DELETE` (stops bugs and casual changes); the chain detects tampering by someone who can disable the trigger. `GET /audit/verify` walks the chain with keyset pagination and returns the first broken id. Tests disable the trigger and edit, backdate, delete and re-hash rows with raw SQL.

**Limitation I can name.** Deleting the newest entries leaves a consistent shorter chain. The fix is anchoring: record the head hash outside the database periodically.

---

## Talking point 3: Webhooks for speed, full sync for truth

**The problem.** I wanted near-real-time detection when access changes on GitHub, but webhooks are public HTTP endpoints, can be delivered more than once, can arrive out of order, and are simply lost when the app is down.

**What I did.**
- **Trust**: HMAC SHA-256 over the **raw** request body, compared in constant time. The route is mounted before the JSON parser, because re-serialized JSON can differ in whitespace or key order and break valid signatures. Rate limiting runs first, by real client IP (`trust proxy` only behind Render's proxy, otherwise clients could spoof `X-Forwarded-For`).
- **Duplicates**: `X-GitHub-Delivery` is the primary key of `webhook_deliveries`. One `INSERT ... ON CONFLICT DO UPDATE ... WHERE status = 'failed' RETURNING` claims a delivery: the database decides the race, so concurrent copies are processed once, and a failed delivery can still be retried by redelivery.
- **Correctness**: I do not apply the payload. I re-read the affected repo, team or member from GitHub and replace that slice in a transaction. That converges to the truth regardless of ordering, and effective permissions come from GitHub rather than from my own re-derivation.
- **Outages**: the hourly full sync rebuilds the whole snapshot and is the source of truth. It reads everything before writing and swaps in one transaction, so a failed sync never leaves partial data. Webhooks only make detection faster.

---

## Likely questions, with answers

**Why GraphQL for the app and REST for some endpoints?**
GraphQL fits the reviewer and auditor screens: nested data (campaign, progress, items) in one request, typed schema, per-field authorization. Webhooks, health checks and the verify endpoint are machine-to-machine with fixed shapes, where REST is simpler and what GitHub and Render expect.

**Where do you enforce authorization in GraphQL, and why there?**
In the resolvers, through a `requireRole` guard and one role table. One GraphQL request can touch many fields, so each field protects its own data. The user is loaded from the database on every request instead of trusting a role inside the JWT, so a demotion or deletion applies immediately.

**How do you store passwords and prevent account enumeration?**
scrypt with a random salt per password and the parameters stored with the hash, compared with `timingSafeEqual`. Login returns the same message for an unknown email and a wrong password, and for an unknown email it still runs a scrypt check against a dummy hash so response time does not reveal which emails exist.

**What JWT mistakes did you avoid?**
The algorithm is pinned to HS256 (blocks `alg: none` and algorithm confusion), issuer, audience and expiry are verified, the lifetime is one hour, and the secret is validated to be at least 32 characters at startup.

**How do you add a NOT NULL column without downtime?**
Expand/contract. Add it with a constant default (metadata only on Postgres 11+, and old code that does not send the column still works), add any CHECK as `NOT VALID`, validate it in a later release with a weaker lock, and only then change code that depends on it. I tested it by applying the old migrations to a scratch database, writing old-style rows, then applying the new ones.

**How do you stop two reviewers, or two clicks, from deciding the same item?**
A single conditional update: `UPDATE ... WHERE id = ? AND reviewer_id = me AND decision IS NULL AND campaign is open RETURNING *`. Row locking makes the second one match zero rows. Only on zero rows do I query why, to return the right error. No check-then-act.

**Why snapshot grants into review items instead of referencing live tables?**
A review is evidence about a point in time. If items pointed at live data, the next sync would change what was reviewed.

**How do you deal with GitHub rate limits?**
Respect `Retry-After` first, then wait until `x-ratelimit-reset` when the remaining count is zero, use exponential backoff with jitter for 5xx and network errors, never retry permanent errors (404, permission 403), and cap the total wait so a job fails clearly instead of hanging for an hour. All in one Octokit request hook, so every page of every paginated call gets it.

**How do you keep personal data away from the LLM?**
Pseudonymize every known name, name part, email and login to one stable pseudonym per person; translate tool inputs back on the server and redact tool outputs; restore pseudonyms in the answer. A single `callModel` function is the only path to the model and throws before sending if any known value remains. A test with a recording fake client fails if any seeded identifier is sent. I hit a real false positive (a name that is also an English word appearing in the system prompt), and resolved it by checking everything we send but not the model's own earlier replies, keeping it fail-closed.

**How do you test code that depends on GitHub and an LLM?**
Inject the clients. For GitHub, Octokit gets a fake `fetch`, so the real client code (pagination via `Link` headers, error classes, my retry hook) runs against scripted responses and failures. For the LLM, a fake client plays a script and records every request, and tests assert on what was sent, not on model wording.

**Why test against a real Postgres instead of mocking the database?**
The interesting behavior lives in the database: unique constraints, CHECK constraints, `ON CONFLICT`, triggers, advisory locks, transactions under concurrency. Mocks would confirm my assumptions instead of testing them. CI runs the same tests against a Postgres service container.

**What happens if the database goes down?**
`/healthz` returns 503 so the platform stops routing traffic; the pool has a connection timeout so requests fail fast; and a `pool.on("error")` listener keeps the process alive when Postgres drops idle connections. That listener came from a real bug: without it, stopping Postgres crashed the whole server.

**What would you change at larger scale?**
Move webhook processing to a queue (the deliveries table is already shaped like one), batch or shard audit writes (all audited writes currently serialize on one lock), add a refresh-token flow, anchor the audit head hash externally on a schedule, and give the app's database role only INSERT and SELECT on `audit_log`.

**What was the most confusing bug?**
In tests, every intentional GraphQL error came back masked as an internal error, while the real server was fine. graphql 17 ships a development and a default build; Vite picked the development build for my code while Node loaded the default build for graphql-yoga. Two `GraphQLError` classes, so Yoga's `instanceof` check failed. The fix was resolving modules the way Node does. It is called the dual package hazard.
