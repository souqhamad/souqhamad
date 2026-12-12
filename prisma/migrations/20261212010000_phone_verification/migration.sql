-- Expand only. Legacy contact fields provide no evidence of ownership.
ALTER TABLE "User" ADD COLUMN "phoneVerifiedAt" TIMESTAMP(3),
  ADD COLUMN "verifiedPhoneHash" TEXT, ADD COLUMN "closedBy" TEXT, ADD COLUMN "archiveUntil" TIMESTAMP(3);
CREATE UNIQUE INDEX "User_verifiedPhoneHash_key" ON "User"("verifiedPhoneHash");

CREATE TABLE "PhoneChallenge" (
  "id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "sessionHash" TEXT NOT NULL, "phoneHash" TEXT NOT NULL, "sealedPhone" TEXT NOT NULL,
  "priorHash" TEXT, "state" TEXT NOT NULL, "failures" INTEGER NOT NULL DEFAULT 0,
  "expiresAt" TIMESTAMP(3) NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "PhoneChallenge_userId_key" ON "PhoneChallenge"("userId");
CREATE UNIQUE INDEX "PhoneChallenge_phoneHash_key" ON "PhoneChallenge"("phoneHash");
CREATE INDEX "PhoneChallenge_expiresAt_idx" ON "PhoneChallenge"("expiresAt");
CREATE TABLE "PhoneVerification" (
  "id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "sealedPhone" TEXT NOT NULL, "maskedPhone" TEXT NOT NULL,
  "verifiedAt" TIMESTAMP(3) NOT NULL, "retireAt" TIMESTAMP(3)
);
CREATE INDEX "PhoneVerification_userId_verifiedAt_idx" ON "PhoneVerification"("userId","verifiedAt");
CREATE INDEX "PhoneVerification_retireAt_idx" ON "PhoneVerification"("retireAt");
