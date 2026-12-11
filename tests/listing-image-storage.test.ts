import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import sharp from 'sharp';

import { POST as uploadListingImage } from '@/app/api/marketplace/listings/[listingId]/images/route';
import {
  canUseImageDataUrlFallback,
  createPersistentImageDataUrl,
  createPersistentListingImageUrl,
} from '@/agent/marketplace/listing-image-storage';
import { defaultMaxListingImages } from '@/agent/marketplace/listing-image-limits';
import {
  addListingImageForSeller,
  createHistoricalListingForTests as createListingDraft,
  listSellerListings,
} from '@/agent/marketplace/store';
import { createSessionCookie } from '@/lib/auth/session';

test('creates a persistent image data URL for database-backed listings', () => {
  const url = createPersistentImageDataUrl(
    new Uint8Array([1, 2, 3]),
    'image/png',
  );

  assert.equal(url, 'data:image/png;base64,AQID');
});

test('disables listing image data URL fallback in production', async () => {
  const env = process.env as Record<string, string | undefined>;
  const previousNodeEnv = env.NODE_ENV;
  const previousStorage = env.SMARTSTORE_IMAGE_STORAGE;
  env.NODE_ENV = 'production';
  delete env.SMARTSTORE_IMAGE_STORAGE;

  try {
    assert.equal(canUseImageDataUrlFallback(), false);
    await assert.rejects(
      createPersistentListingImageUrl({
        data: new Uint8Array([1, 2, 3]),
        mediaType: 'image/png',
        imageId: 'production-image',
      }),
      /object storage is required in production/,
    );
  } finally {
    if (previousNodeEnv === undefined) {
      delete env.NODE_ENV;
    } else {
      env.NODE_ENV = previousNodeEnv;
    }

    if (previousStorage === undefined) {
      delete env.SMARTSTORE_IMAGE_STORAGE;
    } else {
      env.SMARTSTORE_IMAGE_STORAGE = previousStorage;
    }
  }
});

test('returns a controlled error for malformed listing image uploads', async () => {
  const listing = createListingDraft({
    sellerId: 'seller:malformed-image-upload',
    category: 'cars',
    title: 'Malformed upload listing',
  });
  const response = await uploadListingImage(
    new Request(
      `https://smartstore.test/api/marketplace/listings/${listing.id}/images`,
      {
        method: 'POST',
        headers: {
          'content-type': 'multipart/form-data; boundary=broken',
          cookie: createSessionCookie({
            id: 'seller:malformed-image-upload',
            email: 'malformed-upload@example.com',
          }),
        },
        body: 'not-a-valid-multipart-body',
      },
    ),
    { params: Promise.resolve({ listingId: listing.id }) },
  );
  const body = (await response.json()) as { error?: string };

  assert.equal(response.status, 400);
  assert.equal(body.error, 'invalid_multipart_form_data');
});

test('manual upload accepts eight images and rejects the ninth', async (t) => {
  const listing = createListingDraft({
    sellerId: 'seller:unconditional-images', category: 'cars', title: 'Car listing',
  });
  const cookie = createSessionCookie({ id: listing.sellerId, email: 'images@example.test' });
  const bytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#000000' } }).png().toBuffer();
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected external request'); });
  for (let index = 0; index < defaultMaxListingImages; index++) {
    const data = new FormData();
    data.set('image', new File([bytes], `small-${index}.png`, { type: 'image/png' }));
    data.set('isRelevantToListing', 'false');
    data.set('hasDetectedSensitiveInfo', 'true');
    const response = await uploadListingImage(new Request(
      `https://smartstore.test/api/marketplace/listings/${listing.id}/images`,
      { method: 'POST', headers: { cookie }, body: data },
    ), { params: Promise.resolve({ listingId: listing.id }) });
    const body = await response.json();
    assert.equal(response.status, 201);
    assert.equal(body.image.status, 'approved');
    assert.ok(body.image.thumbnailUrl);
    assert.ok(body.image.displayUrl);
  }
  const response = await uploadListingImage(new Request(
    `https://smartstore.test/api/marketplace/listings/${listing.id}/images`,
    { method: 'POST', headers: { cookie } },
  ), { params: Promise.resolve({ listingId: listing.id }) });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, 'listing_image_limit_reached');
  assert.equal(network.mock.callCount(), 0);
  assert.equal(listSellerListings(listing.sellerId)[0].images.length, defaultMaxListingImages);
});

