import { createHash } from 'node:crypto';
import type { AuthSession } from './session';

// Derive a stable key from the verified session, independent of its transport.
// Older signed cookies may predate sessionId. Bind those to their full payload.
export function sessionFingerprint(session: AuthSession) {
  const identity = session.sessionId ? [session.user.id, session.sessionId] : session;
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

/** Check the revocation in the same query as account status and role. */
export function sessionAccountWhere(session: AuthSession) {
  return {
    id: session.user.id,
    revokedSessions: { none: { id: sessionFingerprint(session) } },
  };
}

// Only the local file/memory store runs without the shared PostgreSQL table.
const runtime = globalThis as typeof globalThis & { localRevocations?: Map<string, number> };
const localRevocations = runtime.localRevocations ??= new Map<string, number>();

export function revokeLocalSession(session: AuthSession) {
  const now = Date.now();
  for (const [key, expiry] of localRevocations) {
    if (expiry <= now) localRevocations.delete(key);
  }
  localRevocations.set(sessionFingerprint(session), session.expiresAt * 1000);
}

export function isLocallyRevoked(key: string) {
  return (localRevocations.get(key) ?? 0) > Date.now();
}
