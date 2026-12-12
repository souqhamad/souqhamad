-- Change both paths that start an evidence retention period (creation in a
-- closed state and subsequent closure). Preserve the installed redaction,
-- locking, and extension logic. No existing records or deadlines are updated.
DO $migration$
DECLARE
  fn regprocedure;
  definition text;
  previous constant text := 'CURRENT_TIMESTAMP + INTERVAL ''180 days''';
  replacement constant text := 'CURRENT_TIMESTAMP + INTERVAL ''720 hours''';
BEGIN
  FOREACH fn IN ARRAY ARRAY['evidence_open_case()'::regprocedure, 'evidence_record_change()'::regprocedure] LOOP
    definition := pg_get_functiondef(fn);
    IF array_length(string_to_array(definition, previous), 1) <>
       (CASE WHEN fn = 'evidence_open_case()'::regprocedure THEN 2 ELSE 3 END) THEN
      RAISE EXCEPTION 'Unexpected evidence retention definition in %', fn;
    END IF;
    EXECUTE replace(definition, previous, replacement);
  END LOOP;
END $migration$;
