import { phoneDenial } from '@/lib/auth/phone-verification';
import { listingPriceModeSchema, listingPriceSchema, marketplaceAmountSchema, validListingPriceMode } from '@/lib/marketplace/amounts';
import { z } from 'zod';

import {
  createListingSubmission,
  createManualListingDraft,
  listPublicMarketplaceListings,
} from '@/agent/marketplace/repository';
import {
  getMaxListingsPerSeller,
  isListingLimitReachedError,
} from '@/agent/marketplace/listing-limits';
import { getMaxListingImagesPerListing } from '@/agent/marketplace/listing-image-limits';
import { reserveIdempotencyKey } from '@/lib/api/idempotency';
import { listingCreationErrorResponse } from '@/lib/api/listing-creation-error';
import { observeRejection } from '@/lib/api/rejection-log';
import { noStoreHeaders } from '@/lib/api/no-store';
import { enforceApiRateLimit } from '@/lib/api/rate-limit';
import { rejectOversizedRequest } from '@/lib/api/request-size';
import { getAuthSession } from '@/lib/auth/session';
import { parsePaginationFromRequest, publicMarketplacePaginationOptions } from '@/lib/pagination';
import { marketplaceCategoryIds } from '@/lib/marketplace/categories';
import { getMarketplaceCategoryOption, InvalidMarketplaceCategoryOptionError } from '@/lib/marketplace/category-options';
import { getMarketplaceCarModel } from '@/lib/marketplace/car-models';
import { hasLegacyManualRequestHeaders } from '@/lib/marketplace/legacy-manual-request';
import { sortPreferenceSchema } from '@/agent/marketplace/structured-search-intent';

export const dynamic = 'force-dynamic';

const maxCreateListingRequestBytes = 64 * 1024;
const parseFilterNumber = (value: unknown) =>
  typeof value === 'string' && /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()) ? Number(value) : value;
const publicSearchSchema = z.object({
  query: z.string().trim().max(300).optional(),
  city: z.string().trim().max(80).optional(),
  category: z.enum(marketplaceCategoryIds).optional(),
  categoryOption: z.string().trim().min(1).max(80).optional(),
  carModel: z.string().trim().min(1).max(80).optional(),
  categories: z.array(z.enum(marketplaceCategoryIds)).max(marketplaceCategoryIds.length).optional(),
  minPrice: z.preprocess(parseFilterNumber, z.number().nonnegative()).optional(),
  maxPrice: z.preprocess(parseFilterNumber, z.number().nonnegative()).optional(),
  yearMin: z.preprocess(parseFilterNumber, z.number().int().min(1900).max(2099)).optional(),
  yearMax: z.preprocess(parseFilterNumber, z.number().int().min(1900).max(2099)).optional(),
  mileageMin: z.preprocess(parseFilterNumber, z.number().int().nonnegative()).optional(),
  mileageMax: z.preprocess(parseFilterNumber, z.number().int().nonnegative()).optional(),
  condition: z.enum(['new', 'used', 'like_new', 'damaged']).optional(),
  sort: sortPreferenceSchema.optional(),
}).refine(value => !value.categoryOption || Boolean(value.category && getMarketplaceCategoryOption(value.category, value.categoryOption)), { message: 'invalid_category_option' })
  .refine(value => !value.carModel || Boolean(value.category === 'cars' && value.categoryOption && getMarketplaceCarModel(value.categoryOption, value.carModel)), { message: 'invalid_car_model' })
  .refine(value => [[value.minPrice, value.maxPrice], [value.yearMin, value.yearMax], [value.mileageMin, value.mileageMax]]
    .every(([min, max]) => min === undefined || max === undefined || min <= max), { message: 'invalid_filter_range' });
const listingFields = z.object({
  category: z.enum(marketplaceCategoryIds),
  title: z.string().trim().min(2).max(140),
  description: z.string().trim().min(2).max(4000),
  price: listingPriceSchema,
  priceMode: listingPriceModeSchema,
  city: z.string().trim().min(2).max(80),
  condition: z.enum(['new', 'used', 'like_new', 'damaged']).optional(),
  attributes: z.record(z.string(), z.unknown()).optional(),
});
const imageCountSchema = z.number().int().nonnegative();
const createListingSchema = z.discriminatedUnion('action', [
  z.strictObject({
    ...listingFields.shape,
    price: z.union([marketplaceAmountSchema, z.literal('bid')]),
    action: z.literal('publish'),
    imageCount: imageCountSchema,
  }),
  z.strictObject({
    ...listingFields.partial().shape,
    action: z.literal('save_draft'),
    imageCount: imageCountSchema.default(0),
  }),
]).refine(validListingPriceMode, { path: ['price'], message: 'negotiable_price_requires_amount' });
const legacyCreateListingSchema = z.strictObject(listingFields.omit({ priceMode: true }).partial().shape)
  .transform(fields => ({ ...fields, action: 'save_draft' as const, imageCount: 0 }));

