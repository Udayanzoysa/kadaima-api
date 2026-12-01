-- Add optional creator ownership columns on courses and modules so teachers
-- only view/manage records they created while admins can see all records.
ALTER TABLE "courses" ADD COLUMN IF NOT EXISTS "created_by" UUID;
ALTER TABLE "modules" ADD COLUMN IF NOT EXISTS "created_by" UUID;

CREATE INDEX IF NOT EXISTS "courses_created_by_idx" ON "courses"("created_by");
CREATE INDEX IF NOT EXISTS "modules_created_by_idx" ON "modules"("created_by");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'courses_created_by_fkey'
  ) THEN
    ALTER TABLE "courses"
      ADD CONSTRAINT "courses_created_by_fkey"
      FOREIGN KEY ("created_by") REFERENCES "User"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'modules_created_by_fkey'
  ) THEN
    ALTER TABLE "modules"
      ADD CONSTRAINT "modules_created_by_fkey"
      FOREIGN KEY ("created_by") REFERENCES "User"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
