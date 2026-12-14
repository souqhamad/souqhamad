import { maskPhone, openPhone, phoneDigest, phoneGateEnabled } from '@/lib/auth/phone-verification';
import { accountRetention } from '@/lib/admin/account-retention';
import { retentionDeadline } from '@/lib/platform/retention';
import { hasProtectedUserEvidence } from '@/agent/marketplace/evidence';
import { isPlatformOwner } from '@/lib/auth/authorization';
import { assertStaffMutationAccess, withStaffMutationProtection } from '@/lib/auth/staff-mutation';
import { z } from 'zod';
import { lockUserEvidenceEntities, withEvidenceProtection } from '@/agent/marketplace/evidence';

import { enqueueImageObjectCleanup, processImageObjectCleanup, profileImageCleanupInput } from '@/agent/marketplace/image-object-cleanup';
import { noStoreHeaders } from '@/lib/api/no-store';
import { enforceApiRateLimit } from '@/lib/api/rate-limit';
import { rejectOversizedRequest } from '@/lib/api/request-size';
import {
  hasVerifiedAdminAccess,
} from '@/lib/auth/authorization';
import { normalizeContactPhoneNumber } from '@/lib/auth/contact-profile';
import { getRegistrationIdentityEmail, registrationAllowedForDeletion } from '@/lib/auth/registration';
import { getAuthSession, isConfiguredAdminEmail } from '@/lib/auth/session';
import { prisma } from '@/lib/db/prisma';

export const dynamic = 'force-dynamic';

const maxAdminUserUpdateBytes = 2 * 1024;
const reviewReason = z.string().trim().min(5).max(200).regex(/^[^\d٠-٩۰-۹]+$/u);
const adminUserUpdateSchema = z.object({
  reason: reviewReason.optional(),
  role: z.enum(['user', 'moderator', 'admin']).optional(),
  phoneNumber: z.unknown().optional(),
  unlinkPhone: z.string().datetime().optional(),
  accountStatus: z.literal('active').optional(),
});

type StoredUserImage = {
  id: string;
  originalUrl: string;
  displayUrl: string;
  thumbnailUrl: string;
};

async function deleteUserImagesBestEffort(
  userId: string,
  profilePicture: string | null,
  listingImages: StoredUserImage[],
) {
  const profile = profileImageCleanupInput(userId, profilePicture);
  const deadline = Date.now() + 20_000;
  for (const imageId of [
    ...(profile ? [profile.imageId] : []),
    ...listingImages.map(image => image.id),
  ]) {
    if (Date.now() >= deadline) break;
    try { await processImageObjectCleanup(imageId, deadline); }
    catch { console.warn('[admin_user_storage_delete] outcome=pending'); }
  }
}

type RouteContext = {
  params: Promise<{
    userId: string;
  }>;
};

async function enforceAdminMutationRateLimit(
  request: Request,
  adminId: string,
) {
  return enforceApiRateLimit(request, {
    namespace: 'admin_user_mutation',
    actorId: adminId,
    maxRequests: 40,
    windowMs: 60_000,
  });
}

