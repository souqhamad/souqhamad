import { withStaffMutationProtection } from '@/lib/auth/staff-mutation';
import { z } from 'zod';

import { enforceApiRateLimit } from '@/lib/api/rate-limit';
import { rejectOversizedRequest } from '@/lib/api/request-size';
import { hasVerifiedModeratorAccess } from '@/lib/auth/authorization';
import { getAuthSession } from '@/lib/auth/session';

const maxModerationListingActionRequestBytes = 4 * 1024;

const moderationActionSchema = z.object({
  action: z.enum(['approve', 'reject', 'delete']),
});

type RouteContext = {
  params: Promise<{
    listingId: string;
  }>;
};

async function enforceModerationMutationRateLimit(
  request: Request,
  moderatorId: string,
) {
  return enforceApiRateLimit(request, {
    namespace: 'moderation_mutation',
    actorId: moderatorId,
    maxRequests: 90,
    windowMs: 60_000,
  });
}

export async function PATCH(request: Request, context: RouteContext) {
  return withStaffMutationProtection(patchWithCurrentAccess)(request, context);
}

async function patchWithCurrentAccess(request: Request, context: RouteContext) {
  void context;
  const session = getAuthSession(request);

  if (!session) {
    return Response.json({ error: 'auth_required' }, { status: 401 });
  }

  if (!(await hasVerifiedModeratorAccess(session))) {
    return Response.json({ error: 'admin_required' }, { status: 403 });
  }

  const rateLimitResponse = await enforceModerationMutationRateLimit(
    request,
    session.user.id,
  );

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  const oversizedRequestResponse = await rejectOversizedRequest(
    request,
    maxModerationListingActionRequestBytes,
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

  const parsed = moderationActionSchema.safeParse(payload);

  if (!parsed.success) {
    return Response.json(
      { error: 'invalid_request', details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  return Response.json({ error: 'report_required',
    message: 'تُعالج القرارات الإدارية على الإعلان من خلال بلاغ مرتبط به.' }, { status: 409 });
}
