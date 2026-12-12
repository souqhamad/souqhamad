import { phoneDenial, phoneGateEnabled } from '@/lib/auth/phone-verification';
import { isNewListingPublication } from '@/agent/marketplace/listing-limits';
import { listingPriceModeSchema, listingPriceSchema, validListingPriceMode } from '@/lib/marketplace/amounts';
import { z } from 'zod';

import {
  getListing,
  listSimilarMarketplaceListings,
  setListingStatusForSeller,
  updateListingForSeller,
} from '@/agent/marketplace/repository';
import { reserveIdempotencyKey } from '@/lib/api/idempotency';
import { listingCreationErrorResponse } from '@/lib/api/listing-creation-error';
import { noStoreHeaders } from '@/lib/api/no-store';
import { enforceApiRateLimit } from '@/lib/api/rate-limit';
import { rejectOversizedRequest } from '@/lib/api/request-size';
import { getAuthSession } from '@/lib/auth/session';
import { InvalidMarketplaceCategoryOptionError } from '@/lib/marketplace/category-options';
import { isMarketplaceCategory } from '@/lib/marketplace/categories';
import { DirectImageUploadError } from '@/agent/marketplace/direct-image-upload-policy';
import { recordPublicListingView } from '@/lib/marketplace/listing-views';
import { listingVideoEnabled } from '@/agent/marketplace/listing-video';
import { hasLegacyManualRequestHeaders } from '@/lib/marketplace/legacy-manual-request';

export const dynamic = 'force-dynamic';

const maxUpdateListingRequestBytes = 64 * 1024;

const updateListingSchema = z.object({
  title: z.string().min(2).max(140).optional(),
  description: z.string().min(2).max(4000).nullable().optional(),
  price: listingPriceSchema.nullable().optional(),
  priceMode: listingPriceModeSchema,
  city: z.string().min(2).max(80).nullable().optional(),
  category: z.string().min(2).max(80).optional(),
  condition: z.enum(['new', 'used', 'like_new', 'damaged']).nullable().optional(),
  attributes: z.record(z.string(), z.unknown()).optional(),
}).refine(validListingPriceMode, { path: ['price'], message: 'negotiable_price_requires_amount' });

const actionSchema = z.object({
  action: z.enum(['publish', 'pause', 'mark_sold', 'delete', 'delete_draft']),
});

type RouteContext = {
  params: Promise<{
    listingId: string;
  }>;
};

function getActionStatus(action: z.infer<typeof actionSchema>['action']) {
  if (action === 'publish') {
    return 'published';
  }

  if (action === 'pause') {
    return 'paused';
  }

  if (action === 'mark_sold') {
    return 'sold';
  }

  return 'deleted';
}

export async function GET(request: Request, context: RouteContext) {
  const { listingId } = await context.params;
  // Image URLs can be removed immediately. A cached listing snapshot must not
  // keep advertising deleted objects or a listing that is no longer public.
  const listing = await getListing(listingId, { publicOnly: true });

  if (!listing || listing.status !== 'published') {
    return Response.json({ error: 'listing_not_found' }, { status: 404, headers: noStoreHeaders });
  }

  if (new URL(request.url).searchParams.get('view') === 'similar') {
    const limited = await enforceApiRateLimit(request, {
      namespace: 'listing_similar_read', maxRequests: 30, windowMs: 60_000,
    });
    if (limited) {
      for (const [name, value] of Object.entries(noStoreHeaders)) limited.headers.set(name, value);
      return limited;
    }
    return Response.json({ listings: await listSimilarMarketplaceListings(listing) }, { headers: noStoreHeaders });
  }

  let views = listing.views;
  const visitId = new URL(request.url).searchParams.get('visit');
  if (visitId && z.string().uuid().safeParse(visitId).success && process.env.SMARTSTORE_MARKETPLACE_STORE === 'database') {
    const limited = await enforceApiRateLimit(request, {
      namespace: 'listing_view_count', maxRequests: 120, windowMs: 60_000,
    });
    if (!limited) {
      try {
        views = await recordPublicListingView(listingId, visitId) ?? views;
      } catch (error) {
        const errorName = error instanceof Error ? error.name : 'UnknownError';
        console.warn(`[listing_view] recording_failed=${errorName}`);
      }
    }
  }

  return Response.json(
    { listing: { ...listing, views, images: listing.images.filter(image => image.status === 'approved') },
      ...(listingVideoEnabled() ? { videoEnabled: true } : {}) },
    {
      headers: noStoreHeaders,
    },
  );
}

