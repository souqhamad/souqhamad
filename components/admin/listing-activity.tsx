'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Button } from '@ui/button';
import { formatMarketplaceCategory } from '@/lib/marketplace/categories';
import { formatAttributeLabel, formatAttributeValue } from '@/lib/marketplace/listing-presentation';
import { AdminListingMediaControls, type PublishedVideoPreview } from './listing-media-controls';

type AuditRecord = {
  id: string;
  action: string;
  targetType: string;
  metadata: unknown;
  createdAt: string;
  admin: { name: string | null; email: string } | null;
};

type ListingDetails = {
  counts: { reports: number; images: number };
  removableImageIds?: string[];
  reports?: Array<{ id: string; status: string; createdAt: string }>;
  videos: Array<{ id: string; status: string; sizeBytes: number; durationMs: number | null; createdAt: string }>;
  videoPreview: PublishedVideoPreview | null;
  history: { records: AuditRecord[]; nextPage: number | null } | null;
};

const dateTime = new Intl.DateTimeFormat('ar-SA-u-ca-gregory', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Riyadh',
});

export function AdminListingDate({ value }: { value?: string | null }) {
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime())
    ? <time dateTime={date.toISOString()}>{dateTime.format(date)}</time> : 'غير مسجل';
}

const fields: Record<string, string> = {
  title: 'العنوان', description: 'الوصف', category: 'التصنيف', categoryOption: 'نوع التصنيف', carModel: 'الموديل',
  city: 'المدينة', condition: 'حالة المنتج', price: 'السعر', priceMode: 'طريقة السعر', status: 'حالة الإعلان', attributes: 'المواصفات',
};
const auditLabels: Record<string, string> = {
  update_listing: 'تعديل الإعلان', approve_listing: 'اعتماد الإعلان', reject_listing: 'رفض الإعلان', delete_listing: 'حذف الإعلان',
};
const videoStatus: Record<string, string> = {
  uploading: 'جارٍ الرفع', pending: 'غير منشور', approved: 'منشور', rejected: 'غير منشور',
};
const reportStatus: Record<string, string> = { open: 'مفتوح', reviewed: 'تمت المراجعة', dismissed: 'مغلق' };
const number = new Intl.NumberFormat('ar-SA', { maximumFractionDigits: 2 });

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function changeValue(field: string, value: unknown, statusLabels: Record<string, string>) {
  if (value === null || value === '') return 'غير محدد';
  if (value === undefined) return 'غير مسجل';
  if (field === 'attributes') {
    return Object.entries(object(value)).map(([key, item]) => `${formatAttributeLabel(key)} — ${formatAttributeValue(key, item)}`).join('، ') || 'غير محدد';
  }
  if (field === 'status') return statusLabels[String(value)] ?? String(value);
  if (field === 'category') return formatMarketplaceCategory(String(value));
  if (field === 'priceMode') return ({ bid: 'على السوم', negotiable: 'قابل للتفاوض', fixed: 'سعر محدد' })[String(value)] ?? String(value);
  if (field === 'condition') return ({ new: 'جديد', used: 'مستعمل', like_new: 'شبه جديد', damaged: 'يحتاج إصلاح' })[String(value)] ?? String(value);
  return String(value);
}

function ActivityRecord({ event, statusLabels }: { event: AuditRecord; statusLabels: Record<string, string> }) {
  const metadata = object(event.metadata);
  const before = { ...object(metadata.previous) };
  const after = { ...object(metadata.updates) };
  if (typeof metadata.nextStatus === 'string') {
    before.status = metadata.previousStatus;
    after.status = metadata.nextStatus;
  }
  const changes = Object.entries(fields).flatMap(([field, label]) => {
    if (!Object.hasOwn(after, field)) return [];
    const old = changeValue(field, before[field], statusLabels);
    const next = changeValue(field, after[field], statusLabels);
    return old === next ? [] : [{ field, label, old, next }];
  });
  const editedFields = Array.isArray(metadata.editedFields) ? metadata.editedFields.filter((field): field is string =>
    typeof field === 'string' && Object.hasOwn(fields, field) && !Object.hasOwn(after, field)) : [];
  const removedImages = Array.isArray(metadata.imageIds) ? metadata.imageIds.length : 0;
  const title = metadata.mode === 'permanent' ? 'حذف نهائي' : metadata.operation === 'remove_listing_media'
    ? 'إزالة وسائط الإعلان' : auditLabels[event.action] ?? 'إجراء على الإعلان';
  return <li className="grid gap-2 rounded-md border p-3 text-sm">
    <div className="flex flex-wrap justify-between gap-2">
      <strong>{title}</strong>
      <span className="text-muted-foreground"><AdminListingDate value={event.createdAt} /></span>
    </div>
    <span className="break-all text-xs text-muted-foreground">
      {event.admin?.name || event.admin?.email || (event.targetType === 'listing_activity' ? 'المعلن' : 'الإدارة')}
    </span>
    {typeof metadata.reason === 'string' && <p className="whitespace-pre-wrap break-words">{metadata.reason}</p>}
    {editedFields.length > 0 && <p>الحقول المعدّلة · {editedFields.map(field => fields[field]).join('، ')}</p>}
    {metadata.operation === 'remove_listing_media' && <p>{[
      removedImages > 0 ? `صور محذوفة ${number.format(removedImages)}` : '', metadata.videoId ? 'إزالة الفيديو' : '',
    ].filter(Boolean).join(' · ')}</p>}
    {changes.length > 0 && <dl className="grid gap-2">
      {changes.map(({ field, label, old, next }) => <div key={field} className="grid gap-1 border-t pt-2">
        <dt className="font-medium">{label}</dt>
        <dd className="whitespace-pre-wrap break-words text-muted-foreground">السابق · {old}</dd>
        <dd className="whitespace-pre-wrap break-words">الجديد · {next}</dd>
      </div>)}
    </dl>}
  </li>;
}

