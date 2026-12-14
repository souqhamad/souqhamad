// Only local, bounded JSON error responses. Never log request URLs, identifiers,
// headers, messages, draft details or provider-generated descriptions.
type Operation = 'listing_submit' | 'publication_check' | 'creation_check' | 'listing_delete'
  | 'report_delete' | 'conversation_report_delete' | 'phone_verification' | 'realtime_stream';

const reasons = new Set([
  'listing_draft_limit_reached', 'listing_publication_cooldown', 'seller_listing_limit_reached',
  'phone_verification_required', 'idempotency_in_progress', 'listing_changed',
  'listing_must_be_deleted_first', 'retention_active', 'evidence_protected', 'report_must_be_closed',
  'invalid_phone', 'invalid_code', 'change_wait', 'in_progress', 'reauthenticate',
  'rate_limited', 'realtime_capacity_exceeded', 'admin_required', 'owner_required',
]);

export async function observeRejection(operation: Operation, response: Response) {
  if (![403, 409, 412, 429].includes(response.status)) return response;
  let reason = 'unclassified';
  try {
    const code: unknown = (await response.clone().json())?.error;
    if (typeof code === 'string' && reasons.has(code)) reason = code;
  } catch { /* Diagnostics must not consume or replace the original response. */ }
  console.info(`[operation_rejected] operation=${operation} status=${response.status} reason=${reason}`);
  return response;
}
