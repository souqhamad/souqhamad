import { retentionCutoff } from '@/lib/platform/retention';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/prisma';
import { utcTimestamp } from '@/lib/db/utc-timestamp';
import { enqueueImageObjectCleanup } from '@/agent/marketplace/image-object-cleanup';
import { tryLockRetentionEntities } from '@/agent/marketplace/retention-locks';

export const maintenanceScopes = ['closed_reports', 'closed_user_reports', 'search_state', 'purge_deleted_listings'] as const;
export type MaintenanceScope = typeof maintenanceScopes[number];
export const maintenanceBatchSize = 50;
const previewLifetimeMs = 10 * 60_000;
const labels: Record<MaintenanceScope, string> = {
  closed_reports: 'بلاغات الإعلانات المغلقة', closed_user_reports: 'بلاغات العملاء المغلقة',
  search_state: 'البحث والطلبات المكتملة القديمة', purge_deleted_listings: 'الإعلانات المحذوفة',
};
type Candidate = { id: string; kind: string; fingerprint: string; blocked: string | null; entityKeys: string[] };
type Totals = { total: bigint; eligible: bigint; protected: bigint };
export class MaintenanceError extends Error {
  constructor(public code: string, public status = 409) { super(code); }
}
function source(scope: MaintenanceScope, asOf: Date): Prisma.Sql {
  const cutoff = utcTimestamp(retentionCutoff(asOf));
  if (scope === 'closed_reports' || scope === 'closed_user_reports') {
    const report = scope === 'closed_reports';
    const table = report ? Prisma.sql`"Report"` : Prisma.sql`"UserReport"`;
    const kind = report ? 'Report' : 'UserReport';
    return Prisma.sql`SELECT r.id, ${kind}::text AS kind, md5(to_jsonb(r)::text) AS fingerprint,
      CASE WHEN EXISTS(SELECT 1 FROM "EvidenceCase" e WHERE e."sourceType"=${kind} AND e."sourceId"=r.id AND e.status<>'disposed') THEN 'evidence'
        WHEN r."updatedAt">${cutoff} THEN 'retention' ELSE NULL END AS blocked,
      ARRAY[]::text[] AS "entityKeys" FROM ${table} r WHERE r.status IN ('reviewed','dismissed')`;
  }
  if (scope === 'search_state') {
    return Prisma.sql`SELECT s.id, 'MarketplaceSearchState'::text AS kind, md5(to_jsonb(s)::text) AS fingerprint,
      CASE WHEN s."updatedAt">${cutoff} THEN 'recent' ELSE NULL END AS blocked, ARRAY[]::text[] AS "entityKeys" FROM "MarketplaceSearchState" s
      UNION ALL SELECT k.id, 'ApiIdempotencyKey'::text, md5(to_jsonb(k)::text),
      CASE WHEN k.status<>'completed' THEN 'request_in_progress' WHEN k."updatedAt">${cutoff} THEN 'recent' ELSE NULL END, ARRAY[]::text[] FROM "ApiIdempotencyKey" k`;
  }
  return Prisma.sql`SELECT l.id, 'Listing'::text AS kind, md5(to_jsonb(l)::text ||
      COALESCE((SELECT string_agg(md5(to_jsonb(i)::text), '' ORDER BY i.id) FROM "ListingImage" i WHERE i."listingId"=l.id),'') ||
      COALESCE((SELECT string_agg(md5(to_jsonb(c)::text), '' ORDER BY c.id) FROM "Conversation" c WHERE c."listingId"=l.id),'')) AS fingerprint,
    CASE WHEN EXISTS(SELECT 1 FROM "EvidenceCase" e WHERE e."listingId"=l.id AND e.status<>'disposed') THEN 'evidence'
      WHEN EXISTS(SELECT 1 FROM "Commission" c WHERE c."listingId"=l.id) THEN 'commission'
      WHEN EXISTS(SELECT 1 FROM "User" u WHERE u.id=l."sellerId" AND u."archiveUntil">${utcTimestamp(asOf)}) THEN 'account_archive'
      WHEN COALESCE(l."conversationEndedAt", l."updatedAt")>${cutoff} THEN 'retention'
      WHEN EXISTS(SELECT 1 FROM "Report" r WHERE r."listingId"=l.id AND r.status='open') THEN 'open_report'
      WHEN EXISTS(SELECT 1 FROM "Report" r WHERE r."listingId"=l.id AND r.status IN ('reviewed','dismissed') AND r."updatedAt">${cutoff}) THEN 'report_retention'
      WHEN EXISTS(SELECT 1 FROM "UserReport" ur JOIN "Conversation" uc ON uc.id=ur."conversationId" WHERE uc."listingId"=l.id AND ur.status='open') THEN 'open_user_report'
      WHEN EXISTS(SELECT 1 FROM "UserReport" ur JOIN "Conversation" uc ON uc.id=ur."conversationId" WHERE uc."listingId"=l.id AND ur.status IN ('reviewed','dismissed') AND ur."updatedAt">${cutoff}) THEN 'report_retention'
      WHEN EXISTS(SELECT 1 FROM "Conversation" c JOIN "UserBlock" b ON b.reason='admin_moderation'
        AND (b."conversationId" IS NULL OR b."conversationId"=c.id) AND
        ((b."blockerId"=c."buyerId" AND b."blockedId"=c."sellerId") OR
         (b."blockerId"=c."sellerId" AND b."blockedId"=c."buyerId")) WHERE c."listingId"=l.id) THEN 'active_conversation'
      WHEN EXISTS(SELECT 1 FROM "ListingImageUpload" u WHERE u."listingId"=l.id AND u.status IN ('pending','processing')) THEN 'upload_in_progress'
      WHEN (SELECT count(*) FROM (SELECT m.id FROM "ConversationMessage" m JOIN "Conversation" c ON c.id=m."conversationId" WHERE c."listingId"=l.id LIMIT 501) bounded)>500 THEN 'related_rows_limit'
      ELSE NULL END AS blocked, ARRAY['listing:' || l.id, 'user:' || l."sellerId"] AS "entityKeys"
    FROM "Listing" l WHERE l.status='deleted'`;
}
export async function permanentListingBlocker(tx: Prisma.TransactionClient, listingId: string) {
  const [candidate] = await tx.$queryRaw<Array<{ blocked: string | null }>>`
    SELECT blocked FROM (${source('purge_deleted_listings', new Date())}) AS candidate WHERE id = ${listingId}
  `;
  if (!candidate) return 'تعذرت مراجعة حالة الإعلان. حدّث القائمة.';
  if (!candidate.blocked) return null;
  const reasons: Record<string, string> = {
    commission: 'للإعلان سجل عمولة يجب الاحتفاظ به.',
    retention: 'لم تنتهِ مدة الاحتفاظ بالإعلان المحذوف.',
    evidence: 'الإعلان مرتبط بأدلة محفوظة.',
    report_retention: 'لم تنتهِ مدة الاحتفاظ ببلاغ مرتبط بالإعلان.',
    upload_in_progress: 'انتظر اكتمال رفع الوسائط.',
  };
  return reasons[candidate.blocked] ?? 'الإعلان مرتبط بسجلات محمية ولا يمكن حذفه نهائيًا الآن.';
}

