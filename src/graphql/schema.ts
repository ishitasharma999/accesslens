import { and, desc, eq, type SQL } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { createSchema } from "graphql-yoga";
import { z } from "zod";
import { requireRole } from "../auth/guards.js";
import { signToken } from "../auth/jwt.js";
import { recordAudit } from "../audit/log.js";
import { isLockedOut, LOCKOUT_WINDOW_MS } from "../auth/lockout.js";
import { authenticate, createUser } from "../auth/users.js";
import { driftRuns, employees, findings, users, type DriftRule, type Severity, type UserRole } from "../db/schema.js";
import type { GraphQLContext } from "./context.js";
import { auditResolvers, auditTypeDefs } from "./audit.js";
import { explainResolvers, explainTypeDefs } from "./explain.js";
import { reviewResolvers, reviewTypeDefs } from "./reviews.js";

const typeDefs = /* GraphQL */ `
  enum UserRole {
    ADMIN
    REVIEWER
    AUDITOR
  }
  enum DriftRule {
    ORPHANED_ACCOUNT
    UNMAPPED_ACCOUNT
    PRIVILEGE_CREEP
    STALE_ADMIN
  }
  enum Severity {
    LOW
    MEDIUM
    HIGH
    CRITICAL
  }
  enum FindingStatus {
    OPEN
    RESOLVED
  }

  type User {
    id: ID!
    email: String!
    name: String!
    role: UserRole!
  }

  type Finding {
    id: ID!
    rule: DriftRule!
    login: String!
    resource: String!
    severity: Severity!
    status: FindingStatus!
    "Evidence for the finding, as a JSON string"
    details: String!
    "ISO 8601 timestamps"
    firstSeenAt: String!
    lastSeenAt: String!
    resolvedAt: String
  }

  type Employee {
    id: ID!
    name: String!
    email: String!
    role: String!
    status: String!
    endDate: String
    githubLogin: String
  }

  type DriftRun {
    id: ID!
    runKey: String!
    status: String!
    attempts: Int!
    startedAt: String!
    finishedAt: String
    error: String
    "Counts from the run, as a JSON string"
    summary: String
  }

  type AuthPayload {
    token: String!
    user: User!
  }

  input CreateUserInput {
    email: String!
    name: String!
    password: String!
    role: UserRole!
  }

  type Query {
    "The logged-in user, or null"
    me: User
    findings(status: FindingStatus, rule: DriftRule, severity: Severity, login: String): [Finding!]!
    finding(id: ID!): Finding
    driftRuns(limit: Int = 20): [DriftRun!]!
    employees: [Employee!]!
    users: [User!]!
  }

  type Mutation {
    login(email: String!, password: String!): AuthPayload!
    createUser(input: CreateUserInput!): User!
  }
`;

// Who may do what. One table, so the access model can be read in one place.
//   admin:    everything
//   reviewer: findings (and, from step 9, their assigned reviews)
//   auditor:  read-only view of findings, runs and the roster
const ROLES = {
  readFindings: ["admin", "reviewer", "auditor"],
  readRuns: ["admin", "auditor"],
  readRoster: ["admin", "auditor"],
  manageUsers: ["admin"],
} satisfies Record<string, UserRole[]>;

const iso = (d: Date | null) => (d ? d.toISOString() : null);

type FindingRow = typeof findings.$inferSelect;
const toFinding = (f: FindingRow) => ({
  ...f,
  id: String(f.id),
  details: JSON.stringify(f.details),
  firstSeenAt: iso(f.firstSeenAt),
  lastSeenAt: iso(f.lastSeenAt),
  resolvedAt: iso(f.resolvedAt),
});

const toUser = (u: typeof users.$inferSelect) => ({ id: String(u.id), email: u.email, name: u.name, role: u.role });

// IDs arrive as strings; anything that is not a positive integer cannot exist.
function parseId(id: string): number | null {
  const n = Number(id);
  return Number.isInteger(n) && n > 0 ? n : null;
}

const createUserInput = z.object({
  email: z.email(),
  name: z.string().trim().min(1),
  password: z.string().min(12, "password must be at least 12 characters").max(1024),
  role: z.enum(["admin", "reviewer", "auditor"]),
});

