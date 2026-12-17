import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { cleanupEmptyConversations, cleanupHiddenConversations, cleanupEndedListingConversations } from '@/agent/marketplace/conversation-retention';
import { cleanupUnreferencedListings, permanentListingBlocker } from '@/lib/admin/maintenance';
import { cleanupOperationalRecords } from '@/lib/admin/scheduled-cleanup';
import { retentionCutoff } from '@/lib/platform/retention';
import { prisma } from '@/lib/db/prisma';
import { actOnCaseEvidence, copyEvidenceAssets, evidenceHash, hasProtectedUserEvidence, readCaseEvidence } from '@/agent/marketplace/evidence';
import { createSessionCookie } from '@/lib/auth/session';
import { DELETE as deleteAccount } from '@/app/api/account/profile/route';
import { DELETE as adminDeleteAccount, PATCH as adminUpdateAccount } from '@/app/api/admin/users/[userId]/route';
import { GET as getAuthSession } from '@/app/api/auth/session/route';
import { persistGoogleUserRegistration } from '@/lib/auth/google';
import { persistUserRegistration, selfAccountDeletionOperation } from '@/lib/auth/registration';
import { acknowledgeReportNotification, listReportNotifications } from '@/lib/admin/report-notifications';
import { processImageObjectCleanup } from '@/agent/marketplace/image-object-cleanup';
import { imageRecoveryKey } from '@/agent/marketplace/image-recovery';
import { cleanupListingVideos, getPublishedListingVideo } from '@/agent/marketplace/listing-video';
import { mergeAppleAuthorization } from '@/lib/auth/apple-authorization';
import { phoneDigest } from '@/lib/auth/phone-verification';
import { listModerationQueuePage, listUserConversationsPage, setReportModerationStatus, setUserReportModerationStatus, reportListing, reportConversationUser } from '@/agent/marketplace/repository';
import { sectionKeys } from '@/lib/admin/evidence-print';

const enabled = process.env.SMARTSTORE_DB_INTEGRATION === '1' && Boolean(process.env.DATABASE_URL);

test('database report notifications share concurrent acknowledgements without resolving either report type', { skip: !enabled }, async () => {
  const f = await fixture();
  try {
    const report = await prisma.report.create({ data: { listingId: f.listing.id, reporterId: f.buyer.id, reason: 'fraud' } });
    const conversationReport = await prisma.userReport.create({ data: { reporterId: f.buyer.id, targetUserId: f.seller.id, conversationId: f.conversation.id, reason: 'conversation_report' } });
    const evidence = await prisma.evidenceCase.findUniqueOrThrow({ where: { sourceType_sourceId: { sourceType: 'Report', sourceId: report.id } } });
    const otherCase = await prisma.evidenceCase.findUniqueOrThrow({ where: { sourceType_sourceId: { sourceType: 'UserReport', sourceId: conversationReport.id } } });
    const before = await listReportNotifications(1, 48);
    assert.ok(before.notifications.some(item => item.id === evidence.id && item.title === 'Original desk'));
    assert.ok(before.notifications.some(item => item.id === otherCase.id && item.sourceType === 'UserReport'));
    const results = await Promise.all(Array.from({ length: 4 }, (_, index) => acknowledgeReportNotification(evidence.id, index % 2 ? f.buyer.id : f.seller.id)));
    assert.ok(results.every(Boolean));
    const events = await prisma.evidenceEvent.findMany({ where: { caseId: evidence.id, action: 'notification.viewed' } });
    assert.equal(events.length, 1);
    assert.ok([f.buyer.id, f.seller.id].includes(events[0].actorId!));
    assert.equal((await prisma.report.findUniqueOrThrow({ where: { id: report.id } })).status, 'open');
    assert.equal((await prisma.userReport.findUniqueOrThrow({ where: { id: conversationReport.id } })).status, 'open');
    const after = await listReportNotifications(1, 48);
    assert.ok(!after.notifications.some(item => item.id === evidence.id));
    assert.ok(after.notifications.some(item => item.id === otherCase.id));
    const preserved = await prisma.evidenceCase.findUniqueOrThrow({ where: { id: evidence.id } });
    assert.equal(preserved.snapshotHash, evidence.snapshotHash);
    assert.deepEqual(preserved.snapshot, evidence.snapshot);
    assert.equal(preserved.status, 'open');
  } finally { await cleanup(f); }
});

async function fixture() {
  const suffix = randomUUID();
  const seller = await prisma.user.create({ data: { id: `evidence-seller-${suffix}`, email: `evidence-seller-${suffix}@example.test` } });
  const buyer = await prisma.user.create({ data: { id: `evidence-buyer-${suffix}`, email: `evidence-buyer-${suffix}@example.test` } });
  const other = await prisma.user.create({ data: { id: `evidence-other-${suffix}`, email: `evidence-other-${suffix}@example.test` } });
  const listing = await prisma.listing.create({ data: { sellerId: seller.id, category: 'other', title: 'Original desk', description: 'Original description', price: 100, status: 'published' } });
  const conversation = await prisma.conversation.create({ data: { listingId: listing.id, sellerId: seller.id, buyerId: buyer.id } });
  const unrelated = await prisma.conversation.create({ data: { listingId: listing.id, sellerId: seller.id, buyerId: other.id } });
  await prisma.conversationMessage.createMany({ data: Array.from({ length: 65 }, (_, i) => ({ conversationId: conversation.id, senderId: seller.id, body: `original-${i}` })) });
  await prisma.conversationMessage.create({ data: { conversationId: unrelated.id, senderId: other.id, body: 'unrelated private message' } });
  return { seller, buyer, other, listing, conversation, unrelated };
}

