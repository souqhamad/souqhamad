import type { AuthSession } from '@/lib/auth/session';
import {
  isAdminSession,
  isConfiguredAdminEmail,
  isModeratorSession,
  isSessionVersionCurrent,
} from '@/lib/auth/session';
import { prisma } from '@/lib/db/prisma';
import { isLocallyRevoked, sessionAccountWhere, sessionFingerprint } from './session-revocation';

/**
 * Verified platform roles, ordered from the highest to the lowest.
 *
 * - `owner`: the platform owner, identified by the server-side
 *   `SMARTSTORE_ADMIN_EMAILS` environment variable. Grants every capability.
 * - `admin`: an appointed administrator with owner-level admin capabilities,
 *   except the configured owner account remains protected.
 * - `moderator`: an appointed moderator. Full listing, review, and report
 *   management only.
 * - `user`: a regular account.
 */
export type VerifiedRole = 'owner' | 'admin' | 'moderator' | 'user';

export function shouldVerifyRoleFromDatabase() {
  return process.env.SMARTSTORE_MARKETPLACE_STORE === 'database';
}

/**
 * The platform owner is identified solely by the configured admin email
 * list. This check is synchronous and never depends on the database, so it
 * stays authoritative even if a database row is altered.
 */
export function isPlatformOwner(session: AuthSession | null) {
  if (!session) {
    return false;
  }

  return isConfiguredAdminEmail(session.user.email);
}

function normalizeStoredRole(role: string | undefined | null): VerifiedRole {
  return role === 'admin' || role === 'moderator' ? role : 'user';
}

export async function getVerifiedRoleForSession(
  session: AuthSession | null,
): Promise<VerifiedRole | null> {
  if (!session) {
    return null;
  }

  if (!shouldVerifyRoleFromDatabase()) {
    if (isLocallyRevoked(sessionFingerprint(session))) return null;
    return isPlatformOwner(session) ? 'owner' : normalizeStoredRole(session.user.role);
  }

  if (!process.env.DATABASE_URL?.trim()) {
    console.warn('[authorization] role_lookup_failed=missing_database_url');
    return null;
  }

  try {
    const user = await prisma.user.findUnique({
      where: sessionAccountWhere(session),
      select: { role: true, deletedAt: true, sessionVersion: true },
    });

    if (!user || user.deletedAt || !isSessionVersionCurrent(session, user)) {
      return null;
    }

    return isPlatformOwner(session) ? 'owner' : normalizeStoredRole(user.role);
  } catch {
    console.warn('[authorization] role_lookup_failed');
    return null;
  }
}

/** Platform owner-level access: configured owner or appointed admin. */
export async function hasPlatformOwnerAccess(session: AuthSession | null) {
  return hasVerifiedAdminAccess(session);
}

/** Owner or appointed admin. */
export async function hasVerifiedAdminAccess(session: AuthSession | null) {
  if (!shouldVerifyRoleFromDatabase()) {
    return isAdminSession(session);
  }

  const role = await getVerifiedRoleForSession(session);

  return role === 'owner' || role === 'admin';
}

/** Owner, appointed admin or appointed moderator. */
export async function hasVerifiedModeratorAccess(session: AuthSession | null) {
  if (!shouldVerifyRoleFromDatabase()) {
    return isModeratorSession(session);
  }

  const role = await getVerifiedRoleForSession(session);

  return role === 'owner' || role === 'admin' || role === 'moderator';
}
