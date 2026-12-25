export const cleanupLabels = {
  revokedSessions: 'الجلسات الملغاة المنتهية',
  rateLimits: 'عدادات الاستخدام المنتهية',
  challenges: 'طلبات التحقق المنتهية',
  phoneProofs: 'إثباتات الأرقام السابقة',
  searchStates: 'سجلات البحث',
  requests: 'الطلبات المكتملة',
  visits: 'تفاصيل الزيارات',
  receipts: 'سجلات تسليم الإشعارات',
  conversations: 'المحادثات',
  emptyConversations: 'المحادثات الفارغة',
  endedListingConversations: 'محادثات الإعلانات المنتهية',
  listings: 'الإعلانات المحذوفة',
  uploads: 'مهام تنظيف الرفع',
  objects: 'مهام تنظيف الصور',
  videos: 'مهام تنظيف الفيديو',
};

export type CleanupCounts = Partial<Record<keyof typeof cleanupLabels, number>>;
export type CleanupStats = { lastActivity: string | null; counts: CleanupCounts; incomplete: boolean };

// Only known counters reach the dashboard, never the original audit metadata.
export function summarizeCleanup(rows: { createdAt: Date; metadata: unknown }[]): CleanupStats {
  const counts: CleanupCounts = {};
  let incomplete = false;
  for (const row of rows) {
    const data = row.metadata as { counts?: CleanupCounts; incomplete?: boolean } | null;
    if (data?.incomplete) incomplete = true;
    for (const key of Object.keys(cleanupLabels) as (keyof CleanupCounts)[]) {
      const value = data?.counts?.[key];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
        counts[key] = (counts[key] ?? 0) + value;
      }
    }
  }
  return { lastActivity: rows[0]?.createdAt.toISOString() ?? null, counts, incomplete };
}