async function cleanup(f: Awaited<ReturnType<typeof fixture>>, extraUsers: string[] = []) {
  const cases = await prisma.evidenceCase.findMany({ where: { OR: [{ listingId: f.listing.id }, { participantIds: { has: f.buyer.id } }, { sourceId: { in: (await prisma.report.findMany({ where: { listingId: f.listing.id }, select: { id: true } })).map(r => r.id) } }] }, select: { id: true } });
  const ids = cases.map(c => c.id);
  // Dedicated integration database only: fixture cleanup is not a product operation.
  const children = await prisma.evidenceCase.findMany({ where: { id: { in: ids }, snapshot: { path: ['sharedCaseId'], string_starts_with: 'Report:' } }, select: { id:true } });
  const childIds = children.map(c=>c.id);
  await prisma.evidenceCase.updateMany({ where: { id: { in: childIds } }, data: { status: 'disposing' } });
  await prisma.evidenceCase.updateMany({ where: { id: { in: childIds } }, data: { status:'disposed', snapshot:{},snapshotHash:'',participantIds:[],conversationIds:[],listingId:null } });
  await prisma.evidenceCase.updateMany({ where: { id: { in: ids, notIn:childIds } }, data: { status: 'disposing' } });
  await prisma.evidenceEvent.deleteMany({ where: { caseId: { in: ids } } });
  await prisma.evidenceAsset.deleteMany({ where: { caseId: { in: ids } } });
  await prisma.evidenceCase.updateMany({ where: { id: { in: ids } }, data: { status: 'disposed', snapshot: {}, snapshotHash: '', participantIds: [], conversationIds: [], listingId: null } });
  await prisma.evidenceCase.deleteMany({ where: { id: { in: ids } } });
  const userIds = [f.seller.id, f.buyer.id, f.other.id, ...extraUsers];
  await prisma.adminAuditLog.deleteMany({ where: { targetType: 'evidence_case', targetId: { in: ids } } });
  await prisma.adminAuditLog.deleteMany({ where: { targetType: 'user', targetId: { in: userIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
}

test('report paths freeze both parties, verify the actual contact and never export phone credentials', { skip: !enabled }, async t => {
  const saved = process.env.PHONE_INDEX_KEY;
  process.env.PHONE_INDEX_KEY = 'ab'.repeat(32);
  t.after(() => {
    if (saved === undefined) delete process.env.PHONE_INDEX_KEY;
    else process.env.PHONE_INDEX_KEY = saved;
  });
  const f = await fixture();
  try {
    const phoneNumber = '+966500000000';
    const verifiedPhoneHash = phoneDigest('destination', phoneNumber);
    const phoneVerifiedAt = new Date('2026-01-09T08:12:34.567Z');
    await prisma.user.update({ where: { id: f.buyer.id }, data: { phoneNumber, phoneVerifiedAt, verifiedPhoneHash } });
    await prisma.user.update({ where: { id: f.seller.id }, data: { phoneNumber: '+966500000001' } });
    const listingReport = await reportListing(f.listing.id, f.buyer.id, 'fraud');
    const chatReport = await reportConversationUser(f.conversation.id, f.buyer.id, { reason: 'conversation_report' });
    assert.ok(listingReport.report && chatReport.report);
    const cases = await prisma.evidenceCase.findMany({ where: { listingId: f.listing.id } });
    assert.equal(cases.length, 2);
    assert.deepEqual(new Set(cases.map(row => row.sourceId)), new Set([listingReport.report.id, chatReport.report.id]));
    await prisma.user.update({ where: { id: f.buyer.id }, data: { phoneNumber: '+966500000002' } });
    await prisma.user.update({ where: { id: f.seller.id }, data: { deletedAt: new Date(), closedBy: 'admin' } });
    for (const evidence of cases) {
      const { participants } = evidence.snapshot as { participants: Array<Record<string, unknown>> };
      if (evidence.sourceType==='Report') {
        assert.equal(participants.length,1);
        assert.doesNotMatch(JSON.stringify(evidence.snapshot),/evidence-buyer-|966500000000/);
      } else {
        assert.equal(participants.length,2);
        assert.equal(participants[0].id,f.buyer.id);
        assert.equal(participants[0].phoneVerified,true);
        assert.equal(participants[0].phoneNumber,phoneNumber);
        assert.equal(Date.parse(String(participants[0].phoneVerifiedAt)),phoneVerifiedAt.getTime());
        assert.equal(Date.parse(String(participants[0].accountCreatedAt)),f.buyer.createdAt.getTime());
      }
      const seller = participants.at(-1)!;
      assert.equal(seller.id,f.seller.id);
      assert.equal(seller.phoneVerified,false);
      assert.equal(seller.phoneVerifiedAt,null);
      assert.equal(seller.accountStatus,'active');
      const current = await prisma.evidenceCase.findUniqueOrThrow({ where: { id: evidence.id }, include: { events: true } });
      assert.deepEqual(current.snapshot, evidence.snapshot);
      assert.equal(current.snapshotHash, evidence.snapshotHash);
      assert.ok(!JSON.stringify(current).includes(verifiedPhoneHash));
      assert.ok(!JSON.stringify(current).includes('verifiedPhoneHash'));
    }
    const direct = await prisma.userReport.create({ data: { reporterId: f.buyer.id, targetUserId: f.seller.id, reason: 'profile_report', status: 'dismissed' } });
    const extra = await prisma.evidenceCase.findUniqueOrThrow({ where: { id: 'UserReport:' + direct.id } });
    const parties = (extra.snapshot as { participants: Array<Record<string, unknown>> }).participants;
    assert.equal(parties[1].accountStatus, 'disabled');
    assert.equal(parties[0].phoneVerified, null, 'proof does not escape the report transaction');
  } finally { await cleanup(f); }
});

test('official print requests enforce access and scope, return all pages and audit preparation without copying messages', { skip: !enabled }, async () => {
  const f = await fixture();
  const session = { user: { id: f.other.id, email: f.other.email }, issuedAt: Date.now(), expiresAt: Date.now() + 60_000 };
  const request = { action: 'evidence_print', authority: 'جهة اختبار', reference: 'TEST-024', purpose: 'اختبار معزول', sections: sectionKeys };
  try {
    await prisma.conversationMessage.create({ data: {
      conversationId: f.conversation.id, senderId: f.seller.id, type: 'contact_share',
      body: 'official_contact_share', metadata: { phoneNumber: '+966500000003' },
    } });
    const { id } = await prisma.report.create({ data: { reporterId: f.buyer.id, listingId: f.listing.id, reason: 'fraud' } });
    const caseId = 'Report:' + id;
    const prepare = (overrides = {}) => actOnCaseEvidence('Report', id, session, { ...request, ...overrides });
    await prisma.user.update({ where: { id: f.other.id }, data: { role: 'moderator' } });
    assert.equal((await prepare())?.status, 403);
    await prisma.user.update({ where: { id: f.other.id }, data: { role: 'admin' } });
    assert.equal((await prepare({ reference: '  ' }))?.status, 400);
    assert.equal((await prepare({ sections: ['unknown'] }))?.status, 400);
    assert.equal(await prisma.evidenceEvent.count({ where: { caseId, action: 'case.print_prepared' } }), 0);
    await prisma.evidenceEvent.createMany({ data: Array.from({ length: 59 }, (_, i) => ({
      caseId, action: 'ConversationMessage.insert', payload: { body: 'fixture-event-' + i, verifiedPhoneHash: 'do-not-copy' },
    })) });
    await prisma.user.update({ where: { id: f.seller.id }, data: { name: 'private-account-change' } });
    await prisma.report.update({ where: { id }, data: { status: 'dismissed' } });
    const count = await prisma.evidenceEvent.count({ where: { caseId } });
    const response = await prepare();
    assert.equal(response?.status, 200);
    assert.match(response!.headers.get('Cache-Control')!, /no-store/);
    const full = await response!.json();
    assert.equal(full.report.status, 'dismissed');
    assert.equal(full.original.status, 'open');
    assert.equal(full.messages,undefined);
    assert.equal(full.events.length,count-59);
    assert.equal(full.participants.length,1);
    assert.doesNotMatch(JSON.stringify(full),/fixture-event|evidence-buyer-|966500000003|do-not-copy|verifiedPhoneHash|unrelated private message|private-account-change/);
    const partial = await (await prepare({ sections: ['history'] }))!.json();
    assert.equal(partial.messages, undefined);
    assert.equal(partial.participants, undefined);
    assert.doesNotMatch(JSON.stringify(partial), /fixture-event|private-account-change|evidence-buyer-|evidence-seller-/);
    const audit = await prisma.adminAuditLog.findMany({ where: { targetId: caseId, action: 'manage_evidence' } });
    assert.equal(audit.length, 2);
    assert.match(JSON.stringify(audit), /case.print_prepared/);
    assert.doesNotMatch(JSON.stringify(audit), /fixture-event-|original-0/);
    const chatOnly = await (await prepare({ sections: ['history', 'messages'] }))!.json();
    assert.equal(chatOnly.messages,undefined);
    assert.doesNotMatch(JSON.stringify(chatOnly), /fixture-event-58|official_contact_share/);
    const chat = await prisma.userReport.create({data:{ reporterId:f.buyer.id, targetUserId:f.seller.id, conversationId:f.conversation.id,reason:'conversation_report' }});
    const chatFull = await (await actOnCaseEvidence('UserReport',chat.id,session,request))!.json();
    assert.equal(chatFull.messages.length,66);
    assert.match(JSON.stringify(chatFull.messages),/966500000003/);
    assert.doesNotMatch(JSON.stringify(chatFull),/Original desk|unrelated private message/);
    const anonymous = await (await actOnCaseEvidence('UserReport',chat.id,session,{...request,sections:['messages']}))!.json();
    assert.doesNotMatch(JSON.stringify(anonymous),/evidence-buyer-|evidence-seller-|966500000003/);
    const archive = await prepare({action:'evidence_download'});
    assert.equal(archive?.headers.get('Content-Type'),'application/zip');
    const zip = Buffer.from(await archive!.arrayBuffer());
    assert.equal(zip.readUInt32LE(),0x04034b50);
    assert.equal(zip.readUInt32LE(zip.length-22),0x06054b50);
    assert.match(zip.toString(),/manifest.json/);
    assert.doesNotMatch(zip.toString(),/evidence-buyer-|fixture-event|unrelated private message/);
    assert.doesNotMatch(JSON.stringify(chatOnly), /966500000003|evidence-buyer-|evidence-seller-/);
    await prisma.evidenceCase.update({ where: { id: caseId }, data: { captureStatus: 'incomplete' } });
    assert.equal((await prepare())?.status, 409);
    // Historical profile reports must remain accessible after retiring their creation endpoint.
    const profile = await prisma.userReport.create({ data: { reporterId: f.buyer.id, targetUserId: f.seller.id, reason: 'profile_report' } });
    const profilePacket = await (await actOnCaseEvidence('UserReport', profile.id, session, request))!.json();
    assert.equal(profilePacket.kind, 'بلاغ حساب');
    assert.equal(profilePacket.messages, undefined);
    assert.equal(profilePacket.listing, undefined);
    await prisma.evidenceCase.update({ where: { id: caseId }, data: { status: 'disposing' } });
    assert.equal((await prepare({ sections: [] }))?.status, 409);
  } finally { await cleanup(f); }
});

test('database evidence ignores subsequent account changes but never captures or returns Apple authorization credentials', { skip: !enabled }, async t => {
  const f = await fixture();
  const previousSecret = process.env.AUTH_SECRET;
  process.env.AUTH_SECRET = 'isolated-evidence-credential-regression-secret';
  t.after(() => {
    if (previousSecret === undefined) delete process.env.AUTH_SECRET;
    else process.env.AUTH_SECRET = previousSecret;
  });
  try {
    const report = await prisma.report.create({ data: { listingId: f.listing.id, reporterId: f.buyer.id, reason: 'fraud' } });
    const evidence = await prisma.evidenceCase.findUniqueOrThrow({ where: { sourceType_sourceId: { sourceType: 'Report', sourceId: report.id } } });
    const grant = mergeAppleAuthorization(f.seller.id, null, { clientId: 'com.souqhamad.evidence-fixture', subject: f.seller.id, token: 'synthetic-private-refresh-token', tokenType: 'refresh_token' });
    await prisma.user.update({ where: { id: f.seller.id }, data: { name: 'Retained profile update', appleAuthorizationTokens: grant } });
    const saved = await prisma.user.findUniqueOrThrow({ where: { id: f.seller.id } });
    assert.deepEqual(saved.appleAuthorizationTokens, grant, 'account revocation credentials must still be retained on User');
    assert.equal(await prisma.evidenceEvent.count({where:{caseId:evidence.id,action:'User.update'}}),0);
    // Simulate a historical payload from before the migration; the response
    // boundary also protects it if app code is deployed before the migration.
    const historical = await prisma.evidenceEvent.create({ data: { caseId: evidence.id, action: 'User.update', payload: { before: { id: f.seller.id, appleAuthorizationTokens: grant }, after: { id: f.seller.id, name: 'Retained historical update' } } } });
    const [{ sanitized }] = await prisma.$queryRaw<Array<{ sanitized: unknown }>>`SELECT evidence_redact_credentials(${JSON.stringify(historical.payload)}::jsonb) AS sanitized`;
    assert.deepEqual(sanitized, { before: { id: f.seller.id }, after: { id: f.seller.id, name: 'Retained historical update' } });
    const response = await readCaseEvidence('Report', report.id, f.buyer.id, new Request('https://example.test/evidence'));
    assert.equal(response.status, 200);
    assert.ok(!JSON.stringify(await response.json()).includes('appleAuthorizationTokens'));
    const preserved = await prisma.evidenceCase.findUniqueOrThrow({ where: { id: evidence.id } });
    assert.deepEqual(preserved.snapshot, evidence.snapshot);
    assert.equal(preserved.snapshotHash, evidence.snapshotHash);
    const [guard] = await prisma.$queryRaw<Array<{ enabled: string }>>`SELECT t.tgenabled::text AS enabled FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relname = 'EvidenceEvent' AND t.tgname = 'evidence_immutable'`;
    assert.equal(guard.enabled, 'O');
    await assert.rejects(() => prisma.evidenceEvent.update({ where: { id: historical.id }, data: { payload: {} } }), /immutable_evidence_event/);
  } finally { await cleanup(f); }
});

test('database evidence captures all related messages, excludes other buyers, preserves versions and guards cascades', { skip: !enabled }, async () => {
  const f = await fixture();
  try {
    const report = await prisma.report.create({ data: { listingId: f.listing.id, reporterId: f.buyer.id, reason: 'fraud' } });
    const evidence = await prisma.evidenceCase.findUniqueOrThrow({ where: { sourceType_sourceId: { sourceType: 'Report', sourceId: report.id } } });
    const snapshot = evidence.snapshot as { listing: { title: string } };
    assert.doesNotMatch(JSON.stringify(snapshot),/messages|commissions|evidence-buyer-|unrelated private message/);
    const chat = await prisma.userReport.create({data:{reporterId:f.buyer.id,targetUserId:f.seller.id,conversationId:f.conversation.id,reason:'conversation_report'}});
    const saved = await prisma.evidenceCase.findUniqueOrThrow({where:{id:'UserReport:'+chat.id}});
    assert.equal((saved.snapshot as {messages:unknown[]}).messages.length,65);
    assert.doesNotMatch(JSON.stringify(saved.snapshot),/Original desk|images|commissions|unrelated private message/);
    await prisma.conversationMessage.create({data:{conversationId:f.conversation.id,senderId:f.buyer.id,body:'Later text'}});
    assert.deepEqual((await prisma.evidenceCase.findUniqueOrThrow({where:{id:saved.id}})).snapshot,saved.snapshot);
    assert.equal(snapshot.listing.title, 'Original desk');
    assert.equal(evidence.snapshotHash.length, 64);
    const previousStore = process.env.SMARTSTORE_MARKETPLACE_STORE;
    process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
    try {
      const first = await readCaseEvidence('UserReport', chat.id, f.seller.id, new Request('http://localhost/evidence?page=1'));
      const second = await readCaseEvidence('UserReport', chat.id, f.seller.id, new Request('http://localhost/evidence?page=2'));
      assert.equal((await first.json()).evidenceCase.snapshot.messages.length, 50);
      assert.equal((await second.json()).evidenceCase.snapshot.messages.length, 15);
      assert.ok(await prisma.adminAuditLog.count({ where: { adminId: f.seller.id, action: 'manage_evidence', targetId: saved.id } }));
    } finally { if (previousStore === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE; else process.env.SMARTSTORE_MARKETPLACE_STORE = previousStore; }
    await prisma.listing.update({ where: { id: f.listing.id }, data: { title: 'Edited normally' } });
    const message = await prisma.conversationMessage.findFirstOrThrow({where:{conversationId:f.conversation.id,body:'original-0'}});
    await prisma.conversationMessage.update({ where: { id: message.id }, data: { body: 'message_deleted', type: 'message_deleted' } });
    const preserved = await prisma.evidenceCase.findUniqueOrThrow({ where: { id: evidence.id } });
    assert.deepEqual(preserved.snapshot, evidence.snapshot);
    assert.equal(preserved.snapshotHash, evidence.snapshotHash);
    assert.equal(await prisma.evidenceEvent.count({ where:{caseId:{in:[evidence.id,saved.id]},action:{in:['Listing.update','ConversationMessage.update','ConversationMessage.insert']}}}),0);
    assert.deepEqual((await prisma.evidenceCase.findUniqueOrThrow({where:{id:saved.id}})).snapshot,saved.snapshot);
    for (const erase of [
      () => prisma.user.delete({ where: { id: f.seller.id } }),
      () => prisma.user.delete({ where: { id: f.buyer.id } }),
      () => prisma.listing.delete({ where: { id: f.listing.id } }),
      () => prisma.conversation.delete({ where: { id: f.conversation.id } }),
      () => prisma.report.delete({ where: { id: report.id } }),
    ]) await assert.rejects(erase, /evidence_protected/);
    assert.equal(await hasProtectedUserEvidence(f.seller.id), true);
    await prisma.report.update({ where: { id: report.id }, data: { status: 'reviewed' } });
    const closed = await prisma.evidenceCase.findUniqueOrThrow({ where: { id: evidence.id } });
    assert.equal(closed.status, 'closed');
    assert.ok(closed.closedAt && closed.retainUntil);
    assert.equal(closed.retainUntil.getTime() - closed.closedAt.getTime(), 30 * 86_400_000);
    await assert.rejects(() => prisma.report.delete({ where: { id: report.id } }), /evidence_protected/);
  } finally { await cleanup(f); }
});

test('evidence starts a 30-day period on closed report creation and reclosure, respecting holds and extensions', { skip: !enabled }, async t => {
  const f = await fixture();
  const previous = process.env.SMARTSTORE_ADMIN_EMAILS;
  process.env.SMARTSTORE_ADMIN_EMAILS = f.seller.email;
  t.after(() => {
    if (previous === undefined) delete process.env.SMARTSTORE_ADMIN_EMAILS;
    else process.env.SMARTSTORE_ADMIN_EMAILS = previous;
  });
  const session = { user: { id: f.seller.id, email: f.seller.email }, issuedAt: Date.now(), expiresAt: Date.now() + 60_000 };
  try {
    const report = await prisma.userReport.create({ data: {
      reporterId: f.buyer.id, targetUserId: f.seller.id, conversationId: f.conversation.id, reason: 'abuse', status: 'dismissed',
    } });
    const read = () => prisma.evidenceCase.findUniqueOrThrow({ where: {
      sourceType_sourceId: { sourceType: 'UserReport', sourceId: report.id },
    } });
    const first = await read();
    assert.ok(first.closedAt && first.retainUntil);
    assert.equal(first.retainUntil.getTime() - first.closedAt.getTime(), 30 * 86_400_000);
    await prisma.evidenceCase.update({ where: { id: first.id }, data: { legalHold: true } });
    await prisma.userReport.update({ where: { id: report.id }, data: { status: 'open' } });
    assert.equal((await read()).retainUntil, null);
    await prisma.userReport.update({ where: { id: report.id }, data: { status: 'reviewed' } });
    const closed = await read();
    assert.ok(closed.closedAt && closed.retainUntil && closed.legalHold);
    assert.equal(closed.retainUntil.getTime() - closed.closedAt.getTime(), 30 * 86_400_000);
    const extension = new Date(closed.retainUntil.getTime() + 30 * 86_400_000);
    const extend = (days: number) => actOnCaseEvidence('UserReport', report.id, session, {
      action: 'evidence_extend', reason: 'Synthetic review extension', days,
    });
    assert.equal((await extend(180))?.status, 400);
    assert.deepEqual((await read()).retainUntil, closed.retainUntil);
    assert.equal((await extend(30))?.status, 200);
    assert.deepEqual((await read()).retainUntil, extension);
    await prisma.userReport.update({ where: { id: report.id }, data: { status: 'dismissed' } });
    assert.deepEqual((await read()).retainUntil, extension);
  } finally { await cleanup(f); }
});

test('database evidence preserves image sources on failed copy and permits unrelated edits', { skip: !enabled }, async () => {
  const f = await fixture();
  const previous = process.env.SMARTSTORE_MARKETPLACE_STORE;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  try {
    const image = await prisma.listingImage.create({ data: { listingId: f.listing.id, originalUrl: 'https://untrusted.example/picture.webp', displayUrl: 'https://untrusted.example/display.webp', thumbnailUrl: 'https://untrusted.example/thumb.webp', qualityScore: 90, status: 'approved' } });
    const chat = await prisma.userReport.create({ data: { reporterId: f.buyer.id, targetUserId: f.seller.id, conversationId: f.conversation.id, reason: 'abuse' } });
    assert.equal(await prisma.evidenceAsset.count({where:{caseId:'UserReport:'+chat.id}}),0);
    const report = await prisma.report.create({data:{listingId:f.listing.id,reporterId:f.buyer.id,reason:'fraud'}});
    const evidence = await prisma.evidenceCase.findUniqueOrThrow({ where: { sourceType_sourceId: { sourceType: 'Report', sourceId: report.id } } });
    assert.equal(await prisma.evidenceAsset.count({ where: { caseId: evidence.id } }), 1);
    await assert.rejects(() => prisma.listingImage.delete({ where: { id: image.id } }), /evidence_copy_pending/);
    await prisma.listing.update({ where: { id: f.listing.id }, data: { price: 150 } });
    await copyEvidenceAssets('Report', report.id);
    assert.equal((await prisma.evidenceCase.findUniqueOrThrow({ where: { id: evidence.id } })).captureStatus, 'incomplete');
    assert.equal(await prisma.evidenceAsset.count({ where: { caseId: evidence.id, status: 'failed' } }), 1);
    await assert.rejects(() => prisma.listingImage.delete({ where: { id: image.id } }), /evidence_copy_pending/);
    const untouched = await prisma.conversationMessage.create({ data: { conversationId: f.unrelated.id, senderId: f.other.id, body: 'still unrelated' } });
    assert.equal(await prisma.evidenceEvent.count({ where: { caseId: evidence.id, payload: { path: ['after', 'id'], equals: untouched.id } } }), 0);
  } finally { await cleanup(f); if (previous === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE; else process.env.SMARTSTORE_MARKETPLACE_STORE = previous; }
});

test('database self-deletion permits fresh registration while retaining evidence and rejecting old sessions', { skip: !enabled }, async () => {
  const f = await fixture();
  const extraUsers: string[] = [];
  const previous = process.env.SMARTSTORE_MARKETPLACE_STORE;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  try {
    const report = await prisma.report.create({ data: { listingId: f.listing.id, reporterId: f.buyer.id, reason: 'fraud' } });
    const evidence = await prisma.evidenceCase.findUniqueOrThrow({ where: { sourceType_sourceId: { sourceType: 'Report', sourceId: report.id } } });
    await prisma.user.update({ where: { id: f.seller.id }, data: { role: 'moderator' } });
    await prisma.pushSubscription.create({ data: { userId: f.seller.id, endpoint: `https://push.example.test/${f.seller.id}`, p256dh: 'synthetic', auth: 'synthetic' } });
    await prisma.mobilePushToken.create({ data: { userId: f.seller.id, token: `synthetic-${f.seller.id}`, platform: 'android' } });
    const cookie = createSessionCookie({ id: f.seller.id, email: f.seller.email }).split(';')[0];
    const result = await deleteAccount(new Request('http://localhost/api/account/profile', { method: 'DELETE', headers: { Cookie: cookie } }));
    assert.equal(result.status, 200);
    assert.ok((await prisma.user.findUniqueOrThrow({ where: { id: f.seller.id } })).deletedAt);
    assert.equal(await prisma.listing.count({ where: { id: f.listing.id } }), 1);
    assert.equal((await prisma.listing.findUniqueOrThrow({ where: { id: f.listing.id } })).status, 'deleted');
    assert.equal((await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversation.id } })).status, 'closed');
    assert.equal(await prisma.pushSubscription.count({ where: { userId: f.seller.id } }), 0);
    assert.equal(await prisma.mobilePushToken.count({ where: { userId: f.seller.id } }), 0);
    assert.equal(await prisma.conversationMessage.count({ where: { conversationId: f.conversation.id } }), 65);
    assert.equal(await prisma.report.count({ where: { listingId: f.listing.id } }), 1);
    const marker = await prisma.adminAuditLog.findFirstOrThrow({ where: {
      targetType: 'user', targetId: f.seller.id, action: 'delete_user',
      metadata: { path: ['operation'], equals: selfAccountDeletionOperation },
    } });
    assert.equal(marker.adminId, null);
    const registration = await persistGoogleUserRegistration(new Request('http://localhost/register'), {
      id: f.seller.id, email: f.seller.email, name: 'Returning customer',
    });
    extraUsers.push(registration.id);
    assert.notEqual(registration.id, f.seller.id);
    assert.equal(registration.role, 'user');
    assert.ok((await prisma.user.findUniqueOrThrow({ where: { id: f.seller.id } })).deletedAt);
    assert.equal((await prisma.listing.findUniqueOrThrow({ where: { id: f.listing.id } })).status, 'deleted');
    assert.equal((await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversation.id } })).status, 'closed');
    assert.equal(await prisma.listing.count({ where: { sellerId: registration.id } }), 0);
    assert.equal(await prisma.conversationMessage.count({ where: { senderId: registration.id } }), 0);
    const after = await prisma.evidenceCase.findUniqueOrThrow({ where: { id: evidence.id } });
    assert.deepEqual(after.snapshot, evidence.snapshot);
    assert.equal(after.snapshotHash, evidence.snapshotHash);
    const oldSession = await getAuthSession(new Request('http://localhost/api/auth/session', { headers: { Cookie: cookie } }));
    assert.equal((await oldSession.json()).authenticated, false);
    const newSession = await getAuthSession(new Request('http://localhost/api/auth/session', {
      headers: { Cookie: createSessionCookie(registration).split(';')[0] },
    }));
    assert.equal((await newSession.json()).authenticated, true);
    const repeated = await persistUserRegistration(new Request('http://localhost/register'), {
      id: `apple:${f.seller.id}`, email: f.seller.email,
    });
    assert.equal(repeated.id, registration.id);

    // A later administrative deletion of the retained identity must still
    // prevent sign-in, including through a different identity provider.
    const previousOwners = process.env.SMARTSTORE_ADMIN_EMAILS;
    process.env.SMARTSTORE_ADMIN_EMAILS = f.other.email;
    try {
      const response = await adminDeleteAccount(new Request(`http://localhost/api/admin/users/${f.seller.id}`, {
        method: 'DELETE', headers: { Cookie: createSessionCookie({ id: f.other.id, email: f.other.email }).split(';')[0] },
      }), { params: Promise.resolve({ userId: f.seller.id }) });
      assert.equal(response.status, 200);
      await assert.rejects(persistUserRegistration(new Request('http://localhost/register'), {
        id: `apple:${f.seller.id}`, email: f.seller.email,
      }), /ACCOUNT_SOFT_DELETED/);
    } finally {
      if (previousOwners === undefined) delete process.env.SMARTSTORE_ADMIN_EMAILS;
      else process.env.SMARTSTORE_ADMIN_EMAILS = previousOwners;
    }
  } finally { await cleanup(f, extraUsers); if (previous === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE; else process.env.SMARTSTORE_MARKETPLACE_STORE = previous; }
});

test('database permanent self-deletion supports concurrent cross-provider registration without restoring old cookies', { skip: !enabled }, async () => {
  const previous = process.env.SMARTSTORE_MARKETPLACE_STORE;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  const suffix = randomUUID();
  const user = await prisma.user.create({ data: { id: `google:self-${suffix}`, email: `self-${suffix}@example.test` } });
  const createdIds: string[] = [];
  try {
    const cookie = createSessionCookie({ id: user.id, email: user.email }).split(';')[0];
    const response = await deleteAccount(new Request('http://localhost/api/account/profile', {
      method: 'DELETE', headers: { Cookie: cookie },
    }));
    assert.equal(response.status, 200);
    assert.equal(await prisma.user.findUnique({ where: { id: user.id } }), null);
    const identity = { id: user.id, email: user.email };
    const results = await Promise.all([
      persistGoogleUserRegistration(new Request('http://localhost/register'), identity),
      persistUserRegistration(new Request('http://localhost/register'), { ...identity, id: `apple:self-${suffix}` }),
    ]);
    createdIds.push(...results.map(result => result.id));
    assert.equal(results[0].id, results[1].id);
    assert.notEqual(results[0].id, user.id);
    assert.equal(await prisma.user.count({ where: { email: user.email } }), 1);
    assert.equal((await (await getAuthSession(new Request('http://localhost/api/auth/session', {
      headers: { Cookie: cookie },
    }))).json()).authenticated, false);
  } finally {
    await prisma.adminAuditLog.deleteMany({ where: { targetType: 'user', targetId: user.id } });
    await prisma.user.deleteMany({ where: { OR: [{ id: { in: [user.id, ...createdIds] } }, { email: user.email }] } });
    if (previous === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    else process.env.SMARTSTORE_MARKETPLACE_STORE = previous;
  }
});

test('database administrative deletion blocks re-registration until explicit reactivation and survives permanent removal', { skip: !enabled }, async () => {
  const previous = { store: process.env.SMARTSTORE_MARKETPLACE_STORE, owners: process.env.SMARTSTORE_ADMIN_EMAILS };
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  const suffix = randomUUID();
  const owner = await prisma.user.create({ data: { id: `owner-${suffix}`, email: `owner-${suffix}@example.test` } });
  const user = await prisma.user.create({ data: { id: `google:admin-deleted-${suffix}`, email: `admin-deleted-${suffix}@example.test` } });
  process.env.SMARTSTORE_ADMIN_EMAILS = owner.email;
  const headers = { Cookie: createSessionCookie({ id: owner.id, email: owner.email }).split(';')[0], 'Content-Type': 'application/json' };
  const context = { params: Promise.resolve({ userId: user.id }) };
  const url = `http://localhost/api/admin/users/${user.id}`;
  const identity = { id: user.id, email: user.email };
  try {
    assert.equal((await adminDeleteAccount(new Request(url, { method: 'DELETE', headers }), context)).status, 200);
    await assert.rejects(persistGoogleUserRegistration(new Request('http://localhost/register'), identity), /ACCOUNT_SOFT_DELETED/);
    assert.equal((await adminUpdateAccount(new Request(url, {
      method: 'PATCH', headers, body: JSON.stringify({ accountStatus: 'active' }),
    }), context)).status, 200);
    assert.equal((await persistGoogleUserRegistration(new Request('http://localhost/register'), identity)).id, user.id);
    assert.equal((await adminDeleteAccount(new Request(url, { method: 'DELETE', headers }), context)).status, 200);
    const removal = () => adminDeleteAccount(new Request(`${url}?mode=permanent`, { method: 'DELETE', headers }), context);
    assert.equal((await removal()).status, 409);
    const closed = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    assert.equal(closed.closedBy, 'admin');
    assert.equal(closed.archiveUntil!.getTime() - closed.deletedAt!.getTime(), 30 * 86400000);
    await prisma.user.update({ where: { id: user.id }, data: { deletedAt: new Date(Date.now() - 31 * 86400000), archiveUntil: new Date(Date.now() - 86400000) } });
    assert.equal((await removal()).status, 200);
    assert.equal(await prisma.user.findUnique({ where: { id: user.id } }), null);
    await assert.rejects(persistUserRegistration(new Request('http://localhost/register'), {
      id: `apple:new-${suffix}`, email: user.email,
    }), /ACCOUNT_SOFT_DELETED/);
  } finally {
    await prisma.adminAuditLog.deleteMany({ where: { targetType: 'user', targetId: user.id } });
    await prisma.user.deleteMany({ where: { id: { in: [user.id, owner.id] } } });
    if (previous.store === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    else process.env.SMARTSTORE_MARKETPLACE_STORE = previous.store;
    if (previous.owners === undefined) delete process.env.SMARTSTORE_ADMIN_EMAILS;
    else process.env.SMARTSTORE_ADMIN_EMAILS = previous.owners;
  }
});

for (const state of ['open', 'closed after removal', 'closed 29 days ago'] as const)
test(`only verified evidence covering the recovery window replaces the archive (${state})`, { skip: !enabled }, async t => {
  const f = await fixture();
  const id = randomUUID();
  const source = `https://images.example.test/listings/${id}.webp`;
  const env = { ...process.env };
  Object.assign(process.env, {
    SMARTSTORE_MARKETPLACE_STORE: 'database', SMARTSTORE_IMAGE_STORAGE: 's3',
    SMARTSTORE_OBJECT_STORAGE_ENDPOINT: 'https://storage.example.test',
    SMARTSTORE_OBJECT_STORAGE_BUCKET: 'public-listings', SMARTSTORE_OBJECT_STORAGE_PUBLIC_URL: 'https://images.example.test',
    SMARTSTORE_OBJECT_STORAGE_ACCESS_KEY_ID: 'test-only', SMARTSTORE_OBJECT_STORAGE_SECRET_ACCESS_KEY: 'test-only',
    SMARTSTORE_EVIDENCE_STORAGE_BUCKET: 'private-evidence', SMARTSTORE_IMAGE_RECOVERY_BUCKET: 'private-recovery',
    CLOUDFLARE_API_TOKEN: 'test-only', CLOUDFLARE_ZONE_ID: 'test-zone',
  });
  const bytes = Buffer.from('fixture listing image');
  const calls: string[] = [];
  const publicPath = `/public-listings/listings/${id}.webp`;
  const recoveryPath = '/private-recovery/' + imageRecoveryKey('public-listings', `listings/${id}.webp`);
  const size = String(bytes.length);
  let stored: Uint8Array | undefined;
  let recoveryHash: string | null = null;
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const { pathname, hostname } = new URL(String(url));
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${pathname}`);
    if (hostname === 'api.cloudflare.com' && method === 'POST') {
      assert.deepEqual(JSON.parse(String(init?.body)), { files: [source] });
      return Response.json({ success: true });
    }
    if (pathname === publicPath) {
      if (method === 'GET') return new Response(bytes, { headers: { 'Content-Type': 'image/webp' } });
      if (method === 'HEAD') return new Response(null, { headers: { 'Content-Length': size } });
      if (method === 'DELETE') return new Response(null, { status: 204 });
    }
    if (pathname === recoveryPath) {
      if (method === 'PUT') {
        const headers = new Headers(init?.headers);
        assert.equal(headers.get('x-amz-copy-source'), publicPath);
        recoveryHash = headers.get('x-amz-meta-source-hash');
        return new Response('<CopyObjectResult><ETag>"copied"</ETag></CopyObjectResult>');
      }
      if (method === 'HEAD' && recoveryHash) return new Response(null, {
        headers: { 'Content-Length': size, 'x-amz-meta-source-hash': recoveryHash },
      });
    }
    if (pathname.startsWith('/private-evidence/cases/')) {
      if (method === 'PUT') {
        stored = new Uint8Array(init?.body as Uint8Array);
        return new Response(null, { status: 200 });
      }
      if (method === 'GET' && stored) return new Response(new Uint8Array(stored));
    }
    throw new Error('unexpected_storage_request');
  });
  try {
    await prisma.listingImage.create({ data: { id, listingId: f.listing.id, originalUrl: source,
      displayUrl: source, thumbnailUrl: source, qualityScore: 90, status: 'approved' } });
    const report = await prisma.report.create({ data: { listingId: f.listing.id, reporterId: f.buyer.id, reason: 'fraud' } });
    await copyEvidenceAssets('Report', report.id);
    const asset = await prisma.evidenceAsset.findFirstOrThrow({ where: { caseId: 'Report:' + report.id } });
    assert.equal(asset.sha256, evidenceHash(bytes));
    if (state === 'closed 29 days ago') {
      await prisma.report.update({ where: { id: report.id }, data: { status: 'reviewed' } });
      await prisma.evidenceCase.update({ where: { id: asset.caseId }, data: {
        closedAt: new Date(Date.now() - 29 * 86_400_000), retainUntil: new Date(Date.now() + 86_400_000),
      } });
    }
    await prisma.listingImage.delete({ where: { id } });
    if (state === 'closed after removal') {
      await prisma.report.update({ where: { id: report.id }, data: { status: 'reviewed' } });
    }
    // The PostgreSQL clock can be a few milliseconds ahead of Node on Windows.
    // Make only this receipt due, keeping its actual creation and retention times.
    await prisma.imageObjectCleanup.update({ where: { imageId: id }, data: { nextAttemptAt: new Date(0) } });
    calls.length = 0;
    assert.equal(await processImageObjectCleanup(id), true);
    const archive = state === 'closed 29 days ago'
      ? [`HEAD ${publicPath}`, `PUT ${recoveryPath}`, `HEAD ${recoveryPath}`] : [];
    assert.deepEqual(calls, [...archive, `DELETE ${publicPath}`, 'POST /client/v4/zones/test-zone/purge_cache']);
    const response = await readCaseEvidence('Report', report.id, f.seller.id, new Request(`http://localhost/evidence?asset=${asset.id}`));
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
    await cleanup(f);
    await prisma.imageObjectCleanup.deleteMany({ where: { imageId: id } });
  }
});

test('database evidence verifies private image copies and original image deletion cannot remove them', { skip: !enabled }, async t => {
  const f = await fixture();
  const env = { ...process.env };
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  process.env.SMARTSTORE_OBJECT_STORAGE_ENDPOINT = 'https://example.r2.cloudflarestorage.com';
  process.env.SMARTSTORE_OBJECT_STORAGE_BUCKET = 'public-listings';
  process.env.SMARTSTORE_EVIDENCE_STORAGE_BUCKET = 'private-evidence';
  process.env.SMARTSTORE_OBJECT_STORAGE_ACCESS_KEY_ID = 'test-only';
  process.env.SMARTSTORE_OBJECT_STORAGE_SECRET_ACCESS_KEY = 'test-only';
  const objects = new Map<string, Uint8Array>();
  // A transient failure now retries within the storage operation. Exhaust that
  // budget to exercise durable disposal recovery on the next explicit action.
  let failedDeletesRemaining = 3;
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const key = new URL(String(url)).pathname;
    assert.ok(key.startsWith('/private-evidence/'));
    if (init?.method === 'PUT') {
      assert.equal((init.headers as Record<string, string>)['Cache-Control'], 'private, no-store');
      objects.set(key, new Uint8Array(init.body as Uint8Array));
      return new Response(null, { status: 200 });
    }
    if (init?.method === 'DELETE') {
      if (failedDeletesRemaining-- > 0) return new Response(null, { status: 503 });
      objects.delete(key); return new Response(null, { status: 204 });
    }
    const value = objects.get(key);
    return value ? new Response(new Uint8Array(value), { headers: { 'Content-Type': 'image/webp' } }) : new Response(null, { status: 404 });
  });
  try {
    const bytes = Buffer.alloc(32 * 1024, 7);
    const url = `data:image/webp;base64,${bytes.toString('base64')}`;
    const image = await prisma.listingImage.create({ data: { listingId: f.listing.id, originalUrl: url, displayUrl: url, thumbnailUrl: url, qualityScore: 90, status: 'approved' } });
    const report = await prisma.report.create({ data: { listingId: f.listing.id, reporterId: f.buyer.id, reason: 'fraud' } });
    await copyEvidenceAssets('Report', report.id);
    const c = await prisma.evidenceCase.findUniqueOrThrow({ where: { sourceType_sourceId: { sourceType: 'Report', sourceId: report.id } } });
    assert.equal(c.captureStatus, 'complete');
    const asset = await prisma.evidenceAsset.findFirstOrThrow({ where: { caseId: c.id } });
    assert.equal(asset.sha256, evidenceHash(bytes));
    await prisma.listingImage.delete({ where: { id: image.id } });
    const read = await readCaseEvidence('Report', report.id, f.seller.id, new Request(`http://localhost/evidence?asset=${asset.id}`));
    assert.equal(read.status, 200);
    assert.deepEqual(Buffer.from(await read.arrayBuffer()), bytes);
    assert.match(read.headers.get('cache-control')!, /no-store/);
    await assert.rejects(() => prisma.evidenceCase.update({ where: { id: c.id }, data: { snapshot: {} } }), /immutable_evidence_snapshot/);
    await assert.rejects(() => prisma.evidenceEvent.deleteMany({ where: { caseId: c.id } }), /evidence_protected/);
    process.env.SMARTSTORE_ADMIN_EMAILS = f.seller.email;
    const session = { user: { id: f.seller.id, email: f.seller.email }, issuedAt: Date.now(), expiresAt: Date.now() + 60_000 };
    await prisma.report.update({ where: { id: report.id }, data: { status: 'reviewed' } });
    await prisma.evidenceCase.update({ where: { id: c.id }, data: { retainUntil: new Date(Date.now() - 1000), closedAt: new Date(Date.now() - 31 * 86_400_000) } });
    const action = { action: 'evidence_dispose', reason: 'Synthetic retention cleanup', confirmation: 'إتلاف الأدلة' };
    assert.equal((await actOnCaseEvidence('Report', report.id, session, action))?.status, 503);
    assert.equal((await prisma.evidenceCase.findUniqueOrThrow({ where: { id: c.id } })).status, 'disposing');
    assert.equal(await prisma.evidenceAsset.count({ where: { caseId: c.id } }), 1);
    assert.equal(objects.size, 1);
    await prisma.listing.update({ where: { id: f.listing.id }, data: { title: 'Editing stays available during disposal recovery' } });
    assert.equal((await actOnCaseEvidence('Report', report.id, session, action))?.status, 200);
    assert.equal(objects.size, 0);
    assert.equal((await prisma.evidenceCase.findUniqueOrThrow({ where: { id: c.id } })).status, 'disposed');
    assert.equal(await prisma.evidenceAsset.count({ where: { caseId: c.id } }), 0);
    assert.ok(await prisma.adminAuditLog.count({ where: { targetId: c.id, action: 'manage_evidence' } }));
    await prisma.evidenceEvent.deleteMany({ where: { caseId: c.id } });
    await prisma.evidenceCase.delete({ where: { id: c.id } });
  } finally {
    t.mock.restoreAll(); await cleanup(f);
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
  }
});

