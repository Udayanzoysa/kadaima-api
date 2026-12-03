-- Keep legacy sessions and their attendance records intact. The application
-- reads legacy delivery details from the linked schedule until a session is edited.
ALTER TABLE "class_sessions"
    ADD COLUMN "mode" "ClassLocationType",
    ADD COLUMN "meeting_url" VARCHAR(500),
    ADD COLUMN "location" VARCHAR(500),
    ADD COLUMN "schedule_local_date" VARCHAR(10);

CREATE UNIQUE INDEX "class_sessions_schedule_id_schedule_local_date_key"
    ON "class_sessions"("schedule_id", "schedule_local_date");
