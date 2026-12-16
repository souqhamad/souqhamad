import { disposalReason } from '@/lib/admin/report-retention';
import { retentionDays } from '@/lib/platform/policies';
import { retentionDeadline } from '@/lib/platform/retention';
import { assertStaffMutationAccess } from '@/lib/auth/staff-mutation';
import { verifiedContact } from '@/lib/auth/phone-verification';
import { createHash } from 'node:crypto';
import { after } from 'next/server';
import type { Prisma } from '@prisma/client';

import { prisma } from '@/lib/db/prisma';
import { hasVerifiedAdminAccess, isPlatformOwner } from '@/lib/auth/authorization';
import type { AuthSession } from '@/lib/auth/session';
import { noStoreHeaders } from '@/lib/api/no-store';
import { createAdminAuditLog } from '@/lib/admin/audit';
import { caseHistory, scopeEvidence, sharedOwner } from './evidence-scope';
import { downloadEvidence } from './evidence-archive';
import { deleteEvidenceObject, readEvidenceObject, readEvidenceSource, storeEvidenceObject } from './object-storage';
import { enqueueEvidenceObjectCleanup } from './image-object-cleanup';
import { loadEvidencePrint, printSchema, relatedSchema } from './evidence-print';

export type EvidenceSource = 'Report' | 'UserReport';
const activeCases = { status: { not: 'disposed' } };
const evidenceActions = new Set(['evidence_related','evidence_download','evidence_print', 'evidence_retry', 'evidence_extend', 'evidence_hold', 'evidence_release', 'evidence_dispose']);

function evidenceEnabled() {
  return process.env.SMARTSTORE_MARKETPLACE_STORE === 'database';
}

export function evidenceHash(data: Buffer) {
  return createHash('sha256').update(data).digest('hex');
}

// Bind the normal phone check to the exact rows seen by the capture trigger.
// Only a boolean and row version travel back, scoped to this transaction.
export async function prepareEvidencePhones(tx: Prisma.TransactionClient, reporter: string, target = reporter) {
  const rows = await tx.$queryRaw<Array<{
    id: string; version: string; deletedAt: Date | null; phoneNumber: string | null;
    phoneVerifiedAt: Date | null; verifiedPhoneHash: string | null;
  }>>`SELECT id, xmin::text AS version, "deletedAt", "phoneNumber", "phoneVerifiedAt", "verifiedPhoneHash"
    FROM "User" WHERE id IN (${reporter}, ${target}) AND "phoneVerifiedAt" IS NOT NULL`;
  const results = Object.fromEntries(rows.map(row => {
    let verified: boolean | null = null;
    try { verified = Boolean(verifiedContact(row)); }
    catch { /* Unavailable proof must not turn into a positive or negative assertion. */ }
    return [row.id, { version: row.version, verified }];
  }));
  await tx.$executeRaw`SELECT set_config('souqhamad.evidence_phones', ${JSON.stringify(results)}, true)`;
}

async function lockEvidenceWrites(tx: Prisma.TransactionClient) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(771203, 1)`;
}

async function lockCaseEntities(tx: Prisma.TransactionClient, sourceType: EvidenceSource, sourceId: string) {
  const current = await tx.evidenceCase.findUnique({ where: { sourceType_sourceId: { sourceType, sourceId } }, select: { listingId: true, participantIds: true } });
  if (!current) return;
  const keys = [...current.participantIds.map(id => `user:${id}`), ...(current.listingId ? [`listing:${current.listingId}`] : [])];
  for (const key of [...new Set(keys)].sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(771204, hashtext(${key}))`;
  }
}

export async function lockUserEvidenceEntities(tx: Prisma.TransactionClient, userId: string) {
  const [listings, conversations] = await Promise.all([
    tx.listing.findMany({ where: { sellerId: userId }, select: { id: true } }),
    tx.conversation.findMany({ where: { OR: [{ buyerId: userId }, { sellerId: userId }] }, select: { listingId: true } }),
  ]);
  // Buyer deletion closes/cascades conversations on listings it does not own.
  // Lock those listing keys before the User row too, matching message and
  // evidence triggers, so a sender never waits on that row while deletion
  // waits on the sender's listing key.
  const keys = [...new Set([`user:${userId}`, ...listings.map(listing => `listing:${listing.id}`),
    ...conversations.map(conversation => `listing:${conversation.listingId}`)])].sort();
  for (const key of keys) await tx.$executeRaw`SELECT pg_advisory_xact_lock(771204, hashtext(${key}))`;
}

