import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { POST } from '@/app/api/marketplace/listings/route';
import { GET as myListings } from '@/app/api/marketplace/me/listings/route';
import { PATCH } from '@/app/api/marketplace/listings/[listingId]/route';
import { addListingImageForSeller, getListing, listSellerListings, setListingModerationStatus } from '@/agent/marketplace/repository';
import { createSessionCookie, createSignedSession } from '@/lib/auth/session';
import { ListingPrice } from '@/components/saudi-riyal-amount';

const details = { category: 'furniture', title: 'كرسي خشبي', description: 'كرسي نظيف بحالة جيدة', city: 'الرياض', price: 120 };
function request(method: 'POST' | 'PATCH', owner: string, body: object, key?: string) {
  return new Request('http://localhost/api/marketplace/listings', {
    method,
    headers: { cookie: createSessionCookie({ id: owner, email: owner + '@example.test' }),
      'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
    body: JSON.stringify(body),
  });
}

test('the former draft write and incomplete publication create no listing', async () => {
  const owner = 'no-draft-listing-test';
  assert.equal((await POST(request('POST', owner, {}))).status, 400);
  assert.equal((await POST(request('POST', owner, details))).status, 400);
  assert.equal((await POST(request('POST', owner, { action: 'publish', imageCount: 0, ...details, title: '' }))).status, 400);
  assert.deepEqual(await listSellerListings(owner), []);
});

test('the released mobile editor can initialize a photo draft and publish it through the legacy manual request', async () => {
  const owner = 'legacy-mobile-listing-owner';
  const token = createSignedSession({ id: owner, email: owner + '@example.test' });
  const createKey = 'd982593d-4828-42eb-ae1c-afadc9a84696';
  const publishKey = 'f3fb4e7e-11f0-4521-aed2-8a9ac23c345e';
  const send = (method: 'POST' | 'PATCH', body: object, key: string) =>
    new Request('http://localhost/api/marketplace/listings', {
      method,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify(body),
    });

  assert.equal((await POST(send('POST', {}, 'not-a-native-operation-key'))).status, 400);
  const cookieOnly = request('POST', owner, {}, createKey);
  cookieOnly.headers.set('authorization', 'Bearer invalid');
  assert.equal((await POST(cookieOnly)).status, 400);
  assert.equal((await POST(send('POST', { action: 'save_draft' }, createKey))).status, 400);
  assert.equal((await POST(send('POST', { messages: [] }, createKey))).status, 400);
  const initialized = await POST(send('POST', {}, createKey));
  assert.equal(initialized.status, 201);
  const { listing } = await initialized.json();
  assert.equal(listing.status, 'draft');
  assert.equal(listing.sellerId, owner);
  assert.equal(await getListing(listing.id, { publicOnly: true }), null);
  assert.equal((await (await POST(send('POST', {}, createKey))).json()).listing.id, listing.id);

  const context = { params: Promise.resolve({ listingId: listing.id }) };
  const edit = await PATCH(send('PATCH', { ...details, price: 'negotiable' }, createKey), context);
  assert.equal(edit.status, 200);
  const publish = await PATCH(send('PATCH', { action: 'publish' }, publishKey), context);
  assert.equal(publish.status, 200);
  assert.equal((await getListing(listing.id, { publicOnly: true }))?.price, 'negotiable');
});

test('an explicit manual save keeps an incomplete draft private and supports publication after editing', async () => {
  const owner = 'manual-saved-draft-owner';
  const create = (input: object) => POST(request('POST', owner, { action: 'save_draft', ...input }, 'manual-draft-operation'));
  assert.equal((await create({})).status, 400);
  const saved = await create({ title: details.title });
  assert.equal(saved.status, 201);
  const { listing } = await saved.json();
  const context = { params: Promise.resolve({ listingId: listing.id }) };
  assert.equal(listing.status, 'draft');
  assert.equal(listing.sellerId, owner);
  assert.equal((await (await create({ title: 'Retry title' })).json()).listing.id, listing.id);
  assert.equal((await listSellerListings(owner)).length, 1);
  assert.equal(await getListing(listing.id, { publicOnly: true }), null);
  assert.equal((await PATCH(request('PATCH', 'not-draft-owner', { title: 'Unowned edit' }), context)).status, 404);
  assert.equal((await PATCH(request('PATCH', owner, { category: details.category }), context)).status, 200);
  const early = await PATCH(request('PATCH', owner, { action: 'publish' }), context);
  assert.equal(early.status, 422);
  assert.deepEqual((await early.json()).fields, ['description', 'city', 'price']);
  assert.equal((await PATCH(request('PATCH', owner, details), context)).status, 200);
  const published = await PATCH(request('PATCH', owner, { action: 'publish' }), context);
  assert.equal(published.status, 200);
  assert.equal((await published.json()).listing.id, listing.id);
  assert.equal((await getListing(listing.id, { publicOnly: true }))?.status, 'published');
});

test('an accepted publication stays private until its photos are ready', async () => {
  const owner = 'listing-publication-owner';
  const input = { ...details, action: 'publish', imageCount: 1 };
  const response = await POST(request('POST', owner, input, 'publication-test-operation'));
  assert.equal(response.status, 201);
  const { listing } = await response.json();
  const context = { params: Promise.resolve({ listingId: listing.id }) };
  assert.equal(listing.status, 'submitting');
  assert.equal(await getListing(listing.id, { publicOnly: true }), null);
  assert.equal((await PATCH(request('PATCH', owner, { title: 'تعديل غير مسموح' }), context)).status, 404);
  assert.equal((await PATCH(request('PATCH', 'publication-stranger', { action: 'publish' }), context)).status, 404);
  assert.equal((await PATCH(request('PATCH', owner, { action: 'publish' }), context)).status, 409);
  assert.equal((await setListingModerationStatus(listing.id, 'published')).status, 'not_found');
  const replay = await POST(request('POST', owner, input, 'publication-test-operation'));
  assert.equal((await replay.json()).listing.id, listing.id);
  assert.equal((await listSellerListings(owner)).length, 1);
  await addListingImageForSeller(listing.id, owner, {
    id: 'publication-photo', listingId: listing.id, status: 'approved', isPrimary: true,
    originalUrl: '/test.webp', displayUrl: '/test.webp', thumbnailUrl: '/test.webp', qualityScore: 100, enhancements: [],
  });
  const published = await PATCH(request('PATCH', owner, { action: 'publish' }), context);
  assert.equal(published.status, 200);
  assert.equal((await published.json()).listing.status, 'published');
  assert.equal((await getListing(listing.id, { publicOnly: true }))?.images.length, 1);
});

test('negotiable listings carry a Riyal amount and condition follows the selected category and option', async () => {
  const owner = 'negotiable-listing-owner';
  const livestock = { ...details, category: 'animals', condition: 'used', attributes: { marketplaceCategoryOption: 'sheep' } };
  const price = 175.5;
  const pricing = { price, priceMode: 'negotiable' };
  assert.equal((await POST(request('POST', owner, { ...livestock, action: 'publish', imageCount: 0, price: 'negotiable' }))).status, 400);
  assert.equal((await POST(request('POST', owner, { ...livestock, ...pricing, price: 'bid', action: 'publish', imageCount: 0 }))).status, 400);
  const draft = await POST(request('POST', owner, { ...livestock, action: 'save_draft', price: 'negotiable' }));
  assert.equal(draft.status, 201);
  const { listing } = await draft.json();
  const context = { params: Promise.resolve({ listingId: listing.id }) };
  assert.equal(listing.condition, undefined);
  const noAmount = await PATCH(request('PATCH', owner, { action: 'publish' }), context);
  assert.equal(noAmount.status, 422);
  assert.deepEqual((await noAmount.json()).fields, ['price']);

  const supplies = await PATCH(request('PATCH', owner, {
    ...pricing, condition: 'used', attributes: { marketplaceCategoryOption: 'supplies' },
  }), context);
  assert.equal(supplies.status, 200);
  assert.equal((await supplies.json()).listing.condition, 'used');
  const books = await PATCH(request('PATCH', owner, {
    category: 'books_education', attributes: { marketplaceCategoryOption: 'books' },
  }), context);
  assert.equal(books.status, 200);
  const edited = (await books.json()).listing;
  assert.equal(edited.condition, undefined);
  assert.equal(edited.price, price);
  assert.equal(edited.priceMode, 'negotiable');

  const published = await PATCH(request('PATCH', owner, { action: 'publish' }), context);
  assert.equal(published.status, 200);
  const publicListing = await getListing(listing.id, { publicOnly: true });
  const displayedPrice = renderToStaticMarkup(createElement(ListingPrice, { price: publicListing?.price, priceMode: publicListing?.priceMode }));
  assert.match(displayedPrice, /data-saudi-riyal-symbol.*١٧٥٫٥.*قابل للتفاوض/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(ListingPrice, { price: 'bid' })), /data-saudi-riyal-symbol/);
  const fixed = await PATCH(request('PATCH', owner, { price: 200 }), context);
  assert.equal(fixed.status, 200);
  assert.equal((await fixed.json()).listing.priceMode, undefined);
  const bid = await PATCH(request('PATCH', owner, { price: 'bid' }), context);
  assert.equal(bid.status, 200);
  assert.equal((await bid.json()).listing.price, 'bid');
});


