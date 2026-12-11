import type { AdminAuditAction, Prisma } from '@prisma/client';

export function recordSellerListingActivity(
  tx: Prisma.TransactionClient,
  listingId: string,
  metadata: Prisma.InputJsonObject,
  action: 'update_listing' | 'delete_listing' = 'update_listing',
) {
  return tx.adminAuditLog.create({ data: { action, targetType: 'listing_activity', targetId: listingId, metadata } });
}

export async function createAdminAuditLog(
  tx: Prisma.TransactionClient,
  input: {
    adminId: string | null;
    action: AdminAuditAction;
    targetType: string;
    targetId: string;
    metadata?: Record<string, unknown>;
  },
) {
  if (!input.adminId) return;
  await tx.adminAuditLog.create({ data: {
    adminId: input.adminId,
    action: input.action,
    targetType: input.targetType,
    targetId: input.targetId,
    metadata: (input.metadata ?? {}) as Prisma.InputJsonObject,
  } });
}