export async function hasProtectedUserEvidence(userId: string, tx: Prisma.TransactionClient = prisma) {
  if (await tx.evidenceCase.findFirst({ where: { ...activeCases, participantIds: { has: userId } }, select: { id: true } })) return true;
  // A submitted listing report is still protected from a cascading User
  // deletion, although the submitter is not part of the listing evidence.
  const [linked] = await tx.$queryRaw<Array<{ present: boolean }>>`
    SELECT EXISTS (SELECT 1 FROM "Report" r JOIN "EvidenceCase" e
      ON e."sourceType"='Report' AND e."sourceId"=r.id
      WHERE r."reporterId"=${userId} AND e.status<>'disposed') AS present`;
  return Boolean(linked?.present);
}

export function evidenceMutationResponse(error: unknown): Response {
  const message = error instanceof Error ? error.message : '';
  if (/evidence_protected|evidence_copy_pending/.test(message)) {
    return Response.json({ error: 'evidence_protected', message: 'المحتوى مرتبط بقضية محفوظة. يمكن إخفاؤه، ولا يمكن إتلاف الأدلة المحمية.' }, { status: 409, headers: noStoreHeaders });
  }
  throw error;
}

export function withEvidenceProtection<T extends unknown[]>(handler: (...args: T) => Promise<Response>) {
  return async (...args: T) => {
    try { return await handler(...args); } catch (error) { return evidenceMutationResponse(error); }
  };
}

export async function copyEvidenceAssets(sourceType: EvidenceSource, sourceId: string, onCopyFailure?: () => void) {
  if (!evidenceEnabled()) return;
  const evidenceCase = await prisma.evidenceCase.findUnique({ where: { sourceType_sourceId: { sourceType, sourceId } } });
  if (!evidenceCase || ['disposed', 'disposing'].includes(evidenceCase.status)) return;
  const master = sharedOwner(evidenceCase.snapshot);
  if (master) {
    const owner = await prisma.evidenceCase.findUnique({ where: { id: master }, select: { sourceType: true, sourceId: true, listingId: true } });
    if (owner?.sourceType === 'Report' && owner.listingId === evidenceCase.listingId)
      await copyEvidenceAssets('Report', owner.sourceId, onCopyFailure);
    return;
  }
  const assets = await prisma.evidenceAsset.findMany({ where: { caseId: evidenceCase.id, status: { not: 'stored' } }, orderBy: { id: 'asc' } });
  for (const asset of assets) {
    // A durable lease permits recovery after a process exits during an upload.
    const claimed = await prisma.$transaction(async tx => {
      await lockEvidenceWrites(tx);
      const current = await tx.evidenceCase.findUniqueOrThrow({ where: { id: evidenceCase.id } });
      if (['disposed', 'disposing'].includes(current.status)) return false;
      const result = await tx.evidenceAsset.updateMany({ where: { id: asset.id, OR: [{ status: { in: ['pending', 'failed'] } }, { status: 'copying', leaseUntil: { lt: new Date() } }] }, data: { status: 'copying', leaseUntil: new Date(Date.now() + 10 * 60_000), attempts: { increment: 1 }, lastError: null } });
      return result.count === 1;
    });
    if (!claimed) continue;
    try {
      const { data, mediaType } = await readEvidenceSource(asset.sourceUrl);
      const hash = evidenceHash(data);
      await storeEvidenceObject(asset.objectKey, data, mediaType);
      const stored = await readEvidenceObject(asset.objectKey);
      if (evidenceHash(stored) !== hash) throw new Error('evidence_checksum_mismatch');
      await prisma.$transaction(async tx => {
        await lockEvidenceWrites(tx);
        const current = await tx.evidenceCase.findUnique({ where: { id: evidenceCase.id }, select: { status: true } });
        if (!current || ['disposed', 'disposing'].includes(current.status)) {
          // The owner may dispose while an object transfer is in flight. Reopen
          // the durable cleanup receipt after that transfer, even if a prior
          // cleanup already ran before the late write completed.
          await enqueueEvidenceObjectCleanup(tx, asset);
          return;
        }
        await tx.evidenceAsset.updateMany({ where: { id: asset.id, status: 'copying' }, data: { status: 'stored', sha256: hash, byteLength: data.length, mediaType, lastError: null } });
      });
    } catch (error) {
      onCopyFailure?.();
      const code = error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'evidence_copy_failed';
      await prisma.$transaction(async tx => {
        await lockEvidenceWrites(tx);
        const current = await tx.evidenceCase.findUnique({ where: { id: evidenceCase.id }, select: { status: true } });
        if (!current || ['disposed', 'disposing'].includes(current.status)) await enqueueEvidenceObjectCleanup(tx, asset);
        else await tx.evidenceAsset.updateMany({ where: { id: asset.id, status: 'copying' }, data: { status: 'failed', lastError: code } });
      });
    }
  }
  await prisma.$transaction(async tx => {
    await lockEvidenceWrites(tx);
    const pending = await tx.evidenceAsset.count({ where: { caseId: evidenceCase.id, status: { not: 'stored' } } });
    await tx.evidenceCase.updateMany({ where: {
      listingId: evidenceCase.listingId, status: { notIn: ['disposed','disposing'] },
      OR: [{ id: evidenceCase.id }, { sourceType: 'Report', snapshot: { path: ['sharedCaseId'], equals: evidenceCase.id } }],
    }, data: { captureStatus: pending ? 'incomplete' : 'complete' } });
  });
}