test('a seller can replace a deleted draft immediately and a second draft stays blocked', async () => {
  const owner = 'single-draft-listing-owner';
  const save = (key: string) => POST(request('POST', owner, { action: 'save_draft', title: details.title }, key));
  const saved = await save('draft-original');
  assert.equal(saved.status, 201);
  const { listing } = await saved.json();
  assert.equal((await save('draft-original')).status, 201);

  const duplicate = await save('draft-replacement');
  assert.equal(duplicate.status, 409);
  assert.deepEqual(await duplicate.json(), {
    error: 'listing_draft_limit_reached',
    message: 'لديك مسودة محفوظة. أكملها أو احذفها من «إعلاناتي» قبل حفظ مسودة جديدة.',
    existingDraft: { id: listing.id, title: details.title },
  });
  assert.equal((await PATCH(request('PATCH', owner, { title: 'استكمال المسودة' }),
    { params: Promise.resolve({ listingId: listing.id }) })).status, 200);
  assert.equal((await PATCH(request('PATCH', 'not-draft-owner', { action: 'delete_draft' }),
    { params: Promise.resolve({ listingId: listing.id }) })).status, 404);
  assert.equal((await PATCH(request('PATCH', owner, { action: 'delete_draft' }),
    { params: Promise.resolve({ listingId: listing.id }) })).status, 200);
  assert.equal((await save('draft-replacement')).status, 201);
  assert.equal((await listSellerListings(owner)).filter(listing => listing.status === 'draft').length, 1);
});

