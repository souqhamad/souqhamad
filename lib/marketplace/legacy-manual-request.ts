// The installed mobile app sends a signed bearer session and a UUID operation
// key before it initializes an upload or saves a listing. Call after verifying
// the session, then check the payload for the specific legacy operation.
export function hasLegacyManualRequestHeaders(request: Request, userId: string) {
  const key = request.headers.get('idempotency-key') ?? '';
  const match = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '');
  return !!match &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key) &&
    parseSignedSession(match[1])?.user.id === userId;
}
import { parseSignedSession } from '@/lib/auth/session';
