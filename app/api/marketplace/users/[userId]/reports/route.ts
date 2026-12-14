import { phoneDenial } from '@/lib/auth/phone-verification';
import { getAuthSession } from '@/lib/auth/session';

// Older clients still show the profile button. Never look up the target or create a case.
export async function POST(request: Request) {
  const session = getAuthSession(request);
  if (!session) return Response.json({ error: 'auth_required' }, { status: 401 });
  const denial = await phoneDenial(session.user);
  if (denial) return denial;

  return Response.json({
    error: 'profile_reporting_removed',
    message: 'اختر «الإبلاغ عن الإعلان» من صفحة الإعلان أو «إبلاغ» من داخل المحادثة.',
  }, { status: 410, headers: { 'Cache-Control': 'no-store' } });
}
