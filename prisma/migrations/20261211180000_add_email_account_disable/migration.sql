ALTER TABLE "email_accounts"
  ADD COLUMN "is_disabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "sync_generation" INTEGER NOT NULL DEFAULT 0;