export async function retryPendingEvidence(onCopyFailure?: () => void) {
  if (!evidenceEnabled()) return;
  const pending = await prisma.evidenceAsset.findFirst({
    where: { OR: [{ status: 'pending' }, { status: 'failed', attempts: { lt: 5 } },
      { status: 'copying', leaseUntil: { lt: new Date() } }], evidenceCase: { status: { in: ['open', 'closed'] } } },
    orderBy: [{ attempts: 'asc' }, { createdAt: 'asc' }],
    select: { evidenceCase: { select: { sourceId: true, sourceType: true } } },
  });
  if (pending && (pending.evidenceCase.sourceType === 'Report' || pending.evidenceCase.sourceType === 'UserReport'))
    await copyEvidenceAssets(pending.evidenceCase.sourceType, pending.evidenceCase.sourceId, onCopyFailure);
}

export function scheduleEvidenceCopy(sourceType: EvidenceSource, sourceId: string) {
  if (!evidenceEnabled()) return;
  try {
    after(() => copyEvidenceAssets(sourceType, sourceId).catch(() => { console.warn('[evidence] background_copy_failed'); }));
  } catch {
    // Direct unit/CLI callers have no request lifetime; pending jobs remain durable.
    console.warn('[evidence] copy_pending_without_request_context');
  }
}

export function scheduleListingEvidenceCopy(listingId: string) {
  if (!evidenceEnabled()) return;
  try {
    after(async () => {
      const cases = await prisma.evidenceCase.findMany({ where: { listingId, status: { notIn: ['disposed', 'disposing'] }, captureStatus: { not: 'complete' } }, select: { sourceType: true, sourceId: true } });
      for (const c of cases) await copyEvidenceAssets(c.sourceType as EvidenceSource, c.sourceId);
    });
  } catch { console.warn('[evidence] listing_copy_pending_without_request_context'); }
}

async function caseEvent(tx: Prisma.TransactionClient, caseId: string, actorId: string, action: string, payload: Prisma.InputJsonObject = {}) {
  await tx.evidenceEvent.create({ data: { caseId, actorId, action, payload } });
  const actor = await tx.user.findUnique({ where: { id: actorId }, select: { id: true } });
  await createAdminAuditLog(tx, { adminId: actor?.id ?? null, action: 'manage_evidence', targetType: 'evidence_case', targetId: caseId, metadata: { operation: action, ...payload } });
}

