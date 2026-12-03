CREATE TYPE "AttendanceMarkedSource" AS ENUM ('MANUAL', 'AUTO_JOIN_LINK');

ALTER TABLE "class_sessions"
    ADD COLUMN "auto_attendance" BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN "join_early_minutes" INTEGER NOT NULL DEFAULT 15,
    ADD COLUMN "late_after_minutes" INTEGER NOT NULL DEFAULT 15,
    ADD COLUMN "replay_resource_id" UUID;

CREATE INDEX "class_sessions_replay_resource_id_idx"
    ON "class_sessions"("replay_resource_id");

ALTER TABLE "class_sessions" ADD CONSTRAINT "class_sessions_replay_resource_id_fkey"
    FOREIGN KEY ("replay_resource_id") REFERENCES "lesson_resources"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "attendance_records"
    ADD COLUMN "joined_at" TIMESTAMP(3),
    ADD COLUMN "marked_source" "AttendanceMarkedSource" NOT NULL DEFAULT 'MANUAL';
