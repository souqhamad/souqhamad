import { reportDeletionReason } from '@/lib/admin/report-retention';
import { observeRejection } from '@/lib/api/rejection-log';
import { assertStaffMutationAccess, withStaffMutationProtection } from '@/lib/auth/staff-mutation';
import { z } from 'zod';
import { actOnCaseEvidence, readCaseEvidence, withEvidenceProtection } from '@/agent/marketplace/evidence';

import { setUserReportModerationStatus } from '@/agent/marketplace/repository';
import { enforceApiRateLimit } from '@/lib/api/rate-limit';
import { rejectOversizedRequest } from '@/lib/api/request-size';
import { hasVerifiedModeratorAccess } from '@/lib/auth/authorization';
import { getAuthSession } from '@/lib/auth/session';
import { prisma } from '@/lib/db/prisma';

const actionSchema = z.object({
  action: z.enum([
    'review',
    'dismiss',
    'warn',
    'restrict',
    'close_conversation',
  ]),
});

type RouteContext = { params: Promise<{ reportId: string }> };

export async function PATCH(request: Request, context: RouteContext) {
  return withStaffMutationProtection(patchWithCurrentAccess)(request, context);
}

async function patchWithCurrentAccess(request: Request, context: RouteContext) {
  const session = getAuthSession(request);
  if (!session) return Response.json({ error: 'auth_required' }, { status: 401 });
  if (!(await hasVerifiedModeratorAccess(session))) {
    return Response.json({ error: 'admin_required' }, { status: 403 });
  }

  const rateLimited = await enforceApiRateLimit(request, {
    namespace: 'moderation_user_report_mutation',
    actorId: session.user.id,
    maxRequests: 90,
    windowMs: 60_000,
  });
  if (rateLimited) return rateLimited;

  const oversized = await rejectOversizedRequest(request, 4 * 1024);
  if (oversized) return oversized;

  const payload = await request.json().catch(() => null);
  const { reportId } = await context.params;
  const evidenceResponse = await actOnCaseEvidence('UserReport', reportId, session, payload);
  if (evidenceResponse) return evidenceResponse;
  const parsed = actionSchema.safeParse(payload);
  if (!parsed.success) {
    return Response.json({ error: 'invalid_request' }, { status: 400 });
  }

  const result = await setUserReportModerationStatus(
    reportId,
    parsed.data.action,
    session.user,
    tx => assertStaffMutationAccess(tx, session, 'moderator'),
  );
  if (result.status === 'not_found') {
    return Response.json({ error: 'report_not_found' }, { status: 404 });
  }
  if (result.status === 'already_resolved') {
    return Response.json({ error: 'report_already_resolved' }, { status: 409 });
  }
  return Response.json(result);
}

export async function DELETE(request: Request, context: RouteContext) {
  const response = await withStaffMutationProtection(deleteWithCurrentAccess)(request, context);
  return observeRejection('conversation_report_delete', response);
}

async function deleteWithCurrentAccess(request: Request, context: RouteContext) {
  return withEvidenceProtection(deleteReport)(request, context);
}

async function deleteReport(request: Request, context: RouteContext) {
  const session = getAuthSession(request);
  if (!session) return Response.json({ error: 'auth_required' }, { status: 401 });
  if (!(await hasVerifiedModeratorAccess(session))) {
    return Response.json({ error: 'admin_required' }, { status: 403 });
  }

  const rateLimited = await enforceApiRateLimit(request, {
    namespace: 'moderation_user_report_mutation',
    actorId: session.user.id,
    maxRequests: 90,
    windowMs: 60_000,
  });
  if (rateLimited) return rateLimited;

  const { reportId } = await context.params;
  const report = await prisma.userReport.findUnique({
    where: { id: reportId },
    select: { id: true, updatedAt: true, status: true, resolution: true },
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
      where: { sourceType_sourceId: { sourceType: 'UserReport', sourceId: reportId } },
      select: { status: true, legalHold: true, retainUntil: true },
    });
    const message = reportDeletionReason(report, evidence);
    if (message) return message;
    const removed = await tx.userReport.deleteMany({ where: { id: reportId, status: report.status, updatedAt: report.updatedAt } });
    if (!removed.count) return "تغير البلاغ. حدّث الصفحة قبل إعادة المحاولة.";
    await tx.adminAuditLog.create({
      data: {
        adminId: session.user.id,
        action: 'dismiss_report',
        targetType: 'user_report',
        targetId: reportId,
        metadata: {
          operation: 'moderation_user_report_delete',
          status: report.status,
          resolution: report.resolution,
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
  const limited = await enforceApiRateLimit(request, { namespace: 'evidence_read', actorId: session.user.id, maxRequests: 120, windowMs: 60_000 });
  if (limited) return limited;
  return readCaseEvidence('UserReport', (await context.params).reportId, session.user.id, request);
}
