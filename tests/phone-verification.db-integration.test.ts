import { POST as listingReport } from '@/app/api/marketplace/listings/[listingId]/reports/route';
import { POST as profileReport } from '@/app/api/marketplace/users/[userId]/reports/route';
import { DELETE as hideChat } from '@/app/api/marketplace/conversations/[conversationId]/route';
import { listUserConversationsPage, setUserReportModerationStatus } from '@/agent/marketplace/repository';
import { readdirSync } from 'node:fs';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { GET as status, POST as phone } from '@/app/api/account/phone/route';
import { POST as logout } from '@/app/api/auth/logout/route';
import { PATCH as profile, DELETE as remove } from '@/app/api/account/profile/route';
import { POST as create } from '@/app/api/marketplace/listings/route';
import { GET as preflight } from '@/app/api/marketplace/me/listings/route';
import { GET as contact } from '@/app/api/marketplace/listings/[listingId]/contact/route';
import { PATCH as modify, GET as listing } from '@/app/api/marketplace/listings/[listingId]/route';
import { POST as start } from '@/app/api/marketplace/conversations/route';
import { POST as send, GET as read } from '@/app/api/marketplace/conversations/[conversationId]/route';
import { GET as auditLog } from '@/app/api/admin/audit-log/route';
import { GET as users } from '@/app/api/admin/users/route';
import { DELETE as disable, PATCH as manage } from '@/app/api/admin/users/[userId]/route';
import { createSignedSession } from '@/lib/auth/session';
import { normalizeContactPhoneNumber } from '@/lib/auth/contact-profile';
import { changeInterval, cleanupPhoneVerification, phoneDigest } from '@/lib/auth/phone-verification';
import { persistUserRegistration } from '@/lib/auth/registration';
import { lockUserEvidenceEntities } from '@/agent/marketplace/evidence';
import { prisma } from '@/lib/db/prisma';

const enabled = process.env.SMARTSTORE_DB_INTEGRATION === '1';
const fixturePhone = (suffix: number) => '+9665000000' + String(suffix).padStart(2, '0');
const otp = '0852';
const startPath = '/api/marketplace/conversations';
const postPath = '/api/marketplace/listings';
const phonePath = '/api/account/phone';
const data = { imageCount: 0, title: 'Office desk', price: 100, city: 'الرياض', category: 'furniture', description: 'Used desk in good condition' };
const account = (provider: string, suffix: string) => ({ id: provider + ':' + suffix, email: suffix + '@example.test' });
async function setup(t: TestContext) {
  const database = new URL(process.env.DATABASE_URL!);
  assert.equal(database.host, '127.0.0.1:55432');
  assert.equal(database.pathname, '/smartstore_codex_test');
  assert.equal(process.env.SMARTSTORE_MARKETPLACE_STORE, 'database');
  const suffix = randomUUID();
  const seller = account('google', suffix);
  const buyer = account('apple', 'buyer-' + suffix);
  const owner = account('google', 'owner-' + suffix);
  const identities = [seller, buyer, owner];
  const ids = identities.map(user => user.id);
  const old = { ...process.env };
  Object.assign(process.env, {
    SMARTSTORE_PHONE_VERIFICATION: 'true', SMARTSTORE_SMS_SENDING: 'true',
    SMARTSTORE_RATE_LIMIT_BACKEND: 'memory',
    SMARTSTORE_ADMIN_EMAILS: owner.email, AUTH_SECRET: randomBytes(40).toString('hex'),
    AUTHENTICA_API_KEY: randomBytes(32).toString('hex'),
    PHONE_INDEX_KEY: randomBytes(32).toString('hex'), PHONE_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  });
  delete process.env.SMARTSTORE_ACCOUNT_RETENTION_DAYS;
  delete process.env.SMARTSTORE_OTP_TRUST_CLOUDFLARE_IP;
  delete process.env.SMARTSTORE_OTP_TRUSTED_PROXY_HOPS;
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  // Each fixture owns only counters derived from its random PHONE_INDEX_KEY.
  const bucketKeys = new Set<string>();
  function trackScope(scope: string, value: string) {
    for (const action of ['send', 'verify']) {
      bucketKeys.add('phone_' + action + '_' + scope + ':' + phoneDigest(scope, value));
    }
    if (scope === 'user' || scope === 'phone') {
      bucketKeys.add('phone_send_' + scope + '_daily:' + phoneDigest(scope, value));
    }
  }
  for (const id of ids) trackScope('user', id);
  trackScope('ip', 'shared');
  trackScope('provider', 'all');
  const calls: { template: number; operation: string; destination: string }[] = [];
  const transport = { status: 200, accepted: true, offline: false, duringVerify: async () => {} };
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    assert.match(String(url), /^https:\/\/api\.authentica\.sa\/api\/v2\/(send|verify)-otp$/);
    assert.equal(new Headers(init?.headers).get('X-Authorization'), process.env.AUTHENTICA_API_KEY);
    assert.equal(init?.redirect, 'error');
    const payload = JSON.parse(String(init?.body));
    const sending = String(url).endsWith('send-otp');
    calls.push({ template: payload.template_id, operation: sending ? 'send' : 'verify', destination: payload.phone });
    if (transport.offline) throw new DOMException('timeout', 'TimeoutError');
    if (!sending) await transport.duringVerify();
    return Response.json(sending ? { success: transport.accepted } : { status: transport.accepted && payload.otp === otp },
      { status: transport.status });
  });
  t.after(async () => {
    await prisma.rateLimitBucket.deleteMany({ where: { key: { in: [...bucketKeys] } } });
    await prisma.notificationDeliveryJob.deleteMany({ where: { payload: { path: ['userId'], equals: seller.id } } });
    await prisma.apiIdempotencyKey.deleteMany({ where: { actorKey: { in: ids } } });
    const where = { sourceId: seller.id, sourceType: 'otp-test' };
    await prisma.evidenceCase.updateMany({ where, data: { legalHold: false, status: 'disposing' } });
    await prisma.evidenceCase.updateMany({ where, data: {
      status: 'disposed', snapshot: {}, snapshotHash: '', participantIds: [], conversationIds: [], listingId: null,
    } });
    await prisma.evidenceCase.deleteMany({ where });
    await prisma.phoneVerification.deleteMany({ where: { userId: { in: ids } } });
    await prisma.user.deleteMany({ where: { OR: [{ id: { in: ids } }, ...ids.map(id => ({ id: { startsWith: id + ':r:' } }))] } });
    await prisma.adminAuditLog.deleteMany({ where: { targetId: { in: ids } } });
    for (const name of Object.keys(process.env)) if (!(name in old)) delete process.env[name];
    Object.assign(process.env, old);
  });
  await prisma.user.createMany({ data: identities.map(user => ({ ...user, phoneNumber: fixturePhone(1) })) });
  const [a, b, admin] = identities.map(user => createSignedSession(user));
  const req = (token: string, path: string, body?: unknown, method = body ? 'POST' : 'GET') =>
    new Request('http://localhost' + path, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined });
  const post = (token: string, body: object) => {
    if ('phone' in body) {
      const parsed = normalizeContactPhoneNumber(body.phone);
      if (parsed.ok && parsed.phoneNumber) trackScope('phone', phoneDigest('destination', parsed.phoneNumber));
    }
    return phone(req(token, phonePath, body));
  };
  const requestCode = async (token: string, number: string) => {
    const response = await post(token, { action: 'send', phone: number });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control')!, /no-store/);
    return (await response.json()).attemptId as string;
  };
  const verify = (token: string, attemptId: string, code = otp) => post(token, { action: 'verify', attemptId, otp: code });
  const check = async (token: string) => (await status(req(token, phonePath))).json();
  const get = () => prisma.user.findUniqueOrThrow({ where: { id: seller.id } });
  const ctx = { params: Promise.resolve({ userId: seller.id }) };
  return { admin, a, b, buyer, seller, calls, check, transport, req, post, requestCode, verify, get, ctx, trackScope };
}
const config = { skip: !enabled, timeout: 45000 };
test.after(async () => { if (enabled) await prisma.$disconnect(); });

