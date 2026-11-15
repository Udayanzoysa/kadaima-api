-- AlterTable
ALTER TABLE "quiz_attempts" ADD COLUMN IF NOT EXISTS "module_id" UUID;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "quiz_attempts_module_id_idx" ON "quiz_attempts"("module_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "quiz_attempts_module_id_status_submitted_at_final_score_idx" ON "quiz_attempts"("module_id", "status", "submitted_at", "final_score");

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'quiz_attempts_module_id_fkey'
  ) THEN
    ALTER TABLE "quiz_attempts"
      ADD CONSTRAINT "quiz_attempts_module_id_fkey"
      FOREIGN KEY ("module_id") REFERENCES "modules"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
