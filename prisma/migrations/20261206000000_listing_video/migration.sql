CREATE TYPE "ListingVideoStatus" AS ENUM ('uploading', 'pending', 'approved', 'rejected', 'retired');

CREATE TABLE "ListingVideo" (
    "id" UUID NOT NULL,
    "listingId" TEXT,
    "publicKey" UUID NOT NULL,
    "status" "ListingVideoStatus" NOT NULL DEFAULT 'uploading',
    "sizeBytes" INTEGER NOT NULL,
    "durationMs" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "cleanedAt" TIMESTAMP(3),
    CONSTRAINT "ListingVideo_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ListingVideo_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "Listing"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ListingVideo_publicKey_key" ON "ListingVideo"("publicKey");
CREATE INDEX "ListingVideo_listingId_status_idx" ON "ListingVideo"("listingId", "status");
CREATE INDEX "ListingVideo_status_createdAt_idx" ON "ListingVideo"("status", "createdAt");
CREATE UNIQUE INDEX "ListingVideo_one_approved" ON "ListingVideo"("listingId") WHERE "status" = 'approved';
CREATE UNIQUE INDEX "ListingVideo_one_in_review" ON "ListingVideo"("listingId") WHERE "status" IN ('uploading', 'pending');
