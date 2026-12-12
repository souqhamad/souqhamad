import { retentionDeadline } from '@/lib/platform/retention';

export function accountRetention(user: { deletedAt: Date | null; archiveUntil?: Date | null }) {
  if (!user.deletedAt) return {};
  const deadline = user.archiveUntil ?? retentionDeadline(user.deletedAt);
  return { archiveUntil: deadline.toISOString(), retentionActive: deadline > new Date() };
}
