import { parse } from "csv-parse/sync";
import { z } from "zod";
import type { RolesPolicy } from "../policy/roles.js";

export interface RosterRow {
  name: string;
  email: string;
  role: string;
  status: "active" | "terminated";
  endDate: string | null; // YYYY-MM-DD
  githubLogin: string | null;
}

export interface RosterError {
  line: number; // line in the CSV file, header is line 1
  message: string;
}

export type RosterParseResult = { ok: true; rows: RosterRow[] } | { ok: false; errors: RosterError[] };

const EXPECTED_HEADER = ["name", "email", "role", "status", "end_date", "github_login"];

// "" in a CSV cell means "no value".
const emptyToNull = (value: string) => (value.trim() === "" ? null : value.trim());

// A real calendar date, so "2026-02-30" is rejected.
const isoDate = z.string().refine((s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
}, "must be a real date in YYYY-MM-DD format");

// GitHub logins: letters, digits and single hyphens, max 39 chars.
const githubLogin = z
  .string()
  .regex(/^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/, "is not a valid GitHub login");

const rowSchema = z
  .object({
    name: z.string().trim().min(1, "is required"),
    // Emails and logins are case-insensitive, so store them lowercased.
    email: z.string().trim().toLowerCase().pipe(z.email("is not a valid email")),
    role: z.string().trim().min(1, "is required"),
    status: z.string().trim().toLowerCase().pipe(z.enum(["active", "terminated"], "must be active or terminated")),
    end_date: z.string().transform(emptyToNull).pipe(isoDate.nullable()),
    github_login: z.string().transform((v) => emptyToNull(v)?.toLowerCase() ?? null).pipe(githubLogin.nullable()),
  })
  .refine((row) => row.status !== "terminated" || row.end_date !== null, {
    message: "a terminated employee must have an end_date",
    path: ["end_date"],
  });

// Parse and validate the whole file. Returns every error found, with line
// numbers, instead of stopping at the first one: HR can fix the file in one pass.
export function parseRoster(csvText: string, policy: RolesPolicy): RosterParseResult {
  let records: string[][];
  try {
    // Raw arrays (not objects) so we can check the header ourselves.
    records = parse(csvText, { skip_empty_lines: true, bom: true });
  } catch (err) {
    return { ok: false, errors: [{ line: 0, message: `CSV is malformed: ${(err as Error).message}` }] };
  }

  const [header, ...dataRows] = records;
  if (!header || header.map((h) => h.trim().toLowerCase()).join(",") !== EXPECTED_HEADER.join(",")) {
    return { ok: false, errors: [{ line: 1, message: `header must be: ${EXPECTED_HEADER.join(",")}` }] };
  }

  const rows: RosterRow[] = [];
  const errors: RosterError[] = [];
  const seenEmails = new Map<string, number>();
  const seenLogins = new Map<string, number>();

  dataRows.forEach((cells, index) => {
    const line = index + 2; // +1 for the header, +1 because lines start at 1

    if (cells.length !== EXPECTED_HEADER.length) {
      errors.push({ line, message: `expected ${EXPECTED_HEADER.length} columns, got ${cells.length}` });
      return;
    }

    const raw = Object.fromEntries(EXPECTED_HEADER.map((key, i) => [key, cells[i] ?? ""]));
    const result = rowSchema.safeParse(raw);
    if (!result.success) {
      for (const issue of result.error.issues) {
        errors.push({ line, message: `${issue.path.join(".") || "row"} ${issue.message}` });
      }
    }

    // Checked on the raw value so it is reported even when other fields are invalid.
    const role = raw.role?.trim() ?? "";
    if (role !== "" && !Object.hasOwn(policy, role)) {
      errors.push({ line, message: `role "${role}" is not defined in policy/roles.json` });
    }

    if (!result.success) return;
    const row = result.data;

    const emailLine = seenEmails.get(row.email);
    if (emailLine !== undefined) {
      errors.push({ line, message: `email ${row.email} already used on line ${emailLine}` });
    }
    seenEmails.set(row.email, line);

    if (row.github_login) {
      const loginLine = seenLogins.get(row.github_login);
      if (loginLine !== undefined) {
        errors.push({ line, message: `github_login ${row.github_login} already used on line ${loginLine}` });
      }
      seenLogins.set(row.github_login, line);
    }

    rows.push({
      name: row.name,
      email: row.email,
      role: row.role,
      status: row.status,
      endDate: row.end_date,
      githubLogin: row.github_login,
    });
  });

  return errors.length > 0 ? { ok: false, errors } : { ok: true, rows };
}
