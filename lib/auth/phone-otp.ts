import { enqueueNotificationDelivery, scheduleNotificationDelivery } from '@/lib/push/delivery-jobs';
import { randomBytes } from 'node:crypto';
import { getTrustedOtpClientIp } from '@/lib/api/rate-limit';
import { fetchWithTimeout } from '@/lib/api/fetch-timeout';
import { prisma } from '@/lib/db/prisma';
import { checkDatabaseRateLimits, checkRateLimit } from '@/lib/rate-limit';
import { normalizeContactPhoneNumber } from './contact-profile';
import { lockActiveProfileUser } from './profile-account';
import { changeInterval, maskPhone, openPhone, phoneDigest, retentionDeadline, sealPhone, verifiedContact } from './phone-verification';
import { isSessionVersionCurrent, type AuthSession } from './session';
import { sessionFingerprint } from './session-revocation';
import type { Prisma, User } from '@prisma/client';

const ttl = 300_000;
const maxAttempts = 3;
const errors = {
  invalid_phone: 'أدخل رقم جوال سعودي من ٩ خانات يبدأ بـ 5 بعد ‎+966.',
  invalid_code: 'الرمز غير صحيح أو انتهت صلاحيته. راجع الرمز أو اطلب رمزًا جديدًا عند إتاحة الإرسال.',
  auth_required: 'سجّل الدخول مجددًا.',
  reauthenticate: 'لحماية حسابك، سجّل الدخول مجددًا قبل تغيير الرقم.',
  change_wait: 'يمكن تغيير الرقم بعد ٣٠ يومًا كاملة من آخر توثيق ناجح.',
  unavailable: 'تعذّر إكمال التحقق الآن. حاول لاحقًا.',
  rate_limited: 'تم تجاوز عدد المحاولات المسموح. حاول لاحقًا.',
  in_progress: 'تعذّر إرسال رمز جديد الآن. انتظر انتهاء المحاولة الحالية أو استخدم رقمًا آخر.',
} as const;

export class OtpFailure extends Error {
  constructor(readonly code: keyof typeof errors, readonly status: number, readonly retry?: number) {
    super(errors[code]);
  }
}

export function phoneSessionHash(session: AuthSession) {
  return phoneDigest('session', JSON.stringify([session.user.id, session.sessionId, session.issuedAt, session.user.sessionVersion]));
}

function assertActive(session: AuthSession, user: User | null): asserts user is User {
  if (!user || user.deletedAt || !isSessionVersionCurrent(session, user) || session.expiresAt * 1000 <= Date.now()) {
    throw new OtpFailure('auth_required', 401);
  }
}

function checkPurpose(session: AuthSession, user: User, prior: string | null, next: string) {
  if (prior !== user.verifiedPhoneHash || prior === next || Boolean(prior) !== Boolean(verifiedContact(user))) {
    throw new OtpFailure('invalid_phone', 409);
  }
  if (!prior) return;
  if (!user.phoneVerifiedAt || Date.now() - user.phoneVerifiedAt.getTime() < changeInterval) {
    throw new OtpFailure('change_wait', 409);
  }
  const age = Date.now() - session.issuedAt * 1000;
  if (!session.sessionId || !Number.isFinite(age) || age < 0 || age > 10 * 60_000) {
    throw new OtpFailure('reauthenticate', 403);
  }
}

const hour = 3_600_000;
const riyadhOffset = 3 * hour;

async function limitSend(tx: Prisma.TransactionClient, request: Request, userId: string, phoneHash: string) {
  const hourly = (scope: string, value: string, maxRequests: number) => ({
    namespace: 'phone_send_' + scope, clientId: phoneDigest(scope, value), maxRequests, windowMs: hour,
  });
  const user = hourly('user', userId, 3);
  const phone = hourly('phone', phoneHash, 3);
  const daily = (counter: typeof user) => ({
    ...counter, namespace: counter.namespace + '_daily', maxRequests: 5, windowMs: 24 * hour, offsetMs: riyadhOffset,
  });
  const retry = await checkDatabaseRateLimits(tx, [
    user, phone, daily(user), daily(phone),
    hourly('ip', getTrustedOtpClientIp(request.headers), 30), hourly('provider', 'all', 200),
  ]);
  if (retry) throw new OtpFailure('rate_limited', 429, retry);
}

