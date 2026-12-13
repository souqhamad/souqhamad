BEGIN;

-- Change only the new-snapshot projection. Preserve every existing snapshot,
-- hash, trigger, lock and retention deadline, including legacy backfills.
DO $migration$
DECLARE
  definition text := pg_get_functiondef('evidence_open_case()'::regprocedure);
  original text := $old$jsonb_agg(jsonb_build_object('id',id,'name',name,'email',email,'phoneNumber',"phoneNumber")) FROM "User" WHERE id = ANY(participants)$old$;
  replacement text := $new$jsonb_agg(jsonb_build_object(
      'id', u.id, 'name', u.name, 'email', u.email, 'phoneNumber', u."phoneNumber",
      'accountCreatedAt', u."createdAt" AT TIME ZONE 'UTC',
      'accountStatus', CASE WHEN u."deletedAt" IS NULL THEN 'active'
                            WHEN u."closedBy" = 'admin' THEN 'disabled'
                            WHEN u."closedBy" = 'self' THEN 'self' ELSE 'unknown' END,
      'phoneVerifiedAt', u."phoneVerifiedAt" AT TIME ZONE 'UTC',
      -- Only the application can validate the keyed digest. A direct import,
      -- unavailable key or concurrent row change must never imply verification.
      'phoneVerified', CASE
        WHEN u."deletedAt" IS NOT NULL OR u."phoneVerifiedAt" IS NULL OR
             u."phoneNumber" IS NULL OR u."verifiedPhoneHash" IS NULL THEN false
        WHEN proof.entry->>'version' = u.xmin::text THEN (proof.entry->>'verified')::boolean
        ELSE NULL END
    ) ORDER BY array_position(participants, u.id)) FROM "User" u
    CROSS JOIN LATERAL (SELECT NULLIF(current_setting('souqhamad.evidence_phones', true), '')::jsonb -> u.id AS entry) proof
    WHERE u.id = ANY(participants)$new$;
BEGIN
  IF array_length(string_to_array(definition, original), 1) <> 2 THEN
    RAISE EXCEPTION 'Unexpected evidence participants projection';
  END IF;
  EXECUTE replace(definition, original, replacement);

  -- User changes are recorded separately from the capture above.
  definition := pg_get_functiondef('evidence_redact_credentials(jsonb)'::regprocedure);
  original := 'field.key <> ''appleAuthorizationTokens''';
  IF array_length(string_to_array(definition, original), 1) <> 2 THEN
    RAISE EXCEPTION 'Unexpected evidence credential filter';
  END IF;
  EXECUTE replace(definition, original,
    'field.key NOT IN (''appleAuthorizationTokens'', ''verifiedPhoneHash'')');
END $migration$;

COMMIT;
