import { Prisma } from '@prisma/client';
import { cleanupEmptyConversations, cleanupInactiveConversations } from '@/agent/marketplace/conversation-retention';
import { getSaudiDay } from '@/lib/analytics/site-visits';
import { cleanupPhoneVerification } from '@/lib/auth/phone-verification';
import { prisma } from '@/lib/db/prisma';
import { utcTimestamp } from '@/lib/db/utc-timestamp';
import { retentionCutoff } from '@/lib/platform/retention';
import { cleanupUnreferencedListings } from './maintenance';
import type { CleanupCounts } from './cleanup-stats';

// Tables, predicates and ordering are fixed server-side. SKIP LOCKED leaves
// rows in use for the next pass and avoids read/delete races across workers.
export async function cleanupOperationalRecords(now: Date, db: Prisma.TransactionClient = prisma) {
  const deadline = retentionCutoff(now);
  const cutoff = utcTimestamp(deadline);
  const batch = (table: Prisma.Sql, predicate: Prisma.Sql, order: Prisma.Sql) => db.$executeRaw`
    WITH batch AS (
      SELECT id FROM ${table} WHERE ${predicate}
      ORDER BY ${order}, id LIMIT 500 FOR UPDATE SKIP LOCKED
    )
    DELETE FROM ${table} AS t USING batch WHERE t.id=batch.id`;

  const searchStates = await batch(Prisma.sql`"MarketplaceSearchState"`,
    Prisma.sql`"updatedAt" <= ${cutoff}`, Prisma.sql`"updatedAt"`);
  const requests = await batch(Prisma.sql`"ApiIdempotencyKey"`,
    Prisma.sql`status='completed' AND "createdAt" <= ${cutoff} AND "updatedAt" <= ${cutoff}`, Prisma.sql`"createdAt"`);
  const visits = await batch(Prisma.sql`"SiteVisitUnique"`,
    Prisma.sql`day < ${getSaudiDay(deadline)} AND "lastSeenAt" <= ${cutoff}`, Prisma.sql`day, "createdAt"`);
  const receipts = await batch(Prisma.sql`"NotificationDeliveryJob"`,
    Prisma.sql`"completedAt" <= ${cutoff} AND "failedAt" IS NULL AND "leaseToken" IS NULL`, Prisma.sql`"completedAt"`);
  const revokedSessions = await batch(Prisma.sql`"RevokedSession"`,
    Prisma.sql`"expiresAt" <= ${utcTimestamp(now)}`, Prisma.sql`"expiresAt"`);
  return { searchStates, requests, visits, receipts, revokedSessions };
}

export async function runScheduledCleanup(now = new Date()) {
  const counts: CleanupCounts = {};
  let incomplete = false;
  if (process.env.SMARTSTORE_MARKETPLACE_STORE !== 'database') return { counts, incomplete };
  // A failure must not stop independent maintenance or expose private content.
  const run = async (name: string, operation: () => Promise<CleanupCounts>) => {
    try { Object.assign(counts, await operation()); }
    catch {
      incomplete = true;
      console.warn(`[scheduled_cleanup] ${name}_failed`);
    }
  };
  await run('phone', async () => {
    const { incomplete: partial, ...phone } = await cleanupPhoneVerification(now);
    if (partial) incomplete = true;
    return phone;
  });
  await run('operational', () => prisma.$transaction(tx => cleanupOperationalRecords(now, tx)));
  await run('conversations', async () => ({ conversations: await cleanupInactiveConversations(now) }));
  await run('empty_conversations', async () => ({ emptyConversations: await cleanupEmptyConversations(now) }));
  await run('listings', async () => ({ listings: await cleanupUnreferencedListings(now) }));
  return { counts, incomplete };
}

export async function recordScheduledCleanup(counts: CleanupCounts, incomplete: boolean) {
  if (process.env.SMARTSTORE_MARKETPLACE_STORE !== 'database') return;
  if (!incomplete && !Object.values(counts).some(value => value > 0)) return;
  await prisma.adminAuditLog.create({ data: {
    action: 'maintenance_cleanup', targetType: 'maintenance', targetId: 'scheduled_cleanup',
    metadata: { operation: 'scheduled_cleanup', counts, incomplete }, createdAt: new Date(),
  } });
}
