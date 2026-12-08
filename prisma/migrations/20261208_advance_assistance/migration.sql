CREATE TABLE "tenant"."payment_advance_followups" (
  "payment_id" UUID NOT NULL PRIMARY KEY,
  "intent" VARCHAR(20) NOT NULL DEFAULT 'AVAILABLE',
  "note" VARCHAR(500),
  "review_date" DATE,
  "eligible_since" TIMESTAMP(6),
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_by" UUID,
  CONSTRAINT "advance_followup_intent_check" CHECK ("intent" IN ('AVAILABLE','RESERVED','REVIEW')),
  CONSTRAINT "advance_followup_reservation_check" CHECK ("intent" <> 'RESERVED' OR ("review_date" IS NOT NULL AND "note" IS NOT NULL AND length(trim("note")) > 0)),
  CONSTRAINT "advance_followup_review_check" CHECK ("intent" <> 'REVIEW' OR ("note" IS NOT NULL AND length(trim("note")) > 0)),
  CONSTRAINT "payment_advance_followups_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "tenant"."payments"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "payment_advance_followups_intent_review_date_idx"
  ON "tenant"."payment_advance_followups"("intent","review_date");

CREATE TABLE "tenant"."treasury_advance_settings" (
  "settings_key" VARCHAR(20) NOT NULL PRIMARY KEY DEFAULT 'default',
  "reminders_enabled" BOOLEAN NOT NULL DEFAULT true,
  "reminder_days" INTEGER NOT NULL DEFAULT 7 CHECK ("reminder_days" BETWEEN 1 AND 365),
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_by" UUID
);
INSERT INTO "tenant"."treasury_advance_settings"("settings_key") VALUES ('default');

-- Una sola notificacion por anticipo y destinatario, tambien con varias replicas.
CREATE UNIQUE INDEX "user_notifications_advance_reminder_unique"
  ON "tenant"."user_notifications"("recipient_user_id","type","target_id")
  WHERE "type" = 'ADVANCE_REMINDER';
