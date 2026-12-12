-- The leading expiry column also supports bounded cleanup by the existing worker.
CREATE TABLE "RateLimitBucket" (
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "key" TEXT NOT NULL,
  "count" INTEGER NOT NULL CHECK ("count" > 0),
  CONSTRAINT "RateLimitBucket_pkey" PRIMARY KEY ("expiresAt", "key")
);
