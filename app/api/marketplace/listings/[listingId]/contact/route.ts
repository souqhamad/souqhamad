import { phoneDenial, phoneGateEnabled, phoneErrorResponse } from '@/lib/auth/phone-verification';
import { readVerifiedListingPhone } from '@/agent/marketplace/repository';
import { getListing, getPublicSellerProfile } from '@/agent/marketplace/repository';
import { noStoreHeaders } from '@/lib/api/no-store';
import { enforceApiRateLimit } from '@/lib/api/rate-limit';
import { getAuthSession } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ listingId: string }> };

/** Matches the public call option on published listing details. */
export async function GET(request: Request, context: RouteContext) {
  const session = getAuthSession(request);
  if (!session && phoneGateEnabled()) return Response.json({ error: 'auth_required' }, { status: 401, headers: noStoreHeaders });
  const denial = session && await phoneDenial(session.user);
  if (denial) return denial;
  const limited = await enforceApiRateLimit(request, {
    namespace: 'listing_contact', actorId: session?.user.id, maxRequests: 60, windowMs: 60_000,
  });
  if (limited) return limited;
  const { listingId } = await context.params;
  const listing = await getListing(listingId, { publicOnly: true });
  if (!listing || listing.status !== 'published') {
    return Response.json({ error: 'listing_not_found' }, { status: 404, headers: noStoreHeaders });
  }
  if (session?.user.id === listing.sellerId) {
    return Response.json({ error: 'self_contact_blocked' }, { status: 409, headers: noStoreHeaders });
  }
  if (session && phoneGateEnabled()) {
    try {
      const phoneNumber = await readVerifiedListingPhone(session.user, listing.id, listing.sellerId);
      return Response.json({ phoneNumber }, { headers: noStoreHeaders });
    } catch (error) {
      return phoneErrorResponse(error) ?? Response.json({ error: 'contact_unavailable' }, { status: 503, headers: noStoreHeaders });
    }
  }
  const seller = await getPublicSellerProfile(listing.sellerId);
  return Response.json({ phoneNumber: seller?.phoneNumber?.trim() || null }, { headers: noStoreHeaders });
}
