'use client';

import { adminSignInHref } from '@/lib/auth/admin-sign-in';
import { contactSearchHeaders } from '@/lib/admin/contact-search';

import { AdminPageHeading } from '@/components/admin/page-heading';
import { caseDate, reasonLabel } from './case-content';
import { userReportKind } from '@/lib/admin/report-kind';

import { RecordFilters, dateFields, linkedFilters, type Filters } from '@/components/admin/record-filters';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  BadgeCheck,
  Ban,
  CheckCircle2,
  ExternalLink,
  Flag,
  MessageCircle,
  ShieldCheck,
  Trash2,
  Users,
} from 'lucide-react';

import { ActionConfirmDialog } from '@/components/action-confirm-dialog';
import { FloatingActionNotice } from '@/components/floating-action-notice';
import { useAdminRequest } from '@/components/admin/use-admin-request';
import { useInfiniteScroll } from '@/hooks/use-infinite-scroll';
import { useSmartstoreRealtime } from '@/lib/realtime/use-smartstore-realtime';
import { ListingPrice } from '@/components/saudi-riyal-amount';
import { Button } from '@ui/button';
import { useAdminAccess } from '../use-admin-access';
import { EvidencePanel } from './evidence-panel';
import { ListingVideosPanel } from './listing-videos-panel';

type ListingRecord = {
  id: string;
  sellerId: string;
  category: string;
  title?: string;
  description?: string;
  price?: number | 'bid' | 'negotiable';
  priceMode?: 'negotiable';
  city?: string;
  status: string;
};

type ReportRecord = {
  id: string;
  listingId: string;
  count?: number;
  statements?: { id:string; createdAt:string; status:ReportRecord['status']; reason:string; details?:string; sameVersion:boolean }[];
  groupKey?:string;
  reason: string;
  details?: string;
  status: 'open' | 'reviewed' | 'dismissed';
  createdAt: string;
  listing: ListingRecord | null;
};

type UserReportResolution =
  | 'review'
  | 'dismiss'
  | 'warn'
  | 'restrict'
  | 'close_conversation';

type UserReportRecord = {
  id: string;
  reporterId: string;
  targetUserId: string;
  conversationId?: string;
  reason: string;
  details?: string;
  status: 'open' | 'reviewed' | 'dismissed';
  resolution?: UserReportResolution;
  createdAt: string;
  targetUser?: { name: string | null };
  conversation: {
    id: string;
    status: string;
    listing: { id: string };
  } | null;
};

type ModerationQueue = {
  deletionBlocked?: string | null;
  totals?: { pending: number; open: number; reports: number };
  listings: ListingRecord[];
  reports: ReportRecord[];
  userReports: UserReportRecord[];
  pagination?: {
    listings: PaginationMeta;
    reports: PaginationMeta;
    userReports: PaginationMeta;
  };
};

type PaginationMeta = {
  page: number;
  limit: number;
  hasMore: boolean;
  nextPage: number | null;
};

type ListingModerationAction = 'approve' | 'reject' | 'delete';

type ListingReportAction = 'review' | 'dismiss' | 'reject_listing' | 'delete_listing';

function formatUserReportResolution(resolution: UserReportResolution) {
  const labels: Record<UserReportResolution, string> = {
    review: 'قيد المراجعة',
    dismiss: 'بلاغ مرفوض',
    warn: 'تحذير مسجّل',
    restrict: 'تواصل مقيّد',
    close_conversation: 'محادثة مغلقة',
  };

  return labels[resolution];
}

const reportLabels: Record<ReportRecord['status'], string> = {
  open: 'مفتوح',
  reviewed: 'تمت المراجعة',
  dismissed: 'مرفوض',
};

function formatReportStatus(status: ReportRecord['status']) {
  return reportLabels[status];
}

const userReportSections = [
  { kind: 'Conversation', id: 'conversation-reports', title: 'بلاغات المحادثات', empty: 'لا توجد بلاغات محادثات.' },
  { kind: 'Profile', id: 'profile-reports', title: 'بلاغات المعلنين السابقة', empty: 'لا توجد بلاغات سابقة على المعلنين.' },
] as const;

function getUserReportConfirmationMessage(action: UserReportResolution) {
  const messages: Partial<Record<UserReportResolution, string>> = {
    close_conversation:
      'سيتم إغلاق المحادثة ومنع استمرار التواصل بين الطرفين. هل تريد المتابعة؟',
    restrict: 'سيتم إغلاق المحادثة والبلاغ ومنع التواصل بين الطرفين عبر جميع الإعلانات. هل تريد المتابعة؟',
    warn: 'سيتم تسجيل تحذير على الحساب المبلّغ عنه وإغلاق البلاغ. هل تريد المتابعة؟',
  };

  return messages[action] ?? '';
}

function getListingReportConfirmMessage(action: ListingReportAction) {
  const messages: Partial<Record<ListingReportAction, string>> = {
    delete_listing:
      'سيتم حذف الإعلان وإغلاق البلاغ بعد تسجيل القرار. هل تريد المتابعة؟',
    reject_listing:
      'سيتم رفض الإعلان وإخفاؤه من السوق وإغلاق البلاغ. هل تريد المتابعة؟',
  };

  return messages[action] ?? '';
}

