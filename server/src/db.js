// Database access. Uses real Postgres when DATABASE_URL is set,
// otherwise an in-memory Postgres (pg-mem) so the app runs locally with zero setup.
import pg from 'pg';
import { config } from './config.js';

let pool;

export function parsePgConfig(raw) {
  if (!raw) return null;
  let s = String(raw).trim().replace(/^["']|["']$/g, '');
  if (s.startsWith('psql ')) s = s.replace(/^psql\s+["']?/, '').replace(/["']?$/, '');
  if (s.startsWith('DATABASE_URL=')) s = s.replace(/^DATABASE_URL=/, '').trim();
  s = s.replace(/^[a-z0-9_+-]+:\/\//i, '');

  const atIdx = s.lastIndexOf('@');
  if (atIdx === -1) {
    return { host: s, database: 'postgres', port: 5432 };
  }

  const userPass = s.slice(0, atIdx);
  const hostPortDb = s.slice(atIdx + 1);

  const colonIdx = userPass.indexOf(':');
  const user = colonIdx !== -1 ? userPass.slice(0, colonIdx) : userPass;
  let password = colonIdx !== -1 ? userPass.slice(colonIdx + 1) : '';
  if (password.startsWith('[') && password.endsWith(']')) {
    password = password.slice(1, -1);
  }

  const slashIdx = hostPortDb.indexOf('/');
  const hostPort = slashIdx !== -1 ? hostPortDb.slice(0, slashIdx) : hostPortDb;
  let database = slashIdx !== -1 ? hostPortDb.slice(slashIdx + 1) : 'postgres';
  if (database.includes('?')) database = database.slice(0, database.indexOf('?'));

  const [host, portStr] = hostPort.split(':');
  const port = portStr ? parseInt(portStr, 10) : 5432;

  let finalUser = user;
  let finalPassword = password;
  try { finalUser = decodeURIComponent(user); } catch {}
  try { finalPassword = decodeURIComponent(password); } catch {}

  return {
    user: finalUser,
    password: finalPassword,
    host,
    port,
    database: database || 'postgres',
  };
}

export function normalizeDatabaseUrl(url) {
  const c = parsePgConfig(url);
  if (!c || !c.user) return url;
  return `postgresql://${c.user}:${encodeURIComponent(c.password)}@${c.host}:${c.port}/${c.database}`;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    customer_secret_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    consent_text TEXT,
    consent_at TIMESTAMPTZ,
    lat DOUBLE PRECISION,
    lng DOUBLE PRECISION,
    location_accuracy DOUBLE PRECISION,
    location_at TIMESTAMPTZ,
    in_india BOOLEAN,
    snapkyc_ref TEXT,
    kyc_name TEXT,
    kyc_dob TEXT,
    kyc_photo TEXT,
    id_last4 TEXT,
    agent_id TEXT,
    questions JSONB,
    snapshot_key TEXT,
    recording_key TEXT,
    recording_type TEXT,
    agent_decision TEXT,
    agent_note TEXT,
    agent_decided_at TIMESTAMPTZ,
    reviewer_id TEXT,
    reviewer_decision TEXT,
    reviewer_reason TEXT,
    reviewed_at TIMESTAMPTZ,
    token TEXT,
    token_jti TEXT,
    token_expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    actor_type TEXT NOT NULL,
    actor_id TEXT,
    action TEXT NOT NULL,
    detail JSONB,
    created_at TIMESTAMPTZ NOT NULL
  )`,
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS location_place TEXT`,
];

export async function initDb() {
  if (config.databaseUrl) {
    const pgConfig = parsePgConfig(config.databaseUrl);
    const isLocal = /localhost|127\.0\.0\.1/.test(pgConfig.host || '');
    pool = new pg.Pool({
      ...pgConfig,
      ssl: isLocal ? false : { rejectUnauthorized: false },
      max: 5,
    });
    console.log(`[db] connecting to Postgres at ${pgConfig.host}:${pgConfig.port}/${pgConfig.database} as ${pgConfig.user}`);
    for (const statement of SCHEMA) await pool.query(statement);
  } else {
    const { newDb } = await import('pg-mem');
    const mem = newDb();
    const { Pool } = mem.adapters.createPg();
    pool = new Pool();
    console.log('[db] DATABASE_URL not set, using in-memory database (data resets on restart)');
    for (const statement of SCHEMA) await pool.query(statement);
    for (const statement of MEM_DEFENSE_SCHEMA) await pool.query(statement);
  }
}

// Local in-memory defense tables for tests & zero-setup dev.
// Production Supabase Postgres uses server/migrations/001_defense_schema.sql (run explicitly).
const MEM_DEFENSE_SCHEMA = [
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS defense_enabled BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS join_nonce TEXT`,
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS join_nonce_expires_at TIMESTAMPTZ`,
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS join_nonce_used_at TIMESTAMPTZ`,
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_client_seq INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS id_document_key TEXT`,
  `CREATE TABLE IF NOT EXISTS document_checks (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    doc_type TEXT NOT NULL,
    document_key TEXT,
    ocr_fields JSONB NOT NULL DEFAULT '{}'::jsonb,
    checks JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS face_embeddings (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    embedding JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS fraud_watchlist (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    id_hash TEXT,
    embedding JSONB,
    reason TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS defense_events (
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
  )`,
  `CREATE TABLE IF NOT EXISTS alerts (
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
  )`,
  `CREATE TABLE IF NOT EXISTS officer_actions (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    alert_id TEXT NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
    officer_id TEXT NOT NULL,
    action TEXT NOT NULL,
    reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS challenges (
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
  )`,
  `CREATE TABLE IF NOT EXISTS defense_reports (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    report_json JSONB NOT NULL,
    pdf_key TEXT,
    sha256_hash TEXT NOT NULL,
    generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
];

export function query(text, params = []) {
  return pool.query(text, params);
}

export async function getSession(id) {
  const { rows } = await query('SELECT * FROM sessions WHERE id = $1', [id]);
  return rows[0] || null;
}