async function inspect(tx: Prisma.TransactionClient, scope: MaintenanceScope, asOf: Date) {
  const query = source(scope, asOf);
  const [totals] = await tx.$queryRaw<Totals[]>(Prisma.sql`WITH candidates AS (${query}) SELECT count(*) AS total, count(*) FILTER (WHERE blocked IS NULL) AS eligible, count(*) FILTER (WHERE blocked IS NOT NULL) AS protected FROM candidates`);
  const rows = await tx.$queryRaw<Candidate[]>(Prisma.sql`WITH candidates AS (${query}) SELECT * FROM candidates WHERE blocked IS NULL ORDER BY kind,id LIMIT ${maintenanceBatchSize}`);
  const reasons = await tx.$queryRaw<Array<{ reason: string; count: bigint }>>(Prisma.sql`WITH candidates AS (${query}) SELECT blocked AS reason,count(*) AS count FROM candidates WHERE blocked IS NOT NULL GROUP BY blocked ORDER BY blocked`);
  const counts = { total: Number(totals.total), eligible: Number(totals.eligible), protected: Number(totals.protected) };
  const reasonCounts = Object.fromEntries(reasons.map(row => [row.reason, Number(row.count)]));
  const fingerprint = createHash('sha256').update(JSON.stringify({ counts, reasonCounts, rows })).digest('hex');
  return { ...counts, reasonCounts, rows, fingerprint };
}
function secret() {
  const value = process.env.AUTH_SECRET?.trim();
  if (!value) throw new MaintenanceError('maintenance_not_configured', 503);
  return value;
}
type PreviewClaim = { actorId: string; scope: MaintenanceScope; asOf: number; fingerprint: string };
export function signMaintenancePreview(claim: PreviewClaim) {
  const body = Buffer.from(JSON.stringify(claim)).toString('base64url');
  return `${body}.${createHmac('sha256', secret()).update(body).digest('base64url')}`;
}
export function verifyMaintenancePreview(token: string, actorId: string, scope: MaintenanceScope, now = Date.now()): PreviewClaim {
  try {
    if (token.length > 2000) throw new Error();
    const [body, signature, extra] = token.split('.');
    if (!body || !signature || extra) throw new Error();
    const actual = Buffer.from(signature, 'base64url');
    const expected = createHmac('sha256', secret()).update(body).digest();
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error();
    const claim = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as PreviewClaim;
    if (claim.actorId !== actorId || claim.scope !== scope || !Number.isSafeInteger(claim.asOf) || claim.asOf > now || now-claim.asOf>previewLifetimeMs || !/^[a-f0-9]{64}$/.test(claim.fingerprint)) throw new Error();
    return claim;
  } catch { throw new MaintenanceError('preview_invalid', 409); }
}
export async function getMaintenancePreview(actorId: string, selected?: MaintenanceScope) {
  const asOf = new Date();
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await tx.$executeRaw`SET LOCAL statement_timeout = '6000ms'`;
    const scopes = [];
    for (const scope of selected ? [selected] : maintenanceScopes) {
      const view = await inspect(tx, scope, asOf);
      scopes.push({ scope, label: labels[scope], total: view.total, eligible: view.eligible, protected: view.protected,
        reasonCounts: view.reasonCounts, batchCount: view.rows.length,
        affectedIds: view.rows.map(row => ({ id: row.id, kind: row.kind })),
        previewToken: signMaintenancePreview({ actorId, scope, asOf: asOf.getTime(), fingerprint: view.fingerprint }),
        expiresAt: new Date(asOf.getTime()+previewLifetimeMs).toISOString() });
    }
    const [deletedListings, deletedListingImages, closedReports, closedUserReports, searchStates, idempotencyKeys] = await Promise.all([
      tx.listing.count({ where: { status: 'deleted' } }), tx.listingImage.count({ where: { listing: { status: 'deleted' } } }),
      tx.report.count({ where: { status: { in: ['reviewed','dismissed'] } } }), tx.userReport.count({ where: { status: { in: ['reviewed','dismissed'] } } }),
      tx.marketplaceSearchState.count(), tx.apiIdempotencyKey.count(),
    ]);
    return { counts: { deletedListings, deletedListingImages, closedReports, closedUserReports, searchStates, idempotencyKeys }, scopes, productionCleanupEnabled: true, maxBatchSize: maintenanceBatchSize };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 20_000, maxWait: 3000 });
}
// Both paths enqueue the same durable media cleanup in the deletion transaction.
async function purgeDeletedListings(tx: Prisma.TransactionClient, ids: string[]) {
  const images = await tx.listingImage.findMany({
    where: { listingId: { in: ids } },
    select: { id: true, originalUrl: true, displayUrl: true, thumbnailUrl: true },
  });
  for (const image of images) {
    await enqueueImageObjectCleanup(tx, {
      imageId: image.id, preserveForRecovery: true,
      urls: [image.originalUrl, image.displayUrl, image.thumbnailUrl],
    });
  }
  const { count } = await tx.listing.deleteMany({ where: { id: { in: ids }, status: 'deleted' } });
  return { listings: count, imagesQueuedForStorageCleanup: images.length };
}