async function limitVerify(request: Request, session: AuthSession, phone?: string) {
  const scopes: [string, string, number][] = phone ? [['phone', phone, 10]] :
    [['user', session.user.id, 12], ['ip', getTrustedOtpClientIp(request.headers), 90], ['provider', 'all', 600]];
  for (const [scope, value, maxRequests] of scopes) {
    const retry = await checkRateLimit({
      namespace: 'phone_verify_' + scope, clientId: phoneDigest(scope, value),
      maxRequests, windowMs: hour,
    }, true);
    if (retry) throw new OtpFailure('rate_limited', 429, retry);
  }
}

async function provider(action: 'send' | 'verify', body: Record<string, string | number>) {
  const key = process.env.AUTHENTICA_API_KEY?.trim();
  if (!key || (action === 'send' && process.env.SMARTSTORE_SMS_SENDING !== 'true')) throw new OtpFailure('unavailable', 503);
  try {
    const result = await fetchWithTimeout('https://api.authentica.sa/api/v2/' + action + '-otp', {
      method: 'POST', cache: 'no-store', redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-Authorization': key }, body: JSON.stringify(body),
    }, 8000);
    if (result.status === 429) throw new OtpFailure('rate_limited', 429, 300);
    if (action === 'verify' && result.status === 422) return false;
    if (!result.ok) throw new OtpFailure('unavailable', 503);
    const data: unknown = await result.json();
    if (!data || typeof data !== 'object') throw new OtpFailure('unavailable', 503);
    if (action === 'send') return 'success' in data && data.success === true;
    return 'status' in data && data.status === true;
  } catch (error) {
    throw error instanceof OtpFailure ? error : new OtpFailure('unavailable', 503);
  }
}

async function active(tx: Prisma.TransactionClient, session: AuthSession) {
  const user = await lockActiveProfileUser(tx, session.user.id);
  assertActive(session, user);
  if (await tx.revokedSession.findUnique({ where: { id: sessionFingerprint(session) }, select: { id: true } })) {
    throw new OtpFailure('auth_required', 401);
  }
  return user;
}

