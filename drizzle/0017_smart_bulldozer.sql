ALTER TYPE "public"."NotificationType" ADD VALUE IF NOT EXISTS 'YEAR_REVIEW';--> statement-breakpoint
ALTER TABLE "entries" ADD COLUMN IF NOT EXISTS "logged_at" timestamp DEFAULT now() NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "entries_completed_at_idx" ON "entries" USING btree ("completed_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "entries_logged_at_idx" ON "entries" USING btree ("logged_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "entries_user_logged_idx" ON "entries" USING btree ("user_id","logged_at");