// The end-state retention clock also covers conversations: deleted ads cannot
// receive new messages, so after 30 days their unreported threads are eligible
// for cascade cleanup. Reports, evidence, restrictions and finance still hold.
function unreferencedListings(now: Date, id?: string) {
  return Prisma.sql`SELECT l.id AS "listingId", l."sellerId" FROM "Listing" l
    JOIN "User" u ON u.id = l."sellerId"
    WHERE l.status='deleted' AND COALESCE(l."conversationEndedAt", l."updatedAt") <= ${utcTimestamp(retentionCutoff(now))}
      ${id ? Prisma.sql`AND l.id=${id}` : Prisma.empty}
      AND (u."archiveUntil" IS NULL OR u."archiveUntil" <= ${utcTimestamp(now)})
      AND u."closedBy" IS DISTINCT FROM 'admin'
      AND NOT EXISTS (SELECT 1 FROM "EvidenceCase" e WHERE e.status<>'disposed' AND
        (e."listingId"=l.id OR e."conversationIds" && ARRAY(SELECT c.id FROM "Conversation" c WHERE c."listingId"=l.id)))
      AND NOT EXISTS (SELECT 1 FROM "Report" r WHERE r."listingId"=l.id)
      AND NOT EXISTS (SELECT 1 FROM "UserReport" r JOIN "Conversation" c ON c.id=r."conversationId" WHERE c."listingId"=l.id)
      AND NOT EXISTS (SELECT 1 FROM "Conversation" c JOIN "UserBlock" b ON b.reason='admin_moderation'
        AND (b."conversationId" IS NULL OR b."conversationId"=c.id) AND
        ((b."blockerId"=c."buyerId" AND b."blockedId"=c."sellerId") OR
         (b."blockerId"=c."sellerId" AND b."blockedId"=c."buyerId")) WHERE c."listingId"=l.id)
      AND NOT EXISTS (SELECT 1 FROM "Commission" c WHERE c."listingId"=l.id)
      AND NOT EXISTS (SELECT 1 FROM "ListingImageUpload" i WHERE i."listingId"=l.id AND i.status IN ('pending','processing'))
    ORDER BY COALESCE(l."conversationEndedAt", l."updatedAt"), l.id LIMIT 10`;
}

