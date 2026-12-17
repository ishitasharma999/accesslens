CREATE TABLE "employees" (
	"id" serial PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"name" text NOT NULL,
	"role" text NOT NULL,
	"status" text NOT NULL,
	"end_date" date,
	"github_login" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "employees_email_unique" UNIQUE("email"),
	CONSTRAINT "employees_github_login_unique" UNIQUE("github_login"),
	CONSTRAINT "employees_status_check" CHECK ("employees"."status" in ('active', 'terminated'))
);
--> statement-breakpoint
CREATE TABLE "github_members" (
	"login" text PRIMARY KEY NOT NULL,
	"github_id" bigint NOT NULL,
	"org_role" text NOT NULL,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_members_github_id_unique" UNIQUE("github_id"),
	CONSTRAINT "github_members_org_role_check" CHECK ("github_members"."org_role" in ('admin', 'member'))
);
--> statement-breakpoint
CREATE TABLE "github_repo_permissions" (
	"repo" text NOT NULL,
	"login" text NOT NULL,
	"permission" text NOT NULL,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_repo_permissions_repo_login_pk" PRIMARY KEY("repo","login"),
	CONSTRAINT "github_repo_permissions_permission_check" CHECK ("github_repo_permissions"."permission" in ('read', 'triage', 'write', 'maintain', 'admin'))
);
--> statement-breakpoint
CREATE TABLE "github_team_memberships" (
	"team_slug" text NOT NULL,
	"login" text NOT NULL,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_team_memberships_team_slug_login_pk" PRIMARY KEY("team_slug","login")
);
