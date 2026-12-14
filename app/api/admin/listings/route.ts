import type { Prisma } from '@prisma/client';
import { readContactSearch } from '@/lib/admin/contact-search';
import { contactWhere, invalidContactSearch } from '@/lib/admin/contact-lookup';
import { createListingImageDeliveryUrls } from '@/agent/marketplace/listing-image-delivery';
import { getPublishedListingVideo } from '@/agent/marketplace/listing-video';
import { hasVerifiedAdminAccess, hasVerifiedModeratorAccess } from '@/lib/auth/authorization';
import { adminListingStatusOptions } from '@/lib/admin/listing-status';
import { getAuthSession } from '@/lib/auth/session';
import { prisma } from '@/lib/db/prisma';
import { noStoreHeaders } from '@/lib/api/no-store';
import { createPaginationMeta, parsePaginationFromRequest } from '@/lib/pagination';
import { isMarketplaceCategory, marketplaceCategoryUsesCondition } from '@/lib/marketplace/categories';
import { getListingCategoryOption, getMarketplaceCategoryOption, marketplaceCategoryOptionAttribute } from '@/lib/marketplace/category-options';
import { getMarketplaceCarModel, marketplaceCarModelAttribute } from '@/lib/marketplace/car-models';
import { maxMarketplaceAmount, readListingPrice } from '@/lib/marketplace/amounts';

export const dynamic = 'force-dynamic';

function mapListing(listing: {
  id: string;
  sellerId: string;
  category: string;
  attributes?: unknown;
  title: string | null;
  description: string | null;
  price: unknown;
  priceMode: string | null;
  city: string | null;
  condition: string | null;
  status: string;
  views: number;
  messageCount: number;
  favoriteCount: number;
  createdAt: Date;
  firstPublishedAt?: Date | null;
  updatedAt: Date;
  seller?: { email: string; name: string | null } | null;
  images?: Array<{ id: string; originalUrl: string; displayUrl: string; thumbnailUrl: string; isPrimary: boolean }>;
}) {
  return {
    id: listing.id,
    sellerId: listing.sellerId,
    seller: listing.seller,
    category: listing.category,
    attributes: listing.attributes,
    title: listing.title,
    description: listing.description,
    price: readListingPrice(listing.price, listing.priceMode) ?? null,
    priceMode: listing.priceMode,
    city: listing.city,
    condition: marketplaceCategoryUsesCondition(listing.category, getListingCategoryOption(listing)?.id) ? listing.condition : null,
    status: listing.status,
    views: listing.views,
    messageCount: listing.messageCount,
    favoriteCount: listing.favoriteCount,
    createdAt: listing.createdAt.toISOString(),
    firstPublishedAt: listing.firstPublishedAt?.toISOString() ?? null,
    updatedAt: listing.updatedAt.toISOString(),
    images:
      listing.images?.map((image) => ({
        ...image,
        ...createListingImageDeliveryUrls(image.originalUrl, { displayUrl: image.displayUrl, thumbnailUrl: image.thumbnailUrl }),
      })) ?? [],
  };
}

function dateBoundary(value: string | null, end = false) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) return null;
  const boundary = new Date(`${value}T00:00:00+03:00`);
  return end ? new Date(boundary.getTime() + 86_400_000) : boundary;
}

const listingSort = {
  updated: { updatedAt: 'desc' },
  newest: { createdAt: 'desc' },
  oldest: { createdAt: 'asc' },
} satisfies Record<string, Prisma.ListingOrderByWithRelationInput>;

function priceBoundary(value: string | null) {
  if (!value || !/^\d+(\.\d{1,2})?$/.test(value)) return null;
  const price = Number(value);
  return price <= maxMarketplaceAmount ? price : null;
}

