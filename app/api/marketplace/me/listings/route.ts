import { assertSellerListingCreationAvailable, listSellerListingsPage } from '@/agent/marketplace/repository';
import { listingCreationErrorResponse } from '@/lib/api/listing-creation-error';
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

  if (new URL(request.url).searchParams.get('checkCreation') === '1') {
    try {
      await assertSellerListingCreationAvailable(session.user.id);
    } catch (error) {
      const creationError = listingCreationErrorResponse(error);
      if (creationError) return creationError;
      throw error;
    }
    return new Response(null, { status: 204, headers: noStoreHeaders });
  }

  const listingsPage = await listSellerListingsPage(
    session.user.id,
    parsePaginationFromRequest(request, { defaultLimit: 24, maxLimit: 48 }),
  );

  return Response.json({
    listings: listingsPage.items,
    pagination: listingsPage.pagination,
  }, {
    headers: noStoreHeaders,
  });
}
