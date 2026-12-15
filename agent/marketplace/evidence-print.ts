import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { sectionKeys, type PrintRequest } from '@/lib/admin/evidence-print';
import { userReportKind } from '@/lib/admin/report-kind';
import type { EvidenceSource } from './evidence';
import { scopeEvidence, caseHistory, relatedConversations } from './evidence-scope';

const officialText = z.string().trim().min(2).max(120).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const relatedIds = z.array(z.string().trim().min(1).max(128)).max(20)
  .refine(ids => new Set(ids).size === ids.length);
export const relatedSchema = z.strictObject({ action: z.literal('evidence_related'),
  page: z.number().int().min(1).max(10000).optional(), ids: relatedIds.optional() });
export const printSchema = z.strictObject({
  action: z.enum(['evidence_print','evidence_download']),
  reference: officialText, authority: officialText, purpose: officialText,
  sections: z.array(z.enum(sectionKeys)).max(sectionKeys.length)
    .refine(keys => new Set(keys).size === keys.length),
  relatedIds: relatedIds.optional(),
}).refine(r => !r.relatedIds?.length || (r.action === 'evidence_print' && r.sections.includes('messages')));

export async function loadEvidencePrint(
  tx: Prisma.TransactionClient, sourceType: EvidenceSource, sourceId: string, request: PrintRequest, download = false,
) {
  const item = await tx.evidenceCase.findUnique({ where: { sourceType_sourceId: { sourceType, sourceId } } });
  if (!item) return { error: 'evidence_not_found' } as const;
  if (!['open','closed'].includes(item.status)) return { error: 'evidence_unavailable' } as const;
  const selected = new Set(download ? sectionKeys : request.sections);
  const scoped = await scopeEvidence(tx, item, selected.has('participants'));
  if (!scoped) return { error: 'evidence_integrity_failed' } as const;
  const { snapshot, owner } = scoped;
  const listing = sourceType === 'Report';
  const select = { id: true, status: true, reason: true, details: true, createdAt: true, updatedAt: true };
  const report = listing ? await tx.report.findUnique({ where: { id: sourceId }, select })
    : await tx.userReport.findUnique({ where: { id: sourceId }, select: { ...select, resolution: true, resolvedAt: true, conversationId: true } });
  if (!report) return { error: 'report_not_found' } as const;
  const history = selected.has('history') ? await caseHistory(tx, item) : undefined;
  const opened = await tx.evidenceEvent.findFirst({ where: { caseId: item.id, action: 'case.opened' }, select: { payload: true } });
  const legacy = (opened?.payload as Prisma.JsonObject)?.legacy === true;
  const assets = listing && selected.has('media') ? await tx.evidenceAsset.findMany({
    where: { caseId: owner.id }, orderBy: [{ createdAt:'asc' },{ id:'asc' }],
    select: { id: true, objectKey: true, mediaType: true, byteLength: true, sha256: true, status: true, createdAt: true },
  }) : [];
  if (listing && selected.has('media') && (owner.captureStatus !== 'complete' || assets.some(a => a.status !== 'stored' || !a.sha256)))
    return { error: 'evidence_media_incomplete' } as const;
  const annexes = request.relatedIds?.length
    ? await relatedConversations(tx, item, request.relatedIds, 1, selected.has('participants')) : [];
  if (!annexes || annexes.some(t => !t.messages?.length)) return { error: 'related_unavailable' } as const;
  const statements = listing && snapshot.listing ? await tx.$queryRaw<Array<{reason:string; details:string|null;createdAt:Date;status:string}>>`
    SELECT r.reason, r.details, r."createdAt", r.status FROM "EvidenceCase" e
    JOIN "Report" r ON e."sourceId"=r.id WHERE e."sourceType"='Report' AND e."listingId"=${item.listingId}
      AND e.status IN ('open','closed') AND e.id <> ${item.id}
      AND (e.id=${owner.id} OR e.snapshot->>'sharedCaseId'=${owner.id})
    ORDER BY r."createdAt",r.id` : [];
  const packet = {
    request: { authority: request.authority, reference: request.reference, purpose: request.purpose, sections: [...selected] },
    preparedAt: new Date().toISOString(), caseId: sourceId, legacy,
    kind: listing ? 'بلاغ إعلان' : userReportKind(report) === 'Conversation' ? 'بلاغ محادثة' : 'بلاغ حساب',
    capturedAt: snapshot.capturedAt,
    ...(download && { snapshotHash: item.snapshotHash, contentSnapshotHash: owner.snapshotHash }),
    caseInfo: { status: item.status, captureStatus: owner.captureStatus, createdAt: item.createdAt,
      closedAt: item.closedAt, retainUntil: item.retainUntil, legalHold: item.legalHold },
    original: snapshot.report, report: { ...report, conversationId: undefined },
    ...(statements.length && { statements }),
    participants: snapshot.participants, listingId: item.listingId ?? undefined,
    ...(selected.has('listing') && { listing: snapshot.listing }),
    ...(selected.has('messages') && { messages: snapshot.messages }),
    ...(annexes.length && { annexes: annexes.map(({listingId,messages})=>({listingId,messages})) }),
    ...(assets.length && { assets: assets.map(({id,mediaType,status,sha256,byteLength,createdAt}) =>
      ({ id, mediaType, status, createdAt, ...(download && { sha256, byteLength }) })) }),
    ...history,
  };
  return { json: JSON.stringify(packet), caseId: item.id, assets } as const;
}