export function AdminListingActivity({ listingId, updatedAt, statusLabels, canReadHistory, images, readOnly, onMediaRemoved }: {
  listingId: string;
  updatedAt?: string;
  statusLabels: Record<string, string>;
  canReadHistory: boolean;
  images: { id: string; thumbnailUrl: string }[];
  readOnly: boolean;
  onMediaRemoved: (imageIds: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [request, setRequest] = useState({ page: 1, revision: 0 });
  const [result, setResult] = useState<{ key: string; details: ListingDetails | null }>();
  const requestKey = JSON.stringify([listingId, updatedAt, canReadHistory, request]);
  const details = result?.key === requestKey ? result.details : undefined;
  const mediaImages = images.flatMap((image, index) => details?.removableImageIds?.includes(image.id)
    ? [{ ...image, position: index + 1 }] : []);

  function refreshDetails() {
    setRequest(current => ({ page: 1, revision: current.revision + 1 }));
  }

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ listingId, view: 'details', page: String(request.page) });
    void (async () => {
      try {
        const response = await fetch(`/api/admin/listings?${params}`, { cache: 'no-store', signal: controller.signal });
        const payload = response.ok ? await response.json() as ListingDetails : null;
        if (!controller.signal.aborted) setResult({ key: requestKey, details: payload?.counts ? payload : null });
      } catch {
        if (!controller.signal.aborted) setResult({ key: requestKey, details: null });
      }
    })();
    return () => controller.abort();
  }, [listingId, open, request.page, requestKey]);

  return <details className="rounded-md border p-3" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-sm font-bold">الوسائط وسجل التغييرات</summary>
    <div className="mt-3 grid gap-4 text-sm" aria-busy={open && details === undefined}>
      {details === undefined && <p role="status" className="text-muted-foreground">جارٍ تحميل التفاصيل…</p>}
      {details === null && <div className="flex flex-wrap items-center gap-2" role="alert">
        <p>تعذر تحميل تفاصيل الإعلان.</p>
        <Button variant="outline" onClick={() => setRequest(current => ({ ...current, revision: current.revision + 1 }))}>إعادة المحاولة</Button>
      </div>}
      {details && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-muted-foreground">الصور {number.format(details.counts.images)} · البلاغات {number.format(details.counts.reports)}</p>
          <Button variant="outline" size="sm" onClick={refreshDetails}>تحديث التفاصيل</Button>
        </div>
      )}
      <AdminListingMediaControls listingId={listingId} images={mediaImages} video={details?.videoPreview ?? null}
        disabled={readOnly || !details} onRemoved={({ imageIds }) => {
          refreshDetails();
          onMediaRemoved(imageIds);
        }} />
      {details && <>
        {details.videos.length > 0 && <ul className="grid gap-2" aria-label="مقاطع الإعلان">
          {details.videos.map(video => <li key={video.id} className="flex flex-wrap gap-x-3 gap-y-1 rounded-md border p-2">
            <strong>{videoStatus[video.status] ?? video.status}</strong>
            <AdminListingDate value={video.createdAt} />
            {video.durationMs !== null && <span>{number.format(video.durationMs / 1000)} ثانية</span>}
            <span>{number.format(video.sizeBytes / (1024 * 1024))} ميغابايت</span>
          </li>)}
        </ul>}
        {Boolean(details.reports?.length) && <section className="grid gap-2 border-t pt-3" aria-label="أحدث بلاغات الإعلان">
          <h4 className="font-bold">أحدث بلاغات الإعلان</h4>
          <ul className="grid gap-2">
            {details.reports?.map(report => <li key={report.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-2">
              <span>{reportStatus[report.status] ?? report.status} · <AdminListingDate value={report.createdAt} /></span>
              <Link href={`/admin/moderation?sourceType=Report&reportId=${encodeURIComponent(report.id)}`} className="text-primary underline">فتح البلاغ</Link>
            </li>)}
          </ul>
        </section>}
        {canReadHistory && details.history && <section className="grid gap-2 border-t pt-3" aria-label="سجل التغييرات المسجّلة">
          <h4 className="font-bold">سجل التغييرات المسجّلة</h4>
          {details.history.records.length ? <ol className="grid gap-2">
            {details.history.records.map(event => <ActivityRecord key={event.id} event={event} statusLabels={statusLabels} />)}
          </ol> : <p className="text-muted-foreground">لا توجد تغييرات مسجّلة في هذه الصفحة.</p>}
          {(request.page > 1 || details.history.nextPage !== null) && <div className="flex flex-wrap gap-2">
            <Button variant="outline" disabled={request.page === 1} onClick={() => setRequest(current => ({ ...current, page: current.page - 1 }))}>الأحدث</Button>
            <Button variant="outline" disabled={details.history.nextPage === null} onClick={() => setRequest(current => ({ ...current, page: current.page + 1 }))}>الأقدم</Button>
          </div>}
        </section>}
      </>}
    </div>
  </details>;
}
