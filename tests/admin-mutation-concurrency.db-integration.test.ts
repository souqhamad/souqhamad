import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { contactSearchHeaders } from '@/lib/admin/contact-search';
import { phoneDigest } from '@/lib/auth/phone-verification';
import { GET as listListings } from '@/app/api/admin/listings/route';
import test, { type TestContext } from 'node:test';
import { PATCH as editListing } from '@/app/api/admin/listings/[listingId]/route';
import { accountAction } from '@/lib/admin/account-status';
import { GET as listUsers } from '@/app/api/admin/users/route';
import { GET as listFees } from '@/app/api/admin/commissions/route';
import { GET as listReports } from '@/app/api/admin/moderation/route';
import { GET as listAudit } from '@/app/api/admin/audit-log/route';
import { DELETE as deleteUser } from '@/app/api/admin/users/[userId]/route';
import { createSignedSession } from '@/lib/auth/session';
import { prisma } from '@/lib/db/prisma';
import { mockDatabaseMethod } from './helpers/mock-database-method';

function permittedDatabase() {
  if (process.env.SMARTSTORE_DB_INTEGRATION !== '1') return false;
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55432');
  assert.equal(url.pathname, '/smartstore_codex_test');
  assert.equal(process.env.SMARTSTORE_MARKETPLACE_STORE, 'database');
  return true;
}

async function clearReportFixtures(ownerId: string) {
  const reports = await prisma.report.findMany({ where: { reporterId: ownerId }, select: { id: true } });
  const conversations = await prisma.userReport.findMany({ where: { reporterId: ownerId }, select: { id: true } });
  const sourceIds = [...reports, ...conversations].map(row => row.id);
  if (!sourceIds.length) return;
  const cases = await prisma.evidenceCase.findMany({ where: { sourceId: { in: sourceIds } }, select: { id: true } });
  const ids = cases.map(c => c.id);
  await prisma.evidenceCase.updateMany({ where: { id: { in: ids } }, data: { status: 'disposing' } });
  await prisma.evidenceEvent.deleteMany({ where: { caseId: { in: ids } } });
  await prisma.evidenceAsset.deleteMany({ where: { caseId: { in: ids } } });
  await prisma.evidenceCase.updateMany({ where: { id: { in: ids } }, data: {
    status: 'disposed', snapshot: {}, snapshotHash: '', participantIds: [], conversationIds: [], listingId: null,
  } });
  await prisma.evidenceCase.deleteMany({ where: { id: { in: ids } } });
}

async function fixture(t: TestContext) {
  const suffix = randomUUID();
  const owner = { id: `admin-race-owner-${suffix}`, email: `admin-race-owner-${suffix}@example.test` };
  const seller = { id: `admin-race-seller-${suffix}`, email: `admin-race-seller-${suffix}@example.test` };
  for (const [key, value] of Object.entries({
    SMARTSTORE_ADMIN_EMAILS: owner.email, AUTH_SECRET: 'local-admin-race-postgres-only',
    SMARTSTORE_RATE_LIMIT_BACKEND: 'memory', UPSTASH_REDIS_REST_URL: '', UPSTASH_REDIS_REST_TOKEN: '',
  })) {
    const previous = process.env[key]; process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('live_io_forbidden'); });
  await prisma.user.create({ data: owner });
  await prisma.user.create({ data: seller });
  const token = createSignedSession(owner);
  const request = (path: string, method: string, body?: object) => new Request('https://example.test' + path, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  t.after(async () => {
    await clearReportFixtures(owner.id);
    await prisma.adminAuditLog.deleteMany({ where: { adminId: owner.id } });
    await prisma.user.deleteMany({ where: { id: { in: [owner.id, seller.id] } } });
  });
  return { owner, seller, request };
}


