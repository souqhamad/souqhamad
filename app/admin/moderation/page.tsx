'use client';

import { adminSignInHref } from '@/lib/auth/admin-sign-in';

import { AdminPageHeading } from '@/components/admin/page-heading';
import { TechnicalDetails } from '@/components/admin/record-details';

import { RecordFilters, dateFields, linkedFilters, type Filters } from '@/components/admin/record-filters';
import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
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
  reporterId: string;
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
  reason: string;
  details?: string;
  status: 'open' | 'reviewed' | 'dismissed';
  resolution?: UserReportResolution;
  createdAt: string;
  reporter?: { id: string; email: string; name: string | null };
  targetUser?: { id: string; email: string; name: string | null };
  conversation: {
    id: string;
    status: string;
    listing: { id: string; title: string | null };
    messages: Array<{
      id: string;
      senderId: string;
      body: string;
      status: string;
      createdAt: string;
    }>;
  } | null;
};

type ModerationQueue = {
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

type ListingReportAction = 'dismiss' | 'reject_listing' | 'delete_listing';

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

function formatListingReportReason(reason: string) {
  const labels: Record<string, string> = {
    prohibited_item: 'منتج أو محتوى غير مسموح',
    fraud: 'احتيال أو نصب',
    counterfeit: 'منتج مقلّد',
    wrong_category: 'تصنيف غير صحيح',
    misleading_images: 'صور مضلّلة',
    abusive_content: 'محتوى مسيء',
    other: 'سبب آخر',
  };

  return labels[reason] ?? reason;
}

function formatConversationReportReason(reason: string) {
  const labels: Record<string, string> = {
    conversation_report: 'بلاغ من المحادثة',
    conversation_block: 'حجب من المحادثة',
  };

  return labels[reason] ?? reason;
}

function getUserReportConfirmationMessage(action: UserReportResolution) {
  const messages: Partial<Record<UserReportResolution, string>> = {
    close_conversation:
      'سيتم إغلاق المحادثة ومنع استمرار التواصل بين الطرفين. هل تريد المتابعة؟',
    restrict: 'سيتم منع التواصل بين الطرفين وإغلاق البلاغ. هل تريد المتابعة؟',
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

function ListingReportsSection({
  reports,
  isLoading,
  processingTargetId,
  canDeleteReports,
  canManageEvidence,
  onResolve,
  onDelete,
}: Readonly<{
  reports: ReportRecord[];
  isLoading: boolean;
  processingTargetId: string | null;
  canDeleteReports: boolean;
  canManageEvidence: boolean;
  onResolve: (report: ReportRecord, action: ListingReportAction) => void;
  onDelete: (reportId: string) => void;
}>) {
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
          const hasActiveListing =
            Boolean(report.listing) && report.listing?.status !== 'deleted';

          return (
            <article key={report.id} className="admin-record">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base font-bold">
                    {report.listing?.title ?? 'إعلان غير متاح'}
                  </h2>
                  <span data-admin-status={report.status} className="rounded-md px-2 py-1 text-[11px] font-semibold">
                    {formatReportStatus(report.status)}
                  </span>
                </div>
                <p className="mt-2 text-sm leading-7 text-muted-foreground">
                  السبب: {formatListingReportReason(report.reason)}
                </p>
                {report.details && (
                  <p className="mt-1 rounded-md bg-background p-2 text-sm leading-7 text-muted-foreground">
                    {report.details}
                  </p>
                )}
              </div>
              {report.status === 'open' && (
                <div className="admin-actions">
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
                    onClick={() => onResolve(report, 'dismiss')}
                  >
                    <BadgeCheck className="size-4" />
                    رفض البلاغ
                  </Button>
                  {hasActiveListing && (
                    <Button
                      variant="outline"
                      className="rounded-md"
                      disabled={Boolean(processingTargetId)}
                      onClick={() => onResolve(report, 'reject_listing')}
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
                      onClick={() => onResolve(report, 'delete_listing')}
                    >
                      <Trash2 className="size-4" />
                      حذف الإعلان
                    </Button>
                  )}
                </div>
              )}
              {canDeleteReports && report.status !== 'open' && (
                <div className="flex justify-end">
                  <Button
                    variant="outline"
                    className="rounded-md text-destructive hover:bg-(--admin-danger-background)"
                    disabled={Boolean(processingTargetId)}
                    onClick={() => onDelete(report.id)}
                  >
                    <Trash2 className="size-4" />
                    حذف البلاغ
                  </Button>
                </div>
              )}
              <EvidencePanel reportId={report.id} sourceType="Report" canManage={canManageEvidence} />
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
  userReports,
  processingTargetId,
  canViewAccounts,
  canDeleteReports,
  onModerate,
  onDelete,
}: Readonly<{
  userReports: UserReportRecord[];
  processingTargetId: string | null;
  canViewAccounts: boolean;
  canDeleteReports: boolean;
  onModerate: (reportId: string, action: UserReportResolution) => void;
  onDelete: (reportId: string) => void;
}>) {
  const [expandedReportId, setExpandedReportId] = useState<string | null>(null);
  let content;

  if (userReports.length === 0) {
    content = (
      <div className="grid min-h-32 place-items-center rounded-md border border-dashed text-sm text-muted-foreground">
        لا توجد بلاغات محادثات.
      </div>
    );
  } else {
    content = (
      <div className="grid gap-3">
        {userReports.map((report) => {
          const isExpanded = expandedReportId === report.id;
          const messagePreview = report.conversation?.messages.at(0);

          return (
          <article key={report.id} className="admin-record">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h2 className="font-bold">
                  {report.conversation?.listing.title ?? 'محادثة دون إعلان متاح'}
                </h2>
                <p className="mt-1 text-xs text-muted-foreground">
                  السبب: {formatConversationReportReason(report.reason)} · {new Date(report.createdAt).toLocaleString('ar-SA')}
                </p>
              </div>
              <span data-admin-status={report.status} className="rounded-md px-2 py-1 text-[11px] font-semibold">
                {formatReportStatus(report.status)}
                {report.resolution ? ` · ${formatUserReportResolution(report.resolution)}` : ''}
              </span>
            </div>
            {report.details && (
              <p className="rounded-md bg-background p-2 text-sm leading-7 text-muted-foreground">
                {report.details}
              </p>
            )}
            {messagePreview && !isExpanded && (
              <p className="line-clamp-2 text-xs leading-6 text-muted-foreground">
                <span className="font-semibold text-foreground">معاينة: </span>
                {messagePreview.body}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="rounded-md"
                onClick={() =>
                  setExpandedReportId((currentId) =>
                    currentId === report.id ? null : report.id,
                  )
                }
              >
                <MessageCircle className="size-3.5" />
                {isExpanded ? 'إخفاء التفاصيل' : 'عرض التفاصيل'}
              </Button>
              {canDeleteReports && report.status !== 'open' && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="rounded-md text-destructive hover:bg-(--admin-danger-background)"
                  disabled={Boolean(processingTargetId)}
                  onClick={() => onDelete(report.id)}
                >
                  <Trash2 className="size-3.5" />
                  حذف البلاغ
                </Button>
              )}
            </div>
            {isExpanded && (
              <>
            <EvidencePanel reportId={report.id} sourceType="UserReport" canManage={canViewAccounts} />
            <div className="grid gap-2 sm:grid-cols-2">
              <div className="min-w-0 border-s-2 ps-3 text-xs leading-6">
                <div className="font-bold">المبلّغ</div>
                <div>{report.reporter?.name ?? 'دون اسم'}</div>
                <div className="break-all text-muted-foreground">{report.reporter?.email ?? report.reporterId}</div>
                <TechnicalDetails title="معرّف المبلّغ" value={{ id: report.reporterId }} />
                {canViewAccounts && (
                  <Button asChild size="sm" variant="outline" className="mt-2 w-full rounded-md">
                    <Link href={`/admin/users?userId=${encodeURIComponent(report.reporterId)}`}>
                      <Users className="size-3.5" />
                      عرض حساب المبلّغ
                    </Link>
                  </Button>
                )}
              </div>
              <div className="min-w-0 border-s-2 ps-3 text-xs leading-6">
                <div className="font-bold">المبلّغ عنه</div>
                <div>{report.targetUser?.name ?? 'دون اسم'}</div>
                <div className="break-all text-muted-foreground">{report.targetUser?.email ?? report.targetUserId}</div>
                <TechnicalDetails title="معرّف المبلّغ عنه" value={{ id: report.targetUserId }} />
                {canViewAccounts && (
                  <Button asChild size="sm" variant="outline" className="mt-2 w-full rounded-md">
                    <Link href={`/admin/users?userId=${encodeURIComponent(report.targetUserId)}`}>
                      <Users className="size-3.5" />
                      عرض الحساب المبلّغ عنه
                    </Link>
                  </Button>
                )}
              </div>
            </div>
            {report.conversation?.messages.length ? (
              <div className="admin-scroll-records border-t pt-3">
                <div className="text-xs font-bold">آخر الرسائل المرتبطة بالبلاغ</div>
                {report.conversation.messages.map((message) => (
                  <div key={message.id} className="rounded bg-background px-2 py-1.5 text-xs">
                    <span className="font-semibold">
                      {message.senderId === report.reporterId ? 'المبلّغ' : 'المبلّغ عنه'}:
                    </span>{' '}
                    <span className="wrap-break-word">{message.body}</span>
                  </div>
                ))}
              </div>
            ) : null}
              </>
            )}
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
                <Button
                  variant="outline"
                  className="rounded-md text-destructive hover:bg-(--admin-danger-background)"
                  disabled={Boolean(processingTargetId) || !report.conversation}
                  onClick={() => onModerate(report.id, 'restrict')}
                >
                  <Ban className="size-4" />
                  تقييد التواصل
                </Button>
                <Button
                  variant="outline"
                  className="rounded-md text-destructive hover:bg-(--admin-danger-background)"
                  disabled={Boolean(processingTargetId) || !report.conversation}
                  onClick={() => onModerate(report.id, 'close_conversation')}
                >
                  <Ban className="size-4" />
                  إغلاق ومنع التواصل
                </Button>
              </div>
            )}
          </article>
          );
        })}
      </div>
    );
  }

  return (
    <section id="conversation-reports" className="admin-section">
      <div className="mb-4 flex items-center gap-2 text-sm font-bold">
        <MessageCircle className="size-4 text-primary" />
        بلاغات المحادثات
      </div>
      {content}
    </section>
  );
}

function AdminModerationPageContent() {
  const params = useSearchParams();
  const focusedReportId = params.get('reportId') ?? '';
  const focusedSource = params.get('sourceType') ?? '';
  const [filters, setFilters] = useState<Filters>(() => linkedFilters(params, ['status', 'listingId', 'reporterId', 'targetUserId']));
  const search = new URLSearchParams(filters).toString();
  const reportsOnly = Boolean(focusedReportId || search);
  const showConversationReports = (focusedReportId ? focusedSource : filters.type) !== 'Report';
  const showListingReports = (focusedReportId ? focusedSource : filters.type) !== 'UserReport';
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

      const focusQuery = focusedReportId ? `&reportId=${encodeURIComponent(focusedReportId)}&sourceType=${encodeURIComponent(focusedSource)}` : search ? `&${search}` : '';
      const response = await fetch(`/api/admin/moderation?page=${page}&limit=20${focusQuery}`, {
        cache: 'no-store',
        signal: request.signal,
      });
      if (!request.isCurrent()) return;

      if (response.status === 401) {
        router.push(adminSignInHref('/admin/moderation'));
        return;
      }

      if (response.status === 403) {
        setNotice('هذه الصفحة مخصصة للمسؤول فقط.');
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
              reports: [...currentQueue.reports, ...payload.reports.filter(row => !currentQueue.reports.some(existing => existing.id === row.id))],
              userReports: [
                ...currentQueue.userReports,
                ...(payload.userReports ?? []).filter(row => !currentQueue.userReports.some(existing => existing.id === row.id)),
              ],
            },
      );
      setNextPage(page + 1);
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
      if (isAdminAccessAllowed) void refreshQueue();
    });

    return () => {
      cancelled = true;
    };
  }, [isAdminAccessAllowed, refreshQueue]);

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

      return refreshQueue(1);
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
    async (reportId: string, action: ListingReportAction) => {
      const request = beginModerationMutation();
      invalidateQueueLoad();
      setIsLoading(false);
      setProcessingTargetId(reportId);
      setNotice('');
      try {
        const response = await fetch(`/api/admin/moderation/reports/${reportId}`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action }),
        });
        if (!request.isCurrent()) return;
        if (!response.ok) {
          if (response.status === 409) {
            await refreshQueue(1);
            if (request.isCurrent()) setNotice('عولج هذا البلاغ مسبقًا. لم يُنفذ الإجراء على الإعلان.');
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
              ? 'عولج بلاغ المحادثة مسبقًا. لم يُنفذ إجراء جديد.'
              : 'بلاغ المحادثة لم يعد متاحًا. حُدّثت القائمة.');
          } else {
            setNotice('تعذر تنفيذ إجراء بلاغ المحادثة. حاول مجددًا.');
          }
          return;
        }
        await refreshQueue(1);
        if (request.isCurrent()) setNotice('تم تنفيذ إجراء بلاغ المحادثة.');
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
      if (action !== 'dismiss' && !report.listing) {
        setNotice('الإعلان المرتبط بهذا البلاغ لم يعد متاحًا. يمكنك رفض البلاغ وإغلاقه.');
        return;
      }

      const confirmationMessage = getListingReportConfirmMessage(action);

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
      await moderateReport(report.id, action);
    },
    [moderateReport],
  );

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
        <AdminPageHeading title="البلاغات والأدلة" />
        {focusedReportId && <div className="admin-notice flex flex-wrap justify-between gap-3"><span>{params.get('source') === 'calendar' ? 'البلاغ المحدد من التقويم' : 'البلاغ المحدد من الإشعارات'}</span><Link href="/admin/moderation" prefetch={false} className="text-primary underline">عرض كل البلاغات</Link></div>}

        {(adminAccessNotice || notice) && (
          <div className="rounded-md border bg-card px-4 py-3 text-sm text-muted-foreground shadow-sm">
            {adminAccessNotice || notice}
          </div>
        )}

        {!focusedReportId && <RecordFilters label="تصفية البلاغات" values={filters} onApply={setFilters}
          primary={[
            { name: 'query', label: 'بحث في البلاغات', type: 'search', placeholder: 'معرّف أو سبب أو تفاصيل البلاغ' },
            { name: 'status', label: 'حالة البلاغ', options: { '': 'كل الحالات', ...reportLabels } },
            { name: 'type', label: 'نوع البلاغ', options: { '': 'كل الأنواع', Report: 'بلاغات الإعلانات', UserReport: 'بلاغات المحادثات' } },
            { name: 'sort', label: 'الترتيب داخل كل قسم', options: { '': 'الترتيب المعتاد', newest: 'الأحدث إنشاءً', oldest: 'الأقدم إنشاءً', updated: 'آخر تحديث' } },
          ]}
          extra={[
            { name: 'reason', label: 'سبب البلاغ' }, ...dateFields,
            { name: 'listingId', label: 'معرّف الإعلان المطابق' },
            { name: 'reporterId', label: 'معرّف مقدّم البلاغ' }, { name: 'targetUserId', label: 'معرّف المبلّغ عنه أو صاحب الإعلان' },
          ]} dateHint="تاريخ تقديم البلاغ" />}
        {isAdminAccessAllowed && !reportsOnly && <ListingVideosPanel />}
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
          {showConversationReports && <a href="#conversation-reports">بلاغات المحادثات</a>}
          {showPending && <a href="#pending-listings">إعلانات تحتاج مراجعة</a>}
        </nav>
        {!queue.totals && <p className="text-xs text-muted-foreground">الإحصاءات للسجلات المحمّلة في هذه الصفحة.</p>}
        {showListingReports && <div className="grid gap-6">
          <ListingReportsSection
            reports={queue.reports}
            isLoading={isLoading}
            processingTargetId={processingTargetId}
            canDeleteReports={canDeleteReports}
            canManageEvidence={adminAccessRole === 'owner' || adminAccessRole === 'admin'}
            onResolve={(report, action) => void resolveReport(report, action)}
            onDelete={(reportId) =>
              void deleteClosedReport(reportId, 'listing')
            }
          />
        </div>}
        {showConversationReports && <UserReportsSection
          userReports={queue.userReports}
          processingTargetId={processingTargetId}
          canViewAccounts={
            adminAccessRole === 'owner' || adminAccessRole === 'admin'
          }
          canDeleteReports={canDeleteReports}
          onModerate={(reportId, action) => void moderateUserReport(reportId, action)}
          onDelete={(reportId) =>
            void deleteClosedReport(reportId, 'conversation')
          }
        />}
        {showPending && <SensitiveListingsSection
          listings={queue.listings}
          isLoading={isLoading}
          isProcessing={Boolean(processingTargetId)}
          onModerate={(listingId, action) => void moderateListing(listingId, action)}
        />}
        {hasMoreQueue && (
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
