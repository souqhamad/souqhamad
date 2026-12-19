import assert from 'node:assert/strict';
import test from 'node:test';

import { hardMaxListingImages } from '@/agent/marketplace/listing-image-limits';
import type { ListingImage } from '@/agent/marketplace/types';
import { marketplaceTextAnalyzer } from '@/agent/marketplace/text-understanding';
import { textAnalysis } from './helpers/text-understanding';
import { randomUUID } from 'node:crypto';

function shouldRunDatabaseIntegration() {
  return (
    Boolean(process.env.DATABASE_URL?.trim()) &&
    (process.env.SMARTSTORE_DB_INTEGRATION === '1' ||
      process.env.npm_lifecycle_event === 'test:db:integration')
  );
}

test('PostgreSQL idempotency keeps the new reservation when an older request finishes or abandons', async t => {
  if (!shouldRunDatabaseIntegration()) return t.skip('Requires the isolated PostgreSQL integration database.');
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55432');
  assert.equal(url.pathname, '/smartstore_codex_test');
  assert.equal(process.env.SMARTSTORE_MARKETPLACE_STORE, 'database');

  const { prisma } = await import('@/lib/db/prisma');
  const { reserveIdempotencyKey } = await import('@/lib/api/idempotency');
  const input = { namespace: 'isolated_lease_test', actorKey: randomUUID() };
  const key = 'request-retry';
  const identity = { ...input, key };
  const request = new Request('http://localhost/api/test', { headers: { 'Idempotency-Key': key } });
  t.after(() => prisma.apiIdempotencyKey.deleteMany({ where: identity }));

  const original = await reserveIdempotencyKey(request, input);
  assert.ok(original && !original.response);
  await prisma.apiIdempotencyKey.updateMany({ where: identity, data: { updatedAt: new Date(Date.now() - 121_000) } });
  const contenders = await Promise.all([reserveIdempotencyKey(request, input), reserveIdempotencyKey(request, input)]);
  const retry = contenders.find(candidate => candidate && !candidate.response);
  assert.ok(retry);
  assert.equal(contenders.filter(candidate => candidate?.response?.status === 409).length, 1);
  assert.equal(retry.operationKey, original.operationKey);

  await original.complete({ attempt: 'old' });
  await original.abandon();
  assert.equal((await reserveIdempotencyKey(request, input))?.response?.status, 409);

  await retry.complete({ attempt: 'new' }, 201);
  const replay = (await reserveIdempotencyKey(request, input))?.response;
  assert.equal(replay?.status, 201);
  assert.deepEqual(await replay?.json(), { attempt: 'new' });
});

function isolatedImageStorage() {
  const changes = {
    SMARTSTORE_IMAGE_STORAGE: 's3', SMARTSTORE_OBJECT_STORAGE_ENDPOINT: 'https://test-only.r2.cloudflarestorage.com',
    SMARTSTORE_OBJECT_STORAGE_BUCKET: 'isolated-fixtures', SMARTSTORE_OBJECT_STORAGE_ACCESS_KEY_ID: 'fake-key',
    SMARTSTORE_OBJECT_STORAGE_SECRET_ACCESS_KEY: 'fake-secret', SMARTSTORE_OBJECT_STORAGE_REGION: 'auto',
    SMARTSTORE_OBJECT_STORAGE_PUBLIC_URL: 'https://test-images.example.invalid',
    // This route test asserts the ordinary public deletion path. Recovery-copy
    // behavior has dedicated tests with a complete private-bucket mock.
    SMARTSTORE_IMAGE_RECOVERY_BUCKET: '', SMARTSTORE_IMAGE_INTAKE_BUCKET: '', SMARTSTORE_EVIDENCE_STORAGE_BUCKET: '',
    CLOUDFLARE_API_TOKEN: 'fake-token', CLOUDFLARE_ZONE_ID: 'fake-zone',
    SMARTSTORE_RATE_LIMIT_BACKEND: 'memory', UPSTASH_REDIS_REST_URL: '', UPSTASH_REDIS_REST_TOKEN: '',
  };
  const previous = Object.fromEntries(Object.keys(changes).map(key => [key, process.env[key]]));
  Object.assign(process.env, changes);
  return () => { for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } };
}

test('database profile routes reject another account image and never delete unproven legacy objects', async t => {
  if (!shouldRunDatabaseIntegration()) return t.skip('Requires the isolated PostgreSQL integration database.');
  const restoreStorage = isolatedImageStorage();
  const { prisma } = await import('@/lib/db/prisma');
  const { createSignedSession } = await import('@/lib/auth/session');
  const profile = await import('@/app/api/account/profile/route');
  const pictures = await import('@/app/api/account/profile/picture/route');
  const { createPersistentProfileImageUrl } = await import('@/agent/marketplace/profile-image-storage');
  const { isOwnedProfileImageUrl } = await import('@/agent/marketplace/object-storage');
  const { processImageObjectCleanup } = await import('@/agent/marketplace/image-object-cleanup');
  const suffix = randomUUID();
  const owner = { id: `picture-owner-${suffix}`, email: `picture-owner-${suffix}@example.test` };
  const other = { id: `picture-other-${suffix}`, email: `picture-other-${suffix}@example.test` };
  const originalFetch = globalThis.fetch;
  const deletions: string[] = [];
  const purges: string[][] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'test-only.r2.cloudflarestorage.com' && init?.method === 'PUT') return new Response(null, { status: 200 });
    if (url.hostname === 'test-only.r2.cloudflarestorage.com' && init?.method === 'DELETE') { deletions.push(url.pathname); return new Response(null, { status: 204 }); }
    if (url.hostname === 'api.cloudflare.com') { purges.push(JSON.parse(String(init?.body)).files); return Response.json({ success: true }); }
    throw new Error('Unexpected network refused in image ownership integration test');
  };
  try {
    await prisma.user.createMany({ data: [owner, other] });
    const image = await createPersistentProfileImageUrl({ ownerId: owner.id, imageId: randomUUID(), mediaType: 'image/jpeg', data: new Uint8Array([255,216,255,217]) });
    assert.ok(image);
    assert.equal(isOwnedProfileImageUrl(owner.id, image), true);
    assert.equal(isOwnedProfileImageUrl(other.id, image), false);
    await prisma.user.update({ where: { id: owner.id }, data: { picture: image } });
    const token = createSignedSession(other);
    const patched = await profile.PATCH(new Request('http://localhost/api/account/profile', { method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ picture: image, phoneNumber: '' }) }));
    assert.equal(patched.status, 400);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: other.id } })).picture, null);
    // References left by an older version must be safe to clear too.
    await prisma.user.update({ where: { id: other.id }, data: { picture: image } });
    const clear = await pictures.DELETE(new Request('http://localhost/api/account/profile/picture', { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }));
    assert.equal(clear.status, 200);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: other.id } })).picture, null);
    assert.equal(deletions.length, 0);
    const legacyJob = await prisma.imageObjectCleanup.findFirstOrThrow({ where: { ownerId: other.id, cleanupAt: null } });
    assert.equal(await processImageObjectCleanup(legacyJob.imageId), true);
    assert.equal(deletions.length, 0);
    const ownerClear = await pictures.DELETE(new Request('http://localhost/api/account/profile/picture', { method: 'DELETE', headers: { Authorization: `Bearer ${createSignedSession(owner)}` } }));
    assert.equal(ownerClear.status, 200);
    assert.ok(deletions.some(value => value.endsWith(new URL(image).pathname)));
    assert.ok(purges.some(urls => urls.includes(image)));
  } finally {
    globalThis.fetch = originalFetch;
    await prisma.user.deleteMany({ where: { id: { in: [owner.id, other.id] } } });
    await prisma.imageObjectCleanup.deleteMany({ where: { ownerId: { in: [owner.id, other.id] } } });
    await prisma.$disconnect();
    restoreStorage();
  }
});

