import type { ListingStatus } from '@/agent/marketplace/types';

export const adminListingStatusOptions: Array<{ value: ListingStatus | 'all'; label: string }> = [
  { value: 'all', label: 'كل الحالات' },
  { value: 'draft', label: 'مسودة' },
  { value: 'submitting', label: 'جارٍ تجهيز النشر' },
  { value: 'pending', label: 'قيد المراجعة' },
  { value: 'published', label: 'منشور' },
  { value: 'paused', label: 'موقوف' },
  { value: 'sold', label: 'مباع' },
  { value: 'rejected', label: 'مرفوض' },
  { value: 'deleted', label: 'محذوف' },
];

export const adminListingStatusLabels = Object.fromEntries(adminListingStatusOptions.map(({ value, label }) => [value, label]));
