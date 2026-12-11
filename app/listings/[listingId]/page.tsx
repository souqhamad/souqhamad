import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getListing } from '@/agent/marketplace/repository';
import { getPublishedListingVideo } from '@/agent/marketplace/listing-video';
import { hasVerifiedModeratorAccess } from '@/lib/auth/authorization';
import { getAdminRecordPreviewSession } from '@/lib/mobile/page-session';
import { AuthSessionProvider } from '@/hooks/use-auth-session';
import { CustomerAppGateway } from '@/components/customer-app-gateway';
import { AdminListingPreview } from '@/components/admin/customer-record-preview';

type PageProps = { params: Promise<{ listingId: string }> };
export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { listingId } = await params;
  const listing = await getListing(listingId, { publicOnly: true });
  if (!listing || listing.status !== 'published') return { title: 'الإعلان غير متاح', robots: { index: false } };
  const image = listing.images.find(image => image.status === 'approved' && image.isPrimary)
    || listing.images.find(image => image.status === 'approved');
  const url = `/listings/${encodeURIComponent(listing.id)}`;
  const title = `${listing.title || 'إعلان'} | سوق حمد`;
  const description = listing.description?.slice(0, 180);
  const imageUrl = image?.displayUrl || image?.thumbnailUrl;
  return { title, description, alternates: { canonical: url }, openGraph: { title, description, url, images: imageUrl ? [imageUrl] : [] }, twitter: { card: imageUrl ? 'summary_large_image' : 'summary', title, description, images: imageUrl ? [imageUrl] : [] } };
}

export default async function ListingDetailsPage({ params }: PageProps) {
  const { listingId } = await params;
  const [listing, session] = await Promise.all([getListing(listingId), getAdminRecordPreviewSession('listings', listingId)]);
  if (!listing) notFound();
  if (await hasVerifiedModeratorAccess(session)) {
    const video = listing.status === 'published' ? await getPublishedListingVideo(listingId) : null;
    return <AuthSessionProvider scope="admin">
      <AdminListingPreview listing={listing} video={video ? { id: video.id, posterUrl: video.posterUrl } : null} />
    </AuthSessionProvider>;
  }
  if (listing.status !== 'published' || !await getListing(listingId, { publicOnly: true })) notFound();
  return <CustomerAppGateway path={`/listings/${encodeURIComponent(listing.id)}`} />;
}
