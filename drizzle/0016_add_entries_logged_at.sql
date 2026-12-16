ALTER TABLE "entries" ADD COLUMN IF NOT EXISTS "logged_at" timestamp;
--> statement-breakpoint
UPDATE "entries"
SET "logged_at" = CASE
    WHEN "is_watching" IS FALSE
         AND "completed_at" IS NOT NULL
         AND "completed_at" > "created_at" + INTERVAL '2 seconds'
    THEN LEAST("completed_at", NOW())
    ELSE LEAST(COALESCE("created_at", "watched_at", NOW()), NOW())
END
WHERE "logged_at" IS NULL;
--> statement-breakpoint
ALTER TABLE "entries" ALTER COLUMN "logged_at" SET DEFAULT now();
--> statement-breakpoint
ALTER TABLE "entries" ALTER COLUMN "logged_at" SET NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "entries_logged_at_idx" ON "entries" ("logged_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "entries_user_logged_idx" ON "entries" ("user_id", "logged_at");
