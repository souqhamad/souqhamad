import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createListingId } from '@/lib/marketplace/listing-id';
import { createListingSubmission, getListing } from '@/agent/marketplace/repository';
import { createHistoricalListingForTests as createListingDraft, listSellerListings, setListingStatusForSeller } from '@/agent/marketplace/store';
import { marketplaceTextAnalyzer } from '@/agent/marketplace/text-understanding';
import { mockAllowedTextAnalysis } from './helpers/text-understanding';

const unifiedId = /^c[a-z0-9]{24}$/;
const input = { category: 'other', title: 'Desk', autoCategory: false };

function useStore(t: TestContext, mode: string) {
  const previous = process.env.SMARTSTORE_MARKETPLACE_STORE;
  process.env.SMARTSTORE_MARKETPLACE_STORE = mode;
  t.after(() => {
    if (previous === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    else process.env.SMARTSTORE_MARKETPLACE_STORE = previous;
  });
}

test('listing IDs share one opaque shape with actor-scoped retry identity', () => {
  const ids = Array.from({ length: 1000 }, () => createListingId('seller'));
  assert.ok(ids.every(id => unifiedId.test(id)));
  assert.equal(new Set(ids).size, ids.length);
  const id = createListingId('seller', 'operation');
  assert.match(id, unifiedId);
  assert.equal(id, createListingId('seller', 'operation'));
  assert.notEqual(id, createListingId('other-seller', 'operation'));
  assert.notEqual(id, createListingId('seller', 'other-operation'));
});

test('file creation uses unified IDs, deduplicates concurrent submission retries and preserves old records', async t => {
  mockAllowedTextAnalysis(t);
  useStore(t, 'file');
  const user = { id: 'unified-file-seller', email: 'unified-file@example.test' };
  const manual = await createListingSubmission(user, input, 0);
  const attempts = await Promise.all(Array.from({ length: 4 }, () => createListingSubmission(user, input, 0, 'concurrent')));
  assert.match(manual.id, unifiedId);
  assert.ok(attempts.every(draft => unifiedId.test(draft.id) && draft.id === attempts[0].id));
  assert.equal(listSellerListings(user.id).length, 2);
  assert.equal((await createListingSubmission(user, { ...input, title: 'Changed wording' }, 0, 'concurrent')).title, 'Desk');
  assert.match(createListingDraft({ sellerId: 'direct-store-seller', ...input }).id, unifiedId);

  const legacy = createListingDraft({ id: 'chat-draft-existing-operation', sellerId: user.id, ...input });
  setListingStatusForSeller(legacy.id, user.id, 'published');
  const before = structuredClone(legacy);
  const analyze = t.mock.method(marketplaceTextAnalyzer, 'analyze', () => { throw new Error('Replays must not re-analyze'); });
  assert.deepEqual(await getListing(legacy.id), before);
  assert.equal(listSellerListings(user.id).length, 3);
  assert.equal(analyze.mock.callCount(), 0);
});