test('owner disposal removes a late evidence upload even when an older cleanup finishes around it', { skip: !enabled, timeout: 30_000 }, async t => {
  for (const overlapCleanup of [false, true]) await t.test(overlapCleanup ? 'in-flight cleanup cannot close a renewed receipt' : 'completed cleanup is reopened after late PUT', async t => {
    const f = await fixture();
    const env = { ...process.env };
    Object.assign(process.env, {
      SMARTSTORE_MARKETPLACE_STORE: 'database',
      SMARTSTORE_ADMIN_EMAILS: f.seller.email,
      SMARTSTORE_OBJECT_STORAGE_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
      SMARTSTORE_OBJECT_STORAGE_BUCKET: 'public-listings',
      SMARTSTORE_EVIDENCE_STORAGE_BUCKET: 'private-evidence',
      SMARTSTORE_OBJECT_STORAGE_ACCESS_KEY_ID: 'test-only',
      SMARTSTORE_OBJECT_STORAGE_SECRET_ACCESS_KEY: 'test-only',
    });
    const objects = new Map<string, Uint8Array>();
    let putStarted!: () => void;
    let releasePut!: () => void;
    const putReady = new Promise<void>(resolve => { putStarted = resolve; });
    const mayPut = new Promise<void>(resolve => { releasePut = resolve; });
    let cleanupStarted!: () => void;
    let releaseCleanup!: () => void;
    const cleanupReady = new Promise<void>(resolve => { cleanupStarted = resolve; });
    const mayCompleteCleanup = new Promise<void>(resolve => { releaseCleanup = resolve; });
    let delayDeleteResponse = false;
    let imageId: string | undefined;
    let copy: Promise<void> | undefined;
    let processing: Promise<boolean> | undefined;
    t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
      const key = new URL(String(url)).pathname;
      assert.ok(key.startsWith('/private-evidence/'));
      if (init?.method === 'PUT') {
        putStarted();
        await mayPut;
        objects.set(key, new Uint8Array(init.body as Uint8Array));
        return new Response(null, { status: 200 });
      }
      if (init?.method === 'DELETE') {
        objects.delete(key);
        if (delayDeleteResponse) { cleanupStarted(); await mayCompleteCleanup; }
        return new Response(null, { status: 204 });
      }
      const value = objects.get(key);
      return value ? new Response(new Uint8Array(value)) : new Response(null, { status: 404 });
    });
    try {
      const source = `data:image/webp;base64,${Buffer.alloc(1024, 9).toString('base64')}`;
      await prisma.listingImage.create({ data: { listingId: f.listing.id, originalUrl: source, displayUrl: source, thumbnailUrl: source, qualityScore: 90, status: 'approved' } });
      const report = await prisma.report.create({ data: { listingId: f.listing.id, reporterId: f.buyer.id, reason: 'fraud' } });
      const evidence = await prisma.evidenceCase.findUniqueOrThrow({ where: { sourceType_sourceId: { sourceType: 'Report', sourceId: report.id } } });
      const asset = await prisma.evidenceAsset.findFirstOrThrow({ where: { caseId: evidence.id } });
      imageId = `evidence:${asset.id}`;
      assert.equal(await prisma.evidenceAsset.count({ where: { caseId: evidence.id } }), 1);
      copy = copyEvidenceAssets('Report', report.id);
      await putReady;
      const session = { user: { id: f.seller.id, email: f.seller.email }, issuedAt: Date.now(), expiresAt: Date.now() + 60_000 };
      const result = await actOnCaseEvidence('Report', report.id, session, { action: 'evidence_dispose', reason: 'Dispose while upload is in flight', confirmation: 'إتلاف الأدلة' });
      assert.equal(result?.status, 409);
      // Simulate recovery by a newer writer before the abandoned PUT returns.
      await prisma.report.update({ where: { id: report.id }, data: { status: 'reviewed' } });
      const old = new Date(Date.now() - 31 * 86_400_000);
      await prisma.evidenceAsset.update({ where: { id: asset.id }, data: { status: 'stored', sha256: evidenceHash(Buffer.alloc(1024, 9)) } });
      await prisma.evidenceCase.update({ where: { id: evidence.id }, data: { closedAt: old, retainUntil: new Date(Date.now() - 1000), captureStatus: 'complete' } });
      const eligible = await actOnCaseEvidence('Report', report.id, session, { action: 'evidence_dispose', reason: 'After recovery and expiry', confirmation: 'إتلاف الأدلة' });
      assert.equal(eligible?.status, 200);
      assert.equal((await prisma.evidenceCase.findUniqueOrThrow({ where: { id: evidence.id } })).status, 'disposed');
      assert.equal(await prisma.evidenceAsset.count({ where: { caseId: evidence.id } }), 0);
      delayDeleteResponse = overlapCleanup;
      processing = processImageObjectCleanup(imageId);
      if (overlapCleanup) await cleanupReady;
      else { assert.equal(await processing, true); assert.ok((await prisma.imageObjectCleanup.findUniqueOrThrow({ where: { imageId } })).cleanupAt); }
      releasePut();
      await copy;
      assert.equal(objects.size, 1, 'The paused upload finishes after disposal deleted the earlier object');
      const reopened = await prisma.imageObjectCleanup.findUniqueOrThrow({ where: { imageId } });
      assert.equal(reopened.cleanupAt, null);
      assert.equal(reopened.leaseToken, null);
      assert.equal(reopened.leaseUntil, null);
      releaseCleanup();
      await processing;
      assert.equal((await prisma.imageObjectCleanup.findUniqueOrThrow({ where: { imageId } })).cleanupAt, null, 'An older completion cannot acknowledge a newer object write');
      delayDeleteResponse = false;
      assert.equal(await processImageObjectCleanup(imageId), true);
      assert.equal(objects.size, 0);
      assert.ok((await prisma.imageObjectCleanup.findUniqueOrThrow({ where: { imageId } })).cleanupAt);
      assert.equal(await prisma.evidenceAsset.count({ where: { caseId: evidence.id } }), 0);
    } finally {
      releasePut(); releaseCleanup();
      await Promise.allSettled([copy, processing].filter(Boolean));
      t.mock.restoreAll();
      await cleanup(f);
      if (imageId) await prisma.imageObjectCleanup.deleteMany({ where: { imageId } });
      for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
      Object.assign(process.env, env);
    }
  });
});

