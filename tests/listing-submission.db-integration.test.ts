import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { PATCH as adminUpdate } from '@/app/api/admin/listings/[listingId]/route';
import { POST } from '@/app/api/marketplace/listings/route';
import { PATCH } from '@/app/api/marketplace/listings/[listingId]/route';
import { GET as myListings } from '@/app/api/marketplace/me/listings/route';
import { createSignedSession } from '@/lib/auth/session';
import { prisma } from '@/lib/db/prisma';

test('PostgreSQL seller filters include later review decisions and exclude other sellers', async t => {
  const database = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : null;
  if (process.env.SMARTSTORE_DB_INTEGRATION !== '1' || !database ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(database.hostname) ||
    !/^\/smartstore_(?:codex_)?test$/.test(database.pathname)) {
    return t.skip('Requires a disposable local PostgreSQL test database.');
  }
  const sellerId = 'seller-filter-' + randomUUID();
  const owner = { id: sellerId, email: sellerId + '@example.test' };
  const stranger = { id: sellerId + '-other', email: sellerId + '-other@example.test' };
  t.after(async () => {
    await prisma.user.deleteMany({ where: { id: { in: [owner.id, stranger.id] } } });
  });
  await prisma.user.createMany({ data: [owner, stranger] });
  await prisma.listing.createMany({ data: [
    { sellerId, category: 'other', status: 'published', updatedAt: new Date(3000) },
    { sellerId, category: 'other', status: 'pending', updatedAt: new Date(2000) },
    { sellerId, category: 'other', status: 'rejected', updatedAt: new Date(1000) },
    { sellerId: stranger.id, category: 'other', status: 'pending' },
    { sellerId: stranger.id, category: 'other', status: 'rejected' },
  ] });
  const read = async (page = 1) => {
    const response = await myListings(new Request('http://localhost/api/marketplace/me/listings?limit=1&page=' + page, {
      headers: { authorization: 'Bearer ' + createSignedSession(owner) },
    }));
    assert.equal(response.status, 200);
    return response.json();
  };
  const first = await read();
  assert.equal(first.listings.length, 1);
  assert.equal(first.listings[0].status, 'published');
  assert.deepEqual(first.reviewStatuses.sort(), ['pending', 'rejected']);
  const second = await read(2);
  assert.equal(second.listings[0].status, 'pending');
  assert.equal(second.reviewStatuses, undefined);
  assert.equal((await read(3)).listings[0].status, 'rejected');
  await prisma.listing.updateMany({ where: { sellerId, status: 'pending' }, data: { status: 'published' } });
  assert.deepEqual((await read()).reviewStatuses, ['rejected']);
  await prisma.listing.updateMany({ where: { sellerId, status: 'rejected' }, data: { status: 'deleted' } });
  assert.deepEqual((await read()).reviewStatuses, []);
});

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


