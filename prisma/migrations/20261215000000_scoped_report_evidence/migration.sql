BEGIN;

-- Existing snapshots and their hashes remain untouched. A report always keeps its
-- own workflow and deadline. Only the first capture of a listing version owns media.
CREATE UNIQUE INDEX "EvidenceCase_listing_version_owner"
  ON "EvidenceCase" ("listingId", (snapshot->>'versionHash'))
  WHERE "sourceType"='Report' AND status IN ('open','closed')
    AND snapshot ? 'versionHash' AND NOT (snapshot ? 'sharedCaseId');
CREATE INDEX "EvidenceCase_shared_owner" ON "EvidenceCase" ((snapshot->>'sharedCaseId'))
  WHERE "sourceType"='Report' AND status <> 'disposed';

CREATE FUNCTION evidence_shared_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IN ('disposing','disposed') AND OLD.status IS DISTINCT FROM NEW.status
    AND EXISTS (SELECT 1 FROM "EvidenceCase" WHERE "sourceType"='Report'
                AND status <> 'disposed' AND snapshot->>'sharedCaseId'=OLD.id)
    THEN RAISE EXCEPTION 'evidence_protected' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER evidence_shared_guard BEFORE UPDATE OF status ON "EvidenceCase"
  FOR EACH ROW EXECUTE FUNCTION evidence_shared_guard();

-- An insert captures the precise published material. New uploads and new
-- messages must never silently extend the scope of a previous report.
DROP TRIGGER evidence_insert ON "ListingImage";
DROP TRIGGER evidence_images_updated ON "ListingImage";
DROP TRIGGER evidence_insert ON "ConversationMessage";
DROP FUNCTION evidence_record_insert();
DROP TRIGGER evidence_initial_video ON "EvidenceCase";
DROP TRIGGER evidence_new_video ON "ListingVideo";
DROP FUNCTION evidence_capture_video();
DROP FUNCTION evidence_enqueue_images(text,text);

CREATE OR REPLACE FUNCTION evidence_open_case() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  lid text; cid text := TG_TABLE_NAME || ':' || NEW.id; convs text[] := '{}';
  participants text[]; doc jsonb; people jsonb; content jsonb; version_key text;
  master text; media text[]; video uuid; source text; digest text; state text := 'complete';