function SensitiveListingsSection({
  listings,
  isLoading,
  isProcessing,
  onModerate,
}: Readonly<{
  listings: ListingRecord[];
  isLoading: boolean;
  isProcessing: boolean;
  onModerate: (listingId: string, action: ListingModerationAction) => void;
}>) {
  let content;

  if (isLoading && listings.length === 0) {
    content = (
      <div className="grid min-h-56 place-items-center text-sm text-muted-foreground">
        جار تحميل المراجعة...
      </div>
    );
  } else if (listings.length === 0) {
    content = (
      <div className="grid min-h-56 place-items-center rounded-md border border-dashed text-sm text-muted-foreground">
        لا توجد إعلانات بانتظار المراجعة.
      </div>
    );
  } else {
    content = (
      <div className="grid gap-3">
        {listings.map((listing) => (
          <article key={listing.id} className="admin-record">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-bold">{listing.title ?? 'إعلان بدون عنوان'}</h2>
                <span className="rounded-md bg-secondary px-2 py-1 text-[11px] font-semibold text-primary">
                  بانتظار المراجعة
                </span>
              </div>
              <p className="mt-2 line-clamp-2 text-sm leading-7 text-muted-foreground">
                {listing.description ?? 'لا يوجد وصف.'}
              </p>
              <Link className="mt-2 inline-flex items-center gap-2 text-sm text-primary" href={`/admin/listings?listingId=${encodeURIComponent(listing.id)}`}>
                <ExternalLink className="size-4" />عرض الإعلان
              </Link>
              <div className="mt-2 flex flex-wrap gap-3 text-xs text-muted-foreground">
                <span><ListingPrice price={listing.price} priceMode={listing.priceMode} /></span>
                <span>{listing.city ?? 'السعودية'}</span>
                <span>{listing.category}</span>
              </div>
            </div>
            <div className="grid grid-cols-3 gap-2">
              <Button
                variant="outline"
                className="rounded-md"
                disabled={isProcessing}
                onClick={() => onModerate(listing.id, 'approve')}
              >
                <CheckCircle2 className="size-4" />
                اعتماد
              </Button>
              <Button
                variant="outline"
                className="rounded-md"
                disabled={isProcessing}
                onClick={() => onModerate(listing.id, 'reject')}
              >
                <Ban className="size-4" />
                رفض
              </Button>
              <Button
                variant="outline"
                className="rounded-md"
                disabled={isProcessing}
                onClick={() => onModerate(listing.id, 'delete')}
              >
                <Trash2 className="size-4" />
                حذف
              </Button>
            </div>
          </article>
        ))}
      </div>
    );
  }

  return (
    <section id="pending-listings" className="admin-section">
      <div className="mb-4 flex items-center gap-2 text-sm font-bold">
        <ShieldCheck className="size-4 text-primary" />
        إعلانات تحتاج مراجعة
      </div>
      {content}
    </section>
  );
}

type ReportNavigation = {
  detail: boolean;
  onOpen: () => void;

};

function ReportSummary({ report, title, onOpen }: {
  report: ReportRecord | UserReportRecord;
  title: string;
  onOpen: () => void;
}) {
  const listing = 'listingId' in report;
  const query = new URLSearchParams({
    reportId: report.id, sourceType: listing ? 'Report' : 'UserReport', source: 'list',
  });
  return (
    <Link prefetch={false} href={`/admin/moderation?${query}`} onNavigate={onOpen}
      className="flex min-w-0 items-center gap-3 rounded-md border px-3 py-2 text-sm hover:bg-muted focus-visible:ring-2">
      <div className="min-w-0 flex-1">
        <h2 className="truncate font-bold">{title}</h2>
        <p className="truncate text-xs text-muted-foreground">
          {reasonLabel(report.reason) && reasonLabel(report.reason)+' · '}<time dateTime={report.createdAt}>{new Date(report.createdAt).toLocaleString('ar-SA')}</time>
        </p>
      </div>
      {listing && !!report.count && report.count>1 && <span className="rounded-md bg-primary/10 px-2 py-1 text-xs font-bold text-primary">
        {report.count.toLocaleString('ar-SA')} بلاغ</span>}
      <span data-admin-status={report.status} className="rounded-md px-2 py-1 text-xs">{formatReportStatus(report.status)}</span>
      <span className="text-xs font-semibold text-primary">عرض التفاصيل</span>
    </Link>
  );
}

function ReportHeader({ report,title }: {report: ReportRecord|UserReportRecord; title: string}) {
  const params = useSearchParams();
  const query = new URLSearchParams(params.toString());
  query.set('view','evidence');
  return <>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        <h2 className="wrap-anywhere text-base font-bold">{title}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{[reasonLabel(report.reason),caseDate(report.createdAt)].filter(Boolean).join(' · ')}</p>
      </div>
      <span data-admin-status={report.status} className="rounded-md px-2 py-1 text-xs font-semibold">
        {formatReportStatus(report.status)}
        {'resolution' in report && report.resolution && ' · '+formatUserReportResolution(report.resolution)}
      </span>
    </div>
    {report.details && <p className="whitespace-pre-wrap rounded-md bg-background p-3 text-sm leading-7 wrap-anywhere">{report.details}</p>}
    <Button asChild className="min-h-12 w-full text-base font-bold sm:w-fit sm:min-w-72">
      <Link replace href={'/admin/moderation?'+query} prefetch={false}><ShieldCheck className="size-5"/>فتح ملف الأدلة والخطاب</Link>
    </Button>
  </>;
}