function mapUpdatedUser(user: {
  id: string;
  email: string;
  name: string | null;
  picture: string | null;
  phoneNumber: string | null;
  phoneUpdatedAt: Date | null;
  lastActiveAt: Date | null;
  closedBy: string | null;
  archiveUntil: Date | null;
  phoneVerifiedAt: Date | null;
  role: string;
  deletedAt: Date | null;
  commissionAgreementVersion: string | null;
  commissionAgreementAccepted: Date | null;
  createdAt: Date;
  updatedAt: Date;
  _count: {
    listings: number;
    buyerConversations: number;
    sellerConversations: number;
    messages: number;
    favorites: number;
    reports: number;
    userReportsReceived: number;
    commissions: number;
    pushSubscriptions: number;
  };
}) {
  return {
    id: user.id,
    email: user.email,
    name: user.name ?? undefined,
    picture: user.picture ?? undefined,
    lastActiveAt: user.lastActiveAt?.toISOString(),
    closedBy: user.closedBy ?? undefined,
    ...accountRetention(user),
    phoneNumber: phoneGateEnabled() || user.phoneVerifiedAt ? maskPhone(user.phoneNumber) : user.phoneNumber ?? undefined,
    ...(phoneGateEnabled() || user.phoneVerifiedAt ? { phoneManaged: true, phoneVerifiedAt: user.phoneVerifiedAt?.toISOString() } : {}),
    phoneUpdatedAt: user.phoneUpdatedAt?.toISOString() ?? undefined,
    role: isConfiguredAdminEmail(user.email) ? 'owner' : user.role,
    deletedAt: user.deletedAt?.toISOString() ?? undefined,
    commissionAgreementVersion: user.commissionAgreementVersion ?? undefined,
    commissionAgreementAccepted:
      user.commissionAgreementAccepted?.toISOString() ?? undefined,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
    counts: {
      listings: user._count.listings,
      conversations:
        user._count.buyerConversations + user._count.sellerConversations,
      messages: user._count.messages,
      favorites: user._count.favorites,
      reports: user._count.reports,
      userReportsReceived: user._count.userReportsReceived,
      commissions: user._count.commissions,
      pushSubscriptions: user._count.pushSubscriptions,
    },
  };
}

export async function PATCH(request: Request, context: RouteContext) {
  return withStaffMutationProtection(patchWithCurrentAccess)(request, context);
}

