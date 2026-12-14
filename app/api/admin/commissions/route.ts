import { listAdminCommissionsPage } from '@/agent/marketplace/repository';
import { getAdminCommissionSummary } from '@/lib/admin/commission-summary';
import { commissionFilters, filterValues, type CommissionFilters } from '@/lib/admin/record-filters';
import { readContactSearch } from '@/lib/admin/contact-search';
import { contactWhere, invalidContactSearch } from '@/lib/admin/contact-lookup';
import { noStoreHeaders } from '@/lib/api/no-store';
import { hasVerifiedAdminAccess } from '@/lib/auth/authorization';
import { getAuthSession } from '@/lib/auth/session';
import { parsePaginationFromRequest } from '@/lib/pagination';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const session = getAuthSession(request);

  if (!session) {
    return Response.json({ error: 'auth_required' }, { status: 401 });
  }

  if (!(await hasVerifiedAdminAccess(session))) {
    return Response.json({ error: 'owner_required' }, { status: 403 });
  }

  const params = new URL(request.url).searchParams;
  const phones = readContactSearch('commissions', request, params);
  if (!phones) return invalidContactSearch();
  const parsed = commissionFilters.safeParse(filterValues(params));
  if (!parsed.success) return Response.json({ error: 'invalid_commission_filters' }, { status: 400, headers: noStoreHeaders });
  const filters: CommissionFilters = parsed.data;
  if (Object.keys(phones).length) filters.sellers = Object.values(phones).map(contactWhere);
  const [commissionsPage, summary] = await Promise.all([
    listAdminCommissionsPage(parsePaginationFromRequest(request, { defaultLimit: 20, maxLimit: 48 }), filters),
    getAdminCommissionSummary(undefined, filters),
  ]);

  return Response.json({
    commissions: commissionsPage.items,
    pagination: commissionsPage.pagination,
    summary,
  }, {
    headers: noStoreHeaders,
  });
}