test('database image cleanup survives Cloudflare refusal, restarts and cascading listing deletion', async t => {
  if (!shouldRunDatabaseIntegration()) return t.skip('Requires the isolated PostgreSQL integration database.');
  const restoreStorage = isolatedImageStorage();
  const { prisma } = await import('@/lib/db/prisma');
  const { deleteListingImageForSeller } = await import('@/agent/marketplace/repository');
  const { processImageObjectCleanup } = await import('@/agent/marketplace/image-object-cleanup');
  const sellerId = `cleanup-seller-${randomUUID()}`;
  const imageId = `cleanup-image-${randomUUID()}`;
  const cascadeId = `cleanup-image-${randomUUID()}`;
  const originalFetch = globalThis.fetch;
  let purgeAvailable = false;
  let deleteCalls = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'test-only.r2.cloudflarestorage.com' && init?.method === 'DELETE') { deleteCalls++; return new Response(null, { status: 204 }); }
    if (url.hostname === 'api.cloudflare.com') return Response.json({ success: purgeAvailable });
    throw new Error('Unexpected network refused in durable cleanup integration test');
  };
  try {
    await prisma.user.create({ data: { id: sellerId, email: `${sellerId}@example.test` } });
    const listing = await prisma.listing.create({ data: { status: 'draft', sellerId, category: 'furniture', title: 'Cleanup fixture', compliance: {} } });
    const url = `https://test-images.example.invalid/listings/2026/10/${imageId}.jpg`;
    await prisma.listingImage.create({ data: { id: imageId, listingId: listing.id, originalUrl: url, displayUrl: url, thumbnailUrl: url, qualityScore: 100, status: 'approved', isPrimary: true } });
    const removed = await deleteListingImageForSeller(listing.id, sellerId, imageId);
    assert.ok(removed);
    assert.equal(await prisma.listingImage.count({ where: { id: imageId } }), 0);
    const waiting = await prisma.imageObjectCleanup.findUniqueOrThrow({ where: { imageId } });
    assert.equal(waiting.cleanupAt, null);
    assert.deepEqual(waiting.urls, [url]);
    assert.equal(waiting.leaseToken, null);
    assert.ok(waiting.attempts > 0);
    purgeAvailable = true;
    await prisma.imageObjectCleanup.update({ where: { imageId }, data: { nextAttemptAt: new Date(0) } });
    assert.equal(await processImageObjectCleanup(imageId), true);
    const done = await prisma.imageObjectCleanup.findUniqueOrThrow({ where: { imageId } });
    assert.ok(done.cleanupAt);
    assert.deepEqual(done.urls, []);
    const before = deleteCalls;
    assert.equal(await processImageObjectCleanup(imageId), true);
    assert.equal(deleteCalls, before);
    const cascadeUrl = `https://test-images.example.invalid/listings/2026/10/${cascadeId}.jpg`;
    await prisma.listingImage.create({ data: { id: cascadeId, listingId: listing.id, originalUrl: cascadeUrl, displayUrl: cascadeUrl, thumbnailUrl: cascadeUrl, qualityScore: 100, status: 'approved' } });
    await prisma.listing.delete({ where: { id: listing.id } });
    const cascade = await prisma.imageObjectCleanup.findUniqueOrThrow({ where: { imageId: cascadeId } });
    assert.ok(cascade.urls.includes(cascadeUrl));
    assert.equal(await processImageObjectCleanup(cascadeId), true);
  } finally {
    globalThis.fetch = originalFetch;
    await prisma.listing.deleteMany({ where: { sellerId } });
    await prisma.user.deleteMany({ where: { id: sellerId } });
    await prisma.imageObjectCleanup.deleteMany({ where: { imageId: { in: [imageId, cascadeId] } } });
    await prisma.$disconnect();
    restoreStorage();
  }
});