test('PostgreSQL phone guard denies unverified direct writes and contact without hiding history', config, async t => {
  const { a, b, seller, buyer, req, check, post, calls, requestCode, verify } = await setup(t);
  const saved = await prisma.listing.create({ data: { sellerId: seller.id, title: 'listing', category: 'other', status: 'published' } });
  const draft = await prisma.listing.create({ data: { sellerId: seller.id, title: 'draft', category: 'other', status: 'draft' } });
  const conversation = await prisma.conversation.create({ data: { buyerId: buyer.id, sellerId: seller.id, listingId: saved.id } });
  const path = postPath + '/' + saved.id;
  const ctx = { params: Promise.resolve({ listingId: saved.id }) };
  const chat = { params: Promise.resolve({ conversationId: conversation.id }) };
  const chatPath = startPath + '/' + conversation.id;
  await prisma.conversationMessage.create({ data: { conversationId: conversation.id, senderId: seller.id,
    body: 'official_contact_share', type: 'contact_share', metadata: { phoneNumber: fixturePhone(1) } } });
  for (const token of [a, b]) {
    assert.equal((await check(token)).verified, false);
    for (const action of ['save_draft', 'publish']) {
      assert.equal((await create(req(token, postPath, { ...data, action }))).status, 403);
    }
    for (const check of ['checkCreation', 'checkPublication']) {
      assert.equal((await preflight(req(token, '/api/marketplace/me/listings?' + check + '=1'))).status, 403);
    }
  }
  assert.equal((await modify(req(a, postPath + '/' + draft.id, { action: 'publish' }, 'PATCH'),
    { params: Promise.resolve({ listingId: draft.id }) })).status, 403);
  const denied = await contact(req(b, path + '/contact'), ctx);
  assert.equal(denied.status, 403);
  assert.equal((await denied.text()).includes(fixturePhone(1)), false);
  assert.equal((await start(req(b, startPath, { listingId: saved.id }))).status, 403);
  for (const body of [{ body: 'hello' }, { action: 'share_contact' }]) assert.equal((await send(req(a, chatPath, body), chat)).status, 403);
  const response = await read(req(b, chatPath), chat);
  assert.equal(response.status, 200);
  assert.equal((await response.text()).includes(fixturePhone(1)), false);
  assert.equal(await prisma.listing.count({ where: { sellerId: seller.id } }), 2);
  assert.equal(await prisma.conversationMessage.count({ where: { conversationId: conversation.id } }), 1);
  assert.equal((await profile(req(a, '/api/account/profile', { phoneNumber: fixturePhone(8) }, 'PATCH'))).status, 403);
  for (const value of ['+971500000001', '+201000000001', '+15550000001', '0111111111', '+9660500000001', '50000000', '+966966500000001']) {
    assert.equal((await post(a, { action: 'send', phone: value })).status, 400);
  }
  assert.equal((await post(a, { action: 'send', phone: fixturePhone(1), template_id: 15 })).status, 400);
  assert.equal((await post(a, { action: 'send', phone: fixturePhone(1), countryCode: '+971' })).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await verify(b, await requestCode(b, fixturePhone(2)))).status, 200);
  assert.equal((await (await contact(req(b, path + '/contact'), ctx)).json()).phoneNumber, null);
  assert.equal((await verify(a, await requestCode(a, '٥٠٠٠٠٠٠٠١'))).status, 200);
  assert.equal((await (await contact(req(b, path + '/contact'), ctx)).json()).phoneNumber, fixturePhone(1));
  assert.equal((await start(req(b, startPath, { listingId: saved.id }))).status, 200);
  assert.equal((await send(req(a, chatPath, { action: 'share_contact' }), chat)).status, 201);
  assert.equal((await send(req(b, chatPath, { body: 'السلام عليكم' }), chat)).status, 201);
  assert.equal((await preflight(req(a, '/api/marketplace/me/listings?checkCreation=1'))).status, 204);
  assert.equal((await create(req(b, postPath, { ...data, action: 'save_draft' }))).status, 201);
  assert.equal((await create(req(b, postPath, { ...data, action: 'save_draft' }))).status, 409);
  assert.equal((await create(req(b, postPath, { ...data, action: 'publish' }))).status, 201);
  assert.equal(calls.length, 4);
});

test('PostgreSQL C01 C02 C04 C05 one session owns each OTP and one atomic verification wins', config, async t => {
  const { a, b, req, seller, buyer, post, verify, check, calls, requestCode } = await setup(t);
  const sends = await Promise.all([a, a, b].map(token => post(token, { action: 'send', phone: fixturePhone(3) })));
  assert.equal(sends.filter(response => response.ok).length, 1);
  assert.equal(calls.length, 1);
  const winner = sends.findIndex(response => response.ok) === 2 ? b : a;
  const { attemptId } = await sends.find(response => response.ok)!.json();
  assert.equal((await check(winner)).verified, false);
  assert.equal((await verify(winner === b ? a : b, attemptId)).status, 422);
  assert.equal((await post(winner, { action: 'verify', attemptId, phone: fixturePhone(5), otp })).status, 400);
  const results = await Promise.all([verify(winner, attemptId), verify(winner, attemptId)]);
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.equal((await verify(winner, attemptId)).status, 422);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].template, 11);
  assert.equal(calls[0].destination, calls[1].destination);
  assert.equal((await check(winner)).verified, true);
  assert.equal(await prisma.user.count({ where: { verifiedPhoneHash: { not: null }, id: { in: [seller.id, buyer.id] } } }), 1);
  const other = winner === a ? b : a;
  const pending = await requestCode(other, fixturePhone(4));
  assert.equal((await logout(req(other, '/api/auth/logout', undefined, 'POST'))).status, 204);
  assert.ok(!(await verify(other, pending)).ok);
});

