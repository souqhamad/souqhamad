import Link from 'next/link';
import type { ReactNode } from 'react';
import type { ListingRecord } from '@/agent/marketplace/store';
import type { PublicSellerProfile } from '@/agent/marketplace/repository';
import { ListingImageGallery } from '@/app/listings/[listingId]/listing-image-gallery';
import { formatMarketplaceCategory, marketplaceCategoryUsesCondition } from '@/lib/marketplace/categories';
import { marketplaceCategoryOptionAttribute } from '@/lib/marketplace/category-options';
import { formatAttributeLabel, formatCondition } from '@/lib/marketplace/listing-presentation';
import { ListingAttributeValue, ListingPrice } from '@/components/saudi-riyal-amount';
import { ThemeSync } from '@/components/theme-toggle';
import { adminListingStatusLabels } from '@/lib/admin/listing-status';
import { AdminRecordAccess } from './admin-record-access';
import { AdminListingVideo, type PublishedVideoPreview } from './listing-media-controls';
import '@/app/admin/palette.css';

function PreviewFrame({ children, back, requiredRole = 'admin' }: { children: ReactNode; back: string; requiredRole?: 'admin' | 'moderator' }) {
  return (
    <div className="admin-viewport bg-background text-foreground" dir="rtl">
      <ThemeSync />
      <AdminRecordAccess requiredRole={requiredRole}>
        <main className="min-h-dvh bg-background px-4 text-foreground" data-admin-record-preview>
          <div className="mx-auto grid max-w-3xl grid-cols-1 gap-5">
            <header className="flex flex-wrap items-center justify-between gap-3 border-b py-4">
              <span className="font-bold">معاينة الإدارة</span>
              <Link href={back} prefetch={false} className="rounded-lg border bg-card px-4 py-2 text-sm font-semibold text-primary hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring">
                العودة إلى الإدارة
              </Link>
            </header>
            {children}
          </div>
        </main>
      </AdminRecordAccess>
    </div>
  );
}

export function AdminListingPreview({ listing, video }: { listing: ListingRecord; video: PublishedVideoPreview | null }) {
  const images = listing.images.filter(image => image.status === 'approved').flatMap(image => {
    const displayUrl = image.displayUrl || image.originalUrl;
    if (!displayUrl) return [];
    return [{ id: image.id, originalUrl: displayUrl, displayUrl, thumbnailUrl: image.thumbnailUrl || displayUrl }];
  });
  return <PreviewFrame back="/admin/listings" requiredRole="moderator">
    <h1 className="break-words text-xl font-bold">{listing.title || 'إعلان بدون عنوان'}</h1>
    <dl className="grid grid-cols-2 gap-3 text-sm">
      {Object.entries({
        'معرف الإعلان': listing.id,
        'حالة الإعلان': <span data-admin-status={listing.status} className="inline-block rounded-md px-2.5 py-1 text-xs font-semibold">
          {adminListingStatusLabels[listing.status] ?? listing.status}
        </span>,
        'التصنيف': formatMarketplaceCategory(listing.category),
        'السعر': <ListingPrice price={listing.price} priceMode={listing.priceMode} />,
        'المدينة': listing.city,
        ...(marketplaceCategoryUsesCondition(listing.category, listing.attributes?.[marketplaceCategoryOptionAttribute])
          ? { 'حالة المنتج': formatCondition(listing.condition, listing.attributes?.conditionDetails) } : {}),
      }).map(([label, value]) => <div key={label} className="min-w-0 rounded-lg border bg-card p-3 text-card-foreground"><dt className="text-muted-foreground">{label}</dt><dd className="mt-1 break-words">{value || '—'}</dd></div>)}
    </dl>
    <p className="whitespace-pre-wrap break-words text-sm leading-7">{listing.description}</p>
    <dl className="grid gap-2 text-sm">{Object.entries(listing.attributes || {}).filter(([key]) => key !== 'conditionDetails').map(([key, value]) => <div key={key} className="flex flex-wrap justify-between gap-3 border-b py-2"><dt>{formatAttributeLabel(key)}</dt><dd className="max-w-full break-words"><ListingAttributeValue name={key} value={value} /></dd></div>)}</dl>
    <ListingImageGallery images={images} showNoPhoto={listing.images.length === 0} title={listing.title || 'صور الإعلان'} />
    {video && <AdminListingVideo listingId={listing.id} video={video} />}
    <p className="break-words text-sm">معرف المعلن: {listing.sellerId}</p>
  </PreviewFrame>;
}

export function AdminSellerPreview({ seller }: { seller: PublicSellerProfile }) {
  return <PreviewFrame back="/admin/users">
    <h1 className="break-words text-xl font-bold">{seller.name}</h1>
    <p className="break-words text-sm">معرف المعلن: {seller.id}</p>
    <h2 className="font-bold">الإعلانات المنشورة ({seller.publishedListingCount})</h2>
    {seller.publishedListingCount === 0 && <p className="rounded-lg border bg-card p-3 text-sm text-muted-foreground">لا توجد إعلانات منشورة لهذا الحساب.</p>}
    <div className="grid grid-cols-1 gap-2">{seller.listings.map(listing => <Link key={listing.id} href={`/listings/${encodeURIComponent(listing.id)}`} prefetch={false} className="grid grid-cols-1 gap-2 break-words rounded-lg border bg-card p-4 text-sm text-card-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"><strong className="text-primary">{listing.title || 'إعلان بدون عنوان'}</strong><span><ListingPrice price={listing.price} priceMode={listing.priceMode} /> · {listing.city}</span></Link>)}</div>
  </PreviewFrame>;
}