test('database permanent administration deletion cannot remove another user image through a legacy profile reference', async t => {
  if (!shouldRunDatabaseIntegration()) return t.skip('Requires the isolated PostgreSQL integration database.');
  const restoreStorage = isolatedImageStorage();
  const { prisma } = await import('@/lib/db/prisma');
  const { createSignedSession } = await import('@/lib/auth/session');
  const { DELETE } = await import('@/app/api/admin/users/[userId]/route');
  const { processImageObjectCleanup } = await import('@/agent/marketplace/image-object-cleanup');
  const suffix = randomUUID();
  const adminId = `legacy-delete-admin-${suffix}`;
  const previousOwners = process.env.SMARTSTORE_ADMIN_EMAILS;
  process.env.SMARTSTORE_ADMIN_EMAILS = '';
  const userId = `legacy-delete-target-${suffix}`;
  const victimUrl = `https://test-images.example.invalid/listings/2026/10/${randomUUID()}.jpg`;
  const originalFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = async () => { networkCalls++; throw new Error('No storage request is allowed for a foreign profile reference'); };
  try {
    await prisma.user.createMany({ data: [
      { id: adminId, email: `${adminId}@example.test`, role: 'admin' },
      { id: userId, email: `${userId}@example.test`, picture: victimUrl, deletedAt: new Date(Date.now() - 31 * 86400000) },
    ] });
    const token = createSignedSession({ id: adminId, email: `${adminId}@example.test`, role: 'admin' });
    const remove = () => DELETE(new Request(`http://localhost/api/admin/users/${userId}?mode=permanent`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }), { params: Promise.resolve({ userId }) });
    assert.equal((await remove()).status, 403);
    assert.ok(await prisma.user.findUnique({ where: { id: userId } }));
    process.env.SMARTSTORE_ADMIN_EMAILS = `${adminId}@example.test`;
    const response = await remove();
    assert.equal(response.status, 200);
    assert.equal(await prisma.user.findUnique({ where: { id: userId } }), null);
    assert.equal(networkCalls, 0);
    const jobs = await prisma.imageObjectCleanup.findMany({ where: { ownerId: userId } });
    assert.ok(jobs.length);
    for (const job of jobs) assert.equal(await processImageObjectCleanup(job.imageId), true);
    assert.equal(networkCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousOwners === undefined) delete process.env.SMARTSTORE_ADMIN_EMAILS;
    else process.env.SMARTSTORE_ADMIN_EMAILS = previousOwners;
    await prisma.adminAuditLog.deleteMany({ where: { adminId } });
    await prisma.user.deleteMany({ where: { id: { in: [adminId, userId] } } });
    await prisma.imageObjectCleanup.deleteMany({ where: { ownerId: userId } });
    await prisma.$disconnect();
    restoreStorage();
  }
});

test('database seller amount writes cannot reverse concurrent paid or waived admin decisions', async t => {
  if (!shouldRunDatabaseIntegration()) return t.skip('Requires the isolated PostgreSQL integration database.');
  const { prisma } = await import('@/lib/db/prisma');
  const repository = await import('@/agent/marketplace/repository');
  const sellerId = `commission-lock-${crypto.randomUUID()}`;
  const savedTransaction = prisma.$transaction;
  const previous = process.env.SMARTSTORE_MARKETPLACE_STORE;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  try {
    await prisma.user.create({ data: { id: sellerId, email: `${sellerId}@example.test` } });
    const listing = await prisma.listing.create({ data: { sellerId, category: 'furniture', title: 'Synthetic sale', status: 'sold', compliance: {} } });
    const commission = await prisma.commission.create({ data: { sellerId, listingId: listing.id, productValue: 100, commissionAmount: 1, status: 'due' } });
    for (const decision of ['paid', 'waived'] as const) {
      await prisma.commission.update({ where: { id: commission.id }, data: { status: 'due', productValue: 100, commissionAmount: 1, paidAt: null } });
      const originalTransaction = prisma.$transaction.bind(prisma);
      let notifyWaiting!: () => void;
      let releaseWrite!: () => void;
      const waiting = new Promise<void>(resolve => { notifyWaiting = resolve; });
      const released = new Promise<void>(resolve => { releaseWrite = resolve; });
      let sellerTransactionPending = true;
      prisma.$transaction = (async (...args: Parameters<typeof prisma.$transaction>) => {
        // Hold the seller before its evidence key is acquired, allowing the
        // administrative decision to commit before the conditional amount write.
        if (sellerTransactionPending) {
          sellerTransactionPending = false;
          notifyWaiting();
          await released;
        }
        return originalTransaction(...args);
      }) as typeof prisma.$transaction;
      const pending = repository.updateCommissionSaleAmountForSeller(commission.id, sellerId, 200);
      try {
        await waiting;
        assert.equal((await repository.setCommissionStatusForAdmin(commission.id, decision)).status, decision);
      } finally { releaseWrite(); }
      const result = await pending;
      prisma.$transaction = savedTransaction;
      assert.equal(result.status, 'locked');
      const saved = await prisma.commission.findUniqueOrThrow({ where: { id: commission.id } });
      assert.equal(saved.status, decision);
      assert.equal(Number(saved.productValue), 100);
      assert.equal(Number(saved.commissionAmount), 1);
      assert.equal(saved.paidAt !== null, decision === 'paid');
    }
    assert.equal((await repository.updateCommissionSaleAmountForSeller(commission.id, 'another-seller', 300)).status, 'not_found');
  } finally {
    prisma.$transaction = savedTransaction;
    await prisma.listing.deleteMany({ where: { sellerId } });
    await prisma.user.deleteMany({ where: { id: sellerId } });
    await prisma.$disconnect();
    if (previous === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    else process.env.SMARTSTORE_MARKETPLACE_STORE = previous;
  }
});

test('database admin marking sold creates one pending commission and preserves an existing settlement', async t => {
  if (!shouldRunDatabaseIntegration()) return t.skip('Requires the isolated PostgreSQL integration database.');
  const { prisma } = await import('@/lib/db/prisma');
  const { createSessionCookie } = await import('@/lib/auth/session');
  const { PATCH } = await import('@/app/api/admin/listings/[listingId]/route');
  const suffix = crypto.randomUUID();
  const sellerId = `admin-sale-seller-${suffix}`;
  const adminId = `admin-sale-moderator-${suffix}`;
  try {
    await prisma.user.createMany({ data: [
      { id: sellerId, email: `${sellerId}@example.test` },
      { id: adminId, email: `${adminId}@example.test`, role: 'moderator' },
    ] });
    const listing = await prisma.listing.create({ data: { sellerId, category: 'furniture', title: 'Synthetic admin sale', status: 'published', compliance: {} } });
    const cookie = createSessionCookie({ id: adminId, email: `${adminId}@example.test`, role: 'moderator' }).split(';')[0];
    const sell = () => PATCH(new Request('http://localhost/api/admin/listings/' + listing.id, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ status: 'sold' }) }), { params: Promise.resolve({ listingId: listing.id }) });
    assert.equal((await sell()).status, 200);
    const commission = await prisma.commission.findUniqueOrThrow({ where: { listingId: listing.id } });
    assert.equal(commission.sellerId, sellerId);
    assert.equal(commission.status, 'pending_amount');
    assert.equal(commission.productValue, null);
    assert.equal(commission.commissionAmount, null);
    await prisma.commission.update({ where: { id: commission.id }, data: { status: 'paid', productValue: 500, commissionAmount: 5, paidAt: new Date() } });
    assert.equal((await sell()).status, 200);
    assert.equal(await prisma.commission.count({ where: { listingId: listing.id } }), 1);
    const settled = await prisma.commission.findUniqueOrThrow({ where: { listingId: listing.id } });
    assert.equal(settled.status, 'paid');
    assert.equal(Number(settled.commissionAmount), 5);

    // The database must preserve the settlement even if the listing is deleted directly.
    await prisma.listing.delete({ where: { id: listing.id } });
    const retained = await prisma.commission.findUniqueOrThrow({ where: { id: settled.id } });
    assert.deepEqual(retained, { ...settled, listingId: null });
  } finally {
    await prisma.adminAuditLog.deleteMany({ where: { adminId } });
    await prisma.listing.deleteMany({ where: { sellerId } });
    await prisma.user.deleteMany({ where: { id: { in: [sellerId, adminId] } } });
    await prisma.$disconnect();
  }
});