test('PostgreSQL C03 C11 C15 phone change waits 720 hours and retains the prior contact until commit', config, async t => {
  const { a, b, admin, req, ctx, seller, get, post, verify, requestCode, calls, transport, check } = await setup(t);
  const saved = await prisma.listing.create({ data: { sellerId: seller.id, category: 'other', status: 'published' } });
  const readNumber = async () => (await (await contact(req(b, postPath + '/' + saved.id + '/contact'), {
    params: Promise.resolve({ listingId: saved.id }),
  })).json()).phoneNumber;
  assert.equal((await verify(b, await requestCode(b, fixturePhone(13)))).status, 200);
  assert.equal((await verify(a, await requestCode(a, fixturePhone(5)))).status, 200);
  const age = async (ms: number) => {
    await prisma.phoneChallenge.deleteMany({ where: { userId: seller.id } });
    await prisma.user.update({ where: { id: seller.id }, data: { phoneVerifiedAt: new Date(Date.now() - ms) } });
  };
  await age(changeInterval - 60000);
  assert.equal((await post(a, { action: 'send', phone: fixturePhone(6) })).status, 409);
  await age(changeInterval);
  const priorDate = (await get()).phoneVerifiedAt;
  const first = await requestCode(a, fixturePhone(6));
  assert.equal(calls.at(-1)?.template, 15);
  assert.equal((await verify(a, first, '1111')).status, 422);
  assert.equal((await get()).phoneNumber, fixturePhone(5));
  assert.deepEqual((await get()).phoneVerifiedAt, priorDate);
  const readDuring: string[] = [];
  transport.duringVerify = async () => { readDuring.push(await readNumber()); };
  const results = await Promise.all([verify(a, first), verify(a, first),
    manage(req(admin, '/api/admin/users/' + seller.id, { phoneNumber: fixturePhone(9) }, 'PATCH'), ctx)]);
  assert.equal(results.filter(row => row.ok).length, 1);
  assert.equal(results[2].status, 409);
  assert.equal((await get()).phoneNumber, fixturePhone(6));
  assert.deepEqual(readDuring, [fixturePhone(5)]);
  assert.equal(await readNumber(), fixturePhone(6));
  const changed = await get();
  assert.ok(changed.phoneVerifiedAt && priorDate && changed.phoneVerifiedAt > priorDate);
  assert.equal((await check(a)).changeAvailableAt,
    new Date(changed.phoneVerifiedAt.getTime() + 720 * 3600_000).toISOString());
  const count = calls.length;
  const repeat = await post(a, { action: 'send', phone: fixturePhone(26) });
  assert.equal(repeat.status, 409);
  assert.equal((await repeat.json()).error, 'change_wait');
  assert.equal(calls.length, count);
  assert.equal(await prisma.phoneVerification.count({ where: { userId: seller.id, retireAt: null } }), 1);
  const jobs = await prisma.notificationDeliveryJob.findMany({ where: { kind: 'phone-changed',
    payload: { path: ['userId'], equals: seller.id } } });
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0].payload, { userId: seller.id });
  assert.equal(await prisma.phoneVerification.count({ where: { userId: seller.id } }), 2);
  const retired = await prisma.phoneVerification.findFirstOrThrow({ where: { userId: seller.id, retireAt: { not: null } } });
  const deadline = new Date(changed.phoneVerifiedAt.getTime() + 30 * 86_400_000);
  assert.deepEqual(retired.retireAt, deadline);
  await cleanupPhoneVerification(new Date(deadline.getTime() - 1));
  assert.equal(await prisma.phoneVerification.count({ where: { userId: seller.id } }), 2);
  await cleanupPhoneVerification(deadline);
  assert.equal(await prisma.phoneVerification.count({ where: { userId: seller.id } }), 1);
  assert.equal(await readNumber(), fixturePhone(6));
});

test('retired phone proof waits for fee settlement and removal of a staff restriction', config, async t => {
  const { seller, buyer } = await setup(t);
  const now = new Date();
  const proof = await prisma.phoneVerification.create({ data: {
    userId: seller.id, verifiedAt: new Date(0), retireAt: now, maskedPhone: 'test', sealedPhone: 'fixture',
  } });
  const listing = await prisma.listing.create({ data: { sellerId: seller.id, category: 'other', status: 'sold' } });
  const fee = await prisma.commission.create({ data: { sellerId: seller.id, listingId: listing.id, status: 'due' } });
  const read = () => prisma.phoneVerification.findUnique({ where: { id: proof.id } });
  await cleanupPhoneVerification(now);
  assert.ok(await read());
  await prisma.commission.update({ where: { id: fee.id }, data: { status: 'paid' } });
  const block = await prisma.userBlock.create({ data: { blockerId: buyer.id, blockedId: seller.id, reason: 'admin_moderation' } });
  await cleanupPhoneVerification(now);
  assert.ok(await read());
  await prisma.userBlock.delete({ where: { id: block.id } });
  await cleanupPhoneVerification(now);
  assert.equal(await read(), null);
  assert.ok(await prisma.commission.findUnique({ where: { id: fee.id } }));
});

test('PostgreSQL C06 deletion during vendor verification never restores access', config, async t => {
  const { a, req, verify, requestCode, transport, seller } = await setup(t);
  const attempt = await requestCode(a, fixturePhone(7));
  transport.duringVerify = async () => { assert.equal((await remove(req(a, '/api/account/profile', undefined, 'DELETE'))).status, 200); };
  assert.ok(!(await verify(a, attempt)).ok);
  assert.equal(await prisma.phoneVerification.count({ where: { userId: seller.id } }), 0);
});

test('PostgreSQL retains unreported listing and audited SMS proof on self deletion without inheriting it', config, async t => {
  const { a, admin, seller, req, requestCode, verify, ctx, get } = await setup(t);
  assert.equal((await verify(a, await requestCode(a, fixturePhone(8)))).status, 200);
  const saved = await prisma.listing.create({ data: { sellerId: seller.id, category: 'other', title: 'archived fixture', status: 'published' } });
  const target = { params: Promise.resolve({ listingId: saved.id }) };
  const [x, y] = await Promise.all([1, 2].map(() => remove(req(a, '/api/account/profile', undefined, 'DELETE'))));
  assert.equal(x.status, 200);
  assert.equal(y.status, 200);
  const user = await get();
  assert.equal(user.closedBy, 'self');
  assert.ok(user.archiveUntil && user.deletedAt);
  assert.equal(user.archiveUntil.getTime() - user.deletedAt.getTime(), 30 * 86_400_000);
  const archivedProof = await prisma.phoneVerification.findFirstOrThrow({ where: { userId: seller.id } });
  assert.deepEqual(archivedProof.retireAt, user.archiveUntil);
  assert.equal(user.phoneNumber, null);
  assert.equal((await listing(req('', postPath + '/' + saved.id), target)).status, 404);
  assert.equal((await prisma.listing.findUniqueOrThrow({ where: { id: saved.id } })).status, 'deleted');
  const adminPath = '/api/admin/users/' + seller.id;
  const masked = await users(req(admin, '/api/admin/users?includeDeleted=1&query=' + encodeURIComponent(seller.id)));
  assert.equal(masked.status, 200);
  const content = await masked.text();
  assert.equal(content.includes(fixturePhone(8)), false);
  const proof = JSON.parse(content).users[0].phoneHistory[0];
  assert.ok(proof.maskedPhone.includes('****'));
  const review = { revealVerification: proof.id, reason: 'مراجعة الإثبات المحفوظ' };
  assert.equal((await manage(req(a, adminPath, review, 'PATCH'), ctx)).status, 403);
  const access = await manage(req(admin, adminPath, review, 'PATCH'), ctx);
  assert.equal(access.status, 200);
  assert.equal((await access.json()).phone, fixturePhone(8));
  assert.equal(await prisma.adminAuditLog.count({ where: { targetId: seller.id, metadata: { path: ['operation'], equals: 'phone_history_access' } } }), 1);
  assert.equal((await disable(req(admin, adminPath + '?mode=permanent', { reason: review.reason }, 'DELETE'), ctx)).status, 409);
  const [returned, second] = await Promise.all([persistUserRegistration(req(a, '/'), seller), persistUserRegistration(req(a, '/'), seller)]);
  assert.equal(returned.id, second.id);
  assert.notEqual(returned.id, seller.id);
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: returned.id } })).phoneVerifiedAt, null);
});

