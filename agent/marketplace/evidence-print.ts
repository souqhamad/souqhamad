import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { sectionKeys, type PrintRequest, type PrintSection } from '@/lib/admin/evidence-print';
import { userReportKind } from '@/lib/admin/report-kind';
import { isEvidenceCredential } from '@/lib/security/evidence-redaction';
import type { EvidenceSource } from './evidence';

const officialText = z.string().trim().min(2).max(120).regex(/^[^\p{Cc}\p{Cf}]+$/u);
export const printSchema = z.strictObject({
  action: z.literal('evidence_print'),
  reference: officialText,
  authority: officialText,
  purpose: officialText,
  sections: z.array(z.enum(sectionKeys)).max(sectionKeys.length)
    .refine(keys => new Set(keys).size === keys.length),
});

// Keep credentials, signed links, binary data and operational storage details
// out of the print document. Media bytes come only from the checked asset API.
const privateFields = new Set([
  'sessionVersion', 'picture', 'originalUrl', 'displayUrl', 'thumbnailUrl',
  'sourceUrl', 'objectKey', 'sourceKey', 'leaseToken', 'searchText', 'idempotencyKey',
]);
const contactFields = new Set(['phoneNumber', 'email', 'phoneVerifiedAt', 'phoneVerified', 'phoneUpdatedAt']);
const identityFields = new Set(['senderId', 'buyerId', 'sellerId', 'reporterId', 'targetUserId', 'userId', 'actorId']);
const caseActions = new Set([
  'case.opened', 'case.viewed', 'notification.viewed', 'evidence_retry',
  'evidence_hold', 'evidence_release', 'evidence_extend', 'case.owner_disposal_authorized',
]);

const eventSection: Record<string, PrintSection> = {
  User: 'participants', Listing: 'listing', ListingImage: 'media', asset: 'media',
  Conversation: 'messages', ConversationMessage: 'messages', Commission: 'commissions',
};

// An event can contain a complete before/after copy of a record. Selecting
// history alone must not restore the sections the administrator left out.
function eventData(action: string, payload: Prisma.JsonValue, selected: Set<PrintSection>) {
  const entity = action.split('.')[0];
  if (Object.hasOwn(eventSection, entity)) {
    if (!selected.has(eventSection[entity])) return null;
  } else if (entity === 'Report' || entity === 'UserReport') {
    if (!selected.has('participants')) return null;
  } else if (!caseActions.has(action)) return null;
  return payload;
}

export async function loadEvidencePrint(
  tx: Prisma.TransactionClient, sourceType: EvidenceSource, sourceId: string, request: PrintRequest,
) {
  const evidence = await tx.evidenceCase.findUnique({
    where: { sourceType_sourceId: { sourceType, sourceId } },
  });
  if (!evidence) return { error: 'evidence_not_found' } as const;
  if (!['open', 'closed'].includes(evidence.status)) return { error: 'evidence_unavailable' } as const;
  const [integrity] = await tx.$queryRaw<Array<{ valid: boolean }>>`
    SELECT encode(sha256(convert_to(snapshot::text,'UTF8')),'hex') = "snapshotHash" AS valid
    FROM "EvidenceCase" WHERE id = ${evidence.id}`;
  if (!integrity?.valid) return { error: 'evidence_integrity_failed' } as const;

  const selected = new Set(request.sections);
  const listing = sourceType === 'Report';
  const report = listing
    ? await tx.report.findUnique({ where: { id: sourceId } })
    : await tx.userReport.findUnique({ where: { id: sourceId } });
  if (!report) return { error: 'report_not_found' } as const;
  const snapshot = evidence.snapshot as Prisma.JsonObject;
  const caseId = evidence.id;
  const history = selected.has('history');
  const events = await tx.evidenceEvent.findMany({
    where: { caseId, ...(!history && { action: 'case.opened' }) },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const legacy = events.some(e => e.action === 'case.opened' && (e.payload as Prisma.JsonObject)?.legacy === true);
  const decisions = history ? await tx.adminAuditLog.findMany({
    where: { targetId: sourceId, targetType: listing ? 'report' : 'user_report' },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, action: true, adminId: true, createdAt: true, metadata: selected.has('participants') },
  }) : undefined;
  const assets = selected.has('media') ? await tx.evidenceAsset.findMany({
    where: { caseId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, status: true, sha256: true, byteLength: true, mediaType: true, createdAt: true },
  }) : undefined;
  if (assets && (evidence.captureStatus !== 'complete' || assets.some(a => a.status !== 'stored' || !a.sha256)))
    return { error: 'evidence_media_incomplete' } as const;

  const packet = {
    request, preparedAt: new Date().toISOString(), caseId, legacy,
    kind: listing ? 'بلاغ إعلان' : userReportKind(report) === 'Conversation' ? 'بلاغ محادثة' : 'بلاغ حساب',
    capturedAt: snapshot.capturedAt ?? null, snapshotHash: evidence.snapshotHash,
    caseInfo: { status: evidence.status, captureStatus: evidence.captureStatus,
      createdAt: evidence.createdAt, closedAt: evidence.closedAt, retainUntil: evidence.retainUntil,
      legalHold: evidence.legalHold },
    original: snapshot.report ?? {}, report,
    ...(selected.has('participants') && { participants: snapshot.participants ?? [] }),
    ...(selected.has('listing') && { listing: snapshot.listing ?? null }),
    ...(selected.has('messages') && { conversations: snapshot.conversations ?? [], messages: snapshot.messages ?? [] }),
    ...(selected.has('commissions') && { commissions: snapshot.commissions ?? [] }),
    ...(assets && { assets, images: snapshot.images ?? [] }),
    ...(history && { decisions, events: events.map(({ id, action, actorId, createdAt, payload }) => ({
      id, action, actorId, createdAt, payload: eventData(action, payload, selected),
    })) }),
  };
  // This also covers contact_share.metadata.phoneNumber, including historical
  // copies in message edits. Preserve authorship without revealing account IDs.
  const includeParties = selected.has('participants');
  const json = JSON.stringify(packet, (key, value) => {
    if (isEvidenceCredential(key) || privateFields.has(key)) return undefined;
    if (!includeParties) {
      if (contactFields.has(key)) return undefined;
      if (identityFields.has(key) && typeof value === 'string' && evidence.participantIds.includes(value))
        return value === report.reporterId ? 'المبلّغ' : 'المبلّغ عنه';
    }
    return value;
  });
  return { json, caseId } as const;
}