test('individual disposal requires the configured owner and confirmation and refuses open, held, incomplete, retained or unsettled cases', { skip: !enabled }, async () => {
  const f = await fixture();
  const previousStore = process.env.SMARTSTORE_MARKETPLACE_STORE;
  const previousOwners = process.env.SMARTSTORE_ADMIN_EMAILS;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  process.env.SMARTSTORE_ADMIN_EMAILS = f.seller.email;
  const session = { user: { id: f.seller.id, email: f.seller.email, role: 'admin' }, issuedAt: Date.now(), expiresAt: Date.now() + 60_000 };
  const action = { action: 'evidence_dispose', reason: 'Synthetic test disposal', confirmation: 'إتلاف الأدلة' };
  try {
    const report = await prisma.report.create({ data: { listingId: f.listing.id, reporterId: f.buyer.id, reason: 'fraud' } });
    const c = await prisma.evidenceCase.findUniqueOrThrow({ where: { sourceType_sourceId: { sourceType: 'Report', sourceId: report.id } } });
    assert.equal((await actOnCaseEvidence('Report', report.id, { ...session, user: { ...session.user, email: 'not-owner@example.test' } }, action))?.status, 403);
    assert.equal((await actOnCaseEvidence('Report', report.id, session, { ...action, confirmation: '' }))?.status, 400);
    assert.equal((await actOnCaseEvidence('Report', report.id, session, { ...action, reason: '' }))?.status, 400);
    await prisma.evidenceCase.update({ where: { id: c.id }, data: { legalHold: true, captureStatus: 'incomplete', retainUntil: new Date(Date.now() + 30 * 86_400_000) } });
    const commission = await prisma.commission.create({ data: { listingId: f.listing.id, sellerId: f.seller.id } });
    assert.equal((await prisma.report.findUniqueOrThrow({ where: { id: report.id } })).status, 'open');
    const blocked = async () => {
      assert.equal((await actOnCaseEvidence('Report', report.id, session, action))?.status, 409);
      assert.equal((await prisma.evidenceCase.findUniqueOrThrow({ where: { id: c.id } })).snapshotHash, c.snapshotHash);
    };
    await blocked();
    await prisma.report.update({ where: { id: report.id }, data: { status: 'dismissed' } });
    await blocked();
    await prisma.evidenceCase.update({ where: { id: c.id }, data: { legalHold: false } });
    await blocked();
    await prisma.evidenceCase.update({ where: { id: c.id }, data: { closedAt: new Date(Date.now() - 31 * 86_400_000), retainUntil: new Date(Date.now() - 1), captureStatus: 'incomplete' } });
    await blocked();
    await prisma.evidenceCase.update({ where: { id: c.id }, data: { captureStatus: 'complete' } });
    await blocked();
    await prisma.commission.update({ where: { id: commission.id }, data: { status: 'waived' } });
    assert.equal((await actOnCaseEvidence('Report', report.id, session, action))?.status, 200);
    const disposed = await prisma.evidenceCase.findUniqueOrThrow({ where: { id: c.id } });
    assert.equal(disposed.status, 'disposed');
    assert.deepEqual(disposed.snapshot, {});
    assert.deepEqual(disposed.participantIds, []);
    assert.equal(await prisma.evidenceEvent.count({ where: { caseId: c.id } }), 1);
    assert.ok(await prisma.adminAuditLog.count({ where: { targetId: c.id, metadata: { path: ['operation'], equals: 'case.owner_disposal_authorized' } } }));
    assert.equal((await prisma.commission.findUniqueOrThrow({ where: { id: commission.id } })).status, 'waived');
    assert.equal((await prisma.listing.findUniqueOrThrow({ where: { id: f.listing.id } })).status, 'published');
    await prisma.report.delete({ where: { id: report.id } });
    await prisma.evidenceEvent.deleteMany({ where: { caseId: c.id } });
    await prisma.evidenceCase.delete({ where: { id: c.id } });
  } finally {
    await cleanup(f);
    if (previousStore === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE; else process.env.SMARTSTORE_MARKETPLACE_STORE = previousStore;
    if (previousOwners === undefined) delete process.env.SMARTSTORE_ADMIN_EMAILS; else process.env.SMARTSTORE_ADMIN_EMAILS = previousOwners;
  }
});

test('an appointed admin may dispose a conversation report and lift its admin restriction, unlike a moderator', { skip: !enabled }, async () => {
  const f = await fixture();
  const previousStore = process.env.SMARTSTORE_MARKETPLACE_STORE;
  const previousOwners = process.env.SMARTSTORE_ADMIN_EMAILS;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  process.env.SMARTSTORE_ADMIN_EMAILS = 'configured-owner@example.test';
  const session = { user: { id: f.other.id, email: f.other.email }, issuedAt: Date.now(), expiresAt: Date.now() + 60_000 };
  const action = { action: 'evidence_dispose', reason: 'Synthetic test disposal', confirmation: 'إتلاف الأدلة', liftRestriction: true };
  try {
    await prisma.user.update({ where: { id: f.other.id }, data: { role: 'moderator' } });
    const report = await prisma.userReport.create({ data: { reporterId: f.buyer.id, targetUserId: f.seller.id, conversationId: f.conversation.id, reason: 'conversation_report' } });
    const c = await prisma.evidenceCase.findUniqueOrThrow({ where: { sourceType_sourceId: { sourceType: 'UserReport', sourceId: report.id } } });
    await setUserReportModerationStatus(report.id, 'restrict', f.other.id);
    assert.equal((await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversation.id } })).status, 'closed');
    assert.equal(await prisma.userBlock.count({ where: { blockerId: f.buyer.id, blockedId: f.seller.id, conversationId: f.conversation.id, reason: 'admin_moderation' } }), 1);
    await prisma.evidenceCase.update({ where: { id: c.id }, data: { status: 'closed', closedAt: new Date(Date.now() - 31 * 86_400_000), retainUntil: new Date(Date.now() - 1) } });
    assert.equal((await actOnCaseEvidence('UserReport', report.id, session, action))?.status, 403);
    await prisma.user.update({ where: { id: f.other.id }, data: { role: 'admin' } });
    assert.equal((await actOnCaseEvidence('UserReport', report.id, session, action))?.status, 200);
    const disposed = await prisma.evidenceCase.findUniqueOrThrow({ where: { id: c.id } });
    assert.equal(disposed.status, 'disposed');
    assert.equal(await prisma.userBlock.count({ where: { blockerId: f.buyer.id, blockedId: f.seller.id, reason: 'admin_moderation' } }), 0);
    assert.equal((await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversation.id } })).status, 'open');
    const events = await prisma.evidenceEvent.findMany({ where: { caseId: c.id, action: 'case.disposed' } });
    assert.equal((events[0]?.payload as { liftedRestriction?: boolean })?.liftedRestriction, true);
    assert.equal((events[0]?.payload as { reopenedConversation?: boolean })?.reopenedConversation, true);
  } finally {
    await prisma.userBlock.deleteMany({ where: { OR: [{ blockerId: f.buyer.id, blockedId: f.seller.id }, { blockerId: f.seller.id, blockedId: f.buyer.id }] } });
    await cleanup(f);
    if (previousStore === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE; else process.env.SMARTSTORE_MARKETPLACE_STORE = previousStore;
    if (previousOwners === undefined) delete process.env.SMARTSTORE_ADMIN_EMAILS; else process.env.SMARTSTORE_ADMIN_EMAILS = previousOwners;
  }
});