test('adding a second photo preserves the previous image', async (t) => {
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected external request'); });
  const listing = createListingDraft({ sellerId: 'seller:second-image', category: 'other', title: 'Desk' });
  addListingImageForSeller(listing.id, listing.sellerId, {
    id: 'first-photo', listingId: listing.id,
    originalUrl: 'https://example.com/a.jpg', displayUrl: 'https://example.com/a.jpg', thumbnailUrl: 'https://example.com/a.jpg',
    status: 'approved', qualityScore: 90, isPrimary: true, enhancements: [],
  });
  const bytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#ffffff' } }).png().toBuffer();
  const data = new FormData();
  data.set('image', new File([bytes], 'product.png', { type: 'image/png' }));
  const response = await uploadListingImage(new Request(
    `https://smartstore.test/api/marketplace/listings/${listing.id}/images`,
    { method: 'POST', headers: { cookie: createSessionCookie({ id: listing.sellerId, email: 'second-photo@example.test' }) }, body: data },
  ), { params: Promise.resolve({ listingId: listing.id }) });
  assert.equal(response.status, 201);
  const payload = await response.json();
  assert.equal(payload.image.status, 'approved');
  assert.equal(network.mock.callCount(), 0);
  const images = listSellerListings(listing.sellerId)[0].images;
  assert.equal(images.length, 2);
  assert.ok(images.some(image => image.id === 'first-photo'));
  assert.ok(images.some(image => image.id === payload.image.id));
});

test('rejects listing image uploads when declared type does not match bytes', async () => {
  const listing = createListingDraft({
    sellerId: 'seller:spoofed-image-upload',
    category: 'cars',
    title: 'Spoofed upload listing',
  });
  addListingImageForSeller(listing.id, 'seller:spoofed-image-upload', {
    id: 'existing-approved-primary-image',
    listingId: listing.id,
    originalUrl: 'https://example.com/existing.jpg',
    displayUrl: 'https://example.com/existing-display.webp',
    thumbnailUrl: 'https://example.com/existing-thumbnail.webp',
    isPrimary: true,
    qualityScore: 90,
    status: 'approved',
    enhancements: [],
  });
  const jpegBytes = await sharp({
    create: {
      width: 64,
      height: 64,
      channels: 3,
      background: '#ffffff',
    },
  })
    .jpeg()
    .toBuffer();
  const formData = new FormData();
  formData.set(
    'image',
    new File([jpegBytes], 'spoofed.png', { type: 'image/png' }),
  );

  const response = await uploadListingImage(
    new Request(
      `https://smartstore.test/api/marketplace/listings/${listing.id}/images`,
      {
        method: 'POST',
        headers: {
          cookie: createSessionCookie({
            id: 'seller:spoofed-image-upload',
            email: 'spoofed-upload@example.com',
          }),
        },
        body: formData,
      },
    ),
    { params: Promise.resolve({ listingId: listing.id }) },
  );
  const body = (await response.json()) as { error?: string };

  assert.equal(response.status, 415);
  assert.equal(body.error, 'image_type_mismatch');
});

test('database listing image writes use serializable transactions', () => {
  const repository = readFileSync(
    'agent/marketplace/repository.ts',
    'utf8',
  );

  assert.match(repository, /addListingImageForSeller/);
  assert.match(repository, /prisma\.\$transaction/);
  assert.match(repository, /TransactionIsolationLevel\.Serializable/);
});