test('PostgreSQL phone search scopes accounts, listings, fees, both report parties and audit actions before pagination', async t => {
  if (!permittedDatabase()) return t.skip('Requires the named disposable loopback PostgreSQL test database.');
  const { request, owner, seller } = await fixture(t);
  const key = randomBytes(32).toString('hex');
  for (const [name, value] of Object.entries({ PHONE_INDEX_KEY: key, SMARTSTORE_PHONE_VERIFICATION: 'true' })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const numbers = ['+966500000081', '+966500000082'];
  for (const [index, user] of [seller, owner].entries()) {
    await prisma.user.update({ where: { id: user.id }, data: {
      phoneNumber: numbers[index], phoneVerifiedAt: new Date(),
      verifiedPhoneHash: phoneDigest('destination', numbers[index]),
    } });
  }
  const listing = await prisma.listing.create({ data: {
    sellerId: seller.id, title: 'Phone search desk', category: 'furniture', status: 'published',
  } });
  await prisma.commission.create({ data: { sellerId: seller.id, listingId: listing.id, commissionAmount: 9, status: 'due' } });
  await prisma.report.create({ data: { listingId: listing.id, reporterId: owner.id, reason: 'other' } });
  const chat = await prisma.conversation.create({ data: { buyerId: owner.id, sellerId: seller.id, listingId: listing.id } });
  await prisma.userReport.create({ data: { conversationId: chat.id, reporterId: owner.id, targetUserId: seller.id, reason: 'other' } });
  await prisma.adminAuditLog.createMany({ data: [
    { targetType: 'listing', targetId: listing.id, adminId: owner.id, action: 'update_listing' },
    { targetType: 'user', targetId: seller.id, adminId: owner.id, action: 'delete_user',
      metadata: { operation: 'admin_user_delete', mode: 'soft' } },
  ] });
  const routes = { users: listUsers, listings: listListings, moderation: listReports, commissions: listFees, 'audit-log': listAudit };
  const get = async (section: keyof typeof routes, filters: Record<string, string>) => {
    const params = new URLSearchParams(filters);
    const headers = contactSearchHeaders(section, params);
    const req = request('/api/admin/' + section + '?' + params, 'GET');
    for (const [name, value] of Object.entries(headers)) req.headers.set(name, value);
    const response = await routes[section](req);
    assert.equal(response.status, 200);
    const result = await response.json();
    for (const number of numbers) assert.ok(!JSON.stringify(result).includes(number));
    return result;
  };
  const query = '٠٥٠ ٠٠٠ ٠٠٨١';
  assert.equal((await get('users', { query })).users[0].id, seller.id);
  assert.equal((await get('users', { query, userId: numbers[1] })).pagination.total, 0);
  assert.equal((await get('listings', { query, status: 'published' })).listings[0].id, listing.id);
  assert.equal((await get('listings', { query: 'desk', seller: '00966500000081' })).pagination.total, 1);
  assert.equal((await get('listings', { query, seller: numbers[1] })).pagination.total, 0);
  assert.deepEqual((await get('commissions', { query })).summary, { totalDue: 9, totalPaid: 0, totalRecords: 1 });
  assert.equal((await get('commissions', { query: 'desk', sellerId: numbers[0] })).summary.totalRecords, 1);
  assert.equal((await get('commissions', { query, sellerId: numbers[1] })).summary.totalRecords, 0);
  for (const phone of numbers) assert.equal((await get('moderation', { query: phone })).totals.reports, 2);
  assert.equal((await get('moderation', { query, type: 'Conversation' })).totals.reports, 1);
  assert.equal((await get('moderation', { query, type: 'Profile' })).totals.reports, 0);
  assert.equal((await get('moderation', { reporterId: numbers[1], targetUserId: query })).totals.reports, 2);
  assert.equal((await get('moderation', { reporterId: query })).totals.reports, 0);
  assert.equal((await get('moderation', { query, targetUserId: numbers[1] })).totals.reports, 0);
  const audit = await get('audit-log', { query, admin: numbers[1], limit: '1' });
  assert.equal(audit.pagination.total, 2);
  assert.equal(audit.records.length, 1);
  assert.equal((await get('audit-log', { query, action: 'account:disable' })).pagination.total, 1);
  assert.equal((await get('audit-log', { query, targetType: 'listing' })).pagination.total, 1);
  assert.equal((await get('audit-log', { query, targetType: 'commission' })).pagination.total, 0);
  assert.equal((await get('audit-log', { query, action: 'account:permanent' })).pagination.total, 0);
  assert.equal((await get('audit-log', { query, admin: query })).pagination.total, 0);
  assert.equal((await get('audit-log', { query: '+966500000083' })).pagination.total, 0);
  await prisma.user.update({ where: { id: seller.id }, data: { deletedAt: new Date(), closedBy: 'admin' } });
  assert.equal((await get('users', { query, includeDeleted: '1', status: 'disabled' })).pagination.total, 1);
  assert.equal((await get('users', { query, includeDeleted: '1', status: 'active' })).pagination.total, 0);
  assert.equal((await get('audit-log', { query, action: 'account:disable' })).pagination.total, 1);
});

test('PostgreSQL filters actual account states, report targets, commission summaries and audit history before pagination', async t => {
  if (!permittedDatabase()) return t.skip('Requires the named disposable loopback PostgreSQL test database.');
  const { request, owner, seller } = await fixture(t);
  const get = async (route: (req: Request) => Promise<Response>, params: Record<string, string>, expected = 200) => {
    const res = await route(request('/api/admin/records?' + new URLSearchParams(params), 'GET'));
    assert.equal(res.status, expected);
    return res.json();
  };
  const at = new Date('2026-01-01T21:00:00Z'); // Midnight in Riyadh
  const day = { from: '2026-01-02', to: '2026-01-02' };
  const base = { userId: seller.id, includeDeleted: '1' };
  const users = async (params: Record<string, string>) => get(listUsers, { ...base, ...params });
  await prisma.user.update({ where: { id: seller.id }, data: { lastActiveAt: at, commissionAgreementAccepted: at } });
  const active = await users({ status: 'active', role: 'user', verified: 'no', agreement: 'yes', dateField: 'activity', ...day });
  assert.equal(active.pagination.total, 1);
  assert.equal(active.users[0].lastActiveAt, at.toISOString());
  assert.equal((await users({ dateField: 'activity', to: '2026-01-01' })).pagination.total, 0);
  assert.equal((await users({ role: 'owner' })).pagination.total, 0);
  assert.equal((await users({ role: 'owner', userId: owner.id })).pagination.total, 1);
  assert.equal((await users({ verified: 'yes' })).pagination.total, 0);
  await get(listUsers, { status: 'invented' }, 400);
  await get(listUsers, { from: '2026-02-31' }, 400);
  await get(listUsers, { from: '2026-01-02', to: '2026-01-01' }, 400);
  for (const [closedBy, status] of [['admin', 'disabled'], ['self', 'self'], [null, 'unknown']] as const) {
    await prisma.user.update({ where: { id: seller.id }, data: { deletedAt: at, closedBy } });
    for (const filter of ['active', 'disabled', 'self', 'unknown']) {
      const result = await users({ status: filter, dateField: 'closed', ...day });
      assert.equal(result.pagination.total, filter === status ? 1 : 0, filter);
    }
    assert.equal((await users({ includeDeleted: '0' })).pagination.total, 0);
  }
  await prisma.user.update({ where: { id: seller.id }, data: { deletedAt: null, closedBy: null } });
  const items = await Promise.all([12, 2, null].map(async (commissionAmount, index) => {
    const listing = await prisma.listing.create({ data: {
      sellerId: seller.id, category: 'furniture', status: 'published', title: 'Desk ' + index,
      attributes: {}, compliance: { decision: 'allow' },
    } });
    return prisma.commission.create({ data: {
      listingId: listing.id, sellerId: seller.id, commissionAmount, createdAt: at,
      status: index === 0 ? 'due' : index === 1 ? 'paid' : 'pending_amount',
    } });
  }));
  assert.equal((await users({ listings: 'yes', due: 'yes' })).pagination.total, 1);
  assert.equal((await users({ due: 'no' })).pagination.total, 0);
  const fees = { sellerId: seller.id, ...day, sort: 'lowest', limit: '1' };
  const first = await get(listFees, fees);
  assert.deepEqual(first.summary, { totalDue: 12, totalPaid: 2, totalRecords: 3 });
  assert.deepEqual(first.commissions.map((row: { id: string }) => row.id), [items[1].id]);
  assert.equal((await get(listFees, { ...fees, page: '3' })).commissions[0].id, items[2].id);
  assert.deepEqual((await get(listFees, { ...fees, min: '12', max: '12' })).summary, { totalDue: 12, totalPaid: 0, totalRecords: 1 });
  const listingId = items[0].listingId;
  assert.ok(listingId, 'a new commission fixture must retain its source listing');
  assert.equal((await get(listFees, { listingId, status: 'paid' })).summary.totalRecords, 0);
  await get(listFees, { min: '10', max: '5' }, 400);
  await prisma.report.create({ data: { reporterId: owner.id, listingId, reason: 'wrong % price', createdAt: at } });
  const conversation = await prisma.conversation.create({ data: { listingId, buyerId: owner.id, sellerId: seller.id } });
  await prisma.userReport.create({ data: { reporterId: owner.id, targetUserId: seller.id, conversationId: conversation.id,
    reason: 'conversation_report', status: 'reviewed', createdAt: at } });
  const complaints = { reporterId: owner.id, targetUserId: seller.id, ...day };
  assert.deepEqual((await get(listReports, complaints)).totals, { pending: 0, open: 1, reports: 2 });
  assert.equal((await get(listReports, { ...complaints, query: '%' })).totals.reports, 1);
  assert.equal((await get(listReports, { ...complaints, type: 'UserReport', status: 'open' })).totals.reports, 0);
  assert.equal((await get(listReports, { ...complaints, listingId })).totals.reports, 2);
  assert.equal((await get(listReports, { ...complaints, reporterId: seller.id })).totals.reports, 0);
  await get(listReports, { status: 'pending' }, 400);
  const target = { targetType: 'user', targetId: seller.id };
  for (const [kind, metadata] of Object.entries({
    disable: { operation: 'admin_user_delete', mode: 'soft' },
    self: { operation: 'self_user_delete', mode: 'permanent' },
    permanent: { operation: 'admin_user_delete', mode: 'permanent' },
    restore: { operation: 'admin_user_update', updates: { accountStatus: 'active' } },
  })) {
    await prisma.adminAuditLog.create({ data: { ...target, adminId: owner.id, action: kind === 'restore' ? 'update_user' : 'delete_user', metadata } });
  }
  for (const kind of ['self', 'permanent', 'disable', 'restore']) {
    const history = await get(listAudit, { ...target, action: 'account:' + kind });
    assert.equal(history.pagination.total, 1);
    assert.equal(accountAction(history.records[0].action, history.records[0].metadata), kind);
  }
  await get(listAudit, { action: 'account:invalid' }, 400);
});

test('PostgreSQL administrative edits retain a moderation decision and attributes committed after their initial read', { timeout: 20_000 }, async t => {
  if (!permittedDatabase()) return t.skip('Requires the named disposable loopback PostgreSQL test database.');
  const f = await fixture(t);
  const listing = await prisma.listing.create({ data: {
    sellerId: f.seller.id, category: 'furniture', title: 'Desk before edit', description: 'Wooden office desk',
    status: 'published', attributes: { color: 'white' }, compliance: { decision: 'allow' },
  } });
  const transaction = prisma.$transaction.bind(prisma);
  let inject = true;
  mockDatabaseMethod(t, prisma, '$transaction', async (callback: never, ...rest: never[]) => {
    if (inject) {
      inject = false;
      await prisma.listing.update({ where: { id: listing.id }, data: {
        status: 'paused', attributes: { color: 'blue', material: 'oak' },
        compliance: { decision: 'review', humanDecision: 'block' },
      } });
    }
    return transaction(callback, ...rest);
  });
  const response = await editListing(f.request('/api/admin/listings/' + listing.id, 'PATCH', { title: 'Updated desk title' }), {
    params: Promise.resolve({ listingId: listing.id }),
  });
  assert.equal(response.status, 200);
  const saved = await prisma.listing.findUniqueOrThrow({ where: { id: listing.id } });
  assert.deepEqual(saved.attributes, { color: 'blue', material: 'oak' });
  assert.deepEqual((saved.compliance as Record<string, unknown>).humanDecision, 'block');
  assert.equal((saved.compliance as Record<string, unknown>).decision, 'review');
  assert.equal(saved.status, 'paused');
  assert.equal(saved.title, 'Updated desk title');
  assert.match(saved.searchText ?? '', /blue/);
  assert.match(saved.searchText ?? '', /oak/);
});

test('PostgreSQL administrative permanent deletion cannot delete an account restored before its locked check', { timeout: 20_000 }, async t => {
  if (!permittedDatabase()) return t.skip('Requires the named disposable loopback PostgreSQL test database.');
  const f = await fixture(t);
  await prisma.user.update({ where: { id: f.seller.id }, data: { deletedAt: new Date() } });
  const transaction = prisma.$transaction.bind(prisma);
  let inject = true;
  mockDatabaseMethod(t, prisma, '$transaction', async (callback: never, ...rest: never[]) => {
    if (inject) {
      inject = false;
      await prisma.user.update({ where: { id: f.seller.id }, data: { deletedAt: null } });
    }
    return transaction(callback, ...rest);
  });
  const response = await deleteUser(f.request('/api/admin/users/' + f.seller.id + '?mode=permanent', 'DELETE'), {
    params: Promise.resolve({ userId: f.seller.id }),
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, 'account_must_be_disabled_first');
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: f.seller.id } })).deletedAt, null);
  assert.equal(await prisma.adminAuditLog.count({ where: { targetId: f.seller.id, action: 'delete_user' } }), 0);
});

test('PostgreSQL administrative permanent deletion still deletes an account that remains disabled', { timeout: 20_000 }, async t => {
  if (!permittedDatabase()) return t.skip('Requires the named disposable loopback PostgreSQL test database.');
  const f = await fixture(t);
  await prisma.user.update({ where: { id: f.seller.id }, data: { deletedAt: new Date(Date.now() - 31 * 86400000) } });
  const response = await deleteUser(f.request('/api/admin/users/' + f.seller.id + '?mode=permanent', 'DELETE'), {
    params: Promise.resolve({ userId: f.seller.id }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).status, 'deleted');
  assert.equal(await prisma.user.findUnique({ where: { id: f.seller.id } }), null);
});

test.after(async () => { await prisma.$disconnect(); });
