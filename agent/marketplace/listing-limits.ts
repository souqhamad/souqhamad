export const defaultMaxListingsPerSeller = 100;

export class ListingLimitReachedError extends Error {
  readonly code = 'seller_listing_limit_reached';
  readonly maxListings: number;

  constructor(maxListings = getMaxListingsPerSeller()) {
    super(`Seller listing limit reached: ${maxListings}`);
    this.name = 'ListingLimitReachedError';
    this.maxListings = maxListings;
  }
}

export function getMaxListingsPerSeller() {
  const configuredValue = Number.parseInt(
    process.env.SMARTSTORE_MAX_LISTINGS_PER_SELLER ?? '',
    10,
  );

  if (!Number.isFinite(configuredValue) || configuredValue <= 0) {
    return defaultMaxListingsPerSeller;
  }

  return configuredValue;
}

export function hasReachedSellerListingLimit(listingCount: number) {
  return listingCount >= getMaxListingsPerSeller();
}

export function isListingLimitReachedError(
  error: unknown,
): error is ListingLimitReachedError {
  return (
    error instanceof ListingLimitReachedError ||
    (typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'seller_listing_limit_reached')
  );
}

// New publications consume the cooldown once, even if the listing is later deleted.
export const listingPublicationCooldownHours = 6;
export const listingPublicationCooldownMs = listingPublicationCooldownHours * 60 * 60 * 1_000;
export const listingPublicationWindowMessage =
  `يمكنك نشر إعلان جديد بعد مرور ${listingPublicationCooldownHours} ساعات على نشر آخر إعلان.`;

const creationMessages = {
  listing_publication_cooldown: `${listingPublicationWindowMessage} يمكنك حفظ المسودة ونشرها لاحقًا.`,
  listing_draft_limit_reached: 'لديك مسودة محفوظة. أكملها أو احذفها من «إعلاناتي» قبل حفظ مسودة جديدة.',
};

export class ListingCreationPolicyError extends Error {
  constructor(
    readonly code: keyof typeof creationMessages,
    readonly retryAt?: string,
    readonly existingDraft?: { id: string; title: string },
  ) {
    super(creationMessages[code]);
    this.name = 'ListingCreationPolicyError';
  }
}

export function assertListingPublicationAllowed(lastPublication?: Date | string | null) {
  if (!lastPublication) return;
  const retryAt = new Date(new Date(lastPublication).getTime() + listingPublicationCooldownMs);
  if (retryAt.getTime() > Date.now()) {
    throw new ListingCreationPolicyError('listing_publication_cooldown', retryAt.toISOString());
  }
}

export function isNewListingPublication(listing: {
  status: string;
  firstPublicationTracked?: boolean;
  firstPublishedAt?: Date | string | null;
}) {
  return !listing.firstPublishedAt &&
    (listing.firstPublicationTracked === true || listing.status === 'draft' || listing.status === 'submitting');
}
