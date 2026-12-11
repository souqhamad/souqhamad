import { headers } from 'next/headers';
import { getAuthSession } from '@/lib/auth/session';

/** Browser administration keeps its existing verified session and URL contracts. */
export async function getPageSession() {
  return getAuthSession(new Request('https://souqhamad.com/', { headers: await headers() }));
}

export async function getListingPreviewSession(listingId: string) {
  const url = new URL(`/listings/${encodeURIComponent(listingId)}`, 'https://souqhamad.com');
  return getAuthSession(new Request(url, { headers: await headers() }), { allowListingPreview: true });
}
