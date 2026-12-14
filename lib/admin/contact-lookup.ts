import type { Prisma } from '@prisma/client';
import { noStoreHeaders } from '@/lib/api/no-store';
import { phoneDigest, phoneGateEnabled } from '@/lib/auth/phone-verification';
import { prisma } from '@/lib/db/prisma';

export function invalidContactSearch() {
  return Response.json({ error: 'invalid_contact_search' }, { status: 400, headers: noStoreHeaders });
}

// Only the account that currently holds the number can match a live record.
export function contactWhere(phone: string) {
  return phoneGateEnabled()
    ? { verifiedPhoneHash: phoneDigest('destination', phone) }
    : { phoneNumber: phone };
}

// An unlink receipt is bound to that particular verification, never to the
// account's next phone or to the next account to acquire the released number.
export async function auditContactWhere(
  phone: string,
  { targetType, subtype }: { targetType?: string; subtype: string },
): Promise<Prisma.AdminAuditLogWhereInput> {
  const accountOnly = Boolean(subtype) || targetType === 'user';
  const [users, proofs] = await Promise.all([
    subtype === 'unlink' ? [] : prisma.user.findMany({ where: contactWhere(phone), select: { id: true } }),
    phoneGateEnabled() && (!subtype || subtype === 'unlink') && (!targetType || targetType === 'user')
      ? prisma.phoneVerification.findMany({
          where: { unlinkPhoneHash: phoneDigest('admin-unlink', phone), retireAt: { gt: new Date() } },
          select: { userId: true, verifiedAt: true },
        }) : [],
  ]);
  const matches: Prisma.AdminAuditLogWhereInput[] = proofs.map(proof => ({
    targetType: 'user', targetId: proof.userId, action: 'update_user',
    AND: [
      { metadata: { path: ['operation'], equals: 'unlink_phone' } },
      { metadata: { path: ['verifiedAt'], equals: proof.verifiedAt.toISOString() } },
    ],
  }));
  const ids = users.map(user => user.id);
  if (ids.length && (!targetType || targetType === 'user')) {
    matches.push({
      targetType: 'user', targetId: { in: ids },
      NOT: { action: 'update_user', metadata: { path: ['operation'], equals: 'unlink_phone' } },
    });
  }
  if (ids.length && !accountOnly) {
    // Receipts can outlive the corresponding marketplace entity.
    for (const id of ids) {
      for (const key of ['sellerId', 'reporterId', 'targetUserId']) {
        matches.push({ metadata: { path: [key], equals: id } });
      }
    }
    const include = (type: string) => !targetType || targetType === type;
    const [listings, fees, reports, conversations, cases] = await Promise.all([
      include('listing') ? prisma.listing.findMany({ where: { sellerId: { in: ids } }, select: { id: true } }) : [],
      include('commission') ? prisma.commission.findMany({ where: { sellerId: { in: ids } }, select: { id: true } }) : [],
      include('report') ? prisma.report.findMany({
        where: { OR: [{ reporterId: { in: ids } }, { listing: { sellerId: { in: ids } } }] }, select: { id: true },
      }) : [],
      include('user_report') ? prisma.userReport.findMany({
        where: { OR: [{ reporterId: { in: ids } }, { targetUserId: { in: ids } }] }, select: { id: true },
      }) : [],
      include('evidence_case') ? prisma.evidenceCase.findMany({
        where: { participantIds: { hasSome: ids } }, select: { id: true },
      }) : [],
    ]);
    for (const [targetType, rows] of [
      ['listing', listings], ['commission', fees], ['report', reports], ['user_report', conversations], ['evidence_case', cases],
    ] as const) {
      if (rows.length) matches.push({ targetType, targetId: { in: rows.map(row => row.id) } });
    }
  }
  // Prisma can drop an empty OR nested under AND. Never broaden a miss.
  return matches.length ? { OR: matches } : { id: { in: [] } };
}
