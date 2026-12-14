import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { GET as getListings } from '@/app/api/admin/listings/route';
import { GET as getAuditLog } from '@/app/api/admin/audit-log/route';
import { GET as getCommissions } from '@/app/api/admin/commissions/route';
import { GET as getUsers } from '@/app/api/admin/users/route';
import { GET as getReports } from '@/app/api/admin/moderation/route';
import { contactSearchHeaders, readContactSearch } from '@/lib/admin/contact-search';
import { adminListingStatusOptions } from '@/lib/admin/listing-status';
import { ListingStatus } from '@prisma/client';
import { createSignedSession } from '@/lib/auth/session';
import { prisma } from '@/lib/db/prisma';
import { mockDatabaseMethod } from './helpers/mock-database-method';
import { activeStaffAccount } from './helpers/staff-fixture';

function environment(t: TestContext) {
  const values = {
    SMARTSTORE_MARKETPLACE_STORE: 'database', DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:9/unused',
    SMARTSTORE_ADMIN_EMAILS: 'read-owner@example.test',
    AUTH_SECRET: 'isolated-admin-read-consistency',
  };
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
    });
  }
  mockDatabaseMethod(t, prisma.user, 'findUnique', async () => ({ ...activeStaffAccount }));
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('live_io_forbidden'); });
  const token = createSignedSession({ id: 'read-owner', email: 'read-owner@example.test' });
  return (path: string) => new Request(`https://example.test${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

test('phone filters reject malformed requests and are restricted to account administrators', async t => {
  const request = environment(t);
  const routes = { users: getUsers, listings: getListings, moderation: getReports, commissions: getCommissions, 'audit-log': getAuditLog };
  for (const [section, read] of Object.entries(routes)) {
    const req = request('/api/admin/' + section);
    req.headers.set('X-Admin-Contact-Search', 'invalid');
    assert.equal((await read(req)).status, 400, section);
  }
  mockDatabaseMethod(t, prisma.user, 'findUnique', async () => ({ ...activeStaffAccount, role: 'moderator' }));
  const token = createSignedSession({ id: 'moderator', email: 'moderator@example.test' });
  for (const [section, read] of Object.entries(routes)) {
    const req = new Request('https://example.test/api/admin/' + section, {
      headers: { Authorization: 'Bearer ' + token, 'X-Admin-Contact-Search': '+966500000081' },
    });
    assert.equal((await read(req)).status, 403, section);
  }
});

test('normalizing phone filters preserves text, IDs, operator scope and pagination', () => {
  const params = new URLSearchParams({ query: 'سيارة', reporterId: '۰۵۰۰۰۰۰۰۸۱', targetUserId: '00966 50 000 0082',
    listingId: 'listing-3', page: '2' });
  assert.deepEqual(contactSearchHeaders('moderation', params), {
    'X-Admin-Contact-Search-reporterId': '+966500000081',
    'X-Admin-Contact-Search-targetUserId': '+966500000082',
  });
  assert.deepEqual(Object.fromEntries(params), { query: 'سيارة', listingId: 'listing-3', page: '2' });
});

test('email filters use encoded headers across every protected admin search field', () => {
  for (const [section, field] of Object.entries({
    users: 'userId', listings: 'seller', commissions: 'sellerId',
    moderation: 'reporterId', 'audit-log': 'admin',
  }) as Array<['users' | 'listings' | 'commissions' | 'moderation' | 'audit-log', string]>){
    for (const selectedField of ['query', field]) {
    const params = new URLSearchParams({ [selectedField]: 'customer+tag@sample.example', page: '2' });
    const headers = contactSearchHeaders(section, params);
    assert.deepEqual(Object.fromEntries(params), { page: '2' }, section);
    const expectedHeader = selectedField === 'query'
      ? 'X-Admin-Email-Search' : 'X-Admin-Email-Search-' + field;
    assert.equal(headers[expectedHeader], 'customer%2Btag%40sample.example', section);
    const request = new Request('https://example.test/api/admin/search?page=2', { headers });
    const restored = new URLSearchParams('page=2');
    const search = readContactSearch(section, request, restored);
    assert.deepEqual(search, {}, section);
    assert.equal(restored.get(selectedField), 'customer+tag@sample.example', section);
    }
  }
});

test('admin listing pages return exactly their limit without repeating the lookahead record', async t => {
  const request = environment(t);
  for (const total of [25, 49]) {
    const fixtures = Array.from({ length: total }, (_, index) => ({
      id: `listing-${index}`, sellerId: 'seller', category: 'cars',
      title: 'Vehicle', description: null, price: null, priceMode: null,
      city: null, condition: null, status: 'published', views: 0,
      messageCount: 0, favoriteCount: 0, createdAt: new Date(0),
      updatedAt: new Date(0), images: [],
    }));
    mockDatabaseMethod(t, prisma.listing, 'findMany', async (args: {
      skip: number; take: number; orderBy: unknown;
    }) => {
      assert.deepEqual(args.orderBy, [{ updatedAt: 'desc' }, { id: 'desc' }]);
      return fixtures.slice(args.skip, args.skip + args.take);
    });
    mockDatabaseMethod(t, prisma.listing, 'count', async () => total);
    const ids: string[] = [];
    let page: number | null = 1;
    while (page) {
      const response = await getListings(request(`/api/admin/listings?page=${page}&limit=24`));
      assert.equal(response.status, 200);
      const payload = await response.json();
      assert.ok(payload.listings.length <= 24);
      if (page === 1) assert.equal(payload.pagination.hasMore, true);
      ids.push(...payload.listings.map((row: { id: string }) => row.id));
      page = payload.pagination.nextPage;
    }
    assert.equal(ids.length, total);
    assert.equal(new Set(ids).size, total);
  }
});

test('every admin status filters the list and total by the corresponding database state', async t => {
  const request = environment(t);
  assert.deepEqual(adminListingStatusOptions.map(option => option.value).sort(), ['all', ...Object.values(ListingStatus)].sort());
  const reads: unknown[] = [];
  mockDatabaseMethod(t, prisma.listing, 'findMany', async ({ where }: { where: unknown }) => { reads.push(where); return []; });
  mockDatabaseMethod(t, prisma.listing, 'count', async ({ where }: { where: unknown }) => { reads.push(where); return 0; });
  for (const { value } of adminListingStatusOptions) {
    const result = await getListings(request('/api/admin/listings?status=' + value));
    assert.equal(result.status, 200);
    const expected = value === 'all' ? {} : { status: value };
    assert.deepEqual(reads.splice(0), [expected, expected]);
  }
  assert.equal((await getListings(request('/api/admin/listings?status=unknown'))).status, 400);
  assert.deepEqual(reads, []);
});

test('admin listing filters constrain both results and totals before pagination', async t => {
  const request = environment(t);
  const expected = {
    status: 'published', city: 'الرياض',
    price: { gte: 0, lte: 250.5 },
    createdAt: { gte: new Date('2026-11-06T21:00:00Z'), lt: new Date('2026-11-07T21:00:00Z') },
    seller: { is: { OR: [{ id: 'seller' }, { name: { contains: 'seller', mode: 'insensitive' } }, { email: { contains: 'seller', mode: 'insensitive' } }] } },
  };
  let reads = 0;
  mockDatabaseMethod(t, prisma.listing, 'findMany', async ({ where, orderBy }: { where: unknown; orderBy: unknown }) => {
    reads++;
    assert.deepEqual(where, expected);
    assert.deepEqual(orderBy, [{ createdAt: 'asc' }, { id: 'asc' }]);
    return [];
  });
  mockDatabaseMethod(t, prisma.listing, 'count', async ({ where }: { where: unknown }) => {
    reads++;
    assert.deepEqual(where, expected);
    return 0;
  });
  const params = new URLSearchParams({ status: 'published', city: 'الرياض', seller: 'seller', from: '2026-11-07', to: '2026-11-07', minPrice: '0', maxPrice: '250.50', sort: 'oldest' });
  assert.equal((await getListings(request(`/api/admin/listings?${params}`))).status, 200);
  for (const query of ['from=2026-02-30', 'minPrice=100&maxPrice=10', 'sort=constructor']) {
    assert.equal((await getListings(request(`/api/admin/listings?${query}`))).status, 400);
  }
  assert.equal(reads, 2);
});

test('listing detail audit preserves the existing admin-only permission', async t => {
  const request = environment(t);
  mockDatabaseMethod(t, prisma.listing, 'findUnique', async () => ({ status: 'paused', _count: { reports: 1, images: 1 }, images: [{ id: 'photo' }], videos: [] }));
  let auditReads = 0;
  mockDatabaseMethod(t, prisma.adminAuditLog, 'findMany', async ({ where }: { where: unknown }) => {
    auditReads++;
    assert.deepEqual(where, { targetId: 'exact-listing', targetType: { in: ['listing', 'listing_activity'] } });
    return [{ id: 'audit' }];
  });
  const url = '/api/admin/listings?view=details&listingId=exact-listing';
  const admin = await getListings(request(url));
  const details = await admin.json();
  assert.equal(details.history.records[0].id, 'audit');
  assert.deepEqual(details.removableImageIds, ['photo']);
  mockDatabaseMethod(t, prisma.user, 'findUnique', async () => ({ ...activeStaffAccount, role: 'moderator' }));
  const moderatorToken = createSignedSession({ id: 'moderator', email: 'moderator@example.test' });
  const moderator = await getListings(new Request(`https://example.test${url}`, { headers: { Authorization: `Bearer ${moderatorToken}` } }));
  assert.equal(moderator.status, 200);
  assert.equal((await moderator.json()).history, null);
  assert.equal(auditReads, 1);
});

