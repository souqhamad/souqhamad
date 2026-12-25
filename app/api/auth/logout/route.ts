import { clearSessionCookie, getAuthSession } from '@/lib/auth/session';
import { revokeLocalSession, sessionFingerprint } from '@/lib/auth/session-revocation';
import { phoneSessionHash } from '@/lib/auth/phone-otp';
import { phoneGateEnabled } from '@/lib/auth/phone-verification';
import { prisma } from '@/lib/db/prisma';
import { utcTimestamp } from '@/lib/db/utc-timestamp';
import { NextResponse } from 'next/server';
import { noStoreHeaders } from '@/lib/api/no-store';

export async function POST(request?: Request) {
  const session = request && getAuthSession(request);
  if (session && process.env.SMARTSTORE_MARKETPLACE_STORE === 'database') {
    try {
      await prisma.$transaction(async tx => {
        // Repeated logout and accounts already removed are both no-ops.
        await tx.$executeRaw`
          INSERT INTO "RevokedSession" ("id", "userId", "expiresAt")
          SELECT ${sessionFingerprint(session)}, id, ${utcTimestamp(new Date(session.expiresAt * 1000))}
          FROM "User" WHERE id = ${session.user.id}
          ON CONFLICT ("id") DO NOTHING`;
        if (phoneGateEnabled()) {
          await tx.phoneChallenge.updateMany({
            where: { userId: session.user.id, sessionHash: phoneSessionHash(session) },
            data: { state: 'cancelled', sealedPhone: '' },
          });
        }
      });
    } catch {
      return NextResponse.json({ error: 'logout_unavailable' }, { status: 503, headers: noStoreHeaders });
    }
  } else if (session) {
    revokeLocalSession(session);
  }
  return new NextResponse(null, {
    status: 204,
    headers: {
      ...noStoreHeaders,
      'Set-Cookie': clearSessionCookie(),
    },
  });
}
