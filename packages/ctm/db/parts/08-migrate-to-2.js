const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const pquickCheck = require('./02-quick-check');
const writeLock = require('./03-write-lock');
const migrateTo = require('./05-migrate-to');
const currentHosted = require('./06-current-hosted');
// machines.peer_json's reader. LOCAL on purpose (node:crypto only, never a require of
// lib/peer-identity.js): db.js's forward closure is ratcheted by tools/test-reach-lint.js and this part
// is inside it. The rule mirrors the writer (db/parts/14-record-sync.js `_normalizeMemberKey`,
// `_normalizeRelayOrigins`) and the peer lane's own lib/peer-identity.js — the same shape
// `_machineLanTls`/`_normalizeLanTls` already have across these two files.
const crypto = require('node:crypto');
const PEER_RELAY_ORIGINS_MAX = 4;
// The reach
// mark's ONE spelling and normalizer, shared with the writer (db/parts/14-record-sync.js) and still
// LOCAL to this family for the same reason the peer_json rules above are — see ./peer-reach-mark.
const { normalizeReach } = require('./peer-reach-mark');
// `last_attempt_at` /
// `last_probe_code` are the ATTEMPT side of a probe (`last_seen_at` carries only the success side), so
// /api/machines can report "we tried at T and the code was X" for a box that has never answered.
const MACHINE_ROW_COLUMNS = 'instance_id, display_name, url, memda_url, enabled, last_seen_at, health, health_detail, created_at, updated_at, urls_json, lan_tls_json, peer_json, last_attempt_at, last_probe_code, record_rev';
const SESSION_DIAGNOSTIC_TOTAL_CAP = 500;
const SESSION_DIAGNOSTIC_PROTECTED_RESERVE = 150;
const SESSION_DIAGNOSTIC_PROTECTED_SQL = `(
  event LIKE 'resume-%' OR event LIKE 'restore-%' OR event LIKE 'terminal-activation-%'
  OR event LIKE 'scrollback-%' OR event LIKE '%-failed' OR event LIKE '%-blocked'
  OR event LIKE 'terminal-fence-%' OR event = 'secondary-push-summary'
  OR event LIKE 'terminal-geometry-%' OR event LIKE 'geometry-focus-owner%'
  OR event = 'terminal-authority-divergence' OR event LIKE 'viewer-roles-%'
  OR event = 'state-sync-client-fault-cleared' OR event = 'state-sync-client-fenced'
  OR event = 'typing-latency-rollup' OR event = 'client-terminal-input-readiness-changed'
  OR event = 'interaction-stall' OR event = 'state-sync-content-superseded'
  OR event = 'client-state-sync-apply-pipeline-stalled'
  -- The pinned-keyframe
  -- stall evidence was pruned by retention before the report quoting it could be
  -- finished. 'state-sync-nack-blocked' also matches '%-blocked' above; named explicitly
  -- so the protected-lane test pins it by name, not by glob.
  OR event = 'state-sync-ack-stall' OR event = 'state-sync-nack-blocked'
  OR event = 'geometry-provenance' OR event = 'geometry-forced-convergence'
  OR event = 'keyframe-req-coalesced' OR event = 'keyframe-request-status'
  OR event = 'ui-refresh-suppress-capped' OR event = 'frame-apply-slow'
  OR event = 'client-state-sync-watchdog' OR event = 'frame-apply-pending-deadline'
  OR event = 'state-sync-ack-suppressed' OR event = 'pty-resize-applied'
  OR event = 'fit-baseline-adopted' OR event = 'state-sync-ack-unverified'
  -- The freeze/wake evidence rows join the protected lane so the storm they
  -- document cannot evict its own explanation. Named explicitly, never a 'client-%' glob.
  -- 'server-memory' rows live under the '__host__' session and are deliberately not added here.
  OR event = 'client-loaf-burst' OR event = 'client-wake-first-tick' OR event = 'client-wake-longtasks'
)`;
const SESSION_DIAGNOSTIC_CLIENT_MEMORY_RESERVE = 96;
const SESSION_DIAGNOSTIC_CLIENT_MEMORY_SQL = `(event = 'client-memory')`;
const SESSION_DIAGNOSTIC_SEAM_RESERVE = 64;
const SESSION_DIAGNOSTIC_SEAM_SQL = `(event = 'client-history-seam-crossing')`;
const SESSION_DIAGNOSTIC_READER_PER_EVENT_RESERVE = 10;
const SESSION_DIAGNOSTIC_READER_SQL = `(event IN ('client-history-reader-scroll-write', 'client-history-reader-chain-advance', 'client-history-page-fetch', 'client-history-reader-parked'))`;



/** `urls_json` is a JSON array of dialable URLs; bad JSON reads as [] (never throws). */
function _machineUrls(value) {
  try { const parsed = JSON.parse(String(value || '[]')); return Array.isArray(parsed) ? parsed.map((u) => String(u || '')).filter(Boolean) : []; }
  catch { return []; } // expected: a hand-edited/garbled column must not break every machine list
}

/**
 * `lan_tls_json` is the
 * member's LAN TLS advertisement `{ fingerprint, spki?, urls:[…] }`; an absent/garbled column — or one
 * whose fingerprint/urls do not validate — reads as null (never throws).
 * The optional `spki` rides the same read, and a present-but-malformed value is dropped
 * (the block keeps its fingerprint, so a legacy row reads exactly as before).
 */
