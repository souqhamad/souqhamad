import { headers } from 'next/headers';
import { getAuthSession } from '@/lib/auth/session';

/** A preview route can read a staff session for its own resource only. */
export async function getAdminRecordPreviewSession(resource: 'listings' | 'sellers', id: string) {
  const url = new URL(`/${resource}/${encodeURIComponent(id)}`, 'https://souqhamad.com');
  return getAuthSession(new Request(url, { headers: await headers() }), { adminPreview: resource });
}
