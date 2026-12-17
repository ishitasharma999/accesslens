import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../src/db/migrate.js";

// Proves the severity migration is backward compatible on a database that
// already has data, the way production would be: apply migrations up to
// 0001 (the "old" schema), write a finding like the old app did, then apply
// the rest and check the old row and old-style inserts still work.

const testUrl = process.env.TEST_DATABASE_URL!;
const scratchDb = "accesslens_migration_check";
const scratchUrl = (() => {
  const url = new URL(testUrl);
  url.pathname = `/${scratchDb}`;
  return url.toString();
})();

let admin: pg.Client;
let partialFolder: string;

// A copy of ./drizzle whose journal stops after the given number of migrations.
function migrationsUpTo(count: number): string {
  const folder = mkdtempSync(join(tmpdir(), "accesslens-migrations-"));
  cpSync("drizzle", folder, { recursive: true });
  const journalPath = join(folder, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: unknown[] };
  journal.entries = journal.entries.slice(0, count);
  writeFileSync(journalPath, JSON.stringify(journal));
  return folder;
}

beforeAll(async () => {
  admin = new pg.Client({ connectionString: testUrl });
  await admin.connect();
  await admin.query(`drop database if exists ${scratchDb}`);
  await admin.query(`create database ${scratchDb}`);
  partialFolder = migrationsUpTo(2); // 0000_init and 0001_findings_and_drift_runs
});

afterAll(async () => {
  await admin.query(`drop database if exists ${scratchDb}`);
  await admin.end();
  rmSync(partialFolder, { recursive: true, force: true });
});

async function query<T extends pg.QueryResultRow>(sql: string): Promise<T[]> {
  const client = new pg.Client({ connectionString: scratchUrl });
  await client.connect();
  try {
    return (await client.query<T>(sql)).rows;
  } finally {
    await client.end();
  }
}

describe("findings.severity migration (expand/contract)", () => {
  it("keeps existing rows and old-style inserts working", async () => {
    // Old schema, old app: no severity column.
    await runMigrations(scratchUrl, partialFolder);
    await query(`insert into findings (rule, login, resource, details) values ('UNMAPPED_ACCOUNT', 'old-row', 'org', '{}')`);

    // Deploy the new migrations.
    await runMigrations(scratchUrl);

    // The existing row got the default.
    const [old] = await query<{ severity: string }>(`select severity from findings where login = 'old-row'`);
    expect(old?.severity).toBe("medium");

    // An old app version still running during a rolling deploy does not send
    // severity at all: its insert must still succeed.
    await query(`insert into findings (rule, login, resource, details) values ('UNMAPPED_ACCOUNT', 'old-code', 'org', '{}')`);
    const [fromOldCode] = await query<{ severity: string }>(`select severity from findings where login = 'old-code'`);
    expect(fromOldCode?.severity).toBe("medium");

    // The constraint is enforced and was validated by 0003.
    await expect(
      query(`insert into findings (rule, login, resource, details, severity) values ('UNMAPPED_ACCOUNT', 'x', 'org', '{}', 'extreme')`),
    ).rejects.toThrow(/findings_severity_check/);
    const [constraint] = await query<{ convalidated: boolean }>(
      `select convalidated from pg_constraint where conname = 'findings_severity_check'`,
    );
    expect(constraint?.convalidated).toBe(true);
  });
});
