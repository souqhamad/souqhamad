import { readContactSearch } from '@/lib/admin/contact-search';
import { contactWhere, invalidContactSearch } from '@/lib/admin/contact-lookup';
import { maskPhone, phoneGateEnabled } from '@/lib/auth/phone-verification';
import type { Prisma } from '@prisma/client';

import { noStoreHeaders } from '@/lib/api/no-store';
import { hasVerifiedAdminAccess, isPlatformOwner } from '@/lib/auth/authorization';
import { accountRetention } from '@/lib/admin/account-retention';
import { containsText } from '@/lib/admin/record-queries';
import { filterValues, period, userFilters } from '@/lib/admin/record-filters';
import { authenticatedUserActiveWindowMs, getConfiguredAdminEmails, getAuthSession, isConfiguredAdminEmail } from '@/lib/auth/session';
import { prisma } from '@/lib/db/prisma';
import {
  createPaginationMeta,
  parsePaginationFromRequest,
} from '@/lib/pagination';

export const dynamic = 'force-dynamic';

function mapUser(user: {
  id: string;
  email: string;
  name: string | null;
  picture: string | null;
  phoneNumber: string | null;
  phoneUpdatedAt: Date | null;
  phoneVerifiedAt?: Date | null;
  lastActiveAt?: Date | null;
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
      phoneHistory: user.phoneHistory ?? [],
    } : {}),
    lastActiveAt: user.lastActiveAt?.toISOString(),
    closedBy: user.closedBy ?? undefined,
    ...accountRetention(user),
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
  const phones = readContactSearch('users', request, url.searchParams);
  if (!phones) return invalidContactSearch();
  const parsed = userFilters.safeParse(filterValues(url.searchParams));
  if (!parsed.success) return Response.json({ error: 'invalid_user_filters' }, { status: 400, headers: noStoreHeaders });
  const f = parsed.data;
  const { query, role } = f;
  const owners = getConfiguredAdminEmails();
  const includeSoftDeleted = url.searchParams.get('includeDeleted') === '1';
  const pagination = parsePaginationFromRequest(request, {
    defaultLimit: 20,
    maxLimit: 50,
  });
  const range = period(f);
  const dateField = f.dateField === 'activity' ? 'lastActiveAt' : f.dateField === 'closed' ? 'deletedAt' : 'createdAt';
  const conditions: Prisma.UserWhereInput[] = [];
  if (phones.userId) conditions.push(contactWhere(phones.userId));
  if (f.userId) conditions.push({ id: f.userId });
  if (range) conditions.push({ [dateField]: range });
  if (f.recent) conditions.push({ lastActiveAt: { gte: new Date(Date.now() - authenticatedUserActiveWindowMs) } });
  if (f.status === 'active') conditions.push({ deletedAt: null });
  if (f.status === 'disabled' || f.status === 'self') conditions.push({
    deletedAt: { not: null }, closedBy: f.status === 'disabled' ? 'admin' : 'self',
  });
  if (f.status === 'unknown') conditions.push({
    deletedAt: { not: null }, OR: [{ closedBy: null }, { closedBy: { notIn: ['admin', 'self'] } }],
  });
  if (role && role !== 'all') conditions.push(role === 'owner'
    ? { email: { in: owners, mode: 'insensitive' } }
    : { role, email: { notIn: owners, mode: 'insensitive' } });
  if (f.verified) conditions.push({ phoneVerifiedAt: f.verified === 'yes' ? { not: null } : null });
  if (f.agreement) conditions.push({ commissionAgreementAccepted: f.agreement === 'yes' ? { not: null } : null });
  if (f.listings) conditions.push({ listings: f.listings === 'yes' ? { some: {} } : { none: {} } });
  if (f.due) conditions.push({ commissions: f.due === 'yes' ? { some: { status: 'due' } } : { none: { status: 'due' } } });
  const order: Prisma.UserOrderByWithRelationInput = f.sort === 'updated' ? { updatedAt: 'desc' }
    : f.sort === 'recent' || f.sort === 'earliest'
      ? { lastActiveAt: { sort: f.sort === 'recent' ? 'desc' : 'asc', nulls: 'last' } }
      : { createdAt: f.sort === 'newest' ? 'desc' : 'asc' };
  const where: Prisma.UserWhereInput = {
    ...(phones.query && contactWhere(phones.query)),
    ...(includeSoftDeleted ? {} : { deletedAt: null }),
    ...(conditions.length ? { AND: conditions } : {}),
    ...(query
      ? {
          OR: [
            { id: containsText(query) },
            { email: containsText(query) },
            { name: containsText(query) },
            ...(!phoneGateEnabled() ? [{ phoneNumber: containsText(query) }] : []),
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
        lastActiveAt: true, phoneVerifiedAt: true, closedBy: true, archiveUntil: true,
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
      orderBy: [order, { id: 'asc' }],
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