for (const actor of ['owner', 'admin'] as const) {
  test('PostgreSQL ' + actor + ' can unlink without restoring accounts or erasing protected proof', config, async t => {
    const { a, b, buyer, seller, admin, ctx, req, get, requestCode, verify, check } = await setup(t);
    const path = '/api/admin/users/' + seller.id;
    const reason = 'التحقق من انتقال ملكية الرقم';
    const patch = (token: string, body: object) => manage(req(token, path, body, 'PATCH'), ctx);
    const number = fixturePhone(61);
    assert.equal((await verify(a, await requestCode(a, number))).status, 200);
    const verifiedAt = (await get()).phoneVerifiedAt!.toISOString();
    const unlink = { unlinkPhone: verifiedAt, reason };
    const restore = { accountStatus: 'active', reason };
    const disabled = actor === 'admin';
    if (disabled) {
      assert.equal((await disable(req(admin, path + '?mode=soft', { reason }, 'DELETE'), ctx)).status, 200);
    }
    assert.equal((await patch(b, unlink)).status, 403);
    await prisma.user.update({ where: { id: buyer.id }, data: { role: 'moderator' } });
    assert.equal((await patch(b, unlink)).status, 403);
    assert.equal((await patch(b, restore)).status, 403);
    await prisma.user.update({ where: { id: buyer.id }, data: { role: 'admin' } });
    const token = disabled ? b : admin;
    const proof = await prisma.phoneVerification.findFirstOrThrow({ where: { userId: seller.id } });
    assert.equal((await patch(b, { revealVerification: proof.id, reason })).status, 403);
    assert.equal((await patch(token, { unlinkPhone: verifiedAt })).status, 400);
    assert.equal((await patch(token, { ...unlink, ...restore })).status, 400);
    assert.equal((await patch(token, { ...unlink, unlinkPhone: new Date(0).toISOString() })).status, 409);
    assert.equal((await get()).phoneNumber, number);
    const outcome = await Promise.all([patch(token, unlink), patch(token, unlink)]);
    assert.deepEqual(outcome.map(response => response.status).sort(), [200, 409]);
    const current = await get();
    assert.equal(current.phoneNumber, null);
    assert.equal(current.phoneVerifiedAt, null);
    assert.equal(current.verifiedPhoneHash, null);
    assert.equal(current.closedBy, disabled ? 'admin' : null);
    assert.equal(Boolean(current.deletedAt), disabled);
    const retained = await prisma.phoneVerification.findUniqueOrThrow({ where: { id: proof.id } });
    assert.equal(retained.sealedPhone, proof.sealedPhone);
    assert.equal(retained.retireAt?.getTime(), current.phoneUpdatedAt!.getTime() + 30 * 86400000);
    const audit = await auditLog(req(token, '/api/admin/audit-log?action=account:unlink&targetId=' + encodeURIComponent(seller.id)));
    const entries = (await audit.json()).records;
    assert.equal(entries.length, 1);
    assert.equal(entries[0].metadata.reason, reason);
    assert.equal(JSON.stringify(entries).includes(number), false);
    const unlinks = async (phone: string) => {
      const search = req(token, '/api/admin/audit-log?action=account:unlink');
      search.headers.set('X-Admin-Contact-Search', phone);
      const response = await auditLog(search);
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(JSON.stringify(result).includes('unlinkPhoneHash'), false);
      assert.equal(JSON.stringify(result).includes(number), false);
      return result.records.map((row: { id: string }) => row.id);
    };
    assert.deepEqual(await unlinks(number), [entries[0].id]);
    assert.deepEqual(await unlinks(fixturePhone(62)), []);
    if (disabled) {
      assert.equal((await patch(token, restore)).status, 200);
      assert.equal((await get()).deletedAt, null);
      assert.equal((await get()).phoneVerifiedAt, null);
    } else {
      assert.equal((await check(a)).verified, false);
      assert.equal((await create(req(a, postPath, { ...data, action: 'publish' }))).status, 403);
    }
    await prisma.phoneChallenge.updateMany({ where: { userId: seller.id }, data: { expiresAt: new Date(0) } });
    assert.equal((await verify(b, await requestCode(b, number))).status, 200);
    assert.equal((await get()).verifiedPhoneHash, null);
    assert.deepEqual(await unlinks(number), [entries[0].id]);
    await prisma.phoneVerification.update({ where: { id: proof.id }, data: { retireAt: new Date(0) } });
    assert.deepEqual(await unlinks(number), []);
  });

  test('PostgreSQL ' + actor + ' can authorize a fresh registration only for the matching permanent deletion', config, async t => {
    const { a, b, buyer, seller, admin, ctx, req, requestCode, verify } = await setup(t);
    const path = '/api/admin/users/' + seller.id;
    const reason = 'التحقق من طلب إعادة التسجيل';
    const patch = (token: string, body: object) => manage(req(token, path, body, 'PATCH'), ctx);
    const number = fixturePhone(62);
    assert.equal((await verify(a, await requestCode(a, number))).status, 200);
    assert.equal((await disable(req(admin, path + '?mode=soft', { reason }, 'DELETE'), ctx)).status, 200);
    const soft = await prisma.adminAuditLog.findFirstOrThrow({ where: { action: 'delete_user', targetId: seller.id } });
    assert.equal((await patch(admin, { allowReregistration: soft.id, reason })).status, 409);
    await prisma.user.update({ where: { id: seller.id }, data: {
      deletedAt: new Date(Date.now() - 31 * 86400000), archiveUntil: new Date(Date.now() - 60_000),
    } });
    await prisma.user.update({ where: { id: buyer.id }, data: { role: 'admin' } });
    const purge = (token: string) => disable(req(token, path + '?mode=permanent', { reason }, 'DELETE'), ctx);
    assert.equal((await purge(b)).status, 403);
    assert.equal((await purge(admin)).status, 200);
    await assert.rejects(persistUserRegistration(req(a, '/'), seller), /ACCOUNT_SOFT_DELETED/);
    const list = async () => (await (await auditLog(req(admin, '/api/admin/audit-log?action=account:permanent&query=' +
      encodeURIComponent(seller.email)))).json()).records;
    const records = await list();
    assert.equal(records.length, 1);
    assert.equal(records[0].registrationAllowed, undefined);
    const allow = { allowReregistration: records[0].id, reason };
    assert.equal((await verify(b, await requestCode(b, number))).status, 200);
    await prisma.user.update({ where: { id: buyer.id }, data: { role: 'moderator' } });
    assert.equal((await patch(b, allow)).status, 403);
    assert.equal((await auditLog(req(b, '/api/admin/audit-log'))).status, 403);
    await prisma.user.update({ where: { id: buyer.id }, data: { role: 'admin' } });
    const token = actor === 'owner' ? admin : b;
    assert.equal((await patch(token, { allowReregistration: soft.id, reason })).status, 409);
    assert.equal((await patch(token, { ...allow, role: 'admin' })).status, 400);
    assert.equal((await patch(token, { ...allow, reason: '' })).status, 400);
    const results = await Promise.all([patch(token, allow), patch(token, allow)]);
    assert.deepEqual(results.map(response => response.status).sort(), [200, 409]);
    assert.equal((await list())[0].registrationAllowed, true);
    assert.equal(await prisma.user.findUnique({ where: { id: seller.id } }), null);
    const registered = await persistUserRegistration(req(a, '/'), seller);
    assert.notEqual(registered.id, seller.id);
    assert.equal((await persistUserRegistration(req(a, '/'), seller)).id, registered.id);
    const fresh = await prisma.user.findUniqueOrThrow({ where: { id: registered.id } });
    assert.equal(fresh.role, 'user');
    assert.equal(fresh.phoneNumber, null);
    assert.equal(fresh.phoneVerifiedAt, null);
    assert.equal((await status(req(a, phonePath))).status, 401);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: buyer.id } })).phoneNumber, number);
  });
}