export async function GET(request: Request) {
  const session = getAuthSession(request);

  if (!session) {
    return Response.json({ error: 'auth_required' }, { status: 401 });
  }

  if (!(await hasVerifiedModeratorAccess(session))) {
    return Response.json({ error: 'admin_required' }, { status: 403 });
  }

  const url = new URL(request.url);
  const listingId = url.searchParams.get('listingId')?.trim();
  if (url.searchParams.get('view') === 'details') {
    if (!listingId) return Response.json({ error: 'listing_id_required' }, { status: 400, headers: noStoreHeaders });
    const history = parsePaginationFromRequest(request, { defaultLimit: 12, maxLimit: 24 });
    const canReadHistory = await hasVerifiedAdminAccess(session);
    const listing = await prisma.listing.findUnique({
      where: { id: listingId },
      select: {
        status: true,
        _count: { select: { reports: true, images: true } },
        images: { where: { status: 'approved' }, select: { id: true } },
        reports: {
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 5,
          select: { id: true, status: true, createdAt: true },
        },
        videos: {
          where: { status: { not: 'retired' } },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 8,
          select: { id: true, status: true, sizeBytes: true, durationMs: true, createdAt: true },
        },
      },
    });
    if (!listing) return Response.json({ error: 'listing_not_found' }, { status: 404, headers: noStoreHeaders });
    const [publishedVideo, records] = await Promise.all([
      listing.status === 'published' && listing.videos.some(video => video.status === 'approved')
        ? getPublishedListingVideo(listingId) : null,
      canReadHistory ? prisma.adminAuditLog.findMany({
        where: { targetId: listingId, targetType: { in: ['listing', 'listing_activity'] } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: history.skip,
        take: history.take,
        select: { id: true, action: true, targetType: true, metadata: true, createdAt: true, admin: { select: { name: true, email: true } } },
      }) : [],
    ]);
    return Response.json({
      counts: listing._count,
      removableImageIds: listing.status === 'deleted' ? [] : listing.images.map(image => image.id),
      reports: listing.reports,
      videos: listing.videos,
      videoPreview: publishedVideo ? { id: publishedVideo.id, posterUrl: publishedVideo.posterUrl } : null,
      history: canReadHistory ? {
        records: records.slice(0, history.limit),
        nextPage: records.length > history.limit ? history.page + 1 : null,
      } : null,
    }, { headers: noStoreHeaders });
  }
  const phones = readContactSearch('listings', request, url.searchParams);
  if (!phones) return invalidContactSearch();
  if (Object.keys(phones).length && !(await hasVerifiedAdminAccess(session))) {
    return Response.json({ error: 'admin_required' }, { status: 403, headers: noStoreHeaders });
  }
  const query = url.searchParams.get('query')?.trim();
  const requestedStatus = url.searchParams.get('status')?.trim() || 'all';
  const status = adminListingStatusOptions.find(option => option.value === requestedStatus)?.value;
  const sellerId = url.searchParams.get('sellerId')?.trim();
  const category = url.searchParams.get('category')?.trim();
  const categoryOption = url.searchParams.get('categoryOption')?.trim();
  const carModel = url.searchParams.get('carModel')?.trim();
  const city = url.searchParams.get('city')?.trim();
  const seller = url.searchParams.get('seller')?.trim();
  const from = dateBoundary(url.searchParams.get('from'));
  const to = dateBoundary(url.searchParams.get('to'), true);
  const minPrice = priceBoundary(url.searchParams.get('minPrice'));
  const maxPrice = priceBoundary(url.searchParams.get('maxPrice'));
  const sort = url.searchParams.get('sort') ?? 'updated';
  if ((url.searchParams.has('from') && !from) || (url.searchParams.has('to') && !to) ||
    (from && to && from >= to) || (url.searchParams.has('minPrice') && minPrice === null) ||
    (url.searchParams.has('maxPrice') && maxPrice === null) || (minPrice !== null && maxPrice !== null && minPrice > maxPrice) ||
    !status || !Object.hasOwn(listingSort, sort)) {
    return Response.json({ error: 'invalid_listing_filters' }, { status: 400, headers: noStoreHeaders });
  }
  if ((category && !isMarketplaceCategory(category)) || (categoryOption && (!category || !getMarketplaceCategoryOption(category, categoryOption)))) {
    return Response.json({ error: 'invalid_search_filters' }, { status: 400, headers: noStoreHeaders });
  }
  if (carModel && (category !== 'cars' || !categoryOption || !getMarketplaceCarModel(categoryOption, carModel))) {
    return Response.json({ error: 'invalid_search_filters' }, { status: 400, headers: noStoreHeaders });
  }
  const pagination = parsePaginationFromRequest(request, {
    defaultLimit: 24,
    maxLimit: 48,
  });
  const conditions: Prisma.ListingWhereInput[] = [];
  if (carModel) conditions.push({ attributes: { path: [marketplaceCarModelAttribute], equals: carModel } });
  for (const phone of Object.values(phones)) conditions.push({ seller: { is: contactWhere(phone) } });
  const where: Prisma.ListingWhereInput = {
    ...(category ? { category } : {}),
    ...(categoryOption ? { attributes: { path: [marketplaceCategoryOptionAttribute], equals: categoryOption } } : {}),
    ...(conditions.length && { AND: conditions }),
    ...(sellerId ? { sellerId } : {}),
    ...(listingId ? { id: listingId } : {}),
    ...(city ? { city } : {}),
    ...(seller ? { seller: { is: { OR: [
      { id: seller }, { name: { contains: seller, mode: 'insensitive' } },
      { email: { contains: seller, mode: 'insensitive' } },
    ] } } } : {}),
    ...(from || to ? { createdAt: { gte: from ?? undefined, lt: to ?? undefined } } : {}),
    ...(minPrice !== null || maxPrice !== null ? { price: { gte: minPrice ?? undefined, lte: maxPrice ?? undefined } } : {}),
    ...(status !== 'all' ? { status } : {}),
    ...(query && !listingId
      ? {
          OR: [
            { id: { contains: query, mode: 'insensitive' as const } },
            { title: { contains: query, mode: 'insensitive' as const } },
            { description: { contains: query, mode: 'insensitive' as const } },
            { category: { contains: query, mode: 'insensitive' as const } },
            { city: { contains: query, mode: 'insensitive' as const } },
            { seller: { email: { contains: query, mode: 'insensitive' as const } } },
            { seller: { name: { contains: query, mode: 'insensitive' } } },
          ],
        }
      : {}),
  };

  const [listings, total] = await Promise.all([
    prisma.listing.findMany({
      where,
      include: {
        seller: { select: { email: true, name: true } },
        images: {
          orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
          select: { id: true, originalUrl: true, displayUrl: true, thumbnailUrl: true, isPrimary: true },
        },
      },
      orderBy: [listingSort[sort as keyof typeof listingSort], { id: sort === 'oldest' ? 'asc' : 'desc' }],
      skip: pagination.skip,
      take: pagination.take,
    }),
    prisma.listing.count({ where }),
  ]);

  const hasMore = listings.length > pagination.limit;
  return Response.json({
    listings: listings.slice(0, pagination.limit).map(mapListing),
    pagination: {
      ...createPaginationMeta({ page: pagination.page, limit: pagination.limit, hasMore }),
      total,
    },
  }, {
    headers: noStoreHeaders,
  });
}
