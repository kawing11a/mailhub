CREATE TYPE "GmailBodySync" AS ENUM ('HISTORICAL', 'NEW');

ALTER TABLE "emails" ADD COLUMN "gmail_body_sync" "GmailBodySync";

CREATE INDEX "emails_account_id_gmail_body_sync_id_idx"
ON "emails" ("account_id", "gmail_body_sync", "id");
