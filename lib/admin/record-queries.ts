import type { Prisma } from '@prisma/client';
import type { CommissionRecord, ReportRecord, UserReportRecord } from '@/agent/marketplace/types';
import { period, type CommissionFilters, type ReportFilters } from './record-filters';
import { conversationReportReasons, userReportKind } from './report-kind';

// Prisma maps contains to ILIKE. Treat literal wildcards in IDs and titles as text.
export function containsText(text: string) {
  return { contains: text.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' as const };
}

function withinRange(date: string, range: ReturnType<typeof period>) {
  return (!range?.gte || Date.parse(date) >= range.gte.getTime()) &&
    (!range?.lte || Date.parse(date) <= range.lte.getTime());
}

function matches(text: string | undefined, ...fields: (string | undefined)[]) {
  return !text || fields.some(field => field?.toLowerCase().includes(text.toLowerCase()));
}

export function commissionWhere(f: CommissionFilters): Prisma.CommissionWhereInput {
  const search = f.query && containsText(f.query);
  return {
    ...(f.status && { status: f.status }),
    ...(f.sellerId && { sellerId: f.sellerId }),
    ...(f.sellers && { seller: { is: { AND: f.sellers } } }),
    ...(f.listingId && { listingId: f.listingId }),
    ...(period(f) && { createdAt: period(f) }),
    ...((f.min != null || f.max != null) && { commissionAmount: { gte: f.min, lte: f.max } }),
    ...(search && { OR: [{ id: search }, { listingId: search }, { sellerId: search }, { listing: { title: search } }] }),
  };
}

export function commissionOrder(sort: CommissionFilters['sort']): Prisma.CommissionOrderByWithRelationInput[] {
  const first: Prisma.CommissionOrderByWithRelationInput = sort === 'updated' ? { updatedAt: 'desc' }
    : sort === 'highest' || sort === 'lowest'
      ? { commissionAmount: { sort: sort === 'highest' ? 'desc' : 'asc', nulls: 'last' } }
      : { createdAt: sort === 'oldest' ? 'asc' : 'desc' };
  return [first, { id: 'desc' }];
}

export function filterCommissions<T extends CommissionRecord & { listing: { title?: string } | null }>(rows: T[], f: CommissionFilters) {
  // The file store has no authoritative account/phone index.
  if (f.sellers?.length) return [];
  const range = period(f);
  return rows.filter(row =>
    (!f.status || row.status === f.status) && (!f.sellerId || row.sellerId === f.sellerId) &&
    (!f.listingId || row.listingId === f.listingId) && withinRange(row.createdAt, range) &&
    matches(f.query, row.id, row.listingId, row.sellerId, row.listing?.title) &&
    (f.min == null || (row.commissionAmount != null && row.commissionAmount >= f.min)) &&
    (f.max == null || (row.commissionAmount != null && row.commissionAmount <= f.max)),
  ).sort((a, b) => {
    const tie = b.id.localeCompare(a.id);
    if (f.sort === 'highest' || f.sort === 'lowest') {
      const x = a.commissionAmount, y = b.commissionAmount;
      if (x == null || y == null) return x === y ? tie : x == null ? 1 : -1;
      return (f.sort === 'highest' ? y - x : x - y) || tie;
    }
    return compareTime(a, b, f.sort);
  });
}

type Timed = { id: string; createdAt: string; updatedAt?: string };
function compareTime(a: Timed, b: Timed, sort: string) {
  const time = (row: Timed) => Date.parse(sort === 'updated' && row.updatedAt ? row.updatedAt : row.createdAt);
  return (sort === 'oldest' ? time(a) - time(b) : time(b) - time(a)) || b.id.localeCompare(a.id);
}

export function reportWhere(f: ReportFilters) {
  const common = {
    ...(f.status && { status: f.status }),
    ...(f.reason && { reason: containsText(f.reason) }),
    ...(f.reporterId && { reporterId: f.reporterId }),
    ...(f.reporter && { reporter: { is: f.reporter } }),
    ...(period(f) && { createdAt: period(f) }),
  };
  const search = f.query && containsText(f.query);
  const base = search ? [{ id: search }, { reporterId: search }, { reason: search }, { details: search }] : [];
  const reports: Prisma.ReportWhereInput = f.type && f.type !== 'Report' ? { id: { in: [] } } : {
    ...common,
    ...((f.targetUserId || f.target) && { listing: {
      ...(f.targetUserId && { sellerId: f.targetUserId }),
      ...(f.target && { seller: { is: f.target } }),
    } }),
    ...(f.participant && { AND: { OR: [
      { reporter: { is: f.participant } }, { listing: { seller: { is: f.participant } } },
    ] } }),
    ...(f.listingId && { listingId: f.listingId }),
    ...(search && { OR: [...base, { listingId: search }, { listing: { title: search } }] }),
  };
  const fromConversation: Prisma.UserReportWhereInput = {
    OR: [{ conversationId: { not: null } }, { reason: { in: conversationReportReasons } }],
  };
  const userReports: Prisma.UserReportWhereInput = f.type === 'Report' ? { id: { in: [] } } : {
    ...common,
    AND: [
      ...(f.type === 'Conversation' ? [fromConversation] : []),
      ...(f.participant ? [{ OR: [
        { reporter: { is: f.participant } }, { targetUser: { is: f.participant } },
      ] }] : []),
    ],
    ...(f.type === 'Profile' && { NOT: fromConversation }),
    ...(f.targetUserId && { targetUserId: f.targetUserId }),
    ...(f.target && { targetUser: { is: f.target } }),
    ...(f.listingId && { conversation: { listingId: f.listingId } }),
    ...(search && { OR: [...base, { targetUserId: search }, { conversationId: search },
      { conversation: { listingId: search } }] }),
  };
  return { reports, userReports };
}

type MemoryReport = (ReportRecord & { listing: { title?: string; sellerId: string } | null })
  | (UserReportRecord & { conversation: { listingId: string } | null });

export function filterReports<T extends MemoryReport>(rows: T[], f: ReportFilters) {
  if (f.participant || f.reporter || f.target) return [];
  const range = period(f);
  const filtered = rows.filter(row => {
    const listing = 'listing' in row;
    const target = listing ? row.listing?.sellerId : row.targetUserId;
    const listingId = listing ? row.listingId : row.conversation?.listingId;
    const kind = listing ? 'Report' : userReportKind(row);
    return (!f.type || f.type === kind || (!listing && f.type === 'UserReport')) &&
      (!f.targetUserId || target === f.targetUserId) && (!f.listingId || listingId === f.listingId) &&
      (!f.status || row.status === f.status) && (!f.reporterId || row.reporterId === f.reporterId) &&
      withinRange(row.createdAt, range) && matches(f.reason, row.reason) &&
      matches(f.query, row.id, row.reason, row.details, row.reporterId, listingId,
        ...(listing ? [row.listing?.title] : [row.targetUserId, row.conversationId]));
  });
  const sort = f.sort;
  return sort ? filtered.sort((a, b) => compareTime(a, b, sort)) : filtered;
}