async function checkConcurrentWrites(t: TestContext, directUploads: boolean) {
  const database = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : null;
  if (process.env.SMARTSTORE_DB_INTEGRATION !== '1' || !database ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(database.hostname) ||
    !/^\/smartstore_(?:codex_)?test$/.test(database.pathname)) {
    return t.skip('Requires a disposable local PostgreSQL test database.');
  }
  const owner = 'creation-guard-db-' + randomUUID();
  const actor = { id: owner, email: owner + '@example.test' };
  const authorization = 'Bearer ' + createSignedSession(actor);
  const previousDirectUploads = process.env.SMARTSTORE_DIRECT_IMAGE_UPLOADS;
  process.env.SMARTSTORE_DIRECT_IMAGE_UPLOADS = String(directUploads);
  t.after(async () => {
    if (previousDirectUploads === undefined) delete process.env.SMARTSTORE_DIRECT_IMAGE_UPLOADS;
    else process.env.SMARTSTORE_DIRECT_IMAGE_UPLOADS = previousDirectUploads;
    await prisma.apiIdempotencyKey.deleteMany({ where: { actorKey: { startsWith: owner } } });
    await prisma.user.deleteMany({ where: { id: owner } });
  });

  await prisma.user.create({ data: actor });
  const request = (method: 'POST' | 'PATCH', key: string, body: object) => new Request('http://localhost/api/marketplace/listings', {
    method, headers: { authorization, 'content-type': 'application/json', 'idempotency-key': key },
    body: JSON.stringify(body),
  });
  const action = (listingId: string, value: string) => PATCH(request('PATCH', value + '-test-key', { action: value }),
    { params: Promise.resolve({ listingId }) });
  const save = (key: string) => POST(request('POST', key, { action: 'save_draft', title: 'Concurrent draft' }));
  const drafts = await Promise.all([save('draft-1'), save('draft-2')]);
  assert.deepEqual(drafts.map(response => response.status).sort(), [201, 409]);
  const rejectedIndex = drafts.findIndex(response => response.status === 409);
  const { listing: draft } = await drafts[1 - rejectedIndex].json();
  const conflict = await drafts[rejectedIndex].json();
  assert.equal(conflict.error, 'listing_draft_limit_reached');
  assert.deepEqual(conflict.existingDraft, { id: draft.id, title: 'Concurrent draft' });
  assert.equal((await action(draft.id, 'delete_draft')).status, 200);
  const replacement = await save('draft-' + (rejectedIndex + 1));
  assert.equal(replacement.status, 201);
  const { listing: savedDraft } = await replacement.json();

  const data = { action: 'publish', imageCount: 0, category: 'furniture', title: 'Desk',
    description: 'Solid wood desk', city: 'Riyadh', price: 100 };
  const submissions = await Promise.all(['submission-1', 'submission-2'].map(key => POST(request('POST', key, data))));
  assert.deepEqual(submissions.map(response => response.status), [201, 201]);
  const ids = (await Promise.all(submissions.map(response => response.json()))).map(result => result.listing.id as string);
  const publications = await Promise.all(ids.map(id => action(id, 'publish')));
  assert.deepEqual(publications.map(response => response.status).sort(), [200, 409]);
  const blocked = publications.findIndex(response => response.status === 409);
  assert.equal((await publications[blocked].json()).error, 'listing_publication_cooldown');
  const first = ids[1 - blocked];
  const next = ids[blocked];
  assert.equal((await action(first, 'delete_draft')).status, 404);
  assert.equal((await prisma.listing.findUniqueOrThrow({ where: { id: first } })).status, 'published');
  assert.equal((await action(first, 'delete')).status, 200);
  assert.equal((await action(next, 'publish')).status, 409);
  const update = await PATCH(request('PATCH', 'edit-during-cooldown', { title: 'Edited in cooldown' }),
    { params: Promise.resolve({ listingId: savedDraft.id }) });
  assert.equal(update.status, 200);
  assert.equal((await update.json()).listing.title, 'Edited in cooldown');
  assert.equal((await action(savedDraft.id, 'delete')).status, 200);
  const duringCooldown = await Promise.all([save('cooldown-draft-1'), save('cooldown-draft-2')]);
  assert.deepEqual(duringCooldown.map(response => response.status).sort(), [201, 409]);
  assert.equal((await duringCooldown.find(response => response.status === 409)!.json()).error, 'listing_draft_limit_reached');
  assert.equal(await prisma.listing.count({ where: { sellerId: owner, firstPublishedAt: { not: null } } }), 1);
  await prisma.listing.update({ where: { id: first }, data: { firstPublishedAt: new Date(Date.now() - 6 * 60 * 60 * 1_000) } });
  assert.equal((await action(next, 'publish')).status, 200);
}

test('PostgreSQL serializes competing drafts and first publications (direct uploads off)', t => checkConcurrentWrites(t, false));
test('PostgreSQL serializes competing drafts and first publications (direct uploads on)', t => checkConcurrentWrites(t, true));
