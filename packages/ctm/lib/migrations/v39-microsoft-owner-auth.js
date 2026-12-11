'use strict';

const OWNER_AUTH_SCHEMA = `
CREATE TABLE IF NOT EXISTS ctm_owner_binding (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  generation INTEGER NOT NULL CHECK (generation >= 0),
  config_generation INTEGER NOT NULL CHECK (config_generation >= 0),
  config_fingerprint TEXT NOT NULL CHECK (length(config_fingerprint) > 0),
  issuer TEXT NOT NULL CHECK (length(issuer) > 0),
  tenant_id TEXT NOT NULL CHECK (length(tenant_id) > 0),
  client_id TEXT NOT NULL CHECK (length(client_id) > 0),
  instance_id TEXT NOT NULL CHECK (length(instance_id) > 0),
  origin TEXT NOT NULL CHECK (length(origin) > 0),
  session_absolute_ms INTEGER NOT NULL CHECK (session_absolute_ms > 0),
  session_idle_ms INTEGER NOT NULL CHECK (session_idle_ms > 0 AND session_idle_ms <= session_absolute_ms),
  subject TEXT,
  bound_at INTEGER,
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  CHECK ((active = 0 AND subject IS NULL AND bound_at IS NULL)
      OR (active = 1 AND subject IS NOT NULL AND length(subject) > 0 AND bound_at IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS ctm_owner_enrollments (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  issuer TEXT NOT NULL CHECK (length(issuer) > 0),
  tenant_id TEXT NOT NULL CHECK (length(tenant_id) > 0),
  client_id TEXT NOT NULL CHECK (length(client_id) > 0),
  instance_id TEXT NOT NULL CHECK (length(instance_id) > 0),
  origin TEXT NOT NULL CHECK (length(origin) > 0),
  config_generation INTEGER NOT NULL CHECK (config_generation >= 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  consumed_at INTEGER CHECK (consumed_at IS NULL OR consumed_at >= created_at)
);

CREATE TABLE IF NOT EXISTS ctm_owner_oidc_transactions (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  state_hash TEXT NOT NULL UNIQUE CHECK (length(state_hash) = 64),
  browser_cookie_hash TEXT NOT NULL CHECK (length(browser_cookie_hash) = 64),
  nonce TEXT,
  code_verifier TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'consumed', 'failed')),
  issuer TEXT NOT NULL CHECK (length(issuer) > 0),
  tenant_id TEXT NOT NULL CHECK (length(tenant_id) > 0),
  client_id TEXT NOT NULL CHECK (length(client_id) > 0),
  instance_id TEXT NOT NULL CHECK (length(instance_id) > 0),
  origin TEXT NOT NULL CHECK (length(origin) > 0),
  config_generation INTEGER NOT NULL CHECK (config_generation >= 0),
  return_path TEXT NOT NULL CHECK (return_path IN ('/', '/setup.html')),
  surface TEXT NOT NULL CHECK (length(surface) BETWEEN 1 AND 32),
  enrollment_id TEXT,
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  CHECK ((status IN ('pending', 'processing') AND nonce IS NOT NULL AND code_verifier IS NOT NULL)
      OR (status IN ('consumed', 'failed') AND nonce IS NULL AND code_verifier IS NULL))
);

CREATE TABLE IF NOT EXISTS ctm_owner_candidates (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  enrollment_id TEXT NOT NULL CHECK (length(enrollment_id) BETWEEN 1 AND 128),
  issuer TEXT NOT NULL CHECK (length(issuer) > 0),
  subject TEXT NOT NULL CHECK (length(subject) > 0),
  tenant_id TEXT NOT NULL CHECK (length(tenant_id) > 0),
  client_id TEXT NOT NULL CHECK (length(client_id) > 0),
  display_label TEXT NOT NULL CHECK (length(display_label) > 0),
  verified_at INTEGER NOT NULL CHECK (verified_at >= 0),
  expires_at INTEGER NOT NULL CHECK (expires_at > verified_at),
  consumed_at INTEGER CHECK (consumed_at IS NULL OR consumed_at >= verified_at)
);

CREATE TABLE IF NOT EXISTS ctm_owner_sessions (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  owner_generation INTEGER NOT NULL CHECK (owner_generation >= 0),
  instance_id TEXT NOT NULL CHECK (length(instance_id) > 0),
  origin TEXT NOT NULL CHECK (length(origin) > 0),
  client_id TEXT NOT NULL CHECK (length(client_id) > 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  last_activity_at INTEGER NOT NULL CHECK (last_activity_at >= created_at),
  idle_expires_at INTEGER NOT NULL CHECK (idle_expires_at > created_at),
  absolute_expires_at INTEGER NOT NULL CHECK (absolute_expires_at >= idle_expires_at),
  revoked_at INTEGER CHECK (revoked_at IS NULL OR revoked_at >= created_at),
  csrf_token TEXT NOT NULL CHECK (length(csrf_token) > 0),
  display_label TEXT NOT NULL CHECK (length(display_label) > 0)
);

CREATE INDEX IF NOT EXISTS idx_ctm_owner_enrollments_expiry
  ON ctm_owner_enrollments(expires_at, consumed_at);
CREATE INDEX IF NOT EXISTS idx_ctm_owner_oidc_transactions_expiry
  ON ctm_owner_oidc_transactions(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_ctm_owner_oidc_transactions_cookie
  ON ctm_owner_oidc_transactions(browser_cookie_hash);
CREATE INDEX IF NOT EXISTS idx_ctm_owner_candidates_enrollment
  ON ctm_owner_candidates(enrollment_id, consumed_at, expires_at);
CREATE INDEX IF NOT EXISTS idx_ctm_owner_candidates_expiry
  ON ctm_owner_candidates(expires_at, consumed_at);
CREATE INDEX IF NOT EXISTS idx_ctm_owner_sessions_revocation
  ON ctm_owner_sessions(revoked_at, idle_expires_at, absolute_expires_at);
CREATE INDEX IF NOT EXISTS idx_ctm_owner_sessions_generation
  ON ctm_owner_sessions(owner_generation, revoked_at);
`;

function migrateToV39({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function' || typeof setSchemaVersion !== 'function') {
    throw new TypeError('migration dependencies are required');
  }
  const db = getDb();
  if (!db || typeof db.exec !== 'function' || typeof db.transaction !== 'function') {
    const error = new Error('authoritative core database is unavailable');
    error.code = 'CTM_OWNER_AUTHORITY_UNAVAILABLE';
    throw error;
  }
  const migrate = db.transaction(() => {
    db.exec(OWNER_AUTH_SCHEMA);
    setSchemaVersion(39);
  });
  if (typeof migrate.immediate === 'function') migrate.immediate();
  else migrate();
  log.log('[db] Schema migrated to v39 (Microsoft owner auth)');
}

module.exports = { migrateToV39 };