test('PostgreSQL administrative disable invalidates sessions and blocks OAuth re-entry', config, async t => {
  const { a, seller, admin, ctx, req, get } = await setup(t);
  const adminPath = '/api/admin/users/' + seller.id;
  const reason = 'مراجعة تعطيل الحساب';
  assert.equal((await disable(req(admin, adminPath + '?mode=soft', { reason }, 'DELETE'), ctx)).status, 200);
  assert.equal((await get()).closedBy, 'admin');
  assert.equal((await status(req(a, phonePath))).status, 401);
  for (const identity of [seller, { ...seller, id: 'apple:' + seller.id }, { ...seller, email: 'other-' + seller.email }]) {
    await assert.rejects(persistUserRegistration(req(a, '/'), identity), /ACCOUNT_SOFT_DELETED/);
  }
  assert.equal((await manage(req(admin, adminPath, { accountStatus: 'active', reason }, 'PATCH'), ctx)).status, 200);
  assert.equal((await status(req(a, phonePath))).status, 401);
});

test('PostgreSQL provider errors, expiry, guessing and unavailable networks fail closed', config, async t => {
  const { a, b, buyer, post, transport, requestCode, verify, check, calls } = await setup(t);
  transport.status = 429;
  assert.equal((await post(a, { action: 'send', phone: fixturePhone(9) })).status, 429);
  assert.equal((await check(a)).verified, false);
  transport.status = 200;
  const attempt = await requestCode(b, fixturePhone(10));
  for (let i = 0; i < 3; i++) assert.equal((await verify(b, attempt, '1111')).status, 422);
  assert.equal((await verify(b, attempt)).status, 422);
  assert.equal(calls.length, 5);
  await prisma.phoneChallenge.deleteMany({ where: { userId: buyer.id } });
  const next = await requestCode(b, fixturePhone(11));
  await prisma.phoneChallenge.updateMany({ where: { userId: buyer.id }, data: { expiresAt: new Date(0) } });
  assert.equal((await verify(b, next)).status, 422);
  transport.offline = true;
  assert.equal((await post(b, { action: 'send', phone: fixturePhone(12) })).status, 503);
  assert.equal((await check(b)).verified, false);
});

for (const operation of ['C07 administrative disable', 'C08 self deletion']) {
  test('PostgreSQL ' + operation + ' races publication and denies stale attempts', config, async t => {
    const { a, verify, requestCode, admin, ctx, req, seller, get } = await setup(t);
    assert.equal((await verify(a, await requestCode(a, fixturePhone(15)))).status, 200);
    const publish = () => create(req(a, postPath, { ...data, action: 'publish' }));
    const administrative = operation.startsWith('C07');
    const [submission, closure] = await Promise.all([publish(), administrative
      ? disable(req(admin, '/api/admin/users/' + seller.id + '?mode=soft', { reason: 'مراجعة إدارية للحساب' }, 'DELETE'), ctx)
      : remove(req(a, '/api/account/profile', undefined, 'DELETE'))]);
    assert.equal(closure.status, 200);
    assert.ok([201, 401, 403, 409].includes(submission.status), String(submission.status));
    const closed = await get();
    assert.ok(closed.deletedAt && closed.archiveUntil);
    assert.equal(closed.archiveUntil.getTime() - closed.deletedAt.getTime(), 30 * 86_400_000);
    assert.equal(await prisma.listing.count({ where: { sellerId: seller.id, status: 'published', seller: { deletedAt: null } } }), 0);
    assert.equal(await prisma.listing.count({ where: { sellerId: seller.id } }), submission.ok ? 1 : 0);
    assert.ok([401, 403].includes((await publish()).status));
  });
}

test('PostgreSQL OTP limits concurrent retries, rejects a second session and fails closed on configuration loss', config, async t => {
  const { a, b, seller, post, requestCode, verify, calls, check } = await setup(t);
  const pending = await requestCode(a, fixturePhone(16));
  assert.equal((await verify(createSignedSession(seller), pending)).status, 422);
  const failures = await Promise.all(Array.from({ length: 16 }, () =>
    post(a, { action: 'send', phone: fixturePhone(16) })));
  assert.ok(failures.every(result => result.status === 409 || result.status === 429));
  assert.ok(failures.some(result => result.status === 429));
  assert.equal(calls.length, 1);
  process.env.SMARTSTORE_SMS_SENDING = 'false';
  assert.equal((await post(b, { action: 'send', phone: fixturePhone(17) })).status, 503);
  delete process.env.AUTHENTICA_API_KEY;
  assert.equal((await verify(a, pending)).status, 503);
  assert.equal((await check(a)).verified, false);
  assert.equal(calls.length, 1);
});

test('PostgreSQL shares the OTP destination limit across accounts independently of Redis', config, async t => {
  const { a, b, calls, post, requestCode, verify } = await setup(t);
  // Redis settings for unrelated endpoints must never route an OTP counter outside the database.
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'unused-fixture';
  const destination = fixturePhone(23);
  const key = 'phone_send_phone:' + phoneDigest('phone', phoneDigest('destination', destination));
  const attempt = await requestCode(a, destination);
  const results = await Promise.all([a, a, a, b, b, b].map(token =>
    post(token, { action: 'send', phone: destination })));
  assert.equal(results.filter(r => r.status === 409).length, 2);
  const denied = results.filter(r => r.status === 429);
  assert.equal(denied.length, 4);
  for (const response of denied) {
    const retry = Number(response.headers.get('retry-after'));
    assert.ok(retry >= 1 && retry <= 3600);
  }
  assert.equal(calls.length, 1);
  const active = await prisma.rateLimitBucket.findFirstOrThrow({ where: { key } });
  assert.equal(active.count, 3);
  await prisma.rateLimitBucket.create({ data: { key, count: 3, expiresAt: new Date(0) } });
  await cleanupPhoneVerification();
  assert.deepEqual(await prisma.rateLimitBucket.findMany({ where: { key } }), [active]);
  assert.equal((await verify(a, attempt)).status, 200);
  assert.deepEqual(calls.map(call => call.operation), ['send', 'verify']);
});

