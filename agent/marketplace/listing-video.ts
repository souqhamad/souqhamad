import { retentionCutoff } from '@/lib/platform/retention';
import { Prisma, type ListingVideo } from '@prisma/client';
import { prisma } from '@/lib/db/prisma';
import { assertStaffMutationAccess } from '@/lib/auth/staff-mutation';
import type { AuthSession } from '@/lib/auth/session';
import { buildPublicUrl, createPresignedRequest, deleteListingObject, getMissingObjectStorageConfig, getS3ObjectStorageConfig } from './object-storage';
import { inspectListingVideo, ListingVideoError, MAX_LISTING_VIDEO_BYTES } from './listing-video-media';

const uploadLifetimeMs = 5 * 60_000;
const storageTimeoutMs = 5_000;
const publicCacheControl = 'public, max-age=300';

function getVideoStorage() {
  if (process.env.SMARTSTORE_MARKETPLACE_STORE !== 'database' ||
      !['object', 's3'].includes(process.env.SMARTSTORE_IMAGE_STORAGE?.trim().toLowerCase() ?? '') ||
      getMissingObjectStorageConfig().length)
    return null;
  const destination = getS3ObjectStorageConfig();
  const intakeBucket = process.env.SMARTSTORE_VIDEO_INTAKE_BUCKET?.trim();
  const intakeAccessKeyId = process.env.SMARTSTORE_VIDEO_INTAKE_ACCESS_KEY_ID?.trim();
  const intakeSecretAccessKey = process.env.SMARTSTORE_VIDEO_INTAKE_SECRET_ACCESS_KEY?.trim();
  if (!intakeBucket || intakeBucket === destination.bucket || !destination.publicUrl ||
      !destination.endpoint || !destination.accessKeyId || !destination.secretAccessKey ||
      Boolean(intakeAccessKeyId) !== Boolean(intakeSecretAccessKey)) return null;
  try {
    const endpoint = new URL(destination.endpoint);
    const publicUrl = new URL(destination.publicUrl);
    if (endpoint.protocol !== 'https:' || !endpoint.hostname.endsWith('.r2.cloudflarestorage.com') ||
        publicUrl.protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return {
    destination,
    intake: {
      ...destination,
      bucket: intakeBucket,
      accessKeyId: intakeAccessKeyId || destination.accessKeyId,
      secretAccessKey: intakeSecretAccessKey || destination.secretAccessKey,
    },
  };
}

export function listingVideoEnabled() {
  return process.env.SMARTSTORE_LISTING_VIDEO_ENABLED === '1' && Boolean(getVideoStorage());
}

function storage() {
  const config = getVideoStorage();
  if (!config) throw new ListingVideoError('listing_video_unavailable', 503);
  return config;
}

const intakeKey = (id: string) => `video-intake/v1/${id}.mp4`;
const videoKey = (video: ListingVideo) => `listing-videos/v1/${video.publicKey}.mp4`;
const posterKey = (video: ListingVideo) => `listing-videos/v1/${video.publicKey}.jpg`;

async function publishedListingForUpdate(tx: Prisma.TransactionClient, id: string, actorId?: string) {
  const [listing] = await tx.$queryRaw<{ sellerId: string; status: string }[]>`
    SELECT "sellerId", "status" FROM "Listing" WHERE id = ${id} FOR UPDATE`;
  if (!listing || listing.status !== 'published') throw new ListingVideoError('listing_not_found', 404);
  if (actorId && listing.sellerId !== actorId) throw new ListingVideoError('listing_video_owner_required', 403);
}

async function readIntake(video: ListingVideo) {
  const { uploadUrl, headers } = createPresignedRequest({
    method: 'GET', key: intakeKey(video.id), config: storage().intake, expiresSeconds: 60,
  });
  const response = await fetch(uploadUrl, { headers, signal: AbortSignal.timeout(storageTimeoutMs), redirect: 'error', cache: 'no-store' })
    .catch(() => { throw new ListingVideoError('listing_video_storage_failed', 502); });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    if (response.status === 404) throw new ListingVideoError('listing_video_upload_missing', 409);
    throw new ListingVideoError('listing_video_storage_failed', 502);
  }
  const declaredLength = response.headers.get('content-length');
  if (declaredLength !== null && Number(declaredLength) > MAX_LISTING_VIDEO_BYTES) {
    await response.body.cancel();
    throw new ListingVideoError('listing_video_too_large', 413);
  }
  if ((declaredLength !== null && Number(declaredLength) !== video.sizeBytes) ||
      ![null, 'identity'].includes(response.headers.get('content-encoding'))) {
    await response.body.cancel();
    throw new ListingVideoError('invalid_listing_video', 422);
  }
  const bytes = Buffer.alloc(video.sizeBytes);
  const reader = response.body.getReader();
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.byteLength > bytes.length) {
        await reader.cancel();
        throw offset + value.byteLength > MAX_LISTING_VIDEO_BYTES
          ? new ListingVideoError('listing_video_too_large', 413)
          : new ListingVideoError('invalid_listing_video', 422);
      }
      bytes.set(value, offset);
      offset += value.byteLength;
    }
  } catch (error) {
    if (error instanceof ListingVideoError) throw error;
    throw new ListingVideoError('listing_video_storage_failed', 502);
  } finally {
    reader.releaseLock();
  }
  if (offset !== bytes.length) throw new ListingVideoError('invalid_listing_video', 422);
  return bytes;
}

