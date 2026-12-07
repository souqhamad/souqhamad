ALTER TABLE "ListingVideo" ADD COLUMN "width" INTEGER, ADD COLUMN "height" INTEGER;

CREATE UNIQUE INDEX "ListingVideo_one_uploading" ON "ListingVideo"("listingId") WHERE "status" = 'uploading';
CREATE UNIQUE INDEX "ListingVideo_one_legacy_pending" ON "ListingVideo"("listingId") WHERE "status" = 'pending';
DROP INDEX "ListingVideo_one_in_review";
