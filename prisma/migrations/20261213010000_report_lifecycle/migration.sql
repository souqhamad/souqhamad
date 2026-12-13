BEGIN;

-- Retain the original snapshot and the existing deletion/asset guards. Stop
-- appending customer activity after closure, including read receipts.
DO $migration$
DECLARE
  definition text;
  anchor text := 'INSERT INTO "EvidenceEvent"';
BEGIN
  definition := pg_get_functiondef('evidence_record_change()'::regprocedure);
  IF array_length(string_to_array(definition, anchor), 1) <> 2 THEN
    RAISE EXCEPTION 'Unexpected evidence change function';
  END IF;
  definition := replace(definition, 'IF c.status = ''disposing'' THEN', $skip$
    IF TG_TABLE_NAME = 'ConversationMessage' AND rowdata->>'type' = 'conversation_hidden' THEN CONTINUE; END IF;
    IF c.status = 'disposing' THEN$skip$);
  EXECUTE replace(definition, anchor, $guard$
    IF TG_TABLE_NAME NOT IN ('Report','UserReport') AND
       c.status <> 'open' THEN
      CONTINUE;
    END IF;
    INSERT INTO "EvidenceEvent"$guard$);
  definition := pg_get_functiondef('evidence_record_insert()'::regprocedure);
  anchor := 'status NOT IN (''disposed'',''disposing'')';
  IF position(anchor in definition) = 0 THEN RAISE EXCEPTION 'Unexpected evidence insert function'; END IF;
  EXECUTE replace(definition, anchor, $guard$status = 'open' AND
    (TG_TABLE_NAME <> 'ConversationMessage' OR to_jsonb(NEW)->>'type' <> 'conversation_hidden')$guard$);
END $migration$;

-- A genuine new delivery clears both hide markers atomically. Updating a
-- receipt, replaying an existing message or hiding a thread cannot revive it.
CREATE FUNCTION conversation_restore_on_message() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM "ConversationMessage" WHERE "conversationId" = NEW."conversationId"
    AND type = 'conversation_hidden';
  RETURN NEW;
END $$;
CREATE TRIGGER conversation_restore AFTER INSERT ON "ConversationMessage"
  FOR EACH ROW WHEN (NEW.status = 'sent' AND NEW.type IN ('text','contact_share'))
  EXECUTE FUNCTION conversation_restore_on_message();
CREATE INDEX "ConversationMessage_hidden_cleanup" ON "ConversationMessage" ("conversationId", "createdAt")
  WHERE type = 'conversation_hidden';

-- Record only approved videos, using a storage key derived from a database
-- UUID. Never archive an intake URL, a presigned URL or a customer URL.
CREATE FUNCTION evidence_enqueue_video(cid text, video_key uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  src text := 'listing-videos/v1/' || video_key::text || '.mp4';
  digest text := encode(sha256(convert_to(src, 'UTF8')), 'hex');
BEGIN
  INSERT INTO "EvidenceAsset" (id, "caseId", "sourceUrl", "sourceHash", "objectKey", "mediaType")
    VALUES (encode(sha256(convert_to(cid || src, 'UTF8')), 'hex'), cid, src, digest, 'cases/' || cid || '/' || digest, 'video/mp4')
    ON CONFLICT ("caseId", "sourceHash") DO NOTHING;
  IF FOUND THEN UPDATE "EvidenceCase" SET "captureStatus"='pending' WHERE id=cid; END IF;
END $$;
CREATE FUNCTION evidence_capture_video() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c record;
BEGIN
  IF TG_TABLE_NAME = 'EvidenceCase' THEN
    FOR c IN SELECT "publicKey" FROM "ListingVideo" WHERE "listingId"=NEW."listingId" AND status='approved' LOOP
      PERFORM evidence_enqueue_video(NEW.id, c."publicKey");
    END LOOP;
  ELSE
    FOR c IN SELECT id FROM "EvidenceCase" WHERE "listingId"=NEW."listingId" AND status='open' ORDER BY id FOR UPDATE LOOP
      PERFORM evidence_enqueue_video(c.id, NEW."publicKey");
    END LOOP;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER evidence_initial_video AFTER INSERT ON "EvidenceCase" FOR EACH ROW
  WHEN (NEW."listingId" IS NOT NULL AND NEW.status='open') EXECUTE FUNCTION evidence_capture_video();
CREATE TRIGGER evidence_00_lock BEFORE INSERT OR UPDATE OF status ON "ListingVideo"
  FOR EACH ROW EXECUTE FUNCTION evidence_write_lock();
CREATE TRIGGER evidence_new_video AFTER INSERT OR UPDATE OF status ON "ListingVideo"
  FOR EACH ROW WHEN (NEW.status='approved') EXECUTE FUNCTION evidence_capture_video();

-- Backfill only videos still available on open cases. Their asset creation
-- timestamp records the actual capture date, not the original report date.
SELECT evidence_enqueue_video(e.id, v."publicKey") FROM "EvidenceCase" e
  JOIN "ListingVideo" v ON v."listingId" = e."listingId"
  WHERE e.status = 'open' AND v.status = 'approved';

COMMIT;
