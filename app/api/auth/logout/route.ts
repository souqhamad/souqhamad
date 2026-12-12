import { getAuthSession } from '@/lib/auth/session';
import { phoneSessionHash } from '@/lib/auth/phone-otp';
import { phoneGateEnabled } from '@/lib/auth/phone-verification';
import { prisma } from '@/lib/db/prisma';
import { NextResponse } from 'next/server';

import { clearSessionCookie } from '@/lib/auth/session';
import { noStoreHeaders } from '@/lib/api/no-store';

export async function POST(request?: Request) {
  const session = request && getAuthSession(request);
  if (session && phoneGateEnabled()) {
    await prisma.phoneChallenge.updateMany({
      where: { userId: session.user.id, sessionHash: phoneSessionHash(session) },
      data: { state: 'cancelled', sealedPhone: '' },
    });
  }
  return new NextResponse(null, {
    status: 204,
    headers: {
      ...noStoreHeaders,
      'Set-Cookie': clearSessionCookie(),
    },
  });
}
