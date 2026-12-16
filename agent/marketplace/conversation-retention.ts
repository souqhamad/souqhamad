import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/prisma';
import { utcTimestamp } from '@/lib/db/utc-timestamp';
import { retentionCutoff } from '@/lib/platform/retention';
import { tryLockRetentionEntities } from './retention-locks';

type Reason = 'inactive' | 'empty';

function eligible(now: Date, reason: Reason, id?: string) {
  const cutoff = utcTimestamp(retentionCutoff(now));
  const terminalListing = Prisma.sql`AND (l.status NOT IN ('sold', 'rejected', 'deleted')
    OR COALESCE(l."conversationEndedAt", l."updatedAt") <= ${cutoff})`;
  const due = reason === 'empty' ? Prisma.sql`
      AND c."createdAt" <= ${cutoff}
      AND NOT EXISTS (SELECT 1 FROM "ConversationMessage" m WHERE m."conversationId"=c.id
        AND m.status='sent' AND m.type<>'conversation_hidden')
      ${terminalListing}` : Prisma.sql`
      AND EXISTS (SELECT 1 FROM "ConversationMessage" m WHERE m."conversationId"=c.id
        AND m.status='sent' AND m.type<>'conversation_hidden')
      AND NOT EXISTS (SELECT 1 FROM "ConversationMessage" m WHERE m."conversationId"=c.id
        AND m.status='sent' AND m.type<>'conversation_hidden' AND m."createdAt" > ${cutoff})
      AND l.status NOT IN ('published', 'paused')
      ${terminalListing}`;
  return Prisma.sql`
    SELECT c.id, c."listingId", c."buyerId", c."sellerId" FROM "Conversation" c
    JOIN "Listing" l ON l.id=c."listingId"
    WHERE c."buyerId"<>c."sellerId" AND c.status='open'
      ${due}
      ${id ? Prisma.sql`AND c.id=${id}` : Prisma.empty}
      AND NOT EXISTS (SELECT 1 FROM "UserBlock" u WHERE u.reason='admin_moderation'
        AND (u."conversationId" IS NULL OR u."conversationId"=c.id) AND
        ((u."blockerId"=c."buyerId" AND u."blockedId"=c."sellerId") OR
         (u."blockerId"=c."sellerId" AND u."blockedId"=c."buyerId")))
      AND NOT EXISTS (SELECT 1 FROM "EvidenceCase" e WHERE e.status<>'disposed'
        AND e."conversationIds" @> ARRAY[c.id])
      AND NOT EXISTS (SELECT 1 FROM "UserReport" r WHERE r."conversationId"=c.id)
      AND NOT EXISTS (SELECT 1 FROM "Commission" p WHERE p."listingId"=c."listingId"
        AND p.status NOT IN ('paid','waived'))
      AND NOT EXISTS (SELECT 1 FROM "User" u WHERE u.id IN (c."buyerId", c."sellerId")
        AND (u."archiveUntil" > ${utcTimestamp(now)} OR u."closedBy"='admin'))
    ORDER BY c."createdAt", c.id LIMIT 20`;
}

// Inactive threads, whether open or closed, are removed after 30 days without
// a successfully sent message. A later message resets the clock; reports,
// evidence, administrative restrictions and unsettled fees keep them protected.
async function cleanup(reason: Reason, now: Date, db: typeof prisma) {
  if (process.env.SMARTSTORE_MARKETPLACE_STORE !== 'database') return 0;
  const rows = await db.$queryRaw<Array<{ id: string; listingId: string; buyerId: string; sellerId: string }>>(eligible(now, reason));
  let deleted = 0;
  for (const row of rows) {
    deleted += await db.$transaction(async tx => {
      if (!await tryLockRetentionEntities(tx, row)) return 0;
      const [listing] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Listing"
        WHERE id=${row.listingId} FOR SHARE SKIP LOCKED`;
      if (!listing) return 0;
      const [locked] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Conversation" WHERE id=${row.id}
        AND "listingId"=${row.listingId} AND "buyerId"=${row.buyerId} AND "sellerId"=${row.sellerId}
        FOR UPDATE SKIP LOCKED`;
      if (!locked) return 0;
      const current = await tx.$queryRaw<Array<{ id: string }>>(eligible(now, reason, row.id));
      if (!current.length) return 0;
      const removed = (await tx.conversation.deleteMany({ where: { id: row.id, listingId: row.listingId } })).count;
      if (removed) await tx.listing.updateMany({ where: { id: row.listingId, messageCount: { gt: 0 } },
        data: { messageCount: { decrement: 1 } } });
      return removed;
    });
  }
  return deleted;
}

export function cleanupInactiveConversations(now = new Date(), db = prisma) {
  return cleanup('inactive', now, db);
}

export function cleanupEmptyConversations(now = new Date(), db = prisma) {
  return cleanup('empty', now, db);
}

// Keep existing internal call sites source-compatible while they migrate to
// the unified inactivity rule.
export const cleanupHiddenConversations = cleanupInactiveConversations;
export const cleanupEndedListingConversations = cleanupInactiveConversations;
