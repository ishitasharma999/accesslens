CREATE TABLE "drift_runs" (
	"id" serial PRIMARY KEY NOT NULL,
	"run_key" text NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"error" text,
	"summary" jsonb,
	CONSTRAINT "drift_runs_run_key_unique" UNIQUE("run_key"),
	CONSTRAINT "drift_runs_status_check" CHECK ("drift_runs"."status" in ('running', 'succeeded', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "findings" (
	"id" serial PRIMARY KEY NOT NULL,
	"rule" text NOT NULL,
	"login" text NOT NULL,
	"resource" text NOT NULL,
	"details" jsonb NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "findings_rule_login_resource_unique" UNIQUE("rule","login","resource"),
	CONSTRAINT "findings_status_check" CHECK ("findings"."status" in ('open', 'resolved')),
	CONSTRAINT "findings_rule_check" CHECK ("findings"."rule" in ('ORPHANED_ACCOUNT', 'UNMAPPED_ACCOUNT', 'PRIVILEGE_CREEP', 'STALE_ADMIN'))
);
