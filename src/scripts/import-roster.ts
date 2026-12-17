import { readFileSync } from "node:fs";
import { db, pool } from "../db/client.js";
import { loadRolesPolicy } from "../policy/roles.js";
import { importRoster } from "../roster/import.js";
import { parseRoster } from "../roster/parse.js";

// Usage: npm run roster:import -- data/roster.sample.csv
const path = process.argv[2];
if (!path) {
  console.error("Usage: npm run roster:import -- <path-to-roster.csv>");
  process.exit(1);
}

const policy = loadRolesPolicy();
const result = parseRoster(readFileSync(path, "utf8"), policy);

if (!result.ok) {
  console.error(`Roster rejected, nothing was imported. ${result.errors.length} problem(s):`);
  for (const e of result.errors) console.error(`  line ${e.line}: ${e.message}`);
  await pool.end();
  process.exit(1);
}

const summary = await importRoster(db, result.rows);
console.log(`Roster imported: ${summary.inserted} inserted, ${summary.updated} updated, ${summary.removed} removed`);
await pool.end();
