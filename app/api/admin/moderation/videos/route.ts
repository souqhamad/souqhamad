import { after } from 'next/server';
import { z } from 'zod';
import { cleanupListingVideos, listingVideoEnabled, listingVideoReviewSource, listListingVideoReviews, reviewListingVideo } from '@/agent/marketplace/listing-video';
import { listingVideoResponse, listingVideoRoute } from '@/lib/api/listing-video-route';
import { enforceApiRateLimit } from '@/lib/api/rate-limit';
import { rejectOversizedRequest } from '@/lib/api/request-size';
import { hasVerifiedModeratorAccess } from '@/lib/auth/authorization';
import { getAuthSession } from '@/lib/auth/session';
import { withStaffMutationProtection } from '@/lib/auth/staff-mutation';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
const mutation = z.object({ id: z.uuid(), action: z.enum(['approve', 'reject']) });

export async function GET(request: Request) {
  const session = getAuthSession(request);
  if (!session) return listingVideoResponse({ error: 'auth_required' }, 401);
  if (!await hasVerifiedModeratorAccess(session)) return listingVideoResponse({ error: 'admin_required' }, 403);
  if (!listingVideoEnabled()) return listingVideoResponse({ available: false });
  const limited = await enforceApiRateLimit(request, {
    namespace: 'moderation_video_read', actorId: session.user.id, maxRequests: 60, windowMs: 60_000,
  });
  if (limited) return limited;
  const id = new URL(request.url).searchParams.get('id');
  if (id !== null && !z.uuid().safeParse(id).success) return listingVideoResponse({ error: 'invalid_request' }, 400);
  return listingVideoRoute(async () => {
    if (id === null) return { available: true, videos: await listListingVideoReviews() };
    const bytes = await listingVideoReviewSource(id);
    return new Response(new Uint8Array(bytes), { headers: {
      'Content-Type': 'video/mp4', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    } });
  });
}

export const POST = withStaffMutationProtection(async (request: Request) => {
  const session = getAuthSession(request);
  if (!session) return listingVideoResponse({ error: 'auth_required' }, 401);
  if (!await hasVerifiedModeratorAccess(session)) return listingVideoResponse({ error: 'admin_required' }, 403);
  if (!listingVideoEnabled()) return listingVideoResponse({ error: 'listing_video_unavailable' }, 503);
  const limited = await enforceApiRateLimit(request, {
    namespace: 'moderation_video_write', actorId: session.user.id, maxRequests: 24, windowMs: 60_000,
  });
  if (limited) return limited;
  const oversized = await rejectOversizedRequest(request, 1024);
  if (oversized) return oversized;
  const parsed = mutation.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return listingVideoResponse({ error: 'invalid_request' }, 400);
  return listingVideoRoute(async () => {
    const listingId = await reviewListingVideo(parsed.data.id, session, parsed.data.action === 'approve');
    after(async () => { await cleanupListingVideos(listingId); });
    return { ok: true };
  });
});