export async function sendPhoneOtp(request: Request, session: AuthSession, value: string) {
  const parsed = normalizeContactPhoneNumber(value);
  if (!parsed.ok || !parsed.phoneNumber) throw new OtpFailure('invalid_phone', 400);
  const phone = parsed.phoneNumber;
  const userId = session.user.id;
  const phoneHash = phoneDigest('destination', phone);
  const sessionHash = phoneSessionHash(session);
  const attemptId = randomBytes(32).toString('hex');
  const id = phoneDigest('attempt', attemptId);
  retentionDeadline(new Date());
  // Reserve both dimensions before contacting the provider. Its verify API binds only by phone.
  const reservation = await prisma.$transaction(async tx => {
    const user = await active(tx, session);
    checkPurpose(session, user, user.verifiedPhoneHash, phoneHash);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(771205, hashtext(${phoneHash}))`;
    await limitSend(tx, request, userId, phoneHash);
    const now = new Date();
    await tx.phoneChallenge.deleteMany({ where: { expiresAt: { lte: now }, OR: [{ userId }, { phoneHash }] } });
    const busy = await tx.phoneChallenge.findFirst({ where: { OR: [{ userId }, { phoneHash }] }, select: { expiresAt: true } });
    if (busy || await tx.user.findUnique({ where: { verifiedPhoneHash: phoneHash }, select: { id: true } })) {
      // Keep counting repeated requests, without sending another message.
      return null;
    }
    await tx.phoneChallenge.create({ data: {
      userId, id, sessionHash, phoneHash, sealedPhone: sealPhone(phone, id),
      priorHash: user.verifiedPhoneHash, state: 'sending', expiresAt: new Date(now.getTime() + ttl + 8000),
    } });
    return { priorHash: user.verifiedPhoneHash };
  });
  if (!reservation) throw new OtpFailure('in_progress', 409);
  let sent = false;
  try {
    sent = await provider('send', { method: 'sms', phone, template_id: reservation.priorHash ? 15 : 11 });
  } finally {
    const result = await prisma.phoneChallenge.updateMany({
      where: { id, state: 'sending', expiresAt: { gt: new Date() } },
      data: { state: sent ? 'pending' : 'failed', ...sent ? { expiresAt: new Date(Date.now() + ttl) } : { sealedPhone: '' } },
    });
    if (!result.count) sent = false;
  }
  if (!sent) throw new OtpFailure('unavailable', 503);
  return { attemptId, expiresIn: ttl / 1000 };
}

export async function verifyPhoneOtp(request: Request, session: AuthSession, attemptId: string, otp: string) {
  const id = phoneDigest('attempt', attemptId);
  const userId = session.user.id;
  const sessionHash = phoneSessionHash(session);
  const invalid = () => new OtpFailure('invalid_code', 422);
  await limitVerify(request, session);
  const reserved = await prisma.$transaction(async tx => {
    const user = await active(tx, session);
    const row = await tx.phoneChallenge.findUnique({ where: { id } });
    if (!row || row.state !== 'pending' || row.userId !== userId || row.sessionHash !== sessionHash) throw invalid();
    checkPurpose(session, user, row.priorHash, row.phoneHash);
    const claimed = await tx.phoneChallenge.updateMany({
      where: { id, state: 'pending', expiresAt: { gt: new Date() }, failures: { lt: maxAttempts } },
      data: { state: 'checking', failures: { increment: 1 } },
    });
    if (!claimed.count) throw invalid();
    return row;
  });
  const phone = openPhone(reserved.sealedPhone, id);
  if (phoneDigest('destination', phone) !== reserved.phoneHash) throw invalid();
  await limitVerify(request, session, reserved.phoneHash);
  // Never hold a transaction over a network call. Ambiguous outages leave the reservation closed.
  if (!await provider('verify', { phone, otp })) {
    const locked = reserved.failures + 1 >= maxAttempts;
    await prisma.phoneChallenge.updateMany({ where: { id, state: 'checking' },
      data: locked ? { state: 'locked', sealedPhone: '' } : { state: 'pending' } });
    throw invalid();
  }
  await prisma.$transaction(async tx => {
    const user = await active(tx, session);
    checkPurpose(session, user, reserved.priorHash, reserved.phoneHash);
    const verifiedAt = new Date();
    const consumed = await tx.phoneChallenge.updateMany({
      where: { id, userId, sessionHash, state: 'checking', expiresAt: { gt: verifiedAt }, phoneHash: reserved.phoneHash },
      data: { state: 'used', sealedPhone: '' },
    });
    if (!consumed.count) throw invalid();
    await tx.phoneVerification.updateMany({ where: { userId, retireAt: null }, data: { retireAt: retentionDeadline(verifiedAt) } });
    await tx.phoneVerification.create({ data: {
      userId, verifiedAt, maskedPhone: maskPhone(phone)!,
      sealedPhone: sealPhone(phone, userId + ':' + verifiedAt.toISOString()),
    } });
    if (reserved.priorHash) await enqueueNotificationDelivery(tx, 'phone-changed', id, { userId });
    await tx.user.update({ where: { id: userId }, data: {
      phoneNumber: phone, phoneUpdatedAt: verifiedAt, phoneVerifiedAt: verifiedAt, verifiedPhoneHash: reserved.phoneHash,
    } });
  });
  if (reserved.priorHash) scheduleNotificationDelivery(true);
}
