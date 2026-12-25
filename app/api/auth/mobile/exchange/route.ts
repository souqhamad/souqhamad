import { getVerifiedRoleForSession, shouldVerifyRoleFromDatabase } from '@/lib/auth/authorization';
import { NextResponse } from 'next/server';

import { enforceApiRateLimit } from '@/lib/api/rate-limit';
import { getAppBaseUrl } from '@/lib/app-url';
import { readMobileAuthTicket } from '@/lib/auth/mobile-oauth';
import { createSessionCookie } from '@/lib/auth/session';
import { isLocallyRevoked } from '@/lib/auth/session-revocation';
import { prisma } from '@/lib/db/prisma';

function normalizeNextPath(value: string | null) {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) {
    return '/';
  }

  try {
    const url = new URL(value, 'https://souqhamad.com');

    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return '/';
  }
}

export async function GET(request: Request) {
  const rateLimitResponse = await enforceApiRateLimit(request, {
    namespace: 'auth_mobile_exchange',
    maxRequests: 60,
    windowMs: 60_000,
  });

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  const url = new URL(request.url);
  const ticket = readMobileAuthTicket(url.searchParams.get('ticket'));
  const source = ticket?.sourceFingerprint;
  const revoked = source && (shouldVerifyRoleFromDatabase()
    ? await prisma.revokedSession.findUnique({ where: { id: source }, select: { id: true } })
    : isLocallyRevoked(source));
  if (!ticket || revoked || (shouldVerifyRoleFromDatabase() && await getVerifiedRoleForSession(ticket) === null)) {
    return new Response('Invalid mobile sign-in ticket.', { status: 400 });
  }

  const response = NextResponse.redirect(
    new URL(normalizeNextPath(url.searchParams.get('next')), getAppBaseUrl(request)),
  );
  response.headers.append('Set-Cookie', createSessionCookie(ticket.user));

  return response;
}
