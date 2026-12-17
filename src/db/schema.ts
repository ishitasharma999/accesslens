import { sql } from "drizzle-orm";
import { check, date, pgTable, primaryKey, serial, text, timestamp, bigint } from "drizzle-orm/pg-core";

// ---------- HR roster (imported from CSV in step 3) ----------

export const employees = pgTable(
  "employees",
  {
    id: serial("id").primaryKey(),
    email: text("email").notNull().unique(),
    name: text("name").notNull(),
    role: text("role").notNull(),
    status: text("status").notNull(), // 'active' | 'terminated'
    endDate: date("end_date"), // null while employed
    githubLogin: text("github_login").unique(), // null if we do not know it
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("employees_status_check", sql`${t.status} in ('active', 'terminated')`)],
);

// ---------- GitHub snapshot (filled by the sync in step 4) ----------

// One row per org member.
export const githubMembers = pgTable(
  "github_members",
  {
    login: text("login").primaryKey(),
    githubId: bigint("github_id", { mode: "number" }).notNull().unique(),
    orgRole: text("org_role").notNull(), // 'admin' | 'member'
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("github_members_org_role_check", sql`${t.orgRole} in ('admin', 'member')`)],
);

// Which member is in which team.
export const githubTeamMemberships = pgTable(
  "github_team_memberships",
  {
    teamSlug: text("team_slug").notNull(),
    login: text("login").notNull(),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.teamSlug, t.login] })],
);

// Effective permission of a member on a repo (direct, team or org base permission combined).
export const githubRepoPermissions = pgTable(
  "github_repo_permissions",
  {
    repo: text("repo").notNull(),
    login: text("login").notNull(),
    permission: text("permission").notNull(), // 'read' | 'triage' | 'write' | 'maintain' | 'admin'
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.repo, t.login] }),
    check(
      "github_repo_permissions_permission_check",
      sql`${t.permission} in ('read', 'triage', 'write', 'maintain', 'admin')`,
    ),
  ],
);