test('audit date filters include the whole Saudi day and exclude the adjoining days', async t => {
  const request = environment(t);
  const fixtures = [
    { id: 'before', createdAt: new Date('2026-11-06T20:59:59.999Z') },
    { id: 'first', createdAt: new Date('2026-11-06T21:00:00.000Z') },
    { id: 'last', createdAt: new Date('2026-11-07T20:59:59.999Z') },
    { id: 'after', createdAt: new Date('2026-11-07T21:00:00.000Z') },
  ];
  let captured: { gte: Date; lte: Date } | undefined;
  mockDatabaseMethod(t, prisma.adminAuditLog, 'findMany', async ({ where }: {
    where: { createdAt: { gte: Date; lte: Date } };
  }) => {
    captured = where.createdAt;
    return fixtures.filter(row => row.createdAt >= captured!.gte && row.createdAt <= captured!.lte);
  });
  mockDatabaseMethod(t, prisma.adminAuditLog, 'count', async () => 2);
  const response = await getAuditLog(request('/api/admin/audit-log?from=2026-11-07&to=2026-11-07'));
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).records.map((row: { id: string }) => row.id), ['first', 'last']);
  assert.equal(captured?.gte.toISOString(), '2026-11-06T21:00:00.000Z');
  assert.equal(captured?.lte.toISOString(), '2026-11-07T20:59:59.999Z');
});

