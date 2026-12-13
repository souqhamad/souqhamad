import type { Prisma } from '@prisma/client';

export function isEvidenceCredential(key: string) {
  return key === 'appleAuthorizationTokens' || key === 'verifiedPhoneHash' || key === 'sealedPhone';
}

/** Credentials are operational account state, never part of an evidence response. */
export function redactEvidenceCredentials(value: Prisma.JsonValue): Prisma.JsonValue {
  if (Array.isArray(value)) return value.map(redactEvidenceCredentials);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).flatMap(([key, child]) =>
      !isEvidenceCredential(key) && child !== undefined
        ? [[key, redactEvidenceCredentials(child)]] : []));
  }
  return value;
}
