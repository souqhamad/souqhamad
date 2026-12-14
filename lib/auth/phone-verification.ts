import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { noStoreHeaders } from '@/lib/api/no-store';
import { prisma } from '@/lib/db/prisma';
import { utcTimestamp } from '@/lib/db/utc-timestamp';
import { retentionDays } from '@/lib/platform/policies';
import { retentionDeadline as deadline } from '@/lib/platform/retention';
import type { AuthSessionUser } from './session';

// Deployment is staged. Stopping SMS never disables enforcement.
export function phoneGateEnabled() {
  const flag = process.env.SMARTSTORE_PHONE_VERIFICATION;
  // A malformed rollout flag must not downgrade to legacy authorization.
  return flag !== undefined && flag !== 'false';
}

export const changeInterval = 720 * 3600_000;

export function retentionDeadline(now: Date) {
  // A legacy deployment setting may confirm the policy, never override it.
  const configured = process.env.SMARTSTORE_ACCOUNT_RETENTION_DAYS?.trim();
  if (configured && configured !== String(retentionDays)) throw new Error('Conflicting account retention policy');
  return deadline(now);
}

function key(name: 'PHONE_ENCRYPTION_KEY' | 'PHONE_INDEX_KEY') {
  const value = process.env[name];
  if (!value || !/^[a-f0-9]{64}$/i.test(value) ||
      process.env.PHONE_ENCRYPTION_KEY?.toLowerCase() === process.env.PHONE_INDEX_KEY?.toLowerCase()) {
    throw new Error('Invalid phone key configuration');
  }
  return Buffer.from(value, 'hex');
}

export function phoneDigest(kind: string, value: string) {
  return createHmac('sha256', key('PHONE_INDEX_KEY')).update(kind).update('\0').update(value).digest('hex');
}

export function sealPhone(value: string, context: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key('PHONE_ENCRYPTION_KEY'), iv);
  cipher.setAAD(Buffer.from(context));
  return ['v1', iv.toString('base64url'), Buffer.concat([cipher.update(value), cipher.final()]).toString('base64url'),
    cipher.getAuthTag().toString('base64url')].join('.');
}

export function openPhone(data: string, context: string) {
  const [version, iv, bytes, tag] = data.split('.');
  if (version !== 'v1') throw new Error('Unsupported phone key version');
  const cipher = createDecipheriv('aes-256-gcm', key('PHONE_ENCRYPTION_KEY'), Buffer.from(iv, 'base64url'));
  cipher.setAAD(Buffer.from(context));
  cipher.setAuthTag(Buffer.from(tag, 'base64url'));
  const value = Buffer.concat([cipher.update(Buffer.from(bytes, 'base64url')), cipher.final()]).toString();
  if (!/^\+9665\d{8}$/.test(value)) throw new Error('Invalid contact');
  return value;
}

export function maskPhone(value: string | null) {
  return value ? '+9665****' + value.slice(-4) : undefined;
}

type PhoneAccount = {
  deletedAt: Date | null;
  phoneNumber: string | null;
  phoneVerifiedAt: Date | null;
  verifiedPhoneHash: string | null;
};

export function verifiedContact(account: PhoneAccount | null) {
  return account && !account.deletedAt && account.phoneVerifiedAt && account.phoneNumber &&
    /^\+9665\d{8}$/.test(account.phoneNumber) &&
    account.verifiedPhoneHash === phoneDigest('destination', account.phoneNumber) ? account.phoneNumber : null;
}

export class PhoneGateError extends Error {
  constructor(readonly status: 401 | 403 | 503) { super('Contact verification unavailable'); }
}

export function phoneErrorResponse(error: unknown) {
  if (!(error instanceof PhoneGateError)) return null;
  const status = error.status;
  return Response.json(status === 403 ? {
    error: 'phone_verification_required', code: 'PHONE_VERIFICATION_REQUIRED', verificationRequired: true,
    message: 'يرجى توثيق رقم جوالك أولاً. إذا لم تظهر نافذة التوثيق، حدّث التطبيق.',
  } : status === 401 ? { error: 'auth_required' } : {
    error: 'verification_unavailable', message: 'تعذّر التحقق الآن. حاول لاحقًا.',
  }, { status, headers: noStoreHeaders });
}

