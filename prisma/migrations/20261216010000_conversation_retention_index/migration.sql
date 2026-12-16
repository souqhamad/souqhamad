-- Support the bounded hourly sweep for old conversations that never received
-- a successful message. Keep the retention predicate on the indexed creation time.
CREATE INDEX "Conversation_createdAt_id_idx" ON "Conversation"("createdAt", id);
