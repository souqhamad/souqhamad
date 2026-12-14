import assert from 'node:assert/strict';
import test from 'node:test';

import { createHistoricalListingForTests as createListingDraft, publishListing, setReportModerationStatus } from '@/agent/marketplace/store';
import { POST as retiredProfileReport } from '@/app/api/marketplace/users/[userId]/reports/route';
import { GET, POST } from '@/app/api/marketplace/listings/[listingId]/reports/route';
import { createSessionCookie } from '@/lib/auth/session';
import { mockAllowedTextAnalysis } from './helpers/text-understanding';

test.beforeEach(mockAllowedTextAnalysis);

test('old clients receive actionable guidance without submitting or replaying profile reports', async () => {
  const cookie = createSessionCookie({ id: 'legacy-reporter', email: 'legacy@example.test' }).split(';')[0];
  for (const reason of ['profile_report', 'fraud', 'conversation_report']) {
    const request = new Request('http://localhost/api/marketplace/users/seller/reports', {
      method: 'POST', headers: { Cookie: cookie, 'Idempotency-Key': 'retired-profile-report' },
      body: JSON.stringify({ reason, details: 'private report text' }),
    });
    const response = await retiredProfileReport(request);
    assert.equal(response.status, 410);
    assert.equal(request.bodyUsed, false);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const data = await response.json();
    assert.equal(data.error, 'profile_reporting_removed');
    assert.match(data.message, /الإعلان.*المحادثة/);
    assert.equal(data.report, undefined);
  }
});

test('report endpoint persists state and deduplicates different request keys', async () => {
  const previous = process.env.SMARTSTORE_MARKETPLACE_STORE;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'file';
  try {
    const listing = createListingDraft({ sellerId: 'report-route-seller', category: 'other', title: 'Desk' });
    publishListing(listing.id);
    const context = { params: Promise.resolve({ listingId: listing.id }) };
    const url = `http://localhost/api/marketplace/listings/${listing.id}/reports`;
    const cookie = createSessionCookie({ id: 'report-route-buyer', email: 'report-route@smartstore.local' }).split(';')[0];
    const headers = { Cookie: cookie, 'Content-Type': 'application/json' };
    const read = () => GET(new Request(url, { headers }), context);
    assert.equal((await GET(new Request(url), context)).status, 401);
    assert.equal((await (await read()).json()).isReported, false);
    const invalid = await POST(new Request(url, { method: 'POST', headers, body: '{}' }), context);
    assert.equal(invalid.status, 400);
    assert.equal((await (await read()).json()).isReported, false);
    const results = await Promise.all(Array.from({ length: 4 }, (_, index) => POST(new Request(url, {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': `report-route-${index}` },
      body: JSON.stringify({ reason: 'fraud' }),
    }), context).then(response => response.json())));
    assert.equal(new Set(results.map(result => result.report.id)).size, 1);
    assert.equal(results.filter(result => result.error === 'already_reported').length, 3);
    assert.equal(results.filter(result => result.status === 'reported').length, 1);
    const state = await read();
    assert.equal(state.headers.get('cache-control'), 'private, no-store');
    assert.equal((await state.json()).isReported, true);
    const otherHeaders = { Cookie: createSessionCookie({ id: 'report-route-other', email: 'other-report@smartstore.local' }).split(';')[0] };
    assert.equal((await (await GET(new Request(url, { headers: otherHeaders }), context)).json()).isReported, false);
    assert.equal(setReportModerationStatus(results[0].report.id, 'dismissed').status, 'dismissed');
    assert.equal((await (await read()).json()).isReported, false);
  } finally {
    if (previous === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    else process.env.SMARTSTORE_MARKETPLACE_STORE = previous;
  }
});