async function patchWithCurrentAccess(request: Request, context: RouteContext) {
  const session = getAuthSession(request);

  if (!session) {
    return Response.json({ error: 'auth_required' }, { status: 401 });
  }

  if (!(await hasVerifiedAdminAccess(session))) {
    return Response.json({ error: 'admin_required' }, { status: 403 });
  }

  const rateLimitResponse = await enforceAdminMutationRateLimit(
    request,
    session.user.id,
  );

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  const oversized = await rejectOversizedRequest(
    request,
    maxAdminUserUpdateBytes,
    'Admin user update request body is too large.',
  );

  if (oversized) {
    return oversized;
  }

  let payload: unknown;

  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: 'invalid_json' }, { status: 400 });
  }

  if (phoneGateEnabled() && payload && typeof payload === 'object' && 'revealVerification' in payload) {
    if (!isPlatformOwner(session)) return Response.json({ error: 'owner_required' }, { status: 403, headers: noStoreHeaders });
    const input = z.object({ revealVerification: z.string().cuid(), reason: reviewReason }).strict().safeParse(payload);
    if (!input.success) return Response.json({ error: 'review_reason_required' }, { status: 400, headers: noStoreHeaders });
    const { userId } = await context.params;
    return prisma.$transaction(async tx => {
      await assertStaffMutationAccess(tx, session, 'owner');
      const row = await tx.phoneVerification.findFirst({ where: {
        id: input.data.revealVerification, userId, OR: [{ retireAt: null }, { retireAt: { gt: new Date() } }],
      } });
      if (!row) return Response.json({ error: 'unavailable' }, { status: 404, headers: noStoreHeaders });
      await tx.adminAuditLog.create({ data: {
        adminId: session.user.id, action: 'update_user', targetType: 'user', targetId: userId,
        metadata: { operation: 'phone_history_access', verificationId: row.id, reason: input.data.reason },
      } });
      return Response.json({ phone: openPhone(row.sealedPhone, userId + ':' + row.verifiedAt.toISOString()) }, { headers: noStoreHeaders });
    });
  }
  const { userId } = await context.params;
  if (payload && typeof payload === 'object' && 'allowReregistration' in payload) {
    const input = z.object({
      allowReregistration: z.string().trim().min(1).max(128),
      reason: reviewReason,
    }).strict().safeParse(payload);
    if (!input.success) return Response.json({ error: 'invalid_request' }, { status: 400, headers: noStoreHeaders });
    return prisma.$transaction(async tx => {
      // Serialize with registration and permanent removal, even once the user row is gone.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(771204, hashtext(${'user:' + userId}))`;
      await assertStaffMutationAccess(tx, session, 'admin');
      const deletion = await tx.adminAuditLog.findFirst({
        where: { targetType: 'user', targetId: userId, action: 'delete_user' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { id: true, metadata: true },
      });
      const meta = deletion?.metadata;
      if (!deletion || deletion.id !== input.data.allowReregistration ||
          !meta || typeof meta !== 'object' || Array.isArray(meta) ||
          meta.operation !== 'admin_user_delete' || meta.mode !== 'permanent' ||
          typeof meta.email !== 'string' || !meta.email || isConfiguredAdminEmail(meta.email) ||
          session.user.id === userId ||
          await tx.user.findUnique({ where: { id: userId }, select: { id: true } }) ||
          await registrationAllowedForDeletion(tx, userId, deletion.id)) {
        return Response.json({ error: 'decision_unavailable', message: 'هذا القرار غير متاح أو سبق السماح بالتسجيل. حدّث السجل.' },
          { status: 409, headers: noStoreHeaders });
      }
      await tx.adminAuditLog.create({ data: {
        adminId: session.user.id, action: 'update_user', targetType: 'user', targetId: userId,
        metadata: { operation: 'allow_reregistration', deletionId: deletion.id, reason: input.data.reason },
      } });
      return Response.json({ registrationAllowed: true }, { headers: noStoreHeaders });
    });
  }
  const parsed = adminUserUpdateSchema.safeParse(payload);

  if (!parsed.success) {
    return Response.json(
      { error: 'invalid_request', details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  if (
    parsed.data.unlinkPhone === undefined &&
    parsed.data.role === undefined &&
    !Object.hasOwn(parsed.data, 'phoneNumber') &&
    parsed.data.accountStatus === undefined
  ) {
    return Response.json({ error: 'empty_update' }, { status: 400 });
  }

  const existing = await prisma.user.findUnique({ where: { id: userId } });

  if (!existing) {
    return Response.json(
      { error: 'user_not_found' },
      { status: 404, headers: noStoreHeaders },
    );
  }

  if (parsed.data.unlinkPhone && (!parsed.data.reason || Object.keys(payload as object).some(key => key !== 'reason' && key !== 'unlinkPhone'))) {
    return Response.json({ error: 'review_reason_required' }, { status: 400, headers: noStoreHeaders });
  }
  if (phoneGateEnabled() && parsed.data.accountStatus && !parsed.data.reason) {
    return Response.json({ error: 'review_reason_required' }, { status: 400, headers: noStoreHeaders });
  }
  const hasOwnerLevelAdminAccess = await hasVerifiedAdminAccess(session);

  if (parsed.data.role !== undefined && !hasOwnerLevelAdminAccess) {
    return Response.json(
      {
        error: 'owner_required',
        message: 'Only the platform owner can change user roles.',
      },
      { status: 403, headers: noStoreHeaders },
    );
  }

  if (parsed.data.accountStatus !== undefined && !hasOwnerLevelAdminAccess) {
    return Response.json(
      {
        error: 'owner_required',
        message: 'Only the platform owner can reactivate accounts.',
      },
      { status: 403, headers: noStoreHeaders },
    );
  }

  const identityEmail = await getRegistrationIdentityEmail(prisma, existing);
  if (isConfiguredAdminEmail(identityEmail)) {
    return Response.json(
      {
        error: 'owner_account_protected',
        message: 'The platform owner account cannot be modified.',
      },
      { status: 409, headers: noStoreHeaders },
    );
  }

  if (
    existing.id === session.user.id &&
    parsed.data.role !== undefined &&
    parsed.data.role !== 'admin'
  ) {
    return Response.json(
      {
        error: 'cannot_downgrade_self',
        message: 'The active admin cannot remove their own admin role.',
      },
      { status: 409, headers: noStoreHeaders },
    );
  }

  const phoneValidation = Object.hasOwn(parsed.data, 'phoneNumber')
    ? normalizeContactPhoneNumber(parsed.data.phoneNumber)
    : null;

  if (phoneValidation && !phoneValidation.ok) {
    return Response.json(
      {
        error: 'invalid_phone_number',
        message: phoneValidation.message,
      },
      { status: 400, headers: noStoreHeaders },
    );
  }

  const now = new Date();
  const updated = await prisma.$transaction(async (tx) => {
    await lockUserEvidenceEntities(tx, userId);
    await tx.$executeRaw`SELECT 1 FROM "User" WHERE id = ${userId} FOR UPDATE`;
    const previous = await tx.user.findUnique({
      where: { id: userId },
      select: { role: true, email: true, phoneNumber: true, verifiedPhoneHash: true, phoneVerifiedAt: true, closedBy: true, deletedAt: true },
    });
    if (!previous) return null;
    if ((phoneValidation && (phoneGateEnabled() || previous.phoneVerifiedAt)) ||
        (parsed.data.accountStatus && (!previous.deletedAt || previous.closedBy === 'self'))) {
      return Response.json({ error: 'protected_account', message: 'لا يمكن تغيير بيانات التوثيق أو استعادة حساب محذوف ذاتيًا.' },
        { status: 409, headers: noStoreHeaders });
    }
    await assertStaffMutationAccess(tx, session, 'admin');
    const unlink = parsed.data.unlinkPhone !== undefined;
    if (unlink) {
      if (userId === session.user.id || isConfiguredAdminEmail(previous.email) || previous.closedBy === 'self' ||
          !previous.phoneNumber || !previous.verifiedPhoneHash || !previous.phoneVerifiedAt ||
          previous.phoneVerifiedAt.toISOString() !== parsed.data.unlinkPhone) {
        return Response.json({ error: 'phone_state_changed', message: 'تعذّر فك الارتباط. حدّث ملف العميل وتحقق من حالة الرقم.' },
          { status: 409, headers: noStoreHeaders });
      }
      // Preserve the encrypted proof and existing holds. Cancel challenges created
      // before this decision, retaining the provider's short reservation window.
      if (phoneGateEnabled()) await tx.phoneVerification.updateMany({
        where: { userId, retireAt: null, verifiedAt: previous.phoneVerifiedAt },
        data: { unlinkPhoneHash: phoneDigest('admin-unlink', previous.phoneNumber) },
      });
      await tx.phoneVerification.updateMany({
        where: { userId, retireAt: null }, data: { retireAt: retentionDeadline(now) },
      });
      await tx.phoneChallenge.updateMany({
        where: { userId }, data: { state: 'cancelled', sealedPhone: '' },
      });
    }

    await tx.user.update({
      where: { id: userId },
      data: {
        role: parsed.data.role,
        phoneNumber: unlink ? null : phoneValidation?.phoneNumber,
        ...(unlink ? { phoneVerifiedAt: null, verifiedPhoneHash: null } : {}),
        phoneUpdatedAt: unlink ? now : phoneValidation
          ? phoneValidation.phoneNumber
            ? now
            : null
          : undefined,
        ...(parsed.data.accountStatus ? { closedBy: null, archiveUntil: null } : {}),
        deletedAt:
          parsed.data.accountStatus === 'active' ? null : undefined,
      },
    });

    await tx.adminAuditLog.create({
      data: {
        adminId: session.user.id,
        action: 'update_user',
        targetType: 'user',
        targetId: userId,
        metadata: unlink ? {
          operation: 'unlink_phone', reason: parsed.data.reason, verifiedAt: parsed.data.unlinkPhone,
        } : {
          operation: 'admin_user_update', reason: parsed.data.reason,
          previous: {
            role: previous.role,
            phoneNumber: maskPhone(previous.phoneNumber),
          },
          updates: {
            role: parsed.data.role,
            phoneNumber: maskPhone(phoneValidation?.phoneNumber ?? null),
            accountStatus: parsed.data.accountStatus,
          },
        },
      },
    });

    return tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        picture: true,
        phoneNumber: true,
        phoneUpdatedAt: true,
        lastActiveAt: true, closedBy: true, archiveUntil: true, phoneVerifiedAt: true,
        role: true,
        deletedAt: true,
        commissionAgreementVersion: true,
        commissionAgreementAccepted: true,
        createdAt: true,
        updatedAt: true,
        _count: {
          select: {
            listings: true,
            buyerConversations: true,
            sellerConversations: true,
            messages: true,
            favorites: true,
            reports: true,
            userReportsReceived: true,
            commissions: true,
            pushSubscriptions: true,
          },
        },
      },
    });
  });

  if (updated instanceof Response) return updated;
  if (!updated) {
    return Response.json({ error: 'user_not_found' }, { status: 404, headers: noStoreHeaders });
  }
  return Response.json({ user: mapUpdatedUser(updated) }, { headers: noStoreHeaders });
}

