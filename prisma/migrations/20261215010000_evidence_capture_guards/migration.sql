BEGIN;
-- Keep the legacy reconstruction label if the existing backfill mechanism is
-- invoked. Ordinary customer reports are never marked as reconstructed.
DO $migration$
DECLARE
  definition text := pg_get_functiondef('evidence_open_case()'::regprocedure);
  anchor text := $match$cid,'case.opened','{}'::jsonb$match$;
BEGIN
  IF position(anchor in definition)=0 THEN RAISE EXCEPTION 'Unexpected capture function'; END IF;
  EXECUTE replace(definition,anchor,$label$cid,'case.opened',jsonb_build_object('legacy',TG_ARGV[0]='legacy')$label$);
END $migration$;

-- Unrelated activity cannot change an existing snapshot. Skip scanning every
-- linked case (including large chat snapshots) on receipt/counter updates.
DO $migration$
DECLARE
  definition text := pg_get_functiondef('evidence_record_change()'::regprocedure);
  anchor text := 'rowdata := CASE';
BEGIN
  IF position(anchor in definition)=0 THEN RAISE EXCEPTION 'Unexpected evidence guard'; END IF;
  EXECUTE replace(definition,anchor,$guard$
    IF TG_OP='UPDATE' AND TG_TABLE_NAME NOT IN ('Report','UserReport','ListingImage') THEN RETURN NEW; END IF;
    rowdata := CASE$guard$);
END $migration$;
COMMIT;
