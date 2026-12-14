import type { PrismaClient } from '@prisma/client';

import { authenticatedUserActiveWindowMs } from '@/lib/auth/session';
import { prisma } from '@/lib/db/prisma';
import { getAppUsageStats } from '@/lib/analytics/site-visits';
import { summarizeCleanup } from './cleanup-stats';

export async function getCleanupStats(now = new Date(), database: Pick<PrismaClient, 'adminAuditLog'> = prisma) {
  if (process.env.SMARTSTORE_MARKETPLACE_STORE !== 'database') return null;
  const rows = await database.adminAuditLog.findMany({
    where: {
      action: 'maintenance_cleanup', targetType: 'maintenance', targetId: 'scheduled_cleanup',
      createdAt: { gte: new Date(now.getTime() - 86_400_000), lte: now },
    },
    select: { createdAt: true, metadata: true },
    orderBy: { createdAt: 'desc' },
  });
  return summarizeCleanup(rows);
}

type OverviewDatabase = Pick<PrismaClient, 'user' | 'listing' | 'report' | 'userReport' | '$queryRaw'>;

export async function getAdminOverview(
  now = new Date(),
  database: OverviewDatabase = prisma,
) {
  const activeSince = new Date(now.getTime() - authenticatedUserActiveWindowMs);
  const [totalUsers, activeUsers, publishedListings, listingReports, userReports, appUsage] =
    await Promise.all([
      database.user.count({ where: { deletedAt: null } }),
      database.user.count({
        where: { deletedAt: null, lastActiveAt: { gte: activeSince } },
      }),
      database.listing.count({ where: { status: 'published' } }),
      database.report.count({ where: { status: 'open' } }),
      database.userReport.count({
        where: { status: 'open' },
      }),
      getAppUsageStats(now, database),
    ]);

  return {
    totalUsers,
    activeUsers,
    publishedListings,
    openReports: listingReports + userReports,
    appUsage,
  };
}
