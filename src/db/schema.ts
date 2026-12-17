import { sql } from "drizzle-orm";
import type { Permission } from "../policy/permissions.js";
import {
  bigint,
  bigserial,
  check,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";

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
    permission: text("permission").notNull().$type<Permission>(), // 'read' | 'triage' | 'write' | 'maintain' | 'admin'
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

// ---------- Drift engine (step 5) ----------

export const DRIFT_RULES = ["ORPHANED_ACCOUNT", "UNMAPPED_ACCOUNT", "PRIVILEGE_CREEP", "STALE_ADMIN"] as const;
export type DriftRule = (typeof DRIFT_RULES)[number];

export const SEVERITIES = ["low", "medium", "high", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];

// One row per problem. The same problem found again updates the same row
// (unique on rule + login + resource) instead of creating duplicates.
export const findings = pgTable(
  "findings",
  {
    id: serial("id").primaryKey(),
    rule: text("rule").notNull().$type<DriftRule>(),
    login: text("login").notNull(),
    resource: text("resource").notNull(), // "org", "org-admin", "repo:<name>" or "team:<slug>"
    details: jsonb("details").notNull().$type<Record<string, unknown>>(),
    status: text("status").notNull().default("open"), // 'open' | 'resolved'
    // Added in step 6 with a default, so rows and code from before still work.
    severity: text("severity").notNull().default("medium").$type<Severity>(),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => [
    unique("findings_rule_login_resource_unique").on(t.rule, t.login, t.resource),
    check("findings_status_check", sql`${t.status} in ('open', 'resolved')`),
    check("findings_severity_check", sql`${t.severity} in ('low', 'medium', 'high', 'critical')`),
    check(
      "findings_rule_check",
      sql`${t.rule} in ('ORPHANED_ACCOUNT', 'UNMAPPED_ACCOUNT', 'PRIVILEGE_CREEP', 'STALE_ADMIN')`,
    ),
  ],
);

// One row per scheduled drift run. run_key is unique, so the same run
// (for example "the 14:00 hourly run") can only succeed once.
export const driftRuns = pgTable(
  "drift_runs",
  {
    id: serial("id").primaryKey(),
    runKey: text("run_key").notNull().unique(),
    status: text("status").notNull(), // 'running' | 'succeeded' | 'failed'
    attempts: integer("attempts").notNull().default(0),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    error: text("error"),
    summary: jsonb("summary").$type<Record<string, number>>(),
  },
  (t) => [check("drift_runs_status_check", sql`${t.status} in ('running', 'succeeded', 'failed')`)],
);

// ---------- App users and roles (step 7) ----------

export const USER_ROLES = ["admin", "reviewer", "auditor"] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const users = pgTable(
  "users",
  {
    id: serial("id").primaryKey(),
    email: text("email").notNull().unique(),
    name: text("name").notNull(),
    passwordHash: text("password_hash").notNull(),
    role: text("role").notNull().$type<UserRole>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("users_role_check", sql`${t.role} in ('admin', 'reviewer', 'auditor')`)],
);

// ---------- GitHub webhooks (step 8) ----------

// One row per delivery GitHub sends. delivery_id (the X-GitHub-Delivery header)
// is the primary key, so the same delivery can only be recorded once: that is
// the deduplication.
export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    deliveryId: text("delivery_id").primaryKey(),
    event: text("event").notNull(), // X-GitHub-Event, e.g. "member"
    action: text("action"), // payload.action, e.g. "added"
    status: text("status").notNull(), // 'received' | 'processed' | 'ignored' | 'failed'
    attempts: integer("attempts").notNull().default(1),
    error: text("error"),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
  },
  (t) => [check("webhook_deliveries_status_check", sql`${t.status} in ('received', 'processed', 'ignored', 'failed')`)],
);

// ---------- Access review campaigns (step 9) ----------

// A campaign is one periodic access review (e.g. "Q4 2026 access review").
export const reviewCampaigns = pgTable(
  "review_campaigns",
  {
    id: serial("id").primaryKey(),
    name: text("name").notNull(),
    status: text("status").notNull().default("open"), // 'open' | 'closed'
    createdBy: integer("created_by")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (t) => [check("review_campaigns_status_check", sql`${t.status} in ('open', 'closed')`)],
);

export const REVIEW_DECISIONS = ["approve", "revoke"] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

// One grant to review: a frozen copy of the access at campaign creation, so
// later syncs never change what was reviewed (the evidence an auditor needs).
export const reviewItems = pgTable(
  "review_items",
  {
    id: serial("id").primaryKey(),
    campaignId: integer("campaign_id")
      .notNull()
      .references(() => reviewCampaigns.id),
    login: text("login").notNull(),
    resource: text("resource").notNull(), // "org", "team:<slug>" or "repo:<name>"
    access: text("access").notNull(), // "admin", "member", "write", ...
    // Who HR says this is, copied at snapshot time (null if unmapped).
    employeeEmail: text("employee_email"),
    employeeRole: text("employee_role"),
    employeeStatus: text("employee_status"),
    reviewerId: integer("reviewer_id")
      .notNull()
      .references(() => users.id),
    decision: text("decision").$type<ReviewDecision>(),
    justification: text("justification"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
  },
  (t) => [
    unique("review_items_campaign_login_resource_unique").on(t.campaignId, t.login, t.resource),
    index("review_items_reviewer_idx").on(t.reviewerId),
    check("review_items_decision_check", sql`${t.decision} is null or ${t.decision} in ('approve', 'revoke')`),
    // A decision always comes with a written reason and a timestamp; enforced by the database itself.
    check(
      "review_items_decision_complete_check",
      sql`${t.decision} is null or (length(trim(${t.justification})) > 0 and ${t.decidedAt} is not null)`,
    ),
  ],
);

// ---------- Tamper-evident audit log (step 10) ----------

// Append-only. Each row's hash covers the previous row's hash plus this row's
// content, so changing or deleting any row breaks every hash after it.
export const auditLog = pgTable(
  "audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    actor: text("actor").notNull(), // "user:12", "system:scheduler", "system:cli"
    action: text("action").notNull(), // "review.decided", "campaign.created", ...
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    data: jsonb("data").notNull().$type<Record<string, unknown>>(),
    // Unique: two rows can never point at the same predecessor, so the chain cannot fork.
    prevHash: text("prev_hash").notNull().unique(),
    hash: text("hash").notNull().unique(),
  },
  // Lookups like "failed logins for this email in the last 15 minutes".
  (t) => [index("audit_log_action_entity_idx").on(t.action, t.entityId, t.occurredAt)],
);
