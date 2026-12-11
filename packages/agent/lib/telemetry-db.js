'use strict';

// The telemetry receiver's database and helpers (server-side, enabled via MEMDA_TELEMETRY_SERVER=1):
// getTelemetryDb() with its migration runner, the ingest/summary/events/cleanup helpers and the
// feedback-submit envelope/store. Moved verbatim out of api-memda.js so the hosted telemetry app can run
// as a slim server (bin/telemetry-server.js) WITHOUT loading the brain, scheduler, skills or workers --
// api-memda.js pulls all of those in at require time. api-memda.js imports everything back from here,
// so the full agent and the slim server share ONE implementation and ONE process-wide handle cache.
// telemetryApiDeps()/feedbackSubmitDeps() build the dependency objects http/telemetry-api.js and
// http/feedback-api.js take, so both entry points wire the handlers identically.
const Database = require('better-sqlite3');
const path = require('path');
const crypto = require('crypto');
const { getDataDir } = require('./ctm-data-dir.js');
const { strFlag } = require('./env-flags');
const errorSink = require('./error-sink');
// The telemetry receiver's long-lived
// side DB takes its cache_size from the ONE memory-profile primitive (sizes.sqliteCacheKib.sideDb).
const { getMemoryProfile } = require('@memda/shared/memory-profile');

// MEMDA_DATA_DIR first (memda's own override, the data dir brain.js resolves for
// itself), then the canonical resolver for the HOME-based default.
const DATA_DIR = strFlag('MEMDA_DATA_DIR', '') || getDataDir();
const TELEMETRY_DB_PATH = path.join(DATA_DIR, 'telemetry.db');
const FEEDBACK_RATE_LIMIT_PER_MINUTE = 2;
const FEEDBACK_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const FEEDBACK_IP_TRUST_MS = 24 * 60 * 60 * 1000;
const FEEDBACK_BODY_MAX_BYTES = 128 * 1024;
const FEEDBACK_ALLOWED_TYPES = new Set(['bug', 'confusing_ux', 'wrong_answer', 'feature_request', 'performance', 'crash', 'other']);
const FEEDBACK_ALLOWED_SEVERITIES = new Set(['low', 'medium', 'high', 'blocking']);
const FEEDBACK_REMOTE_CONSENTS = new Set(['maintainer_report', 'diagnostic_bundle', 'anonymous_aggregate']);
const FEEDBACK_ALLOWED_STATUS = new Set(['draft', 'triaging', 'needs_clarification', 'actionable', 'evidence_ready', 'submitted', 'closed']);
const TELEMETRY_NOISY_EVENTS = new Set([
  'skill_dispatch_decision',
  'skill_exec',
  'skill_run',
  'skills_run',
  'task_run',
  'think',
  'initiative',
  'reflect',
  'ingest',
]);
const TELEMETRY_DIAGNOSTIC_EVENTS = new Set([
  'error',
  'skill_fallback_attempt',
  'initiative_provider_cooldown',
  'sqlite_write_retry',
  'brain_recovery',
  'compat_usage',
  'cli_update_started',
  'cli_update_completed',
  'upgrade',
  'upgrade_prompt',
  'funnel',
  'session_integrity_issue',
  'session_integrity_issue_summary',
]);
const TELEMETRY_DIAGNOSTIC_PREFIXES = ['ctm_update_'];
const TELEMETRY_REDACTED_TEXT = '[redacted after retention]';
const TELEMETRY_CLEANUP_DEFAULT_BATCH_SIZE = 5000;
// --- Telemetry receiver (server-side, enabled via MEMDA_TELEMETRY_SERVER=1) ---
// telemetry.db gets its own shared-runner
// instance (name 'memda-telemetry') instead of a bare CREATE-tables exec followed by
// seven independent try/catch-swallowed ALTERs run on every connection open.
// The schema/migration spec now lives in ./lib/telemetry-db-schema.js so
// tools/migrate.js can drive the exact same runner without requiring this (heavy,
// side-effecting) file. No backup: telemetry.db is low-value (server-side telemetry
// receiver, not user data) and trivially rebuilds if lost.
const {
  telemetryBaseline,
  createTelemetryMigrationRunner,
} = require('./telemetry-db-schema');

let _telemetryMigrationRunner = null;
function _getTelemetryMigrationRunner() {
  if (!_telemetryMigrationRunner) {
    _telemetryMigrationRunner = createTelemetryMigrationRunner();
  }
  return _telemetryMigrationRunner;
}

// open+migrate split out of
// getTelemetryDb() so tests can drive it against an isolated temp file without
// touching the process-singleton cache or MEMDA_TELEMETRY_SERVER gate.
function _openTelemetryDb(dbPath, profile) {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  // Pin this side DB's cache_size to the profile's sideDb (both classes -2000 KiB);
  // `profile` is test-injectable, production omits it and takes the process profile.
  db.pragma(`cache_size = ${(profile || getMemoryProfile()).sizes.sqliteCacheKib.sideDb}`);
  // Freshness probe convention: a brand-new file has zero rows in
  // sqlite_master BEFORE baseline/migrations run — same check brain.js's initDb()
  // uses to route a fresh install through baseline()+stamp instead of a migration walk.
  const isFresh = db.prepare('SELECT count(*) AS n FROM sqlite_master').get().n === 0;
  // Non-fresh: run the baseline (all CREATE TABLE/INDEX IF NOT EXISTS) unconditionally
  // BEFORE the runner walks forward — mirrors brain.js's initDb() non-fresh branch,
  // which always runs createTables() before ensureSchema(). Without this, a vintage
  // DB that predates a table with no dedicated migration step (e.g. feedback_reports,
  // added after some user_version=0 installs already existed) never gains that table,
  // and TELEMETRY_MIGRATIONS[1]'s ALTERs against it throw "no such table: feedback_reports".
  if (!isFresh) {
    telemetryBaseline(db);
  }
  _getTelemetryMigrationRunner().apply(db, { isFresh });
  // The side DB this
  // box copies carries exactly one `memda_db_identity` row, so a coordinator can tell a genuine
  // re-send from a DIFFERENT file that happens to share the name and never mixes pages across
  // generations. Runs once per process at open (getTelemetryDb() memoises the handle), never per
  // request. The box uuid is CTM's `machine_self.box_uuid`, which this process cannot read without a
  // new cross-process path, so the row is written with '' and the one-time fill (shared/db-identity.js)
  // completes it on a later boot.
  require('@memda/shared/db-identity').ensureDbIdentity(db, {
    dbName: 'telemetry.db', boxUuid: '', dataDir: path.dirname(dbPath),
  });
  return db;
}

