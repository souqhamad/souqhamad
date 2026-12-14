import { phoneDenial } from '@/lib/auth/phone-verification';
import { isNewListingPublication } from '@/agent/marketplace/listing-limits';
import { assertSellerListingPublicationAvailable, getListing, listSellerListingsPage } from '@/agent/marketplace/repository';
import { listingCreationErrorResponse } from '@/lib/api/listing-creation-error';
import { observeRejection } from '@/lib/api/rejection-log';
import { noStoreHeaders } from '@/lib/api/no-store';
import { getAuthSession } from '@/lib/auth/session';
import { parsePaginationFromRequest } from '@/lib/pagination';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const session = getAuthSession(request);

  if (!session) {
    return Response.json(
      {
        error: 'auth_required',
        message: 'Sign-in is required to view seller listings.',
      },
      { status: 401 },
    );
  }

  const { searchParams } = new URL(request.url);
  if (searchParams.get('checkPublication') === '1') {
    const listingId = searchParams.get('listingId');
    const listing = listingId ? await getListing(listingId) : null;
    if (listingId && (!listing || listing.sellerId !== session.user.id || listing.status === 'deleted')) {
      return Response.json({ error: 'listing_not_found' }, { status: 404, headers: noStoreHeaders });
    }
    try {
      if (!listing || isNewListingPublication(listing)) {
        const denial = await phoneDenial(session.user);
        if (denial) return observeRejection('publication_check', denial);
        await assertSellerListingPublicationAvailable(session.user.id);
      }
    } catch (error) {
      const creationError = listingCreationErrorResponse(error);
      if (creationError) return observeRejection('publication_check', creationError);
      throw error;
    }
    return new Response(null, { status: 204, headers: noStoreHeaders });
  }

  // Released clients check before opening the editor. Saving has its own draft limit.
  if (searchParams.get('checkCreation') === '1') {
    const denial = await phoneDenial(session.user);
    if (denial) return observeRejection('creation_check', denial);
    return new Response(null, { status: 204, headers: noStoreHeaders });
  }

  const listingsPage = await listSellerListingsPage(
    session.user.id,
    parsePaginationFromRequest(request, { defaultLimit: 24, maxLimit: 48 }),
  );

  return Response.json({
    listings: listingsPage.items,
    pagination: listingsPage.pagination,
    reviewStatuses: listingsPage.reviewStatuses,
  }, {
    headers: noStoreHeaders,
  });
}