test('database seller cannot restore a deleted listing through pause, sale or content changes', async t => {
  if (!shouldRunDatabaseIntegration()) return t.skip('Requires the isolated PostgreSQL integration database.');
  const { prisma } = await import('@/lib/db/prisma');
  const repository = await import('@/agent/marketplace/repository');
  const sellerId = `deleted-state-${randomUUID()}`;
  try {
    await prisma.user.create({ data: { id: sellerId, email: `${sellerId}@example.test` } });
    const listing = await prisma.listing.create({ data: { sellerId, category: 'furniture', title: 'Terminal deletion fixture', status: 'published', compliance: { decision: 'allow' } } });
    assert.equal((await repository.setListingStatusForSeller(listing.id, sellerId, 'deleted'))?.status, 'deleted');
    assert.equal(await repository.setListingStatusForSeller(listing.id, sellerId, 'paused'), null);
    assert.equal(await repository.setListingStatusForSeller(listing.id, sellerId, 'sold'), null);
    assert.notEqual((await repository.setListingStatusForSeller(listing.id, sellerId, 'published'))?.status, 'published');
    assert.equal(await repository.updateListingForSeller(listing.id, sellerId, { description: 'Changed after deletion' }), null);
    assert.equal((await prisma.listing.findUniqueOrThrow({ where: { id: listing.id } })).status, 'deleted');
    assert.equal(await prisma.commission.count({ where: { listingId: listing.id } }), 0);
  } finally {
    await prisma.listing.deleteMany({ where: { sellerId } });
    await prisma.user.deleteMany({ where: { id: sellerId } });
    await prisma.$disconnect();
  }
});