async function putPublicObject(key: string, mediaType: string, data: Buffer) {
  const { uploadUrl, headers } = createPresignedRequest({
    method: 'PUT', key, mediaType, cacheControl: publicCacheControl, config: storage().destination,
  });
  const response = await fetch(uploadUrl, {
    method: 'PUT', headers, body: new Uint8Array(data), signal: AbortSignal.timeout(storageTimeoutMs), redirect: 'error',
  }).catch(() => { throw new ListingVideoError('listing_video_storage_failed', 502); });
  if (!response.ok) throw new ListingVideoError('listing_video_storage_failed', 502);
}

export async function getPublishedListingVideo(listingId: string) {
  const config = getVideoStorage();
  if (!config) return null;
  const video = await prisma.listingVideo.findFirst({ where: {
    listingId, status: 'approved', listing: { status: 'published' },
  } });
  return video ? { id: video.id, url: buildPublicUrl(config.destination, videoKey(video)),
    posterUrl: buildPublicUrl(config.destination, posterKey(video)) } : null;
}

export async function getListingVideo(listingId: string, actorId?: string, play = false) {
  const listing = await prisma.listing.findFirst({
    where: { id: listingId, status: 'published', seller: { deletedAt: null } },
    select: { sellerId: true, videos: { where: { status: 'approved' }, take: 1 } },
  });
  if (!listing) throw new ListingVideoError('listing_not_found', 404);
  const [approved] = listing.videos;
  if (play) {
    if (!approved) throw new ListingVideoError('listing_video_not_found', 404);
    return { url: buildPublicUrl(storage().destination, videoKey(approved)) };
  }
  const owner = Boolean(actorId && actorId === listing.sellerId);
  const review = owner ? await prisma.listingVideo.findFirst({
    where: { listingId, status: { in: ['pending', 'rejected'] },
      ...(approved ? { createdAt: { gt: approved.createdAt } } : {}) },
    orderBy: { createdAt: 'desc' },
    select: { id: true, status: true },
  }) : null;
  return {
    available: true,
    directPublication: true,
    approved: approved ? {
      id: approved.id,
      posterUrl: buildPublicUrl(storage().destination, posterKey(approved)),
      durationMs: approved.durationMs,
      width: approved.width,
      height: approved.height,
    } : null,
    review,
  };
}

