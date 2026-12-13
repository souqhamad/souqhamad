import { phoneDenial } from '@/lib/auth/phone-verification';
import {
  listUserConversationsPage,
  markConversationsDeliveredForUser,
} from '@/agent/marketplace/repository';
import { noStoreHeaders } from '@/lib/api/no-store';
import { getAuthSession } from '@/lib/auth/session';
import { parsePaginationFromRequest } from '@/lib/pagination';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const session = getAuthSession(request);

  if (!session) {
    return Response.json(
      {
        error: 'auth_required',
        message: 'Sign-in is required to view conversations.',
      },
      { status: 401 },
    );
  }

  const conversationsPage = await listUserConversationsPage(
    session.user.id,
    parsePaginationFromRequest(request, { defaultLimit: 20, maxLimit: 48 }),
  );
  if (!await phoneDenial(session.user)) {
    await markConversationsDeliveredForUser(
      conversationsPage.items.map((conversation) => conversation.id),
      session.user.id,
    );
  }

  return Response.json({
    conversations: conversationsPage.items,
    pagination: conversationsPage.pagination,
  }, {
    headers: noStoreHeaders,
  });
}
