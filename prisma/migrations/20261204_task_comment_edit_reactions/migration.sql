ALTER TABLE "tenant"."task_comments"
ADD COLUMN IF NOT EXISTS "edited_at" TIMESTAMP(6);

CREATE TABLE IF NOT EXISTS "tenant"."task_comment_reactions" (
    "comment_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "emoji" VARCHAR(16) NOT NULL,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "task_comment_reactions_pkey" PRIMARY KEY ("comment_id", "user_id"),
    CONSTRAINT "task_comment_reactions_comment_id_fkey"
        FOREIGN KEY ("comment_id") REFERENCES "tenant"."task_comments"("id")
        ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "task_comment_reactions_comment_id_emoji_idx"
ON "tenant"."task_comment_reactions"("comment_id", "emoji");
