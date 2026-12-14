import { phoneGateEnabled } from './phone-verification';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Prisma } from '@prisma/client';

import { normalizeAuthEmail } from '@/lib/auth/identity';
import {
  commissionAgreementVersion,
  commissionPolicyVersion,
  getCommissionAgreement,
  getConfiguredRoleForEmail,
  isConfiguredAdminEmail,
  listingPolicyVersion,
  platformAgreementVersion,
  privacyPolicyVersion,
  termsVersion,
  type AuthSession,
  type AuthSessionUser,
} from '@/lib/auth/session';
import { prisma } from '@/lib/db/prisma';
import { mergeAppleAuthorization, type AppleAuthorizationGrant } from './apple-authorization';

export const selfAccountDeletionOperation = 'self_user_delete';
const maxRegistrationAttempts = 5;

// These receipts are account state: registration needs them even after the
// owner clears market history. Keep deletion decisions (including legacy
// receipts) and explicit restorations, without retaining unrelated audit data.
export const accountSecurityAuditWhere = {
  targetType: 'user',
  OR: [
    { action: 'delete_user' },
    { action: 'update_user', metadata: { path: ['operation'], equals: 'allow_reregistration' } },
    { action: 'update_user', metadata: { path: ['operation'], equals: 'unlink_phone' } },
    { action: 'update_user', metadata: { path: ['operation'], equals: 'phone_history_access' } },
    { action: 'update_user', metadata: { path: ['updates', 'accountStatus'], equals: 'active' } },
  ],
} satisfies Prisma.AdminAuditLogWhereInput;

export async function clearResettableAdminAuditHistory(
  database: Pick<Prisma.TransactionClient, 'adminAuditLog'>,
) {
  return database.adminAuditLog.deleteMany({ where: { NOT: accountSecurityAuditWhere } });
}

function metadataObject(value: Prisma.JsonValue) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function retiredAccountEmail(id: string) {
  return `deleted.${createHash('sha256').update(id).digest('hex')}@accounts.invalid`;
}

export async function getRegistrationIdentityEmail(
  database: Prisma.TransactionClient,
  user: { id: string; email: string },
) {
  if (user.email !== retiredAccountEmail(user.id)) return normalizeAuthEmail(user.email);
  const deletion = await database.adminAuditLog.findFirst({
    where: {
      action: 'delete_user', targetType: 'user', targetId: user.id,
      metadata: { path: ['operation'], equals: selfAccountDeletionOperation },
    },
    orderBy: { createdAt: 'desc' }, select: { metadata: true },
  });
  const email = deletion && metadataObject(deletion.metadata).email;
  if (typeof email !== 'string' || !email) throw new Error('ACCOUNT_IDENTITY_UNAVAILABLE');
  return normalizeAuthEmail(email);
}

export async function registrationAllowedForDeletion(
  database: Prisma.TransactionClient, userId: string, deletionId: string,
) {
  return Boolean(await database.adminAuditLog.findFirst({
    where: {
      action: 'update_user', targetType: 'user', targetId: userId,
      metadata: { path: ['operation'], equals: 'allow_reregistration' },
      AND: [{ metadata: { path: ['deletionId'], equals: deletionId } }],
    },
    select: { id: true },
  }));
}

