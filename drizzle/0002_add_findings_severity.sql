-- Expand step of an expand/contract change. Safe while the previous app
-- version is still running:
--  * A constant DEFAULT makes this a metadata-only change on Postgres 11+:
--    no table rewrite, existing rows read as 'medium' immediately.
--  * NOT NULL is safe because of the default: old code that does not know
--    the column keeps inserting rows, and they get 'medium'.
ALTER TABLE "findings" ADD COLUMN "severity" text DEFAULT 'medium' NOT NULL;--> statement-breakpoint
-- NOT VALID: enforce the rule for new writes now, but skip scanning existing
-- rows while holding the table lock. Existing rows are checked in 0003.
ALTER TABLE "findings" ADD CONSTRAINT "findings_severity_check" CHECK ("findings"."severity" in ('low', 'medium', 'high', 'critical')) NOT VALID;
