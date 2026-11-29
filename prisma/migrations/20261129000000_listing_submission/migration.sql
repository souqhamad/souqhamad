ALTER TYPE "ListingStatus" ADD VALUE IF NOT EXISTS 'submitting';
ALTER TABLE "Listing" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "Listing" ADD COLUMN "submissionImageCount" INTEGER;