function _machineLanTls(value) {
  try {
    const parsed = JSON.parse(String(value || ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const fingerprint = String(parsed.fingerprint || '');
    if (!/^[0-9a-f]{64}$/.test(fingerprint)) return null;
    const urls = (Array.isArray(parsed.urls) ? parsed.urls : []).map((u) => String(u || '')).filter(Boolean);
    if (!urls.length) return null;
    // The SPKI pin rides beside the fingerprint; a malformed
    // one is dropped so the row degrades to fingerprint-only (dual accept), never to a broken pin.
    const spki = String(parsed.spki || '').toLowerCase();
    return { fingerprint, ...(/^[0-9a-f]{64}$/.test(spki) ? { spki } : {}), urls };
  } catch {
    return null; // expected: a hand-edited/garbled column must not break every machine list
  }
}

/**
 * `peer_json` is the member's identity
 * advertisement `{ memberKey, relayOrigins:[…], relayVerified?, relayForbidden? }`; an absent/garbled
 * column — or one whose memberKey is not an Ed25519 SPKI public key — reads as null (never throws). A
 * key with no origins is a readable row: origins are candidates, the key is the identity.
 */
function _machinePeer(value) {
  try {
    const parsed = JSON.parse(String(value || ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const memberKey = String(parsed.memberKey || '').trim();
    const hasMemberKey = _isEd25519MemberKey(memberKey);
    // The identity-change stamp `{ observedInstanceId,
    // observedAt }` that db/parts/14-record-sync.js `recordMachineProbe` json_patches into
    // peer_json when a probe meets a DIFFERENT id. Carry it additively, exactly like
    // relayVerified/relayForbidden/encKey below: a row written with the stamp reads it back, and a
    // row without one keeps its byte-for-byte old shape. It is BOTH-or-nothing — a non-empty id
    // (<=160 chars, the writer's own cap) AND a finite positive clock — so a half-stamp names no
    // machine. `session-context-locator.js skipReasonOf` and `machine-labels.js` read
    // `row.peer.observedInstanceId`, so a stamp-only row (no valid memberKey: the rotated box's key
    // was never repinned) must still read back a peer object carrying the stamp — a null here is
    // exactly the dropped-id bug.
    const observedInstanceId = typeof parsed.observedInstanceId === 'string'
      ? parsed.observedInstanceId.trim().slice(0, 160)
      : '';
    const observedAt = Math.trunc(Number(parsed.observedAt));
    const hasStamp = observedInstanceId.length > 0 && Number.isFinite(observedAt) && observedAt > 0;
    if (!hasMemberKey && !hasStamp) return null;
    // Carry the self-probe stamp
    // additively, mirroring db/parts/14-record-sync.js `_normalizeRelayVerified`. A row written
    // without one reads back its byte-for-byte two-field shape.
    const relayVerified = _relayVerified(parsed.relayVerified);
    // The same additive, true-only rule for the own-machine refusal
    // self-report, mirroring db/parts/14-record-sync.js `_peerJsonOf`, so a stored `relayForbidden:
    // true` reaches the reach report — and a row without it reads back exactly as before.
    const relayForbidden = parsed.relayForbidden === true;
    // Carry the member encryption
    // key pair additively, both-or-nothing, mirroring db/parts/14-record-sync.js `_peerJsonOf`, so a
    // stored encKey survives this reader and a row written without one reads back its exact old shape.
    const encKey = typeof parsed.encKey === 'string' ? parsed.encKey.trim() : '';
    const encKeySig = typeof parsed.encKeySig === 'string' ? parsed.encKeySig.trim() : '';
    // The member's reach mark rides the same additive, present-only rule as the two keys
    // above, mirroring the writer (db/parts/14-record-sync.js `_peerJsonOf`). A row stored without one
    // reads back its exact old shape.
    const reach = _machineReach(value);
    return {
      // A stamp-only peer has NO key: OMIT `memberKey` rather than emit an empty string, so every
      // memberKey-truthy consumer (`peer-identity.js _rosterKeyFor`, `member-peer-probe.js
      // peerKeyOf`, `hub-bridge-peer.js _hasKey`, `fleet-demand-probe.js isPeerRelayOnlyRow`) keeps
      // reading "no key" — the same answer they gave when this row read back null.
      ...(hasMemberKey ? { memberKey } : {}),
      relayOrigins: _relayOrigins(parsed.relayOrigins),
      ...(hasStamp ? { observedInstanceId, observedAt } : {}),
      ...(encKey && encKeySig ? { encKey, encKeySig } : {}),
      ...(relayVerified ? { relayVerified } : {}),
      ...(relayForbidden ? { relayForbidden: true } : {}),
      ...(reach ? { reach } : {}),
    };
  } catch {
    return null; // expected: a hand-edited/garbled column must not break every machine list
  }
}

/**
 * `peer_json`'s reach mark, read on its OWN (never through
 * `_machinePeer`, which answers null for a row with no usable memberKey — the mark must survive that
 * too, since it is exactly the row a reader must not dial). Only the one value this build implements
 * is returned (see ./peer-reach-mark; anything else — never echoed, never a partial match). A garbled
 * column reads '' rather than throwing, like every other reader in this family.
 */
function _machineReach(value) {
  try {
    const parsed = JSON.parse(String(value || ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
    return normalizeReach(parsed.reach);
  } catch {
    return ''; // expected: a hand-edited/garbled column carries no mark
  }
}

/** The self-probe stamp `{ ok, at, code }`, or null — the reader side of the stamp. */
function _relayVerified(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  if (!source) return null;
  if (typeof source.ok !== 'boolean') return null;
  const at = Math.trunc(Number(source.at));
  const code = typeof source.code === 'string' ? source.code.trim().slice(0, 60) : '';
  if (!Number.isFinite(at) || at < 0 || !code) return null;
  return { ok: source.ok, at, code };
}

/** base64 of an Ed25519 SPKI public key (the writer's `_normalizeMemberKey`, reader side). */
function _isEd25519MemberKey(value) {
  if (!value) return false;
  try {
    return crypto.createPublicKey({ key: Buffer.from(value, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType === 'ed25519';
  } catch {
    return false; // expected: an unparseable key is not a key — the row advertises nothing
  }
}

/** `https:` origins only, each equal to its own `.origin`, de-duplicated, at most four. */
function _relayOrigins(value) {
  const origins = [];
  for (const raw of Array.isArray(value) ? value : []) {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text || origins.includes(text)) continue;
    let parsed = null;
    try {
      parsed = new URL(text);
    } catch {
      continue; // expected: a non-URL origin is not an origin
    }
    if (parsed.protocol !== 'https:' || parsed.origin !== text) continue;
    origins.push(text);
    if (origins.length >= PEER_RELAY_ORIGINS_MAX) break;
  }
  return origins;
}

function _machineRow(row = {}) {
  return {
    instanceId: String(row.instance_id || ''),
    displayName: String(row.display_name || ''),
    url: String(row.url || ''),
    memdaUrl: String(row.memda_url || ''),
    enabled: Number(row.enabled || 0) || 0,
    lastSeenAt: Number(row.last_seen_at || 0) || 0,
    // The last probe ATTEMPT's hub clock and outcome code ('' after a success). 0/'' is
    // "never probed", which is what a freshly registered row reads.
    lastAttemptAt: Number(row.last_attempt_at || 0) || 0,
    lastProbeCode: String(row.last_probe_code || ''),
    health: String(row.health || 'unknown'),
    healthDetail: String(row.health_detail || ''),
    createdAt: String(row.created_at || ''),
    updatedAt: String(row.updated_at || ''),
    urls: _machineUrls(row.urls_json),
    lanTls: _machineLanTls(row.lan_tls_json),
    peer: _machinePeer(row.peer_json),
    // The row's reach mark, read from the SAME column as the peer block but
    // independently of it (see `_machineReach`), so a marked row reads back marked even when the block
    // itself is not readable. Omitted entirely for a row with no mark — its bytes are unchanged.
    ...(_machineReach(row.peer_json) ? { reach: _machineReach(row.peer_json) } : {}),
    // The revision of
    // the record whose address facts this row holds; 0 = legacy/unversioned. The merge rule's reader
    // (lib/population-directory.js `applyMemberUpsert`) compares an incoming rev against this.
    recordRev: Number(row.record_rev || 0) || 0,
  };
}

/** Read the hub machine registry. Pre-boot/pre-migration reads return [] rather than throwing. */
function listMachineRows() {
  try {
    const d = currentHosted._machinesDb();
    // An old database gains lan_tls_json on first read (the ensure-only, no-ladder-step rule),
    // so the SELECT below never races a missing column. machines.peer_json is added the same way.
    currentHosted.ensureMachineLanTls(d);
    currentHosted.ensureMachinePeer(d);
    // The same ensure-only rule for machines.record_rev, so the SELECT above never races a
    // missing column on a database written before this change.
    currentHosted.ensureMachineRecordRev(d);
    // The same ensure-only rule for machines.last_attempt_at/last_probe_code, so the SELECT
    // above never races a missing column on a database that has not probed yet. Without it the read
    // throws `no such column: last_attempt_at` and the catch below reports NO machines at all — the
    // exact vanishing act this change removes. Inline require, like the v63 ensure below.
    require('../../lib/migrations/v74-machine-probe-attempts').ensureMachineProbeAttempts(d);
    return d.prepare(`SELECT ${MACHINE_ROW_COLUMNS} FROM machines ORDER BY instance_id ASC`)
      .all()
      .map(_machineRow);
  } catch {
    return []; // expected: the machines table does not exist yet (pre-boot handle)
  }
}

function _machineSelfRow(row) {
  return {
    displayName: String((row && row.display_name) || ''),
    favorite: Number((row && row.favorite) || 0) || 0,
    hidden: Number((row && row.hidden) || 0) || 0, outboundOnly: Number((row && row.outbound_only) || 0) || 0,
    updatedAt: Number((row && row.updated_at) || 0) || 0,
  };
}

/**
 * This
 * machine's OWN settings. Exactly one row (id = 1); a missing row reads as the defaults, so no
 * seeding step is needed. lib/machine-self.js caches this so the manifest path never hits the DB.
 */
function getMachineSelf() {
  try {
    const d = currentHosted._machinesDb(); require('../../lib/migrations/v63-machine-self-outbound-only').ensureMachineSelfOutboundOnly(d);
    // The same ensure-only rule for the box's own stable uuid (v102-box-identity, no ladder step),
    // so the SELECT below never races a missing column on a database written before this change.
    require('../../lib/migrations/v102-box-identity').ensureMachineSelfBoxUuid(d);
    const row = d.prepare('SELECT display_name, favorite, hidden, outbound_only, updated_at FROM machine_self WHERE id = 1').get();
    return _machineSelfRow(row);
  } catch {
    return _machineSelfRow(null); // expected: machine_self does not exist yet (pre-boot/pre-migration)
  }
}

/**
 * The live set — unspent and unexpired as of `at`. Ordered oldest-first so the 3-offer ceiling is
 * deterministic. Pre-boot/pre-migration reads return [] rather than throwing (house read rule).
 */
function listLivePairingOffers({ at = 0 } = {}) {
  try {
    const d = currentHosted._machinesDb();
    return d.prepare(`
      SELECT id, code_hash, created_at, expires_at
      FROM machine_pairing_offers
      WHERE redeemed_at IS NULL AND expires_at > ?
      ORDER BY created_at ASC
    `).all(Math.trunc(Number(at) || 0)).map((row) => ({
      id: String(row.id || ''),
      codeHash: String(row.code_hash || ''),
      createdAt: Number(row.created_at) || 0,
      expiresAt: Number(row.expires_at) || 0,
    }));
  } catch {
    return []; // expected: machine_pairing_offers does not exist yet (pre-boot / pre-migration)
  }
}

/** Oldest first — the wire order. Pre-migration reads return [] rather than throwing. */
function listHostSamples({ sinceMs = 0, limit = 1440 } = {}) {
  try {
    const d = currentHosted._machinesDb();
    return d.prepare('SELECT at, sample_json FROM host_samples WHERE at >= ? ORDER BY at ASC LIMIT ?')
      .all(Math.trunc(Number(sinceMs) || 0), Math.max(1, Math.trunc(Number(limit) || 1440)));
  } catch {
    return []; // expected: host_samples does not exist yet (pre-boot handle)
  }
}

/**
 * Schema v12: durable smart-routing manager state.
 *
 * Option 4 needs two server-owned pieces of state: a narrow per-session summary
 * cache for restored/idle sessions, and per-Memda-session routing preferences
 * that survive restart and work from every client, not just desktop localStorage.
 */
function migrateToV12() {
  return S._migrateToV12Impl({
    getDb: syncOutbox.getDb, setSchemaVersion: migrateTo.setSchemaVersion,
    ensureSmartRoutingSummaryTables: migrateTo._ensureSmartRoutingSummaryTables,
    ensureSessionModelPreferenceRoutingColumns: migrateTo._ensureSessionModelPreferenceRoutingColumns,
  });
}

/**
 * Schema v11: link a converted Claude Desktop conversation to its resumable Claude Code
 * fork. A read-only Desktop conversation can be snapshot-and-forked into a real Code session
 * (see lib/claude-desktop-sessions.js materializeForkTranscript); we record the originating
 * Desktop uuid on the fork's agent_sessions row so the same conversation is never offered for
 * conversion twice — the sidebar shows "Resume fork" instead. Idempotent via PRAGMA pre-check.
 */
function migrateToV11() {
  return S._migrateToV11Impl({ getDb: syncOutbox.getDb, setSchemaVersion: migrateTo.setSchemaVersion });
}

/**
 * Schema v10: Drop the dormant `scrollback_log` table.
 *
 * Scrollback moved off SQLite to per-session snapshot files
 * (lib/scrollback-snapshot-store.js). The table was the last high-frequency
 * per-session DB-lock writer; it is now written by nothing and read only by
 * vestigial (table-existence-guarded) paths. Dropping it reclaims its rows
 * (~tens of MB on an active install) and removes the table for good. Idempotent
 * via DROP TABLE IF EXISTS. We do NOT VACUUM here — a full VACUUM on a large DB
 * (esp. on network-synced storage) is expensive; the freed pages are reused.
 */
function migrateToV10() {
  return S._migrateToV10Impl({ getDb: syncOutbox.getDb, setSchemaVersion: migrateTo.setSchemaVersion });
}

/**
 * Schema v7: Persist provider-native thread lineage on agent_sessions.
 *
 * Codex stores subagent threads as normal rollout JSONL files, with parentage in
 * session_meta. If CTM drops that metadata, recent-session indexing treats every
 * subagent rollout as a standalone CTM tab. Keep the provider-native lineage on
 * agent_sessions so catalog/search code can distinguish top-level sessions from
 * child threads without title/path heuristics.
 */
function migrateToV7() {
  return S._migrateToV7Impl({
    getDb: syncOutbox.getDb, setSchemaVersion: migrateTo.setSchemaVersion,
    normalizeAgentThreadLineage: syncOutbox._normalizeAgentThreadLineage,
  });
}

function _isProviderChildAgentSessionRow(row = {}) {
  const provider = String(row.provider || '').trim().toLowerCase();
  const threadSource = String(row.thread_source || row.threadSource || '').trim().toLowerCase();
  const parentAgentSessionId = String(
    row.parent_agent_session_id
    || row.parentAgentSessionId
    || row.parent_thread_id
    || row.parentThreadId
    || ''
  ).trim();
  return provider === 'codex' && threadSource === 'subagent' && !!parentAgentSessionId;
}

function listProviderChildAgentOwnerMappings() {
  const { queryProviderChildAgentOwnerMappings } = require('../../lib/all-sessions-query');
  return queryProviderChildAgentOwnerMappings(writeLock.getDomainDb('core'));
}

/**
 * Schema v6: Persist session-scoped model preferences.
 *
 * startup_tasks.model_id is a restore hint and intentionally has no provider
 * identity. Memda session model changes need a CTM-owned durable preference so
 * one tab's model switch cannot mutate Memda global defaults or another tab.
 */
function migrateToV6() {
  return S._migrateToV6Impl({ getDb: syncOutbox.getDb, setSchemaVersion: migrateTo.setSchemaVersion });
}

/**
 * Schema v5: Add observable title provenance/status fields.
 *
 * These are additive and nullable/default-empty so existing databases and old
 * rows remain valid. ctm_sessions.title/user_renamed keep their old contract.
 */
function migrateToV5() {
  return S._migrateToV5Impl({ getDb: syncOutbox.getDb, setSchemaVersion: migrateTo.setSchemaVersion });
}

/**
 * Schema v4: preserve provider resume aliases separately from canonical
 * agent_session_id. Codex can resume by a thread id whose rollout filename
 * contains the actual JSONL agent id; agent_session_id must stay tied to the
 * JSONL filename while provider_resume_id stores the resumable alias.
 */
function migrateToV4() {
  return S._migrateToV4Impl({ getDb: syncOutbox.getDb, setSchemaVersion: migrateTo.setSchemaVersion });
}

/**
 * Schema v3: Add multi-tier title-fallback columns to agent_sessions.
 *
 * Columns added (all nullable TEXT):
 *   - last_user_content     — text of the most recent user message
 *   - first_assistant_text  — first non-empty assistant text reply
 *   - rename_name           — value captured from a `/rename X` user command
 *
 * agent_sessions is the live-ingest source of truth populated by provider
 * detection/import and consumed by pickDisplayTitle.
 *
 * Idempotent: pre-checks each column against PRAGMA table_info.
 *
 * Ported from upstream claude-code-history-viewer v1.11.0.
 */
function migrateToV3() {
  return S._migrateToV3Impl({ getDb: syncOutbox.getDb, setSchemaVersion: migrateTo.setSchemaVersion });
}

/**
 * Schema v2: Add `slug` column to agent_sessions, backfill from JSONL first
 * rows, and run a one-shot crosslink repair that unlinks agent_sessions
 * whose slug differs from their claimed ctm_session's canonical slug (and
 * whose file doesn't pass prefix-copy lineage).
 *
 * Idempotent: a pre-check on the slug column short-circuits re-runs.
 * Backward-compat: JSONLs without a slug field are left with slug='' — the
 * relink code refuses rather than cross-linking when slug is absent.
 */
function migrateToV2() {
  return S._migrateToV2Impl({ getDb: syncOutbox.getDb, setSchemaVersion: migrateTo.setSchemaVersion });
}

/**
 * Schema v1: Split `sessions` into `ctm_sessions` + `agent_sessions`
 * - Rename session_id to ctm_session_id in dependent tables
 * - Rename claude_session_id to agent_session_id in startup_tasks
 * - Rename claude_project_dir to agent_project_dir in startup_tasks
 * - Drop session_index, session_titles (redundant)
 */
function migrateToV1() {
  return S._migrateToV1Impl({
    getDb: syncOutbox.getDb, setSchemaVersion: migrateTo.setSchemaVersion,
    getCurrentDbPath: () => S.currentDbPath,
    quoteSqlString: pquickCheck._quoteSqlString,
  });
}

function createV1Tables() {
  return S._createV1TablesImpl(syncOutbox.getDb);
}

// --- Settings CRUD ---
function getSetting(key, defaultValue) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const row = syncOutbox.getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key);
  const value = row ? JSON.parse(row.value) : defaultValue;
  S._settingsShadow.recordRead('getSetting', [key, defaultValue], value, { primaryStart });
  return value;
}

function getBackupDirInfo() {
  let configured = '';
  try {
    if (S.db && writeLock._tableExists('settings')) configured = getSetting('backup_dir', '') || '';
  } catch {}
  return {
    backup_dir: S.BACKUP_DIR,
    default_backup_dir: S.DEFAULT_BACKUP_DIR,
    configured_backup_dir: configured,
    source: configured ? 'settings' : (process.env.CTM_BACKUP_DIR ? 'env' : 'default'),
  };
}
function _applyPersistedBackupRetentionSetting() {
  try {
    if (!S.db || !writeLock._tableExists('settings')) return;
    syncOutbox.setBackupRetentionDays(getSetting(S.backupRetention.BACKUP_RETENTION_SETTING_KEY, null));
  } catch (e) {
    console.error('[db] Backup retention setting ignored:', e.message);
  }
}

function getSettingsByPrefix(prefix) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const rows = syncOutbox.getDb().prepare('SELECT key, value FROM settings WHERE key LIKE ?').all(prefix + '%').map(row => ({
    key: row.key,
    value: JSON.parse(row.value),
  }));
  S._settingsShadow.recordRead('getSettingsByPrefix', [prefix], rows, { primaryStart });
  return rows;
}

// The lead-policy / wake / stop-compact evidence rows match
// NONE of SESSION_DIAGNOSTIC_PROTECTED_SQL, so they sit in the 500-row unprotected pool and can be
// evicted by ordinary render telemetry — a small window of such rows can drain to near zero. They are the only evidence for the
// token-burn readouts, so they get their own lane: bounded by AGE (7 days
// — the retention those readouts need) and capped at the newest
// SESSION_DIAGNOSTIC_LEAD_POLICY_PER_EVENT_RESERVE rows per (session, event) so a wake storm
// cannot grow the lane without bound. This lane's own 7-day retention is already well above the
// 500-row total cap, which is WHY it is excluded from trimUnprotected rather than sharing its
// budget (see the note on trimUnprotected below).
//
//
// Declared here rather than in the constants block at the top of this file on purpose: that block
// is the emitted file's HEADER, whose declarations the logical-source reader discards unless the
// frozen split plan lists the name (tools/logical-source, `plan.state.pure`) — a new header const
// would be invisible to the source-contract tests that read db.js's logical view. A body
// declaration is emitted like any other statement.
const SESSION_DIAGNOSTIC_LEAD_POLICY_SQL = `(event IN ('lead-wake-decided','lead-policy-applied','stop-compact','stop-compact-skipped'))`;
const SESSION_DIAGNOSTIC_LEAD_POLICY_PER_EVENT_RESERVE = 200;

function _sessionDiagnosticRetentionStatements(d) {
  return {
    // 1) Protected rows keep their OWN reserve — trimmed to the newest
    // SESSION_DIAGNOSTIC_PROTECTED_RESERVE regardless of how much unprotected traffic exists.
    trimProtected: d.prepare(`
      DELETE FROM session_diagnostics
       WHERE session_id = ?
         AND ${SESSION_DIAGNOSTIC_PROTECTED_SQL}
         AND id NOT IN (
           SELECT id FROM session_diagnostics
            WHERE session_id = ? AND ${SESSION_DIAGNOSTIC_PROTECTED_SQL}
            ORDER BY id DESC
            LIMIT ${SESSION_DIAGNOSTIC_PROTECTED_RESERVE}
         )
    `),
    // 2) client-memory rows get their OWN reserve too — a THIRD lane, independent of both
    // the protected reserve above and the unprotected budget below, so a beacon burst can
    // neither evict lifecycle evidence nor get evicted BY generic render telemetry.
    trimClientMemory: d.prepare(`
      DELETE FROM session_diagnostics
       WHERE session_id = ?
         AND ${SESSION_DIAGNOSTIC_CLIENT_MEMORY_SQL}
         AND id NOT IN (
           SELECT id FROM session_diagnostics
            WHERE session_id = ? AND ${SESSION_DIAGNOSTIC_CLIENT_MEMORY_SQL}
            ORDER BY id DESC
            LIMIT ${SESSION_DIAGNOSTIC_CLIENT_MEMORY_RESERVE}
         )
    `),
    // 3) Seam-beacon rows (event 'client-history-seam-crossing') get their OWN reserve too — a
    // FOURTH lane, independent of the protected reserve, the client-memory reserve and the
    // unprotected budget below, so the acceptance evidence of the reader seam designs is never
    // evicted by render telemetry.
    trimSeam: d.prepare(`
      DELETE FROM session_diagnostics
       WHERE session_id = ?
         AND ${SESSION_DIAGNOSTIC_SEAM_SQL}
         AND id NOT IN (
           SELECT id FROM session_diagnostics
            WHERE session_id = ? AND ${SESSION_DIAGNOSTIC_SEAM_SQL}
            ORDER BY id DESC
            LIMIT ${SESSION_DIAGNOSTIC_SEAM_RESERVE}
         )
    `),
    // 4) Reader-beacon rows (the four reader-beacon events in SESSION_DIAGNOSTIC_READER_SQL) get their
    // OWN reserve too — a FIFTH lane, independent of the three above and of the unprotected budget
    // below. Unlike the other lanes it is partitioned PER EVENT (ROW_NUMBER() OVER (PARTITION BY
    // event)), because a page-fetch burst can span many pages: a shared lane would let a page-fetch
    // burst evict the single scroll-write row that names the cause.
    trimReader: d.prepare(`
      DELETE FROM session_diagnostics
       WHERE id IN (
         SELECT id FROM (
           SELECT id, ROW_NUMBER() OVER (PARTITION BY event ORDER BY id DESC) AS rn
             FROM session_diagnostics
            WHERE session_id = ? AND ${SESSION_DIAGNOSTIC_READER_SQL}
         ) WHERE rn > ${SESSION_DIAGNOSTIC_READER_PER_EVENT_RESERVE}
       )
    `),
    // 5) Lead-policy / wake / stop-compact evidence rows get their OWN lane — a SIXTH, bounded by
    // AGE rather than by a count reserve. Two statements, run
    // in this order and both BEFORE trimUnprotected: (a) drop anything older than 7 days, which is
    // the retention the token-burn readouts actually need; (b) cap the lane at the newest
    // SESSION_DIAGNOSTIC_LEAD_POLICY_PER_EVENT_RESERVE rows PER EVENT (the trimReader shape), so a
    // wake storm cannot grow it without bound. `created_at` is TEXT DEFAULT (datetime('now')) —
    // same SQLite format as datetime('now','-7 days'), so `<` compares correctly as text.
    trimLeadPolicyAge: d.prepare(`
      DELETE FROM session_diagnostics
       WHERE session_id = ?
         AND ${SESSION_DIAGNOSTIC_LEAD_POLICY_SQL}
         AND created_at < datetime('now', '-7 days')
    `),
    trimLeadPolicyCount: d.prepare(`
      DELETE FROM session_diagnostics
       WHERE id IN (
         SELECT id FROM (
           SELECT id, ROW_NUMBER() OVER (PARTITION BY event ORDER BY id DESC) AS rn
             FROM session_diagnostics
            WHERE session_id = ? AND ${SESSION_DIAGNOSTIC_LEAD_POLICY_SQL}
         ) WHERE rn > ${SESSION_DIAGNOSTIC_LEAD_POLICY_PER_EVENT_RESERVE}
       )
    `),
    // 6) Unprotected rows (neither protected-lifecycle, client-memory, seam-beacon, reader-beacon,
    // nor lead-policy) are trimmed to whatever budget remains under the TOTAL cap once the
    // (already-trimmed) protected, client-memory, seam and reader rows are accounted for — run
    // AFTER all five trims above so this subquery sees their post-trim counts, not the pre-trim ones.
    //
    // The lead-policy rows are excluded from BOTH halves (so the 500-row pool can never evict them
    // again) and are deliberately NOT subtracted from the budget below: their own lane is
    // age/per-event bounded, and a lane that may hold 200 × 4 = 800 rows cannot be paid for out of
    // a 500-row cap — the subtraction would go negative, and a negative LIMIT in SQLite means NO
    // limit, i.e. the cap would silently stop applying to every unprotected row.
    trimUnprotected: d.prepare(`
      DELETE FROM session_diagnostics
       WHERE session_id = ?
         AND NOT ${SESSION_DIAGNOSTIC_PROTECTED_SQL}
         AND NOT ${SESSION_DIAGNOSTIC_CLIENT_MEMORY_SQL}
         AND NOT ${SESSION_DIAGNOSTIC_SEAM_SQL}
         AND NOT ${SESSION_DIAGNOSTIC_READER_SQL}
         AND NOT ${SESSION_DIAGNOSTIC_LEAD_POLICY_SQL}
         AND id NOT IN (
           SELECT id FROM session_diagnostics
            WHERE session_id = ? AND NOT ${SESSION_DIAGNOSTIC_PROTECTED_SQL} AND NOT ${SESSION_DIAGNOSTIC_CLIENT_MEMORY_SQL} AND NOT ${SESSION_DIAGNOSTIC_SEAM_SQL} AND NOT ${SESSION_DIAGNOSTIC_READER_SQL} AND NOT ${SESSION_DIAGNOSTIC_LEAD_POLICY_SQL}
            ORDER BY id DESC
            LIMIT (${SESSION_DIAGNOSTIC_TOTAL_CAP} - (
              SELECT COUNT(*) FROM session_diagnostics WHERE session_id = ? AND ${SESSION_DIAGNOSTIC_PROTECTED_SQL}
            ) - (
              SELECT COUNT(*) FROM session_diagnostics WHERE session_id = ? AND ${SESSION_DIAGNOSTIC_CLIENT_MEMORY_SQL}
            ) - (
              SELECT COUNT(*) FROM session_diagnostics WHERE session_id = ? AND ${SESSION_DIAGNOSTIC_SEAM_SQL}
            ) - (
              SELECT COUNT(*) FROM session_diagnostics WHERE session_id = ? AND ${SESSION_DIAGNOSTIC_READER_SQL}
            ))
         )
    `),
  };
}

function _sweepSessionDiagnosticsRetention(d, statements, sessionId) {
  statements.trimProtected.run(sessionId, sessionId);
  statements.trimClientMemory.run(sessionId, sessionId);
  statements.trimSeam.run(sessionId, sessionId);
  statements.trimReader.run(sessionId);
  // The lead-policy lane is bounded by AGE and by a per-event cap, so it runs BEFORE
  // trimUnprotected — whose budget subquery deliberately counts only the four lanes above and never
  // this one (see the trimUnprotected note: subtracting a lane that may hold more rows than the
  // total cap would drive its LIMIT negative, and a negative LIMIT means NO limit).
  statements.trimLeadPolicyAge.run(sessionId);
  statements.trimLeadPolicyCount.run(sessionId);
  statements.trimUnprotected.run(sessionId, sessionId, sessionId, sessionId, sessionId, sessionId);
}

// Batched session-metadata writer: apply N agent_sessions file-metadata UPDATEs in ONE
// transaction (one writer-lock acquire / one commit), replacing the per-row UPDATE loop that
// session-metadata-sync ran on the MAIN handle every 30s. Those per-row writes contended with the
// db-owner worker (the serial writer) for the cross-process SQLite write-lock — a source of
// worker saturation. Routed through the worker, they become one queued op instead of a lock fight.
// `entries`:
// [{ agentSessionId, jsonlPath, fileSize, modifiedAt }].
function flushSessionMetadataUpdates(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const prepared = [];
  for (const e of list) {
    if (!e) continue;
    const id = String(e.agentSessionId || '').trim();
    if (!id) continue;
    const size = Number(e.fileSize);
    prepared.push([
      String(e.jsonlPath || ''),
      Number.isFinite(size) ? size : 0,
      String(e.modifiedAt || ''),
      id,
    ]);
  }
  if (!prepared.length) return { updated: 0 };
  // agent_sessions is CORE — flip-aware handle, not the firehose/base getDb().
  const d = writeLock.dbFor('agent_sessions');
  // jsonl_path is COALESCE/NULLIF-guarded, matching every other writer of this column
  // (the agent_sessions upsert and the codex canonical-merge both use
  // `COALESCE(NULLIF(excluded.jsonl_path, ''), agent_sessions.jsonl_path)`). This was the
  // one unguarded site: it wrote `String(e.jsonlPath || '')` straight in, so a single
  // entry with a missing path permanently erased the pointer to a live transcript.
  //
  // Blanking the column while the transcript keeps growing is not recoverable in place: conversation
  // ingest resolves the source through this column, so it freezes partway and every later turn becomes
  // invisible to history until the link is repaired.
  //
  // An empty path means "this entry carries no path", never "erase the one on file".
  // Deliberately clearing a path needs its own statement, not an absent field.
  const upd = d.prepare(
    "UPDATE agent_sessions SET jsonl_path = COALESCE(NULLIF(?, ''), jsonl_path), file_size = ?, modified_at = ?, updated_at = datetime('now') WHERE agent_session_id = ?"
  );
  const txn = d.transaction(() => {
    for (const row of prepared) upd.run(row[0], row[1], row[2], row[3]);
  });
  txn();
  return { updated: prepared.length };
}

// The
// ONE writer for the "link a provider transcript to an agent_session" repair. A resume preflight
// that DERIVED the transcript path (lib/transcript-link.js verified the file really is that
// session's) calls this so the next resume finds the link instead of deriving it again.
//
// The WHERE clause is the safety property: only a row whose jsonl_path is empty (or NULL) is
// touched, so a derived guess can never REPLACE a link someone else recorded -- `updated: 0`
// means "nothing was written", which is the correct answer for a row that is already linked.
function updateAgentSessionTranscriptLink(agentSessionId, jsonlPath) {
  const id = String(agentSessionId || '').trim();
  const p = String(jsonlPath || '').trim();
  if (!id || !p) return { updated: 0 };
  // agent_sessions is CORE -- flip-aware handle, matching every other writer of jsonl_path.
  const result = writeLock.dbFor('agent_sessions').prepare(
    "UPDATE agent_sessions SET jsonl_path = COALESCE(NULLIF(?, ''), jsonl_path), updated_at = datetime('now') WHERE agent_session_id = ? AND COALESCE(jsonl_path, '') = ''",
  ).run(p, id);
  return { updated: result.changes };
}

function listSessionDiagnostics(sessionId, limit = 120) {
  const cleanSessionId = String(sessionId || '').trim();
  if (!cleanSessionId) return [];
  const cap = Math.max(1, Math.min(Number(limit) || 120, 500));
  return writeLock.getDomainDb('telemetry').prepare(`
    SELECT id, session_id, event, details_json, created_at
      FROM session_diagnostics
     WHERE session_id = ?
     ORDER BY id DESC
     LIMIT ?
  `).all(cleanSessionId, cap).reverse().map((row) => {
    let details = {};
    try { details = JSON.parse(row.details_json || '{}') || {}; } catch {}
    return { id: row.id, session_id: row.session_id, event: row.event, created_at: row.created_at, ...details };
  });
}

function _runtimeJsonArray(value) {
  if (Array.isArray(value)) return JSON.stringify(value);
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return JSON.stringify(Array.isArray(parsed) ? parsed : []);
    } catch {}
  }
  return '[]';
}

function _runtimeJsonObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return JSON.stringify(value);
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return JSON.stringify(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
    } catch {}
  }
  return '{}';
}

// Delegates to lib/runtime-task-row-query.js -- see that module's header for why this
// must be the only implementation (the read-pool worker's 'readRuntimeTasks' op shares it).
function _parseRuntimeTask(row) {
  return S.parseRuntimeTaskRow(row);
}

function getRuntimeTask(taskId) {
  const cleanTaskId = String(taskId || '').trim();
  if (!cleanTaskId) return null;
  const row = writeLock.getDomainDb('core').prepare('SELECT * FROM runtime_tasks WHERE task_id = ?').get(cleanTaskId);
  return _parseRuntimeTask(row);
}

function upsertRuntimeTask(task = {}) {
  const taskId = String(task.taskId || task.task_id || '').trim();
  const sessionId = String(task.ctmSessionId || task.ctm_session_id || task.sessionId || '').trim();
  const kind = String(task.kind || 'task').trim() || 'task';
  if (!taskId || !sessionId) return null;
  const now = Date.now();
  const startedAt = Number(task.startedAt || task.started_at || now) || now;
  const updatedAt = Number(task.updatedAt || task.updated_at || startedAt) || startedAt;
  const completedAt = Number(task.completedAt || task.completed_at || 0) || 0;
  const originInstanceId = syncOutbox._hostedToken(task.originInstanceId || task.origin_instance_id || currentHosted._currentHostedInstanceId(), currentHosted._currentHostedInstanceId());
  writeLock.getDomainDb('core').prepare(`
    INSERT INTO runtime_tasks (
      task_id, ctm_session_id, agent_session_id, origin_instance_id, turn_id, kind, status,
      foreground_state, provider, model, worker_scope, started_at, updated_at, completed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(task_id) DO UPDATE SET
      ctm_session_id = excluded.ctm_session_id,
      agent_session_id = excluded.agent_session_id,
      origin_instance_id = CASE
        WHEN COALESCE(runtime_tasks.origin_instance_id, '') = '' THEN excluded.origin_instance_id
        ELSE runtime_tasks.origin_instance_id
      END,
      turn_id = excluded.turn_id,
      kind = excluded.kind,
      status = excluded.status,
      foreground_state = excluded.foreground_state,
      provider = excluded.provider,
      model = excluded.model,
      worker_scope = excluded.worker_scope,
      started_at = MIN(runtime_tasks.started_at, excluded.started_at),
      updated_at = excluded.updated_at,
      completed_at = excluded.completed_at
    WHERE runtime_tasks.ctm_session_id IS NOT excluded.ctm_session_id
       OR runtime_tasks.agent_session_id IS NOT excluded.agent_session_id
       OR runtime_tasks.origin_instance_id IS NOT CASE
         WHEN COALESCE(runtime_tasks.origin_instance_id, '') = '' THEN excluded.origin_instance_id
         ELSE runtime_tasks.origin_instance_id
       END
       OR runtime_tasks.turn_id IS NOT excluded.turn_id
       OR runtime_tasks.kind IS NOT excluded.kind
       OR runtime_tasks.status IS NOT excluded.status
       OR runtime_tasks.foreground_state IS NOT excluded.foreground_state
       OR runtime_tasks.provider IS NOT excluded.provider
       OR runtime_tasks.model IS NOT excluded.model
       OR runtime_tasks.worker_scope IS NOT excluded.worker_scope
       OR runtime_tasks.started_at IS NOT MIN(runtime_tasks.started_at, excluded.started_at)
       OR runtime_tasks.updated_at IS NOT excluded.updated_at
       OR runtime_tasks.completed_at IS NOT excluded.completed_at
  `).run(
    taskId,
    sessionId,
    String(task.agentSessionId || task.agent_session_id || ''),
    originInstanceId,
    String(task.turnId || task.turn_id || ''),
    kind,
    String(task.status || 'running'),
    String(task.foregroundState || task.foreground_state || 'foreground'),
    String(task.provider || ''),
    String(task.model || ''),
    String(task.workerScope || task.worker_scope || ''),
    startedAt,
    updatedAt,
    completedAt
  );
  return getRuntimeTask(taskId);
}

function updateRuntimeTask(taskId, patch = {}) {
  const cleanTaskId = String(taskId || '').trim();
  if (!cleanTaskId) return null;
  const existing = getRuntimeTask(cleanTaskId);
  if (!existing) return null;
  return upsertRuntimeTask({
    ...existing,
    ...patch,
    taskId: cleanTaskId,
    ctmSessionId: patch.ctmSessionId || patch.ctm_session_id || existing.ctmSessionId,
    updatedAt: patch.updatedAt || patch.updated_at || Date.now(),
  });
}

// Delegates to lib/runtime-task-row-query.js (see above).
function listRuntimeTasks(ctmSessionId, opts = {}) {
  return S.listRuntimeTasksFromDb(writeLock.getDomainDb('core'), ctmSessionId, opts);
}

function deleteRuntimeTasksForSession(ctmSessionId, { completedOnly = false } = {}) {
  const cleanSessionId = String(ctmSessionId || '').trim();
  if (!cleanSessionId) return 0;
  const result = completedOnly
    ? writeLock.getDomainDb('core').prepare('DELETE FROM runtime_tasks WHERE ctm_session_id = ? AND completed_at > 0').run(cleanSessionId)
    : writeLock.getDomainDb('core').prepare('DELETE FROM runtime_tasks WHERE ctm_session_id = ?').run(cleanSessionId);
  return result.changes || 0;
}

function completeRuntimeTasksForTurn(ctmSessionId, turnId, patch = {}) {
  const cleanSessionId = String(ctmSessionId || '').trim();
  const cleanTurnId = String(turnId || '').trim();
  if (!cleanSessionId || !cleanTurnId) return 0;
  const terminalStatuses = new Set(['completed', 'failed', 'cancelled', 'stopped', 'blocked', 'no_change', 'read_only']);
  const status = terminalStatuses.has(String(patch.status || '').trim())
    ? String(patch.status).trim()
    : 'stopped';
  const updatedAt = Number(patch.updatedAt || patch.updated_at || Date.now()) || Date.now();
  const completedAt = Number(patch.completedAt || patch.completed_at || updatedAt) || updatedAt;
  const result = writeLock.getDomainDb('core').prepare(`
    UPDATE runtime_tasks
       SET status = ?, foreground_state = 'background', updated_at = ?, completed_at = ?
     WHERE ctm_session_id = ? AND turn_id = ?
       AND status IN ('queued', 'running', 'stopping', 'awaiting_permission')
  `).run(status, updatedAt, completedAt, cleanSessionId, cleanTurnId);
  return result.changes || 0;
}

function _parseJsonObject(value) {
  try {
    const parsed = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function _parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
exports._machineUrls = _machineUrls;
exports._machineRow = _machineRow;
exports.listMachineRows = listMachineRows;
exports._machineSelfRow = _machineSelfRow;
exports.getMachineSelf = getMachineSelf;
exports.listLivePairingOffers = listLivePairingOffers;
exports.listHostSamples = listHostSamples;
exports.migrateToV12 = migrateToV12;
exports.migrateToV11 = migrateToV11;
exports.migrateToV10 = migrateToV10;
exports.migrateToV7 = migrateToV7;
exports._isProviderChildAgentSessionRow = _isProviderChildAgentSessionRow;
exports.listProviderChildAgentOwnerMappings = listProviderChildAgentOwnerMappings;
exports.migrateToV6 = migrateToV6;
exports.migrateToV5 = migrateToV5;
exports.migrateToV4 = migrateToV4;
exports.migrateToV3 = migrateToV3;
exports.migrateToV2 = migrateToV2;
exports.migrateToV1 = migrateToV1;
exports.createV1Tables = createV1Tables;
exports.getSetting = getSetting;
exports.getBackupDirInfo = getBackupDirInfo;
exports._applyPersistedBackupRetentionSetting = _applyPersistedBackupRetentionSetting;
exports.getSettingsByPrefix = getSettingsByPrefix;
exports._sessionDiagnosticRetentionStatements = _sessionDiagnosticRetentionStatements;
exports._sweepSessionDiagnosticsRetention = _sweepSessionDiagnosticsRetention;
exports.flushSessionMetadataUpdates = flushSessionMetadataUpdates;
exports.updateAgentSessionTranscriptLink = updateAgentSessionTranscriptLink;
exports.listSessionDiagnostics = listSessionDiagnostics;
exports._runtimeJsonArray = _runtimeJsonArray;
exports._runtimeJsonObject = _runtimeJsonObject;
exports._parseRuntimeTask = _parseRuntimeTask;
exports.getRuntimeTask = getRuntimeTask;
exports.upsertRuntimeTask = upsertRuntimeTask;
exports.updateRuntimeTask = updateRuntimeTask;
exports.listRuntimeTasks = listRuntimeTasks;
exports.deleteRuntimeTasksForSession = deleteRuntimeTasksForSession;
exports.completeRuntimeTasksForTurn = completeRuntimeTasksForTurn;
exports._parseJsonObject = _parseJsonObject;
exports._parseJsonArray = _parseJsonArray;
