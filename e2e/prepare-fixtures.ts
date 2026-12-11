import { createHistoricalListingForTests as createListingDraft, publishListing } from '@/agent/marketplace/store';
import { createListingId } from '@/lib/marketplace/listing-id';

if (!process.env.SMARTSTORE_DATA_DIR || process.env.SMARTSTORE_MARKETPLACE_STORE !== 'file') {
  throw new Error('E2E fixtures require an explicitly isolated file store.');
}

for (const project of ['desktop-chromium', 'mobile-chromium-layout']) {
  createListingDraft({ id: `e2e-private-draft-${project}`, sellerId: 'e2e-report-seller', category: 'other', title: 'Private draft fixture', description: 'Unpublished fixture, never public' });
  const galleryListingId = `e2e-admin-gallery-${project}`;
  createListingDraft({
    id: galleryListingId, sellerId: 'google:123456789012345678901', category: 'other', title: 'إعلان اختبار المعرض',
    images: [1, 2].map(index => {
      const url = `${process.env.NEXT_PUBLIC_APP_URL}/hamad-market-logo.webp?gallery=${index}`;
      return {
        id: `${galleryListingId}-${index}`, listingId: galleryListingId,
        originalUrl: url, displayUrl: url, thumbnailUrl: url,
        isPrimary: index === 1, qualityScore: 100, status: 'approved', enhancements: [],
      };
    }),
  });
  const listing = createListingDraft({
    id: `e2e-report-${project}`,
    sellerId: 'e2e-report-seller',
    category: 'other',
    title: 'Desk',
    description: 'Solid desk',
    city: 'الرياض',
    price: 100,
    images: process.env.SMARTSTORE_LOAD_FIXTURES === '1' ? [{
      id: `e2e-load-image-${project}`, listingId: `e2e-report-${project}`,
      originalUrl: `${process.env.NEXT_PUBLIC_APP_URL}/hamad-market-logo.webp`,
      displayUrl: `${process.env.NEXT_PUBLIC_APP_URL}/hamad-market-logo.webp`,
      thumbnailUrl: `${process.env.NEXT_PUBLIC_APP_URL}/hamad-market-logo.webp`,
      isPrimary: true, qualityScore: 100, status: 'approved', enhancements: [],
    }] : [],
  });
  // This synthetic fixture has an explicit policy outcome; no live provider is used.
  listing.compliance = {
    decision: 'allow', reasons: [], jurisdiction: 'SA', shariaSensitive: false,
    checkStatus: 'completed',
  };
  publishListing(listing.id);

  for (const id of [createListingId('e2e-reference-seller', project), `chat-draft-e2e-reference-${project}`]) {
    const reference = createListingDraft({
      id, sellerId: 'e2e-reference-seller', category: 'furniture', title: 'Reference desk',
      description: 'Search fixture without the ID in its title', city: 'الرياض', price: 150,
    });
    reference.compliance = { ...listing.compliance };
    publishListing(reference.id);
  }

  for (const descriptionOnly of [false, true]) {
    const searchFixture = createListingDraft({
      id: `e2e-${descriptionOnly ? 'description' : 'title'}-search-${project}`,
      sellerId: 'e2e-title-search-seller', category: 'other', price: 100, city: 'الرياض',
      title: `${descriptionOnly ? 'DescriptionControl' : 'TitleSearch'}-${project}`,
      description: `${descriptionOnly ? 'TitleSearch' : 'DescriptionOnly'}-${project}`,
    });
    searchFixture.compliance = { ...listing.compliance };
    publishListing(searchFixture.id);
  }
}
