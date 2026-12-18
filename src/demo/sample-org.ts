import { readFileSync } from "node:fs";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { saveSnapshot } from "../github/save-snapshot.js";
import type { GithubSnapshot } from "../github/snapshot.js";
import { PERMISSION_LEVELS } from "../policy/permissions.js";
import type { RolesPolicy } from "../policy/roles.js";
import { importRoster } from "../roster/import.js";
import { parseRoster } from "../roster/parse.js";

// A made-up company for the public demo: an HR roster plus a GitHub snapshot
// with one example of each kind of drift. The real test org has a single
// member, which cannot show all four rules at once.
export const SAMPLE_ORG_DIR = "data/sample-org";
const ACTOR = "system:sample-data";

const snapshotSchema = z.object({
  members: z.array(z.object({ login: z.string(), githubId: z.number().int(), orgRole: z.enum(["admin", "member"]) })),
  teamMemberships: z.array(z.object({ teamSlug: z.string(), login: z.string() })),
  repoPermissions: z.array(z.object({ repo: z.string(), login: z.string(), permission: z.enum(PERMISSION_LEVELS) })),
});

export function readSampleOrg(dir = SAMPLE_ORG_DIR): { rosterCsv: string; snapshot: GithubSnapshot } {
  return {
    rosterCsv: readFileSync(`${dir}/roster.csv`, "utf8"),
    snapshot: snapshotSchema.parse(JSON.parse(readFileSync(`${dir}/github-snapshot.json`, "utf8"))),
  };
}

// Replaces the roster and the GitHub snapshot. Run a drift check afterwards.
export async function loadSampleOrg(db: Db, policy: RolesPolicy, dir = SAMPLE_ORG_DIR) {
  const { rosterCsv, snapshot } = readSampleOrg(dir);
  const parsed = parseRoster(rosterCsv, policy);
  if (!parsed.ok) {
    throw new Error(`sample roster is invalid: ${parsed.errors.map((e) => `line ${e.line}: ${e.message}`).join("; ")}`);
  }
  const roster = await importRoster(db, parsed.rows, ACTOR);
  const github = await saveSnapshot(db, snapshot, ACTOR);
  return { roster, github };
}