export async function persistUserRegistration(
  request: Request,
  identity: AuthSessionUser,
  appleAuthorization?: AppleAuthorizationGrant,
  scope?: AuthSession['scope'],
) {
  const owner = isConfiguredAdminEmail(identity.email);
  if (process.env.SMARTSTORE_MARKETPLACE_STORE !== 'database') {
    if (process.env.NODE_ENV === 'production') throw new Error('DATABASE_USER_REGISTRATION_REQUIRED');
    if (scope === 'admin' && !owner) throw new Error('ADMIN_ACCESS_REQUIRED');
    return identity;
  }

  const user = { ...identity, email: normalizeAuthEmail(identity.email) };
  const agreement = scope === 'admin' ? null : getCommissionAgreement(request);
  const registrationData = {
    email: user.email,
    name: user.name,
    picture: user.picture,
    commissionAgreementVersion: agreement ? commissionAgreementVersion : undefined,
    commissionAgreementAccepted: agreement ? new Date(agreement.acceptedAt * 1000) : undefined,
    platformAgreementVersion: agreement ? platformAgreementVersion : undefined,
    platformAgreementAccepted: agreement ? new Date(agreement.acceptedAt * 1000) : undefined,
    termsVersion: agreement ? termsVersion : undefined,
    privacyPolicyVersion: agreement ? privacyPolicyVersion : undefined,
    listingPolicyVersion: agreement ? listingPolicyVersion : undefined,
    commissionPolicyVersion: agreement ? commissionPolicyVersion : undefined,
  };

  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.$transaction(async database => {
        const byEmail = await database.user.findUnique({ where: { email: user.email } });
        const replacement = phoneGateEnabled() ? await database.user.findFirst({
          where: { id: { startsWith: user.id + ':r:' } }, orderBy: { createdAt: 'desc' },
        }) : null;
        const byIdentity = replacement ?? (byEmail?.id === user.id ? byEmail
          : await database.user.findUnique({ where: { id: user.id } }));
        const ids = [...new Set([user.id, byEmail?.id, byIdentity?.id].filter((id): id is string => Boolean(id)))];
        // Match profile, deactivation and conversation writers: acquire the
        // evidence key before UPDATE takes a User row lock (including email).
        for (const id of [...ids].sort()) {
          await database.$executeRaw`SELECT pg_advisory_xact_lock(771204, hashtext(${'user:' + id}))`;
        }
        const history = await database.adminAuditLog.findMany({
          where: {
            targetType: 'user', action: { in: ['delete_user', 'update_user'] },
            OR: [
              { targetId: { in: ids } },
              { metadata: { path: ['email'], equals: user.email } },
            ],
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { id: true, action: true, targetId: true, metadata: true, createdAt: true },
        });

        // Self-deletion cannot cancel an administrator's decision, including
        // after permanent deletion or a switch of identity provider.
        let allowedFreshRegistration = false;
        const checkedAdminDecisions = new Set<string>();
        for (const event of history) {
          if (event.action !== 'delete_user' ||
              metadataObject(event.metadata).operation === selfAccountDeletionOperation ||
              checkedAdminDecisions.has(event.targetId)) continue;
          checkedAdminDecisions.add(event.targetId);
          const decision = metadataObject(event.metadata);
          if (decision.operation === 'admin_user_delete' && decision.mode === 'permanent') {
            if (!await registrationAllowedForDeletion(database, event.targetId, event.id)) {
              throw new Error('ACCOUNT_SOFT_DELETED');
            }
            // A new account must never inherit the permanently removed identity's sessions.
            allowedFreshRegistration = true;
            continue;
          }
          const restored = await database.adminAuditLog.findFirst({
            where: {
              action: 'update_user', targetType: 'user', targetId: event.targetId,
              createdAt: { gt: event.createdAt },
              metadata: { path: ['updates', 'accountStatus'], equals: 'active' },
            },
            select: { id: true },
          });
          if (!restored) throw new Error('ACCOUNT_SOFT_DELETED');
        }

        for (const existing of [byEmail, byIdentity]) {
          if (!existing?.deletedAt) continue;
          const selfDeleted = history.some(event => {
            const metadata = metadataObject(event.metadata);
            return event.targetId === existing.id && event.action === 'delete_user' &&
              metadata.operation === selfAccountDeletionOperation &&
              metadata.deletedAt === existing.deletedAt!.toISOString();
          });
          if (existing.closedBy === 'admin' || !selfDeleted) throw new Error('ACCOUNT_SOFT_DELETED');
        }

        // A matching email is not a provider subject. Keep an already bound Apple grant,
        // but never attach a second provider just because the address happens to match.
        if (phoneGateEnabled() && byEmail && !byEmail.deletedAt && byEmail.id !== byIdentity?.id) {
          const linked = appleAuthorization && Array.isArray(byEmail.appleAuthorizationTokens) &&
            byEmail.appleAuthorizationTokens.some(item => item && typeof item === 'object' && !Array.isArray(item) &&
              item.subject === appleAuthorization.subject && item.clientId === appleAuthorization.clientId);
          if (!linked || byIdentity) throw new Error('ACCOUNT_IDENTITY_UNAVAILABLE');
        }
        if (phoneGateEnabled() && byEmail?.deletedAt && byIdentity && !byIdentity.deletedAt) {
          throw new Error('ACCOUNT_IDENTITY_UNAVAILABLE');
        }
        const existing = byEmail ?? (byIdentity && !byIdentity.deletedAt ? byIdentity : null);
        if (scope === 'admin' && !owner &&
            (!existing || existing.deletedAt || (existing.role !== 'admin' && existing.role !== 'moderator'))) {
          throw new Error('ADMIN_ACCESS_REQUIRED');
        }
        if (existing && !existing.deletedAt) {
          const updated = await database.user.update({
            where: { id: existing.id },
            data: {
              ...registrationData,
              name: existing.name ?? user.name,
              picture: existing.picture ?? user.picture,
              ...(appleAuthorization ? { appleAuthorizationTokens: mergeAppleAuthorization(existing.id, existing.appleAuthorizationTokens, appleAuthorization) } : {}),
            },
          });
          return sessionUser(updated);
        }

        const selfDeletion = history.find(event => event.action === 'delete_user' &&
          metadataObject(event.metadata).operation === selfAccountDeletionOperation);
        if (byEmail?.deletedAt) {
          await database.user.update({
            where: { id: byEmail.id }, data: { email: retiredAccountEmail(byEmail.id) },
          });
        }

        // A fresh identity leaves retained records and old session cookies
        // attached to the deleted account, without restoring its privileges.
        const newId = selfDeletion || allowedFreshRegistration ? `${user.id}:r:${randomUUID()}` : user.id;
        const created = await database.user.create({
          data: {
            id: newId,
            role: getConfiguredRoleForEmail(user.email),
            ...registrationData,
            ...(appleAuthorization ? { appleAuthorizationTokens: mergeAppleAuthorization(newId, null, appleAuthorization) } : {}),
          },
        });
        return sessionUser(created);
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      if (attempt + 1 >= maxRegistrationAttempts || (code !== 'P2034' && code !== 'P2002')) throw error;
      // Give concurrent writers time to commit before taking a new serializable snapshot.
      await delay(30 * 2 ** attempt + randomInt(30));
    }
  }
}

function sessionUser(user: { id: string; email: string; name: string | null; picture: string | null; role: string; sessionVersion: number }) {
  return {
    id: user.id, email: user.email, name: user.name ?? undefined,
    picture: user.picture ?? undefined, role: user.role, sessionVersion: user.sessionVersion,
  };
}
