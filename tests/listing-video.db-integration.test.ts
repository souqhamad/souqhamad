import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  beginListingVideo, cleanupListingVideos, getListingVideo, removeListingVideo, reviewListingVideo, submitListingVideo,
} from '@/agent/marketplace/listing-video';
import { inspectListingVideo } from '@/agent/marketplace/listing-video-media';
import { createSignedSession, getAuthSession } from '@/lib/auth/session';
import { prisma } from '@/lib/db/prisma';

test('listing videos keep the approved clip until a replacement is approved', async t => {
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
  const fixture = execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=size=160x240:duration=1',
    '-f', 'lavfi', '-i', 'sine=duration=1', '-c:v', 'libx264', '-threads', '1', '-c:a', 'aac',
    '-movflags', '+frag_keyframe+empty_moov', '-f', 'mp4', '-'], { maxBuffer: 100_000 });
  const media = await inspectListingVideo(fixture);
  assert.ok(media.durationMs <= 1_100);
  assert.equal(media.poster.readUInt16BE(0), 0xffd8);

  const owner = randomUUID();
  const staff = { id: randomUUID(), email: 'moderator-' + owner + '@example.test', role: 'moderator' as const };
  const listingId = randomUUID();
  const ids = Array.from({ length: 4 }, () => randomUUID());
  t.after(async () => {
    await prisma.listingVideo.deleteMany({ where: { id: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: [staff.id, owner] } } });
  });
  await prisma.user.createMany({ data: [staff, { id: owner, email: owner + '@example.test' }] });
  await prisma.listing.create({ data: { id: listingId, sellerId: owner, category: 'cars', status: 'published' } });
  await prisma.listingImage.create({ data: {
    listingId, status: 'approved', isPrimary: true, qualityScore: 100,
    originalUrl: '/test.webp', displayUrl: '/test.webp', thumbnailUrl: '/test.webp',
  } });
  const signed = getAuthSession(new Request('http://localhost/api/admin/moderation/videos', {
    headers: { authorization: 'Bearer ' + createSignedSession(staff) },
  }))!;
  const objects = new Set<string>();
  let failNextPublicWrite = false;
  t.mock.method(globalThis, 'fetch', async (input: URL | string, init?: RequestInit) => {
    const { pathname } = new URL(input);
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
  async function submit(id: string) {
    const { transfer } = await beginListingVideo(listingId, owner, id, fixture.length);
    const url = new URL(transfer.url);
    assert.equal(url.pathname, `/private-fixture/video-intake/v1/${id}.mp4`);
    assert.match(url.searchParams.get('X-Amz-Credential') ?? '', /^fixture-intake-key\//);
    assert.equal(transfer.headers['If-None-Match'], '*');
    objects.add(url.pathname);
    await submitListingVideo(listingId, owner, id);
  }
  const [first, rejected, next, cancelled] = ids;
  await assert.rejects(beginListingVideo(listingId, staff.id, first, fixture.length), /listing_video_owner_required/);
  await submit(first);
  await submitListingVideo(listingId, owner, first);
  assert.equal((await getListingVideo(listingId)).review, null);
  assert.equal((await getListingVideo(listingId, owner)).review?.status, 'pending');
  await assert.rejects(getListingVideo(listingId, undefined, true), /listing_video_not_found/);
  await reviewListingVideo(first, signed, true);
  const firstUrl = (await getListingVideo(listingId, undefined, true)).url;
  assert.match(firstUrl!, /^https:\/\/images\.example\.test\/listing-videos\/v1\//);
  const firstObject = '/public-fixture' + new URL(firstUrl!).pathname;
  assert.equal(objects.has(firstObject), true);

  await submit(rejected);
  await reviewListingVideo(rejected, signed, false);
  assert.equal((await getListingVideo(listingId, owner)).review?.status, 'rejected');
  assert.equal((await getListingVideo(listingId, undefined, true)).url, firstUrl);

  await submit(next);
  failNextPublicWrite = true;
  await assert.rejects(reviewListingVideo(next, signed, true), /listing_video_storage_failed/);
  assert.equal((await getListingVideo(listingId, undefined, true)).url, firstUrl);
  await reviewListingVideo(next, signed, true);
  assert.equal((await getListingVideo(listingId)).approved?.id, next);
  await prisma.listingVideo.updateMany({ where: { listingId }, data: { expiresAt: new Date(0) } });
  await cleanupListingVideos(listingId);
  assert.equal(objects.has(firstObject), false);

  await submit(cancelled);
  await removeListingVideo(listingId, owner, cancelled, true);
  assert.equal((await getListingVideo(listingId)).approved?.id, next);
  await assert.rejects(removeListingVideo(listingId, owner, first, false), /listing_video_not_found/);
  await removeListingVideo(listingId, owner, next, false);
  assert.equal((await getListingVideo(listingId)).approved, null);
  assert.equal(await prisma.listingImage.count({ where: { listingId } }), 1);
});