// Recheck the exact report, direction and originating thread under the pair
// lock before lifting. A personal block or a different case never qualifies.
async function restrictionForCase(tx: Prisma.TransactionClient, item: {
  sourceType: string; sourceId: string; participantIds: string[]; conversationIds: string[];
}) {
  if (item.sourceType !== 'UserReport' || item.conversationIds.length !== 1 || item.participantIds.length !== 2) return null;
  const [a,b] = item.participantIds;
  const [conversationId] = item.conversationIds;
  const decisions = await tx.userReport.findMany({
    where: { OR: [{ reporterId: a, targetUserId: b }, { reporterId: b, targetUserId: a }],
      resolution: { in: ['restrict','close_conversation'] }, resolvedAt: { not: null } },
    select: { id: true, reporterId: true, targetUserId: true, conversationId: true }, take: 2,
  });
  const decision = decisions[0];
  if (decisions.length !== 1 || decision.id !== item.sourceId || decision.conversationId !== conversationId ||
      decision.reporterId !== a || decision.targetUserId !== b) return null;
  const [blocks, conversation, openReports] = await Promise.all([
    tx.userBlock.findMany({ where: { reason: 'admin_moderation', OR: [
      { blockerId: a, blockedId: b }, { blockerId: b, blockedId: a },
    ] }, select: { id: true, blockerId: true, blockedId: true, conversationId: true } }),
    tx.conversation.findUnique({ where: { id: conversationId }, select: {
      id: true, status: true, buyer: { select: { deletedAt: true, closedBy: true, archiveUntil: true } },
      seller: { select: { deletedAt: true, closedBy: true, archiveUntil: true } },
    } }),
    tx.userReport.count({ where: { conversationId, status: 'open' } }),
  ]);
  const exactBlock = blocks.find(block => block.blockerId === a && block.blockedId === b && block.conversationId === conversationId);
  // A pairwide or different-thread admin block is independent and must stay.
  if (blocks.some(block => block.id !== exactBlock?.id) || !conversation || openReports > 0) return null;
  const accountsAvailable = [conversation.buyer, conversation.seller].every(user =>
    !user.deletedAt && !user.closedBy && (!user.archiveUntil || user.archiveUntil <= new Date()));
  if (!accountsAvailable || (!exactBlock && conversation.status !== 'closed')) return null;
  return { id: exactBlock?.id, conversationId };
}

