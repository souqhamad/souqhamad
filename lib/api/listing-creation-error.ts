import { phoneErrorResponse } from '@/lib/auth/phone-verification';
import { ListingCreationPolicyError } from '@/agent/marketplace/listing-limits';
import { noStoreHeaders } from '@/lib/api/no-store';

export function listingCreationErrorResponse(error: unknown) {
  if (!(error instanceof ListingCreationPolicyError)) return phoneErrorResponse(error);
  return Response.json({
    error: error.code,
    message: error.message,
    retryAt: error.retryAt,
    existingDraft: error.existingDraft,
  }, { status: 409, headers: noStoreHeaders });
}