test('disposing a conversation report preserves a pre-existing personal block and unrelated conversation state', { skip: !enabled }, async () => {
  const f = await fixture();
  const previousStore = process.env.SMARTSTORE_MARKETPLACE_STORE;
  const previousOwners = process.env.SMARTSTORE_ADMIN_EMAILS;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  process.env.SMARTSTORE_ADMIN_EMAILS = 'configured-owner@example.test';
  const session = { user: { id: f.other.id, email: f.other.email }, issuedAt: Date.now(), expiresAt: Date.now() + 60_000 };
  try {
    await prisma.user.update({ where: { id: f.other.id }, data: { role: 'admin' } });
    const report = await prisma.userReport.create({ data: { reporterId: f.buyer.id, targetUserId: f.seller.id, conversationId: f.conversation.id, reason: 'conversation_report' } });
    const c = await prisma.evidenceCase.findUniqueOrThrow({ where: { sourceType_sourceId: { sourceType: 'UserReport', sourceId: report.id } } });
    const personal = await prisma.userBlock.create({ data: { blockerId: f.buyer.id, blockedId: f.seller.id, conversationId: f.conversation.id, reason: 'customer_block' } });
    await setUserReportModerationStatus(report.id, 'restrict', f.other.id);
    const afterModeration = await prisma.userBlock.findUniqueOrThrow({ where: { blockerId_blockedId: { blockerId: f.buyer.id, blockedId: f.seller.id } } });
    assert.equal(afterModeration.id, personal.id);
    assert.equal(afterModeration.reason, 'customer_block');
    await prisma.evidenceCase.update({ where: { id: c.id }, data: { status: 'closed', closedAt: new Date(Date.now() - 31 * 86_400_000), retainUntil: new Date(Date.now() - 1) } });
    const result = await actOnCaseEvidence('UserReport', report.id, session, { action: 'evidence_dispose', reason: 'Dispose test evidence', confirmation: 'إتلاف الأدلة', liftRestriction: true });
    assert.equal(result?.status, 200);
    const afterDisposal = await prisma.userBlock.findUniqueOrThrow({ where: { id: personal.id } });
    assert.equal(afterDisposal.reason, 'customer_block');
    assert.equal(afterDisposal.conversationId, f.conversation.id);
    assert.equal((await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversation.id } })).status, 'open');
    const decision = await prisma.userReport.findUniqueOrThrow({ where: { id: report.id } });
    assert.equal(decision.resolution, 'restrict');
    assert.equal(decision.status, 'reviewed');
  } finally {
    await prisma.userBlock.deleteMany({ where: { OR: [{ blockerId: f.buyer.id, blockedId: f.seller.id }, { blockerId: f.seller.id, blockedId: f.buyer.id }] } });
    await cleanup(f);
    if (previousStore === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE; else process.env.SMARTSTORE_MARKETPLACE_STORE = previousStore;
    if (previousOwners === undefined) delete process.env.SMARTSTORE_ADMIN_EMAILS; else process.env.SMARTSTORE_ADMIN_EMAILS = previousOwners;
  }
});

