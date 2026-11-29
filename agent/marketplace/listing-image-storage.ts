import { getListing } from './repository';

import { incrementRuntimeCounter } from '@/lib/observability/runtime-metrics';

import {
  createListingImageVariants,
} from './listing-image-variants';
import { createListingImageDeliveryUrls } from './listing-image-delivery';
import { verifyListingImageDelivery } from './listing-image-readiness';
import { deleteListingObject, storeListingObject, type ListingObjectStoragePlan } from './object-storage';
import { discardPreparedListingImageDelivery, prepareListingImageDelivery } from './prepared-image-delivery';
import type { ListingImage } from './types';

const supportedMimeTypes = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
]);

export type UploadedListingImage = {
  data: Uint8Array;
  mediaType: string;
  fileName?: string;
  displayData?: Uint8Array;
  displayMediaType?: string;
  displayFileName?: string;
  thumbnailData?: Uint8Array;
  thumbnailMediaType?: string;
  thumbnailFileName?: string;
};

export function createPersistentImageDataUrl(
  data: Uint8Array,
  mediaType: string,
) {
  if (!supportedMimeTypes.has(mediaType)) {
    return null;
  }

  return `data:${mediaType};base64,${Buffer.from(data).toString('base64')}`;
}

export function canUseImageDataUrlFallback() {
  return process.env.NODE_ENV !== 'production';
}

export async function createPersistentListingImageUrl({
  data,
  mediaType,
  imageId,
  fileName,
  variant = 'original',
  storagePlan,
}: {
  data: Uint8Array;
  mediaType: string;
  imageId: string;
  fileName?: string;
  variant?: 'original' | 'display' | 'thumbnail';
  storagePlan?: ListingObjectStoragePlan;
}) {
  if (!supportedMimeTypes.has(mediaType)) {
    return null;
  }

  const storedObject = await storeListingObject({
    data,
    mediaType,
    imageId,
    fileName,
    variant,
  }, storagePlan);

  if (storedObject?.url) {
    return storedObject.url;
  }

  if (!canUseImageDataUrlFallback()) {
    throw new Error('Listing image object storage is required in production.');
  }

  return createPersistentImageDataUrl(data, mediaType);
}

export async function storeListingImageDelivery({
  imageId,
  variants,
  cleanupOnFailure = true,
}: {
  imageId: string;
  original?: UploadedListingImage;
  variants: Awaited<ReturnType<typeof createListingImageVariants>>;
  cleanupOnFailure?: boolean;
}) {
  const prepared = await prepareListingImageDelivery(imageId, variants);
  const objectImageId = prepared?.objectImageId ?? imageId;
  const results = await Promise.allSettled([
    createPersistentListingImageUrl({ ...variants.display, imageId: objectImageId, variant: 'display', storagePlan: prepared?.display }),
    createPersistentListingImageUrl({ ...variants.thumbnail, imageId: objectImageId, variant: 'thumbnail', storagePlan: prepared?.thumbnail }),
  ]);
  if (results.some(result => result.status === 'rejected' || !result.value)) {
    incrementRuntimeCounter('image.delivery.incomplete');
    const storedUrls = results.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []);
    if (prepared) {
      await discardPreparedListingImageDelivery({ originalUrl: prepared.display.url,
        displayUrl: prepared.display.url, thumbnailUrl: prepared.thumbnail.url });
    } else if (cleanupOnFailure && storedUrls.length) {
      try {
        await deleteListingObject({ imageId, urls: storedUrls });
      } catch {
        incrementRuntimeCounter('image.delivery.cleanup_incomplete');
        console.warn('[listing_image_variant_storage] cleanup=incomplete');
      }
    }
    // Shared deterministic chat objects remain available for a safe later retry.
    throw new Error('Listing image delivery variants could not be stored completely.');
  }
  const [displayUrl, thumbnailUrl] = results.map(result =>
    result.status === 'fulfilled' ? result.value! : '',
  );
  // A failed CDN probe must not delete successfully stored immutable objects.
  // Unattached prepared receipts retain their existing delayed cleanup policy.
  await verifyListingImageDelivery({ displayUrl, thumbnailUrl });
  // The database still exposes originalUrl for backwards compatibility. It
  // aliases the largest retained WebP derivative; uploaded/master bytes are
  // never written to public object storage.
  return createListingImageDeliveryUrls(displayUrl, { displayUrl, thumbnailUrl });
}

export async function discardUnattachedListingImage(image: Pick<ListingImage, 'id' | 'listingId' | 'originalUrl' | 'displayUrl' | 'thumbnailUrl'>) {
  try {
    if (await discardPreparedListingImageDelivery(image)) return;
    // A failed database response does not prove that its transaction rolled back.
    const listing = await getListing(image.listingId);
    if (listing?.images.some(saved => saved.id === image.id)) return;
    await deleteListingObject({ imageId: image.id, urls: [image.originalUrl, image.displayUrl, image.thumbnailUrl] });
  } catch (error) {
    console.warn(`[listing_image_cleanup] failure=${error instanceof Error ? error.name : 'UnknownError'}`);
  }
}
