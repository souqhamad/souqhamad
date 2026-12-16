'use client';

import { adminListingStatusLabels as statusLabels, adminListingStatusOptions as statusOptions } from '@/lib/admin/listing-status';
import { adminSignInHref } from '@/lib/auth/admin-sign-in';

import { AdminPageHeading } from '@/components/admin/page-heading';
import { AdminRecordPreview } from '@/components/admin/record-preview';
import { AdminResultsTable } from '@/components/admin/results-table';
import { AdminListingActivity, AdminListingDate } from '@/components/admin/listing-activity';
import { listingEditIsDirty, listingEditPatch, reconcileListingEdit, type ListingDraft, type ListingEdit } from '@/components/admin/listing-edits';
import { useAdminRequest } from '@/components/admin/use-admin-request';

import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { formatMarketplaceCategory, marketplaceCategoryDefinitions, marketplaceCategoryUsesCondition } from '@/lib/marketplace/categories';
import { maxMarketplaceAmount } from '@/lib/marketplace/amounts';
import { formatAttributeLabel, formatAttributeValue } from '@/lib/marketplace/listing-presentation';
import { ListingPrice, SaudiRiyalAmount } from '@/components/saudi-riyal-amount';
import { CategoryOptionSelect } from '@/components/category-option-select';
import { CarModelSelect } from '@/components/car-model-select';
import { getListingCarModel, getListingCategoryOption } from '@/lib/marketplace/category-options';
import { getListingDisplayUrl } from '@/agent/marketplace/listing-image-delivery';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  ArrowRight,
  CheckCircle2,
  ImageIcon,
  Pause,
  RefreshCw,
  Save,
  Search,
  Megaphone,
  ExternalLink,
  Trash2,
} from 'lucide-react';

import { ActionConfirmDialog } from '@/components/action-confirm-dialog';
import { CitySelector } from '@/components/city-selector';
import { FloatingActionNotice } from '@/components/floating-action-notice';
import { ResilientImage } from '@/components/resilient-image';
import { ListingNoPhoto } from '@/components/listing-no-photo';
import { useInfiniteScroll } from '@/hooks/use-infinite-scroll';
import { useSmartstoreRealtime } from '@/lib/realtime/use-smartstore-realtime';
import { Button } from '@ui/button';
import { Input } from '@ui/input';
import { useAdminAccess } from '../use-admin-access';
import { contactSearchHeaders } from '@/lib/admin/contact-search';

type AdminListing = {
  attributes?: Record<string, unknown>;
  id: string;
  sellerId: string;
  seller?: { email: string; name: string | null } | null;
  category: string;
  title: string | null;
  description: string | null;
  price: number | 'bid' | 'negotiable' | null;
  priceMode: string | null;
  city: string | null;
  condition: 'new' | 'used' | 'like_new' | 'damaged' | null;
  status:
    | 'draft'
    | 'submitting'
    | 'pending'
    | 'published'
    | 'paused'
    | 'sold'
    | 'rejected'
    | 'deleted';
  views: number;
  messageCount: number;
  favoriteCount: number;
  createdAt?: string;
  firstPublishedAt?: string | null;
  updatedAt?: string;
  images: Array<{ id: string; originalUrl?: string; displayUrl?: string; thumbnailUrl: string; isPrimary: boolean }>;
};

type PaginationMeta = {
  page: number;
  limit: number;
  hasMore: boolean;
  nextPage: number | null;
  total: number;
};

type AdminListingActionNotice = {
  tone: 'success' | 'warning' | 'danger' | 'info';
  title?: string;
  message: string;
  statusLabel?: string;
};

type PendingAdminListingAction =
  | { listingId: string; action: 'save' }
  | { listingId: string; action: 'delete' }
  | { listingId: string; action: 'permanent_delete' }
  | { listingId: string; action: 'content_purge'; status: 'sold' | 'rejected' };

const defaultFilters = {
  query: '', status: 'all' as const, category: '', categoryOption: '', carModel: '', city: '', seller: '',
  from: '', to: '', minPrice: '', maxPrice: '', sort: 'updated',
};

type BulkDeleteResult = { listing: AdminListing; error: string | null };
type BulkDeleteRequest = { listings: AdminListing[]; permanent: boolean };

const conditionOptions = [
  { value: '', label: 'غير محدد' },
  { value: 'new', label: 'جديد' },
  { value: 'like_new', label: 'شبه جديد' },
  { value: 'used', label: 'مستعمل' },
  { value: 'damaged', label: 'يحتاج إصلاح' },
] as const;

function formatNumber(value: number) {
  return new Intl.NumberFormat('ar-SA').format(value);
}

function resolveDraftPriceMode(listing: AdminListing): ListingDraft['priceMode'] {
  if (listing.price === 'bid' || listing.priceMode === 'bid') {
    return 'bid';
  }

  if (listing.price === 'negotiable' || listing.priceMode === 'negotiable') {
    return 'negotiable';
  }

  return 'fixed';
}

function createDraft(listing: AdminListing): ListingDraft {
  return {
    title: listing.title ?? '',
    description: listing.description ?? '',
    category: listing.category,
    categoryOption: getListingCategoryOption(listing)?.id ?? '',
    carModel: getListingCarModel(listing)?.id ?? '',
    city: listing.city ?? '',
    condition: listing.condition ?? '',
    price: typeof listing.price === 'number' ? String(listing.price) : '',
    priceMode: resolveDraftPriceMode(listing),
    status: listing.status,
  };
}

function getListingsSectionTitle(
  focusedListingId: string,
  pagination: PaginationMeta | null,
) {
  if (focusedListingId) {
    return 'الإعلان المرتبط بالبلاغ';
  }

  const totalLabel = pagination ? ` (${formatNumber(pagination.total)})` : '';
  return `الإعلانات${totalLabel}`;
}

function getListingsEmptyMessage(focusedListingId: string) {
  return focusedListingId
    ? 'لم يتم العثور على الإعلان المرتبط بهذا البلاغ (قد يكون محذوفًا).'
    : 'لا توجد إعلانات.';
}

