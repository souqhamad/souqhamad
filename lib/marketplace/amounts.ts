import { z } from 'zod';

// Listing prices and sale values are in Saudi riyals (SAR) and use PostgreSQL
// numeric(12, 2). Reject amounts outside that range before persistence.
export const maxMarketplaceAmount = 9_999_999_999.99;
export const marketplaceAmountSchema = z.number().nonnegative().max(maxMarketplaceAmount);
export const listingPriceSchema = z.union([marketplaceAmountSchema, z.enum(['bid', 'negotiable'])]);
export const listingPriceModeSchema = z.literal('negotiable').optional();

export function validListingPriceMode(fields: { price?: number | string | null; priceMode?: 'negotiable' }) {
  return fields.priceMode !== 'negotiable' || typeof fields.price === 'number';
}

export function readListingPrice(price: unknown, priceMode?: string | null) {
  if (priceMode === 'bid') return 'bid';
  if (price && typeof price === 'object' && 'toNumber' in price) {
    return (price as { toNumber: () => number }).toNumber();
  }
  if (typeof price === 'number') return price;
  return priceMode === 'negotiable' ? 'negotiable' : undefined;
}