test('PostgreSQL enforces three hourly and five daily OTP requests per account across destinations', config, async t => {
  const { a, b, seller, post, calls } = await setup(t);
  const user = 'phone_send_user:' + phoneDigest('user', seller.id);
  const daily = 'phone_send_user_daily:' + phoneDigest('user', seller.id);
  const sendTo = (n: number) => post(a, { action: 'send', phone: fixturePhone(n) });
  for (const n of [51, 52, 53]) {
    assert.equal((await sendTo(n)).status, 200);
    await prisma.phoneChallenge.deleteMany({ where: { userId: seller.id } });
  }
  assert.equal((await sendTo(54)).status, 429);
  const today = await prisma.rateLimitBucket.findFirstOrThrow({ where: { key: daily } });
  assert.equal(today.count, 3);
  assert.equal(today.expiresAt.toISOString().slice(11), '21:00:00.000Z'); // Riyadh midnight
  assert.ok(today.expiresAt.getTime() > Date.now() && today.expiresAt.getTime() <= Date.now() + 86_400_000);

  // Simulate the next hour without resetting this account's daily counter.
  await prisma.rateLimitBucket.deleteMany({ where: { key: user } });
  assert.equal((await sendTo(54)).status, 200);
  await prisma.phoneChallenge.deleteMany({ where: { userId: seller.id } });
  const last = await Promise.all([55, 56, 57].map(sendTo));
  assert.equal(last.filter(response => response.status === 200).length, 1);
  assert.equal(last.filter(response => response.status === 429).length, 2);
  assert.equal(calls.length, 5);
  assert.equal((await prisma.rateLimitBucket.findFirstOrThrow({ where: { key: daily } })).count, 5);
  assert.equal((await prisma.rateLimitBucket.findFirstOrThrow({ where: { key: user } })).count, 2);
  const denied = await sendTo(58);
  assert.equal(denied.status, 429);
  const retry = Number(denied.headers.get('retry-after'));
  assert.ok(retry > 0 && Math.abs(Date.now() + retry * 1000 - today.expiresAt.getTime()) < 5000);
  assert.equal((await denied.json()).error, 'rate_limited');
  assert.equal(calls.length, 5);
  assert.equal((await post(b, { action: 'send', phone: fixturePhone(58) })).status, 200);
});

test('PostgreSQL shares five daily sends per normalized number and preserves other quotas on refusal', config, async t => {
  const { a, b, post, calls, seller, buyer, verify } = await setup(t);
  const destination = fixturePhone(59);
  const digest = phoneDigest('phone', phoneDigest('destination', destination));
  const daily = 'phone_send_phone_daily:' + digest;
  const user = 'phone_send_user:' + phoneDigest('user', buyer.id);
  const sendTo = (session: string) => post(session, { action: 'send',
    phone: session === a ? destination : '٠٥٠٠٠٠٠٠٥٩' });
  for (const token of [a, b, a, b]) {
    if (calls.length === 3) {
      await prisma.rateLimitBucket.deleteMany({ where: { key: 'phone_send_phone:' + digest } });
    }
    assert.equal((await sendTo(token)).status, 200);
    await prisma.phoneChallenge.deleteMany({ where: { userId: { in: [seller.id, buyer.id] } } });
  }
  const last = await sendTo(a);
  assert.equal(last.status, 200);
  assert.equal((await sendTo(b)).status, 429);
  assert.equal(calls.length, 5);
  const readCount = async (key: string) => (await prisma.rateLimitBucket.findFirstOrThrow({ where: { key } })).count;
  assert.equal(await readCount(daily), 5);
  assert.equal(await readCount(user), 2);
  assert.equal(await readCount('phone_send_ip:' + phoneDigest('ip', 'shared')), 5);
  assert.equal(await readCount('phone_send_provider:' + phoneDigest('provider', 'all')), 5);
  assert.equal((await verify(a, (await last.json()).attemptId)).status, 200);
  assert.equal((await post(b, { action: 'send', phone: fixturePhone(60) })).status, 200);
});

test('PostgreSQL distinguishes trusted client IPs and keeps the service ceiling across clients', config, async t => {
  const { a, b, admin, req, trackScope, calls } = await setup(t);
  process.env.SMARTSTORE_OTP_TRUST_CLOUDFLARE_IP = 'true';
  const sendFrom = (token: string, ip: string, number: string) => {
    trackScope('ip', ip);
    trackScope('phone', phoneDigest('destination', number));
    const request = req(token, phonePath, { action: 'send', phone: number });
    request.headers.set('cf-connecting-ip', ip);
    request.headers.set('x-forwarded-for', '192.0.2.2');
    return phone(request);
  };
  const firstIp = '203.0.113.10';
  assert.equal((await sendFrom(a, firstIp, fixturePhone(61))).status, 200);
  const ipKey = 'phone_send_ip:' + phoneDigest('ip', firstIp);
  await prisma.rateLimitBucket.updateMany({ where: { key: ipKey }, data: { count: 30 } });
  assert.equal((await sendFrom(b, firstIp, fixturePhone(62))).status, 429);
  assert.equal((await sendFrom(b, '203.0.113.11', fixturePhone(62))).status, 200);
  const provider = 'phone_send_provider:' + phoneDigest('provider', 'all');
  await prisma.rateLimitBucket.updateMany({ where: { key: provider }, data: { count: 200 } });
  assert.equal((await sendFrom(admin, '203.0.113.12', fixturePhone(63))).status, 429);
  assert.equal(calls.length, 2);
});

test('PostgreSQL counter failure prevents OTP delivery and verification without a memory fallback', config, async t => {
  const { a, b, requestCode, post, verify, check, calls } = await setup(t);
  const attempt = await requestCode(a, fixturePhone(24));
  const unavailable = t.mock.method(prisma, '$queryRaw', async () => { throw new Error('counter_unavailable'); });
  try {
    assert.equal((await post(b, { action: 'send', phone: fixturePhone(25) })).status, 503);
    assert.equal((await verify(a, attempt)).status, 503);
    assert.equal(calls.length, 1);
  } finally {
    unavailable.mock.restore();
  }
  assert.equal((await check(a)).verified, false);
  assert.equal((await verify(a, attempt)).status, 200);
});

test('PostgreSQL C09 C12 legal holds survive concurrent archival and do not starve proof cleanup', config, async t => {
  const { a, seller, buyer, req, get, verify, requestCode } = await setup(t);
  assert.equal((await verify(a, await requestCode(a, fixturePhone(18)))).status, 200);
  const item = await prisma.listing.create({ data: {
    sellerId: seller.id, title: 'original', category: 'other', status: 'published',
  } });
  const snapshot = { title: item.title };
  const [proof, removal] = await Promise.all([
    prisma.$transaction(async tx => {
      await lockUserEvidenceEntities(tx, seller.id);
      return tx.evidenceCase.create({ data: {
        sourceId: seller.id, sourceType: 'otp-test', participantIds: [seller.id],
        listingId: item.id, conversationIds: [], snapshot, snapshotHash: 'synthetic', legalHold: true,
      } });
    }),
    remove(req(a, '/api/account/profile', undefined, 'DELETE')),
  ]);
  assert.equal(removal.status, 200);
  assert.ok((await get()).archiveUntil);
  assert.equal((await prisma.listing.findUniqueOrThrow({ where: { id: item.id } })).status, 'deleted');
  const seed = await prisma.phoneVerification.findFirstOrThrow({ where: { userId: seller.id } });
  await prisma.phoneVerification.createMany({ data: Array.from({ length: 11 }, (_, i) => ({
    userId: i < 10 ? seller.id : buyer.id, maskedPhone: seed.maskedPhone, sealedPhone: seed.sealedPhone,
    verifiedAt: new Date(0), retireAt: new Date(i),
  })) });
  await Promise.all([cleanupPhoneVerification(), cleanupPhoneVerification()]);
  assert.equal(await prisma.phoneVerification.count({ where: { userId: buyer.id } }), 0);
  assert.equal(await prisma.phoneVerification.count({ where: { userId: seller.id } }), 11);
  const evidence = await prisma.evidenceCase.findUniqueOrThrow({ where: { id: proof.id } });
  assert.equal(evidence.legalHold, true);
  assert.deepEqual(evidence.snapshot, snapshot);
});

