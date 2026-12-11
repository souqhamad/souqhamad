import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveListingCategory } from '@/agent/marketplace/listing-category';
import { createHistoricalListingForTests as createListingDraft, setListingStatusForSeller } from '@/agent/marketplace/store';
import type { ComplianceDecision } from '@/agent/marketplace/types';

test('storage preserves supplied categories without running keyword inference', () => {
  const input = { category: 'furniture', title: 'iPhone 15' };
  assert.equal(resolveListingCategory(input), 'furniture');
  assert.equal(resolveListingCategory({ ...input, autoCategory: true }), 'furniture');
  assert.equal(resolveListingCategory({ ...input, category: 'other', autoCategory: true }), 'other');
  assert.equal(resolveListingCategory({ ...input, category: 'invalid', autoCategory: true }), 'other');
  assert.equal(resolveListingCategory({ ...input, category: 'legacy' }), 'legacy');
});

test('storage does not reclassify a model-supplied draft or existing drafts', () => {
  const automatic = createListingDraft({ sellerId: 'category-auto', category: 'mobile_phones', autoCategory: true, title: 'iPhone 15' });
  const manual = createListingDraft({ sellerId: 'category-manual', category: 'furniture', title: 'iPhone 15' });
  assert.equal(automatic.category, 'mobile_phones');
  assert.equal(manual.category, 'furniture');
});

test('a listing without photos can be published', () => {
  const listing = createListingDraft({ sellerId: 'policy-outage', category: 'other', title: 'Desk' });
  assert.equal(setListingStatusForSeller(listing.id, listing.sellerId, 'published')?.status, 'published');
  assert.equal(listing.images.length, 0);
});

test('existing publication restrictions are respected', () => {
  for (const decision of ['block', 'needs_review'] as const) {
    const compliance: ComplianceDecision = { decision, reasons: ['policy'], jurisdiction: 'SA', shariaSensitive: false };
    const listing = createListingDraft({ sellerId: `policy-${decision}`, category: 'other', title: 'Desk' });
    listing.compliance = compliance;
    assert.equal(setListingStatusForSeller(listing.id, listing.sellerId, 'published')?.status, decision === 'block' ? 'rejected' : 'pending');
  }
});
