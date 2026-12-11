import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getPublicSellerProfile, getSellerProfileForAdministration } from '@/agent/marketplace/repository';
import { hasVerifiedAdminAccess } from '@/lib/auth/authorization';
import { getAdminRecordPreviewSession } from '@/lib/mobile/page-session';
import { AuthSessionProvider } from '@/hooks/use-auth-session';
import { CustomerAppGateway } from '@/components/customer-app-gateway';
import { AdminSellerPreview } from '@/components/admin/customer-record-preview';

type PageProps = { params: Promise<{ sellerId: string }> };
export const dynamic = 'force-dynamic';

async function resolveSellerId(params: PageProps['params']) {
  const { sellerId } = await params;
  try {
    return decodeURIComponent(sellerId);
  } catch {
    return sellerId;
  }
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const sellerId = await resolveSellerId(params);
  const seller = await getPublicSellerProfile(sellerId, { includeListings: false });
  if (!seller) return { title: 'المعلن غير متاح', robots: { index: false } };
  const title = `${seller.name} | سوق حمد`;
  const url = `/sellers/${encodeURIComponent(seller.id)}`;
  return { title, alternates: { canonical: url }, openGraph: { title, url } };
}

export default async function SellerProfilePage({ params }: PageProps) {
  const sellerId = await resolveSellerId(params);
  const session = await getAdminRecordPreviewSession('sellers', sellerId);
  if (await hasVerifiedAdminAccess(session)) {
    const seller = await getSellerProfileForAdministration(sellerId);
    if (!seller) notFound();
    return <AuthSessionProvider scope="admin"><AdminSellerPreview seller={seller} /></AuthSessionProvider>;
  }
  const seller = await getPublicSellerProfile(sellerId, { includeListings: false });
  if (!seller) notFound();
  return <CustomerAppGateway path={`/sellers/${encodeURIComponent(seller.id)}`} />;
}
