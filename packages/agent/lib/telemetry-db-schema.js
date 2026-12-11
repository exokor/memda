'use strict';

// The memda-telemetry schema/migration spec, extracted
// from api-memda.js so tools/migrate.js can drive the EXACT same runner api-memda.js boots
// with, without requiring api-memda.js itself (it pulls in the scheduler, Slack socket-mode
// listener, and a dozen other heavy/side-effecting modules — not requirable standalone from
// a CLI). api-memda.js requires this module too (see getTelemetryDb()); behavior is
// unchanged, this is a refactor-in-place, not a second implementation.
//
// Frozen shape — mirrors packages/agent/shared/db-migration-runner.js's spec contract. Do not change
// TELEMETRY_MIGRATIONS' keys/labels without checking tools/migrate.js's --status output.

const { createMigrationRunner, pragmaVersionStore } = require('@memda/shared/db-migration-runner');

const TELEMETRY_DB_FILENAME = 'telemetry.db';

function _telemetryColumnExists(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
}
function _telemetryAddColumn(db, table, column, type) {
  if (_telemetryColumnExists(db, table, column)) return;
  db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`).run();
}

function telemetryBaseline(db) {
  db.exec(`
      CREATE TABLE IF NOT EXISTS telemetry_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        install_id TEXT NOT NULL,
        version TEXT,
        os TEXT,
        node_version TEXT,
        event TEXT NOT NULL,
        meta TEXT,
        client_ts INTEGER,
        ip TEXT,
        received_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_te_install ON telemetry_events(install_id);
      CREATE INDEX IF NOT EXISTS idx_te_event ON telemetry_events(event);
      CREATE INDEX IF NOT EXISTS idx_te_received ON telemetry_events(received_at);
      CREATE INDEX IF NOT EXISTS idx_te_event_received ON telemetry_events(event, received_at DESC);
      CREATE INDEX IF NOT EXISTS idx_te_install_received ON telemetry_events(install_id, received_at DESC);
      CREATE INDEX IF NOT EXISTS idx_te_received_event ON telemetry_events(received_at, event);
      CREATE INDEX IF NOT EXISTS idx_te_received_install ON telemetry_events(received_at, install_id);
      CREATE TABLE IF NOT EXISTS telemetry_event_daily_rollups (
        day TEXT NOT NULL,
        event TEXT NOT NULL,
        version TEXT NOT NULL DEFAULT '',
        os TEXT NOT NULL DEFAULT '',
        event_count INTEGER NOT NULL DEFAULT 0,
        install_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY(day, event, version, os)
      );
      CREATE INDEX IF NOT EXISTS idx_te_rollups_day ON telemetry_event_daily_rollups(day);
      CREATE INDEX IF NOT EXISTS idx_te_rollups_event_day ON telemetry_event_daily_rollups(event, day);
      CREATE TABLE IF NOT EXISTS telemetry_installs (
        install_id TEXT PRIMARY KEY,
        first_seen TEXT DEFAULT (datetime('now')),
        last_seen TEXT DEFAULT (datetime('now')),
        version TEXT,
        os TEXT,
        node_version TEXT,
        ip TEXT,
        machine_bucket TEXT,
        owner_name_hash TEXT,
        owner_name TEXT,
        event_count INTEGER DEFAULT 0,
        profile TEXT
      );
      CREATE TABLE IF NOT EXISTS feedback_reports (
        feedback_id TEXT PRIMARY KEY,
        install_id TEXT,
        machine_bucket TEXT,
        version TEXT,
        os TEXT,
        node_version TEXT,
        source TEXT,
        type TEXT,
        status TEXT,
        severity TEXT,
        title TEXT,
        description_text TEXT,
        consent_level TEXT,
        ctm_session_id TEXT,
        agent_session_id TEXT,
        project_path TEXT,
        git_branch TEXT,
        model_provider TEXT,
        model_id TEXT,
        actionable_score REAL DEFAULT 0,
        triage_summary TEXT,
        triage_result TEXT DEFAULT '{}',
        evidence_manifest TEXT DEFAULT '{}',
        context_previews TEXT DEFAULT '[]',
        attachments TEXT DEFAULT '[]',
        client_created_at TEXT,
        submitted_at TEXT,
        ip TEXT,
        ip_trusted INTEGER DEFAULT 0,
        ip_first_seen TEXT,
        received_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_feedback_reports_received ON feedback_reports(received_at);
      CREATE INDEX IF NOT EXISTS idx_feedback_reports_type ON feedback_reports(type);
      CREATE INDEX IF NOT EXISTS idx_feedback_reports_status ON feedback_reports(status);
      CREATE INDEX IF NOT EXISTS idx_feedback_reports_severity ON feedback_reports(severity);
      CREATE INDEX IF NOT EXISTS idx_feedback_reports_type_received ON feedback_reports(type, received_at);
      CREATE INDEX IF NOT EXISTS idx_feedback_reports_status_received ON feedback_reports(status, received_at);
      CREATE INDEX IF NOT EXISTS idx_feedback_reports_severity_received ON feedback_reports(severity, received_at);
      CREATE TABLE IF NOT EXISTS telemetry_feedback_daily_rollups (
        day TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '',
        severity TEXT NOT NULL DEFAULT '',
        report_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY(day, type, status, severity)
      );
      CREATE INDEX IF NOT EXISTS idx_feedback_rollups_day ON telemetry_feedback_daily_rollups(day);
      CREATE TABLE IF NOT EXISTS telemetry_cleanup_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        dry_run INTEGER NOT NULL DEFAULT 1,
        source TEXT,
        status TEXT NOT NULL,
        policy_json TEXT NOT NULL DEFAULT '{}',
        stats_json TEXT NOT NULL DEFAULT '{}',
        checkpoint_json TEXT NOT NULL DEFAULT '{}',
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_telemetry_cleanup_runs_started ON telemetry_cleanup_runs(started_at DESC);
      CREATE TABLE IF NOT EXISTS feedback_ip_identities (
        identity_key TEXT NOT NULL,
        ip TEXT NOT NULL,
        first_seen_ms INTEGER NOT NULL,
        last_seen_ms INTEGER NOT NULL,
        request_count INTEGER DEFAULT 0,
        PRIMARY KEY(identity_key, ip)
      );
      CREATE INDEX IF NOT EXISTS idx_feedback_ip_identities_ip ON feedback_ip_identities(ip);
      CREATE TABLE IF NOT EXISTS feedback_rate_limits (
        key TEXT PRIMARY KEY,
        window_start_ms INTEGER NOT NULL,
        count INTEGER NOT NULL,
        updated_at TEXT DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS feedback_report_dedupe (
        identity_key TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        feedback_id TEXT NOT NULL,
        first_seen TEXT DEFAULT (datetime('now')),
        last_seen TEXT DEFAULT (datetime('now')),
        count INTEGER DEFAULT 1,
        PRIMARY KEY(identity_key, content_hash)
      );
      -- Ingest authorization: one row per
      -- registered install. Only sha256(token) is kept -- never the token itself --
      -- and re-registering an install_id rotates the row's hash, which invalidates
      -- every earlier token for that install. Deliberately part of this baseline
      -- (not a TELEMETRY_MIGRATIONS step): the ladder's target version stays 2.
      CREATE TABLE IF NOT EXISTS telemetry_install_tokens (
        install_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now')),
        last_seen TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_te_install_tokens_hash ON telemetry_install_tokens(token_hash);
      -- The unsigned (legacy) ingest window is counted here: one row per UTC day,
      -- so "how much of the traffic still posts no Authorization header" survives
      -- a deploy without adding a column to telemetry_events/telemetry_installs
      -- (that would need a migration step, which this change deliberately avoids).
      CREATE TABLE IF NOT EXISTS telemetry_legacy_unsigned_daily (
        day TEXT PRIMARY KEY,
        request_count INTEGER NOT NULL DEFAULT 0,
        event_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT DEFAULT (datetime('now'))
      );
    `);
}

const TELEMETRY_MIGRATIONS = {
  1: {
    label: 'seven-column-adds',
    rerunSafe: true, // additive column-probe adds, safe to re-execute
    up: (d) => {
      _telemetryAddColumn(d, 'telemetry_events', 'ip', 'TEXT');
      _telemetryAddColumn(d, 'telemetry_installs', 'ip', 'TEXT');
      _telemetryAddColumn(d, 'telemetry_installs', 'machine_bucket', 'TEXT');
      _telemetryAddColumn(d, 'telemetry_installs', 'owner_name_hash', 'TEXT');
      _telemetryAddColumn(d, 'telemetry_installs', 'owner_name', 'TEXT');
      _telemetryAddColumn(d, 'feedback_reports', 'ip_trusted', 'INTEGER DEFAULT 0');
      _telemetryAddColumn(d, 'feedback_reports', 'ip_first_seen', 'TEXT');
    },
  },
  // Migration 2 is FROZEN HISTORY: its tables now belong to a
  // plugin, which declares them itself (CREATE TABLE IF NOT EXISTS) on first use.
  // The key and label stay so tools/migrate.js --status and already-migrated
  // databases keep their version history; the body is a reserved no-op.
  // Reserved: table DDL moved to a plugin.
  2: {
    label: 'blog-view-tables',
    rerunSafe: true,
    up: () => {},
  },
  // The payload's top-level
  // `profile` ('owner' | 'core'), so owner machines can be left out of "real user" counts.
  // Nullable: every row from before this field (and every older client) is unknown.
  3: {
    label: 'install-profile-column',
    rerunSafe: true, // additive column-probe add, safe to re-execute
    up: (d) => {
      _telemetryAddColumn(d, 'telemetry_installs', 'profile', 'TEXT');
    },
  },
};

/** Builds a fresh createMigrationRunner() instance for memda-telemetry. Callers that need
 * a long-lived memoized instance (api-memda.js) should cache the return value themselves;
 * tools/migrate.js just builds one per invocation. */
function createTelemetryMigrationRunner() {
  return createMigrationRunner({
    name: 'memda-telemetry',
    migrations: TELEMETRY_MIGRATIONS,
    baseline: telemetryBaseline,
    versionStore: pragmaVersionStore(),
  });
}

module.exports = {
  TELEMETRY_DB_FILENAME,
  telemetryBaseline,
  TELEMETRY_MIGRATIONS,
  createTelemetryMigrationRunner,
};