export const schema = createSchema<GraphQLContext>({
  // Each feature contributes its own types; "extend type Query" adds fields.
  typeDefs: [typeDefs, reviewTypeDefs, auditTypeDefs, explainTypeDefs],
  resolvers: [
    {
      // GraphQL enums are UPPER_CASE by convention; the database stores lower case.
      // These maps translate in both directions automatically.
      UserRole: { ADMIN: "admin", REVIEWER: "reviewer", AUDITOR: "auditor" },
      Severity: { LOW: "low", MEDIUM: "medium", HIGH: "high", CRITICAL: "critical" },
      FindingStatus: { OPEN: "open", RESOLVED: "resolved" },

      Query: {
        me: (_parent, _args, ctx) => (ctx.user ? findUser(ctx, ctx.user.id) : null),

        findings: async (
          _parent,
          args: { status?: string; rule?: DriftRule; severity?: Severity; login?: string },
          ctx,
        ) => {
          requireRole(ctx, ROLES.readFindings);
          const conditions: SQL[] = [];
          if (args.status) conditions.push(eq(findings.status, args.status));
          if (args.rule) conditions.push(eq(findings.rule, args.rule));
          if (args.severity) conditions.push(eq(findings.severity, args.severity));
          if (args.login) conditions.push(eq(findings.login, args.login.toLowerCase()));
          const rows = await ctx.db
            .select()
            .from(findings)
            .where(and(...conditions))
            .orderBy(desc(findings.lastSeenAt), findings.id);
          return rows.map(toFinding);
        },

        finding: async (_parent, args: { id: string }, ctx) => {
          requireRole(ctx, ROLES.readFindings);
          const id = parseId(args.id);
          if (id === null) return null;
          const [row] = await ctx.db.select().from(findings).where(eq(findings.id, id));
          return row ? toFinding(row) : null;
        },

        driftRuns: async (_parent, args: { limit: number }, ctx) => {
          requireRole(ctx, ROLES.readRuns);
          const limit = Math.min(Math.max(args.limit, 1), 100); // never let a client ask for everything
          const rows = await ctx.db.select().from(driftRuns).orderBy(desc(driftRuns.id)).limit(limit);
          return rows.map((r) => ({
            ...r,
            id: String(r.id),
            startedAt: iso(r.startedAt),
            finishedAt: iso(r.finishedAt),
            summary: r.summary ? JSON.stringify(r.summary) : null,
          }));
        },

        employees: async (_parent, _args, ctx) => {
          requireRole(ctx, ROLES.readRoster);
          const rows = await ctx.db.select().from(employees).orderBy(employees.email);
          return rows.map((e) => ({ ...e, id: String(e.id) }));
        },

        users: async (_parent, _args, ctx) => {
          requireRole(ctx, ROLES.manageUsers);
          const rows = await ctx.db.select().from(users).orderBy(users.id);
          return rows.map(toUser);
        },
      },

      Mutation: {
        login: async (_parent, args: { email: string; password: string }, ctx) => {
          // Reject absurd input before it reaches the audit log (append-only, kept
          // forever) or scrypt (cost grows with input). 254 is the longest valid
          // email address; no real password is longer than 1024 characters.
          if (args.email.length > 254 || args.password.length > 1024) {
            throw new GraphQLError("Invalid email or password", { extensions: { code: "BAD_USER_INPUT" } });
          }
          // Brute-force protection: too many recent failures for this email and
          // we stop checking passwords for it until the window passes. Checked
          // before the password, so a correct guess during lockout does not work.
          if (await isLockedOut(ctx.db, args.email)) {
            await recordAudit(ctx.db, {
              actor: "anonymous",
              action: "auth.login_locked",
              entityType: "user",
              entityId: args.email.trim().toLowerCase(),
            });
            throw new GraphQLError(
              `Too many failed attempts. Try again in ${LOCKOUT_WINDOW_MS / 60_000} minutes.`,
              { extensions: { code: "TOO_MANY_ATTEMPTS", http: { status: 429 } } },
            );
          }
          const user = await authenticate(ctx.db, args.email, args.password);
          if (!user) {
            // Failed logins are recorded: repeated failures are a brute-force signal.
            await recordAudit(ctx.db, {
              actor: "anonymous",
              action: "auth.login_failed",
              entityType: "user",
              entityId: args.email.trim().toLowerCase(),
            });
            // Same message for "no such email" and "wrong password".
            throw new GraphQLError("Invalid email or password", { extensions: { code: "UNAUTHENTICATED" } });
          }
          await recordAudit(ctx.db, {
            actor: `user:${user.id}`,
            action: "auth.login_succeeded",
            entityType: "user",
            entityId: String(user.id),
          });
          return { token: await signToken(user.id, ctx.jwtSecret), user: toUser(user) };
        },

        createUser: async (_parent, args: { input: unknown }, ctx) => {
          const admin = requireRole(ctx, ROLES.manageUsers);
          const parsed = createUserInput.safeParse(args.input);
          if (!parsed.success) {
            throw new GraphQLError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "), {
              extensions: { code: "BAD_USER_INPUT" },
            });
          }
          const [existing] = await ctx.db
            .select({ id: users.id })
            .from(users)
            .where(eq(users.email, parsed.data.email.toLowerCase()));
          if (existing) {
            throw new GraphQLError("A user with this email already exists", { extensions: { code: "BAD_USER_INPUT" } });
          }
          return toUser(await createUser(ctx.db, parsed.data, `user:${admin.id}`));
        },
      },
    },
    reviewResolvers,
    auditResolvers,
    explainResolvers,
  ],
});

async function findUser(ctx: GraphQLContext, id: number) {
  const [row] = await ctx.db.select().from(users).where(eq(users.id, id));
  return row ? toUser(row) : null;
}