test('PostgreSQL C13 replay after a lost save or publish reply preserves one operation and checks current session', config, async t => {
  const { a, seller, req, requestCode, verify } = await setup(t);
  assert.equal((await verify(a, await requestCode(a, fixturePhone(19)))).status, 200);
  for (const action of ['save_draft', 'publish']) {
    const key = randomUUID();
    const run = () => {
      const request = req(a, postPath, { ...data, action });
      request.headers.set('idempotency-key', key);
      return create(request);
    };
    const first = await run(); // Response is deliberately not used to construct the retry.
    assert.equal(first.status, 201);
    const second = await run();
    assert.equal(second.status, 201);
    assert.deepEqual(await second.json(), await first.json());
    if (action === 'publish') {
      assert.equal((await remove(req(a, '/api/account/profile', undefined, 'DELETE'))).status, 200);
      assert.ok([401, 403].includes((await run()).status));
    }
  }
  assert.equal(await prisma.listing.count({ where: { sellerId: seller.id } }), 2);
});

test('PostgreSQL C14 Google and Apple callbacks cannot inherit archived proof or silently merge accounts', config, async t => {
  const { a, seller, buyer, req, requestCode, verify, get } = await setup(t);
  assert.equal((await verify(a, await requestCode(a, fixturePhone(20)))).status, 200);
  assert.equal((await remove(req(a, '/api/account/profile', undefined, 'DELETE'))).status, 200);
  const request = req(a, '/');
  const apple = { ...buyer, email: seller.email };
  // A provider that already has an active identity must not gain a second
  // account by presenting the email of a different, archived identity.
  await assert.rejects(persistUserRegistration(request, apple), /ACCOUNT_IDENTITY_UNAVAILABLE/);
  const freshApple = { ...buyer, id: 'apple:' + seller.id };
  t.after(async () => {
    await prisma.user.deleteMany({ where: { id: { startsWith: freshApple.id + ':r:' } } });
  });
  const results = await Promise.allSettled([seller, freshApple].map(u => persistUserRegistration(request, u)));
  assert.equal(results.filter(res => res.status === 'fulfilled').length, 1);
  const current = await prisma.user.findUniqueOrThrow({ where: { email: seller.email } });
  assert.notEqual(current.id, seller.id);
  assert.equal(current.phoneVerifiedAt, null);
  assert.equal(current.verifiedPhoneHash, null);
  assert.ok((await get()).deletedAt);
});

test('PostgreSQL OTP rejects invalid payloads and ambiguous provider replies without disclosing input', config, async t => {
  const { a, b, req, requestCode, calls, transport, post, verify, check } = await setup(t);
  const destination = fixturePhone(21);
  const payload = { action: 'send', phone: destination };
  assert.equal((await post('', payload)).status, 401);
  const invalid = req(a, phonePath, payload);
  invalid.headers.set('content-type', 'text/plain');
  assert.equal((await phone(invalid)).status, 400);
  assert.equal((await post(a, { ...payload, payload: 'x'.repeat(1200) })).status, 413);
  assert.equal(calls.length, 0);
  transport.accepted = false;
  assert.equal((await post(a, payload)).status, 503);
  assert.equal((await check(a)).verified, false);
  transport.accepted = true;
  const attempt = await requestCode(b, fixturePhone(22));
  transport.status = 500;
  const result = await verify(b, attempt);
  assert.equal(result.status, 503);
  assert.match(result.headers.get('cache-control')!, /no-store/);
  const text = await result.text();
  for (const input of [attempt, otp, fixturePhone(22)]) assert.ok(!text.includes(input));
  transport.status = 200;
  assert.equal((await verify(b, attempt)).status, 422);
  assert.equal((await check(b)).verified, false);
  assert.equal(calls.length, 3);
});

// Discover all account-bound write handlers, including new HTTP verbs on an existing route.
// Exceptions are limited to sign-in, OTP, telemetry, erasure, reset and push opt-out.
test('local access matrix checks every protected HTTP write before parsing or reserving work', config, async t => {
  const { a, b, admin, req, requestCode, verify, calls } = await setup(t);
  const routes = readdirSync('app/api', { recursive: true, encoding: 'utf8' })
    .map(file => file.replaceAll('\\', '/'))
    .filter(file => /^(marketplace|account|notifications|push|mobile)\//.test(file) &&
      file.endsWith('/route.ts') && !['account/phone/route.ts', 'chat/reset/route.ts'].includes(file));
  const violations: string[] = [];
  const handlers: { key: string; run: (token: string) => Promise<Response> }[] = [];
  for (const file of routes.sort()) {
    const routeModule = await import('../app/api/' + file);
    for (const verb of ['POST', 'PATCH', 'PUT', 'DELETE', 'GET']) {
      if (verb === 'GET' && !file.endsWith('/contact/route.ts')) continue;
      if (verb === 'DELETE' && /^(account\/profile\/route|push|mobile)/.test(file)) continue;
      const handler = routeModule[verb];
      if (typeof handler !== 'function') continue;
      const path = '/api/' + file.slice(0, -9);
      const params = Object.fromEntries([...path.matchAll(/\[(\w+)\]/g)].map(([, name]) => [name, 'missing']));
      handlers.push({ key: verb + ' ' + path, run: token => handler(
        req(token, path.replace(/\[\w+\]/g, 'missing'), verb === 'GET' ? undefined : {}, verb),
        { params: Promise.resolve(params) },
      ) });
    }
  }
  assert.ok(handlers.length >= 25);
  const counts = () => Promise.all([prisma.userReport.count(), prisma.report.count(), prisma.conversationMessage.count(),
    prisma.apiIdempotencyKey.count(), prisma.notificationDeliveryJob.count(), prisma.listing.count(), prisma.evidenceCase.count()]);
  const before = await counts();
  for (const { key, run } of handlers) {
    const guest = await run('');
    const rejected = await run(a);
    const error = await rejected.json().catch(() => null);
    if (guest.status !== 401) violations.push(key + ' guest ' + guest.status);
    if (rejected.status !== 403 || error?.error !== 'phone_verification_required' ||
        error?.code !== 'PHONE_VERIFICATION_REQUIRED' || !error.verificationRequired) violations.push(key + ' unverified ' + rejected.status);
  }
  assert.deepEqual(await counts(), before);
  assert.equal(calls.length, 0);
  assert.deepEqual(violations, []);
  for (const [token, suffix] of [[b, 72], [admin, 73]] as const) {
    assert.equal((await verify(token, await requestCode(token, fixturePhone(suffix)))).status, 200);
  }
  for (const { key, run } of handlers) {
    const codes: number[] = [];
    for (const token of [b, admin]) {
      const response = await run(token);
      codes.push(response.status);
      const data = await response.json().catch(() => null);
      assert.notEqual(data?.error, 'phone_verification_required', key);
    }
    t.diagnostic('guard ' + key + ' verified-invalid-fixture ' + codes.join('/'));
  }
});