export async function GET(request: Request) {
  const url = new URL(request.url);
  const query = url.searchParams.get('q') ?? undefined;
  const cityParam = url.searchParams.get('city')?.trim();
  const city = cityParam && cityParam !== 'all' ? cityParam : undefined;
  const parsedSearch = publicSearchSchema.safeParse({
    query, city,
    categories: url.searchParams.has('categories') ? url.searchParams.get('categories')!.split(',') : undefined,
    ...Object.fromEntries(['category', 'categoryOption', 'carModel', 'minPrice', 'maxPrice', 'yearMin', 'yearMax', 'mileageMin', 'mileageMax', 'condition', 'sort']
      .filter(key => url.searchParams.has(key)).map(key => [key, url.searchParams.get(key)])),
  });
  if (!parsedSearch.success) return Response.json({ error: 'invalid_search_filters' }, { status: 400, headers: noStoreHeaders });
  const pagination = parsePaginationFromRequest(request, {
    ...publicMarketplacePaginationOptions,
    defaultLimit: 24,
    maxLimit: 48,
  });

  const rateLimitResponse = await enforceApiRateLimit(request, {
    namespace: 'search',
    maxRequests: 60,
    windowMs: 60_000,
  });

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  const listings = await listPublicMarketplaceListings({
    ...parsedSearch.data,
    page: pagination.page,
    limit: pagination.limit,
    take: pagination.limit + 1,
  });
  const hasMore = listings.length > pagination.limit;
  const payload = {
    listings: listings.slice(0, pagination.limit),
    pagination: {
      page: pagination.page,
      limit: pagination.limit,
      hasMore,
      nextPage: hasMore ? pagination.page + 1 : null,
    },
  };

  return Response.json(payload, {
    headers: noStoreHeaders,
  });
}

export async function POST(request: Request) {
  return observeRejection('listing_submit', await submitListing(request));
}

async function submitListing(request: Request) {
  const session = getAuthSession(request);

  if (!session) {
    return Response.json(
      {
        error: 'auth_required',
        message: 'Sign-in is required to submit a listing.',
      },
      { status: 401 },
    );
  }
  const denial = await phoneDenial(session.user);
  if (denial) return denial;

  const rateLimitResponse = await enforceApiRateLimit(request, {
    namespace: 'listing_create',
    actorId: session.user.id,
    maxRequests: 12,
    windowMs: 60_000,
  });

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  const oversizedRequestResponse = await rejectOversizedRequest(
    request,
    maxCreateListingRequestBytes,
  );

  if (oversizedRequestResponse) {
    return oversizedRequestResponse;
  }

  let payload: unknown;

  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: 'invalid_json' }, { status: 400 });
  }

  const legacy = payload !== null && typeof payload === 'object' &&
    !Object.hasOwn(payload, 'action') && hasLegacyManualRequestHeaders(request, session.user.id);
  const parsed = legacy ? legacyCreateListingSchema.safeParse(payload) : createListingSchema.safeParse(payload);

  if (!parsed.success) {
    return Response.json(
      { error: 'invalid_request', details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { action, imageCount, ...fields } = parsed.data;
  if (!legacy && action === 'save_draft' && !imageCount && fields.price === undefined &&
    !fields.title && !fields.description && !fields.category && !fields.city) {
    return Response.json({ error: 'empty_listing_draft',
      message: 'أضف بعض التفاصيل أو اختر صورة قبل حفظ المسودة.' }, { status: 400 });
  }

  const maxImages = getMaxListingImagesPerListing();
  if (imageCount > maxImages) {
    return Response.json({ error: 'listing_image_limit_reached', maxImages }, { status: 400 });
  }

  const idempotency = await reserveIdempotencyKey(request, {
    namespace: legacy ? 'listing_create' : action === 'save_draft' ? 'manual_listing_draft' : 'listing_submission',
    actorKey: session.user.id,
  });

  if (idempotency?.response) {
    return idempotency.response;
  }

  let listing: Awaited<ReturnType<typeof createListingSubmission>>;

  try {
    const listingData = parsed.data;
    listing = listingData.action === 'save_draft'
      ? await createManualListingDraft(session.user, { ...fields, category: fields.category ?? '' }, idempotency?.operationKey)
      : await createListingSubmission(session.user, listingData, imageCount, idempotency?.operationKey);
  } catch (error) {
    const creationError = listingCreationErrorResponse(error);
    if (creationError) {
      await idempotency?.abandon();
      return creationError;
    }
    if (error instanceof InvalidMarketplaceCategoryOptionError) {
      await idempotency?.abandon();
      return Response.json({ error: 'invalid_category_option', message: error.message }, { status: 400 });
    }
    if (isListingLimitReachedError(error)) {
      const maxListings = getMaxListingsPerSeller();
      const responseBody = {
        error: 'seller_listing_limit_reached',
        message: `وصل حسابك إلى الحد الأقصى (${maxListings}) من الإعلانات المحفوظة. احذف إعلانًا قديمًا قبل إضافة إعلان جديد.`,
        maxListings,
      };

      return idempotency
        ? idempotency.complete(responseBody, 409)
        : Response.json(responseBody, { status: 409 });
    }

    await idempotency?.abandon();
    throw error;
  }

  if (listing.compliance.decision === 'block') {
    const responseBody = {
      error: 'listing_blocked',
      listing,
    };

    return idempotency
      ? idempotency.complete(responseBody, 422)
      : Response.json(responseBody, { status: 422 });
  }

  const responseBody = { listing };

  return idempotency
    ? idempotency.complete(responseBody, 201)
    : Response.json(responseBody, { status: 201 });
}