let telemetryDb = null;
function getTelemetryDb() {
  if (telemetryDb) return telemetryDb;
  if (!strFlag('MEMDA_TELEMETRY_SERVER', '')) return null;
  try {
    const fs = require('fs');
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    telemetryDb = _openTelemetryDb(TELEMETRY_DB_PATH);
    return telemetryDb;
  } catch (e) {
    console.error('[memda] Failed to init telemetry DB:', e.message);
    // The handle may have been assigned (open succeeded, baseline/migration threw) —
    // never leave a half-initialized handle cached: the NEXT call must retry from
    // scratch, not silently hand callers a db missing tables/columns the failed
    // migration was supposed to add.
    if (telemetryDb) {
      try {
        telemetryDb.close();
      } catch {
        /* expected: handle may already be broken by the same failure */
      }
      telemetryDb = null;
    }
    return null;
  }
}

function cleanHeaderIp(value) {
  return String(value || '').split(',')[0].trim().replace(/[^a-fA-F0-9:.[\]-]/g, '').slice(0, 80);
}

function telemetryClientIp(req) {
  const headers = req.headers || {};
  return cleanHeaderIp(headers['fly-client-ip'])
    || cleanHeaderIp(headers['x-forwarded-for'])
    || req.socket?.remoteAddress
    || '';
}

function cleanTelemetryText(value, max = 12000) {
  return String(value || '')
    .replace(/\r\n/g, '\n')
    .replace(/\0/g, '')
    .slice(0, max);
}

function cleanTelemetryEnum(value, allowed, fallback) {
  const raw = String(value || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  return allowed.has(raw) ? raw : fallback;
}

function feedbackHttpError(message, status = 400, code = 'invalid_feedback') {
  const err = new Error(message);
  err.statusCode = status;
  err.code = code;
  return err;
}

function isoFromMs(ms) {
  return new Date(Number(ms || Date.now())).toISOString();
}

function feedbackIdentityKey(installId, machineBucket) {
  return crypto.createHash('sha256').update(`${installId}:${machineBucket}`).digest('hex').slice(0, 32);
}

function feedbackContentHash(feedback) {
  const manifest = telemetryStringify(feedback.evidence_manifest, {});
  const previews = feedback.consent_level === 'diagnostic_bundle'
    ? telemetryStringify(feedback.context_previews || [], [])
    : '[]';
  const material = [
    cleanTelemetryText(feedback.title, 220).trim().toLowerCase(),
    cleanTelemetryText(feedback.description_text, 30000).trim().replace(/\s+/g, ' ').toLowerCase(),
    cleanTelemetryText(feedback.type, 80),
    cleanTelemetryText(feedback.severity, 80),
    cleanTelemetryText(feedback.consent_level, 80),
    manifest,
    previews,
  ].join('\n');
  return crypto.createHash('sha256').update(material).digest('hex');
}

function observeFeedbackIp(tdb, identityKey, clientIp, nowMs = Date.now()) {
  if (!clientIp) {
    return { ip: '', trusted: false, first_seen_ms: 0, first_seen: '' };
  }
  const upsert = tdb.prepare(`
    INSERT INTO feedback_ip_identities (identity_key, ip, first_seen_ms, last_seen_ms, request_count)
    VALUES (?, ?, ?, ?, 1)
    ON CONFLICT(identity_key, ip) DO UPDATE SET
      last_seen_ms = excluded.last_seen_ms,
      request_count = feedback_ip_identities.request_count + 1
  `);
  upsert.run(identityKey, clientIp, nowMs, nowMs);
  const row = tdb.prepare('SELECT first_seen_ms FROM feedback_ip_identities WHERE identity_key = ? AND ip = ?').get(identityKey, clientIp);
  const firstSeenMs = Number(row?.first_seen_ms || nowMs);
  return {
    ip: clientIp,
    trusted: nowMs - firstSeenMs >= FEEDBACK_IP_TRUST_MS,
    first_seen_ms: firstSeenMs,
    first_seen: isoFromMs(firstSeenMs),
  };
}

function enforceFeedbackRateLimit(tdb, keys, nowMs = Date.now()) {
  const uniqueKeys = Array.from(new Set(keys.filter(Boolean)));
  const windowStart = Math.floor(nowMs / FEEDBACK_RATE_LIMIT_WINDOW_MS) * FEEDBACK_RATE_LIMIT_WINDOW_MS;
  const retryAfter = Math.max(1, Math.ceil((windowStart + FEEDBACK_RATE_LIMIT_WINDOW_MS - nowMs) / 1000));
  const read = tdb.prepare('SELECT window_start_ms, count FROM feedback_rate_limits WHERE key = ?');
  const upsert = tdb.prepare(`
    INSERT INTO feedback_rate_limits (key, window_start_ms, count, updated_at)
    VALUES (?, ?, 1, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET
      window_start_ms = excluded.window_start_ms,
      count = CASE
        WHEN feedback_rate_limits.window_start_ms = excluded.window_start_ms THEN feedback_rate_limits.count + 1
        ELSE 1
      END,
      updated_at = datetime('now')
  `);
  const txn = tdb.transaction(() => {
    for (const key of uniqueKeys) {
      const row = read.get(key);
      const count = row && Number(row.window_start_ms) === windowStart ? Number(row.count || 0) : 0;
      if (count >= FEEDBACK_RATE_LIMIT_PER_MINUTE) {
        return { ok: false, key, retry_after_seconds: retryAfter };
      }
    }
    for (const key of uniqueKeys) upsert.run(key, windowStart);
    return { ok: true };
  });
  return txn();
}

function dedupeFeedbackReport(tdb, identityKey, contentHash, feedbackId) {
  const existing = tdb.prepare(`
    SELECT feedback_id, count
    FROM feedback_report_dedupe
    WHERE identity_key = ? AND content_hash = ?
  `).get(identityKey, contentHash);
  if (existing) {
    tdb.prepare(`
      UPDATE feedback_report_dedupe
      SET last_seen = datetime('now'), count = count + 1
      WHERE identity_key = ? AND content_hash = ?
    `).run(identityKey, contentHash);
    return { duplicate: true, feedback_id: existing.feedback_id, count: Number(existing.count || 0) + 1 };
  }
  tdb.prepare(`
    INSERT INTO feedback_report_dedupe (identity_key, content_hash, feedback_id)
    VALUES (?, ?, ?)
  `).run(identityKey, contentHash, feedbackId);
  return { duplicate: false, feedback_id: feedbackId, count: 1 };
}

function telemetryJson(value, fallback) {
  try {
    if (value == null || value === '') return fallback;
    return typeof value === 'string' ? JSON.parse(value) : value;
  } catch {
    return fallback;
  }
}

function telemetryStringify(value, fallback = {}) {
  try {
    return JSON.stringify(value == null ? fallback : value);
  } catch {
    return JSON.stringify(fallback);
  }
}

function telemetrySinceDateTime(days) {
  const safeDays = Math.min(Math.max(parseInt(days, 10) || 30, 1), 365);
  return new Date(Date.now() - safeDays * 86400000)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '');
}

function parseTelemetryDays(value, fallback = 30) {
  return Math.min(Math.max(parseInt(value, 10) || fallback, 1), 365);
}

function parseTelemetryLimit(value, fallback = 100, max = 1000) {
  return Math.min(Math.max(parseInt(value, 10) || fallback, 1), max);
}

