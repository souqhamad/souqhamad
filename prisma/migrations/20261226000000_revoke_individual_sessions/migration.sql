CREATE TABLE "RevokedSession" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "RevokedSession_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "RevokedSession_userId_fkey" FOREIGN KEY ("userId")
        REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "RevokedSession_userId_idx" ON "RevokedSession"("userId");
CREATE INDEX "RevokedSession_expiresAt_idx" ON "RevokedSession"("expiresAt");
