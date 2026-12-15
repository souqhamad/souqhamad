import { reportDeletionReason } from '@/lib/admin/report-retention';
import { observeRejection } from '@/lib/api/rejection-log';
import { assertStaffMutationAccess, withStaffMutationProtection } from '@/lib/auth/staff-mutation';
import { z } from 'zod';
import { actOnCaseEvidence, readCaseEvidence, withEvidenceProtection } from '@/agent/marketplace/evidence';

import { setReportModerationStatus } from '@/agent/marketplace/repository';
import { enforceApiRateLimit } from '@/lib/api/rate-limit';
import { rejectOversizedRequest } from '@/lib/api/request-size';
import { hasVerifiedModeratorAccess } from '@/lib/auth/authorization';
import { getAuthSession } from '@/lib/auth/session';
import { prisma } from '@/lib/db/prisma';

const maxReportModerationActionRequestBytes = 4 * 1024;

const reportActionSchema = z.object({
  groupKey: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  action: z.enum(['review', 'dismiss', 'reject_listing', 'delete_listing']),
});

type RouteContext = {
  params: Promise<{
    reportId: string;
  }>;
};

function getReportStatus(action: z.infer<typeof reportActionSchema>['action']) {
  return action === 'dismiss' ? 'dismissed' : 'reviewed';
}

async function enforceModerationReportMutationRateLimit(
  request: Request,
  moderatorId: string,
) {
  return enforceApiRateLimit(request, {
    namespace: 'moderation_report_mutation',
    actorId: moderatorId,
    maxRequests: 120,
    windowMs: 60_000,
  });
}

export async function PATCH(request: Request, context: RouteContext) {
  return withStaffMutationProtection(patchWithCurrentAccess)(request, context);
}

async function patchWithCurrentAccess(request: Request, context: RouteContext) {
  const session = getAuthSession(request);

  if (!session) {
    return Response.json({ error: 'auth_required' }, { status: 401 });
  }

  if (!(await hasVerifiedModeratorAccess(session))) {
    return Response.json({ error: 'admin_required' }, { status: 403 });
  }

  const rateLimitResponse = await enforceModerationReportMutationRateLimit(
    request,
    session.user.id,
  );

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  const oversizedRequestResponse = await rejectOversizedRequest(
    request,
    maxReportModerationActionRequestBytes,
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

  const { reportId } = await context.params;
  const evidenceResponse = await actOnCaseEvidence('Report', reportId, session, payload);
  if (evidenceResponse) return evidenceResponse;
  const parsed = reportActionSchema.safeParse(payload);

  if (!parsed.success) {
    return Response.json(
      { error: 'invalid_request', details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const result = await setReportModerationStatus(
    reportId,
    getReportStatus(parsed.data.action),
    session.user,
    parsed.data.action === 'delete_listing' ? 'deleted' : parsed.data.action === 'reject_listing' ? 'rejected' : undefined,
    tx => assertStaffMutationAccess(tx, session, 'moderator'),
    parsed.data.groupKey,
  );

  if (result.status === 'not_found') {
    return Response.json({ error: 'report_not_found' }, { status: 404 });
  }
  if (result.status === 'already_resolved') {
    return Response.json({ error: 'report_already_resolved' }, { status: 409 });
  }
  if (result.status === 'listing_not_found') {
    return Response.json({ error: 'listing_not_found' }, { status: 404 });
  }

  return Response.json({ status: result.status, report: result.report && {
    id: result.report.id, status: result.report.status, listingId: result.report.listingId,
  } });
}

export async function DELETE(request: Request, context: RouteContext) {
  const response = await withStaffMutationProtection(deleteWithCurrentAccess)(request, context);
  return observeRejection('report_delete', response);
}

async function deleteWithCurrentAccess(request: Request, context: RouteContext) {
  return withEvidenceProtection(deleteReport)(request, context);
}

async function deleteReport(request: Request, context: RouteContext) {
  const session = getAuthSession(request);

  if (!session) {
    return Response.json({ error: 'auth_required' }, { status: 401 });
  }

  if (!(await hasVerifiedModeratorAccess(session))) {
    return Response.json({ error: 'admin_required' }, { status: 403 });
  }

  const rateLimitResponse = await enforceModerationReportMutationRateLimit(
    request,
    session.user.id,
  );

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  const { reportId } = await context.params;
  const report = await prisma.report.findUnique({
    where: { id: reportId },
    select: { id: true, updatedAt: true, status: true },
  });

  if (!report) {
    return Response.json({ error: 'report_not_found' }, { status: 404 });
  }

  if (report.status === 'open') {
    return Response.json({ error: 'report_must_be_closed' }, { status: 409 });
  }

  const blocked = await prisma.$transaction(async tx => {
    await assertStaffMutationAccess(tx, session, 'moderator');
    const evidence = await tx.evidenceCase.findUnique({
      where: { sourceType_sourceId: { sourceType: 'Report', sourceId: reportId } },
      select: { status: true, legalHold: true, retainUntil: true },
    });
    const message = reportDeletionReason(report, evidence);
    if (message) return message;
    const removed = await tx.report.deleteMany({ where: { id: reportId, status: report.status, updatedAt: report.updatedAt } });
    if (!removed.count) return "تغير البلاغ. حدّث الصفحة قبل إعادة المحاولة.";
    await tx.adminAuditLog.create({
      data: {
        adminId: session.user.id,
        action: 'dismiss_report',
        targetType: 'report',
        targetId: reportId,
        metadata: {
          operation: 'moderation_report_delete',
          status: report.status,
        },
      },
    });
    return null;
  });
  if (blocked) return Response.json({ error: 'retention_active', message: blocked }, { status: 409 });

  return Response.json({ status: 'deleted', reportId });
}

export async function GET(request: Request, context: RouteContext) {
  const session = getAuthSession(request);
  if (!session) return Response.json({ error: 'auth_required' }, { status: 401 });
  if (!(await hasVerifiedModeratorAccess(session))) return Response.json({ error: 'admin_required' }, { status: 403 });
  const limited = await enforceModerationReportMutationRateLimit(request, session.user.id);
  if (limited) return limited;
  return readCaseEvidence('Report', (await context.params).reportId, session.user.id, request);
}
