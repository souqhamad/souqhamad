-- Scope the lookup to the retained proof. No plaintext, no history backfill,
-- and no phone-derived identifier on the permanent audit receipt.
ALTER TABLE "PhoneVerification" ADD COLUMN "unlinkPhoneHash" TEXT;
CREATE INDEX "PhoneVerification_unlinkPhoneHash_retireAt_idx"
  ON "PhoneVerification" ("unlinkPhoneHash", "retireAt");
