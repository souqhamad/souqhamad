-- Terminal status transitions, not unrelated edits, start the 30-day window.
-- Pre-existing rows use their last known update as a conservative fallback.
ALTER TABLE "Listing" ADD COLUMN "conversationEndedAt" TIMESTAMP(3);

CREATE FUNCTION set_conversation_end_time() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status NOT IN ('sold', 'rejected', 'deleted') THEN
    NEW."conversationEndedAt" := NULL;
  ELSIF TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status THEN
    NEW."conversationEndedAt" := clock_timestamp() AT TIME ZONE 'UTC';
  ELSE
    NEW."conversationEndedAt" := COALESCE(OLD."conversationEndedAt", OLD."updatedAt");
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER listing_conversation_end_time BEFORE INSERT OR UPDATE ON "Listing"
FOR EACH ROW EXECUTE FUNCTION set_conversation_end_time();

CREATE INDEX "Listing_conversation_end_clock" ON "Listing"
  (COALESCE("conversationEndedAt", "updatedAt"), id)
  WHERE status IN ('sold', 'rejected', 'deleted');
