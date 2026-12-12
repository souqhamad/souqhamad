import { normalizeContactPhoneNumber } from '@/lib/auth/contact-profile';
import { maskPhone, phoneDigest, phoneGateEnabled } from '@/lib/auth/phone-verification';
import type { Prisma } from '@prisma/client';

import { noStoreHeaders } from '@/lib/api/no-store';
import { hasVerifiedAdminAccess, isPlatformOwner } from '@/lib/auth/authorization';
import { getAuthSession, isConfiguredAdminEmail } from '@/lib/auth/session';
import { prisma } from '@/lib/db/prisma';
import {
  createPaginationMeta,
  parsePaginationFromRequest,
} from '@/lib/pagination';

export const dynamic = 'force-dynamic';

const userRoles = new Set(['user', 'moderator', 'admin']);

function mapUser(user: {
  id: string;
  email: string;
  name: string | null;
  picture: string | null;
  phoneNumber: string | null;
  phoneUpdatedAt: Date | null;
  phoneVerifiedAt?: Date | null;
  closedBy?: string | null;
  archiveUntil?: Date | null;
  phoneHistory?: { id: string; maskedPhone: string; verifiedAt: Date }[];
  role: string;
  deletedAt: Date | null;
  commissionAgreementVersion: string | null;
  commissionAgreementAccepted: Date | null;
  createdAt: Date;
  updatedAt: Date;
  _count: {
    listings: number;
    buyerConversations: number;
    sellerConversations: number;
    messages: number;
    favorites: number;
    reports: number;
    userReportsReceived: number;
    commissions: number;
    pushSubscriptions: number;
  };
}) {
  return {
    id: user.id,
    email: user.email,
    name: user.name ?? undefined,
    picture: user.picture ?? undefined,
    phoneNumber: phoneGateEnabled() || user.phoneVerifiedAt ? maskPhone(user.phoneNumber) : user.phoneNumber ?? undefined,
    ...(phoneGateEnabled() || user.phoneVerifiedAt ? {
      phoneManaged: true, phoneVerifiedAt: user.phoneVerifiedAt?.toISOString(),
      closedBy: user.closedBy, archiveUntil: user.archiveUntil, phoneHistory: user.phoneHistory ?? [],
    } : {}),
    phoneUpdatedAt: user.phoneUpdatedAt?.toISOString() ?? undefined,
    role: isConfiguredAdminEmail(user.email) ? 'owner' : user.role,
    deletedAt: user.deletedAt?.toISOString() ?? undefined,
    commissionAgreementVersion: user.commissionAgreementVersion ?? undefined,
    commissionAgreementAccepted:
      user.commissionAgreementAccepted?.toISOString() ?? undefined,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
    counts: {
      listings: user._count.listings,
      conversations:
        user._count.buyerConversations + user._count.sellerConversations,
      messages: user._count.messages,
      favorites: user._count.favorites,
      reports: user._count.reports,
      userReportsReceived: user._count.userReportsReceived,
      commissions: user._count.commissions,
      pushSubscriptions: user._count.pushSubscriptions,
    },
  };
}

export async function GET(request: Request) {
  const session = getAuthSession(request);

  if (!session) {
    return Response.json({ error: 'auth_required' }, { status: 401 });
  }

  if (!(await hasVerifiedAdminAccess(session))) {
    return Response.json({ error: 'admin_required' }, { status: 403 });
  }

  const url = new URL(request.url);
  const query = url.searchParams.get('query')?.trim();
  const input = normalizeContactPhoneNumber(request.headers.get('X-Admin-Contact-Search') ?? '');
  const phone = input.ok && input.phoneNumber;
  const role = url.searchParams.get('role')?.trim();
  const includeSoftDeleted = url.searchParams.get('includeDeleted') === '1';
  const pagination = parsePaginationFromRequest(request, {
    defaultLimit: 20,
    maxLimit: 50,
  });
  const where: Prisma.UserWhereInput = {
    ...(phone ? (phoneGateEnabled() ? { verifiedPhoneHash: phoneDigest('destination', phone) } : { phoneNumber: phone }) : {}),
    ...(includeSoftDeleted ? {} : { deletedAt: null }),
    ...(role && role !== 'all' && userRoles.has(role) ? { role } : {}),
    ...(query
      ? {
          OR: [
            { id: { contains: query, mode: 'insensitive' } },
            { email: { contains: query, mode: 'insensitive' } },
            { name: { contains: query, mode: 'insensitive' } },
            ...(!phoneGateEnabled() ? [{ phoneNumber: { contains: query, mode: 'insensitive' as const } }] : []),
          ],
        }
      : {}),
  };

  const [users, total] = await Promise.all([
    prisma.user.findMany({
      where,
      select: {
        id: true,
        email: true,
        name: true,
        picture: true,
        phoneNumber: true,
        phoneUpdatedAt: true,
        phoneVerifiedAt: true, closedBy: true, archiveUntil: true,
        phoneHistory: phoneGateEnabled() && isPlatformOwner(session) ? {
          where: { OR: [{ retireAt: null }, { retireAt: { gt: new Date() } }] },
          orderBy: { verifiedAt: 'desc' }, select: { id: true, maskedPhone: true, verifiedAt: true },
        } : false,
        role: true,
        deletedAt: true,
        commissionAgreementVersion: true,
        commissionAgreementAccepted: true,
        createdAt: true,
        updatedAt: true,
        _count: {
          select: {
            listings: true,
            buyerConversations: true,
            sellerConversations: true,
            messages: true,
            favorites: true,
            reports: true,
            userReportsReceived: true,
            commissions: true,
            pushSubscriptions: true,
          },
        },
      },
      orderBy: { updatedAt: 'desc' },
      skip: pagination.skip,
      take: pagination.take,
    }),
    prisma.user.count({ where }),
  ]);
  const hasMore = users.length > pagination.limit;

  return Response.json(
    {
      users: users.slice(0, pagination.limit).map(mapUser),
      pagination: {
        ...createPaginationMeta({
          page: pagination.page,
          limit: pagination.limit,
          hasMore,
        }),
        total,
      },
    },
    { headers: noStoreHeaders },
  );
}
