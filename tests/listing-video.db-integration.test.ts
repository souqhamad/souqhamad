import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  beginListingVideo, cleanupListingVideos, getListingVideo, removeListingVideo, submitListingVideo,
} from '@/agent/marketplace/listing-video';
import { inspectListingVideo } from '@/agent/marketplace/listing-video-media';
import { removeListingMediaForStaff } from '@/agent/marketplace/repository';
import { GET as getAdminMedia } from '@/app/api/admin/moderation/listings/[listingId]/media/route';
import { createSignedSession, getAuthSession } from '@/lib/auth/session';
import { assertStaffMutationAccess } from '@/lib/auth/staff-mutation';
import { prisma } from '@/lib/db/prisma';

test('listing videos publish directly and keep the current clip if promotion fails', async t => {
  const database = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : null;
  if (process.env.SMARTSTORE_DB_INTEGRATION !== '1' || !database ||
      !['localhost', '127.0.0.1', '[::1]'].includes(database.hostname) ||
      !/^\/smartstore_(?:codex_)?test$/.test(database.pathname))
    return t.skip('Requires a disposable local PostgreSQL test database.');
  const ffmpeg = process.env.SMARTSTORE_FFMPEG_PATH || 'ffmpeg';
  const ffprobe = process.env.SMARTSTORE_FFPROBE_PATH || 'ffprobe';
  if ([ffmpeg, ffprobe].some(tool => spawnSync(tool, ['-version'], { stdio: 'ignore' }).status !== 0))
    return t.skip('Requires FFmpeg and FFprobe for media fixtures.');

  const env = {
    SMARTSTORE_MARKETPLACE_STORE: 'database',
    SMARTSTORE_IMAGE_STORAGE: 'object',
    SMARTSTORE_OBJECT_STORAGE_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
    SMARTSTORE_OBJECT_STORAGE_BUCKET: 'public-fixture',
    SMARTSTORE_OBJECT_STORAGE_PUBLIC_URL: 'https://images.example.test',
    SMARTSTORE_OBJECT_STORAGE_ACCESS_KEY_ID: 'fixture-key',
    SMARTSTORE_OBJECT_STORAGE_SECRET_ACCESS_KEY: 'fixture-secret',
    SMARTSTORE_VIDEO_INTAKE_BUCKET: 'private-fixture',
    SMARTSTORE_VIDEO_INTAKE_ACCESS_KEY_ID: 'fixture-intake-key',
    SMARTSTORE_VIDEO_INTAKE_SECRET_ACCESS_KEY: 'fixture-intake-secret',
    CLOUDFLARE_ZONE_ID: '',
    CLOUDFLARE_API_TOKEN: '',
  };
  const previousEnvironment = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [name, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const encoded = execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=size=160x240:duration=1',
    '-f', 'lavfi', '-i', 'sine=duration=1', '-c:v', 'libx264', '-threads', '1', '-c:a', 'aac',
    '-movflags', '+frag_keyframe+empty_moov', '-f', 'mp4', '-'], { maxBuffer: 100_000 });
  const padding = Buffer.alloc(3_000_000 - encoded.length);
  padding.writeUInt32BE(padding.length);
  padding.write('free', 4, 'ascii');
  const fixture = Buffer.concat([encoded, padding]);
  assert.equal(fixture.length, 3_000_000);
  const media = await inspectListingVideo(fixture);
  assert.ok(media.durationMs !== null && media.durationMs <= 1_100);
  assert.equal(media.poster.readUInt16BE(0), 0xffd8);
  const longer = execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=size=160x240:rate=1:duration=45',
    '-c:v', 'libx264', '-threads', '1', '-movflags', '+frag_keyframe+empty_moov', '-f', 'mp4', '-'], { maxBuffer: 100_000 });
  await assert.rejects(inspectListingVideo(longer), /listing_video_too_long/);
  assert.ok((await inspectListingVideo(longer, Infinity)).durationMs! > 30_000);
  const highResolution = execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=size=3840x2160:rate=1:duration=1',
    '-c:v', 'libx264', '-threads', '1', '-movflags', '+frag_keyframe+empty_moov', '-f', 'mp4', '-'], { maxBuffer: 100_000 });
  assert.equal((await inspectListingVideo(highResolution)).width, 3840);
  const cutInsideMedia = encoded.indexOf('mdat') + 100;
  assert.ok(cutInsideMedia > 100);
  await assert.rejects(inspectListingVideo(encoded.subarray(0, cutInsideMedia)), /invalid_listing_video/);

  const owner = randomUUID();
  const staff = { id: randomUUID(), email: 'moderator-' + owner + '@example.test', role: 'moderator' as const };
  const listingId = randomUUID();
  const ids = Array.from({ length: 4 }, () => randomUUID());
  const foreignListingId = randomUUID();
  const [firstImage, secondImage, thirdImage, foreignImage] = Array.from({ length: 4 }, () => randomUUID());
  t.after(async () => {
    await prisma.listingVideo.deleteMany({ where: { id: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: [staff.id, owner] } } });
  });
  await prisma.user.createMany({ data: [staff, { id: owner, email: owner + '@example.test' }] });
  await prisma.listing.createMany({ data: [listingId, foreignListingId].map(id => ({
    id, sellerId: owner, category: 'cars', status: 'published',
  })) });
  await prisma.listingImage.createMany({ data: [firstImage, secondImage, thirdImage, foreignImage].map((id, index) => ({
    id, listingId: id === foreignImage ? foreignListingId : listingId, status: 'approved', isPrimary: index % 3 === 0,
    qualityScore: 100, createdAt: new Date(index),
    originalUrl: '/test.webp', displayUrl: '/test.webp', thumbnailUrl: '/test.webp',
  })) });
  const signed = getAuthSession(new Request(`http://localhost/api/admin/listings/${listingId}/media`, {
    headers: { authorization: 'Bearer ' + createSignedSession(staff) },
  }))!;
  const objects = new Set<string>();
  let failNextPublicWrite = false;
  t.mock.method(globalThis, 'fetch', async (input: URL | string, init?: RequestInit) => {
    const { hostname, pathname } = new URL(input);
    if (hostname === 'images.example.test') {
      assert.equal(new Headers(init?.headers).get('range'), 'bytes=0-15');
      assert.equal(objects.has('/public-fixture' + pathname), true);
      return new Response(new Uint8Array(fixture.subarray(0, 16)), { status: 206,
        headers: { 'content-range': 'bytes 0-15/3000000', 'content-length': '16', 'accept-ranges': 'bytes' } });
    }
    assert.match(pathname, /^\/(public|private)-fixture\//);
    if (init?.method === 'PUT') {
      if (failNextPublicWrite) { failNextPublicWrite = false; return new Response(null, { status: 503 }); }
      objects.add(pathname);
      return new Response(null);
    }
    if (init?.method === 'DELETE') {
      objects.delete(pathname);
      return new Response(null, { status: 204 });
    }
    return objects.has(pathname)
      ? new Response(new Uint8Array(fixture), { headers: { 'content-length': String(fixture.length) } })
      : new Response(null, { status: 404 });
  });
  async function upload(id: string) {
    const { transfer } = await beginListingVideo(listingId, owner, id, fixture.length);
    const url = new URL(transfer.url);
    assert.equal(url.pathname, `/private-fixture/video-intake/v1/${id}.mp4`);
    assert.match(url.searchParams.get('X-Amz-Credential') ?? '', /^fixture-intake-key\//);
    assert.equal(transfer.headers['If-None-Match'], '*');
    objects.add(url.pathname);
  }
  const [first, rejected, next, cancelled] = ids;
  await assert.rejects(beginListingVideo(listingId, staff.id, first, fixture.length), /listing_video_owner_required/);
  await assert.rejects(beginListingVideo(listingId, owner, first, 3_000_001), /listing_video_too_large/);
  await upload(first);
  await assert.rejects(getListingVideo(listingId, undefined, true), /listing_video_not_found/);
  assert.equal((await submitListingVideo(listingId, owner, first)).published, true);
  assert.equal((await submitListingVideo(listingId, owner, first)).published, true);
  assert.equal('review' in await getListingVideo(listingId), false);
  assert.equal('review' in await getListingVideo(listingId, owner), false);
  const firstUrl = (await getListingVideo(listingId, undefined, true)).url;
  assert.match(firstUrl!, /^https:\/\/images\.example\.test\/listing-videos\/v1\//);
  const firstObject = '/public-fixture' + new URL(firstUrl!).pathname;
  assert.equal(objects.has(firstObject), true);
  const preview = (id: string, target = listingId) => getAdminMedia(
    new Request(`http://localhost/api/admin/moderation/listings/${target}/media?video=${id}`, {
      headers: { authorization: 'Bearer ' + createSignedSession(staff), range: 'bytes=0-15' },
    }), { params: Promise.resolve({ listingId: target }) },
  );
  const partial = await preview(first);
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-range'), 'bytes 0-15/3000000');
  assert.equal(partial.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), fixture.subarray(0, 16));
  assert.equal((await preview(first, foreignListingId)).status, 404);

  // Retain legacy pending rows only for the existing timed cleanup path.
  await prisma.listingVideo.create({ data: { id: rejected, listingId, status: 'pending', sizeBytes: fixture.length,
    expiresAt: new Date(Date.now() + 60_000), createdAt: new Date(0) } });
  objects.add(`/private-fixture/video-intake/v1/${rejected}.mp4`);

  await upload(next);
  assert.equal((await prisma.listingVideo.findUniqueOrThrow({ where: { id: rejected } })).status, 'retired');
  failNextPublicWrite = true;
  await assert.rejects(submitListingVideo(listingId, owner, next), /listing_video_storage_failed/);
  assert.equal((await getListingVideo(listingId, undefined, true)).url, firstUrl);
  assert.equal((await submitListingVideo(listingId, owner, next)).published, true);
  assert.equal((await getListingVideo(listingId)).approved?.id, next);
  assert.equal((await prisma.listingVideo.findUniqueOrThrow({ where: { id: rejected } })).status, 'retired');
  await prisma.listingVideo.updateMany({ where: { listingId }, data: { expiresAt: new Date(0) } });
  await cleanupListingVideos(listingId);
  assert.equal(objects.has(firstObject), false);

  await upload(cancelled);
  await removeListingVideo(listingId, owner, cancelled, true);
  assert.equal((await getListingVideo(listingId)).approved?.id, next);
  await assert.rejects(removeListingVideo(listingId, owner, first, false), /listing_video_not_found/);
  const removeByStaff = (requestId: string, imageIds: string[], videoId?: string) =>
    removeListingMediaForStaff(listingId, staff.id, { requestId, imageIds, videoId, reason: 'Fixture audit reason' },
      tx => assertStaffMutationAccess(tx, signed, 'moderator'));
  const foreignListingAttempt = await removeByStaff(randomUUID(), [firstImage, foreignImage], next);
  assert.deepEqual(foreignListingAttempt, { error: 'listing_media_not_found', status: 404 });
  assert.equal(await prisma.listingImage.count({ where: { listingId } }), 3);
  assert.equal((await getListingVideo(listingId)).approved?.id, next);

  const requestId = randomUUID();
  const sameRequest = await Promise.all([
    removeByStaff(requestId, [firstImage]), removeByStaff(requestId, [firstImage, firstImage]),
  ]);
  assert.ok(sameRequest.every(result => 'ok' in result));
  assert.equal((await prisma.listingImage.findUniqueOrThrow({ where: { id: secondImage } })).isPrimary, true);
  assert.deepEqual(await removeByStaff(requestId, [secondImage]), { error: 'listing_media_request_conflict', status: 409 });
  assert.equal((await getListingVideo(listingId)).approved?.id, next);
  assert.ok('ok' in await removeByStaff(randomUUID(), [], next));
  assert.equal((await getListingVideo(listingId)).approved, null);
  assert.equal((await preview(next)).status, 404);
  assert.equal(await prisma.listingImage.count({ where: { listingId } }), 2);
  assert.ok('ok' in await removeByStaff(randomUUID(), [secondImage, thirdImage]));
  assert.equal(await prisma.listingImage.count({ where: { listingId } }), 0);
  assert.equal(await prisma.listingImage.count({ where: { id: foreignImage } }), 1);
  assert.equal((await prisma.listing.findUniqueOrThrow({ where: { id: listingId } })).status, 'published');
  const audits = await prisma.adminAuditLog.findMany({ where: { targetId: listingId, adminId: staff.id } });
  assert.equal(audits.length, 3);
  assert.ok(audits.every(audit => JSON.stringify(audit.metadata).includes('Fixture audit reason')));
  await prisma.adminAuditLog.deleteMany({ where: { targetId: listingId, adminId: staff.id } });
});
