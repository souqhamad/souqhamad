import assert from 'node:assert/strict';
import test from 'node:test';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/prisma';
import * as store from '@/agent/marketplace/store';
import { listModerationQueuePage, listSellerListingsPage } from '@/agent/marketplace/repository';
import { marketplaceTextAnalyzer } from '@/agent/marketplace/text-understanding';
import { textAnalysis } from './helpers/text-understanding';

test('pending listings and reports stay separate until an administrator acts', async t => {
  t.mock.method(marketplaceTextAnalyzer, 'peek', () => textAnalysis());
  const previous = process.env.SMARTSTORE_MARKETPLACE_STORE;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'file';
  try {
    const listing = store.createHistoricalListingForTests({ sellerId: 'queue-owner', title: 'Review fixture', category: 'other' }, {
      compliance: { decision: 'needs_review', reasons: [], jurisdiction: 'SA', shariaSensitive: false },
    });
    const published = store.createHistoricalListingForTests({ sellerId: 'report-owner', title: 'Published fixture', category: 'other' });
    store.publishListing(published.id);
    store.reportListing(published.id, 'queue-buyer', 'fraud');
    const queue = store.listModerationQueue();
    assert.ok(queue.listings.some(item => item.id === listing.id));
    assert.ok(queue.reports.some(item => item.listingId === published.id));
    assert.ok(!queue.listings.some(item => item.id === published.id));
    assert.equal(store.getListing(published.id)?.status, 'published');
    store.setListingModerationStatus(listing.id, 'published');
    assert.equal(store.getListing(listing.id)?.compliance.humanDecision, 'allow');
    assert.ok(!store.listModerationQueue().listings.some(item => item.id === listing.id));
  } finally {
    if (previous === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    else process.env.SMARTSTORE_MARKETPLACE_STORE = previous;
  }
});

test('seller review filters reflect only their own pending and rejected listings across pages', async t => {
  const previous = process.env.SMARTSTORE_MARKETPLACE_STORE;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'file';
  t.after(() => {
    if (previous === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    else process.env.SMARTSTORE_MARKETPLACE_STORE = previous;
  });
  const sellerId = 'review-filter-owner';
  const pending = store.createHistoricalListingForTests({ sellerId, category: 'other' }, {
    compliance: { decision: 'needs_review', reasons: [], jurisdiction: 'SA', shariaSensitive: false },
  });
  const rejected = store.createHistoricalListingForTests({ sellerId, category: 'other' });
  store.setListingModerationStatus(rejected.id, 'rejected');
  store.createHistoricalListingForTests({ sellerId: 'other-owner', category: 'other' }, {
    compliance: { decision: 'needs_review', reasons: [], jurisdiction: 'SA', shariaSensitive: false },
  });
  store.createHistoricalListingForTests({ sellerId, category: 'other' });
  const firstPage = () => listSellerListingsPage(sellerId, { limit: 1 });
  assert.deepEqual((await firstPage()).reviewStatuses, ['pending', 'rejected']);
  store.setListingModerationStatus(pending.id, 'published');
  assert.deepEqual((await firstPage()).reviewStatuses, ['rejected']);
  store.setListingModerationStatus(rejected.id, 'deleted');
  assert.deepEqual((await firstPage()).reviewStatuses, []);
});

test('database review queue pages only pending listings in stable order', async t => {
  const originalListingFind = prisma.listing.findMany;
  const queries: Prisma.ListingFindManyArgs[] = [];
  prisma.listing.findMany = t.mock.fn(async (args: Prisma.ListingFindManyArgs) => {
    queries.push(args);
    return [];
  }) as unknown as typeof prisma.listing.findMany;
  const originalGroupBy = prisma.report.groupBy;
  const groups: Prisma.ReportGroupByArgs[] = [];
  const originalUserReportFind = prisma.userReport.findMany;
  prisma.report.groupBy = t.mock.fn(async (args: Prisma.ReportGroupByArgs) => {
    groups.push(args);
    return [];
  }) as unknown as typeof prisma.report.groupBy;
  prisma.userReport.findMany = t.mock.fn(async () => []) as typeof prisma.userReport.findMany;
  const previous = process.env.SMARTSTORE_MARKETPLACE_STORE;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  try {
    const result = await listModerationQueuePage({ page: 2, limit: 5 });
    assert.deepEqual(result.listings, []);
    assert.deepEqual(result.reports, []);
    assert.equal(groups.length, 1);
    assert.deepEqual(groups[0].by, ['listingId']);
    assert.deepEqual(groups[0].orderBy, [{ _max: { createdAt: 'desc' } }, { listingId: 'asc' }]);
    assert.equal(groups[0].skip, 5);
    assert.equal(groups[0].take, 6);
    assert.equal(queries.length, 1);
    const [query] = queries;
    assert.deepEqual(query.where, { status: 'pending' });
    assert.deepEqual(query.orderBy, [{ updatedAt: 'desc' }, { id: 'desc' }]);
    assert.equal(query.skip, 5);
    assert.equal(query.take, 6);
  } finally {
    prisma.listing.findMany = originalListingFind;
    prisma.report.groupBy = originalGroupBy;
    prisma.userReport.findMany = originalUserReportFind;
    if (previous === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    else process.env.SMARTSTORE_MARKETPLACE_STORE = previous;
  }
});
