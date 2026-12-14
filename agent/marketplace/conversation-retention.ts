import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/prisma';
import { utcTimestamp } from '@/lib/db/utc-timestamp';
import { retentionCutoff } from '@/lib/platform/retention';
import { tryLockRetentionEntities } from './retention-locks';

function eligible(now: Date, id?: string) {
  const cutoff = utcTimestamp(retentionCutoff(now));
  return Prisma.sql`
    SELECT c.id, c."listingId", c."buyerId", c."sellerId" FROM "Conversation" c
    JOIN "ConversationMessage" b ON b."conversationId"=c.id AND b."senderId"=c."buyerId" AND b.type='conversation_hidden'
    JOIN "ConversationMessage" s ON s."conversationId"=c.id AND s."senderId"=c."sellerId" AND s.type='conversation_hidden'
    WHERE c.status='open' AND c."buyerId"<>c."sellerId"
      AND b.status='blocked' AND s.status='blocked'
      AND GREATEST(b."createdAt",s."createdAt") <= ${cutoff}
      ${id ? Prisma.sql`AND c.id=${id}` : Prisma.empty}
      AND NOT EXISTS (SELECT 1 FROM "UserBlock" u WHERE u.reason='admin_moderation' AND
        ((u."blockerId"=c."buyerId" AND u."blockedId"=c."sellerId") OR
         (u."blockerId"=c."sellerId" AND u."blockedId"=c."buyerId")))
      AND NOT EXISTS (SELECT 1 FROM "ConversationMessage" m WHERE m."conversationId"=c.id
        AND ((m.status='sent' AND m."createdAt" >= LEAST(b."createdAt",s."createdAt"))
          OR (m.type='conversation_hidden' AND m."createdAt" > ${cutoff})))
      AND NOT EXISTS (SELECT 1 FROM "EvidenceCase" e WHERE e.status<>'disposed'
        AND (e."conversationIds" @> ARRAY[c.id] OR e."listingId"=c."listingId"))
      AND NOT EXISTS (SELECT 1 FROM "UserReport" r WHERE r."conversationId"=c.id)
      AND NOT EXISTS (SELECT 1 FROM "Report" r WHERE r."listingId"=c."listingId"
        AND (r.status='open' OR r."updatedAt" > ${cutoff}))
      AND NOT EXISTS (SELECT 1 FROM "Commission" p WHERE p."listingId"=c."listingId"
        AND p.status NOT IN ('paid','waived'))
      AND NOT EXISTS (SELECT 1 FROM "User" u WHERE u.id IN (c."buyerId", c."sellerId")
        AND (u."archiveUntil" > ${utcTimestamp(now)} OR u."closedBy"='admin'))
    ORDER BY c.id LIMIT 20`;
}

// Use the same listing lock as delivery and report capture, then recheck
// eligibility after acquiring it. A new message clears both hide markers.
export async function cleanupHiddenConversations(now = new Date(), db = prisma) {
  if (process.env.SMARTSTORE_MARKETPLACE_STORE !== 'database') return 0;
  const rows = await db.$queryRaw<Array<{ id: string; listingId: string; buyerId: string; sellerId: string }>>(eligible(now));
  let deleted = 0;
  for (const row of rows) {
    deleted += await db.$transaction(async tx => {
      if (!await tryLockRetentionEntities(tx, row)) return 0;
      const [locked] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Conversation" WHERE id=${row.id}
        AND "listingId"=${row.listingId} AND "buyerId"=${row.buyerId} AND "sellerId"=${row.sellerId}
        FOR UPDATE SKIP LOCKED`;
      if (!locked) return 0;
      const current = await tx.$queryRaw<Array<{ id: string }>>(eligible(now, row.id));
      if (!current.length) return 0;
      return (await tx.conversation.deleteMany({ where: { id: row.id, listingId: row.listingId } })).count;
    });
  }
  return deleted;
}
