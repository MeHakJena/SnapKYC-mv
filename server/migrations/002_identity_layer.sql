-- Additive migration for Phase 3 (Identity Layer: document capture/OCR, face embeddings, fraud watchlist).
-- Safe to run multiple times; does NOT alter existing RLS on `sessions`.

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS id_document_key TEXT;

CREATE TABLE IF NOT EXISTS document_checks (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  doc_type TEXT NOT NULL,
  document_key TEXT,
  ocr_fields JSONB NOT NULL DEFAULT '{}'::jsonb,
  checks JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_document_checks_session
  ON document_checks(session_id, created_at);

CREATE TABLE IF NOT EXISTS face_embeddings (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  source TEXT NOT NULL, -- 'live' | 'id_document'
  embedding JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_face_embeddings_session
  ON face_embeddings(session_id, created_at);

CREATE TABLE IF NOT EXISTS fraud_watchlist (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  id_hash TEXT,
  embedding JSONB,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE document_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE face_embeddings ENABLE ROW LEVEL SECURITY;
ALTER TABLE fraud_watchlist ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['document_checks', 'face_embeddings', 'fraud_watchlist']
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = tbl AND policyname = 'officers_read_only'
    ) THEN
      EXECUTE format(
        'CREATE POLICY officers_read_only ON %I FOR SELECT TO authenticated USING (
          COALESCE(auth.jwt()->''app_metadata''->>''role'', '''') IN (''agent'', ''reviewer'')
          OR (auth.jwt()->''roles'')::jsonb ?| array[''agent'', ''reviewer'']
        )',
        tbl
      );
    END IF;
  END LOOP;
END $$;
