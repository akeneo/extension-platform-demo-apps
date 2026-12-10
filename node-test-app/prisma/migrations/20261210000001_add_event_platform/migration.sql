-- Akeneo Event Platform: subscription state, its journal, replays and the
-- events received on the webhook.

CREATE TABLE "subscription" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "subscriber_id" TEXT,
    "subscription_id" TEXT,
    "status" TEXT,
    "events" JSONB,
    "destination_url" TEXT,
    "secret_primary" TEXT,
    "secret_secondary" TEXT,
    "last_checked_at" TIMESTAMP(3),
    "notification_secret" TEXT,
    "notification_url" TEXT,
    "suspended_at" TIMESTAMP(3),
    "suspension_source" TEXT,
    "suspension_reason" TEXT,
    "resume_attempts" INTEGER NOT NULL DEFAULT 0,
    "next_resume_at" TIMESTAMP(3),
    "last_resumed_at" TIMESTAMP(3),
    "replay_pending" BOOLEAN NOT NULL DEFAULT false,
    "next_replay_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "subscription_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "subscription_activity" (
    "id" SERIAL NOT NULL,
    "type" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "level" TEXT NOT NULL DEFAULT 'info',
    "message" TEXT NOT NULL,
    "details" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subscription_activity_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "subscription_activity_created_at_idx" ON "subscription_activity"("created_at");

CREATE TABLE "subscription_replay" (
    "id" SERIAL NOT NULL,
    "replay_id" TEXT NOT NULL,
    "subscription_id" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "expected_count" INTEGER,
    "requested_at" TIMESTAMP(3),
    "selection_cutoff" TIMESTAMP(3),
    "last_progress_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "claimed_count" INTEGER NOT NULL DEFAULT 0,
    "delivered_count" INTEGER NOT NULL DEFAULT 0,
    "retry_count" INTEGER NOT NULL DEFAULT 0,
    "expired_count" INTEGER NOT NULL DEFAULT 0,
    "terminal_reason" TEXT,
    "last_checked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subscription_replay_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "subscription_replay_replay_id_key" ON "subscription_replay"("replay_id");

CREATE TABLE "event_log" (
    "id" SERIAL NOT NULL,
    "event_id" TEXT,
    "event_type" TEXT,
    "event_time" TIMESTAMP(3),
    "subject" TEXT,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "reason" TEXT,
    "sync_attempt_id" INTEGER,
    "replayed" BOOLEAN NOT NULL DEFAULT false,
    "replayed_at" TIMESTAMP(3),
    "payload" JSONB,
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "event_log_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "event_log_event_id_idx" ON "event_log"("event_id");
CREATE INDEX "event_log_received_at_idx" ON "event_log"("received_at");
