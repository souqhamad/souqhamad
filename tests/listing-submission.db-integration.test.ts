import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { PATCH as adminUpdate } from '@/app/api/admin/listings/[listingId]/route';
import { POST } from '@/app/api/marketplace/listings/route';
import { PATCH } from '@/app/api/marketplace/listings/[listingId]/route';
import { createSignedSession } from '@/lib/auth/session';
import { prisma } from '@/lib/db/prisma';

test('PostgreSQL enforces confirmed publication, same-key replay and the submitted photo count', async t => {
  const database = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : null;
  if (process.env.SMARTSTORE_DB_INTEGRATION !== '1' || !database ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(database.hostname) ||
    !/^\/smartstore_(?:codex_)?test$/.test(database.pathname)) {
    return t.skip('Requires a disposable local PostgreSQL test database.');
  }
  const owner = 'submission-db-' + randomUUID();
  const actor = { id: owner, email: owner + '@example.test' };
  const authorization = 'Bearer ' + createSignedSession(actor);
  const moderator = { id: owner + '-staff', email: owner + '-staff@example.test', role: 'moderator' as const };
  t.after(async () => {
    await prisma.apiIdempotencyKey.deleteMany({ where: { actorKey: { startsWith: owner } } });
    await prisma.user.deleteMany({ where: { id: { in: [owner, moderator.id] } } });
  });

  await prisma.user.create({ data: moderator });
  const request = (method: 'POST' | 'PATCH', body: object) => new Request('http://localhost/api/marketplace/listings', {
    method, headers: { authorization, 'content-type': 'application/json', 'idempotency-key': 'listing-test-operation' },
    body: JSON.stringify(body),
  });
  assert.equal((await POST(request('POST', {}))).status, 400);
  assert.equal(await prisma.listing.count({ where: { sellerId: owner } }), 0);
  const manual = await POST(request('POST', { action: 'save_draft', title: 'Incomplete draft' }));
  assert.equal(manual.status, 201);
  const savedDraft = (await manual.json()).listing;
  assert.equal(savedDraft.status, 'draft');
  assert.equal((await prisma.listing.findUniqueOrThrow({ where: { id: savedDraft.id } })).status, 'draft');
  assert.equal((await (await POST(request('POST', { action: 'save_draft', title: 'Incomplete draft' }))).json()).listing.id, savedDraft.id);

  const body = { action: 'publish', imageCount: 1, category: 'animals',
    title: 'Sheep', description: 'Farm sheep', city: 'Riyadh', price: 120, priceMode: 'negotiable',
    condition: 'new', attributes: { marketplaceCategoryOption: 'sheep' } };
  const response = await POST(request('POST', body));
  assert.equal(response.status, 201);
  const { listing } = await response.json();
  const context = { params: Promise.resolve({ listingId: listing.id }) };
  assert.equal(listing.status, 'submitting');
  assert.equal(listing.price, 120);
  assert.equal(listing.priceMode, 'negotiable');
  assert.equal(listing.condition, undefined);
  assert.equal((await (await POST(request('POST', body))).json()).listing.id, listing.id);
  assert.equal(await prisma.listing.count({ where: { sellerId: owner } }), 2);
  assert.equal((await PATCH(request('PATCH', { action: 'publish' }), context)).status, 409);
  const staffRequest = (status: string) => new Request('http://localhost/api/admin/listings/' + listing.id, {
    method: 'PATCH', headers: { authorization: 'Bearer ' + createSignedSession(moderator),
      'content-type': 'application/json' }, body: JSON.stringify({ status }),
  });
  assert.equal((await adminUpdate(staffRequest('draft'), context)).status, 400);
  assert.equal((await adminUpdate(staffRequest('published'), context)).status, 409);

  await prisma.listingImage.create({ data: {
    listingId: listing.id, status: 'approved', isPrimary: true, qualityScore: 100,
    originalUrl: '/test.webp', displayUrl: '/test.webp', thumbnailUrl: '/test.webp',
  } });
  assert.equal((await PATCH(request('PATCH', { action: 'publish' }), context)).status, 200);
  const published = await prisma.listing.findUniqueOrThrow({ where: { id: listing.id } });
  assert.equal(published.status, 'published');
  assert.equal(published.price?.toNumber(), 120);
  assert.equal(published.priceMode, 'negotiable');
  assert.equal(published.condition, null);
  assert.equal(published.submissionImageCount, null);
  assert.ok(published.firstPublishedAt);
});
