import { noStoreHeaders } from '@/lib/api/no-store';
import {
  getVerifiedRoleForSession,
  shouldVerifyRoleFromDatabase,
} from '@/lib/auth/authorization';
import {
  authenticatedUserActiveWindowMs,
  clearSessionCookie,
  getAuthSession,
  getCommissionAgreement,
  isConfiguredAdminEmail,
  isSessionVersionCurrent,
} from '@/lib/auth/session';
import { prisma } from '@/lib/db/prisma';
import { sessionAccountWhere } from '@/lib/auth/session-revocation';

export async function GET(request: Request) {
  const session = getAuthSession(request);
  const commissionAgreement = getCommissionAgreement(request);
  const database = shouldVerifyRoleFromDatabase();
  const role = database ? 'user' : await getVerifiedRoleForSession(session) ?? session?.user.role ?? 'user';
  const user = session
    ? {
        ...session.user,
        role,
      }
    : null;

  // Keep the unprivileged local preview when no database URL was configured.
  // A production database session must always pass the live account check.
  if (user && session && database && (process.env.DATABASE_URL?.trim() || process.env.NODE_ENV === 'production')) {
    try {
      const profile = await prisma.user.findUnique({
        where: sessionAccountWhere(session),
        select: {
          name: true,
          phoneNumber: true,
          picture: true,
          role: true,
          deletedAt: true,
          sessionVersion: true,
          lastActiveAt: true,
        },
      });

      if (!profile || profile.deletedAt || !isSessionVersionCurrent(session, profile)) {
        return Response.json(
          {
            authenticated: false,
            user: null,
            commissionAgreementAccepted: false,
            commissionAgreement: null,
          },
          {
            headers: {
              ...noStoreHeaders,
              'Set-Cookie': clearSessionCookie(),
            },
          },
        );
      }

      if (profile) {
        user.name = profile.name ?? undefined;
        user.picture = profile.picture ?? undefined;
        user.phoneNumber = profile.phoneNumber ?? undefined;
        user.role = isConfiguredAdminEmail(session.user.email)
          ? 'owner'
          : profile.role;

        const activityWriteIntervalMs = Math.min(
          authenticatedUserActiveWindowMs,
          5 * 60 * 1000,
        );
        if (
          !profile.lastActiveAt ||
          profile.lastActiveAt.getTime() < Date.now() - activityWriteIntervalMs
        ) {
          await prisma.user.updateMany({
            where: {
              id: user.id,
              deletedAt: null,
              OR: [
                { lastActiveAt: null },
                { lastActiveAt: { lt: new Date(Date.now() - activityWriteIntervalMs) } },
              ],
            },
            data: { lastActiveAt: new Date() },
          });
        }
      }
    } catch {
      console.error('[auth_session] profile_lookup_failed');
      return Response.json({ error: 'session_unavailable' }, { status: 503, headers: noStoreHeaders });
    }
  }

  return Response.json(
    {
      authenticated: Boolean(session),
      user,
      commissionAgreementAccepted: Boolean(commissionAgreement),
      commissionAgreement,
    },
    { headers: noStoreHeaders },
  );
}
