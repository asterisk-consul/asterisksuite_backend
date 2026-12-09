CREATE TABLE IF NOT EXISTS "tenant"."current_account_small_balance_limits" (
  "currency_code" VARCHAR(10) NOT NULL,
  "max_remaining_percent" DECIMAL(7,4) NOT NULL,
  "max_amount" DECIMAL(15,2) NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT TRUE,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6),
  "created_by" UUID,
  "updated_by" UUID,
  CONSTRAINT "current_account_small_balance_limits_pkey" PRIMARY KEY ("currency_code"),
  CONSTRAINT "current_account_small_balance_limits_percent_check" CHECK ("max_remaining_percent" > 0 AND "max_remaining_percent" <= 100),
  CONSTRAINT "current_account_small_balance_limits_amount_check" CHECK ("max_amount" > 0)
);