test('invalid and reversed audit calendar dates are rejected before database reads', async t => {
  const request = environment(t);
  mockDatabaseMethod(t, prisma.adminAuditLog, 'findMany', async () => assert.fail('invalid dates must not query'));
  for (const query of ['from=2026-02-30', 'to=invalid', 'from=2026-11-08&to=2026-11-07']) {
    assert.equal((await getAuditLog(request(`/api/admin/audit-log?${query}`))).status, 400);
  }
});

test('commission API totals cover the full ledger while its records remain paginated', async t => {
  const request = environment(t);
  mockDatabaseMethod(t, prisma.commission, 'findMany', async ({ take }: { take: number }) =>
    Array.from({ length: take }, (_, index) => ({
      id: `commission-${index}`, listingId: `listing-${index}`, sellerId: 'seller',
      status: 'paid', productValue: 1000, commissionAmount: 10, source: 'site_sale',
      paidAt: new Date(0), createdAt: new Date(0), updatedAt: new Date(0), listing: null,
    })),
  );
  mockDatabaseMethod(t, prisma.commission, 'groupBy', async (args: Record<string, unknown>) => {
    assert.equal(args.skip, undefined);
    assert.equal(args.take, undefined);
    return [
      { status: 'due', _count: { _all: 30 }, _sum: { commissionAmount: { toString: () => '1000.50' } } },
      { status: 'paid', _count: { _all: 50 }, _sum: { commissionAmount: { toString: () => '2000.25' } } },
      { status: 'pending_amount', _count: { _all: 3 }, _sum: { commissionAmount: null } },
    ];
  });
  const response = await getCommissions(request('/api/admin/commissions?limit=20'));
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.commissions.length, 20);
  assert.deepEqual(payload.summary, { totalDue: 1000.50, totalPaid: 2000.25, totalRecords: 83 });
});