test('database report commit serializes a concurrent image deletion without losing its source', { skip: !enabled }, async () => {
  const f = await fixture();
  try {
    const image = await prisma.listingImage.create({ data: { listingId: f.listing.id, originalUrl: 'https://example.test/original.webp', displayUrl: 'https://example.test/display.webp', thumbnailUrl: 'https://example.test/thumb.webp', qualityScore: 90, status: 'approved' } });
    let captured!: () => void;
    let release!: () => void;
    const captureReady = new Promise<void>(resolve => { captured = resolve; });
    const mayCommit = new Promise<void>(resolve => { release = resolve; });
    const reportTransaction = prisma.$transaction(async tx => {
      const report = await tx.report.create({ data: { listingId: f.listing.id, reporterId: f.buyer.id, reason: 'fraud' } });
      captured();
      await mayCommit;
      return report;
    });
    await captureReady;
    const deletion = prisma.listingImage.delete({ where: { id: image.id } });
    const result = assert.rejects(() => deletion, /evidence_copy_pending/);
    release();
    const report = await reportTransaction;
    await result;
    const evidence = await prisma.evidenceCase.findUniqueOrThrow({ where: { sourceType_sourceId: { sourceType: 'Report', sourceId: report.id } } });
    assert.equal(await prisma.evidenceAsset.count({ where: { caseId: evidence.id } }), 1);
    assert.equal(await prisma.listingImage.count({ where: { id: image.id } }), 1);
  } finally { await cleanup(f); }
});

test('legacy backfill labels surviving data and does not rewrite marketplace records', { skip: !enabled }, async () => {
  const f = await fixture();
  try {
    const id = `legacy-${randomUUID()}`;
    await prisma.$transaction(async tx => {
      // Reproduce a pre-migration report in the isolated PostgreSQL test database.
      await tx.$executeRawUnsafe('ALTER TABLE "Report" DISABLE TRIGGER evidence_capture');
      await tx.report.create({ data: { id, listingId: f.listing.id, reporterId: f.buyer.id, reason: 'fraud', status: 'reviewed' } });
      await tx.$executeRawUnsafe('ALTER TABLE "Report" ENABLE TRIGGER evidence_capture');
      await tx.$executeRawUnsafe('CREATE TRIGGER evidence_test_backfill AFTER UPDATE ON "Report" FOR EACH ROW EXECUTE FUNCTION evidence_open_case(\'legacy\')');
      await tx.report.update({ where: { id }, data: { updatedAt: new Date() } });
      await tx.$executeRawUnsafe('DROP TRIGGER evidence_test_backfill ON "Report"');
    });
    const c = await prisma.evidenceCase.findUniqueOrThrow({ where: { sourceType_sourceId: { sourceType: 'Report', sourceId: id } } });
    assert.equal(c.status, 'closed');
    assert.equal((c.snapshot as { messages?: unknown[] }).messages,undefined);
    assert.equal((await prisma.listing.findUniqueOrThrow({ where: { id: f.listing.id } })).title, 'Original desk');
    const event = await prisma.evidenceEvent.findFirstOrThrow({ where: { caseId: c.id, action: 'case.opened' } });
    assert.deepEqual(event.payload, { legacy: true });
  } finally { await cleanup(f); }
});

test('scheduled cleanup ages operational rows without touching daily totals, active or failed jobs', { skip: !enabled }, async () => {
  const now = new Date('2004-04-01T12:00:00Z');
  const cutoff = retentionCutoff(now);
  const recent = new Date(cutoff.getTime() + 1);
  const owner = randomUUID();
  const rollback = new Error('discard isolated cleanup fixtures');
  await assert.rejects(prisma.$transaction(async tx => {
    const old = new Date('2004-03-01T12:00:00Z');
    await tx.marketplaceSearchState.createMany({ data: [cutoff, recent].map((updatedAt, i) =>
      ({ ownerKey: owner + i, createdAt: old, updatedAt })) });
    await tx.apiIdempotencyKey.createMany({ data: ['completed','pending','completed'].map((status, i) =>
      ({ namespace: 'test', actorKey: owner, key: String(i), status, createdAt: old, updatedAt: i === 2 ? recent : cutoff })) });
    await tx.siteVisitUnique.createMany({ data: ['2004-03-01','2004-03-02'].map(day =>
      ({ day, visitorId: owner, createdAt: old, lastSeenAt: old })) });
    const total = await tx.siteVisitDaily.upsert({ where: { day_platform: { day: '2004-03-01', platform: 'web' } },
      create: { day: '2004-03-01', visits: 13, uniqueVisitors: 8 }, update: {} });
    await tx.notificationDeliveryJob.createMany({ data: [cutoff, recent, null, null].map((completedAt, i) =>
      ({ id: owner + i, kind: 'test', payload: {}, completedAt, failedAt: i === 3 ? old : null })) });
    const before = await tx.adminAuditLog.count();
    const counts = await cleanupOperationalRecords(now, tx);
    assert.ok(counts.searchStates && counts.requests && counts.visits && counts.receipts);
    assert.deepEqual((await tx.marketplaceSearchState.findMany({ where: { ownerKey: { startsWith: owner } } })).map(x => x.ownerKey), [owner + 1]);
    assert.deepEqual((await tx.apiIdempotencyKey.findMany({ where: { actorKey: owner } })).map(x => x.key).sort(), ['1','2']);
    assert.deepEqual((await tx.siteVisitUnique.findMany({ where: { visitorId: owner } })).map(x => x.day), ['2004-03-02']);
    assert.deepEqual(await tx.siteVisitDaily.findUnique({ where: { day_platform: { day: total.day, platform: total.platform } } }), total);
    assert.deepEqual((await tx.notificationDeliveryJob.findMany({ where: { id: { startsWith: owner } } })).map(x => x.id).sort(),
      [owner + 1, owner + 2, owner + 3]);
    assert.equal(await tx.adminAuditLog.count(), before);
    throw rollback;
  }), error => error === rollback);
});

test('automatic listing cleanup cannot cascade into chats, favorites or fees and rechecks before deletion', { skip: !enabled }, async () => {
  const f = await fixture();
  let now = new Date();
  const cutoff = retentionCutoff(now);
  const imageId = randomUUID();
  const listingId = f.listing.id;
  let afterScan: (() => Promise<unknown>) | undefined;
  const scoped = Object.create(prisma);
  Object.defineProperty(scoped, '$queryRaw', { value: async (sql: Parameters<typeof prisma.$queryRaw>[0]) => {
    const rows = await prisma.$queryRaw<Array<{ listingId: string }>>(sql);
    if (afterScan) await afterScan();
    return rows.filter(row => row.listingId === listingId);
  } });
  Object.defineProperty(scoped, '$transaction', { value: prisma.$transaction.bind(prisma) });
  const clean = () => cleanupUnreferencedListings(now, scoped);
  const update = (updatedAt: Date) => prisma.listing.update({ where: { id: listingId }, data: { status: 'deleted', updatedAt } });
  try {
    const ended = await update(cutoff);
    assert.ok(ended.conversationEndedAt);
    assert.equal(await clean(), 0);
    assert.equal(await prisma.conversation.count({ where: { listingId } }), 2);
    await prisma.conversation.deleteMany({ where: { listingId } });
    await update(new Date(cutoff.getTime() + 1));
    assert.equal(await clean(), 0);
    await update(cutoff);
    const commission = await prisma.commission.create({ data: { listingId, sellerId: f.seller.id, status: 'paid' } });
    assert.equal(await clean(), 0);
    await prisma.commission.delete({ where: { id: commission.id } });
    const favorite = await prisma.favorite.create({ data: { listingId, userId: f.buyer.id } });
    assert.equal(await clean(), 0);
    await prisma.favorite.delete({ where: { id: favorite.id } });
    await prisma.user.update({ where: { id: f.seller.id }, data: { archiveUntil: new Date(now.getTime() + 1000) } });
    assert.equal(await clean(), 0);
    await prisma.user.update({ where: { id: f.seller.id }, data: { archiveUntil: null } });
    afterScan = () => prisma.listing.update({ where: { id: listingId }, data: { status: 'published' } });
    assert.equal(await clean(), 0);
    afterScan = undefined;
    await update(cutoff);
    const expiredAt = (await prisma.listing.findUniqueOrThrow({ where: { id: listingId } })).conversationEndedAt!;
    await prisma.listingImage.create({ data: { id: imageId, listingId, qualityScore: 80, status: 'approved',
      originalUrl: 'test-original', displayUrl: 'test-display', thumbnailUrl: 'test-thumbnail' } });
    now = new Date(expiredAt.getTime() + 31 * 86_400_000);
    assert.equal((await Promise.all([clean(), clean()])).reduce((a, b) => a + b), 1);
    assert.equal(await prisma.listing.findUnique({ where: { id: listingId } }), null);
    assert.equal((await prisma.imageObjectCleanup.findUniqueOrThrow({ where: { imageId } })).preserveForRecovery, true);
    assert.ok(await prisma.user.findUnique({ where: { id: f.seller.id } }));
  } finally {
    await cleanup(f);
    await prisma.imageObjectCleanup.deleteMany({ where: { imageId } });
  }
});

