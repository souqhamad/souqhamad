import type { Prisma } from '@prisma/client';

// Match the order and keys used by lockConversationParticipants and evidence
// capture. Maintenance yields to customer/staff activity, even on a busy pair.
export async function tryLockRetentionEntities(
  tx: Prisma.TransactionClient,
  { listingId, sellerId, buyerId }: { listingId: string; sellerId: string; buyerId?: string },
) {
  const users = buyerId ? [sellerId, buyerId].sort() : [sellerId];
  if (buyerId) {
    const [pair] = await tx.$queryRaw<{ acquired: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(771207, hashtext(${JSON.stringify(users)})) AS acquired`;
    if (!pair.acquired) return false;
  }
  for (const key of [`listing:${listingId}`, ...users.map(id => `user:${id}`)]) {
    const [entity] = await tx.$queryRaw<{ acquired: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(771204, hashtext(${key})) AS acquired`;
    if (!entity.acquired) return false;
  }
  return true;
}