test('drafts stay writable and replaceable during a six-hour publication cooldown', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date() });
  const owner = 'listing-cooldown-owner';
  const other = 'different-seller-cooldown-test';
  const context = (listingId: string) => ({ params: Promise.resolve({ listingId }) });
  const read = (query: URLSearchParams, seller?: string) => myListings(new Request('http://localhost/api/marketplace/me/listings?' + query, {
    headers: seller ? { cookie: createSessionCookie({ id: seller, email: seller + '@example.test' }) } : {},
  }));
  const check = (seller?: string, listingId?: string) => read(new URLSearchParams({
    checkPublication: '1', ...(listingId ? { listingId } : {}),
  }), seller);
  const submit = (key: string) => POST(request('POST', owner, { ...details, action: 'publish', imageCount: 0 }, key));
  const save = (key: string) => POST(request('POST', owner, { ...details, action: 'save_draft' }, key));
  const patch = (id: string, body: object, key?: string) => PATCH(request('PATCH', owner, body, key), context(id));

  assert.equal((await check()).status, 401);
  assert.equal((await check(owner)).status, 204);
  const { listing: submission } = await (await submit('first-submission')).json();
  assert.equal((await check(owner)).status, 204);
  const published = await patch(submission.id, { action: 'publish' });
  assert.equal(published.status, 200);
  assert.equal((await patch(submission.id, { action: 'delete_draft' })).status, 404);
  assert.equal((await getListing(submission.id))?.status, 'published');
  const { listing: { firstPublishedAt } } = await published.json();
  const retryAt = new Date(Date.parse(firstPublishedAt) + 6 * 60 * 60 * 1_000).toISOString();

  const legacyCheck = await read(new URLSearchParams({ checkCreation: '1' }), owner);
  assert.equal(legacyCheck.status, 204);
  assert.equal(await legacyCheck.text(), '');
  const saved = await save('first-draft-during-cooldown');
  assert.equal(saved.status, 201);
  const { listing: draft } = await saved.json();
  const updated = await patch(draft.id, { title: 'مسودة جاهزة' });
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).listing.title, 'مسودة جاهزة');
  const duplicate = await save('replacement-during-cooldown');
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).error, 'listing_draft_limit_reached');

  const attempts = [await check(owner), await check(owner, draft.id), await submit('next-submission'),
    await patch(draft.id, { action: 'publish' }, 'first-draft-publish')];
  for (const rejected of attempts) {
    assert.equal(rejected.status, 409);
    assert.deepEqual(await rejected.json(), {
      error: 'listing_publication_cooldown',
      message: 'يمكنك نشر إعلان جديد بعد مرور 6 ساعات على نشر آخر إعلان. يمكنك حفظ المسودة ونشرها لاحقًا.',
      retryAt,
    });
  }
  assert.equal((await check(other)).status, 204);
  assert.equal((await check(other, draft.id)).status, 404);
  assert.equal((await submit('first-submission')).status, 201);
  assert.equal((await patch(submission.id, { action: 'pause' })).status, 200);
  assert.equal((await check(owner, submission.id)).status, 204);
  const restored = await patch(submission.id, { action: 'publish' });
  assert.equal(restored.status, 200);
  assert.equal((await restored.json()).listing.firstPublishedAt, firstPublishedAt);

  assert.equal((await patch(draft.id, { action: 'delete' })).status, 200);
  const replacement = await save('replacement-during-cooldown');
  assert.equal(replacement.status, 201);
  const { listing: nextDraft } = await replacement.json();
  assert.notEqual(nextDraft.id, draft.id);
  assert.equal((await patch(submission.id, { action: 'delete' })).status, 200);
  const publishReplacement = () => patch(nextDraft.id, { action: 'publish' }, 'replacement-publish');

  t.mock.timers.tick(6 * 60 * 60 * 1_000 - 1);
  assert.equal((await check(owner, nextDraft.id)).status, 409);
  assert.equal((await publishReplacement()).status, 409);
  t.mock.timers.tick(1);
  assert.equal((await check(owner, nextDraft.id)).status, 204);
  assert.equal((await publishReplacement()).status, 200);
});