export async function cleanupUnreferencedListings(now = new Date(), db = prisma) {
  if (process.env.SMARTSTORE_MARKETPLACE_STORE !== 'database') return 0;
  const rows = await db.$queryRaw<{ listingId: string; sellerId: string }[]>(unreferencedListings(now));
  let deleted = 0;
  for (const row of rows) {
    deleted += await db.$transaction(async tx => {
      if (!await tryLockRetentionEntities(tx, row)) return 0;
      const [locked] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Listing"
        WHERE id=${row.listingId} AND "sellerId"=${row.sellerId} FOR UPDATE SKIP LOCKED`;
      if (!locked) return 0;
      const [current] = await tx.$queryRaw<{ listingId: string }[]>(unreferencedListings(now, row.listingId));
      if (!current) return 0;
      return (await purgeDeletedListings(tx, [row.listingId])).listings;
    });
  }
  return deleted;
}

export async function executeMaintenanceCleanup(input: { actorId: string; scope: MaintenanceScope; reason: string; previewToken: string }) {
  const claim = verifyMaintenancePreview(input.previewToken, input.actorId, input.scope);
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL statement_timeout = '6000ms'`;
    await tx.$executeRaw`SET LOCAL lock_timeout = '1500ms'`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(771206, 1)`;
    const initial = await inspect(tx, input.scope, new Date(claim.asOf));
    const keys = new Set(initial.rows.flatMap(row => row.entityKeys));
    if (input.scope === 'closed_reports' || input.scope === 'closed_user_reports') {
      const ids = initial.rows.map(row => row.id);
      const cases = await tx.evidenceCase.findMany({ where: { sourceType: input.scope === 'closed_reports' ? 'Report' : 'UserReport', sourceId: { in: ids } }, select: { listingId: true, participantIds: true } });
      for (const row of cases) { for (const id of row.participantIds) keys.add(`user:${id}`); if (row.listingId) keys.add(`listing:${row.listingId}`); }
    }
    for (const key of [...keys].sort()) await tx.$executeRaw`SELECT pg_advisory_xact_lock(771204, hashtext(${key}))`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(771203, 1)`;
    for (const row of initial.rows) {
      const tables: Record<string, Prisma.Sql> = { Report: Prisma.sql`"Report"`, UserReport: Prisma.sql`"UserReport"`, Listing: Prisma.sql`"Listing"`, MarketplaceSearchState: Prisma.sql`"MarketplaceSearchState"`, ApiIdempotencyKey: Prisma.sql`"ApiIdempotencyKey"` };
      await tx.$queryRaw(Prisma.sql`SELECT id FROM ${tables[row.kind]} WHERE id=${row.id} FOR UPDATE`);
    }
    const current = await inspect(tx, input.scope, new Date(claim.asOf));
    if (current.fingerprint !== claim.fingerprint) throw new MaintenanceError('preview_stale');
    const ids = current.rows.map(row => row.id);
    if (!ids.length) throw new MaintenanceError('cleanup_empty');
    const deleted: Record<string, number> = {};
    if (input.scope === 'closed_reports') deleted.closedReports = (await tx.report.deleteMany({ where: { id: { in: ids }, status: { in: ['reviewed','dismissed'] } } })).count;
    else if (input.scope === 'closed_user_reports') deleted.closedUserReports = (await tx.userReport.deleteMany({ where: { id: { in: ids }, status: { in: ['reviewed','dismissed'] } } })).count;
    else if (input.scope === 'purge_deleted_listings') {
      Object.assign(deleted, await purgeDeletedListings(tx, ids));
    }
    else if (input.scope === 'search_state') {
      deleted.searchStates = (await tx.marketplaceSearchState.deleteMany({ where: { id: { in: current.rows.filter(r => r.kind === 'MarketplaceSearchState').map(r=>r.id) } } })).count;
      deleted.idempotencyKeys = (await tx.apiIdempotencyKey.deleteMany({ where: { id: { in: current.rows.filter(r => r.kind === 'ApiIdempotencyKey').map(r=>r.id) }, status: 'completed' } })).count;
    }
    const actor = await tx.user.findUnique({ where: { id: input.actorId }, select: { id: true } });
    await tx.adminAuditLog.create({ data: { adminId: actor?.id ?? null, action: 'maintenance_cleanup', targetType: 'maintenance', targetId: input.scope,
      metadata: { operation: 'owner_bounded_cleanup', reason: input.reason, affected: current.rows.map(row => ({ id: row.id, kind: row.kind })), fingerprint: claim.fingerprint, deleted } } });
    return { deleted, affectedIds: ids };
  }, { timeout: 20_000, maxWait: 3000 });
}