function Statements({report}: {report:ReportRecord}) {
  const [limit,setLimit] = useState(15);
  if (!report.statements || report.statements.length<2) return null;
  return <details className="admin-disclosure">
    <summary>جميع بلاغات هذا الإعلان ({report.statements.length.toLocaleString('ar-SA')})</summary>
    <div className="admin-disclosure-body grid gap-2">
      {report.statements.slice(0,limit).map(r=><Link replace key={r.id} prefetch={false} aria-current={report.id===r.id?'page':undefined}
        href={'/admin/moderation?sourceType=Report&source=list&reportId='+encodeURIComponent(r.id)}
        className="grid gap-1 rounded-md border p-3 text-sm hover:bg-muted aria-[current=page]:border-primary">
        <span className="font-bold">{[reasonLabel(r.reason),formatReportStatus(r.status),caseDate(r.createdAt)].filter(Boolean).join(' · ')}</span>
        {r.details && <span className="wrap-anywhere">{r.details}</span>}
        <span className="text-xs text-primary">{report.id===r.id?'البلاغ الحالي':r.sameVersion?'عرض البلاغ · نفس نسخة الإعلان':'عرض البلاغ ونسخته المحفوظة'}</span>
      </Link>)}
      {report.statements.length>limit && <Button variant="outline" onClick={()=>setLimit(limit+20)}>المزيد</Button>}
    </div>
  </details>;
}