export async function DELETE(request: Request, context: RouteContext) {
  return withStaffMutationProtection(deleteWithCurrentAccess)(request, context);
}

async function deleteWithCurrentAccess(request: Request, context: RouteContext) {
  return withEvidenceProtection(deleteUser)(request, context);
}

async function deleteUser(request: Request, context: RouteContext) {
  const session = getAuthSession(request);

  if (!session) {
    return Response.json({ error: 'auth_required' }, { status: 401 });
  }

  if (!(await hasVerifiedAdminAccess(session))) {
    return Response.json({ error: 'admin_required' }, { status: 403 });
  }

  const rateLimitResponse = await enforceAdminMutationRateLimit(
    request,
    session.user.id,
  );

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

    const { userId } = await context.params;

  if (userId === session.user.id) {
    return Response.json(
      {
        error: 'cannot_delete_self',
        message: 'The active admin cannot delete their own account.',
      },
      { status: 409, headers: noStoreHeaders },
    );
  }

  const requestedMode = new URL(request.url).searchParams.get('mode') ?? 'soft';

  if (requestedMode !== 'soft' && requestedMode !== 'permanent') {
    return Response.json(
      { error: 'invalid_delete_mode' },
      { status: 400, headers: noStoreHeaders },
    );
  }

  const existing = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      picture: true,
      role: true,
      phoneNumber: true,
      deletedAt: true,
      listings: {
        select: {
          images: {
            select: {
              id: true,
              originalUrl: true,
              displayUrl: true,
              thumbnailUrl: true,
            },
          },
        },
      },
    },
  });

  if (!existing) {
    return Response.json(
      { error: 'user_not_found' },
      { status: 404, headers: noStoreHeaders },
    );
  }

  const identityEmail = await getRegistrationIdentityEmail(prisma, existing);
  if (isConfiguredAdminEmail(identityEmail)) {
    return Response.json(
      {
        error: 'owner_account_protected',
        message: 'The platform owner account cannot be deleted.',
      },
      { status: 409, headers: noStoreHeaders },
    );
  }

  const hasOwnerLevelAdminAccess = isPlatformOwner(session);

  if (requestedMode === 'permanent' && !hasOwnerLevelAdminAccess) {
    return Response.json(
      {
        error: 'owner_required',
        message: 'Only the platform owner can permanently delete accounts.',
      },
      { status: 403, headers: noStoreHeaders },
    );
  }

  if (requestedMode === 'permanent' && !existing.deletedAt) {
    return Response.json(
      {
        error: 'account_must_be_disabled_first',
        message: 'The account must be disabled before permanent deletion.',
      },
      { status: 409, headers: noStoreHeaders },
    );
  }

  const deleteMode = requestedMode;
  let reason: string | undefined;
  let closed: { deletedAt: Date; archiveUntil: Date } | undefined;
  if (phoneGateEnabled() || request.body) {
    if (await rejectOversizedRequest(request, maxAdminUserUpdateBytes)) return Response.json({ error: 'too_large' }, { status: 413 });
    const input = z.object({ reason: reviewReason }).strict().safeParse(await request.json().catch(() => null));
    if (!input.success) return Response.json({ error: 'review_reason_required' }, { status: 400 });
    reason = input.data.reason;
  }
  let removedPicture = existing.picture;
  let storedListingImages = existing.listings.flatMap(
    (listing) => listing.images,
  );

  const deletionResponse = await prisma.$transaction(async (tx) => {
    await lockUserEvidenceEntities(tx, existing.id);
    await tx.$executeRaw`SELECT 1 FROM "User" WHERE id = ${existing.id} FOR UPDATE`;
    const current = await tx.user.findUnique({
      where: { id: existing.id },
      select: { deletedAt: true, closedBy: true, archiveUntil: true, phoneVerifiedAt: true, picture: true, listings: { select: { images: true } } },
    });
    if (!current) {
      return Response.json({ error: 'user_not_found' }, { status: 404, headers: noStoreHeaders });
    }
    await assertStaffMutationAccess(tx, session, deleteMode === 'permanent' ? 'owner' : 'admin');
    // A restore may have completed after the initial read. Check the locked
    // current row, so permanent deletion cannot act on a stale disabled state.
    if (deleteMode === 'permanent' && !current.deletedAt) {
      return Response.json({
        error: 'account_must_be_disabled_first',
        message: 'The account must be disabled before permanent deletion.',
      }, { status: 409, headers: noStoreHeaders });
    }
    // A retained evidence row without an archive may still need a later
    // administrative block against registration via another sign-in provider.
    if (deleteMode === 'soft' && current.deletedAt &&
        (current.closedBy === 'admin' || current.archiveUntil || phoneGateEnabled())) {
      return Response.json({ error: 'account_archived' }, { status: 409 });
    }
    if (deleteMode === 'permanent' && current.deletedAt) {
      if (accountRetention(current).retentionActive || await hasProtectedUserEvidence(existing.id, tx) ||
          await tx.commission.count({ where: { sellerId: existing.id } })) {
        return Response.json({ error: 'retention_active', message: 'الحساب محفوظ للمراجعة أو لوجود التزامات مالية.' }, { status: 409 });
      }
      await tx.phoneVerification.deleteMany({ where: { userId: existing.id } });
    }
    await tx.adminAuditLog.create({
      data: {
        adminId: session.user.id,
        action: 'delete_user',
        targetType: 'user',
        targetId: existing.id,
        metadata: {
          operation: 'admin_user_delete', reason,
          mode: deleteMode,
          email: identityEmail,
          role: existing.role,
          hadPhoneNumber: Boolean(existing.phoneNumber),
        },
      },
    });

    if (deleteMode === 'permanent') {
      removedPicture = current.picture;
      storedListingImages = current.listings.flatMap(listing => listing.images);
      const profile = profileImageCleanupInput(existing.id, current.picture);
      if (profile) await enqueueImageObjectCleanup(tx, profile);
      for (const image of storedListingImages) await enqueueImageObjectCleanup(tx, {
        imageId: image.id, urls: [image.originalUrl, image.displayUrl, image.thumbnailUrl], preserveForRecovery: true,
      });
      await tx.user.delete({
        where: { id: existing.id },
      });
      return;
    }

    const deletedAt = current.deletedAt ?? new Date();
    const archive = phoneGateEnabled() || !!current.phoneVerifiedAt;
    if (archive) await tx.phoneChallenge.updateMany({ where: { userId: existing.id }, data: { state: 'cancelled', sealedPhone: '' } });
    closed = { deletedAt, archiveUntil: retentionDeadline(deletedAt) };
    await tx.user.update({
      where: { id: existing.id },
      data: { ...closed, closedBy: 'admin' },
    });
  }, { isolationLevel: 'ReadCommitted' });

  if (deletionResponse) return deletionResponse;

  if (deleteMode === 'permanent') {
    await deleteUserImagesBestEffort(
      existing.id,
      removedPicture,
      storedListingImages,
    );
  }

  return Response.json(
    {
      status: deleteMode === 'permanent' ? 'deleted' : 'soft_deleted',
      mode: deleteMode,
      ...closed,
      userId: existing.id,
    },
    { headers: noStoreHeaders },
  );
}