test('report targets, self reports, duplicate submission and two-sided inbox visibility after OTP', config, async t => {
  const { a, b, admin, req, seller, buyer, requestCode, verify } = await setup(t);
  const listing = await prisma.listing.create({ data: { sellerId: seller.id, title: 'Fixture', category: 'other', status: 'published' } });
  const thread = await prisma.conversation.create({ data: { listingId: listing.id, buyerId: buyer.id, sellerId: seller.id } });
  const original = await prisma.conversationMessage.create({ data: { conversationId: thread.id, senderId: seller.id, body: 'fixture' } });
  const ctx = { params: Promise.resolve({ listingId: listing.id }) };
  const chat = { params: Promise.resolve({ conversationId: thread.id }) };
  const report = (token: string) => listingReport(req(token, postPath + '/' + listing.id + '/reports', { reason: 'fraud' }), ctx);
  const direct = (token: string, userId = seller.id) => profileReport(
    req(token, '/api/marketplace/users/' + encodeURIComponent(userId) + '/reports', { reason: 'profile_report' }));
  const path = startPath + '/' + thread.id;
  const chatState = async (token: string) => (await read(req(token, path), chat)).json();
  const viaChat = (token: string) => send(req(token, path, { action: 'report_user', details: 'تجربة 🔍' }), chat);
  const hide = (token: string) => hideChat(req(token, path, undefined, 'DELETE'), chat);
  const visible = async (id: string) => (await listUserConversationsPage(id)).items.some(row => row.id === thread.id);
  // Listing evidence belongs to the advertiser. Only the conversation contains both accounts.
  const where = { listingId: listing.id };
  try {
    for (const action of [report, direct, viaChat, hide]) {
      assert.equal((await action('')).status, 401);
      assert.equal((await action(b)).status, 403);
    }
    assert.equal(await prisma.evidenceCase.count({ where }), 0);
    assert.equal(await prisma.conversationMessage.count({ where: { conversationId: thread.id } }), 1);
    for (const [token, suffix] of [[a, 41], [b, 42], [admin, 43]] as const) {
      assert.equal((await verify(token, await requestCode(token, fixturePhone(suffix)))).status, 200);
    }
    assert.equal((await report(a)).status, 409);
    for (const attempt of [() => direct(a), () => direct(b), () => direct(b, 'absent'), () => direct(b)]) {
      const retired = await attempt();
      assert.equal(retired.status, 410);
      assert.equal((await retired.json()).error, 'profile_reporting_removed');
    }
    assert.equal(await prisma.userReport.count({ where: { reporterId: { in: [buyer.id, seller.id] } } }), 0);
    assert.equal(await prisma.evidenceCase.count({ where }), 0);
    assert.equal((await viaChat(admin)).status, 404);
    assert.equal((await hide(admin)).status, 404);
    assert.equal((await chatState(b)).isReported, false);
    for (const action of [report, viaChat]) {
      assert.equal((await action(b)).status, 201);
      const duplicate = await action(b);
      assert.equal(duplicate.status, 409);
      assert.equal((await duplicate.json()).error, 'already_reported');
    }
    assert.equal(await prisma.report.count({ where: { reporterId: buyer.id, listingId: listing.id } }), 1);
    assert.deepEqual(await prisma.userReport.findMany({ where: { reporterId: buyer.id, targetUserId: seller.id }, select: { conversationId: true } }), [{ conversationId: thread.id }]);
    assert.equal((await chatState(b)).isReported, true);
    assert.equal((await chatState(a)).isReported, false);
    assert.equal((await hide(b)).status, 200);
    assert.equal(await visible(buyer.id), false);
    assert.equal(await visible(seller.id), true);
    assert.equal((await hide(a)).status, 200);
    assert.equal(await visible(seller.id), false);
    assert.ok(await prisma.conversationMessage.findUnique({ where: { id: original.id } }));
    assert.equal(await prisma.evidenceCase.count({ where }), 2);
    const adCase = await prisma.evidenceCase.findFirstOrThrow({ where: { ...where, sourceType: 'Report' } });
    const chatCase = await prisma.evidenceCase.findFirstOrThrow({ where: { ...where, sourceType: 'UserReport' } });
    assert.deepEqual(adCase.participantIds, [seller.id]);
    assert.ok(!JSON.stringify(adCase.snapshot).includes(buyer.id));
    assert.deepEqual(chatCase.participantIds, [buyer.id, seller.id]);
    assert.deepEqual(chatCase.conversationIds, [thread.id]);
    await prisma.conversationMessage.create({ data: { conversationId: thread.id, senderId: seller.id, body: 'new message' } });
    assert.equal(await visible(buyer.id), true);
    assert.equal(await visible(seller.id), true);

    const scope = { reporterId: buyer.id, conversationId: thread.id };
    const first = await prisma.userReport.findFirstOrThrow({ where: scope });
    await prisma.userReport.update({ where: { id: first.id }, data: { resolution: 'review' } });
    assert.equal((await chatState(b)).isReported, true);
    assert.equal((await viaChat(b)).status, 409);
    assert.equal(await prisma.evidenceCase.count({ where }), 2);
    await prisma.userReport.update({ where: { id: first.id }, data: { status: 'dismissed', resolution: 'dismiss', resolvedAt: new Date() } });
    assert.equal((await chatState(b)).isReported, false);
    assert.equal((await viaChat(b)).status, 201);
    assert.equal((await viaChat(b)).status, 409);
    const next = await prisma.userReport.findMany({ where: { ...scope, status: 'open' } });
    assert.equal(next.length, 1);
    assert.notEqual(next[0].id, first.id);
    assert.equal(await prisma.evidenceCase.count({ where }), 3);
    assert.equal((await report(b)).status, 409);
    t.after(async () => { await prisma.adminAuditLog.deleteMany({ where: { targetId: next[0].id } }); });
    assert.equal((await setUserReportModerationStatus(next[0].id, 'restrict')).status, 'reviewed');
    for (const [token, actor] of [[a, seller], [b, buyer]] as const) {
      const state = await chatState(token);
      assert.equal(state.isReported, false);
      assert.equal(state.blockStatus.administrative, true);
      assert.equal((await listUserConversationsPage(actor.id)).items.find(row => row.id === thread.id)?.deletionRestricted, true);
      const removal = await hide(token);
      assert.equal(removal.status, 403);
      assert.equal((await removal.json()).error, 'conversation_deletion_restricted');
      for (const mode of token === a ? ['for_me', 'for_everyone'] : ['for_me']) {
        const denied = await send(req(token, path, { action: 'delete_message', mode, messageId: original.id }), chat);
        assert.equal(denied.status, 403);
        assert.equal((await denied.json()).error, 'conversation_deletion_restricted');
      }
      assert.equal(await visible(actor.id), true);
    }
    const preserved = await prisma.conversationMessage.findUniqueOrThrow({ where: { id: original.id } });
    assert.equal(preserved.body, original.body);
    assert.equal(preserved.type, original.type);
    const markers = Object.keys(preserved.metadata ?? {});
    assert.ok(!markers.includes('deletedFor') && !markers.includes('deletedForEveryone'));

  } finally {
    const ids = (await prisma.evidenceCase.findMany({ where, select: { id: true } })).map(row => row.id);
    await prisma.evidenceCase.updateMany({ where, data: { status: 'disposing' } });
    await prisma.evidenceEvent.deleteMany({ where: { caseId: { in: ids } } });
    await prisma.evidenceAsset.deleteMany({ where: { caseId: { in: ids } } });
    await prisma.evidenceCase.updateMany({ where, data: {
      status: 'disposed', snapshot: {}, snapshotHash: '', participantIds: [], conversationIds: [], listingId: null,
    } });
    await prisma.evidenceCase.deleteMany({ where: { id: { in: ids } } });
  }
});