export async function PATCH(request: Request, context: RouteContext) {
  const session = getAuthSession(request);

  if (!session) {
    return Response.json(
      {
        error: 'auth_required',
        message: 'Sign-in is required to control a listing.',
      },
      { status: 401 },
    );
  }

  const rateLimitResponse = await enforceApiRateLimit(request, {
    namespace: 'listing_update',
    actorId: session.user.id,
    maxRequests: 30,
    windowMs: 60_000,
  });

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  const oversizedRequestResponse = await rejectOversizedRequest(
    request,
    maxUpdateListingRequestBytes,
  );

  if (oversizedRequestResponse) {
    return oversizedRequestResponse;
  }

  const { listingId } = await context.params;
  let payload: unknown;

  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: 'invalid_json' }, { status: 400 });
  }

  const action = actionSchema.safeParse(payload);

  if (action.success) {
    const candidate = action.data.action === 'publish' ? await getListing(listingId) : null;
    if (candidate?.sellerId === session.user.id && isNewListingPublication(candidate)) {
      const denial = await phoneDenial(session.user);
      if (denial) return denial;
    }
    const idempotency = await reserveIdempotencyKey(request, {
      namespace: `listing_action:${action.data.action}`,
      actorKey: `${session.user.id}:${listingId}`,
    });

    if (idempotency?.response) {
      return idempotency.response;
    }

    let listing;
    try {
      if (candidate?.sellerId === session.user.id && candidate.status === 'draft' &&
        candidate.category.trim() && candidate.compliance.humanDecision !== 'block') {
        const fields = [
          ...((candidate.title?.trim().length ?? 0) >= 2 ? [] : ['title']),
          ...((candidate.description?.trim().length ?? 0) >= 2 ? [] : ['description']),
          ...((candidate.city?.trim().length ?? 0) >= 2 ? [] : ['city']),
          ...(candidate.price === undefined ||
            (candidate.price === 'negotiable' && !hasLegacyManualRequestHeaders(request, session.user.id)) ? ['price'] : []),
        ];
        if (fields.length) {
          await idempotency?.abandon();
          return Response.json({ error: 'listing_required_fields_missing', fields,
            message: 'أكمل العنوان والوصف والمدينة والسعر قبل نشر المسودة.' }, { status: 422, headers: noStoreHeaders });
        }
      }
      listing = await setListingStatusForSeller(listingId, session.user.id, getActionStatus(action.data.action),
        action.data.action === 'delete_draft' ? 'draft' : undefined, session.user);
    } catch (error) {
      await idempotency?.abandon();
      const creationError = listingCreationErrorResponse(error);
      if (creationError) return creationError;
      if (error instanceof DirectImageUploadError) {
        return Response.json({ error: error.code, message: 'انتظر اكتمال تجهيز الصور ثم انشر الإعلان.' }, { status: error.status, headers: noStoreHeaders });
      }
      throw error;
    }

    if (!listing) {
      const responseBody = { error: 'listing_not_found' };

      return idempotency
        ? idempotency.complete(responseBody, 404)
        : Response.json(responseBody, { status: 404 });
    }

    if (action.data.action === 'publish' && listing.status !== 'published' && !listing.category.trim() &&
        listing.compliance.humanDecision !== 'block' && listing.status !== 'deleted' && listing.status !== 'rejected') {
      await idempotency?.abandon();
      return Response.json({
        error: 'listing_required_fields_missing',
        fields: ['category'],
        message: 'اختر تصنيف الإعلان قبل النشر.',
      }, { status: 422, headers: noStoreHeaders });
    }

    if (action.data.action === 'publish' && listing.status !== 'published') {
      const responseBody = {
        error: 'listing_publish_blocked',
        message:
          listing.status === 'pending'
            ? 'الإعلان يحتاج إلى مراجعة محتواه وفق سياسة السوق قبل النشر.'
            : 'لا يمكن نشر الإعلان لأنه لا يطابق سياسة السوق.',
        listing,
      };

      return idempotency
        ? idempotency.complete(responseBody, 422)
        : Response.json(responseBody, { status: 422 });
    }

    const responseBody = { listing };

    return idempotency
      ? idempotency.complete(responseBody)
      : Response.json(responseBody);
  }

  const updates = updateListingSchema.safeParse(payload);

  if (!updates.success) {
    return Response.json(
      { error: 'invalid_request', details: updates.error.flatten() },
      { status: 400 },
    );
  }

  if (updates.data.category && !isMarketplaceCategory(updates.data.category)) {
    const existing = await getListing(listingId);
    if (!existing || existing.sellerId !== session.user.id) return Response.json({ error: 'listing_not_found' }, { status: 404 });
    if (updates.data.category !== existing.category) return Response.json({ error: 'invalid_category', message: 'اختر تصنيفًا من القائمة.' }, { status: 400 });
  }

  if (phoneGateEnabled()) {
    const candidate = await getListing(listingId);
    if (candidate?.sellerId === session.user.id && candidate.status === 'draft') {
      const denial = await phoneDenial(session.user);
      if (denial) return denial;
    }
  }
  const idempotency = await reserveIdempotencyKey(request, {
    namespace: 'listing_update',
    actorKey: `${session.user.id}:${listingId}`,
  });

  if (idempotency?.response) {
    return idempotency.response;
  }

  const listing = await updateListingForSeller(
    listingId,
    session.user.id,
    updates.data,
    session.user,
  ).catch(async (error: unknown) => {
    await idempotency?.abandon();
    const creationError = listingCreationErrorResponse(error);
    if (creationError) return creationError;
    if (error instanceof InvalidMarketplaceCategoryOptionError) return error;
    throw error;
  });

  if (listing instanceof Response) return listing;
  if (listing instanceof InvalidMarketplaceCategoryOptionError) {
    return Response.json({ error: 'invalid_category_option', message: listing.message }, { status: 400 });
  }

  if (!listing) {
    const responseBody = { error: 'listing_not_found' };

    return idempotency
      ? idempotency.complete(responseBody, 404)
      : Response.json(responseBody, { status: 404 });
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
    ? idempotency.complete(responseBody)
    : Response.json(responseBody);
}