test('database public title search normalizes Arabic, filters before pagination and never invokes models', async t => {
  if (!shouldRunDatabaseIntegration()) {
    t.skip('Set DATABASE_URL and run pnpm test:db:integration to exercise a real database.');
    return;
  }
  const { prisma } = await import('@/lib/db/prisma');
  const repository = await import('@/agent/marketplace/repository');
  const suffix = crypto.randomUUID();
  const sellerId = `title-seller-${suffix}`;
  const product = '\u0622\u064a\u0640\u0641\u064f\u0648\u0646 \u0661\u0665';
  const query = `\u0627\u064a\u0641\u0648\u0646 15 ${suffix}`;
  const analyze = t.mock.method(marketplaceTextAnalyzer, 'analyze', async () => { throw new Error('Search must not call a model'); });
  const peek = t.mock.method(marketplaceTextAnalyzer, 'peek', () => { throw new Error('Search must not read model analysis'); });
  const previous = process.env.SMARTSTORE_MARKETPLACE_STORE;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  try {
    await prisma.user.create({ data: { id: sellerId, email: `${sellerId}@example.test` } });
    const base = { sellerId, category: 'mobile_phones', city: 'Riyadh', status: 'published' as const,
      condition: 'used' as const, compliance: { decision: 'allow', reasons: [] },
      attributes: { year: '\u0662\u0660\u0662\u0665', mileage: '\u0661\u0662\u0660\u0660\u0660' } };
    const first = await prisma.listing.create({ data: { ...base, title: `${product} ${suffix}`, price: 50 } });
    const second = await prisma.listing.create({ data: { ...base, title: `${product} ${suffix}`, price: 70, condition: 'new' } });
    await prisma.listing.createMany({ data: [
      { ...base, title: `${product} ${suffix}`, price: 30, city: 'Jeddah' },
      { ...base, title: `${product} ${suffix}`, price: 40, category: 'computers' },
      { ...base, title: `${product} ${suffix}`, price: 20, status: 'draft' },
      { ...base, title: `Other ${suffix}`, description: `description-only-${suffix} ${product}` },
    ] });
    const filtered = await repository.listPublicMarketplaceListings({ query, category: 'mobile_phones', city: 'Riyadh',
      condition: 'used', minPrice: 40, maxPrice: 60, yearMin: 2024, yearMax: 2026, mileageMin: 10000, mileageMax: 15000 });
    assert.deepEqual(filtered.map(item => item.id), [first.id]);
    const filters = { query, city: 'Riyadh', category: 'mobile_phones', sort: 'cheapest' as const, limit: 1, take: 1 };
    assert.deepEqual((await repository.listPublicMarketplaceListings(filters)).map(item => item.id), [first.id]);
    assert.deepEqual((await repository.listPublicMarketplaceListings({ ...filters, page: 2 })).map(item => item.id), [second.id]);
    assert.deepEqual(await repository.listPublicMarketplaceListings({ query: `description-only-${suffix}` }), []);
    assert.deepEqual(await repository.listPublicMarketplaceListings({ query: "%' OR 1=1 --" }), []);
    assert.equal(analyze.mock.callCount(), 0);
    assert.equal(peek.mock.callCount(), 0);
  } finally {
    await prisma.listing.deleteMany({ where: { sellerId } });
    await prisma.user.deleteMany({ where: { id: sellerId } });
    await prisma.$disconnect();
    if (previous === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    else process.env.SMARTSTORE_MARKETPLACE_STORE = previous;
  }
});

test('public listing filters combine category, brand, model, city, condition and accurate numeric ranges', async t => {
  if (!shouldRunDatabaseIntegration()) return t.skip('Requires the isolated PostgreSQL test database.');
  const { prisma } = await import('@/lib/db/prisma');
  const { GET } = await import('@/app/api/marketplace/listings/route');
  const tag = `filter-${crypto.randomUUID()}`;
  const sellerId = `public-filters-${tag}`;
  const previous = process.env.SMARTSTORE_MARKETPLACE_STORE;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  t.after(async () => {
    await prisma.listing.deleteMany({ where: { sellerId } });
    await prisma.user.deleteMany({ where: { id: sellerId } });
    await prisma.$disconnect();
    if (previous === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    else process.env.SMARTSTORE_MARKETPLACE_STORE = previous;
  });
  await prisma.user.create({ data: { id: sellerId, email: `${sellerId}@example.test` } });
  const title = `${tag} كامري`;
  const base = {
    sellerId, title, category: 'cars', city: 'الرياض', status: 'published' as const, condition: 'used' as const, price: 80000,
    attributes: { marketplaceCategoryOption: 'toyota', marketplaceCarModel: 'camry', year: '٢٠٢٤', mileage: '١٬١٢٣٬٠٠٠' },
    firstPublishedAt: new Date('2025-01-01'), updatedAt: new Date('2025-12-01'),
  };
  const exact = await prisma.listing.create({ data: { ...base } });
  const newer = await prisma.listing.create({ data: {
    ...base, title: `${title} للبيع`, city: 'جدة', condition: 'like_new', price: 70000,
    firstPublishedAt: new Date('2025-02-01'), updatedAt: new Date('2025-03-01'),
    attributes: { ...base.attributes, mileage: '١٢٬٠٠٠' },
  } });
  const model = await prisma.listing.create({ data: {
    ...base, title: `عرض ${title}`, attributes: { ...base.attributes, marketplaceCarModel: 'corolla', mileage: 25000 },
  } });
  await prisma.listing.createMany({ data: [
    { ...base, title: `إعلان ${title}`, category: 'mobile_phones', attributes: {} },
    { ...base, title: `إعلان ${title}`, city: 'الدمام', attributes: { ...base.attributes, marketplaceCategoryOption: 'nissan', marketplaceCarModel: 'patrol' } },
    { ...base, title: `${title} 12024000`, attributes: { ...base.attributes, year: '' } },
    { ...base, title: `على السوم ${title}`, priceMode: 'bid' },
    { ...base, title: `مسودة ${title}`, status: 'draft' },
  ] });
  async function search(params: Record<string, string>) {
    const response = await GET(new Request(`https://example.test/api/marketplace/listings?${new URLSearchParams({ q: tag, ...params })}`));
    assert.equal(response.status, 200);
    const body = await response.json() as { listings: { id: string }[] };
    return body.listings.map(listing => listing.id);
  }
  const camry = { category: 'cars', categoryOption: 'toyota', carModel: 'camry' };
  assert.deepEqual(await search({
    ...camry, city: 'الرياض', condition: 'used', minPrice: '80000', maxPrice: '80000',
    yearMin: '2024', yearMax: '2024', mileageMin: '1123000', mileageMax: '1123000',
  }), [exact.id]);
  assert.deepEqual(await search({ category: 'cars', categoryOption: 'toyota', carModel: 'corolla' }), [model.id]);
  const group = await search({ categories: 'cars,mobile_phones', city: 'الرياض' });
  assert.ok(group.includes(exact.id) && group.includes(model.id));
  assert.equal(group.length, 5);
  assert.equal((await search({ ...camry, sort: 'newest' }))[0], newer.id);
  assert.equal((await search({ ...camry, sort: 'cheapest' }))[0], newer.id);
  assert.equal((await search({ ...camry, sort: 'best_condition' }))[0], newer.id);
  assert.equal((await search({ ...camry, sort: 'lowest_mileage' }))[0], newer.id);
  assert.equal((await search({ ...camry, q: title, sort: 'best_match' }))[0], exact.id);
  assert.equal((await search({ ...camry, sort: 'cheapest' })).length, 4);
  for (const query of ['minPrice=', 'minPrice=5&maxPrice=4', 'yearMin=2025&yearMax=2024', 'mileageMin=2&maxPrice=1&mileageMax=1']) {
    assert.equal((await GET(new Request(`https://example.test/api/marketplace/listings?${query}`))).status, 400);
  }
});

test('database manual title category and option survive save, description edits and reopening without reclassification', async t => {
  if (!shouldRunDatabaseIntegration()) {
    t.skip('Set DATABASE_URL and run pnpm test:db:integration to exercise a real database.');
    return;
  }
  const { prisma } = await import('@/lib/db/prisma');
  const repository = await import('@/agent/marketplace/repository');
  const { listingCategoryClassifier } = await import('@/agent/marketplace/listing-category-model');
  const suffix = crypto.randomUUID();
  const seller = { id: `manual-title-${suffix}`, email: `manual-title-${suffix}@example.test` };
  const previous = process.env.SMARTSTORE_MARKETPLACE_STORE;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  const conflicting = textAnalysis({ category: 'computers' });
  const analyzed: string[] = [];
  t.mock.method(marketplaceTextAnalyzer, 'analyze', async (text: string) => { analyzed.push(text); return conflicting; });
  t.mock.method(marketplaceTextAnalyzer, 'peek', () => conflicting);
  const classify = t.mock.method(listingCategoryClassifier, 'suggest', async () => { throw new Error('Do not reclassify an accepted manual category'); });
  try {
    const listing = await repository.createHistoricalListingForTests(seller, { category: 'watches_accessories', autoCategory: false,
      title: 'نظارة شمسية', description: 'النظارة للبيع والحاسب المذكور ليس للبيع.',
      attributes: { marketplaceCategoryOption: 'eyewear' } });
    const saved = await prisma.listing.findUniqueOrThrow({ where: { id: listing.id } });
    assert.equal(saved.category, 'watches_accessories');
    assert.equal((saved.attributes as Record<string, unknown>).marketplaceCategoryOption, 'eyewear');
    assert.equal(saved.status, 'draft');
    assert.equal(analyzed.length, 0, 'manual save does not analyze text');
    await repository.updateListingForSeller(listing.id, seller.id, { description: 'وصف معدل للنظارة، وليس للحاسب.' });
    const reopened = await repository.getListing(listing.id);
    assert.equal(reopened?.category, 'watches_accessories');
    assert.equal(reopened?.attributes.marketplaceCategoryOption, 'eyewear');
    assert.equal(reopened?.description, 'وصف معدل للنظارة، وليس للحاسب.');
    assert.equal(classify.mock.callCount(), 0);
  } finally {
    await prisma.listing.deleteMany({ where: { sellerId: seller.id } });
    await prisma.user.deleteMany({ where: { id: seller.id } });
    await prisma.$disconnect();
    if (previous === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    else process.env.SMARTSTORE_MARKETPLACE_STORE = previous;
  }
});

test('database moderation inbox does not expose pending listings as an untracked review queue', async t => {
  if (!shouldRunDatabaseIntegration()) {
    t.skip('Set DATABASE_URL and run pnpm test:db:integration to exercise a real database.');
    return;
  }
  const { prisma } = await import('@/lib/db/prisma');
  const repository = await import('@/agent/marketplace/repository');
  const { listReportNotifications } = await import('@/lib/admin/report-notifications');
  const suffix = crypto.randomUUID();
  const seller = { id: `review-seller-${suffix}`, email: `review-seller-${suffix}@example.test` };
  const previous = process.env.SMARTSTORE_MARKETPLACE_STORE;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  t.mock.method(marketplaceTextAnalyzer, 'analyze', async () => textAnalysis());
  t.mock.method(marketplaceTextAnalyzer, 'peek', () => textAnalysis());
  try {
    await prisma.user.create({ data: seller });
    const listing = await prisma.listing.create({ data: { sellerId: seller.id, category: 'other', title: 'Review fixture',
      status: 'published', compliance: { decision: 'allow', reasons: [] } } });
    const queued = async () => (await repository.listModerationQueuePage({ limit: 48 })).listings.length > 0;
    assert.equal(await queued(), false);
    await prisma.listing.update({ where: { id: listing.id }, data: {
      status: 'pending', compliance: { decision: 'allow', humanDecision: 'block', reasons: [] },
    } });
    assert.equal(await queued(), false);
    await repository.updateListingForSeller(listing.id, seller.id, { title: 'Edited during review' });
    assert.equal(await queued(), false);
    const inbox = await listReportNotifications(1, 100);
    assert.ok(!inbox.notifications.some(item => item.listingId === listing.id));
    assert.equal((await repository.setListingStatusForSeller(listing.id, seller.id, 'published'))?.status, 'pending');
    assert.equal(await queued(), false);
    await repository.updateListingForSeller(listing.id, seller.id, { title: 'Seller cannot bypass rejection' });
    assert.equal((await repository.setListingStatusForSeller(listing.id, seller.id, 'published'))?.status, 'pending');
  } finally {
    await prisma.listing.deleteMany({ where: { sellerId: seller.id } });
    await prisma.user.deleteMany({ where: { id: seller.id } });
    await prisma.$disconnect();
    if (previous === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    else process.env.SMARTSTORE_MARKETPLACE_STORE = previous;
  }
});

test('database concurrent confirmed submissions create one record without model calls or reviews', async t => {
  if (!shouldRunDatabaseIntegration()) {
    t.skip('Set DATABASE_URL and run pnpm test:db:integration to exercise a real database.');
    return;
  }
  const { prisma } = await import('@/lib/db/prisma');
  const repository = await import('@/agent/marketplace/repository');
  const suffix = crypto.randomUUID();
  const seller = { id: `submission-replay-${suffix}`, email: `submission-replay-${suffix}@example.test` };
  const analyze = t.mock.method(marketplaceTextAnalyzer, 'analyze', async () => {
    throw new Error('Publication must not ask a model to create a listing');
  });
  const previous = process.env.SMARTSTORE_MARKETPLACE_STORE;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  try {
    const input = { category: 'other', title: 'Concurrent submission', description: 'A local test listing', city: 'Riyadh', price: 100 };
    const results = await Promise.all(Array.from({ length: 4 }, () => repository.createListingSubmission(seller, input, 0, suffix)));
    assert.equal(new Set(results.map(item => item.id)).size, 1);
    assert.ok(results.every(item => item.status === 'submitting' && item.compliance.decision === 'allow'));
    assert.equal(await prisma.listing.count({ where: { sellerId: seller.id } }), 1);
    const listingId = results[0].id;
    assert.equal(await prisma.report.count({ where: { listingId } }), 0);
    const replay = await repository.createListingSubmission(seller, { ...input, title: 'Different retry wording' }, 0, suffix);
    assert.equal(replay.id, listingId);
    assert.equal(replay.title, input.title);
    assert.equal(analyze.mock.callCount(), 0);
  } finally {
    await prisma.listing.deleteMany({ where: { sellerId: seller.id } });
    await prisma.user.deleteMany({ where: { id: seller.id } });
    await prisma.$disconnect();
    if (previous === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    else process.env.SMARTSTORE_MARKETPLACE_STORE = previous;
  }
});

test('future first-publication timestamps survive concurrent publish, edits and republication without enrolling legacy rows', async (t) => {
  if (!shouldRunDatabaseIntegration()) {
    t.skip('Set DATABASE_URL and run pnpm test:db:integration to exercise a real database.');
    return;
  }
  const previous = process.env.SMARTSTORE_MARKETPLACE_STORE;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  const suffix = crypto.randomUUID();
  const seller = { id: `publication-seller-${suffix}`, email: `publication-${suffix}@smartstore.local` };
  const { prisma } = await import('@/lib/db/prisma');
  try {
    const repository = await import('@/agent/marketplace/repository');
    const listing = await repository.createHistoricalListingForTests(seller, { category: 'other', title: 'Desk' });
    assert.equal(listing.firstPublicationTracked, true);
    assert.equal(listing.firstPublishedAt, undefined);
    await prisma.listingImage.create({ data: {
      listingId: listing.id, originalUrl: 'https://example.com/desk.webp',
      displayUrl: 'https://example.com/desk.webp', thumbnailUrl: 'https://example.com/desk.webp',
      status: 'approved', qualityScore: 95,
    } });
    const results = await Promise.all(Array.from({ length: 4 }, () =>
      repository.setListingStatusForSeller(listing.id, seller.id, 'published')));
    const firstPublishedAt = results[0]!.firstPublishedAt;
    assert.ok(firstPublishedAt);
    assert.ok(results.every(result => result?.firstPublishedAt === firstPublishedAt));
    await repository.updateListingForSeller(listing.id, seller.id, { title: 'Updated desk' });
    await repository.setListingStatusForSeller(listing.id, seller.id, 'paused');
    const republished = await repository.setListingStatusForSeller(listing.id, seller.id, 'published');
    assert.equal(republished?.firstPublishedAt, firstPublishedAt);
    assert.equal(republished?.createdAt, listing.createdAt);

    const legacy = await prisma.listing.create({ data: {
      sellerId: seller.id, category: 'other', title: 'Legacy desk', status: 'paused',
      compliance: { decision: 'allow', reasons: [] },
      images: { create: {
        originalUrl: 'https://example.com/old.webp', displayUrl: 'https://example.com/old.webp',
        thumbnailUrl: 'https://example.com/old.webp', status: 'approved', qualityScore: 95,
      } },
    } });
    assert.equal(legacy.firstPublicationTracked, false);
    const legacyPublished = await repository.setListingStatusForSeller(legacy.id, seller.id, 'published');
    assert.equal(legacyPublished?.firstPublishedAt, undefined);
    assert.equal(legacyPublished?.firstPublicationTracked, false);
    const feed = await repository.listMarketplaceListings({ take: 80 });
    const newIndex = feed.findIndex(item => item.id === listing.id);
    const legacyIndex = feed.findIndex(item => item.id === legacy.id);
    if (legacyIndex !== -1) assert.ok(newIndex !== -1 && newIndex < legacyIndex);
  } finally {
    await prisma.listing.deleteMany({ where: { sellerId: seller.id } });
    await prisma.user.deleteMany({ where: { id: seller.id } });
    await prisma.$disconnect();
    if (previous === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    else process.env.SMARTSTORE_MARKETPLACE_STORE = previous;
  }
});

function createImage(index: number, listingId: string): ListingImage {
  return {
    id: `db-integration-image-${Date.now()}-${index}`,
    listingId,
    originalUrl: `https://example.com/db-integration-${index}.jpg`,
    displayUrl: `https://example.com/db-integration-${index}.jpg`,
    thumbnailUrl: `https://example.com/db-integration-${index}.jpg`,
    isPrimary: false,
    qualityScore: 95,
    status: 'approved',
    enhancements: [],
  };
}

test('database listing reports remain unique under concurrent requests', async (t) => {
  if (!shouldRunDatabaseIntegration()) {
    t.skip('Set DATABASE_URL and run pnpm test:db:integration to exercise a real database.');
    return;
  }
  const previous = process.env.SMARTSTORE_MARKETPLACE_STORE;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  const suffix = crypto.randomUUID();
  const seller = { id: `report-seller-${suffix}`, email: `seller-${suffix}@smartstore.local` };
  const buyer = `report-buyer-${suffix}`;
  const { prisma } = await import('@/lib/db/prisma');
  let listingId: string | undefined;
  try {
    const repository = await import('@/agent/marketplace/repository');
    const listing = await repository.createHistoricalListingForTests(seller, { category: 'other', title: 'Desk' });
    listingId = listing.id;
    await prisma.listing.update({ where: { id: listing.id }, data: { status: 'published' } });
    await prisma.user.upsert({ where: { id: buyer }, update: {}, create: { id: buyer, email: `${buyer}@smartstore.local` } });
    const results = await Promise.all(Array.from({ length: 6 }, () =>
      repository.reportListing(listing.id, buyer, 'fraud')));
    assert.equal(new Set(results.map(result => result.report?.id)).size, 1);
    assert.equal(await prisma.report.count({ where: { listingId, reporterId: buyer } }), 1);
    assert.equal(await repository.hasReportedListing(listing.id, buyer), true);
    await prisma.report.updateMany({ where: { listingId, reporterId: buyer }, data: { status: 'dismissed' } });
    assert.equal(await repository.hasReportedListing(listing.id, buyer), false);
    const followup = await repository.reportListing(listing.id, buyer, 'fraud');
    assert.equal(followup.alreadyReported, false);
    assert.notEqual(followup.report?.id, results[0].report?.id);
    assert.equal(await prisma.report.count({ where: { listingId, reporterId: buyer, status: 'open' } }), 1);
    const followupCase = await prisma.evidenceCase.findUniqueOrThrow({
      where: { sourceType_sourceId: { sourceType: 'Report', sourceId: followup.report!.id } },
    });
    assert.equal((followupCase.snapshot as { sharedCaseId?: string }).sharedCaseId, 'Report:' + results[0].report!.id);
  } finally {
    if (listingId) {
      // Release this fixture's dependent reports before their shared capture.
      const cases = await prisma.evidenceCase.findMany({ where: { listingId }, select: { id: true, snapshot: true } });
      for (const dependent of [true, false]) {
        const ids = cases.filter(item => Boolean((item.snapshot as { sharedCaseId?: string }).sharedCaseId) === dependent)
          .map(item => item.id);
        if (!ids.length) continue;
        const where = { id: { in: ids } };
        await prisma.evidenceCase.updateMany({ where, data: { status: 'disposing' } });
        await prisma.evidenceEvent.deleteMany({ where: { caseId: { in: ids } } });
        await prisma.evidenceAsset.deleteMany({ where: { caseId: { in: ids } } });
        await prisma.evidenceCase.updateMany({ where, data: {
          status: 'disposed', snapshot: {}, snapshotHash: '', participantIds: [], conversationIds: [], listingId: null,
        } });
        await prisma.evidenceCase.deleteMany({ where });
      }
      await prisma.listing.deleteMany({ where: { id: listingId } });
    }
    await prisma.user.deleteMany({ where: { id: { in: [seller.id, buyer] } } });
    await prisma.$disconnect();
    if (previous === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    else process.env.SMARTSTORE_MARKETPLACE_STORE = previous;
  }
});

test('database image writes keep listing images within the hard limit under concurrency', async (t) => {
  if (!shouldRunDatabaseIntegration()) {
    t.skip('Set DATABASE_URL and run pnpm test:db:integration to exercise a real database.');
    return;
  }

  const env = process.env as Record<string, string | undefined>;
  const previousStore = env.SMARTSTORE_MARKETPLACE_STORE;
  const previousImageLimit = env.SMARTSTORE_MAX_IMAGES_PER_LISTING;
  const seller = {
    id: `db-integration-seller-${Date.now()}`,
    email: `db-integration-${Date.now()}@smartstore.local`,
  };
  let listingId: string | null = null;

  env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  env.SMARTSTORE_MAX_IMAGES_PER_LISTING = String(hardMaxListingImages);

  try {
    const [{ prisma }, repository] = await Promise.all([
      import('@/lib/db/prisma'),
      import('@/agent/marketplace/repository'),
    ]);
    const listing = await repository.createHistoricalListingForTests(seller, {
      category: 'cars',
      title: 'DB integration image limit listing',
      description: 'Synthetic listing used by the optional database integration test.',
      city: 'Riyadh',
      price: 1000,
    });
    listingId = listing.id;

    await Promise.all(
      Array.from({ length: hardMaxListingImages + 6 }, (_, index) =>
        repository.addListingImageForSeller(
          listing.id,
          seller.id,
          createImage(index, listing.id),
        ),
      ),
    );

    const updated = await repository.getListing(listing.id);

    assert.equal(updated?.images.length, hardMaxListingImages);
    assert.equal(
      updated?.images.filter((image) => image.isPrimary).length,
      1,
    );

    await prisma.$disconnect();
  } finally {
    try {
      const { prisma } = await import('@/lib/db/prisma');

      if (listingId) {
        await prisma.listing.deleteMany({ where: { id: listingId } });
      }

      await prisma.user.deleteMany({ where: { id: seller.id } });
      await prisma.$disconnect();
    } finally {
      if (previousStore === undefined) {
        delete env.SMARTSTORE_MARKETPLACE_STORE;
      } else {
        env.SMARTSTORE_MARKETPLACE_STORE = previousStore;
      }

      if (previousImageLimit === undefined) {
        delete env.SMARTSTORE_MAX_IMAGES_PER_LISTING;
      } else {
        env.SMARTSTORE_MAX_IMAGES_PER_LISTING = previousImageLimit;
      }
    }
  }
});

test('database favorite toggles keep the counter consistent under concurrency', async (t) => {
  if (!shouldRunDatabaseIntegration()) {
    t.skip('Set DATABASE_URL and run pnpm test:db:integration to exercise a real database.');
    return;
  }

  const env = process.env as Record<string, string | undefined>;
  const previousStore = env.SMARTSTORE_MARKETPLACE_STORE;
  const seller = {
    id: `db-integration-favorite-seller-${Date.now()}`,
    email: `db-integration-favorite-seller-${Date.now()}@smartstore.local`,
  };
  const buyer = {
    id: `db-integration-favorite-buyer-${Date.now()}`,
    email: `db-integration-favorite-buyer-${Date.now()}@smartstore.local`,
  };
  let listingId: string | null = null;

  env.SMARTSTORE_MARKETPLACE_STORE = 'database';

  try {
    const [{ prisma }, repository] = await Promise.all([
      import('@/lib/db/prisma'),
      import('@/agent/marketplace/repository'),
    ]);
    const listing = await repository.createHistoricalListingForTests(seller, {
      category: 'cars',
      title: 'DB integration favorite race listing',
      description: 'Synthetic listing used by the optional favorite race test.',
      city: 'Riyadh',
      price: 1000,
    });
    listingId = listing.id;

    await repository.addListingImageForSeller(
      listing.id,
      seller.id,
      createImage(1, listing.id),
    );
    await repository.setListingStatusForSeller(
      listing.id,
      seller.id,
      'published',
    );

    await Promise.all([
      repository.toggleFavoriteListing(listing.id, buyer),
      repository.toggleFavoriteListing(listing.id, buyer),
    ]);

    const [favoriteCount, updatedListing] = await Promise.all([
      prisma.favorite.count({ where: { listingId: listing.id } }),
      repository.getListing(listing.id),
    ]);

    assert.equal(favoriteCount, 0);
    assert.equal(updatedListing?.favoriteCount, favoriteCount);

    await prisma.$disconnect();
  } finally {
    try {
      const { prisma } = await import('@/lib/db/prisma');

      if (listingId) {
        await prisma.listing.deleteMany({ where: { id: listingId } });
      }

      await prisma.user.deleteMany({
        where: { id: { in: [seller.id, buyer.id] } },
      });
      await prisma.$disconnect();
    } finally {
      if (previousStore === undefined) {
        delete env.SMARTSTORE_MARKETPLACE_STORE;
      } else {
        env.SMARTSTORE_MARKETPLACE_STORE = previousStore;
      }
    }
  }
});
