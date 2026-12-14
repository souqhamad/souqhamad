import { z } from 'zod';

// Interpret both ends of the range in Riyadh, independently of the server locale.
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
});
const common = {
  from: day.optional(),
  to: day.optional(),
  query: z.string().trim().max(256).optional(),
};
function validPeriod(fields: { from?: string; to?: string }) {
  return !fields.from || !fields.to || fields.from <= fields.to;
}

export function period({ from, to }: { from?: string; to?: string }) {
  return from || to ? {
    ...(from && { gte: new Date(from + 'T00:00:00+03:00') }),
    ...(to && { lte: new Date(to + 'T23:59:59.999+03:00') }),
  } : undefined;
}

export function filterValues(params: URLSearchParams) {
  return Object.fromEntries(Array.from(params).filter(([, value]) => value.trim()));
}

export const userFilters = z.object({
  ...common,
  userId: z.string().max(256).optional(),
  status: z.enum(['all', 'active', 'disabled', 'self', 'unknown']).optional(),
  verified: z.enum(['yes', 'no']).optional(),
  agreement: z.enum(['yes', 'no']).optional(),
  listings: z.enum(['yes', 'no']).optional(),
  due: z.enum(['yes', 'no']).optional(),
  role: z.enum(['all', 'user', 'moderator', 'admin', 'owner']).optional(),
  sort: z.enum(['updated', 'newest', 'oldest', 'recent', 'earliest']).default('updated'),
  dateField: z.enum(['registered', 'activity', 'closed']).default('registered'),
  recent: z.literal('1').optional(),
}).refine(validPeriod);

const amount = z.string().regex(/^\d{1,10}(?:\.\d{1,2})?$/).transform(Number);
export const commissionFilters = z.object({
  ...common,
  sellerId: z.string().max(256).optional(),
  listingId: z.string().max(128).optional(),
  status: z.enum(['pending_amount', 'due', 'paid', 'waived', 'disputed']).optional(),
  min: amount.optional(),
  max: amount.optional(),
  sort: z.enum(['updated', 'newest', 'oldest', 'highest', 'lowest']).default('updated'),
}).refine(validPeriod).refine(f => f.min == null || f.max == null || f.min <= f.max);
// Internal constraints are derived by authenticated routes only. Never parse
// these from the query string or return them with the results.
type Contact = { verifiedPhoneHash: string } | { phoneNumber: string };
export type CommissionFilters = z.infer<typeof commissionFilters> & { sellers?: Contact[] };

export const reportFilters = z.object({
  ...common,
  // UserReport remains the combined filter for existing API callers.
  type: z.enum(['Report', 'UserReport', 'Conversation', 'Profile']).optional(),
  status: z.enum(['open', 'reviewed', 'dismissed']).optional(),
  reason: z.string().trim().max(120).optional(),
  reporterId: z.string().max(256).optional(),
  targetUserId: z.string().max(256).optional(),
  listingId: z.string().max(128).optional(),
  sort: z.enum(['newest', 'oldest', 'updated']).optional(),
}).refine(validPeriod);
export type ReportFilters = z.infer<typeof reportFilters> & {
  participant?: Contact;
  reporter?: Contact;
  target?: Contact;
};