function parseTelemetryOffset(value) {
  return Math.max(parseInt(value, 10) || 0, 0);
}

function telemetryParamEnabled(params, names) {
  for (const name of names) {
    const raw = String(params.get(name) || '').trim().toLowerCase();
    if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'full') return true;
  }
  return false;
}

function telemetryAdminAuth(params) {
  const secret = strFlag('MEMDA_TELEMETRY_SECRET', '');
  if (!secret) return { ok: false, status: 503, error: 'Telemetry admin secret not configured' };
  // Constant-time: compare SHA-256 digests (always equal length), so neither the content nor the
  // length of the configured secret leaks through response timing.
  const digest = (value) => crypto.createHash('sha256').update(String(value)).digest();
  if (!crypto.timingSafeEqual(digest(params.get('key') || ''), digest(secret))) return { ok: false, status: 401, error: 'Unauthorized' };
  return { ok: true };
}

function telemetrySqlDateTime(date = new Date()) {
  return date.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
}

function telemetryDateTimeDaysAgo(days, now = new Date()) {
  const safeDays = Math.max(parseInt(days, 10) || 0, 0);
  return telemetrySqlDateTime(new Date(now.getTime() - safeDays * 86400000));
}

function parseTelemetryEnvInt(name, fallback, min = 1, max = 3650) {
  const parsed = parseInt(process.env[name] || '', 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.min(parsed, max);
}

// MEMDA_TELEMETRY_CLEANUP_ENABLED was read
// independently at 3 sites (here, agent.js's scheduler.register callback,
// and lib/scheduler-worker-jobs.js's 'telemetry:cleanup' case) with
// identical `=== '1'` logic. Deduped to this one shared resolver.
// Deliberately NOT flipped — a destructive-op switch (deletes/redacts
// telemetry rows) stays opt-in ('ops' stage in the feature manifest); this
// is a dedupe-only change with no behavior change.
function isTelemetryCleanupLive() {
  return strFlag('MEMDA_TELEMETRY_CLEANUP_ENABLED', '') === '1';
}

function telemetryCleanupPolicy(options = {}) {
  const batchSize = Math.min(Math.max(
    parseInt(options.batchSize || strFlag('MEMDA_TELEMETRY_CLEANUP_BATCH_SIZE', '') || TELEMETRY_CLEANUP_DEFAULT_BATCH_SIZE, 10)
      || TELEMETRY_CLEANUP_DEFAULT_BATCH_SIZE,
    100
  ), 50000);
  return {
    noisy_raw_days: parseTelemetryEnvInt('MEMDA_TELEMETRY_NOISY_RETENTION_DAYS', 14),
    default_raw_days: parseTelemetryEnvInt('MEMDA_TELEMETRY_DEFAULT_RETENTION_DAYS', 45),
    diagnostic_raw_days: parseTelemetryEnvInt('MEMDA_TELEMETRY_DIAGNOSTIC_RETENTION_DAYS', 90),
    feedback_full_days: parseTelemetryEnvInt('MEMDA_TELEMETRY_FEEDBACK_FULL_RETENTION_DAYS', 180),
    install_ip_days: parseTelemetryEnvInt('MEMDA_TELEMETRY_INSTALL_IP_RETENTION_DAYS', 30),
    owner_name_days: parseTelemetryEnvInt('MEMDA_TELEMETRY_OWNER_NAME_RETENTION_DAYS', 7),
    batch_size: batchSize,
    noisy_events: Array.from(TELEMETRY_NOISY_EVENTS).sort(),
    diagnostic_events: Array.from(TELEMETRY_DIAGNOSTIC_EVENTS).sort(),
    diagnostic_prefixes: TELEMETRY_DIAGNOSTIC_PREFIXES.slice(),
    scheduled_live_enabled: isTelemetryCleanupLive(),
  };
}

function telemetryPrefixUpperBound(prefix) {
  if (!prefix) return '';
  const lastIndex = prefix.length - 1;
  return prefix.slice(0, lastIndex) + String.fromCharCode(prefix.charCodeAt(lastIndex) + 1);
}

function telemetryListPlaceholders(values) {
  return values.map(() => '?').join(',');
}

function telemetrySetValues(set) {
  return Array.from(set).sort();
}

function telemetryDiagnosticPrefixSql(alias = '') {
  const column = `${alias ? alias + '.' : ''}event`;
  const parts = [];
  const params = [];
  for (const prefix of TELEMETRY_DIAGNOSTIC_PREFIXES) {
    parts.push(`(${column} >= ? AND ${column} < ?)`);
    params.push(prefix, telemetryPrefixUpperBound(prefix));
  }
  return { sql: parts.length ? parts.join(' OR ') : '0', params };
}

function telemetryRetentionBuckets(policy, now = new Date()) {
  const noisyEvents = telemetrySetValues(TELEMETRY_NOISY_EVENTS);
  const diagnosticEvents = telemetrySetValues(TELEMETRY_DIAGNOSTIC_EVENTS);
  const noisyPlaceholders = telemetryListPlaceholders(noisyEvents);
  const diagnosticPlaceholders = telemetryListPlaceholders(diagnosticEvents);
  const diagnosticPrefix = telemetryDiagnosticPrefixSql();
  return [
    {
      name: 'noisy_raw_events',
      cutoff: telemetryDateTimeDaysAgo(policy.noisy_raw_days, now),
      condition: `event IN (${noisyPlaceholders}) AND received_at < ?`,
      params: [...noisyEvents, telemetryDateTimeDaysAgo(policy.noisy_raw_days, now)],
    },
    {
      name: 'diagnostic_raw_events',
      cutoff: telemetryDateTimeDaysAgo(policy.diagnostic_raw_days, now),
      condition: `(event IN (${diagnosticPlaceholders}) OR ${diagnosticPrefix.sql}) AND received_at < ?`,
      params: [...diagnosticEvents, ...diagnosticPrefix.params, telemetryDateTimeDaysAgo(policy.diagnostic_raw_days, now)],
    },
    {
      name: 'default_raw_events',
      cutoff: telemetryDateTimeDaysAgo(policy.default_raw_days, now),
      condition: `event NOT IN (${noisyPlaceholders}) AND event NOT IN (${diagnosticPlaceholders}) AND NOT (${diagnosticPrefix.sql}) AND received_at < ?`,
      params: [...noisyEvents, ...diagnosticEvents, ...diagnosticPrefix.params, telemetryDateTimeDaysAgo(policy.default_raw_days, now)],
    },
  ];
}

function telemetrySafeCount(tdb, sql, params = []) {
  try {
    return Number(tdb.prepare(sql).get(...params)?.cnt || 0);
  } catch {
    return 0;
  }
}

function telemetryFileStats() {
  const fs = require('fs');
  const files = [
    ['db', TELEMETRY_DB_PATH],
    ['wal', `${TELEMETRY_DB_PATH}-wal`],
    ['shm', `${TELEMETRY_DB_PATH}-shm`],
  ];
  const result = {};
  for (const [key, file] of files) {
    try {
      const stat = fs.statSync(file);
      result[key] = { path: file, bytes: stat.size, modified_at: stat.mtime.toISOString() };
    } catch {
      result[key] = { path: file, bytes: 0, missing: true };
    }
  }
  result.total_bytes = Object.values(result).reduce((sum, item) => sum + (item.bytes || 0), 0);
  return result;
}

function telemetryCleanupCandidateStats(tdb, policy = telemetryCleanupPolicy(), now = new Date()) {
  const buckets = telemetryRetentionBuckets(policy, now).map((bucket) => ({
    name: bucket.name,
    cutoff: bucket.cutoff,
    rows: telemetrySafeCount(tdb, `SELECT count(*) as cnt FROM telemetry_events WHERE ${bucket.condition}`, bucket.params),
  }));
  const feedbackCutoff = telemetryDateTimeDaysAgo(policy.feedback_full_days, now);
  const installIpCutoff = telemetryDateTimeDaysAgo(policy.install_ip_days, now);
  const ownerNameCutoff = telemetryDateTimeDaysAgo(policy.owner_name_days, now);
  const feedbackCondition = `
    received_at < ?
    AND (
      COALESCE(title, '') != ?
      OR COALESCE(description_text, '') != ''
      OR COALESCE(triage_summary, '') != ''
      OR COALESCE(triage_result, '{}') != '{}'
      OR COALESCE(evidence_manifest, '{}') != '{}'
      OR COALESCE(context_previews, '[]') != '[]'
      OR COALESCE(attachments, '[]') != '[]'
    )
  `;
  return {
    raw_event_buckets: buckets,
    raw_events_delete: buckets.reduce((sum, bucket) => sum + bucket.rows, 0),
    feedback_reports_redact: telemetrySafeCount(
      tdb,
      `SELECT count(*) as cnt FROM feedback_reports WHERE ${feedbackCondition}`,
      [feedbackCutoff, TELEMETRY_REDACTED_TEXT]
    ),
    telemetry_install_ips_clear: telemetrySafeCount(
      tdb,
      "SELECT count(*) as cnt FROM telemetry_installs WHERE last_seen < ? AND ip IS NOT NULL AND ip != ''",
      [installIpCutoff]
    ),
    telemetry_event_ips_clear: telemetrySafeCount(
      tdb,
      "SELECT count(*) as cnt FROM telemetry_events WHERE received_at < ? AND ip IS NOT NULL AND ip != ''",
      [installIpCutoff]
    ),
    owner_names_clear: telemetrySafeCount(
      tdb,
      "SELECT count(*) as cnt FROM telemetry_installs WHERE last_seen < ? AND owner_name IS NOT NULL AND owner_name != ''",
      [ownerNameCutoff]
    ),
    cutoffs: {
      feedback_full: feedbackCutoff,
      install_ip: installIpCutoff,
      owner_name: ownerNameCutoff,
    },
  };
}

function telemetryCleanupCheckpointMode() {
  const raw = String(strFlag('MEMDA_TELEMETRY_CLEANUP_CHECKPOINT_MODE', '') || 'PASSIVE').toUpperCase();
  return new Set(['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE']).has(raw) ? raw : 'PASSIVE';
}

function telemetryAggregateArchivedEvents(tdb, since) {
  return telemetrySafeCount(
    tdb,
    'SELECT COALESCE(sum(event_count), 0) as cnt FROM telemetry_event_daily_rollups WHERE day >= ?',
    [String(since || '').slice(0, 10)]
  );
}

function telemetryEventsByTypeSince(tdb, since) {
  return tdb.prepare(`
    SELECT event, sum(cnt) as cnt
    FROM (
      SELECT event, count(*) as cnt
      FROM telemetry_events
      WHERE received_at >= ?
      GROUP BY event
      UNION ALL
      SELECT event, sum(event_count) as cnt
      FROM telemetry_event_daily_rollups
      WHERE day >= ?
      GROUP BY event
    )
    GROUP BY event
    ORDER BY cnt DESC
    LIMIT 50
  `).all(since, String(since || '').slice(0, 10));
}

function telemetrySanitizeDiagnosticText(value, max = 220) {
  return String(value || 'unknown')
    .replace(/https?:\/\/\S+/g, '[url]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/ig, '[email]')
    .replace(/\/Users\/[^\s:"']+/g, '<path>')
    .replace(/\/private\/tmp\/[^\s:"']+/g, '<tmp>')
    .replace(/\bpid=\d+/g, 'pid=<pid>')
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/ig, '<id>')
    .slice(0, max);
}

function telemetryErrorGroupsSince(tdb, since, limit = 20) {
  const rows = tdb.prepare(`
    SELECT version, meta
    FROM telemetry_events
    WHERE event = 'error' AND received_at >= ?
    ORDER BY received_at DESC
    LIMIT 500
  `).all(since);
  const groups = new Map();
  for (const row of rows) {
    let meta = {};
    try { meta = row.meta ? JSON.parse(row.meta) : {}; } catch { meta = { message: row.meta }; }
    const message = telemetrySanitizeDiagnosticText(meta.message || meta.error || meta.type || 'unknown');
    const source = telemetrySanitizeDiagnosticText(meta.source || 'unknown', 80);
    const key = `${message}\n${source}`;
    const current = groups.get(key) || {
      message,
      source,
      count: 0,
      versions: new Set(),
      skills: new Set(),
    };
    current.count += 1;
    if (row.version) current.versions.add(String(row.version).slice(0, 80));
    if (meta.skill) current.skills.add(telemetrySanitizeDiagnosticText(meta.skill, 80));
    groups.set(key, current);
  }
  return Array.from(groups.values())
    .sort((a, b) => b.count - a.count || a.message.localeCompare(b.message))
    .slice(0, limit)
    .map((row) => ({
      message: row.message,
      source: row.source,
      count: row.count,
      versions: Array.from(row.versions).sort(),
      skills: Array.from(row.skills).sort(),
    }));
}

function telemetrySetIntersectionSize(left, right) {
  let count = 0;
  for (const value of left || []) {
    if (right && right.has(value)) count += 1;
  }
  return count;
}

function telemetrySetDifferenceSize(left, right) {
  let count = 0;
  for (const value of left || []) {
    if (!right || !right.has(value)) count += 1;
  }
  return count;
}

function telemetryStableIdentityFromRow(row) {
  return row && row.machine_bucket ? `m:${row.machine_bucket}` : `i:${row?.install_id || ''}`;
}

function telemetryMapCountsToRows(map, countKey = 'install_count') {
  return Array.from(map.entries())
    .map(([key, value]) => ({ key, [countKey]: value.size || value }))
    .sort((a, b) => b[countKey] - a[countKey] || String(a.key).localeCompare(String(b.key)));
}

function telemetryEmbeddingFeatureAdoption(tdb, since, activeInstalls) {
  const rows = tdb.prepare(`
    SELECT te.event, te.install_id, ti.machine_bucket, te.meta, te.received_at
    FROM telemetry_events te
    LEFT JOIN telemetry_installs ti ON ti.install_id = te.install_id
    WHERE te.event IN ('embedding_status', 'embedding_provider_switch', 'embedding_usage')
      AND te.received_at >= ?
    ORDER BY te.received_at ASC, te.id ASC
  `).all(since);
  // A boot row is taken before the
  // provider probe settles (0.10.7 reports a cold-cache provider_unreachable), so "latest row of any
  // reason" let a boot row erase a later-known ready. Now:
  //   enabled  = in the window, any embedding_status row with enabled or state 'ready' (a boot ready
  //              too: the cold-cache defect only ever produced false NEGATIVES), or any
  //              embedding_usage row with status 'ok' (search actually ran);
  //   latest_state ranks rows: the latest setup_view / provider_switch / auto_select row; else the
  //              latest boot row whose state is not 'probing'; else the latest row of any reason.
  const TRUSTED_STATUS_REASONS = new Set(['setup_view', 'provider_switch', 'auto_select']);
  const statusRank = (meta) => {
    const reason = String(meta.reason || 'boot');
    if (TRUSTED_STATUS_REASONS.has(reason)) return 3;
    if (reason === 'boot' && meta.state !== 'probing') return 2;
    return 1;
  };
  const latestStatusByIdentity = new Map(); // identity -> { rank, meta }
  const enabledProviderByIdentity = new Map();
  const setupView = new Set();
  const switchSuccess = new Set();
  const switchFailed = new Set();
  const usage = new Set();
  const usageByOperation = new Map();

  for (const row of rows) {
    const identity = telemetryStableIdentityFromRow(row);
    if (!identity || identity === 'i:') continue;
    let meta = {};
    try { meta = row.meta ? JSON.parse(row.meta) : {}; } catch { /* expected: JSON.parse of a telemetry_events.meta row — malformed meta written by an older client leaves meta={} so the row still counts by identity and event */ }

    if (row.event === 'embedding_status') {
      // Rows arrive oldest first, so a row of the same or a higher rank is the newer best answer.
      const rank = statusRank(meta);
      const current = latestStatusByIdentity.get(identity);
      if (!current || rank >= current.rank) latestStatusByIdentity.set(identity, { rank, meta });
      if (meta.reason === 'setup_view') setupView.add(identity);
      if (meta.enabled || meta.state === 'ready') {
        enabledProviderByIdentity.set(identity, meta.provider);
      }
      continue;
    }
    if (row.event === 'embedding_provider_switch') {
      if (meta.ok) switchSuccess.add(identity);
      else switchFailed.add(identity);
      continue;
    }
    if (row.event === 'embedding_usage') {
      usage.add(identity);
      if (meta.status === 'ok') enabledProviderByIdentity.set(identity, meta.provider);
      const operation = String(meta.operation || 'unknown').slice(0, 80) || 'unknown';
      if (!usageByOperation.has(operation)) usageByOperation.set(operation, new Set());
      usageByOperation.get(operation).add(identity);
    }
  }

  const enabled = new Set(enabledProviderByIdentity.keys());
  const enabledByProvider = new Map();
  for (const [identity, rawProvider] of enabledProviderByIdentity.entries()) {
    const provider = String(rawProvider || 'unknown').slice(0, 80) || 'unknown';
    if (!enabledByProvider.has(provider)) enabledByProvider.set(provider, new Set());
    enabledByProvider.get(provider).add(identity);
  }
  const latestStateCounts = new Map();
  for (const { meta } of latestStatusByIdentity.values()) {
    const state = String(meta.state || 'unknown').slice(0, 80) || 'unknown';
    latestStateCounts.set(state, (latestStateCounts.get(state) || 0) + 1);
  }

  const denominator = activeInstalls || 0;
  const pct = (num) => denominator > 0 ? Math.round(num / denominator * 100) / 100 : null;
  return {
    reporting_installs: latestStatusByIdentity.size,
    enabled_installs: enabled.size,
    usage_installs: usage.size,
    setup_view_installs: setupView.size,
    switch_success_installs: switchSuccess.size,
    switch_failed_installs: switchFailed.size,
    enabled_pct_active: pct(enabled.size),
    usage_pct_active: pct(usage.size),
    latest_state: telemetryMapCountsToRows(latestStateCounts, 'install_count'),
    enabled_by_provider: telemetryMapCountsToRows(enabledByProvider),
    usage_by_operation: telemetryMapCountsToRows(usageByOperation),
  };
}

function archiveAndDeleteTelemetryEvents(tdb, bucket, batchSize) {
  const selectRows = tdb.prepare(`
    SELECT id, date(received_at) as day, event, COALESCE(version, '') as version,
           COALESCE(os, '') as os, install_id
    FROM telemetry_events
    WHERE ${bucket.condition}
    ORDER BY received_at ASC, id ASC
    LIMIT ?
  `);
  const upsertRollup = tdb.prepare(`
    INSERT INTO telemetry_event_daily_rollups (day, event, version, os, event_count, install_count, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(day, event, version, os) DO UPDATE SET
      event_count = telemetry_event_daily_rollups.event_count + excluded.event_count,
      install_count = telemetry_event_daily_rollups.install_count + excluded.install_count,
      updated_at = datetime('now')
  `);
  let deleted = 0;
  let batches = 0;
  while (true) {
    const rows = selectRows.all(...bucket.params, batchSize);
    if (rows.length === 0) break;
    const groups = new Map();
    for (const row of rows) {
      const key = JSON.stringify([row.day, row.event, row.version, row.os]);
      let group = groups.get(key);
      if (!group) {
        group = { ...row, event_count: 0, installs: new Set() };
        groups.set(key, group);
      }
      group.event_count += 1;
      if (row.install_id) group.installs.add(row.install_id);
    }
    const ids = rows.map((row) => row.id);
    const deleteSql = `DELETE FROM telemetry_events WHERE id IN (${ids.map(() => '?').join(',')})`;
    const tx = tdb.transaction(() => {
      for (const group of groups.values()) {
        upsertRollup.run(group.day, group.event, group.version, group.os, group.event_count, group.installs.size);
      }
      tdb.prepare(deleteSql).run(...ids);
    });
    tx();
    deleted += rows.length;
    batches += 1;
    if (rows.length < batchSize) break;
  }
  return { deleted, batches };
}

function redactExpiredFeedback(tdb, cutoff) {
  const archiveSql = `
    INSERT INTO telemetry_feedback_daily_rollups (day, type, status, severity, report_count, updated_at)
    SELECT date(received_at), COALESCE(type, ''), COALESCE(status, ''), COALESCE(severity, ''), count(*), datetime('now')
    FROM feedback_reports
    WHERE received_at < ?
      AND (
        COALESCE(title, '') != ?
        OR COALESCE(description_text, '') != ''
        OR COALESCE(triage_summary, '') != ''
        OR COALESCE(triage_result, '{}') != '{}'
        OR COALESCE(evidence_manifest, '{}') != '{}'
        OR COALESCE(context_previews, '[]') != '[]'
        OR COALESCE(attachments, '[]') != '[]'
      )
    GROUP BY date(received_at), COALESCE(type, ''), COALESCE(status, ''), COALESCE(severity, '')
    ON CONFLICT(day, type, status, severity) DO UPDATE SET
      report_count = telemetry_feedback_daily_rollups.report_count + excluded.report_count,
      updated_at = datetime('now')
  `;
  const redactSql = `
    UPDATE feedback_reports
    SET title = ?,
        description_text = '',
        triage_summary = '',
        triage_result = '{}',
        evidence_manifest = '{}',
        context_previews = '[]',
        attachments = '[]',
        updated_at = datetime('now')
    WHERE received_at < ?
      AND (
        COALESCE(title, '') != ?
        OR COALESCE(description_text, '') != ''
        OR COALESCE(triage_summary, '') != ''
        OR COALESCE(triage_result, '{}') != '{}'
        OR COALESCE(evidence_manifest, '{}') != '{}'
        OR COALESCE(context_previews, '[]') != '[]'
        OR COALESCE(attachments, '[]') != '[]'
      )
  `;
  const tx = tdb.transaction(() => {
    tdb.prepare(archiveSql).run(cutoff, TELEMETRY_REDACTED_TEXT);
    return tdb.prepare(redactSql).run(TELEMETRY_REDACTED_TEXT, cutoff, TELEMETRY_REDACTED_TEXT).changes;
  });
  return tx();
}

function latestTelemetryCleanupRun(tdb) {
  const row = tdb.prepare(`
    SELECT id, started_at, finished_at, dry_run, source, status, policy_json, stats_json, checkpoint_json, error
    FROM telemetry_cleanup_runs
    ORDER BY started_at DESC, id DESC
    LIMIT 1
  `).get();
  if (!row) return null;
  return {
    ...row,
    dry_run: Boolean(row.dry_run),
    policy: telemetryJson(row.policy_json, {}),
    stats: telemetryJson(row.stats_json, {}),
    checkpoint: telemetryJson(row.checkpoint_json, {}),
    policy_json: undefined,
    stats_json: undefined,
    checkpoint_json: undefined,
  };
}

function getTelemetryStorageStatus(options = {}) {
  const tdb = options.db || getTelemetryDb();
  if (!tdb) throw new Error('Telemetry not enabled');
  const policy = telemetryCleanupPolicy(options);
  return {
    generated_at: new Date().toISOString(),
    policy,
    files: telemetryFileStats(),
    tables: {
      telemetry_events: telemetrySafeCount(tdb, 'SELECT count(*) as cnt FROM telemetry_events'),
      telemetry_event_daily_rollups: telemetrySafeCount(tdb, 'SELECT count(*) as cnt FROM telemetry_event_daily_rollups'),
      telemetry_installs: telemetrySafeCount(tdb, 'SELECT count(*) as cnt FROM telemetry_installs'),
      feedback_reports: telemetrySafeCount(tdb, 'SELECT count(*) as cnt FROM feedback_reports'),
      telemetry_feedback_daily_rollups: telemetrySafeCount(tdb, 'SELECT count(*) as cnt FROM telemetry_feedback_daily_rollups'),
      telemetry_cleanup_runs: telemetrySafeCount(tdb, 'SELECT count(*) as cnt FROM telemetry_cleanup_runs'),
    },
    ranges: {
      oldest_event: tdb.prepare('SELECT min(received_at) as ts FROM telemetry_events').get()?.ts || null,
      newest_event: tdb.prepare('SELECT max(received_at) as ts FROM telemetry_events').get()?.ts || null,
      oldest_feedback: tdb.prepare('SELECT min(received_at) as ts FROM feedback_reports').get()?.ts || null,
      newest_feedback: tdb.prepare('SELECT max(received_at) as ts FROM feedback_reports').get()?.ts || null,
    },
    candidates: telemetryCleanupCandidateStats(tdb, policy),
    last_cleanup: latestTelemetryCleanupRun(tdb),
  };
}

function runTelemetryCleanup(options = {}) {
  const tdb = options.db || getTelemetryDb();
  if (!tdb) throw new Error('Telemetry not enabled');
  const dryRun = options.dryRun !== false;
  const confirm = options.confirm || '';
  if (!dryRun && confirm !== 'delete') {
    const err = new Error('Live telemetry cleanup requires confirm=delete');
    err.statusCode = 400;
    throw err;
  }
  const source = cleanTelemetryText(options.source || 'api', 80) || 'api';
  const now = options.now || new Date();
  const policy = telemetryCleanupPolicy(options);
  const startedAt = telemetrySqlDateTime(now);
  const initialStats = telemetryCleanupCandidateStats(tdb, policy, now);
  const insertRun = tdb.prepare(`
    INSERT INTO telemetry_cleanup_runs (started_at, dry_run, source, status, policy_json, stats_json)
    VALUES (?, ?, ?, 'running', ?, ?)
  `);
  const runInfo = insertRun.run(startedAt, dryRun ? 1 : 0, source, telemetryStringify(policy), telemetryStringify(initialStats));
  const runId = runInfo.lastInsertRowid;
  const finishRun = tdb.prepare(`
    UPDATE telemetry_cleanup_runs
    SET finished_at = ?, status = ?, stats_json = ?, checkpoint_json = ?, error = ?
    WHERE id = ?
  `);

  if (dryRun) {
    const result = {
      run_id: runId,
      dry_run: true,
      source,
      status: 'success',
      policy,
      candidates: initialStats,
      changed: {
        raw_events_deleted: 0,
        feedback_reports_redacted: 0,
        install_ips_cleared: 0,
        event_ips_cleared: 0,
        owner_names_cleared: 0,
      },
      checkpoint: null,
    };
    finishRun.run(telemetrySqlDateTime(), 'success', telemetryStringify(result), telemetryStringify({ skipped: true }), null, runId);
    return result;
  }

  try {
    const changed = {
      raw_events_deleted: 0,
      raw_event_batches: 0,
      feedback_reports_redacted: 0,
      install_ips_cleared: 0,
      event_ips_cleared: 0,
      owner_names_cleared: 0,
    };
    for (const bucket of telemetryRetentionBuckets(policy, now)) {
      const archived = archiveAndDeleteTelemetryEvents(tdb, bucket, policy.batch_size);
      changed.raw_events_deleted += archived.deleted;
      changed.raw_event_batches += archived.batches;
    }
    changed.feedback_reports_redacted = redactExpiredFeedback(tdb, initialStats.cutoffs.feedback_full);
    changed.install_ips_cleared = tdb.prepare(
      "UPDATE telemetry_installs SET ip = NULL WHERE last_seen < ? AND ip IS NOT NULL AND ip != ''"
    ).run(initialStats.cutoffs.install_ip).changes;
    changed.event_ips_cleared = tdb.prepare(
      "UPDATE telemetry_events SET ip = NULL WHERE received_at < ? AND ip IS NOT NULL AND ip != ''"
    ).run(initialStats.cutoffs.install_ip).changes;
    changed.owner_names_cleared = tdb.prepare(
      "UPDATE telemetry_installs SET owner_name = NULL WHERE last_seen < ? AND owner_name IS NOT NULL AND owner_name != ''"
    ).run(initialStats.cutoffs.owner_name).changes;

    let checkpoint = null;
    try {
      const mode = telemetryCleanupCheckpointMode();
      const rows = tdb.pragma(`wal_checkpoint(${mode})`);
      checkpoint = { ok: true, mode, rows };
    } catch (e) {
      checkpoint = { ok: false, error: e.message };
    }

    const finalStats = telemetryCleanupCandidateStats(tdb, policy, now);
    const result = {
      run_id: runId,
      dry_run: false,
      source,
      status: 'success',
      policy,
      candidates: initialStats,
      changed,
      remaining_candidates: finalStats,
      checkpoint,
    };
    finishRun.run(telemetrySqlDateTime(), 'success', telemetryStringify(result), telemetryStringify(checkpoint), null, runId);
    return result;
  } catch (e) {
    const errorStats = { candidates: initialStats, error: e.message };
    finishRun.run(telemetrySqlDateTime(), 'error', telemetryStringify(errorStats), telemetryStringify({ ok: false }), e.message, runId);
    throw e;
  }
}

function parseFeedbackReport(row) {
  if (!row) return null;
  return {
    ...row,
    actionable_score: Number(row.actionable_score || 0),
    triage_result: telemetryJson(row.triage_result, {}),
    evidence_manifest: telemetryJson(row.evidence_manifest, {}),
    context_previews: telemetryJson(row.context_previews, []),
    attachments: telemetryJson(row.attachments, []),
  };
}

function normalizeFeedbackEnvelope(body = {}, req) {
  if (!body || typeof body !== 'object' || !body.feedback || typeof body.feedback !== 'object') {
    throw feedbackHttpError('Feedback envelope required', 400, 'feedback_envelope_required');
  }
  const feedback = body.feedback;
  const installId = cleanTelemetryText(body.id || body.install_id || '', 160);
  if (!/^[A-Za-z0-9_.:-]{8,160}$/.test(installId)) {
    throw feedbackHttpError('Valid install id required', 400, 'install_id_required');
  }
  const machineBucket = typeof body.machine === 'string' && /^[a-f0-9]{12,64}$/i.test(body.machine)
    ? body.machine.toLowerCase().slice(0, 64)
    : null;
  if (!machineBucket) {
    throw feedbackHttpError('Valid machine bucket required', 400, 'machine_required');
  }
  const user = body.user && typeof body.user === 'object' ? body.user : {};
  const ownerNameHash = typeof user.owner_name_hash === 'string' && /^[a-f0-9]{12,64}$/i.test(user.owner_name_hash)
    ? user.owner_name_hash.toLowerCase().slice(0, 64)
    : null;
  const ownerName = typeof user.owner_name === 'string'
    ? cleanTelemetryText(user.owner_name, 200).replace(/[\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim()
    : null;
  const feedbackId = cleanTelemetryText(feedback.id || '', 160);
  if (!/^[A-Za-z0-9_.:-]{4,160}$/.test(feedbackId)) {
    throw feedbackHttpError('Valid feedback id required', 400, 'feedback_id_required');
  }
  const consent = cleanTelemetryEnum(feedback.consent_level, FEEDBACK_REMOTE_CONSENTS, '');
  if (!consent) {
    throw feedbackHttpError('Remote feedback consent required', 400, 'feedback_consent_required');
  }
  const title = cleanTelemetryText(feedback.title, 220);
  const description = cleanTelemetryText(feedback.description_text, 30000);
  if (!title.trim() && !description.trim()) {
    throw feedbackHttpError('Feedback title or description required', 400, 'feedback_content_required');
  }
  const normalizedFeedback = {
    ...feedback,
    id: feedbackId,
    title,
    description_text: description,
    consent_level: consent === 'anonymous_aggregate' ? 'maintainer_report' : consent,
  };
  const identityKey = feedbackIdentityKey(installId, machineBucket);
  return {
    feedback: normalizedFeedback,
    installId,
    machineBucket,
    ownerNameHash,
    ownerName,
    feedbackId,
    identityKey,
    contentHash: feedbackContentHash(normalizedFeedback),
    version: cleanTelemetryText(body.v || body.version || '', 80),
    os: cleanTelemetryText(body.os || '', 80),
    node: cleanTelemetryText(body.node || body.node_version || '', 80),
  };
}

function storeFeedbackReport(tdb, envelope, req) {
  const { feedback, installId, machineBucket, ownerNameHash, ownerName, feedbackId } = envelope;
  const clientIp = telemetryClientIp(req);
  const ipTrust = envelope.ipTrust || { trusted: false, first_seen: '' };
  const trustedClientIp = ipTrust.trusted ? clientIp : null;
  const type = cleanTelemetryEnum(feedback.type, FEEDBACK_ALLOWED_TYPES, 'other');
  const severity = cleanTelemetryEnum(feedback.severity, FEEDBACK_ALLOWED_SEVERITIES, 'medium');
  const status = cleanTelemetryEnum(feedback.status, FEEDBACK_ALLOWED_STATUS, 'submitted');
  const consent = cleanTelemetryEnum(feedback.consent_level, FEEDBACK_REMOTE_CONSENTS, 'maintainer_report');
  const contextPreviews = Array.isArray(feedback.context_previews) && consent === 'diagnostic_bundle'
    ? feedback.context_previews.slice(0, 12).map((item) => ({
      kind: cleanTelemetryText(item.kind, 80),
      label: cleanTelemetryText(item.label, 160),
      sensitivity: cleanTelemetryText(item.sensitivity, 40),
      content_preview: cleanTelemetryText(item.content_preview, 6000),
    }))
    : [];
  const attachments = Array.isArray(feedback.attachments)
    ? feedback.attachments.slice(0, 24).map((item) => ({
      kind: cleanTelemetryText(item.kind, 80),
      filename: cleanTelemetryText(item.filename, 512),
      mime_type: cleanTelemetryText(item.mime_type, 80),
      redacted: Boolean(item.redacted),
    }))
    : [];

  const upsertInstall = tdb.prepare(`
    INSERT INTO telemetry_installs (install_id, version, os, node_version, ip, machine_bucket, owner_name_hash, owner_name, event_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
    ON CONFLICT(install_id) DO UPDATE SET
      last_seen = datetime('now'),
      version = excluded.version,
      os = excluded.os,
      node_version = excluded.node_version,
      ip = COALESCE(excluded.ip, telemetry_installs.ip),
      machine_bucket = COALESCE(excluded.machine_bucket, telemetry_installs.machine_bucket),
      owner_name_hash = COALESCE(excluded.owner_name_hash, telemetry_installs.owner_name_hash),
      owner_name = COALESCE(excluded.owner_name, telemetry_installs.owner_name),
      event_count = telemetry_installs.event_count + 1
  `);
  const upsertFeedback = tdb.prepare(`
    INSERT INTO feedback_reports (
      feedback_id, install_id, machine_bucket, version, os, node_version, source, type, status,
      severity, title, description_text, consent_level, ctm_session_id, agent_session_id,
      project_path, git_branch, model_provider, model_id, actionable_score, triage_summary,
      triage_result, evidence_manifest, context_previews, attachments, client_created_at,
      submitted_at, ip, ip_trusted, ip_first_seen, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(feedback_id) DO UPDATE SET
      install_id = excluded.install_id,
      machine_bucket = excluded.machine_bucket,
      version = excluded.version,
      os = excluded.os,
      node_version = excluded.node_version,
      source = excluded.source,
      type = excluded.type,
      status = excluded.status,
      severity = excluded.severity,
      title = excluded.title,
      description_text = excluded.description_text,
      consent_level = excluded.consent_level,
      ctm_session_id = excluded.ctm_session_id,
      agent_session_id = excluded.agent_session_id,
      project_path = excluded.project_path,
      git_branch = excluded.git_branch,
      model_provider = excluded.model_provider,
      model_id = excluded.model_id,
      actionable_score = excluded.actionable_score,
      triage_summary = excluded.triage_summary,
      triage_result = excluded.triage_result,
      evidence_manifest = excluded.evidence_manifest,
      context_previews = excluded.context_previews,
      attachments = excluded.attachments,
      client_created_at = excluded.client_created_at,
      submitted_at = excluded.submitted_at,
      ip = excluded.ip,
      ip_trusted = excluded.ip_trusted,
      ip_first_seen = excluded.ip_first_seen,
      updated_at = datetime('now')
  `);
  const insertEvent = tdb.prepare(
    'INSERT INTO telemetry_events (install_id, version, os, node_version, event, meta, client_ts, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const version = cleanTelemetryText(envelope.feedbackEnvelopeVersion || envelope.version || envelope.v || '', 80);
  const osName = cleanTelemetryText(envelope.os || '', 80);
  const nodeVersion = cleanTelemetryText(envelope.node || envelope.node_version || '', 80);
  const eventMeta = {
    feedback_id: feedbackId,
    type,
    status,
    severity,
    consent_level: consent,
    has_context_previews: contextPreviews.length > 0,
    attachments: attachments.length,
    source: cleanTelemetryText(feedback.source || 'ctm-feedback', 80),
  };
  const run = tdb.transaction(() => {
    upsertInstall.run(installId, version, osName, nodeVersion, trustedClientIp, machineBucket, ownerNameHash, ownerName || null);
    upsertFeedback.run(
      feedbackId,
      installId,
      machineBucket,
      version,
      osName,
      nodeVersion,
      cleanTelemetryText(feedback.source || 'ctm-feedback', 80),
      type,
      status,
      severity,
      cleanTelemetryText(feedback.title, 220),
      cleanTelemetryText(feedback.description_text, 30000),
      consent,
      cleanTelemetryText(feedback.ctm_session_id, 160),
      cleanTelemetryText(feedback.agent_session_id, 160),
      cleanTelemetryText(feedback.project_path, 1024),
      cleanTelemetryText(feedback.git_branch, 256),
      cleanTelemetryText(feedback.model_provider, 120),
      cleanTelemetryText(feedback.model_id, 256),
      Number(feedback.actionable_score || 0) || 0,
      cleanTelemetryText(feedback.triage_summary, 2000),
      telemetryStringify(feedback.triage_result, {}),
      telemetryStringify(feedback.evidence_manifest, {}),
      telemetryStringify(contextPreviews, []),
      telemetryStringify(attachments, []),
      cleanTelemetryText(feedback.created_at, 80),
      cleanTelemetryText(feedback.submitted_at, 80),
      trustedClientIp,
      ipTrust.trusted ? 1 : 0,
      ipTrust.first_seen || ''
    );
    insertEvent.run(installId, version, osName, nodeVersion, 'ctm_feedback_shared', telemetryStringify(eventMeta), Date.now(), trustedClientIp);
  });
  run();
  return { feedback_id: feedbackId, install_id: installId };
}

// The dependency object http/telemetry-api.js's handleTelemetryApi destructures.
function telemetryApiDeps() {
  return {
    cleanTelemetryText,
    errorSink,
    feedbackIdentityKey,
    getTelemetryDb,
    getTelemetryStorageStatus,
    observeFeedbackIp,
    parseFeedbackReport,
    parseTelemetryDays,
    parseTelemetryLimit,
    parseTelemetryOffset,
    runTelemetryCleanup,
    telemetryAdminAuth,
    telemetryAggregateArchivedEvents,
    telemetryClientIp,
    telemetryEmbeddingFeatureAdoption,
    telemetryErrorGroupsSince,
    telemetryEventsByTypeSince,
    telemetryParamEnabled,
    telemetryPrefixUpperBound,
    telemetrySetDifferenceSize,
    telemetrySetIntersectionSize,
    telemetrySinceDateTime,
  };
}

// The telemetry-DB half of http/feedback-api.js's deps (POST .../feedback/submit). The full agent adds
// its brain handles for the brain-backed feedback routes; the slim server passes none.
function feedbackSubmitDeps() {
  return {
    dedupeFeedbackReport,
    enforceFeedbackRateLimit,
    FEEDBACK_BODY_MAX_BYTES,
    getTelemetryDb,
    normalizeFeedbackEnvelope,
    observeFeedbackIp,
    storeFeedbackReport,
    telemetryClientIp,
  };
}

// Closes the process-wide handle (slim server shutdown, tests). The next getTelemetryDb() reopens it.
function closeTelemetryDb() {
  if (!telemetryDb) return;
  const db = telemetryDb;
  telemetryDb = null;
  db.close();
}

module.exports = {
  DATA_DIR,
  TELEMETRY_DB_PATH,
  FEEDBACK_BODY_MAX_BYTES,
  getTelemetryDb,
  closeTelemetryDb,
  _getTelemetryMigrationRunner,
  _openTelemetryDb,
  _peekTelemetryDbForTests: () => telemetryDb,
  telemetryClientIp,
  cleanTelemetryText,
  feedbackIdentityKey,
  observeFeedbackIp,
  enforceFeedbackRateLimit,
  dedupeFeedbackReport,
  telemetrySinceDateTime,
  parseTelemetryDays,
  parseTelemetryLimit,
  parseTelemetryOffset,
  telemetryParamEnabled,
  telemetryAdminAuth,
  isTelemetryCleanupLive,
  telemetryPrefixUpperBound,
  telemetryAggregateArchivedEvents,
  telemetryEventsByTypeSince,
  telemetryErrorGroupsSince,
  telemetrySetIntersectionSize,
  telemetrySetDifferenceSize,
  telemetryEmbeddingFeatureAdoption,
  getTelemetryStorageStatus,
  runTelemetryCleanup,
  parseFeedbackReport,
  normalizeFeedbackEnvelope,
  storeFeedbackReport,
  telemetryApiDeps,
  feedbackSubmitDeps,
};
