import { z } from 'zod';
import { noStoreHeaders } from '@/lib/api/no-store';
import { observeRejection } from '@/lib/api/rejection-log';
import { rejectOversizedRequest } from '@/lib/api/request-size';
import { getAuthSession, isSessionVersionCurrent } from '@/lib/auth/session';
import { changeInterval, maskPhone, phoneGateEnabled, verifiedContact } from '@/lib/auth/phone-verification';
import { OtpFailure, sendPhoneOtp, verifyPhoneOtp } from '@/lib/auth/phone-otp';
import { prisma } from '@/lib/db/prisma';
import { isSameOriginApiMutationAllowed } from '@/lib/security/same-origin';

export const dynamic = 'force-dynamic';

const input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('send'), phone: z.string().min(9).max(32) }).strict(),
  z.object({ action: z.literal('verify'), attemptId: z.string().regex(/^[a-f0-9]{64}$/), otp: z.string().regex(/^\d{4}$/) }).strict(),
]);

async function handle(request: Request) {
  const reply = (body: object, status = 200, retry?: number) => Response.json(body, {
    status, headers: { ...noStoreHeaders, ...(retry ? { 'Retry-After': String(retry) } : {}) },
  });
  const session = getAuthSession(request);
  if (!session) return reply({ error: 'auth_required' }, 401);
  if (!phoneGateEnabled()) return request.method === 'GET' ? reply({ enabled: false }) : reply({ error: 'verification_disabled' }, 403);
  try {
    if (process.env.SMARTSTORE_MARKETPLACE_STORE !== 'database') throw new OtpFailure('unavailable', 503);
    const user = await prisma.user.findUnique({ where: { id: session.user.id }, select: {
      deletedAt: true, sessionVersion: true, verifiedPhoneHash: true, phoneVerifiedAt: true, phoneNumber: true,
    } });
    if (!user || user.deletedAt || !isSessionVersionCurrent(session, user)) throw new OtpFailure('auth_required', 401);
    if (request.method === 'GET') {
      const phone = verifiedContact(user);
      return reply({ enabled: true, verified: !!phone, maskedPhone: maskPhone(phone),
        changeAvailableAt: phone && user.phoneVerifiedAt ? new Date(user.phoneVerifiedAt.getTime() + changeInterval).toISOString() : null });
    }
    if (!isSameOriginApiMutationAllowed(request)) return reply({ error: 'cross_site_request_blocked' }, 403);
    if (!/^application\/json(?:;|$)/i.test(request.headers.get('content-type') ?? '')) return reply({ error: 'invalid_request' }, 400);
    if (await rejectOversizedRequest(request, 1024)) return reply({ error: 'too_large' }, 413);
    const body = input.safeParse(await request.json().catch(() => null));
    if (!body.success) return reply({ error: 'invalid_request', message: 'تحقق من البيانات المدخلة.' }, 400);
    if (body.data.action === 'send') return reply(await sendPhoneOtp(request, session, body.data.phone));
    await verifyPhoneOtp(request, session, body.data.attemptId, body.data.otp);
    return reply({ verified: true });
  } catch (error) {
    const failure = error instanceof OtpFailure ? error : new OtpFailure('unavailable', 503);
    return observeRejection('phone_verification',
      reply({ error: failure.code, message: failure.message }, failure.status, failure.retry));
  }
}

export const GET = handle;
export const POST = handle;
