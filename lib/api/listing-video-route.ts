import { ListingVideoError } from '@/agent/marketplace/listing-video-media';
import { noStoreHeaders } from './no-store';

export function listingVideoResponse(body: object, status = 200) {
  return Response.json(body, { status, headers: noStoreHeaders });
}

export async function listingVideoRoute(work: () => Promise<object | Response>) {
  try {
    const result = await work();
    return result instanceof Response ? result : listingVideoResponse(result);
  } catch (error) {
    if (error instanceof ListingVideoError) return listingVideoResponse({ error: error.code }, error.status);
    throw error;
  }
}
