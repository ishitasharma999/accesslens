CREATE TABLE "review_campaigns" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"created_by" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "review_campaigns_status_check" CHECK ("review_campaigns"."status" in ('open', 'closed'))
);
--> statement-breakpoint
CREATE TABLE "review_items" (
	"id" serial PRIMARY KEY NOT NULL,
	"campaign_id" integer NOT NULL,
	"login" text NOT NULL,
	"resource" text NOT NULL,
	"access" text NOT NULL,
	"employee_email" text,
	"employee_role" text,
	"employee_status" text,
	"reviewer_id" integer NOT NULL,
	"decision" text,
	"justification" text,
	"decided_at" timestamp with time zone,
	CONSTRAINT "review_items_campaign_login_resource_unique" UNIQUE("campaign_id","login","resource"),
	CONSTRAINT "review_items_decision_check" CHECK ("review_items"."decision" is null or "review_items"."decision" in ('approve', 'revoke')),
	CONSTRAINT "review_items_decision_complete_check" CHECK ("review_items"."decision" is null or (length(trim("review_items"."justification")) > 0 and "review_items"."decided_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "review_campaigns" ADD CONSTRAINT "review_campaigns_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_campaign_id_review_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."review_campaigns"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_reviewer_id_users_id_fk" FOREIGN KEY ("reviewer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "review_items_reviewer_idx" ON "review_items" USING btree ("reviewer_id");