test('retention preserves a closed report, its case and the deleted listing', { skip: !enabled }, async () => {
  const f = await fixture();
  const listingId = f.listing.id;
  const now = new Date();
  try {
    await prisma.conversation.deleteMany({ where: { listingId } });
    const report = await prisma.report.create({ data: { listingId, reporterId: f.buyer.id, reason: 'test',
      status: 'dismissed', updatedAt: retentionCutoff(now) } });
    await prisma.listing.update({ where: { id: listingId }, data: { status: 'deleted', updatedAt: retentionCutoff(now) } });
    const scoped = Object.create(prisma);
    Object.defineProperty(scoped, '$queryRaw', { value: async (sql: Parameters<typeof prisma.$queryRaw>[0]) =>
      (await prisma.$queryRaw<Array<{ listingId: string }>>(sql)).filter(row => row.listingId === listingId) });
    Object.defineProperty(scoped, '$transaction', { value: prisma.$transaction.bind(prisma) });
    assert.equal(await cleanupUnreferencedListings(now, scoped), 0);
    assert.ok(await prisma.report.findUnique({ where: { id: report.id } }));
    assert.equal(await prisma.evidenceCase.count({ where: { listingId, sourceId: report.id } }), 1);
  } finally { await cleanup(f); }
});

test('terminal listing cleanup waits for 30 days, honors republication, fees, restrictions and only the reported chat', {skip: !enabled}, async () => {
  const f = await fixture();
  const ids = [f.unrelated.id, f.conversation.id];
  const scoped = Object.create(prisma);
  let republish = false;
  const setStatus = (status: 'sold'|'rejected'|'deleted'|'published'|'paused') =>
    prisma.listing.update({ where: { id: f.listing.id }, data: { status } });
  Object.defineProperty(scoped, '$queryRaw', { value: async (sql: Parameters<typeof prisma.$queryRaw>[0]) => {
    const rows = await prisma.$queryRaw<Array<{ id: string }>>(sql);
    if (republish && rows.some(r => ids.includes(r.id))) await setStatus('published');
    return rows.filter(r => ids.includes(r.id));
  } });
  Object.defineProperty(scoped, '$transaction', { value: prisma.$transaction.bind(prisma) });
  const day = 86_400_000;
  const clean = (time: number) => cleanupEndedListingConversations(new Date(time), scoped);
  try {
    assert.equal(await clean(Date.now() + 90 * day), 0);
    for (const status of ['rejected','deleted','sold'] as const) {
      const ended = (await setStatus(status)).conversationEndedAt!;
      assert.ok(ended);
      const deadline = ended.getTime() + 30 * day;
      assert.equal(await clean(deadline - 1), 0);
      const edited = await prisma.listing.update({where:{id:f.listing.id},data:{title:'Updated title'}});
      assert.deepEqual(edited.conversationEndedAt, ended);
      republish = true;
      assert.equal(await clean(deadline), 0);
      republish = false;
      assert.equal((await prisma.listing.findUniqueOrThrow({where:{id:f.listing.id}})).conversationEndedAt, null);
    }
    await prisma.userReport.create({data:{conversationId:f.conversation.id, reporterId:f.seller.id, targetUserId:f.buyer.id, reason:'conversation_report'}});
    const ended = await setStatus('sold');
    const due = ended.conversationEndedAt!.getTime() + 30 * day;
    const fee = await prisma.commission.create({data:{listingId:f.listing.id,sellerId:f.seller.id}});
    assert.equal(await clean(due),0);
    await prisma.commission.update({where:{id:fee.id},data:{status:'paid'}});
    const block = await prisma.userBlock.create({data:{blockerId:f.other.id,blockedId:f.seller.id,reason:'admin_moderation',conversationId:f.unrelated.id}});
    assert.equal(await clean(due),0);
    await prisma.userBlock.delete({where:{id:block.id}});
    assert.equal(await clean(due),1);
    assert.equal(await prisma.conversation.findUnique({where:{id:f.unrelated.id}}),null);
    assert.equal(await prisma.conversationMessage.count({where:{conversationId:f.conversation.id}}),65);
    assert.equal(await clean(due + day),0);
  } finally { await cleanup(f); }
});

test('old empty conversations stay hidden from the seller and clean after 30 days unless that exact chat is reported or restricted', { skip: !enabled }, async () => {
  const f = await fixture();
  const day = 86_400_000;
  const createdAt = new Date(Date.now() - 40 * day);
  const scoped = Object.create(prisma);
  Object.defineProperty(scoped, '$queryRaw', { value: async (sql: Parameters<typeof prisma.$queryRaw>[0]) =>
    (await prisma.$queryRaw<Array<{ listingId: string }>>(sql)).filter(row => row.listingId === f.listing.id) });
  Object.defineProperty(scoped, '$transaction', { value: prisma.$transaction.bind(prisma) });
  const clean = (when: Date) => cleanupEmptyConversations(when, scoped);
  try {
    await prisma.conversationMessage.deleteMany({ where: { conversationId: { in: [f.conversation.id, f.unrelated.id] } } });
    await prisma.conversation.updateMany({ where: { id: { in: [f.conversation.id, f.unrelated.id] } }, data: { createdAt, updatedAt: createdAt } });
    await prisma.listing.update({ where: { id: f.listing.id }, data: { messageCount: 2 } });
    const listingReport = await prisma.report.create({ data: { listingId: f.listing.id, reporterId: f.other.id, reason: 'fraud' } });
    const chatReport = await prisma.userReport.create({ data: { conversationId: f.conversation.id, reporterId: f.buyer.id,
      targetUserId: f.seller.id, reason: 'conversation_report', status: 'dismissed' } });

    const sellerThreads = (await listUserConversationsPage(f.seller.id)).items;
    assert.ok(!sellerThreads.some(row => row.id === f.conversation.id || row.id === f.unrelated.id));
    assert.equal((await listUserConversationsPage(f.buyer.id)).items.find(row => row.id === f.conversation.id)?.id, f.conversation.id);
    assert.equal(await clean(new Date(createdAt.getTime() + 30 * day - 1)), 0);

    const exactRestriction = await prisma.userBlock.create({ data: { blockerId: f.seller.id, blockedId: f.other.id,
      reason: 'admin_moderation', conversationId: f.unrelated.id } });
    assert.equal(await clean(new Date(createdAt.getTime() + 30 * day)), 0);
    await prisma.userBlock.delete({ where: { id: exactRestriction.id } });
    assert.equal(await clean(new Date(createdAt.getTime() + 30 * day)), 1);
    assert.equal(await prisma.conversation.findUnique({ where: { id: f.unrelated.id } }), null);
    assert.equal((await prisma.listing.findUniqueOrThrow({ where: { id: f.listing.id } })).messageCount, 1,
      'remove the old empty thread from the listing conversation count');
    assert.ok(await prisma.conversation.findUnique({ where: { id: f.conversation.id } }), 'the reported chat remains intact');
    assert.ok(await prisma.report.findUnique({ where: { id: listingReport.id } }), 'an ad report does not attach or preserve unrelated chat history');
    assert.ok(await prisma.userReport.findUnique({ where: { id: chatReport.id } }));
  } finally { await cleanup(f); }
});