export async function readCaseEvidence(sourceType: EvidenceSource, sourceId: string, actorId: string, request: Request) {
  if (!evidenceEnabled()) return Response.json({ error: 'database_evidence_required' }, { status: 503, headers: noStoreHeaders });
  const evidenceCase = await prisma.evidenceCase.findUnique({ where: { sourceType_sourceId: { sourceType, sourceId } } });
  if (!evidenceCase) return Response.json({ error: 'evidence_not_found' }, { status: 404, headers: noStoreHeaders });
  if (evidenceCase.status === 'disposed' || evidenceCase.status === 'disposing') {
    return Response.json({ evidenceCase: { status: evidenceCase.status, snapshot: {} }, assets: [], events: [],
      page: 1, hasMore: false }, { headers: noStoreHeaders });
  }
  if (evidenceCase.captureStatus !== 'complete') scheduleEvidenceCopy(sourceType, sourceId);
  const scoped = await scopeEvidence(prisma, evidenceCase);
  if (!scoped) return Response.json({ error: 'evidence_integrity_failed' }, { status: 409, headers: noStoreHeaders });
  const { snapshot, owner } = scoped;
  const url = new URL(request.url);
  const assetId = url.searchParams.get('asset');
  if (assetId) {
    if (sourceType !== 'Report') return Response.json({ error: 'asset_unavailable' }, { status: 404, headers: noStoreHeaders });
    const asset = await prisma.evidenceAsset.findFirst({ where: { id: assetId, caseId: owner.id, status: 'stored' } });
    if (!asset || ['disposed', 'disposing'].includes(evidenceCase.status)) return Response.json({ error: 'asset_unavailable' }, { status: 404, headers: noStoreHeaders });
    await caseEvent(prisma, evidenceCase.id, actorId, 'asset.viewed', { assetId });
    const data = await readEvidenceObject(asset.objectKey);
    if (evidenceHash(data) !== asset.sha256) return Response.json({ error: 'evidence_integrity_failed' }, { status: 409, headers: noStoreHeaders });
    return new Response(new Uint8Array(data), { headers: { ...noStoreHeaders, 'Content-Type': asset.mediaType ?? 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" } });
  }
  const page = Math.max(1, Math.min(100_000, Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1));
  const messages = snapshot.messages ?? [];
  const [assets, history, disposalBlocked, restriction] = await Promise.all([
    sourceType === 'Report' ? prisma.evidenceAsset.findMany({ where: { caseId: owner.id },
      orderBy: [{ createdAt: 'asc' },{ id: 'asc' }], select: { id: true, status: true, mediaType: true } }) : [],
    caseHistory(prisma, evidenceCase, page), disposalReason(prisma, evidenceCase), restrictionForCase(prisma, evidenceCase),
  ]);
  await caseEvent(prisma, evidenceCase.id, actorId, 'case.viewed', { page });
  return Response.json({ disposalBlocked, canLiftRestriction: !!restriction, evidenceCase: {
    status: evidenceCase.status, captureStatus: owner.captureStatus, retainUntil: evidenceCase.retainUntil,
    legalHold: evidenceCase.legalHold, closedAt: evidenceCase.closedAt,
    snapshot: { ...snapshot, messages: messages.slice((page-1)*50,page*50) },
  }, assets, events: history.events.slice(0,50), decisions: history.decisions, page,
    hasMore: messages.length > page * 50 || history.events.length > 50 }, { headers: noStoreHeaders });
}

export async function actOnCaseEvidence(sourceType: EvidenceSource, sourceId: string, session: AuthSession, payload: unknown) {
  if (!payload || typeof payload !== 'object' || !('action' in payload) || typeof payload.action !== 'string' || !evidenceActions.has(payload.action)) return null;
  if (!evidenceEnabled()) return Response.json({ error: 'database_evidence_required' }, { status: 503 });
  const action = payload.action;
  if (action === 'evidence_related') {
    const parsed = relatedSchema.safeParse(payload);
    if (sourceType !== 'UserReport' || !parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400, headers: noStoreHeaders });
    const { ids } = parsed.data;
    const data = await prisma.$transaction(async tx => {
      await assertStaffMutationAccess(tx, session, 'moderator');
      const item = await tx.evidenceCase.findUnique({ where: { sourceType_sourceId: { sourceType,sourceId } } });
      if (!item || !(await scopeEvidence(tx,item))) return null;
      // Older dashboards may still request annexes. Never enumerate other chats.
      if (ids?.length || item.conversationIds.length !== 1) return null;
      return { threads: [], hasMore: false };
    }, { isolationLevel: 'RepeatableRead' });
    return Response.json(data ?? { error: 'related_unavailable' }, { status: data ? 200 : 409, headers: noStoreHeaders });
  }
  if (action !== 'evidence_retry' && !(await hasVerifiedAdminAccess(session))) {
    return Response.json({ error: action === 'evidence_print' ? 'admin_required' : 'owner_required' }, { status: 403, headers: noStoreHeaders });
  }
  if (action === 'evidence_print' || action === 'evidence_download') {
    const download = action === 'evidence_download';
    const parsed = printSchema.safeParse(payload);
    if (!parsed.success) return Response.json({ error: 'invalid_print_request' }, { status: 400, headers: noStoreHeaders });
    const { authority, reference, purpose, sections } = parsed.data;
    const request = { authority, reference, purpose, sections, ...(parsed.data.relatedIds?.length && { relatedIds: parsed.data.relatedIds }) };
    // One consistent cut across all pages. Never fetch media under a DB lock.
    const result = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "EvidenceCase" WHERE "sourceType" = ${sourceType} AND "sourceId" = ${sourceId} FOR SHARE`;
      await assertStaffMutationAccess(tx, session, 'admin');
      const data = await loadEvidencePrint(tx, sourceType, sourceId, request, download);
      if (!data.error) await caseEvent(tx, data.caseId, session.user.id, download ? 'case.download_prepared' : 'case.print_prepared', request);
      return data;
    }, { isolationLevel: 'RepeatableRead' });
    if (result.error) return Response.json({ error: result.error }, {
      status: result.error.endsWith('_not_found') ? 404 : 409, headers: noStoreHeaders,
    });
    if (download) return downloadEvidence(result.json, result.assets);
    return new Response(result.json, { headers: { ...noStoreHeaders, 'Content-Type': 'application/json; charset=utf-8' } });
  }
  const reason = 'reason' in payload && typeof payload.reason === 'string' ? payload.reason.trim().slice(0, 500) : '';
  const days = action === 'evidence_extend' && 'days' in payload ? Number(payload.days) : 0;
  // Owner and appointed admin choose whether disposal also lifts the admin
  // restriction between the two accounts; keeping it is the safe default.
  const liftRestriction = action === 'evidence_dispose' && 'liftRestriction' in payload && payload.liftRestriction === true;
  if (action !== 'evidence_retry' && reason.length < 5) return Response.json({ error: 'reason_required' }, { status: 400 });
  if (action === 'evidence_extend' && days !== retentionDays) return Response.json({ error: 'invalid_retention_days' }, { status: 400 });
  if (action === 'evidence_dispose' && (!('confirmation' in payload) || payload.confirmation !== 'إتلاف الأدلة')) return Response.json({ error: 'confirmation_required' }, { status: 400 });
  const result = await prisma.$transaction(async tx => {
    await lockCaseEntities(tx, sourceType, sourceId);
    await lockEvidenceWrites(tx);
    await tx.$queryRaw`SELECT id FROM "EvidenceCase" WHERE "sourceType" = ${sourceType} AND "sourceId" = ${sourceId} FOR UPDATE`;
    const current = await tx.evidenceCase.findUnique({ where: { sourceType_sourceId: { sourceType, sourceId } } });
    if (!current) return { error: 'evidence_not_found', status: 404 };
    if (current.status === 'disposed') return { error: 'evidence_disposed', status: 409 };
    if (current.status === 'disposing' && action !== 'evidence_dispose') return { error: 'evidence_disposal_in_progress', status: 409 };
    await assertStaffMutationAccess(tx, session, action === 'evidence_retry' ? 'moderator' : 'admin');
    if (action === 'evidence_dispose') {
      const message = await disposalReason(tx, current);
      if (message) return { error: 'evidence_retention_protected', message, status: 409 };
      const assets = await tx.evidenceAsset.findMany({ where: { caseId: current.id } });
      for (const asset of assets) await enqueueEvidenceObjectCleanup(tx, asset);
      await caseEvent(tx, current.id, session.user.id, isPlatformOwner(session) ? 'case.owner_disposal_authorized' : 'case.admin_disposal_authorized', {
        reason, previousStatus: current.status, previousCaptureStatus: current.captureStatus,
        legalHold: current.legalHold, retainUntil: current.retainUntil?.toISOString() ?? null,
      });
      await tx.evidenceCase.update({ where: { id: current.id }, data: { status: 'disposing' } });
    } else if (action === 'evidence_extend') {
      const base = Math.max(Date.now(), current.retainUntil?.getTime() ?? 0);
      await tx.evidenceCase.update({ where: { id: current.id }, data: { retainUntil: retentionDeadline(new Date(base)) } });
    } else if (action === 'evidence_hold' || action === 'evidence_release') {
      await tx.evidenceCase.update({ where: { id: current.id }, data: { legalHold: action === 'evidence_hold' } });
    }
    await caseEvent(tx, current.id, session.user.id, action, { reason, days });
    return { caseId: current.id, participantIds: current.participantIds };
  });
  if ('error' in result) return Response.json({ error: result.error, message: result.message }, { status: result.status, headers: noStoreHeaders });
  if (action === 'evidence_retry') await copyEvidenceAssets(sourceType, sourceId);
  if (action === 'evidence_dispose') {
    const assets = await prisma.evidenceAsset.findMany({ where: { caseId: result.caseId } });
    try { for (const asset of assets) await deleteEvidenceObject(asset.objectKey); }
    catch { return Response.json({ error: 'evidence_disposal_incomplete' }, { status: 503, headers: noStoreHeaders }); }
    await prisma.$transaction(async tx => {
      if (liftRestriction && sourceType === 'UserReport' && result.participantIds.length === 2) {
        const pair = JSON.stringify([...result.participantIds].sort());
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(771207, hashtext(${pair}))`;
      }
      await lockCaseEntities(tx, sourceType, sourceId);
      await lockEvidenceWrites(tx);
      await assertStaffMutationAccess(tx, session, 'admin');
      const current = await tx.evidenceCase.findUniqueOrThrow({ where: { id: result.caseId } });
      if (current.status === 'disposed') return;
      if (current.status !== 'disposing') throw new Error('evidence_disposal_state_changed');
      await tx.evidenceAsset.deleteMany({ where: { caseId: current.id } });
      await tx.evidenceEvent.deleteMany({ where: { caseId: current.id } });
      await tx.evidenceCase.update({ where: { id: current.id }, data: { snapshot: {}, snapshotHash: '', participantIds: [], conversationIds: [], listingId: null, status: 'disposed', captureStatus: 'disposed', disposedAt: new Date() } });
      const restriction = liftRestriction && await restrictionForCase(tx, current);
      let liftedRestriction = false;
      let reopenedConversation = false;
      if (restriction) {
        liftedRestriction = restriction.id
          ? (await tx.userBlock.deleteMany({ where: { id: restriction.id, reason: 'admin_moderation', conversationId: restriction.conversationId } })).count === 1
          : true;
        if (liftedRestriction) reopenedConversation = (await tx.conversation.updateMany({
          where: { id: restriction.conversationId, status: 'closed', buyer: { deletedAt: null, closedBy: null }, seller: { deletedAt: null, closedBy: null } },
          data: { status: 'open' },
        })).count === 1;
      }
      await caseEvent(tx, current.id, session.user.id, 'case.disposed', { reason, liftRestriction,
        liftedRestriction, reopenedConversation });
    });
  }
  return Response.json({ status: 'completed' }, { headers: noStoreHeaders });
}