// Call after locking evidence/participants when inside a write transaction.
export async function requirePhone(actor: AuthSessionUser | string, tx?: Prisma.TransactionClient) {
  if (!phoneGateEnabled()) return;
  const userId = typeof actor === 'string' ? actor : actor.id;
  try {
    if (process.env.SMARTSTORE_MARKETPLACE_STORE !== 'database') throw new PhoneGateError(503);
    if (tx) await tx.$executeRaw`SELECT 1 FROM "User" WHERE id = ${userId} FOR SHARE`;
    const account = await (tx ?? prisma).user.findUnique({
      where: { id: userId },
      select: { deletedAt: true, sessionVersion: true, phoneNumber: true, phoneVerifiedAt: true, verifiedPhoneHash: true },
    });
    if (!account || account.deletedAt || (typeof actor !== 'string' &&
        account.sessionVersion !== (actor.sessionVersion ?? 0))) throw new PhoneGateError(401);
    if (!verifiedContact(account)) throw new PhoneGateError(403);
  } catch (error) {
    throw error instanceof PhoneGateError ? error : new PhoneGateError(503);
  }
}

export async function phoneDenial(actor: AuthSessionUser) {
  try { await requirePhone(actor); return null; }
  catch (error) { return phoneErrorResponse(error) ?? phoneErrorResponse(new PhoneGateError(503)); }
}

function retiredProofs(now: Date, id?: string) {
  return Prisma.sql`
    SELECT p.id, p."userId" FROM "PhoneVerification" p
    JOIN "User" u ON u.id=p."userId"
    WHERE p."retireAt" <= ${utcTimestamp(now)}
      ${id ? Prisma.sql`AND p.id=${id}` : Prisma.empty}
      AND u."closedBy" IS DISTINCT FROM 'admin'
      AND (u."archiveUntil" IS NULL OR u."archiveUntil" <= ${utcTimestamp(now)})
      AND NOT EXISTS (SELECT 1 FROM "EvidenceCase" e
        WHERE e.status <> 'disposed' AND e."participantIds" @> ARRAY[p."userId"])
      AND NOT EXISTS (SELECT 1 FROM "Commission" c
        WHERE c."sellerId"=p."userId" AND c.status NOT IN ('paid','waived'))
      AND NOT EXISTS (SELECT 1 FROM "UserBlock" b WHERE b.reason='admin_moderation'
        AND p."userId" IN (b."blockerId", b."blockedId"))
    ORDER BY p."retireAt", p.id LIMIT 10`;
}

// Expire counters even if the phone gate was switched off after a rollout.
export async function cleanupPhoneVerification(now = new Date()) {
  const counts = { rateLimits: 0, challenges: 0, phoneProofs: 0, incomplete: false };
  if (process.env.SMARTSTORE_MARKETPLACE_STORE !== 'database') return counts;
  try {
    counts.rateLimits = await prisma.$executeRaw`
      WITH expired AS (
        SELECT "expiresAt", "key" FROM "RateLimitBucket"
        WHERE "expiresAt" <= (statement_timestamp() AT TIME ZONE 'UTC')
        ORDER BY "expiresAt", "key" LIMIT 1000 FOR UPDATE SKIP LOCKED
      )
      DELETE FROM "RateLimitBucket" AS bucket USING expired
      WHERE bucket."expiresAt" = expired."expiresAt" AND bucket."key" = expired."key"
    `;
  } catch {
    // Do not block unrelated cleanup jobs. The request path still fails closed.
    counts.incomplete = true;
    console.warn('[rate_limit] expired_bucket_cleanup_failed');
  }
  const expired = await prisma.phoneChallenge.findMany({ where: { expiresAt: { lte: now } },
    orderBy: { expiresAt: 'asc' }, take: 100, select: { id: true } });
  counts.challenges = (await prisma.phoneChallenge.deleteMany({
    where: { id: { in: expired.map(item => item.id) }, expiresAt: { lte: now } },
  })).count;
  if (!phoneGateEnabled()) return counts;
  const { lockUserEvidenceEntities } = await import('@/agent/marketplace/evidence');
  // Do not let a full page of legal holds starve the rest of the queue. This is
  // only a prefilter. The evidence lock and authoritative check below still apply.
  const candidates = await prisma.$queryRaw<{ id: string; userId: string }[]>(retiredProofs(now));
  for (const row of candidates) {
    counts.phoneProofs += await prisma.$transaction(async tx => {
      await lockUserEvidenceEntities(tx, row.userId);
      const [current] = await tx.$queryRaw<{ userId: string }[]>(retiredProofs(now, row.id));
      if (current?.userId !== row.userId) return 0;
      return (await tx.phoneVerification.deleteMany({
        where: { id: row.id, userId: row.userId, retireAt: { lte: now } },
      })).count;
    });
  }
  return counts;
}
