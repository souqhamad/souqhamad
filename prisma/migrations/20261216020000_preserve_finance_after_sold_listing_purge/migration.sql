-- Keep the financial sale record when an owner/admin disposes of sold ad data.
ALTER TABLE "Commission" DROP CONSTRAINT "Commission_listingId_fkey";
ALTER TABLE "Commission" ALTER COLUMN "listingId" DROP NOT NULL;
ALTER TABLE "Commission" ADD CONSTRAINT "Commission_listingId_fkey"
  FOREIGN KEY ("listingId") REFERENCES "Listing"("id") ON DELETE SET NULL ON UPDATE CASCADE;
