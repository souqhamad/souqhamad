import { containsText } from '@/lib/admin/record-queries';
import { readContactSearch } from '@/lib/admin/contact-search';
import { auditContactWhere, contactWhere, invalidContactSearch } from '@/lib/admin/contact-lookup';
import { accountAction, accountActions } from '@/lib/admin/account-status';
import type { AdminAuditAction, Prisma } from '@prisma/client';

import { noStoreHeaders } from '@/lib/api/no-store';
import { hasVerifiedAdminAccess } from '@/lib/auth/authorization';
import { getAuthSession } from '@/lib/auth/session';
import { prisma } from '@/lib/db/prisma';
import { createPaginationMeta, parsePaginationFromRequest } from '@/lib/pagination';

export const dynamic = 'force-dynamic';

const auditActions = new Set<AdminAuditAction>([
  'manage_evidence',
  'approve_listing',
  'update_listing',
  'reject_listing',
  'delete_listing',
  'review_report',
  'dismiss_report',
  'update_commission',
  'update_user',
  'delete_user',
  'warn_user',
  'restrict_conversation',
  'maintenance_cleanup',
  'update_site_message',
]);

function parseDate(value: string | null, endOfDay = false) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const calendarDate = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(calendarDate.getTime()) || calendarDate.toISOString().slice(0, 10) !== value) return null;
  return new Date(`${value}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}+03:00`);
}

export async function GET(request: Request) {
  const session = getAuthSession(request);
  if (!session) return Response.json({ error: 'auth_required' }, { status: 401 });
  if (!(await hasVerifiedAdminAccess(session))) {
    return Response.json({ error: 'admin_required' }, { status: 403 });
  }

  const url = new URL(request.url);
  const phones = readContactSearch('audit-log', request, url.searchParams);
  if (!phones) return invalidContactSearch();
  const query = url.searchParams.get('query')?.trim();
  const admin = url.searchParams.get('admin')?.trim();
  const actionValue = url.searchParams.get('action')?.trim() as AdminAuditAction | undefined;
  const targetId = url.searchParams.get('targetId')?.trim();
  const sort = url.searchParams.get('sort');
  const subtype = actionValue?.startsWith('account:') ? actionValue.slice(8) : '';
  if ((actionValue && !auditActions.has(actionValue) && !Object.hasOwn(accountActions, subtype)) ||
      (sort && !['oldest', 'newest'].includes(sort))) {
    return Response.json({ error: 'invalid_audit_filters' }, { status: 400, headers: noStoreHeaders });
  }
  const targetType = url.searchParams.get('targetType')?.trim();
  const from = parseDate(url.searchParams.get('from'));
  const to = parseDate(url.searchParams.get('to'), true);
  if ((url.searchParams.get('from') && !from) || (url.searchParams.get('to') && !to) || (from && to && from > to)) {
    return Response.json({ error: 'invalid_date_range' }, { status: 400, headers: noStoreHeaders });
  }
  const pagination = parsePaginationFromRequest(request, { defaultLimit: 25, maxLimit: 50 });
  const filters: Prisma.AdminAuditLogWhereInput = {
    ...(actionValue && auditActions.has(actionValue) ? { action: actionValue } : {}),
    ...(targetId ? { targetId } : {}),
    ...(subtype === 'unlink' || subtype === 'allow' ? {
      action: 'update_user', metadata: { path: ['operation'], equals: subtype === 'unlink' ? 'unlink_phone' : 'allow_reregistration' },
    } : subtype === 'restore' ? {
      action: 'update_user', metadata: { path: ['updates', 'accountStatus'], equals: 'active' },
    } : subtype === 'self' ? {
      action: 'delete_user', metadata: { path: ['operation'], equals: 'self_user_delete' },
    } : subtype ? {
      action: 'delete_user',
      AND: [
        { metadata: { path: ['operation'], equals: 'admin_user_delete' } },
        { metadata: { path: ['mode'], equals: subtype === 'disable' ? 'soft' : 'permanent' } },
      ],
    } : {}),
    targetType: targetType || { not: 'listing_activity' },
    ...(from || to ? { createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
    ...(admin
      ? {
          admin: {
            is: {
              OR: [
                { id: containsText(admin) },
                { email: containsText(admin) },
                { name: containsText(admin) },
              ],
            },
          },
        }
      : {}),
    ...(query
      ? {
          OR: [
            { targetId: containsText(query) },
            { targetType: containsText(query) },
            { targetType: 'user', action: 'delete_user', metadata: { path: ['email'], string_contains: query.toLowerCase() } },
          ],
        }
      : {}),
  };

  const where: Prisma.AdminAuditLogWhereInput = phones.query || phones.admin ? {
    AND: [
      filters,
      ...(phones.admin ? [{ admin: { is: contactWhere(phones.admin) } }] : []),
      ...(phones.query ? [await auditContactWhere(phones.query, { targetType, subtype })] : []),
    ],
  } : filters;

  const [records, total] = await Promise.all([
    prisma.adminAuditLog.findMany({
      where,
      select: {
        id: true,
        action: true,
        targetType: true,
        targetId: true,
        metadata: true,
        createdAt: true,
        admin: { select: { id: true, name: true, email: true } },
      },
      orderBy: sort === 'oldest' ? [{ createdAt: 'asc' }, { id: 'asc' }] : [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: pagination.skip,
      take: pagination.take,
    }),
    prisma.adminAuditLog.count({ where }),
  ]);
  const hasMore = records.length > pagination.limit;
  const visible = records.slice(0, pagination.limit);
  const deletedIds = visible.filter(record => record.targetType === 'user' &&
    accountAction(record.action, record.metadata as Record<string, unknown> | null) === 'permanent')
    .map(record => record.targetId);
  const approvals = deletedIds.length ? await prisma.adminAuditLog.findMany({
    where: {
      action: 'update_user', targetType: 'user', targetId: { in: deletedIds },
      metadata: { path: ['operation'], equals: 'allow_reregistration' },
    },
    select: { metadata: true },
  }) : [];
  const approved = new Set(approvals.map(row => (row.metadata as { deletionId?: string } | null)?.deletionId));

  return Response.json(
    {
      records: visible.map(record => ({
        ...(approved.has(record.id) ? { registrationAllowed: true } : {}),
        ...record, metadata: record.metadata == null ? record.metadata : JSON.parse(JSON.stringify(record.metadata, (key, value) =>
          key === 'phoneNumber' && typeof value === 'string' ? '••••' : value)),
      })),
      pagination: {
        ...createPaginationMeta({ page: pagination.page, limit: pagination.limit, hasMore }),
        total,
      },
    },
    { headers: noStoreHeaders },
  );
}