function ListingReportsSection({
  reports,
  isLoading,
  processingTargetId,
  navigation,
  canManageEvidence,
  onResolve,
}: Readonly<{
  reports: ReportRecord[];
  isLoading: boolean;
  processingTargetId: string | null;
  navigation: ReportNavigation;
  canManageEvidence: boolean;
  onResolve: (report: ReportRecord, action: ListingReportAction) => void;
}>) {
  const [selectedKey,setSelectedKey] = useState('');
  let content;

  if (isLoading && reports.length === 0) {
    content = (
      <div className="grid min-h-56 place-items-center text-sm text-muted-foreground">
        جار تحميل البلاغات...
      </div>
    );
  } else if (reports.length === 0) {
    content = (
      <div className="grid min-h-56 place-items-center rounded-md border border-dashed text-sm text-muted-foreground">
        لا توجد بلاغات.
      </div>
    );
  } else {
    content = (
      <div className="grid gap-3">
        {reports.map((report) => {
          if (!navigation.detail) return <ReportSummary key={report.id} report={report}
            title={report.listing?.title || 'إعلان غير متاح'} onOpen={navigation.onOpen} />;
          const hasActiveListing =
            Boolean(report.listing) && report.listing?.status !== 'deleted';

          const batch = report.groupKey && selectedKey===report.groupKey;
          const decide = (action:ListingReportAction)=>onResolve({...report,groupKey:batch?report.groupKey:undefined},action);
          return (
            <article key={report.id} className="admin-record">
              <ReportHeader report={report} title={report.listing?.title || 'بلاغ إعلان'}/>
              <Statements key={report.id} report={report}/>
              {canManageEvidence && report.listing?.sellerId && <Link className="text-sm font-semibold text-primary underline"
                href={'/admin/users?userId='+encodeURIComponent(report.listing.sellerId)}>عرض حساب المعلن</Link>}
              {report.status==='open' && report.groupKey && <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={Boolean(batch)} onChange={e=>setSelectedKey(e.target.checked?report.groupKey!:'')}/>
                تطبيق القرار على البلاغات المفتوحة عن النسخة نفسها ({report.statements?.filter(r=>r.sameVersion && r.status==='open').length.toLocaleString('ar-SA')})
              </label>}
              {report.status === 'open' && (
                <div className="admin-actions">
                  <Button variant="outline" disabled={Boolean(processingTargetId)} onClick={()=>decide('review')}>
                    <ShieldCheck className="size-4"/>توثيق المراجعة
                  </Button>
                  {hasActiveListing && report.listing && (
                    <Button asChild variant="outline" className="rounded-md">
                      <Link
                        href={`/admin/listings?listingId=${encodeURIComponent(report.listing.id)}`}
                        target="_blank"
                      >
                        <ExternalLink className="size-4" />
                        فتح الإعلان
                      </Link>
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    className="rounded-md"
                    disabled={Boolean(processingTargetId)}
                    onClick={() => decide('dismiss')}
                  >
                    <BadgeCheck className="size-4" />
                    رفض البلاغ
                  </Button>
                  {hasActiveListing && (
                    <Button
                      variant="outline"
                      className="rounded-md"
                      disabled={Boolean(processingTargetId)}
                      onClick={() => decide('reject_listing')}
                    >
                      <Ban className="size-4" />
                      رفض الإعلان
                    </Button>
                  )}
                  {hasActiveListing && (
                    <Button
                      variant="outline"
                      className="rounded-md text-destructive hover:bg-(--admin-danger-background)"
                      disabled={Boolean(processingTargetId)}
                      onClick={() => decide('delete_listing')}
                    >
                      <Trash2 className="size-4" />
                      حذف الإعلان
                    </Button>
                  )}
                </div>
              )}
            </article>
          );
        })}
      </div>
    );
  }

  return (
    <section id="listing-reports" className="admin-section">
      <div className="mb-4 flex items-center gap-2 text-sm font-bold">
        <Flag className="size-4 text-primary" />
        بلاغات الإعلانات
      </div>
      {content}
    </section>
  );
}

function UserReportsSection({
  section,
  userReports,
  processingTargetId,
  canViewAccounts,
  navigation,
  onModerate,
}: Readonly<{
  section: (typeof userReportSections)[number];
  userReports: UserReportRecord[];
  processingTargetId: string | null;
  canViewAccounts: boolean;
  navigation: ReportNavigation;
  onModerate: (reportId: string, action: UserReportResolution) => void;
}>) {
  let content;

  if (userReports.length === 0) {
    content = (
      <div className="grid min-h-32 place-items-center rounded-md border border-dashed text-sm text-muted-foreground">
        {section.empty}
      </div>
    );
  } else {
    content = (
      <div className="grid gap-3">
        {userReports.map((report) => {
          const title = section.kind === 'Profile'
            ? report.targetUser?.name || 'حساب المعلن'
            : report.conversation?.listing?.id ? 'محادثة الإعلان '+report.conversation.listing.id : 'بلاغ محادثة';
          if (!navigation.detail) return <ReportSummary key={report.id} report={report} title={title} onOpen={navigation.onOpen} />;
          return (
          <article key={report.id} className="admin-record">
            <ReportHeader report={report} title={title}/>
            {canViewAccounts && <div className="flex flex-wrap gap-3">
              {report.reporterId && <Button asChild variant="outline"><Link href={'/admin/users?userId='+encodeURIComponent(report.reporterId)}>
                <Users className="size-4"/>عرض حساب المبلّغ</Link></Button>}
              {report.targetUserId && <Button asChild variant="outline"><Link href={'/admin/users?userId='+encodeURIComponent(report.targetUserId)}>
                <Users className="size-4"/>عرض الحساب المبلّغ عنه</Link></Button>}
            </div>}
            {report.status === 'open' && (
              <div className="admin-actions">
                <Button
                  variant="outline"
                  className="rounded-md"
                  disabled={Boolean(processingTargetId)}
                  onClick={() => onModerate(report.id, 'dismiss')}
                >
                  <BadgeCheck className="size-4" />
                  رفض البلاغ
                </Button>
                <Button
                  variant="outline"
                  className="rounded-md"
                  disabled={Boolean(processingTargetId)}
                  onClick={() => onModerate(report.id, 'review')}
                >
                  <ShieldCheck className="size-4" />
                  توثيق المراجعة
                </Button>
                <Button
                  variant="outline"
                  className="rounded-md text-(color:--admin-warning) hover:bg-(--admin-warning-background)"
                  disabled={Boolean(processingTargetId)}
                  onClick={() => onModerate(report.id, 'warn')}
                >
                  <Flag className="size-4" />
                  تسجيل تحذير إداري
                </Button>
                {report.conversation && <Button
                  variant="outline"
                  className="rounded-md text-destructive hover:bg-(--admin-danger-background)"
                  disabled={Boolean(processingTargetId)}
                  onClick={() => onModerate(report.id, 'restrict')}
                >
                  <Ban className="size-4" />
                  تقييد التواصل وإغلاق المحادثة
                </Button>}
              </div>
            )}
          </article>
          );
        })}
      </div>
    );
  }

  return (
    <section id={section.id} className="admin-section">
      <div className="mb-4 flex items-center gap-2 text-sm font-bold">
        {section.kind === 'Profile' ? <Users className="size-4 text-primary" /> : <MessageCircle className="size-4 text-primary" />}
        {section.title}
      </div>
      {content}
    </section>
  );
}

function AdminModerationPageContent() {
  const params = useSearchParams();
  const focusedReportId = params.get('reportId') ?? '';
  const focusedSource = params.get('sourceType') ?? '';
  const [filters, setFilters] = useState<Filters>(() => {
    const initial = linkedFilters(params, ['type', 'status', 'listingId', 'reporterId', 'targetUserId']);
    // Old bookmarks must still show retained profile reports under "all".
    if (initial.type === 'Profile' || initial.type === 'UserReport') delete initial.type;
    return initial;
  });
  const search = new URLSearchParams(filters).toString();
  const reportsOnly = Boolean(focusedReportId || search);
  const selectedType = focusedReportId ? focusedSource : filters.type;
  const showListingReports = !selectedType || selectedType === 'Report';
  const router = useRouter();
  const {
    adminAccessRole,
    adminAccessNotice,
    isAdminAccessAllowed,
    verifyAdminAccess,
  } = useAdminAccess('moderator');
  const [queue, setQueue] = useState<ModerationQueue>({
    listings: [],
    reports: [],
    userReports: [],
  });
  const showPending = !reportsOnly || queue.listings.length > 0;
  const returnToList = useRef<{ pages: number; top: number; search: string } | null>(null);
  const userSections = useMemo(() => {
    if (selectedType === 'Report') return [];
    const groups: Record<ReturnType<typeof userReportKind>, UserReportRecord[]> = { Conversation: [], Profile: [] };
    for (const report of queue.userReports) groups[userReportKind(report)].push(report);
    return userReportSections.filter(({ kind }) =>
      selectedType === kind || ((!selectedType || selectedType === 'UserReport') && groups[kind].length > 0)
    ).map(section => ({ section, rows: groups[section.kind] }));
  }, [queue.userReports, selectedType]);
  const [nextPage, setNextPage] = useState(1);
  const [notice, setNotice] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [processingTargetId, setProcessingTargetId] = useState<string | null>(null);
  const [pendingModerationConfirm, setPendingModerationConfirm] = useState<{
    title: string;
    description: string;
    tone?: 'default' | 'danger' | 'success';
    onConfirm: () => void;
  } | null>(null);
  const { begin: beginQueueLoad, invalidate: invalidateQueueLoad } = useAdminRequest(
    isAdminAccessAllowed, JSON.stringify([focusedReportId, focusedSource, search]),
  );
  const { begin: beginModerationMutation } = useAdminRequest(
    isAdminAccessAllowed, JSON.stringify([focusedReportId, focusedSource, search]),
  );

  const openReportsCount = useMemo(
    () =>
      queue.reports.filter((report) => report.status === 'open').length +
      queue.userReports.filter((report) => report.status === 'open').length,
    [queue.reports, queue.userReports],
  );
  const hasMoreQueue =
    Boolean(queue.pagination?.listings.hasMore) ||
    Boolean(queue.pagination?.reports.hasMore) ||
    Boolean(queue.pagination?.userReports.hasMore);
  const canDeleteReports =
    adminAccessRole === 'owner' ||
    adminAccessRole === 'admin' ||
    adminAccessRole === 'moderator';

  const refreshQueue = useCallback(async (page = 1) => {
    const request = beginQueueLoad();
    setIsLoading(true);
    setNotice('');

    try {
      if (!(await verifyAdminAccess())) {
        if (!request.isCurrent()) return;
        setQueue({ listings: [], reports: [], userReports: [] });
        return;
      }
      if (!request.isCurrent()) return;

      const params = new URLSearchParams(focusedReportId
        ? { reportId: focusedReportId, sourceType: focusedSource } : search);
      const headers = contactSearchHeaders('moderation', params);
      const response = await fetch(`/api/admin/moderation?page=${page}&limit=20${params.size ? '&' + params : ''}`, {
        headers,
        cache: 'no-store',
        signal: request.signal,
      });
      if (!request.isCurrent()) return;

      if (response.status === 401) {
        router.push(adminSignInHref('/admin/moderation'));
        return;
      }

      if (response.status === 403) {
        setNotice(Object.keys(headers).length ? 'البحث برقم الجوال متاح للمالك والمدير فقط.' : 'هذه الصفحة مخصصة للمسؤول فقط.');
        setQueue({ listings: [], reports: [], userReports: [] });
        return;
      }

      if (!response.ok) {
        setNotice('تعذر تحميل طابور المراجعة.');
        return;
      }

      const payload = (await response.json()) as ModerationQueue;
      if (!request.isCurrent()) return;

      setQueue((currentQueue) =>
        page === 1
          ? payload
          : {
              ...payload,
              listings: [...currentQueue.listings, ...payload.listings.filter(row => !currentQueue.listings.some(existing => existing.id === row.id))],
              reports: [...currentQueue.reports, ...payload.reports.filter(row => !currentQueue.reports.some(existing => existing.listingId === row.listingId))],
              userReports: [
                ...currentQueue.userReports,
                ...(payload.userReports ?? []).filter(row => !currentQueue.userReports.some(existing => existing.id === row.id)),
              ],
            },
      );
      setNextPage(page + 1);
      return true;
    } catch {
      if (request.isCurrent()) setNotice('تعذر الاتصال لتحميل البلاغات. حاول مجددًا.');
    } finally {
      if (request.isCurrent()) setIsLoading(false);
    }
  }, [router, verifyAdminAccess, focusedReportId, focusedSource, search, beginQueueLoad, setIsLoading, setNotice, setQueue, setNextPage]);

  useEffect(() => {
    document.documentElement.lang = 'ar';
    document.documentElement.dir = 'rtl';

    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setPendingModerationConfirm(null);
      setProcessingTargetId(null);
      // Only a change of scope clears the list. Background updates keep open evidence intact.
      setQueue({ listings: [], reports: [], userReports: [] });
      setNextPage(1);
      if (!isAdminAccessAllowed) {
        returnToList.current = null;
        return;
      }
      const restore = focusedReportId ? null : returnToList.current;
      if (!focusedReportId) returnToList.current = null;
      void (async () => {
        if (!await refreshQueue()) return;
        if (cancelled || !restore || restore.search !== search) return;
        for (let page = 2; page <= restore.pages && !cancelled; page++) {
          if (!await refreshQueue(page)) break;
        }
        requestAnimationFrame(() => { if (!cancelled) window.scrollTo(0, restore.top); });
      })();
    });

    return () => {
      cancelled = true;
    };
  }, [isAdminAccessAllowed, refreshQueue, focusedReportId, search]);

  useSmartstoreRealtime({
    enabled: isAdminAccessAllowed,
    fallbackIntervalMs: 4000,
    eventTypes: [
      'moderation_updated',
      'ad_status_changed',
      'ad_deleted',
      'ad_updated',
      'maintenance_cleanup',
    ],
    onEvent: () => {
      void refreshQueue(1);
    },
    onResync: ({ reason }) => {
      if (reason === 'event') {
        return;
      }

      return refreshQueue(1).then(() => undefined);
    },
  });

  const queueLoadMoreRef = useInfiniteScroll({
    enabled: hasMoreQueue,
    isLoading,
    onLoadMore: () => {
      void refreshQueue(nextPage);
    },
  });

  const moderateListing = useCallback(
    async (listingId: string, action: ListingModerationAction) => {
      const request = beginModerationMutation();
      invalidateQueueLoad();
      setIsLoading(false);
      setProcessingTargetId(listingId);
      setNotice('');
      try {
        const response = await fetch(`/api/admin/moderation/listings/${listingId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action }),
        });
        if (!request.isCurrent()) return;
        if (!response.ok) {
          if (response.status === 404) {
            await refreshQueue(1);
            if (request.isCurrent()) setNotice('الإعلان لم يعد متاحًا. حُدّثت قائمة المراجعة.');
          } else {
            setNotice('تعذر تنفيذ إجراء المراجعة على الإعلان.');
          }
          return;
        }
        await refreshQueue(1);
        if (request.isCurrent()) setNotice('تم تنفيذ إجراء المراجعة على الإعلان.');
      } catch {
        if (request.isCurrent()) setNotice('تعذر تأكيد نتيجة الإجراء. حدّث القائمة للتحقق قبل المحاولة مجددًا.');
      } finally {
        if (request.isCurrent()) setProcessingTargetId(null);
      }
    },
    [refreshQueue, beginModerationMutation, invalidateQueueLoad, setProcessingTargetId, setIsLoading, setNotice],
  );

  const moderateReport = useCallback(
    async (reportId: string, action: ListingReportAction, groupKey?:string) => {
      const request = beginModerationMutation();
      invalidateQueueLoad();
      setIsLoading(false);
      setProcessingTargetId(reportId);
      setNotice('');
      try {
        const response = await fetch(`/api/admin/moderation/reports/${reportId}`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, groupKey }),
        });
        if (!request.isCurrent()) return;
        if (!response.ok) {
          if (response.status === 409) {
            await refreshQueue(1);
            if (request.isCurrent()) setNotice(groupKey ? 'تغيّرت حالة البلاغات. راجع التحديد مرة أخرى قبل تنفيذ القرار.' : 'عولج هذا البلاغ مسبقًا. لم يُنفذ الإجراء على الإعلان.');
          } else {
            setNotice(response.status === 404
              ? 'البلاغ أو الإعلان المرتبط به لم يعد متاحًا. حدّث القائمة.'
              : 'تعذر تنفيذ إجراء البلاغ. حاول مجددًا.');
          }
          return;
        }
        await refreshQueue(1);
        if (request.isCurrent()) setNotice('تم تنفيذ إجراء البلاغ.');
      } catch {
        if (request.isCurrent()) setNotice('تعذر تأكيد نتيجة الإجراء. حدّث القائمة للتحقق قبل المحاولة مجددًا.');
      } finally {
        if (request.isCurrent()) setProcessingTargetId(null);
      }
    },
    [refreshQueue, beginModerationMutation, invalidateQueueLoad, setProcessingTargetId, setIsLoading, setNotice],
  );

  const moderateUserReport = useCallback(
    async (
      reportId: string,
      action: UserReportResolution,
      skipConfirm = false,
    ) => {
      const confirmationMessage = getUserReportConfirmationMessage(action);

      if (confirmationMessage && !skipConfirm) {
        setPendingModerationConfirm({
          title: 'تأكيد إجراء البلاغ',
          description: confirmationMessage,
          tone:
            action === 'dismiss' || action === 'review' ? 'default' : 'danger',
          onConfirm: () => {
            setPendingModerationConfirm(null);
            void moderateUserReport(reportId, action, true);
          },
        });
        return;
      }

      const request = beginModerationMutation();
      invalidateQueueLoad();
      setIsLoading(false);
      setProcessingTargetId(reportId);
      setNotice('');
      try {
        const response = await fetch(
          `/api/admin/moderation/user-reports/${reportId}`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action }),
          },
        );
        if (!request.isCurrent()) return;
        if (!response.ok) {
          if (response.status === 409 || response.status === 404) {
            await refreshQueue(1);
            if (request.isCurrent()) setNotice(response.status === 409
              ? 'عولج البلاغ مسبقًا. لم يُنفذ إجراء جديد.'
              : 'البلاغ لم يعد متاحًا. حُدّثت القائمة.');
          } else {
            setNotice('تعذر تنفيذ إجراء البلاغ. حاول مجددًا.');
          }
          return;
        }
        await refreshQueue(1);
        if (request.isCurrent()) setNotice('تم تنفيذ إجراء البلاغ.');
      } catch {
        if (request.isCurrent()) setNotice('تعذر تأكيد نتيجة الإجراء. حدّث القائمة للتحقق قبل المحاولة مجددًا.');
      } finally {
        if (request.isCurrent()) setProcessingTargetId(null);
      }
    },
    [refreshQueue, beginModerationMutation, invalidateQueueLoad, setProcessingTargetId, setIsLoading, setNotice],
  );

  const deleteClosedReport = useCallback(
    async (
      reportId: string,
      reportType: 'listing' | 'conversation',
      skipConfirm = false,
    ) => {
      if (!skipConfirm) {
        setPendingModerationConfirm({
          title: 'تأكيد حذف البلاغ',
          description: 'سيتم حذف البلاغ المغلق نهائيًا.',
          tone: 'danger',
          onConfirm: () => {
            setPendingModerationConfirm(null);
            void deleteClosedReport(reportId, reportType, true);
          },
        });
        return;
      }

      const request = beginModerationMutation();
      invalidateQueueLoad();
      setIsLoading(false);
      setProcessingTargetId(reportId);
      setNotice('');
      try {
        const reportPath =
          reportType === 'conversation' ? 'user-reports' : 'reports';
        const response = await fetch(
          `/api/admin/moderation/${reportPath}/${reportId}`,
          { method: 'DELETE' },
        );
        if (!request.isCurrent()) return;

        if (response.status === 409) {
          const payload = await response.json().catch(() => null) as { message?: string } | null;
          if (!request.isCurrent()) return;
          setNotice(payload?.message ?? 'لا يمكن حذف البلاغ قبل إغلاقه.');
          return;
        }

        if (response.status === 404) {
          await refreshQueue(1);
          if (request.isCurrent()) setNotice('البلاغ لم يعد متاحًا. حُدّثت القائمة.');
          return;
        }

        if (!response.ok) {
          setNotice('تعذر حذف البلاغ. تحقق من الصلاحية وحالة البلاغ.');
          return;
        }

        await refreshQueue(1);
        if (request.isCurrent()) setNotice('تم حذف البلاغ.');
      } catch {
        if (request.isCurrent()) setNotice('تعذر تأكيد نتيجة الإجراء. حدّث القائمة للتحقق قبل المحاولة مجددًا.');
      } finally {
        if (request.isCurrent()) setProcessingTargetId(null);
      }
    },
    [refreshQueue, beginModerationMutation, invalidateQueueLoad, setProcessingTargetId, setIsLoading, setNotice],
  );

  const resolveReport = useCallback(
    async (
      report: ReportRecord,
      action: ListingReportAction,
      skipConfirm = false,
    ) => {
      if (action !== 'dismiss' && action !== 'review' && !report.listing) {
        setNotice('الإعلان المرتبط بهذا البلاغ لم يعد متاحًا. يمكنك رفض البلاغ وإغلاقه.');
        return;
      }

      const confirmationMessage = (report.groupKey ? 'سيشمل القرار جميع البلاغات المفتوحة المحددة عن النسخة نفسها. ' : '') + getListingReportConfirmMessage(action);

      if (confirmationMessage && !skipConfirm) {
        setPendingModerationConfirm({
          title: 'تأكيد إجراء البلاغ',
          description: confirmationMessage,
          tone: action === 'dismiss' ? 'default' : 'danger',
          onConfirm: () => {
            setPendingModerationConfirm(null);
            void resolveReport(report, action, true);
          },
        });
        return;
      }

      // The existing report endpoint commits its decision and any listing
      // action together; never mutate the listing before claiming the report.
      await moderateReport(report.id, action, report.groupKey);
    },
    [moderateReport],
  );

  const selected = (focusedSource === 'Report' ? queue.reports : queue.userReports)
    .find(row => row.id === focusedReportId);
  const navigation: ReportNavigation = {
    detail: Boolean(focusedReportId),
    onOpen: () => {
      returnToList.current = { pages: Math.max(1, nextPage - 1), top: window.scrollY, search };
    },
  };
  if (focusedReportId && params.get('view')==='evidence' && isAdminAccessAllowed) {
    const back = new URLSearchParams(params.toString());
    back.delete('view');
    return <main className="min-h-screen bg-background text-foreground" dir="rtl">
      <div className="admin-page smartstore-stable-content">
        <AdminPageHeading title="ملف الأدلة والخطاب"/>
        <div className="admin-notice flex flex-wrap justify-between gap-2">
          <span>{focusedSource==='Report'?'بلاغ إعلان':selected && 'targetUserId' in selected && userReportKind(selected)==='Conversation'?'بلاغ محادثة':'تفاصيل البلاغ'}</span>
          <Link replace className="text-primary underline" href={'/admin/moderation?'+back}>العودة إلى تفاصيل البلاغ</Link>
        </div>
        {selected ? <EvidencePanel key={focusedReportId+focusedSource+adminAccessRole} reportId={focusedReportId}
          sourceType={focusedSource==='Report'?'Report':'UserReport'}
          status={selected.status} statements={'listingId' in selected ? selected.statements : undefined}
          chat={'targetUserId' in selected && Boolean(selected.conversationId)}
          canManage={adminAccessRole==='owner'||adminAccessRole==='admin'} onChange={()=>void refreshQueue(1)}/>
          : <p>{notice || (isLoading?'جارٍ فتح البلاغ…':'البلاغ غير متاح.')}</p>}
      </div>
    </main>;
  }
  return (
    <main className="min-h-screen smartstore-stable-page bg-background text-foreground" dir="rtl">
      <FloatingActionNotice
        closeLabel="إغلاق نتيجة إجراء المراجعة"
        message={notice}
        onDismiss={() => setNotice('')}
        open={Boolean(notice)}
        tone={notice.startsWith('تم') ? 'success' : 'danger'}
      />
      <ActionConfirmDialog
        confirmLabel="تنفيذ الإجراء"
        description={pendingModerationConfirm?.description ?? ''}
        loading={Boolean(processingTargetId)}
        loadingText="جاري التنفيذ..."
        onCancel={() => setPendingModerationConfirm(null)}
        onConfirm={() => pendingModerationConfirm?.onConfirm()}
        open={Boolean(pendingModerationConfirm)}
        title={pendingModerationConfirm?.title ?? 'تأكيد الإجراء'}
        tone={pendingModerationConfirm?.tone ?? 'default'}
      />
      <div className="admin-page smartstore-stable-content">
        <AdminPageHeading title={focusedReportId ? 'تفاصيل البلاغ' : 'البلاغات والأدلة'} />
        {focusedReportId && (
          <div className="admin-notice flex flex-wrap justify-between gap-3">
            <span>{params.get('source') === 'calendar' ? 'البلاغ المحدد من التقويم'
              : params.get('source') === 'list' ? 'البلاغ المحدد' : 'البلاغ المحدد من الإشعارات'}</span>
            {params.get('source') === 'list' ?
              <Link href="/admin/moderation" prefetch={false} className="text-primary underline"
                onNavigate={event => { if (returnToList.current) { event.preventDefault(); router.back(); } }}>
                العودة إلى البلاغات
              </Link> :
              <Link href="/admin/moderation" prefetch={false} className="text-primary underline">عرض كل البلاغات</Link>}
          </div>
        )}

        {(adminAccessNotice || notice) && (
          <div className="rounded-md border bg-card px-4 py-3 text-sm text-muted-foreground shadow-sm">
            {adminAccessNotice || notice}
          </div>
        )}

        {!focusedReportId && <RecordFilters label="تصفية البلاغات" values={filters} onApply={setFilters} instant={['type']}
          primary={[
            { name: 'query', label: 'بحث في البلاغات', type: 'search', placeholder: adminAccessRole === 'moderator' ? 'معرّف أو سبب أو تفاصيل البلاغ' : 'رقم جوال أحد الطرفين أو معرّف أو سبب أو تفاصيل البلاغ' },
            { name: 'status', label: 'حالة البلاغ', options: { '': 'كل الحالات', ...reportLabels } },
            { name: 'type', label: 'نوع البلاغ', options: {
              '': 'كل الأنواع', Report: 'بلاغات الإعلانات',
              Conversation: 'بلاغات المحادثات',
            } },
            { name: 'sort', label: 'الترتيب داخل كل قسم', options: { '': 'الترتيب المعتاد', newest: 'الأحدث إنشاءً', oldest: 'الأقدم إنشاءً', updated: 'آخر تحديث' } },
          ]}
          extra={[
            { name: 'reason', label: 'سبب البلاغ' }, ...dateFields,
            { name: 'listingId', label: 'معرّف الإعلان المطابق' },
            { name: 'reporterId', label: adminAccessRole === 'moderator' ? 'معرّف مقدّم البلاغ' : 'معرّف مقدّم البلاغ أو رقم جواله' },
            { name: 'targetUserId', label: adminAccessRole === 'moderator' ? 'معرّف المبلّغ عنه أو صاحب الإعلان' : 'معرّف المبلّغ عنه أو صاحب الإعلان أو رقم جواله' },
          ]} dateHint="تاريخ تقديم البلاغ" />}
        {isAdminAccessAllowed && !reportsOnly && <ListingVideosPanel />}
        {!focusedReportId && <>
        <section className="admin-statistics sm:grid-cols-3">
          {showPending && <div>
            <div className="text-xs text-muted-foreground">إعلانات تنتظر المراجعة</div>
            <div className="mt-1 text-2xl font-bold">{queue.totals?.pending ?? queue.listings.length}</div>
          </div>}
          <div>
            <div className="text-xs text-muted-foreground">بلاغات مفتوحة</div>
            <div className="mt-1 text-2xl font-bold">{queue.totals?.open ?? openReportsCount}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">إجمالي البلاغات</div>
            <div className="mt-1 text-2xl font-bold">
              {queue.totals?.reports ?? (queue.reports.length + queue.userReports.length)}
            </div>
          </div>
        </section>

        <nav className="admin-section-nav" aria-label="أقسام المراجعة">
          {showListingReports && <a href="#listing-reports">بلاغات الإعلانات</a>}
          {userSections.map(({ section }) => <a key={section.id} href={`#${section.id}`}>{section.title}</a>)}
          {showPending && <a href="#pending-listings">إعلانات تحتاج مراجعة</a>}
        </nav>
        {!queue.totals && <p className="text-xs text-muted-foreground">الإحصاءات للسجلات المحمّلة في هذه الصفحة.</p>}
        </>}
        {showListingReports && <div className="grid gap-6">
          <ListingReportsSection
            reports={queue.reports}
            isLoading={isLoading}
            processingTargetId={processingTargetId}
            navigation={navigation}
            canManageEvidence={adminAccessRole === 'owner' || adminAccessRole === 'admin'}
            onResolve={(report, action) => void resolveReport(report, action)}
          />
        </div>}
        {focusedReportId && focusedSource === 'UserReport' && !isLoading && !notice && !userSections.length && (
          <p className="admin-notice">البلاغ المحدد غير متاح.</p>
        )}
        {userSections.map(({ section, rows }) => <UserReportsSection
          key={section.id}
          section={section}
          userReports={rows}
          processingTargetId={processingTargetId}
          canViewAccounts={
            adminAccessRole === 'owner' || adminAccessRole === 'admin'
          }
          navigation={navigation}
          onModerate={(reportId, action) => void moderateUserReport(reportId, action)}
        />)}
        {selected && selected.status !== 'open' && canDeleteReports && (
          <div className="admin-section flex flex-wrap items-center justify-between gap-3">
            {queue.deletionBlocked && <p className="text-sm text-muted-foreground">{queue.deletionBlocked}</p>}
            <Button variant="outline" className="text-destructive" disabled={Boolean(processingTargetId || queue.deletionBlocked || isLoading)}
              onClick={() => void deleteClosedReport(selected.id, focusedSource === 'Report' ? 'listing' : 'conversation')}>
              <Trash2 className="size-4" /> حذف البلاغ
            </Button>
          </div>
        )}
        {showPending && <SensitiveListingsSection
          listings={queue.listings}
          isLoading={isLoading}
          isProcessing={Boolean(processingTargetId)}
          onModerate={(listingId, action) => void moderateListing(listingId, action)}
        />}
        {!focusedReportId && hasMoreQueue && (
          <div>
            <div
              ref={queueLoadMoreRef}
              aria-hidden="true"
              className="h-24 w-full"
            />
          </div>
        )}
      </div>
    </main>
  );
}

export default function AdminModerationPage() {
  return <Suspense fallback={null}><AdminModerationPageContent /></Suspense>;
}
