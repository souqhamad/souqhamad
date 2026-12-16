import type { EvidenceCase, Prisma } from '@prisma/client';
import { retentionCutoff, retentionDeadline } from '@/lib/platform/retention';

type Case = Pick<EvidenceCase, 'id' | 'status' | 'legalHold' | 'captureStatus' | 'closedAt' | 'retainUntil' | 'listingId' | 'conversationIds' | 'participantIds'>;
const formatDeadline = (date: Date) => date.toLocaleString('ar-SA', { timeZone: 'Asia/Riyadh' });

export function reportDeletionReason(report: {status: string; updatedAt: Date}, evidence: Pick<Case, 'status' | 'legalHold' | 'retainUntil'> | null, now = new Date()) {
  if (report.status === 'open') return 'أغلق البلاغ أولًا.';
  if (evidence && evidence.status !== 'disposed') {
    if (evidence.legalHold) return 'الإتلاف معلّق بقرار إداري.';
    if (evidence.status === 'disposing') return 'يجب استكمال إتلاف الأدلة أولًا.';
    if (evidence.retainUntil && evidence.retainUntil > now) return 'الأدلة محفوظة حتى ' + formatDeadline(evidence.retainUntil) + ' ثم تراجع الإدارة إتلافها.';
    return 'الأدلة محفوظة. يلزم أن تراجع الإدارة شروط الإتلاف وتكمله قبل حذف البلاغ.';
  }
  return report.updatedAt > retentionCutoff(now) ? 'يمكن مراجعة حذف البلاغ بعد ' + formatDeadline(retentionDeadline(report.updatedAt)) : null;
}

export async function disposalReason(tx: Prisma.TransactionClient, current: Case, now = new Date()) {
  if (current.status === 'disposed') return 'أُتلفت الأدلة.';
  if (current.legalHold) return 'الإتلاف معلّق بقرار إداري.';
  if (current.status === 'disposing') return null; // Retry a previously authorized transfer.
  if (current.status !== 'closed' || !current.closedAt || !current.retainUntil) return 'يجب إغلاق القضية أولًا.';
  const deadline = new Date(Math.max(current.retainUntil.getTime(), retentionDeadline(current.closedAt).getTime()));
  if (deadline > now) return 'الأدلة محفوظة حتى ' + formatDeadline(deadline);
  if (current.captureStatus !== 'complete' || await tx.evidenceAsset.count({ where: { caseId: current.id, status: { not: 'stored' } } })) return 'لم يكتمل حفظ الأدلة.';
  if (current.listingId && await tx.commission.count({ where: { listingId: current.listingId, status: { notIn: ['paid', 'waived'] } } })) return 'توجد رسوم مرتبطة لم تُسوَّ بعد.';
  if (current.listingId && await tx.evidenceCase.count({ where: {
    sourceType: 'Report', listingId: current.listingId, status: { not: 'disposed' },
    snapshot: { path: ['sharedCaseId'], equals: current.id },
  } })) return 'هذه النسخة مشتركة. راجع إتلاف أدلة البلاغات المرتبطة بها أولًا.';
  const linked: Prisma.EvidenceCaseWhereInput[] = [];
  // A chat shares a listing reference with its siblings, not their evidence.
  if (current.listingId) linked.push({ listingId: current.listingId,
    ...(current.conversationIds.length && { sourceType: 'Report' }) });
  if (current.conversationIds.length) linked.push({ conversationIds: { hasSome: current.conversationIds } });
  if (!linked.length && current.participantIds.length) linked.push({ participantIds: { hasEvery: current.participantIds } });
  if (linked.length && await tx.evidenceCase.count({ where: {
    id: { not: current.id }, status: { not: 'disposed' }, OR: linked,
    AND: [{ OR: [{ status: 'open' }, { legalHold: true }] }],
  } })) return 'توجد قضية مرتبطة مفتوحة أو معلّقة.';
  return null;
}
