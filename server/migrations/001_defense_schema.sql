-- Additive migration for the SnapKYC fraud-defense co-pilot layer.
-- Safe to run multiple times (CREATE TABLE IF NOT EXISTS / ADD COLUMN IF NOT EXISTS).
-- Does NOT alter existing RLS or columns required by the core KYC flow on `sessions`.

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS defense_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS join_nonce TEXT,
  ADD COLUMN IF NOT EXISTS join_nonce_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS join_nonce_used_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_client_seq INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS defense_events (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  detector TEXT NOT NULL,
  layer TEXT NOT NULL,
  mode TEXT NOT NULL,
  version TEXT NOT NULL,
  score DOUBLE PRECISION NOT NULL,
  passed BOOLEAN NOT NULL,
  severity TEXT,
  reason_code TEXT NOT NULL,
  message TEXT NOT NULL,
  suggested_action TEXT,
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  timestamp_ms INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_defense_events_session
  ON defense_events(session_id, created_at);

CREATE TABLE IF NOT EXISTS alerts (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  severity TEXT NOT NULL,
  layer TEXT NOT NULL,
  detector TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  message TEXT NOT NULL,
  confidence DOUBLE PRECISION NOT NULL,
  suggested_action TEXT,
  evidence_thumbnail_key TEXT,
  t_offset_ms INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_alerts_session
  ON alerts(session_id, created_at);

CREATE TABLE IF NOT EXISTS officer_actions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  alert_id TEXT NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
  officer_id TEXT NOT NULL,
  action TEXT NOT NULL,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_officer_actions_session
  ON officer_actions(session_id, created_at);

CREATE TABLE IF NOT EXISTS challenges (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  payload JSONB NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  response JSONB,
  result JSONB,
  latency_ms INTEGER,
  used BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE INDEX IF NOT EXISTS idx_challenges_session
  ON challenges(session_id, issued_at);

CREATE TABLE IF NOT EXISTS defense_reports (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  report_json JSONB NOT NULL,
  pdf_key TEXT,
  sha256_hash TEXT NOT NULL,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Row-Level Security on defense tables only.
-- Backend writes using the service-role key / direct Postgres pool (bypasses RLS).
-- Direct reads are restricted strictly to authenticated staff officers (agent/reviewer).
ALTER TABLE defense_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE officer_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE defense_reports ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['defense_events', 'alerts', 'officer_actions', 'challenges', 'defense_reports']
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