export async function beginListingVideo(listingId: string, actorId: string, id: string, sizeBytes: number) {
  if (sizeBytes > MAX_LISTING_VIDEO_BYTES) throw new ListingVideoError('listing_video_too_large', 413);
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 16) throw new ListingVideoError('invalid_listing_video', 422);
  const video = await prisma.$transaction(async tx => {
    await publishedListingForUpdate(tx, listingId, actorId);
    const now = new Date();
    const previous = await tx.listingVideo.findFirst({ where: { listingId, status: 'uploading' } });
    if (previous && previous.expiresAt <= now) {
      await tx.listingVideo.update({ where: { id: previous.id }, data: { status: 'retired' } });
    } else if (previous) {
      if (previous.id === id && previous.sizeBytes === sizeBytes) return previous;
      throw new ListingVideoError('listing_video_already_pending', 409);
    }
    const sameId = await tx.listingVideo.findUnique({ where: { id } });
    if (sameId) throw new ListingVideoError('listing_video_upload_conflict', 409);
    return tx.listingVideo.create({ data: { id, listingId, sizeBytes, expiresAt: new Date(now.getTime() + uploadLifetimeMs) } });
  });
  const expiresSeconds = Math.floor((video.expiresAt.getTime() - Date.now()) / 1000);
  if (expiresSeconds < 1) throw new ListingVideoError('listing_video_upload_expired', 409);
  const { uploadUrl, headers } = createPresignedRequest({
    method: 'PUT', key: intakeKey(id), mediaType: 'video/mp4', config: storage().intake, cacheControl: 'no-store',
    additionalHeaders: { 'Content-Length': String(sizeBytes), 'If-None-Match': '*' }, expiresSeconds,
  });
  return { transfer: { url: uploadUrl.toString(), headers } };
}

export async function submitListingVideo(listingId: string, actorId: string, id: string) {
  const video = await prisma.listingVideo.findFirst({
    where: { id, listingId, listing: { sellerId: actorId, status: 'published' } },
  });
  if (!video || !['uploading', 'pending', 'approved'].includes(video.status)) throw new ListingVideoError('listing_video_not_found', 404);
  if (video.status === 'approved' || video.status === 'pending') return { published: video.status === 'approved' };
  if (video.expiresAt <= new Date()) throw new ListingVideoError('listing_video_upload_expired', 409);
  const bytes = await readIntake(video);
  const media = await inspectListingVideo(bytes);
  return prisma.$transaction(async tx => {
    await publishedListingForUpdate(tx, listingId, actorId);
    const state = await tx.listingVideo.findUnique({ where: { id } });
    if (state?.status === 'pending' || state?.status === 'approved') return { published: state.status === 'approved' };
    if (state?.status !== 'uploading' || state.expiresAt <= new Date())
      throw new ListingVideoError('listing_video_upload_expired', 409);
    await publishListingVideo(tx, listingId, state, bytes, media);
    return { published: true };
  }, { timeout: 12_000 });
}

export async function removeListingVideo(listingId: string, actorId: string, id: string, cancel: boolean) {
  await prisma.$transaction(async tx => {
    await publishedListingForUpdate(tx, listingId, actorId);
    const changed = await tx.listingVideo.updateMany({
      where: { id, listingId, status: cancel ? { in: ['uploading', 'pending'] } : 'approved' },
      data: { status: 'retired', cleanedAt: null },
    });
    if (!changed.count) throw new ListingVideoError('listing_video_not_found', 404);
  });
}

