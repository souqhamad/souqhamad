import { after } from 'next/server';
import { z } from 'zod';
import { withEvidenceProtection } from '@/agent/marketplace/evidence';
import { processImageObjectCleanup } from '@/agent/marketplace/image-object-cleanup';
import { cleanupListingVideos, getPublishedListingVideo } from '@/agent/marketplace/listing-video';
import { removeListingMediaForStaff } from '@/agent/marketplace/repository';
import { listingVideoResponse } from '@/lib/api/listing-video-route';
import { enforceApiRateLimit } from '@/lib/api/rate-limit';
import { rejectOversizedRequest } from '@/lib/api/request-size';
import { hasVerifiedModeratorAccess } from '@/lib/auth/authorization';
import { getAuthSession } from '@/lib/auth/session';
import { assertStaffMutationAccess, withStaffMutationProtection } from '@/lib/auth/staff-mutation';

const mediaDeletion = z.object({
  requestId: z.uuid(),
  reason: z.string().trim().min(3).max(300),
  imageIds: z.array(z.string().trim().min(1).max(128)).max(8).default([]),
  videoId: z.uuid().optional(),
}).strict().refine(value => value.imageIds.length > 0 || !!value.videoId);

type Context = { params: Promise<{ listingId: string }> };

// Keep staff preview on the same origin allowed by the site's media CSP.
export async function GET(request: Request, context: Context) {
  const session = getAuthSession(request);
  if (!session) return listingVideoResponse({ error: 'auth_required' }, 401);
  if (!await hasVerifiedModeratorAccess(session)) return listingVideoResponse({ error: 'admin_required' }, 403);
  const limited = await enforceApiRateLimit(request, {
    namespace: 'moderation_listing_video_preview', actorId: session.user.id, maxRequests: 120, windowMs: 60_000,
  });
  if (limited) return limited;
  const { listingId } = await context.params;
  const id = new URL(request.url).searchParams.get('video');
  const video = await getPublishedListingVideo(listingId);
  if (!video || video.id !== id) return listingVideoResponse({ error: 'listing_video_not_found' }, 404);
  const range = request.headers.get('range');
  if (range && !/^bytes=(?:\d{1,10}-\d{0,10}|-\d{1,10})$/.test(range))
    return listingVideoResponse({ error: 'invalid_range' }, 416);

  const response = await fetch(video.url, {
    headers: range ? { Range: range } : undefined, redirect: 'error', cache: 'no-store',
    signal: AbortSignal.timeout(12_000),
  }).catch(() => null);
  if (!response || ![200, 206, 416].includes(response.status)) {
    await response?.body?.cancel().catch(() => undefined);
    return listingVideoResponse({ error: 'listing_video_storage_failed' }, 502);
  }
  const headers = new Headers({
    'Content-Type': 'video/mp4',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  for (const key of ['accept-ranges', 'content-length', 'content-range']) {
    const value = response.headers.get(key);
    if (value) headers.set(key, value);
  }
  return new Response(response.body, { status: response.status, headers });
}

export const POST = withStaffMutationProtection(withEvidenceProtection(async (request: Request, context: Context) => {
  const session = getAuthSession(request);
  if (!session) return listingVideoResponse({ error: 'auth_required' }, 401);
  if (!await hasVerifiedModeratorAccess(session)) return listingVideoResponse({ error: 'admin_required' }, 403);
  const limited = await enforceApiRateLimit(request, {
    namespace: 'moderation_listing_media', actorId: session.user.id, maxRequests: 30, windowMs: 60_000,
  });
  if (limited) return limited;
  const oversized = await rejectOversizedRequest(request, 4096);
  if (oversized) return oversized;
  const body = mediaDeletion.safeParse(await request.json().catch(() => null));
  if (!body.success) return listingVideoResponse({ error: 'invalid_request' }, 400);
  const { listingId } = await context.params;
  const result = await removeListingMediaForStaff(listingId, session.user.id, body.data,
    tx => assertStaffMutationAccess(tx, session, 'moderator'));
  if (!('ok' in result)) return listingVideoResponse({ error: result.error }, result.status);
  after(async () => {
    const deadline = Date.now() + 8000;
    for (const id of result.imageIds) {
      if (Date.now() >= deadline) break;
      await processImageObjectCleanup(id, deadline);
    }
    if (result.videoId) await cleanupListingVideos(listingId);
  });
  return listingVideoResponse({ ok: true });
}));