test('new messages reset retention, while restrictions, fees and published listings protect inactive threads', { skip: !enabled }, async () => {
  const f = await fixture();
  const conversationId = f.conversation.id;
  const day = 86_400_000;
  const now = Date.now();
  const hide = (senderId: string, days: number) => prisma.conversationMessage.create({
    data: { conversationId, senderId, status: 'blocked', type: 'conversation_hidden', body: 'conversation_hidden', createdAt: new Date(now + days * day) },
  });
  // Restrict the cleanup batch to this fixture even on a shared local test database.
  let deliverDuringScan = false;
  const scoped = Object.create(prisma);
  Object.defineProperty(scoped, '$queryRaw', { value: async (sql: Parameters<typeof prisma.$queryRaw>[0]) => {
    const rows = await prisma.$queryRaw<Array<{ id: string }>>(sql);
    if (deliverDuringScan && rows.some(row => row.id === conversationId)) {
      await prisma.conversationMessage.create({ data: { conversationId, senderId: f.seller.id,
        body: 'Reopen', createdAt: new Date(now + 40 * day) } });
    }
    return rows.filter(row => row.id === conversationId);
  } });
  Object.defineProperty(scoped, '$transaction', { value: prisma.$transaction.bind(prisma) });
  const clean = (days: number, offsetMs = 0) => cleanupHiddenConversations(new Date(now + days * day + offsetMs), scoped);
  try {
    await hide(f.buyer.id, 1);
    assert.equal(await clean(40), 0);
    await hide(f.seller.id, 10);
    assert.equal(await clean(39), 0);
    assert.equal(await clean(40, -1), 0);
    assert.equal(await clean(40), 0, 'published ads preserve both hidden markers and their conversation');
    assert.equal(await prisma.conversationMessage.count({ where: { conversationId, type: 'conversation_hidden' } }), 2);
    await prisma.listing.update({ where: { id: f.listing.id }, data: { status: 'draft' } });
    deliverDuringScan = true;
    assert.equal(await clean(40), 0);
    deliverDuringScan = false;
    assert.equal(await prisma.conversationMessage.count({ where: { conversationId, type: 'conversation_hidden' } }), 0);
    assert.equal(await clean(45), 0);
    await hide(f.buyer.id, 41);
    await hide(f.seller.id, 42);
    const restriction = await prisma.userBlock.create({ data: { blockerId: f.seller.id, blockedId: f.buyer.id,
      reason: 'admin_moderation' } });
    assert.equal(await clean(72), 0);
    await prisma.userBlock.delete({ where: { id: restriction.id } });
    const fee = await prisma.commission.create({ data: { listingId: f.listing.id, sellerId: f.seller.id } });
    assert.equal(await clean(72), 0);
    await prisma.commission.update({ where: { id: fee.id }, data: { status: 'paid' } });
    await prisma.$transaction(async tx => {
      const pair = JSON.stringify([f.buyer.id, f.seller.id].sort());
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(771207, hashtext(${pair}))`;
      assert.equal(await clean(72), 0);
    });
    await prisma.listing.update({ where: { id: f.listing.id }, data: { status: 'paused' } });
    assert.equal(await clean(72), 1, 'a paused ad does not retain an inactive chat indefinitely');
    assert.equal(await prisma.conversationMessage.count({ where: { conversationId } }), 0);
    await prisma.listing.update({ where: { id: f.listing.id }, data: { status: 'sold' } });
    assert.equal(await clean(72), 0, 'a removed conversation is not counted again');
    assert.ok(await prisma.conversation.findUnique({ where: { id: f.unrelated.id } }));
  } finally { await cleanup(f); }
});

test('a self-closed conversation becomes eligible after account archive expires', { skip: !enabled }, async () => {
  const f = await fixture();
  const day = 86_400_000;
  const now = Date.now();
  const scoped = Object.create(prisma);
  Object.defineProperty(scoped, '$queryRaw', { value: async (sql: Parameters<typeof prisma.$queryRaw>[0]) =>
    (await prisma.$queryRaw<Array<{ id: string }>>(sql)).filter(row => row.id === f.conversation.id) });
  Object.defineProperty(scoped, '$transaction', { value: prisma.$transaction.bind(prisma) });
  try {
    await prisma.listing.update({ where: { id: f.listing.id }, data: { status: 'sold' } });
    await prisma.user.update({ where: { id: f.buyer.id }, data: {
      deletedAt: new Date(now), closedBy: 'self', archiveUntil: new Date(now + 30 * day),
    } });
    await prisma.conversation.update({ where: { id: f.conversation.id }, data: { status: 'closed' } });

    assert.equal(await cleanupEndedListingConversations(new Date(now + 29 * day), scoped), 0,
      'the account archive protects the conversation until its deadline');
    assert.equal(await cleanupEndedListingConversations(new Date(now + 31 * day), scoped), 1,
      'an unreported closed conversation is cleaned after its message and archive deadlines');
    assert.equal(await prisma.conversation.findUnique({ where: { id: f.conversation.id } }), null);
    assert.ok(await prisma.conversation.findUnique({ where: { id: f.unrelated.id } }));
  } finally { await cleanup(f); }
});

for (const reported of [false, true]) test(
  `deleted listing retains its video and poster for 30 days (reported: ${reported})`,
  { skip: !enabled }, async t => {
    const f = await fixture();
    const listingId = f.listing.id;
    const original = Buffer.alloc(32, 7);
    const removed: string[] = [];
    const purged: string[] = [];
    let saved: Buffer | undefined;
    for (const [key, value] of Object.entries({
      SMARTSTORE_MARKETPLACE_STORE: 'database', SMARTSTORE_IMAGE_STORAGE: 's3',
      SMARTSTORE_OBJECT_STORAGE_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
      SMARTSTORE_OBJECT_STORAGE_PUBLIC_URL: 'https://images.example.test',
      SMARTSTORE_OBJECT_STORAGE_BUCKET: 'public-listings', SMARTSTORE_VIDEO_INTAKE_BUCKET: 'private-intake',
      SMARTSTORE_EVIDENCE_STORAGE_BUCKET: 'private-evidence',
      SMARTSTORE_OBJECT_STORAGE_ACCESS_KEY_ID: 'test-only', SMARTSTORE_OBJECT_STORAGE_SECRET_ACCESS_KEY: 'test-only',
      CLOUDFLARE_ZONE_ID: 'test-zone', CLOUDFLARE_API_TOKEN: 'test-only',
    })) {
      const previous = process.env[key];
      process.env[key] = value;
      t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    }
    t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (init?.method === 'DELETE') {
        removed.push(url.pathname);
        return new Response(null, { status: 204 });
      }
      if (url.hostname === 'api.cloudflare.com' && init?.method === 'POST') {
        purged.push(...JSON.parse(String(init.body)).files);
        return Response.json({ success: true });
      }
      if (url.pathname.startsWith('/public-listings/listing-videos/v1/'))
        return new Response(original, { headers: { 'Content-Type': 'video/mp4' } });
      assert.ok(url.pathname.startsWith('/private-evidence/cases/'));
      if (init?.method === 'PUT') saved = Buffer.from(init.body as Uint8Array);
      return new Response(new Uint8Array(saved!));
    });
    const createVideo = (status: 'approved' | 'retired') => prisma.listingVideo.create({ data: {
      listingId, id: randomUUID(), status, sizeBytes: original.length, createdAt: new Date(0),
      expiresAt: new Date(0), cleanedAt: status === 'approved' ? new Date() : null,
    } });
    try {
      const replaced = await createVideo('retired');
      const current = await createVideo('approved');
      const report = reported ? await prisma.report.create({ data: {
        listingId, reporterId: f.buyer.id, reason: 'fraud',
      } }) : null;
      const deleted = await prisma.listing.update({ where: { id: listingId }, data: { status: 'deleted' } });
      assert.equal(await getPublishedListingVideo(listingId), null);
      assert.ok(deleted.conversationEndedAt);
      const due = deleted.conversationEndedAt.getTime() + 30 * 86_400_000;
      await prisma.listing.update({ where: { id: listingId }, data: { updatedAt: new Date(due) } });
      t.mock.timers.enable({ apis: ['Date'], now: due - 1 });
      assert.equal(await cleanupListingVideos(listingId), 1, 'only the previously replaced clip is due');
      assert.ok(removed.includes(`/public-listings/listing-videos/v1/${replaced.publicKey}.mp4`));
      assert.ok(!removed.some(path => path.includes(current.publicKey)));
      assert.equal((await prisma.listingVideo.findUniqueOrThrow({ where: { id: current.id } })).status, 'approved');
      removed.length = purged.length = 0;
      t.mock.timers.tick(1);
      if (report) {
        assert.equal(await cleanupListingVideos(listingId), 0, 'evidence must be stored before removal');
        assert.deepEqual(removed, []);
        await copyEvidenceAssets('Report', report.id);
      }
      assert.equal(await cleanupListingVideos(listingId), 1);
      const paths = ['mp4', 'jpg'].map(ext => `/listing-videos/v1/${current.publicKey}.${ext}`);
      assert.deepEqual(removed.sort(), [...paths.map(path => '/public-listings' + path),
        `/private-intake/video-intake/v1/${current.id}.mp4`].sort());
      assert.deepEqual(purged.sort(), paths.map(path => 'https://images.example.test' + path).sort());
      assert.equal(await prisma.listingVideo.count({ where: { listingId } }), 0);
      if (report) {
        const asset = await prisma.evidenceAsset.findFirstOrThrow({ where: { caseId: 'Report:' + report.id } });
        const response = await readCaseEvidence('Report', report.id, f.seller.id, new Request('https://example.test/?asset=' + asset.id));
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), original);
      }
    } finally {
      await prisma.listingVideo.deleteMany({ where: { listingId } });
      await cleanup(f);
    }
  },
);

test('approved video evidence is recorded once and closed reports stop collecting new activity', { skip: !enabled }, async t => {
  const f = await fixture();
  for (const [key, value] of Object.entries({
    SMARTSTORE_OBJECT_STORAGE_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
    SMARTSTORE_OBJECT_STORAGE_BUCKET: 'public-listings',
    SMARTSTORE_EVIDENCE_STORAGE_BUCKET: 'private-evidence',
    SMARTSTORE_OBJECT_STORAGE_ACCESS_KEY_ID: 'test-only',
    SMARTSTORE_OBJECT_STORAGE_SECRET_ACCESS_KEY: 'test-only',
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const original = Buffer.alloc(32, 8);
  const stored = new Map<string, Uint8Array>();
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const key = new URL(String(input)).pathname;
    if (key.startsWith('/public-listings/listing-videos/v1/')) {
      assert.ok(key.endsWith('.mp4'));
      return new Response(original, { headers: { 'Content-Type': 'video/mp4' } });
    }
    assert.ok(key.startsWith('/private-evidence/cases/'));
    if (init?.method === 'PUT') stored.set(key, new Uint8Array(init.body as Uint8Array));
    return new Response(new Uint8Array(stored.get(key)!));
  });
  const listingId = f.listing.id;
  const video = () => prisma.listingVideo.create({ data: { listingId, id: randomUUID(), publicKey: randomUUID(), status: 'approved', sizeBytes: 32, durationMs: 1000, expiresAt: new Date() } });
  try {
    const initial = await video();
    const report = await prisma.report.create({ data: { listingId, reporterId: f.buyer.id, reason: 'fraud' } });
    const c = await prisma.evidenceCase.findUniqueOrThrow({ where: { sourceType_sourceId: { sourceType: 'Report', sourceId: report.id } } });
    const where = { caseId: c.id };
    const first = await prisma.evidenceAsset.findFirstOrThrow({ where });
    assert.equal(first.mediaType, 'video/mp4');
    assert.equal(first.sourceUrl, 'listing-videos/v1/' + initial.publicKey + '.mp4');
    await copyEvidenceAssets('Report', report.id);
    assert.equal(stored.size, 1);
    const assetRead = await readCaseEvidence('Report', report.id, f.seller.id, new Request('https://example.test/?asset=' + first.id));
    assert.equal(assetRead.headers.get('Content-Type'), 'video/mp4');
    assert.deepEqual(Buffer.from(await assetRead.arrayBuffer()), original);
    await prisma.listingVideo.update({ where: { id: initial.id }, data: { status: 'retired' } });
    const second = await video();
    assert.equal(await prisma.evidenceAsset.count({ where }), 1);
    await prisma.report.update({ where: { id: report.id }, data: { status: 'dismissed' } });
    const before = await prisma.evidenceEvent.count({ where });
    await prisma.listingVideo.update({ where: { id: second.id }, data: { status: 'retired' } });
    await video();
    await prisma.conversationMessage.create({ data: { conversationId: f.conversation.id, senderId: f.buyer.id, body: 'After closure' } });
    await prisma.listing.update({ where: { id: listingId }, data: { status: 'deleted' } });
    assert.equal(await prisma.evidenceAsset.count({ where }), 1);
    assert.equal(await prisma.evidenceEvent.count({ where }), before);
    assert.match((await permanentListingBlocker(prisma, listingId))!, /أدلة/);
  } finally {
    await prisma.listingVideo.deleteMany({ where: { listingId } });
    await cleanup(f);
  }
});

test('other conversations between the reported pair are never listed or attached to a user report case', {skip:!enabled},async()=>{
  const f = await fixture();
  const session = { user:{id:f.other.id,email:f.other.email},issuedAt:Date.now(),expiresAt:Date.now()+60000 };
  try {
    await prisma.user.update({where:{id:f.other.id},data:{role:'moderator'}});
    const ad = await prisma.listing.create({data:{sellerId:f.buyer.id,category:'other',status:'published'}});
    const extra = await prisma.conversation.create({data:{listingId:ad.id,buyerId:f.seller.id,sellerId:f.buyer.id}});
    await prisma.conversationMessage.create({data:{conversationId:extra.id,senderId:f.buyer.id,body:'requested annex'}});
    const r = await prisma.userReport.create({data:{reporterId:f.buyer.id,targetUserId:f.seller.id,conversationId:f.conversation.id,reason:'conversation_report'}});
    const act = async (payload:object)=> (await actOnCaseEvidence('UserReport',r.id,session,payload))!;
    const list = await (await act({action:'evidence_related'})).json();
    assert.deepEqual(list.threads,[]);
    assert.equal((await act({action:'evidence_related',ids:[extra.id]})).status,409);
    const print = {action:'evidence_print',reference:'TEST-AB',authority:'جهة اختبار',purpose:'اختبار',sections:sectionKeys};
    assert.equal((await act(print)).status,403);
    await prisma.user.update({where:{id:f.other.id},data:{role:'admin'}});
    assert.equal((await (await act(print)).json()).annexes,undefined);
    assert.equal((await act({...print,relatedIds:[extra.id]})).status,409);
    assert.equal((await act({...print,action:'evidence_download',relatedIds:[extra.id]})).status,400);
    const archive = await act({...print,action:'evidence_download'});
    assert.doesNotMatch(Buffer.from(await archive.arrayBuffer()).toString(),/requested annex/);
    const original = await prisma.evidenceCase.findUniqueOrThrow({where:{id:'UserReport:'+r.id}});
    assert.doesNotMatch(JSON.stringify(original),/requested annex/);
  } finally {await cleanup(f);}
});

test('one hundred listing reports share a version, batch decisions reject stale groups and preserve independent records', {skip:!enabled},async()=>{
  const f = await fixture();
  const ids = Array.from({length:100},()=>randomUUID());
  try {
    await prisma.user.createMany({data:ids.map(id=>({id,email:id+'@example.test'}))});
    await prisma.listingImage.create({data:{listingId:f.listing.id,originalUrl:'original',thumbnailUrl:'thumb',displayUrl:'display',qualityScore:90,status:'approved'}});
    const submit = (i:number)=>prisma.report.create({data:{listingId:f.listing.id,reporterId:ids[i],reason:'fraud',details:'statement '+i}});
    const first = await submit(0);
    await prisma.listing.update({where:{id:f.listing.id},data:{views:12,favoriteCount:3}});
    await prisma.report.createMany({data:ids.slice(1,99).map((reporterId,i)=>({listingId:f.listing.id,reporterId,reason:'fraud',details:'statement '+(i+1)}))});
    const focus = async()=> (await listModerationQueuePage({}, {sourceType:'Report',reportId:first.id})).reports[0] as {groupKey:string};
    const old = await focus();
    const last = await submit(99);
    assert.equal((await setReportModerationStatus(first.id,'dismissed',undefined,undefined,undefined,old.groupKey)).status,'already_resolved');
    const queue = await listModerationQueuePage({limit:1},undefined,{listingId:f.listing.id});
    assert.equal(queue.reports.length,1);
    assert.equal((queue.reports[0] as {count:number}).count,100);
    assert.equal(queue.pagination.reports.hasMore,false);
    assert.ok(!JSON.stringify(queue.reports).includes(ids[0]));
    assert.equal(await prisma.evidenceAsset.count({where:{evidenceCase:{listingId:f.listing.id}}}),1);
    const response = await readCaseEvidence('Report',last.id,f.seller.id,new Request('https://example.test/'));
    const body = await response.json();
    assert.equal(body.evidenceCase.snapshot.listing.title,'Original desk');
    assert.equal(body.assets.length,1);
    assert.equal(body.evidenceCase.snapshot.report.details,'statement 99');
    assert.doesNotMatch(JSON.stringify(body),/statement 0"|reporterId|sharedCaseId/);
    await prisma.listing.update({where:{id:f.listing.id},data:{title:'Second version'}});
    const changed = await prisma.report.create({data:{listingId:f.listing.id,reporterId:f.buyer.id,reason:'other'}});
    const fresh = await focus();
    assert.ok(fresh.groupKey);
    await setReportModerationStatus(first.id,'dismissed',undefined,undefined,undefined,fresh.groupKey);
    assert.equal(await prisma.report.count({where:{listingId:f.listing.id,status:'dismissed'}}),100);
    assert.equal((await prisma.report.findUniqueOrThrow({where:{id:changed.id}})).status,'open');
    await assert.rejects(()=>prisma.evidenceCase.update({where:{id:'Report:'+first.id},data:{status:'disposing'}}),/evidence_protected/);
  } finally {await cleanup(f,ids);}
});

test.after(async () => { await prisma.$disconnect(); });