export async function listListingVideoReviews() {
  const videos = await prisma.listingVideo.findMany({
    where: { status: 'pending', listing: { status: 'published' } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: 25,
    select: { id: true, listingId: true, durationMs: true, listing: { select: { title: true } } },
  });
  return videos.map(({ listing, ...video }) => ({ ...video, title: listing?.title }));
}

export async function listingVideoReviewSource(id: string) {
  const video = await prisma.listingVideo.findFirst({ where: { id, status: 'pending', listing: { status: 'published' } } });
  if (!video) throw new ListingVideoError('listing_video_not_found', 404);
  return readIntake(video);
}

async function publishListingVideo(
  tx: Prisma.TransactionClient, listingId: string, video: ListingVideo, bytes: Buffer,
  { poster, durationMs, width, height }: Awaited<ReturnType<typeof inspectListingVideo>>,
) {
  // Keep the currently published reference until both replacement objects exist.
  const writes = await Promise.allSettled([
    putPublicObject(videoKey(video), 'video/mp4', bytes),
    putPublicObject(posterKey(video), 'image/jpeg', poster),
  ]);
  if (writes.some(write => write.status === 'rejected')) throw new ListingVideoError('listing_video_storage_failed', 502);
  await tx.listingVideo.updateMany({
    where: { listingId, status: 'approved' }, data: { status: 'retired', cleanedAt: null },
  });
  await tx.listingVideo.update({ where: { id: video.id }, data: { status: 'approved', durationMs, width, height } });
}

export async function reviewListingVideo(id: string, session: AuthSession, approve: boolean) {
  const video = await prisma.listingVideo.findFirst({ where: { id, status: 'pending', listing: { status: 'published' } } });
  if (!video?.listingId) throw new ListingVideoError('listing_video_not_found', 404);
  const listingId = video.listingId;
  const bytes = approve ? await readIntake(video) : null;
  // Historical reviews retain the rules in effect when the upload was received.
  const media = bytes ? await inspectListingVideo(bytes, Infinity) : null;
  await prisma.$transaction(async tx => {
    await publishedListingForUpdate(tx, listingId);
    await assertStaffMutationAccess(tx, session, 'moderator');
    const [current] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "ListingVideo" WHERE id = ${id}::uuid AND "status" = 'pending' FOR UPDATE`;
    if (!current) throw new ListingVideoError('listing_video_not_found', 404);
    if (bytes && media) {
      const newer = await tx.listingVideo.count({ where: { listingId, status: 'approved', createdAt: { gt: video.createdAt } } });
      if (newer) throw new ListingVideoError('listing_video_superseded', 409);
      await publishListingVideo(tx, listingId, video, bytes, media);
    } else {
      await tx.listingVideo.update({ where: { id }, data: { status: 'rejected' } });
    }
  }, { timeout: 12_000 });
  return listingId;
}

export async function cleanupListingVideos(listingId?: string, onCleanupFailure?: () => void) {
  const config = getVideoStorage();
  if (!config) return 0;
  const now = new Date();
  const byListing = listingId ? { listingId } : {};
  await prisma.listingVideo.updateMany({
    where: {
      ...byListing,
      status: { not: 'retired' },
      OR: [{ listingId: null }, { listing: { status: 'deleted', seller: { archiveUntil: null } } }, { status: 'uploading', expiresAt: { lte: now } }],
    },
    data: { status: 'retired', cleanedAt: null },
  });
  await prisma.listingVideo.updateMany({
    where: { ...byListing, listing: { seller: { archiveUntil: null } }, status: 'pending', createdAt: { lte: retentionCutoff(now) } },
    data: { status: 'rejected' },
  });
  const videos = await prisma.listingVideo.findMany({
    where: { ...byListing, cleanedAt: null, status: { in: ['approved', 'rejected', 'retired'] } },
    orderBy: { createdAt: 'asc' },
    take: 12,
  });
  const deadline = Date.now() + 8_000;
  const cleanup = await Promise.allSettled(videos.map(async video => {
    if (video.status !== 'approved') {
      if (video.status === 'retired' && await prisma.evidenceAsset.findFirst({
        where: { sourceUrl: videoKey(video), status: { not: 'stored' } }, select: { id: true },
      })) return 'deferred';
      const urls = [videoKey(video), posterKey(video)].map(key => buildPublicUrl(config.destination, key));
      if (!await deleteListingObject({ imageId: video.id, urls, deadline, requireCachePurge: Boolean(process.env.CLOUDFLARE_ZONE_ID && process.env.CLOUDFLARE_API_TOKEN) }))
        return false;
    }
    // The original signed PUT can outlive a cancellation. Wait for it to expire.
    if (video.expiresAt > now) return 'deferred';
    const { uploadUrl, headers } = createPresignedRequest({ method: 'DELETE', key: intakeKey(video.id), config: config.intake, expiresSeconds: 60 });
    const response = await fetch(uploadUrl, { method: 'DELETE', headers, redirect: 'error', signal: AbortSignal.timeout(storageTimeoutMs) });
    if (!response.ok && response.status !== 404) return false;
    if (video.status === 'retired') await prisma.listingVideo.deleteMany({ where: { id: video.id, status: 'retired' } });
    else await prisma.listingVideo.updateMany({ where: { id: video.id, status: video.status }, data: { cleanedAt: now } });
    return true;
  }));
  // Evidence holds and unexpired transfers are intentional deferrals, not storage errors.
  if (cleanup.some(result => result.status === 'rejected' || result.value === false)) onCleanupFailure?.();
  return cleanup.filter(result => result.status === 'fulfilled' && result.value === true).length;
}