function AdminListingCard({
  listing,
  draft,
  canManageListings,
  canReadHistory,
  onUpdateDraft,
  onSave,
  onDelete,
  onPermanentDelete,
  canDisposeListingContent,
  onDisposeListingContent,
  onMediaRemoved,
  pendingAction,
  saveBlocked,
  readOnly = false,
}: Readonly<{
  listing: AdminListing;
  draft: ListingDraft;
  canManageListings: boolean;
  canReadHistory: boolean;
  onUpdateDraft: (listingId: string, updates: Partial<ListingDraft>) => void;
  onSave: (listingId: string) => void;
  onDelete: (listingId: string) => void;
  onPermanentDelete: (listingId: string) => void;
  canDisposeListingContent: boolean;
  onDisposeListingContent: (listingId: string, status: 'sold' | 'rejected') => void;
  onMediaRemoved: (listingId: string, imageIds: string[]) => void;
  pendingAction: PendingAdminListingAction | null;
  saveBlocked: boolean;
  readOnly?: boolean;
}>) {
  const [activeImageId, setActiveImageId] = useState<string | null>(null);
  const activeImage = listing.images.find(image => image.id === activeImageId) ?? listing.images.find(image => image.isPrimary) ?? listing.images[0];
  const isSaving =
    pendingAction?.listingId === listing.id && pendingAction.action === 'save';
  const isDeleting =
    pendingAction?.listingId === listing.id && pendingAction.action === 'delete';
  const isPermanentlyDeleting =
    pendingAction?.listingId === listing.id &&
    pendingAction.action === 'permanent_delete';
  const isDisposingContent = pendingAction?.listingId === listing.id && pendingAction.action === 'content_purge';
  const isActionPending = Boolean(pendingAction) || readOnly;
  const isEditingDisabled = !canManageListings || isActionPending || listing.status === 'submitting';

  return (
    <article className="admin-record">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-bold">{listing.title ?? 'إعلان بدون عنوان'}</h3>
          <div className="mt-1 flex flex-wrap gap-3 text-xs text-muted-foreground">
            <span>{listing.seller?.email ?? listing.sellerId}</span>
            <span>مشاهدات {formatNumber(listing.views)}</span>
            <span>رسائل {formatNumber(listing.messageCount)}</span>
            <span>حفظ {formatNumber(listing.favoriteCount)}</span>
          </div>
        </div>
        <span data-admin-status={listing.status} className="rounded-md px-2.5 py-1 text-xs font-semibold">
          {statusOptions.find((option) => option.value === listing.status)?.label ?? listing.status}
        </span>
      </div>

      <dl className="grid gap-3 rounded-md border p-3 text-sm sm:grid-cols-2">
        <div><dt className="text-muted-foreground">رقم الإعلان</dt><dd className="break-all"><bdi>{listing.id}</bdi></dd></div>
        <div><dt className="text-muted-foreground">المعلن</dt><dd className="break-all">
          {canReadHistory ? <Link href={`/admin/users?userId=${encodeURIComponent(listing.sellerId)}`} className="text-primary underline">
            {listing.seller?.name || listing.seller?.email || listing.sellerId}
          </Link> : listing.seller?.name || listing.seller?.email || listing.sellerId}
        </dd></div>
        <div><dt className="text-muted-foreground">تاريخ الإنشاء</dt><dd><AdminListingDate value={listing.createdAt} /></dd></div>
        <div><dt className="text-muted-foreground">أول نشر</dt><dd><AdminListingDate value={listing.firstPublishedAt} /></dd></div>
        <div><dt className="text-muted-foreground">آخر تحديث للسجل</dt><dd><AdminListingDate value={listing.updatedAt} /></dd></div>
      </dl>

      {canReadHistory && <nav className="flex flex-wrap gap-4 text-sm text-primary underline" aria-label="سجلات الإعلان">
        <Link href={`/admin/moderation?listingId=${encodeURIComponent(listing.id)}`}>بلاغات الإعلان</Link>
        <Link href={`/admin/commissions?listingId=${encodeURIComponent(listing.id)}`}>رسوم الإعلان</Link>
        <Link href={`/admin/audit-log?targetType=listing&targetId=${encodeURIComponent(listing.id)}`}>سجل الإدارة</Link>
      </nav>}

      {activeImage && <div className="grid aspect-[4/3] max-h-80 place-items-center overflow-hidden rounded-md border bg-background"><ResilientImage src={getListingDisplayUrl(activeImage)!} fallbackSrcs={[activeImage.originalUrl, activeImage.thumbnailUrl].filter((url): url is string => Boolean(url))} alt={listing.title ?? 'صورة الإعلان'} className="h-full w-full object-contain" fallback={<ImageIcon className="size-8 text-muted-foreground" />} /></div>}
      {listing.images.length === 0 && <ListingNoPhoto className="aspect-[4/3] max-h-80 overflow-hidden rounded-md border" />}
      {listing.images.length > 0 && (
        <div className="flex gap-2 overflow-x-auto">
          {listing.images.map((image) => (
            <button type="button" aria-label={`عرض صورة الإعلان ${listing.images.indexOf(image) + 1}`} aria-pressed={activeImage?.id === image.id} onClick={() => setActiveImageId(image.id)} key={image.id} className="grid h-16 w-16 shrink-0 place-items-center overflow-hidden rounded-md border bg-background aria-pressed:border-primary">
              <ResilientImage
                alt=""
                className="h-full w-full object-contain"
                decoding="async"
                fallback={<ImageIcon className="size-5 text-muted-foreground" />}
                loading="lazy"
                src={image.thumbnailUrl}
              />
            </button>
          ))}
        </div>
      )}
      {canManageListings && <AdminListingActivity listingId={listing.id} updatedAt={listing.updatedAt} statusLabels={statusLabels}
        canReadHistory={canReadHistory} images={listing.images} readOnly={isActionPending}
        onMediaRemoved={imageIds => onMediaRemoved(listing.id, imageIds)} />}

      <div className="grid gap-2 sm:grid-cols-2">
        <label className="admin-field">العنوان<Input disabled={isEditingDisabled} name={`listing-${listing.id}-title`} value={draft.title} onChange={(event) => onUpdateDraft(listing.id, { title: event.target.value })} placeholder="العنوان" /></label>
        <label className="admin-field">التصنيف<select className="h-10 min-w-0 rounded-md border bg-background px-3 text-sm" disabled={isEditingDisabled} name={`listing-${listing.id}-category`} value={draft.category} onChange={event => onUpdateDraft(listing.id, { category: event.target.value, categoryOption: '', carModel: '' })}>
          {!marketplaceCategoryDefinitions.some(category => category.id === draft.category) && <option value={draft.category}>{formatMarketplaceCategory(draft.category)}</option>}
          {marketplaceCategoryDefinitions.map(category => <option key={category.id} value={category.id}>{category.label}</option>)}
        </select></label>
        <CategoryOptionSelect id={`listing-${listing.id}-category-option`} disabled={isEditingDisabled} category={draft.category} value={draft.categoryOption}
          onChange={categoryOption => onUpdateDraft(listing.id, { categoryOption, carModel: '' })} className="h-10 w-full min-w-0 rounded-md border bg-background px-3 text-sm" />
        <CarModelSelect id={`listing-${listing.id}-car-model`} disabled={isEditingDisabled} category={draft.category} brand={draft.categoryOption} value={draft.carModel}
          onChange={carModel => onUpdateDraft(listing.id, { carModel })} className="h-10 w-full min-w-0 rounded-md border bg-background px-3 text-sm" />
        <div className="admin-field"><span>المدينة</span><CitySelector disabled={isEditingDisabled} name={`listing-${listing.id}-city`} value={draft.city} onValueChange={(city) => onUpdateDraft(listing.id, { city })} /></div>
        {draft.priceMode !== 'bid' && <label className="admin-field">السعر بالريال السعودي<Input disabled={isEditingDisabled} name={`listing-${listing.id}-price`} value={draft.price} onChange={(event) => onUpdateDraft(listing.id, { price: event.target.value })} placeholder="السعر" type="number" /></label>}
      </div>

      <div className="admin-field"><label htmlFor={`listing-${listing.id}-description`}>الوصف</label><textarea
        id={`listing-${listing.id}-description`}
        className="min-h-24 rounded-md border bg-background px-3 py-2 text-sm"
        disabled={isEditingDisabled}
        name={`listing-${listing.id}-description`}
        value={draft.description}
        onChange={(event) =>
          onUpdateDraft(listing.id, { description: event.target.value })
        }
        placeholder="الوصف"
      /></div>

      {listing.attributes && Object.keys(listing.attributes).length > 0 && <details className="rounded-md border p-3 text-sm">
        <summary className="cursor-pointer font-bold">مواصفات الإعلان</summary>
        <dl className="mt-3 grid gap-2 sm:grid-cols-2">
          {Object.entries(listing.attributes).map(([key, value]) => <div key={key} className="min-w-0 break-words">
            <dt className="text-muted-foreground">{formatAttributeLabel(key)}</dt><dd>{formatAttributeValue(key, value)}</dd>
          </div>)}
        </dl>
      </details>}

      <div className="grid gap-2 md:grid-cols-3">
        {marketplaceCategoryUsesCondition(draft.category, draft.categoryOption) && <label className="admin-field">حالة المنتج<select
          className="h-10 rounded-md border bg-background px-3 text-sm"
          disabled={isEditingDisabled}
          name={`listing-${listing.id}-condition`}
          value={draft.condition}
          onChange={(event) =>
            onUpdateDraft(listing.id, {
              condition: event.target.value as ListingDraft['condition'],
            })
          }
        >
          {conditionOptions.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select></label>}
        <label className="admin-field">طريقة السعر<select
          className="h-10 rounded-md border bg-background px-3 text-sm"
          disabled={isEditingDisabled}
          name={`listing-${listing.id}-priceMode`}
          value={draft.priceMode}
          onChange={(event) =>
            onUpdateDraft(listing.id, {
              priceMode: event.target.value as ListingDraft['priceMode'],
            })
          }
        >
          <option value="fixed">سعر محدد</option>
          <option value="bid">على السوم</option>
          <option value="negotiable">قابل للتفاوض</option>
        </select></label>
        <label className="admin-field">حالة الإعلان<select
          className="h-10 rounded-md border bg-background px-3 text-sm"
          disabled={isEditingDisabled}
          name={`listing-${listing.id}-status`}
          value={draft.status}
          onChange={(event) =>
            onUpdateDraft(listing.id, {
              status: event.target.value as AdminListing['status'],
            })
          }
        >
          {statusOptions
            .filter(option => option.value !== 'all' && (option.value === draft.status || !['draft', 'submitting'].includes(option.value)) &&
              (option.value !== 'rejected' || draft.status === 'rejected'))
            .map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
        </select></label>
      </div>

      {canManageListings && (
      <div className="admin-actions">
        <Button asChild variant="outline"><Link href={`/listings/${encodeURIComponent(listing.id)}`} target="_blank" rel="noopener noreferrer"><ExternalLink className="size-4" />فتح صفحة الإعلان</Link></Button>
        <Button
          className="rounded-md bg-primary hover:bg-primary/90"
          disabled={saveBlocked || (isActionPending && !isSaving)}
          loading={isSaving}
          loadingText="جاري الحفظ..."
          onClick={() => onSave(listing.id)}
        >
          <Save className="size-4" />
          حفظ
        </Button>
        <Button
          variant="outline"
          className="rounded-md"
          disabled={isActionPending}
          onClick={() => onUpdateDraft(listing.id, { status: 'published' })}
        >
          <CheckCircle2 className="size-4" />
          نشر الإعلان
        </Button>
        <Button
          variant="outline"
          className="rounded-md"
          disabled={isActionPending}
          onClick={() => onUpdateDraft(listing.id, { status: 'paused' })}
        >
          <Pause className="size-4" />
          إيقاف
        </Button>
        {listing.status === 'deleted' ? (
          <Button
            variant="outline"
            className="rounded-md text-destructive hover:bg-(--admin-danger-background)"
            disabled={isActionPending && !isPermanentlyDeleting}
            loading={isPermanentlyDeleting}
            loadingText="جاري الحذف..."
            onClick={() => onPermanentDelete(listing.id)}
          >
            <Trash2 className="size-4" />
            حذف نهائي
          </Button>
        ) : (
          <Button
            variant="outline"
            className="rounded-md"
            disabled={isActionPending && !isDeleting}
            loading={isDeleting}
            loadingText="جاري الحذف..."
            onClick={() => onDelete(listing.id)}
          >
            <Trash2 className="size-4" />
            حذف
          </Button>
        )}
        {(listing.status === 'sold' || listing.status === 'rejected') && canDisposeListingContent && (
          <Button
            variant="outline"
            className="rounded-md text-destructive hover:bg-(--admin-danger-background)"
            disabled={isActionPending && !isDisposingContent}
            loading={isDisposingContent}
            loadingText="جارٍ إتلاف المحتوى..."
            onClick={() => {
              if (listing.status === 'sold' || listing.status === 'rejected')
                onDisposeListingContent(listing.id, listing.status);
            }}
          >
            <Trash2 className="size-4" />
            {listing.status === 'sold' ? 'إتلاف محتوى الإعلان المباع' : 'إتلاف الإعلان المرفوض بعد انتهاء المهلة'}
          </Button>
        )}
      </div>
      )}
    </article>
  );
}

function AdminListingsPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const focusedListingId = searchParams.get('listingId')?.trim() ?? '';
  const sellerId = searchParams.get('sellerId')?.trim() ?? '';
  const {
    adminAccessRole,
    adminAccessNotice,
    isAdminAccessAllowed,
    verifyAdminAccess,
  } = useAdminAccess('moderator');
  const [listings, setListings] = useState<AdminListing[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(focusedListingId || null);
  const selectedIdRef = useRef<string | null>(focusedListingId || null);
  const [selectedSnapshot, setSelectedSnapshot] = useState<AdminListing | null>(null);
  const [previewReadError, setPreviewReadError] = useState('');
  const [pagination, setPagination] = useState<PaginationMeta | null>(null);
  const [edits, setEdits] = useState<Record<string, ListingEdit>>({});
  const [query, setQuery] = useState(searchParams.get('query')?.trim() ?? '');
  const [status, setStatus] = useState<AdminListing['status'] | 'all'>(() => statusOptions.find(option => option.value === searchParams.get('status'))?.value ?? 'all');
  const [category, setCategory] = useState('');
  const [categoryOption, setCategoryOption] = useState('');
  const [carModel, setCarModel] = useState('');
  const [extraFilters, setExtraFilters] = useState(() => ({ city: '', seller: '', from: '', to: '', minPrice: '', maxPrice: '', sort: 'updated' }));
  const [appliedFilters, setAppliedFilters] = useState(() => ({ ...defaultFilters, query, status }));
  const [bulkSelection, setBulkSelection] = useState<AdminListing[]>([]);
  const [pendingBulkDelete, setPendingBulkDelete] = useState<BulkDeleteRequest | null>(null);
  const [bulkResults, setBulkResults] = useState<{ items: BulkDeleteResult[]; permanent: boolean } | null>(null);
  const [bulkProcessed, setBulkProcessed] = useState(0);
  const [isBulkDeleting, setIsBulkDeleting] = useState(false);
  const bulkDeleteInFlight = useRef(false);
  const [notice, setNotice] = useState('');
  const [actionNotice, setActionNotice] =
    useState<AdminListingActionNotice | null>(null);
  const [pendingAction, setPendingAction] =
    useState<PendingAdminListingAction | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [pendingDeleteAction, setPendingDeleteAction] = useState<
    | { listingId: string; permanent: true; contentPurge?: false }
    | { listingId: string; permanent: false; contentPurge?: false }
    | { listingId: string; permanent: false; contentPurge: true; status: 'sold' | 'rejected' }
    | null
  >(null);
  const { begin: beginLoad, invalidate: invalidateLoad } = useAdminRequest(isAdminAccessAllowed,
    JSON.stringify([appliedFilters, focusedListingId, sellerId]));

  const closeListing = useCallback(() => {
    selectedIdRef.current = null;
    setSelectedId(null);
    setSelectedSnapshot(null);
    setPreviewReadError('');
  }, [setSelectedId, setSelectedSnapshot, setPreviewReadError]);
  const openListing = useCallback((id: string) => {
    selectedIdRef.current = id;
    setSelectedId(id);
    setSelectedSnapshot(listings.find(row => row.id === id) ?? null);
    setPreviewReadError('');
  }, [listings, setSelectedId, setSelectedSnapshot, setPreviewReadError]);

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled && focusedListingId) {
        selectedIdRef.current = focusedListingId;
        setSelectedId(focusedListingId);
        setSelectedSnapshot(null);
        setPreviewReadError('');
      }
    });
    return () => { cancelled = true; };
  }, [focusedListingId]);

  const loadListings = useCallback(
    async (page = 1) => {
      const request = beginLoad();
      setIsLoading(true);
      setNotice('');

      try {
        if (!(await verifyAdminAccess())) {
          if (!request.isCurrent()) return;
          setListings([]);
          setPagination(null);
          setEdits({});
          return;
        }
        if (!request.isCurrent()) return;

        const params = new URLSearchParams({
          page: String(page),
          limit: '24',
        });
        if (focusedListingId) {
          params.set('listingId', focusedListingId);
        } else {
          params.set('status', appliedFilters.status);
          if (sellerId) params.set('sellerId', sellerId);
          for (const key of ['query', 'category', 'categoryOption', 'carModel', 'city', 'seller', 'from', 'to', 'minPrice', 'maxPrice', 'sort'] as const) {
            if (appliedFilters[key].trim()) params.set(key, appliedFilters[key].trim());
          }
        }

        const headers = contactSearchHeaders('listings', params);
        const response = await fetch(`/api/admin/listings?${params}`, {
          headers,
          cache: 'no-store',
          signal: request.signal,
        });
        if (!request.isCurrent()) return;

        if (response.status === 401) {
          router.push(adminSignInHref('/admin/listings'));
          return;
        }

        if (response.status === 403) {
          setListings([]);
          setPagination(null);
          setNotice(Object.keys(headers).length ? 'البحث برقم الجوال متاح للمالك والمدير فقط.' : 'هذه الصفحة مخصصة للفريق الإداري فقط.');
          return;
        }

        if (!response.ok) {
          setNotice(response.status === 400 ? 'راجع نطاق التاريخ والسعر وخيارات التصفية.' : 'تعذر تحميل الإعلانات.');
          return;
        }

        const payload = (await response.json()) as {
          listings: AdminListing[];
          pagination: PaginationMeta;
        };
        if (!request.isCurrent()) return;

        setListings((current) =>
          page === 1 ? payload.listings : [...current, ...payload.listings.filter(listing => !current.some(row => row.id === listing.id))],
        );
        setPagination(payload.pagination);
        setEdits((current) => ({
          ...current,
          ...Object.fromEntries(
            payload.listings.map((listing) => [
              listing.id,
              reconcileListingEdit(current[listing.id], createDraft(listing)),
            ]),
          ),
        }));
        const activeId = selectedIdRef.current;
        if (activeId) {
          const selected = payload.listings.find(row => row.id === activeId);
          if (selected) {
            setSelectedSnapshot(selected);
            setPreviewReadError('');
          } else if (page === 1) {
            // The selected record may belong to a later page. Keep its editor
            // separate from pagination and verify it through the existing read
            // endpoint, rather than appending an unverified row to the results.
            const noLongerAvailable = () => {
              closeListing();
              setActionNotice({ tone: 'warning', message: 'الإعلان المفتوح لم يعد متاحًا. حُدّثت قائمة الإعلانات.' });
            };
            if (focusedListingId === activeId) {
              noLongerAvailable();
            } else {
              try {
                const selectionParams = new URLSearchParams({ listingId: activeId, limit: '1' });
                const selectionResponse = await fetch(`/api/admin/listings?${selectionParams}`, {
                  cache: 'no-store', signal: request.signal,
                });
                if (!request.isCurrent() || selectedIdRef.current !== activeId) return;
                if (!selectionResponse.ok) {
                  setPreviewReadError('تعذر التحقق من بيانات الإعلان المفتوح. بقيت مسودتك؛ أعد المحاولة قبل تنفيذ إجراء.');
                  return;
                }
                const selectionPayload = await selectionResponse.json() as { listings: AdminListing[] };
                if (!request.isCurrent() || selectedIdRef.current !== activeId) return;
                const latest = selectionPayload.listings.find(row => row.id === activeId);
                if (!latest) { noLongerAvailable(); return; }
                setSelectedSnapshot(latest);
                setPreviewReadError('');
                setEdits(current => ({ ...current, [activeId]: reconcileListingEdit(current[activeId], createDraft(latest)) }));
              } catch {
                if (request.isCurrent() && selectedIdRef.current === activeId)
                  setPreviewReadError('تعذر التحقق من بيانات الإعلان المفتوح. بقيت مسودتك؛ أعد المحاولة قبل تنفيذ إجراء.');
              }
            }
          }
        }
      } catch {
        if (request.isCurrent()) setNotice('تعذر الاتصال لتحميل الإعلانات. حاول مجددًا.');
      } finally {
        if (request.isCurrent()) setIsLoading(false);
      }
    },
    [router, verifyAdminAccess, sellerId, focusedListingId, appliedFilters, beginLoad, closeListing, setIsLoading, setNotice, setListings, setPagination, setEdits, setSelectedSnapshot, setPreviewReadError, setActionNotice],
  );

  useEffect(() => {
    document.documentElement.lang = 'ar';
    document.documentElement.dir = 'rtl';

    if (!isAdminAccessAllowed) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) {
        void loadListings(1);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [isAdminAccessAllowed, loadListings]);

  useSmartstoreRealtime({
    enabled: isAdminAccessAllowed,
    fallbackIntervalMs: 4000,
    eventTypes: [
      'ad_created',
      'ad_updated',
      'ad_deleted',
      'ad_status_changed',
      'maintenance_cleanup',
    ],
    onEvent: () => {
      void loadListings(1);
    },
    onResync: ({ reason }) => {
      if (reason === 'event') {
        return;
      }

      return loadListings(1);
    },
  });

  const listingsLoadMoreRef = useInfiniteScroll({
    enabled: Boolean(pagination?.hasMore),
    isLoading,
    onLoadMore: () => {
      void loadListings(pagination?.nextPage ?? 1);
    },
  });
  const canManageListings =
    adminAccessRole === 'owner' ||
    adminAccessRole === 'admin' ||
    adminAccessRole === 'moderator';
  const canDisposeListingContent = adminAccessRole === 'owner' || adminAccessRole === 'admin';
  const selectedIndex = listings.findIndex(listing => listing.id === selectedId);
  const selectedListing = listings[selectedIndex] ?? (selectedSnapshot?.id === selectedId ? selectedSnapshot : undefined);
  const listingIsDirty = (listing: AdminListing) => listingEditIsDirty(edits[listing.id]);
  const bulkLimit = 24;
  const displaySelection = listings.slice(0, bulkLimit);
  const isDisplaySelected = displaySelection.length > 0 && displaySelection.every(listing => bulkSelection.some(item => item.id === listing.id));
  const bulkControlsDisabled = isLoading || Boolean(notice) || isBulkDeleting || Boolean(pendingAction);
  const deletableSelection = bulkSelection.filter(listing => listing.status !== 'deleted');
  const permanentlyDeletableSelection = bulkSelection.filter(listing => listing.status === 'deleted');
  const selectionHasEdits = bulkSelection.some(listingIsDirty);
  const selectionNeedsRefresh = bulkSelection.some(listing => !listing.updatedAt);
  const canDeleteSelection = (items: AdminListing[]) => !bulkControlsDisabled &&
    items.every(listing => Boolean(listing.updatedAt) && !listingIsDirty(listing));
  const clearFilters = () => {
    setQuery(''); setStatus('all'); setCategory(''); setCategoryOption(''); setCarModel('');
    setExtraFilters({ city: '', seller: '', from: '', to: '', minPrice: '', maxPrice: '', sort: 'updated' });
    setAppliedFilters(defaultFilters);
    setBulkSelection([]);
    setBulkResults(null);
  };

  const updateDraft = useCallback(
    (listingId: string, updates: Partial<ListingDraft>) => {
      setEdits((current) => ({
        ...current,
        [listingId]: {
          ...current[listingId],
          draft: { ...current[listingId].draft, ...updates },
          conflicts: current[listingId].conflicts.filter(field =>
            (updates[field] ?? current[listingId].draft[field]) !== current[listingId].base[field]),
        },
      }));
    },
    [setEdits],
  );

  const saveListing = useCallback(
    async (listingId: string) => {
      const edit = edits[listingId];
      const listing = listings.find(row => row.id === listingId) ?? (selectedSnapshot?.id === listingId ? selectedSnapshot : undefined);

      if (!edit || !listing || edit.conflicts.length || previewReadError) {
        return;
      }

      const body = listingEditPatch(edit);
      if (!Object.keys(body).length) return;
      invalidateLoad();
      setPendingAction({ listingId, action: 'save' });
      setActionNotice(null);

      try {
        const response = await fetch(`/api/admin/listings/${listingId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...body, ...(listing.updatedAt ? { expectedUpdatedAt: listing.updatedAt } : {}) }),
        });

        if (response.status === 409) {
          await loadListings(1);
          setActionNotice({ tone: 'warning', message: 'تغير الإعلان أثناء التعديل. حُمّلت البيانات الحالية؛ راجع مسودتك قبل الحفظ مجددًا.' });
          return;
        }

        if (!response.ok) {
          setActionNotice({
            tone: 'danger',
            message: 'تعذر حفظ الإعلان.',
          });
          return;
        }

        const payload = await response.json().catch(() => null) as { listing?: Partial<AdminListing> } | null;
        const saved = { ...listing, ...payload?.listing };
        // Clear submitted changes before realtime/load rebases against the saved record.
        setEdits(current => ({ ...current, [listingId]: reconcileListingEdit(undefined,
          payload?.listing ? createDraft(saved) : edit.draft) }));
        setListings(current => current.map(row => row.id === listingId ? saved : row));
        setSelectedSnapshot(current => current?.id === listingId ? saved : current);
        setActionNotice({
          tone: 'success',
          title: 'تم حفظ الإعلان',
          message: 'تم تحديث بيانات الإعلان في لوحة الإدارة.',
          statusLabel:
            statusOptions.find((option) => option.value === edit.draft.status)
              ?.label ?? edit.draft.status,
        });
        await loadListings(1);
      } catch {
        setActionNotice({ tone: 'danger', message: 'تعذر الاتصال لحفظ الإعلان. بقيت تعديلاتك في المسودة.' });
      } finally {
        setPendingAction(null);
      }
    },
    [edits, listings, selectedSnapshot, previewReadError, loadListings, invalidateLoad, setPendingAction, setActionNotice, setEdits, setListings, setSelectedSnapshot],
  );

  const deleteListing = useCallback(
    async (listingId: string) => {
      if (previewReadError) return;
      const listing = listings.find(row => row.id === listingId) ?? (selectedSnapshot?.id === listingId ? selectedSnapshot : undefined);
      setPendingDeleteAction(null);
      invalidateLoad();
      setPendingAction({ listingId, action: 'delete' });
      setActionNotice(null);

      try {
        const response = await requestListingDelete(listingId, listing);

        if (response.status === 409) {
          await loadListings(1);
          setActionNotice({ tone: 'warning', message: 'تغير الإعلان قبل الحذف. راجع البيانات الحالية ثم أعد المحاولة.' });
          return;
        }

        if (!response.ok) {
          setActionNotice({
            tone: 'danger',
            message: 'تعذر حذف الإعلان.',
          });
          return;
        }

        setEdits(current => {
          const edit = current[listingId];
          return edit ? { ...current, [listingId]: { base: { ...edit.base, status: 'deleted' },
            draft: { ...edit.draft, status: 'deleted' }, conflicts: edit.conflicts.filter(field => field !== 'status') } } : current;
        });
        setActionNotice({
          tone: 'success',
          title: 'تم حذف الإعلان',
          message: 'تم نقل الإعلان إلى حالة محذوف.',
          statusLabel: 'محذوف',
        });
        await loadListings(1);
      } catch {
        setActionNotice({ tone: 'danger', message: 'تعذر الاتصال لحذف الإعلان. حاول مجددًا.' });
      } finally {
        setPendingAction(null);
      }
    },
    [loadListings, listings, selectedSnapshot, previewReadError, invalidateLoad, setPendingDeleteAction, setPendingAction, setActionNotice, setEdits],
  );

  const permanentlyDeleteListing = useCallback(
    async (listingId: string) => {
      if (previewReadError) return;
      setPendingDeleteAction(null);
      invalidateLoad();
      setPendingAction({ listingId, action: 'permanent_delete' });
      setActionNotice(null);

      try {
        const response = await requestPermanentListingDelete(listingId);

        if (!response.ok) {
          setActionNotice({
            tone: 'danger',
            message: ((await response.json().catch(() => null)) as { message?: string } | null)?.message ?? 'تعذر حذف الإعلان نهائيًا.',
          });
          return;
        }

        if (selectedIdRef.current === listingId) closeListing();
        setActionNotice({
          tone: 'success',
          title: 'تم حذف الإعلان نهائيًا',
          message: 'تم حذف الإعلان وسجلاته المرتبطة من لوحة الإدارة.',
        });
        await loadListings(1);
      } catch {
        setActionNotice({ tone: 'danger', message: 'تعذر الاتصال لحذف الإعلان نهائيًا. حاول مجددًا.' });
      } finally {
        setPendingAction(null);
      }
    },
    [loadListings, previewReadError, closeListing, invalidateLoad, setPendingDeleteAction, setPendingAction, setActionNotice],
  );

  const disposeListingContent = useCallback(async (listingId: string, status: 'sold' | 'rejected') => {
    if (previewReadError || !canDisposeListingContent) return;
    setPendingDeleteAction(null);
    invalidateLoad();
    setPendingAction({ listingId, action: 'content_purge', status });
    setActionNotice(null);
    try {
      const response = await requestListingContentDisposal(listingId, status);
      if (!response.ok) {
        setActionNotice({ tone: 'danger', message: ((await response.json().catch(() => null)) as { message?: string } | null)?.message ?? 'تعذر إتلاف محتوى الإعلان.' });
        return;
      }
      if (selectedIdRef.current === listingId) closeListing();
      setActionNotice({ tone: 'success', title: status === 'sold' ? 'تم إتلاف محتوى الإعلان المباع' : 'تم إتلاف محتوى الإعلان المرفوض',
        message: 'حُذف محتوى الإعلان وصوره ومحادثاته، مع الاحتفاظ بحساب المعلن والسجل المالي.' });
      await loadListings(1);
    } catch {
      setActionNotice({ tone: 'danger', message: 'تعذر تأكيد نتيجة الإتلاف. حدّث القائمة للتحقق قبل المحاولة مجددًا.' });
    } finally {
      setPendingAction(null);
    }
  }, [previewReadError, canDisposeListingContent, invalidateLoad, setPendingDeleteAction, setPendingAction, setActionNotice, closeListing, loadListings]);

  async function deleteSelectedListings() {
    if (!pendingBulkDelete?.listings.length || bulkDeleteInFlight.current || !canManageListings) return;
    const { listings: selected, permanent } = pendingBulkDelete;
    bulkDeleteInFlight.current = true;
    setIsBulkDeleting(true);
    setBulkProcessed(0);
    setBulkResults(null);
    setActionNotice(null);
    invalidateLoad();
    const results: BulkDeleteResult[] = [];
    let stopReason: string | null = null;
    try {
      for (const listing of selected) {
        let error: string | null = stopReason;
        if (!error) {
          try {
            const response = permanent
              ? await requestPermanentListingDelete(listing.id, listing.updatedAt)
              : await requestListingDelete(listing.id, listing);
            if (response.status === 409 || response.status === 412) error = (await response.json().catch(() => null))?.message ?? 'تغيّرت بيانات الإعلان. حدّث القائمة وراجعه.';
            else if (response.status === 404) error = 'الإعلان لم يعد متاحًا.';
            else if (response.status === 429) stopReason = error = 'تم بلوغ حد الطلبات. أعد المحاولة لاحقًا.';
            else if (response.status === 401 || response.status === 403) stopReason = error = 'تعذر التحقق من صلاحية الحذف.';
            else if (!response.ok) error = permanent ? 'تعذر حذف الإعلان نهائيًا.' : 'تعذر حذف الإعلان.';
          } catch {
            error = 'تعذر تأكيد النتيجة. راجع حالة الإعلان قبل إعادة المحاولة.';
          }
        }
        results.push({ listing, error });
        setBulkProcessed(results.length);
      }
      setBulkResults({ items: results, permanent });
      const processedIds = new Set(selected.map(listing => listing.id));
      setBulkSelection(current => current.filter(listing => !processedIds.has(listing.id)));
      setPendingBulkDelete(null);
      await loadListings(1);
    } finally {
      bulkDeleteInFlight.current = false;
      setIsBulkDeleting(false);
    }
  }

  let listingsContent;

  if (isLoading && listings.length === 0) {
    listingsContent = (
      <div className="grid min-h-56 place-items-center text-sm text-muted-foreground">
        جار تحميل الإعلانات...
      </div>
    );
  } else if (listings.length === 0) {
    listingsContent = (
      <div className="grid min-h-56 place-items-center rounded-md border border-dashed text-sm text-muted-foreground">
        {getListingsEmptyMessage(focusedListingId)}
      </div>
    );
  } else {
    listingsContent = (
      <div className="grid gap-3">
        <AdminResultsTable
          columns={['الإعلان', 'المعلن', 'المدينة', 'السعر', 'الحالة', 'تاريخ الإنشاء']}
          selectedId={selectedId}
          onOpen={openListing}
          rows={listings.map(listing => {
            const checked = bulkSelection.some(item => item.id === listing.id);
            return {
              id: listing.id, label: listing.title ?? 'إعلان بدون عنوان', dirty: listingIsDirty(listing),
              cells: [
                <span key="title" className="admin-listing-identity">{listing.images[0] ? <ResilientImage alt="" src={listing.images[0].thumbnailUrl} className="admin-result-image" /> : <ListingNoPhoto className="size-8 shrink-0 rounded-md" />}<strong>{listing.title ?? 'إعلان بدون عنوان'}</strong></span>,
                listing.seller?.name ?? listing.seller?.email ?? 'غير متوفر',
                listing.city ?? 'غير محددة',
                <ListingPrice key="price" price={listing.price} priceMode={listing.priceMode} emptyLabel="غير محدد" />,
                <span key="status" data-admin-status={listing.status} className="admin-status">{statusLabels[listing.status]}</span>,
                <AdminListingDate key="created" value={listing.createdAt} />,
              ],
              selection: canManageListings && !focusedListingId &&
                <label className="items-center justify-center p-1">
                  <input type="checkbox" className="size-4 accent-primary"
                    aria-label={`تحديد ${listing.title ?? listing.id}`} checked={checked}
                    disabled={bulkControlsDisabled || (!checked && bulkSelection.length >= bulkLimit)}
                    onChange={event => {
                      const enabled = event.target.checked;
                      setBulkSelection(current => enabled ? [...current, listing] : current.filter(item => item.id !== listing.id));
                    }} />
                </label>,
            };
          })}
        />


        {!focusedListingId && pagination?.hasMore && (
          <div>
            <div
              ref={listingsLoadMoreRef}
              aria-hidden="true"
              className="h-24 w-full"
            />
          </div>
        )}
      </div>
    );
  }

  return (
    <main className="min-h-screen smartstore-stable-page bg-background text-foreground" dir="rtl">
      <ActionConfirmDialog
        confirmLabel={
          pendingDeleteAction?.contentPurge ? 'إتلاف المحتوى' : pendingDeleteAction?.permanent ? 'حذف نهائي' : 'حذف الإعلان'
        }
        description={
          pendingDeleteAction?.contentPurge
            ? `سيُتلف محتوى الإعلان ${pendingDeleteAction.status === 'sold' ? 'المباع' : 'المرفوض'} وصوره ومحادثاته نهائيًا. سيبقى حساب المعلن والسجل المالي${pendingDeleteAction.status === 'sold' ? ' ووقت البيع' : ''} محفوظًا.`
            : pendingDeleteAction?.permanent
            ? 'سيتم حذف هذا الإعلان نهائيًا ولا يمكن التراجع عن هذا الإجراء.'
            : 'سيتم نقل هذا الإعلان إلى حالة محذوف.'
        }
        onCancel={() => setPendingDeleteAction(null)}
        onConfirm={() => {
          if (!pendingDeleteAction) {
            return;
          }

          if (pendingDeleteAction.contentPurge) {
            void disposeListingContent(pendingDeleteAction.listingId, pendingDeleteAction.status);
          } else if (pendingDeleteAction.permanent) {
            void permanentlyDeleteListing(pendingDeleteAction.listingId);
          } else {
            void deleteListing(pendingDeleteAction.listingId);
          }
        }}
        open={Boolean(pendingDeleteAction)}
        title={
          pendingDeleteAction?.contentPurge
            ? `تأكيد إتلاف محتوى الإعلان ${pendingDeleteAction.status === 'sold' ? 'المباع' : 'المرفوض'}`
            : pendingDeleteAction?.permanent
            ? 'تأكيد الحذف النهائي'
            : 'تأكيد حذف الإعلان'
        }
        tone="danger"
      />
      <ActionConfirmDialog
        open={Boolean(pendingBulkDelete)}
        title={pendingBulkDelete?.permanent ? 'تأكيد الحذف النهائي للمحدد' : 'تأكيد حذف الإعلانات المحددة'}
        description={pendingBulkDelete?.permanent
          ? `سيتم حذف الإعلانات المدرجة نهائيًا وعددها ${formatNumber(pendingBulkDelete.listings.length)}. لا يمكن التراجع عن هذا الإجراء.`
          : `سيتم نقل ${formatNumber(pendingBulkDelete?.listings.length ?? 0)} من الإعلانات المحددة إلى حالة محذوف.`}
        confirmLabel={pendingBulkDelete?.permanent ? 'حذف المحدد نهائيًا' : 'حذف المحدد'}
        loading={isBulkDeleting}
        loadingText="جارٍ حذف الإعلانات…"
        onCancel={() => setPendingBulkDelete(null)}
        onConfirm={() => void deleteSelectedListings()}
        tone="danger"
      >
        <ul className="grid max-h-44 gap-2 overflow-y-auto rounded-md border p-2 text-sm" aria-label="الإعلانات المحددة للحذف">
          {pendingBulkDelete?.listings.map(listing => <li key={listing.id} className="grid gap-0.5 break-words">
            <strong>{listing.title ?? 'إعلان بدون عنوان'}</strong><bdi className="break-all text-xs text-muted-foreground">{listing.id}</bdi>
          </li>)}
        </ul>
        {isBulkDeleting && pendingBulkDelete && <p role="status" className="text-sm text-muted-foreground">
          تمت معالجة {formatNumber(bulkProcessed)} من {formatNumber(pendingBulkDelete.listings.length)}
        </p>}
      </ActionConfirmDialog>
      <FloatingActionNotice
        closeLabel="إغلاق نتيجة إجراء الإدارة"
        message={actionNotice?.message}
        onDismiss={() => setActionNotice(null)}
        open={Boolean(actionNotice)}
        statusLabel={actionNotice?.statusLabel}
        title={actionNotice?.title}
        tone={actionNotice?.tone ?? 'info'}
      />
      <div className="admin-page smartstore-stable-content">
        <AdminPageHeading title="إدارة الإعلانات" />
        {sellerId && <div className="admin-notice flex flex-wrap justify-between gap-2"><span>إعلانات الحساب المحدد</span><Link href="/admin/listings" onClick={clearFilters} prefetch={false} className="text-primary underline">عرض كل الإعلانات</Link></div>}

        {focusedListingId ? (
          <section className="flex flex-wrap items-center justify-between gap-3 rounded-md border bg-secondary px-4 py-3 text-sm text-primary">
            <div className="flex items-center gap-2 font-semibold">
              <Megaphone className="size-4" />
              مراجعة إعلان محدد من البلاغ
            </div>
            <Button asChild variant="outline" className="rounded-md">
              <Link href="/admin/listings" onClick={clearFilters}>
                <ArrowRight className="size-4" />
                عرض كل الإعلانات
              </Link>
            </Button>
          </section>
        ) : (
          <form className="admin-filterbar grid items-end gap-3 md:grid-cols-2 xl:grid-cols-3" onSubmit={event => {
            event.preventDefault();
            const next = { ...defaultFilters, ...extraFilters, query: query.trim(), status, category, categoryOption, carModel };
            if ((next.from && next.to && next.from > next.to) || (next.minPrice && next.maxPrice && Number(next.minPrice) > Number(next.maxPrice))) {
              setNotice('راجع بداية الفترة ونهايتها والحد الأدنى والأعلى للسعر.');
              setBulkSelection([]);
              return;
            }
            if (next.minPrice) next.minPrice = String(Number(next.minPrice));
            if (next.maxPrice) next.maxPrice = String(Number(next.maxPrice));
            if (JSON.stringify(next) === JSON.stringify(appliedFilters)) void loadListings(1);
            else {
              setBulkSelection([]);
              setBulkResults(null);
              setAppliedFilters(next);
            }
          }}>
            <Input
              name="listingSearch"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={adminAccessRole === 'moderator' ? 'ابحث برقم الإعلان أو العنوان أو المعلن أو المدينة' : 'رقم الجوال، رقم الإعلان، العنوان، المعلن أو المدينة'}
              aria-label="بحث الإعلانات"
            />
            <select
              className="h-10 rounded-md border bg-background px-3 text-sm"
              name="listingStatusFilter"
              aria-label="تصفية حالة الإعلان"
              value={status}
              onChange={(event) => {
                const value = event.target.value as AdminListing['status'] | 'all';
                setStatus(value);
                setBulkSelection([]);
                setBulkResults(null);
                setAppliedFilters(current => ({ ...current, status: value }));
              }}
            >
              {statusOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            <label className="grid min-w-0 gap-2 text-sm">التصنيف
              <select className="h-10 min-w-0 rounded-md border bg-background px-3 text-sm" name="listingCategoryFilter" value={category}
                onChange={event => { setCategory(event.target.value); setCategoryOption(''); setCarModel(''); }}>
                <option value="">كل التصنيفات</option>
                {marketplaceCategoryDefinitions.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
              </select>
            </label>
            <CategoryOptionSelect id="admin-listing-category-option-filter" category={category} value={categoryOption} onChange={value => { setCategoryOption(value); setCarModel(''); }} all
              className="h-10 w-full min-w-0 rounded-md border bg-background px-3 text-sm" />
            <CarModelSelect id="admin-listing-car-model-filter" category={category} brand={categoryOption} value={carModel} onChange={setCarModel} all
              className="h-10 w-full min-w-0 rounded-md border bg-background px-3 text-sm" />
            <details className="rounded-md border p-3 md:col-span-2 xl:col-span-3">
              <summary className="cursor-pointer text-sm font-medium">فلاتر إضافية</summary>
              <div className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                <div className="admin-field"><span>المدينة</span><CitySelector name="listingCityFilter" value={extraFilters.city} allValue="" allLabel="كل المدن" placeholder="كل المدن"
                  onValueChange={city => setExtraFilters(current => ({ ...current, city }))} /></div>
                <label className="admin-field">المعلن<Input value={extraFilters.seller} maxLength={254} placeholder={adminAccessRole === 'moderator' ? 'الاسم أو البريد أو رقم الحساب' : 'الاسم أو البريد أو المعرّف أو رقم الجوال'}
                  onChange={event => setExtraFilters(current => ({ ...current, seller: event.target.value }))} /></label>
                <label className="admin-field">تاريخ الإنشاء من<Input type="date" value={extraFilters.from}
                  onChange={event => setExtraFilters(current => ({ ...current, from: event.target.value }))} /></label>
                <label className="admin-field">تاريخ الإنشاء إلى<Input type="date" value={extraFilters.to}
                  onChange={event => setExtraFilters(current => ({ ...current, to: event.target.value }))} /></label>
                <label className="admin-field">أقل سعر<Input type="number" min="0" max={maxMarketplaceAmount} step="0.01" value={extraFilters.minPrice}
                  onChange={event => setExtraFilters(current => ({ ...current, minPrice: event.target.value }))} /></label>
                <label className="admin-field">أعلى سعر<Input type="number" min="0" max={maxMarketplaceAmount} step="0.01" value={extraFilters.maxPrice}
                  onChange={event => setExtraFilters(current => ({ ...current, maxPrice: event.target.value }))} /></label>
              </div>
            </details>
            <label className="admin-field">الترتيب<select className="h-10 min-w-0 rounded-md border bg-background px-3 text-sm" value={extraFilters.sort}
              onChange={event => setExtraFilters(current => ({ ...current, sort: event.target.value }))}>
              <option value="updated">آخر تحديث</option><option value="newest">الأحدث إنشاءً</option><option value="oldest">الأقدم إنشاءً</option>
            </select></label>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" className="rounded-md bg-primary hover:bg-primary/90"><Search className="size-4" />بحث</Button>
              <Button type="button" variant="outline" onClick={clearFilters}>مسح الفلاتر</Button>
            </div>
          </form>
        )}

        {(adminAccessNotice || notice) && (
          <div className="rounded-md border bg-card px-4 py-3 text-sm text-muted-foreground shadow-sm">
            {adminAccessNotice || notice}
          </div>
        )}

        <section className="admin-section">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-sm font-bold">
              {getListingsSectionTitle(focusedListingId, pagination)}
            </h2>
            <Button variant="outline" className="rounded-md" onClick={() => void loadListings(1)}>
              <RefreshCw className="size-4" />
              تحديث
            </Button>
          </div>

          {canManageListings && !focusedListingId && (displaySelection.length > 0 || bulkSelection.length > 0) &&
            <div className="mb-3 flex flex-wrap items-center gap-2 rounded-md border p-2" aria-label="إجراءات الإعلانات المحددة">
              <Button variant="outline" size="sm" disabled={bulkControlsDisabled || displaySelection.length === 0} onClick={() => {
                setBulkSelection(isDisplaySelected ? [] : displaySelection);
              }}>{isDisplaySelected ? 'إلغاء التحديد' : listings.length > bulkLimit ? `تحديد أول ${formatNumber(bulkLimit)} إعلانًا` : 'تحديد الإعلانات المعروضة'}</Button>
              {bulkSelection.length > 0 && <>
                <span role="status" className="text-sm">المحدد {formatNumber(bulkSelection.length)}</span>
                {!isDisplaySelected && <Button variant="ghost" size="sm" disabled={isBulkDeleting} onClick={() => setBulkSelection([])}>إلغاء التحديد</Button>}
                {deletableSelection.length > 0 && <Button variant="outline" size="sm" className="text-destructive"
                  disabled={!canDeleteSelection(deletableSelection)}
                  onClick={() => setPendingBulkDelete({ listings: deletableSelection, permanent: false })}><Trash2 className="size-4" />حذف المحدد</Button>}
                {permanentlyDeletableSelection.length > 0 && <Button variant="outline" size="sm" className="text-destructive"
                  disabled={!canDeleteSelection(permanentlyDeletableSelection)}
                  onClick={() => setPendingBulkDelete({ listings: permanentlyDeletableSelection, permanent: true })}><Trash2 className="size-4" />حذف نهائي للمحدد</Button>}
                {selectionHasEdits && <p className="text-sm text-muted-foreground">احفظ التعديلات المفتوحة أو ألغِ تحديد الإعلان المعدّل.</p>}
                {selectionNeedsRefresh && <p className="text-sm text-muted-foreground">حدّث القائمة ثم أعد تحديد الإعلانات.</p>}
              </>}
            </div>}
          {bulkResults && <section className="mb-3 grid gap-2 rounded-md border p-3" aria-label={bulkResults.permanent ? 'نتيجة الحذف النهائي' : 'نتيجة الحذف'}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p role="status" className="text-sm font-bold">{bulkResults.permanent ? 'تم حذف الإعلانات نهائيًا' : 'تم حذف الإعلانات'} · {formatNumber(bulkResults.items.filter(result => !result.error).length)} من {formatNumber(bulkResults.items.length)}</p>
              <Button variant="ghost" size="sm" onClick={() => setBulkResults(null)}>إغلاق النتيجة</Button>
            </div>
            <details className="text-sm" open={bulkResults.items.some(result => result.error) || undefined}>
              <summary className="cursor-pointer">نتيجة كل إعلان</summary>
              <ul className="mt-2 grid max-h-48 gap-2 overflow-y-auto">
                {bulkResults.items.map(({ listing, error }) => <li key={listing.id} className="break-words">
                  <strong>{listing.title ?? listing.id}</strong> · {error ?? 'تم الحذف'}
                </li>)}
              </ul>
            </details>
          </section>}
          {listingsContent}
        {selectedListing && <AdminRecordPreview
          open title="معاينة الإعلان" dirty={listingIsDirty(selectedListing)} busy={Boolean(pendingAction) || Boolean(pendingDeleteAction)}
          onClose={closeListing}
          onPrevious={selectedIndex > 0 ? () => openListing(listings[selectedIndex - 1].id) : undefined}
          onNext={selectedIndex >= 0 && selectedIndex < listings.length - 1 ? () => openListing(listings[selectedIndex + 1].id) : undefined}
        >
          {previewReadError && <div role="alert" className="grid gap-3 rounded-md border border-(--admin-warning)/40 p-3 text-sm">
            <p>{previewReadError}</p>
            <Button variant="outline" disabled={isLoading} onClick={() => void loadListings(1)}>إعادة التحقق من الإعلان</Button>
          </div>}
          {Boolean(edits[selectedListing.id]?.conflicts.length) && <div role="alert" className="grid gap-3 rounded-md border border-(--admin-warning)/40 p-3 text-sm">
            <p>تغيرت هذه البيانات أثناء تعديلك. راجع القيم الحالية قبل الحفظ:</p>
            <dl className="grid gap-2">{edits[selectedListing.id].conflicts.map(field => <div key={field}>
              <dt className="font-semibold">{({ title: 'العنوان', description: 'الوصف', category: 'التصنيف', categoryOption: 'نوع التصنيف', carModel: 'الموديل', city: 'المدينة', condition: 'حالة المنتج', price: 'السعر', priceMode: 'طريقة السعر', status: 'حالة الإعلان' })[field]}</dt>
              <dd className="whitespace-pre-wrap break-words">{field === 'status' ? statusOptions.find(option => option.value === edits[selectedListing.id].base.status)?.label
                : field === 'price' && edits[selectedListing.id].base.price ? <SaudiRiyalAmount amount={Number(edits[selectedListing.id].base.price)} />
                  : edits[selectedListing.id].base[field] || 'غير محدد'}</dd>
            </div>)}</dl>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={() => setEdits(current => ({ ...current,
                [selectedListing.id]: reconcileListingEdit(undefined, current[selectedListing.id].base) }))}>استخدام البيانات الحالية</Button>
              <Button variant="outline" onClick={() => setEdits(current => ({ ...current,
                [selectedListing.id]: { ...current[selectedListing.id], conflicts: [] } }))}>الاحتفاظ بتعديلاتي</Button>
            </div>
          </div>}
          <AdminListingCard
            key={selectedListing.id}
            listing={selectedListing}
            draft={edits[selectedListing.id]?.draft ?? createDraft(selectedListing)}
            saveBlocked={!listingIsDirty(selectedListing) || Boolean(edits[selectedListing.id]?.conflicts.length)}
            canManageListings={canManageListings}
            canReadHistory={adminAccessRole === 'owner' || adminAccessRole === 'admin'}
            canDisposeListingContent={canDisposeListingContent}
            readOnly={Boolean(previewReadError)}
            onUpdateDraft={updateDraft}
            onSave={(listingId) => void saveListing(listingId)}
            onDelete={(listingId) =>
              setPendingDeleteAction({ listingId, permanent: false })
            }
            onPermanentDelete={(listingId) =>
              setPendingDeleteAction({ listingId, permanent: true })
            }
            onDisposeListingContent={(listingId, status) => setPendingDeleteAction({ listingId, permanent: false, contentPurge: true, status })}
            onMediaRemoved={(listingId, imageIds) => {
              const withoutRemovedImages = (row: AdminListing) => row.id === listingId && imageIds.length
                ? { ...row, images: row.images.filter(image => !imageIds.includes(image.id)) } : row;
              setListings(current => current.map(withoutRemovedImages));
              setSelectedSnapshot(current => current && withoutRemovedImages(current));
              void loadListings(1);
            }}
            pendingAction={pendingAction}
          />
        </AdminRecordPreview>}
        </section>
      </div>
    </main>
  );
}

function requestListingDelete(listingId: string, listing?: Pick<AdminListing, 'updatedAt'>) {
  return fetch(`/api/admin/listings/${encodeURIComponent(listingId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'deleted', ...(listing?.updatedAt ? { expectedUpdatedAt: listing.updatedAt } : {}) }),
  });
}

function requestPermanentListingDelete(listingId: string, updatedAt?: string) {
  return fetch(`/api/admin/listings/${encodeURIComponent(listingId)}`, {
    method: 'DELETE',
    headers: updatedAt ? { 'If-Match': `"${updatedAt}"` } : undefined,
  });
}

function requestListingContentDisposal(listingId: string, status: 'sold' | 'rejected') {
  const mode = status === 'sold' ? 'purgeSold' : 'purgeRejected';
  return fetch(`/api/admin/listings/${encodeURIComponent(listingId)}?${mode}=1`, { method: 'DELETE' });
}

export default function AdminListingsPage() {
  return (
    <Suspense fallback={null}>
      <AdminListingsPageContent />
    </Suspense>
  );
}