BEGIN
  IF TG_TABLE_NAME = 'Report' THEN
    lid := NEW."listingId";
    SELECT ARRAY["sellerId"] INTO participants FROM "Listing" WHERE id=lid;
  ELSE
    SELECT "listingId" INTO lid FROM "Conversation" WHERE id=NEW."conversationId";
    IF NEW."conversationId" IS NOT NULL THEN convs := ARRAY[NEW."conversationId"]; END IF;
    participants := ARRAY[NEW."reporterId",NEW."targetUserId"];
  END IF;

  SELECT jsonb_agg(jsonb_build_object(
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
    ) ORDER BY array_position(participants, u.id)) INTO people FROM "User" u
    CROSS JOIN LATERAL (SELECT NULLIF(current_setting('souqhamad.evidence_phones', true), '')::jsonb -> u.id AS entry) proof
    WHERE u.id = ANY(participants);
  doc := jsonb_build_object('capturedAt',CURRENT_TIMESTAMP,
    'report', jsonb_strip_nulls(jsonb_build_object('id',NEW.id,'reason',NEW.reason,
      'details',NEW.details,'createdAt',NEW."createdAt" AT TIME ZONE 'UTC','status',NEW.status)));

  IF TG_TABLE_NAME = 'Report' THEN
    -- One original per image. No derivatives, counters, search text, technical
    -- review data, other customers, conversation history or financial records.
    SELECT COALESCE(array_agg(COALESCE(NULLIF("originalUrl",''),NULLIF("displayUrl",''),NULLIF("thumbnailUrl",''))
      ORDER BY "isPrimary" DESC,"createdAt",id),ARRAY[]::text[]) INTO media
      FROM "ListingImage" WHERE "listingId"=lid;
    SELECT "publicKey" INTO video FROM "ListingVideo"
      WHERE "listingId"=lid AND status='approved' ORDER BY id LIMIT 1;
    SELECT jsonb_build_object('participants',people, 'listing',
      jsonb_strip_nulls(jsonb_build_object('id',id,'sellerId',"sellerId",'title',title,
        'description',description,'price',price,'priceMode',"priceMode",'city',city,
        'condition',condition,'category',category,'attributes',attributes,'status',status,
        'createdAt',"createdAt" AT TIME ZONE 'UTC','firstPublishedAt',"firstPublishedAt" AT TIME ZONE 'UTC')),
      'images',to_jsonb(media),'video',video) INTO content FROM "Listing" WHERE id=lid;
    version_key := encode(sha256(convert_to(content::text,'UTF8')),'hex');
    SELECT id,"captureStatus" INTO master,state FROM "EvidenceCase"
      WHERE "listingId"=lid AND "sourceType"='Report' AND status IN ('open','closed')
        AND snapshot ? 'versionHash' AND snapshot->>'versionHash'=version_key
        AND NOT (snapshot ? 'sharedCaseId') FOR UPDATE;
    doc := doc || jsonb_build_object('versionHash',version_key) ||
      CASE WHEN master IS NULL THEN content ELSE jsonb_build_object('sharedCaseId',master) END;
    IF master IS NULL THEN
      state := CASE WHEN cardinality(media)>0 OR video IS NOT NULL THEN 'pending' ELSE 'complete' END;
    END IF;
  ELSE
    doc := doc || jsonb_build_object('participants', people);
    IF NEW."conversationId" IS NOT NULL THEN
      doc := doc || jsonb_build_object('listingId',lid,'messages',COALESCE((
        SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
          'senderId',"senderId",'createdAt',"createdAt" AT TIME ZONE 'UTC','type',type,
          'body',CASE WHEN type='text' THEN body END,
          'phoneNumber',CASE WHEN type='contact_share' THEN metadata->>'phoneNumber' END
        )) ORDER BY "createdAt",id) FROM "ConversationMessage"
        WHERE "conversationId"=NEW."conversationId" AND status='sent'
          AND type IN ('text','contact_share') AND "senderId"=ANY(participants)
      ),'[]'::jsonb));
    END IF;
  END IF;

  BEGIN
    INSERT INTO "EvidenceCase" (id,"sourceType","sourceId","listingId","participantIds","conversationIds",
      snapshot,"snapshotHash","captureStatus",status,"closedAt","retainUntil")
    VALUES (cid,TG_TABLE_NAME,NEW.id,lid,participants,convs,doc,encode(sha256(convert_to(doc::text,'UTF8')),'hex'),state,
      CASE WHEN NEW.status::text='open' THEN 'open' ELSE 'closed' END,
      CASE WHEN NEW.status::text<>'open' THEN CURRENT_TIMESTAMP END,
      CASE WHEN NEW.status::text<>'open' THEN CURRENT_TIMESTAMP + INTERVAL '720 hours' END);
  EXCEPTION WHEN unique_violation THEN
    -- A serializable reporter may have taken its snapshot before the
    -- preceding owner committed. Retry the entire report with a fresh view.
    RAISE EXCEPTION 'concurrent_evidence_capture' USING ERRCODE='40001';
  END;
  IF TG_TABLE_NAME='Report' AND master IS NULL THEN
    FOREACH source IN ARRAY media LOOP
      IF source IS NULL THEN RAISE EXCEPTION 'evidence_source_missing'; END IF;
      digest := encode(sha256(convert_to(source,'UTF8')),'hex');
      INSERT INTO "EvidenceAsset" (id,"caseId","sourceUrl","sourceHash","objectKey")
        VALUES (encode(sha256(convert_to(cid || source,'UTF8')),'hex'),cid,source,digest,'cases/' || cid || '/' || digest)
        ON CONFLICT ("caseId","sourceHash") DO NOTHING;
    END LOOP;
    IF video IS NOT NULL THEN PERFORM evidence_enqueue_video(cid,video); END IF;
  END IF;
  INSERT INTO "EvidenceEvent" (id,"caseId",action,payload)
    VALUES (md5(random()::text || clock_timestamp()::text),cid,'case.opened','{}'::jsonb);
  RETURN NEW;
END $$;

-- Preserve every existing source deletion, pending-copy and retention guard.
-- Record status transitions only, never full before/after user records or
-- post-report customer activity. Other administrative actions have their own audit.
DO $migration$
DECLARE
  definition text := pg_get_functiondef('evidence_record_change()'::regprocedure);
  first_pos int := position('INSERT INTO "EvidenceEvent"' in definition);
  last_pos int := position($find$IF TG_TABLE_NAME IN ('Report','UserReport') AND TG_OP = 'UPDATE' THEN$find$ in definition);
BEGIN
  IF first_pos=0 OR last_pos<=first_pos THEN RAISE EXCEPTION 'Unexpected evidence change function'; END IF;
  EXECUTE left(definition,first_pos-1) || $change$
    IF TG_TABLE_NAME IN ('Report','UserReport') AND TG_OP='UPDATE' THEN
      IF OLD.status IS DISTINCT FROM NEW.status THEN
        INSERT INTO "EvidenceEvent" (id,"caseId",action,payload)
        VALUES (md5(random()::text || clock_timestamp()::text),c.id,TG_TABLE_NAME || '.update',
          jsonb_build_object('from',OLD.status,'to',NEW.status));
      END IF;
    END IF;
    $change$ || substr(definition,last_pos);
END $migration$;
COMMIT;
