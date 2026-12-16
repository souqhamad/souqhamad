import { phoneDenial } from '@/lib/auth/phone-verification';
import { after } from 'next/server';
import { z } from 'zod';
import {
  beginListingVideo, cleanupListingVideos, getListingVideo, listingVideoEnabled, removeListingVideo, submitListingVideo,
} from '@/agent/marketplace/listing-video';
import { listingVideoResponse, listingVideoRoute } from '@/lib/api/listing-video-route';
import { enforceApiRateLimit } from '@/lib/api/rate-limit';
import { rejectOversizedRequest } from '@/lib/api/request-size';
import { getAuthSession } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Context = { params: Promise<{ listingId: string }> };
const mutation = z.discriminatedUnion('action', [
  z.object({ action: z.literal('begin'), id: z.uuid(), sizeBytes: z.number().int().min(16) }),
  z.object({ action: z.enum(['submit', 'remove', 'cancel']), id: z.uuid() }),
]);

export async function GET(request: Request, { params }: Context) {
  if (!listingVideoEnabled()) return listingVideoResponse({ available: false });
  const { listingId } = await params;
  const actorId = getAuthSession(request)?.user.id;
  const play = new URL(request.url).searchParams.get('play') === '1';
  const limited = await enforceApiRateLimit(request, {
    namespace: 'listing_video_read', actorId, maxRequests: 90, windowMs: 60_000,
  });
  if (limited) return limited;
  return listingVideoRoute(() => getListingVideo(listingId, actorId, play));
}

export async function POST(request: Request, { params }: Context) {
  const session = getAuthSession(request);
  if (!session) return listingVideoResponse({ error: 'auth_required' }, 401);
  const denial = await phoneDenial(session.user);
  if (denial) return denial;
  const actorId = session.user.id;
  if (!listingVideoEnabled()) return listingVideoResponse({ error: 'listing_video_unavailable' }, 503);
  const limited = await enforceApiRateLimit(request, {
    namespace: 'listing_video_write', actorId, maxRequests: 16, windowMs: 60_000,
  });
  if (limited) return limited;
  const oversized = await rejectOversizedRequest(request, 1024);
  if (oversized) return oversized;
  const data = mutation.safeParse(await request.json().catch(() => null));
  if (!data.success) return listingVideoResponse({ error: 'invalid_request' }, 400);
  const { listingId } = await params;
  const body = data.data;
  return listingVideoRoute(async () => {
    if (body.action === 'begin') {
      const transfer = await beginListingVideo(listingId, actorId, body.id, body.sizeBytes);
      after(async () => { await cleanupListingVideos(listingId); });
      return transfer;
    }
    if (body.action === 'submit') {
      const result = await submitListingVideo(listingId, actorId, body.id);
      after(async () => { await cleanupListingVideos(listingId); });
      return { ok: true, ...result };
    }
    await removeListingVideo(listingId, actorId, body.id, body.action === 'cancel');
    after(async () => { await cleanupListingVideos(listingId); });
    return { ok: true };
  });
}
