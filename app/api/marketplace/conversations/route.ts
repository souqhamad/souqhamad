import { phoneDenial, phoneErrorResponse } from '@/lib/auth/phone-verification';
import { z } from 'zod';

import { findConversationForListing, startConversationForListing } from '@/agent/marketplace/repository';
import { noStoreHeaders } from '@/lib/api/no-store';
import { reserveIdempotencyKey } from '@/lib/api/idempotency';
import { completeConversationResponse, replayConversationResponse } from '@/lib/api/conversation-replay';
import { enforceApiRateLimit } from '@/lib/api/rate-limit';
import { rejectOversizedRequest } from '@/lib/api/request-size';
import { getAuthSession } from '@/lib/auth/session';
import { notifyConversationMessage, toConversationMessageNotification } from '@/lib/push/conversation-notifications';

const maxCreateConversationRequestBytes = 8 * 1024;

// A bare `{ listingId }` request never creates anything: it only looks up an
// existing thread so the app can route straight into it. A conversation is
// only created together with its first message or shared contact number.
const createConversationSchema = z.object({
  listingId: z.string().min(1),
  body: z.string().trim().min(1).max(1000).optional(),
  action: z.enum(['lookup','share_contact']).optional(),
}).refine(payload => !(payload.body && payload.action), {
  message: 'body and action are mutually exclusive',
});

export async function POST(request: Request) {
  const session = getAuthSession(request);

  if (!session) {
    return Response.json(
      {
        error: 'auth_required',
        message: 'Sign-in is required to message a seller.',
      },
      { status: 401 },
    );
  }
  const denial = await phoneDenial(session.user);
  if (denial) return denial;

  const rateLimitResponse = await enforceApiRateLimit(request, {
    namespace: 'conversation_create',
    actorId: session.user.id,
    maxRequests: 20,
    windowMs: 60_000,
  });

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  const oversizedRequestResponse = await rejectOversizedRequest(
    request,
    maxCreateConversationRequestBytes,
  );

  if (oversizedRequestResponse) {
    return oversizedRequestResponse;
  }

  let payload: unknown;

  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: 'invalid_json' }, { status: 400 });
  }

  const parsed = createConversationSchema.safeParse(payload);

  if (!parsed.success) {
    return Response.json(
      { error: 'invalid_request', details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { listingId, body, action } = parsed.data;
  const sending = Boolean(body) || action === 'share_contact';

  if (!sending) {
    const result = await findConversationForListing(listingId, session.user);

    if (result.status === 'not_found') {
      return Response.json({ error: 'listing_not_found_or_unavailable' }, { status: 404 });
    }
    if (result.status === 'self_contact_blocked') {
      return Response.json({ error: 'self_contact_blocked' }, { status: 409 });
    }
    // Older clients navigate by id even before sending. Give them a local
    // address only. No conversation, notification, receipt or counter is written.
    if (result.status === 'none' && !action) {
      return Response.json({ status: 'none', conversation: { id: 'pending-' + listingId } }, { headers: noStoreHeaders });
    }
    return Response.json(result, { headers: noStoreHeaders });
  }

  const idempotency = await reserveIdempotencyKey(request, {
    namespace: 'conversation_create',
    actorKey: `${session.user.id}:${listingId}`,
  });

  if (idempotency?.response) {
    return replayConversationResponse(idempotency.response, session.user.id);
  }

  const result = await startConversationForListing(
    listingId,
    session.user,
    body ? { kind: 'message', body } : { kind: 'contact_share' },
    { operationKey: idempotency?.operationKey },
  ).catch(async (error: unknown) => {
    await idempotency?.abandon();
    const response = phoneErrorResponse(error);
    if (response) return response;
    throw error;
  });
  if (result instanceof Response) return result;

  if (result.status === 'not_found') {
    return completeConversationResponse(idempotency, { error: 'listing_not_found_or_unavailable' }, 404);
  }

  if (result.status === 'self_contact_blocked') {
    return completeConversationResponse(idempotency, { error: 'self_contact_blocked' }, 409);
  }

  if (result.status === 'message_blocked') {
    return completeConversationResponse(idempotency, {
      error: 'message_blocked',
      message: 'This message contains marketplace policy content that is not allowed in buyer-seller chat.',
      reasons: result.reasons,
    }, 422);
  }

  if (result.status === 'conversation_blocked') {
    return completeConversationResponse(idempotency, {
      error: 'conversation_blocked',
      message: 'This conversation is blocked.',
      blockStatus: result.blockStatus,
    }, 409);
  }

  if (result.status === 'missing_phone') {
    return completeConversationResponse(idempotency, {
      error: 'contact_phone_required',
      message: 'Add your mobile number in account settings before sharing it.',
    }, 409);
  }

  if (result.status === 'conversation_closed') {
    return completeConversationResponse(idempotency, {
      error: 'conversation_closed',
      conversation: result.conversation,
    }, 409);
  }

  if (result.status === 'listing_unavailable') {
    return completeConversationResponse(idempotency, {
      error: 'listing_unavailable',
      message: 'لا يمكن إرسال رسائل أو مشاركة رقم التواصل بعد توقف نشر الإعلان.',
      listingStatus: result.listingStatus,
      conversation: result.conversation,
    }, 409);
  }

  const notification = toConversationMessageNotification(result.conversation, result.message, session.user.name);
  if (!('replayed' in result) && (result.status === 'created' || result.status === 'sent') &&
      notification && process.env.SMARTSTORE_MARKETPLACE_STORE !== 'database') {
    await notifyConversationMessage(notification).catch((error) => {
      const errorName = error instanceof Error ? error.name : 'UnknownError';
      console.warn(`[push_notifications] message_notify_failed=${errorName}`);
    });
  }

  const responseStatus = result.status === 'created' ? 201 : 200;

  return completeConversationResponse(idempotency, {
    status: result.status, conversation: result.conversation, message: result.message,
  }, responseStatus);
}
