const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const writeLock = require('./03-write-lock');
const crypto = require('crypto');



// ---------------------------------------------------------------------------
// the hub-side machine registry:
// the durable list of boxes this CTM can drive sessions on (lib/machine-registry.js owns the
// policy; the SQL lives here, in the owner zone, like every other CTM table).
//
// WHY THE DDL SITS HERE RATHER THAN IN _ensureHostedPrimarySchema'S EXEC BLOB: it is called
// from there (one line), but the CREATE TABLE literal itself must stay late in the file.
// persistence-format surfaces are ORDINAL-keyed in release/ownership-registry.json
// (`packages/ctm/db.js:ddl#N`, N = the statement's position in file order), so putting
// the statement in the schema blob would renumber every later DDL surface in db.js and force
// ~230 unrelated registry re-registrations for one new table. The contract is identical — one
// idempotent CREATE TABLE IF NOT EXISTS, reached from the same ensure pass as sync_*.
//
// DOMAIN: `machines` has no entry in lib/db-domain-tables.js yet (that file is outside this
// change), so the handles below resolve via getDomainDb('core') — the same flip-aware
// CORE handle dbFor('machines') returns once the classification lands.
function _machinesDb() {
  return writeLock.getDomainDb('core');
}

// every CTM database
// FILE carries exactly one `memda_db_identity` row (packages/shared/db-identity.js). The core
// handle is `target` (the same handle this registry lives on); the base task-manager.db (`firehose`
// — never extracts) and the telemetry.db sibling resolve through the same flip-aware handles the
// schema lanes use, so a pre-split install (all three domains on the base file) is deduped to ONE
// row by resolved path. Runs once per boot on the schema-ensure path — never a request path — and is
// idempotent, so a re-entered ensure pays one SELECT.
//
// `box_uuid` is this box's own uuid, minted/read by lib/box-identity.js on the CORE handle (the
// one-row `machine_self.box_uuid` owns); `_ensureMachineRegistrySchema` has already run the
// v102 guards on `core` by the time this runs, so the mint has its column. A boot before the box
// uuid exists writes '' and the one-time fill happens on a later boot (db-identity.js).
function _ensureReplicaDbIdentities(core) {
  const path = require('path');
  const boxIdentity = require('../../lib/box-identity');
  const dbIdentity = require('@memda/shared/db-identity');
  const boxUuid = boxIdentity.ensureBoxUuid(core) || '';
  const candidates = [
    ['task-manager.db', writeLock.getDomainDb('firehose')],
    ['core.db', core],
    ['telemetry.db', writeLock.getDomainDb('telemetry')],
  ];
  const seen = new Set();
  for (const [dbName, handle] of candidates) {
    try {
      const pathKey = syncOutbox._dbPathForHandle(handle) || dbName;
      if (seen.has(pathKey)) continue;
      seen.add(pathKey);
      dbIdentity.ensureDbIdentity(handle, { dbName, boxUuid, dataDir: path.dirname(pathKey) });
    } catch (error) {
      syncOutbox._reportDbError('db-identity:ensure', error);
    }
  }
}

/** Idempotent: creates the hub machine registry (called from _ensureHostedPrimarySchema). */
function _ensureMachineRegistrySchema(target = _machinesDb()) {
  target.exec(`
    CREATE TABLE IF NOT EXISTS machines (
      instance_id TEXT PRIMARY KEY,               -- pinned minted id of the box
      display_name TEXT NOT NULL DEFAULT '',      -- user label, e.g. "box-a"
      url TEXT NOT NULL,                          -- e.g. http://127.0.0.1:3556
      memda_url TEXT NOT NULL DEFAULT '',         -- '' = derive (CTM port + 1), same rule as parseSyncPeers
      enabled INTEGER NOT NULL DEFAULT 1,
      last_seen_at INTEGER NOT NULL DEFAULT 0,    -- hub clock, ms
      health TEXT NOT NULL DEFAULT 'unknown',     -- reachable|unknown|unreachable|unhealthy
      health_detail TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      urls_json TEXT NOT NULL DEFAULT '[]',       -- the member's dialable URLs, in dial order
      lan_tls_json TEXT NOT NULL DEFAULT '{}',    -- the member's LAN TLS advertisement { fingerprint, urls:[…] }
      peer_json TEXT NOT NULL DEFAULT '{}',       -- the member's identity advertisement { memberKey, relayOrigins:[…] }
      record_rev INTEGER NOT NULL DEFAULT 0       -- the revision of the record whose address facts this row holds; 0 = legacy/unversioned
    );
  `);
  // the box's own stable
  // uuid (`machine_self.box_uuid`) and the coordinator's `pool_box_ids(instance_id → box_uuid)` map.
  // Both are ensure-only on the same CORE handle this registry lives on. The DDL lives in
  // lib/migrations/v102-box-identity.js, so this file adds no statement to the composed db.js program
  // (and no release/ownership-registry.json ordinal moves); the CALL is here because this is the schema
  // site a fresh initDb reaches (14-record-sync.js:782 / 29-replace-roster.js:136), so a fresh database
  // carries both objects exactly as a migrated install does. Idempotent (PRAGMA-guarded column add +
  // `IF NOT EXISTS`) and remembered per connection, so a machine write pays it once.
  require('../../lib/migrations/v102-box-identity').ensureBoxIdentitySchema({ getDb: () => target });
  // the coordinator's
  // replica ledger `box_db_replica_state` (one row per box/db slot: position + outcome). Ensure-only on
  // the same CORE handle this registry lives on, so a fresh initDb carries it (the call is here because
  // this is the schema site a fresh initDb reaches). Idempotent (`IF NOT EXISTS`) and remembered per
  // connection; the DDL lives in lib/migrations/v103-box-replica-state.js so this file adds no statement
  // to the composed db.js program.
  require('../../lib/migrations/v103-box-replica-state').ensureBoxReplicaStateSchema({ getDb: () => target });
  // the per-DB identity rows — core.db (this handle) plus the task-manager.db/telemetry.db
  // siblings, deduped by resolved path. The CREATE TABLE lands on each file here, so the memo reset
  // below must follow it.
  _ensureReplicaDbIdentities(target);
  syncOutbox._invalidateTableExistsMemo();
  return target;
}

function _currentHostedInstanceId() {
  try {
    const identity = getOrCreateInstanceIdentity({
      fallbackInstanceId: process.env.CTM_INSTANCE_ID || '',
      hostname: syncOutbox._identityHostname(),
      port: process.env.CTM_PORT || '',
    });
    return identity?.instance_id || syncOutbox._defaultHostedInstanceId();
  } catch (error) {
    // NEVER SILENT. A failed prime is answered with
    // a port-derived id (syncOutbox._defaultHostedInstanceId) that no instance_lineage row connects
    // to the predecessor's, so every session the predecessor owns becomes unrestorable — silently,
    // and for good, because the identity FILE already carries the minted id. The id is still
    // returned for compatibility; the loss is named here so the next report is one grep away.
    syncOutbox._reportDbError('hosted-identity:current-instance-id', error);
    return syncOutbox._defaultHostedInstanceId();
  }
}

// The identity prime is the one boot step that
// writes a NEW owner id, and on the boot this pins it is NOT alone on the DB — the predecessor it
// is about to adopt sessions from is still alive and writing the same core.db (its own boot writes,
// WAL checkpoints, db-owner repairs), so the cooperative write lock can genuinely be held by another
// PROCESS for this instant. Every main-thread write here is fail-fast (db/parts/03-write-lock.js
// _openDomainHandle installs the lock with timeoutMs 0), and a busy failure at this step is not a
// small loss: _currentHostedInstanceId() answers with a port-derived id that no instance_lineage row
// connects to the predecessor's, while the identity FILE (written before the DB rows) already
// carries that id — so every session the predecessor owns becomes unrestorable, silently and for
// good. So take the same lock OURSELVES, BOUNDED, around the whole ownership decision (this prime
// plus the restampOwnerLineage() its boot runs immediately after it): a momentary foreign holder now
// costs a short wait instead of the boot's sessions. Same recipe gave the worker base handle
// (installSqliteWriteLock with a timeoutMs/pollMs instead of 0), scoped to this one boot step rather
// than to every main-thread write. BOUNDED, never unbounded: 2 s comfortably exceeds the longest
// legitimate boot-migration hold and still fails fast against a genuinely wedged holder.
const IDENTITY_PRIME_LOCK_WAIT_MS = 2000;
const IDENTITY_PRIME_LOCK_POLL_MS = 5;

function withBoundedIdentityLock(fn) {
  if (typeof fn !== 'function') throw new TypeError('withBoundedIdentityLock requires a function');
  let handle = null;
  try {
    handle = writeLock.getDomainDb('core');
  } catch (error) {
    syncOutbox._reportDbError('hosted-identity:lock-path', error);
  }
  // The core handle's OWN lock path, exactly as installSqliteWriteLock stamped it: resolving the
  // path independently would silently hold a DIFFERENT file than the writes below contend for. With
  // no wrapped handle (nothing installed), keep today's behavior — never invent a lock file to hold.
  const lockPath = handle && handle.__sqliteWriteLockPath ? handle.__sqliteWriteLockPath : '';
  if (!lockPath) return fn();
  const lock = require('@memda/shared/sqlite-write-lock').createSqliteWriteLock(lockPath, {
    Database: handle.constructor, // the constructor of the connection being wrapped, never a fresh require
    timeoutMs: IDENTITY_PRIME_LOCK_WAIT_MS,
    pollMs: IDENTITY_PRIME_LOCK_POLL_MS,
    label: 'ctm-identity-prime',
  });
  return lock(fn, 'identity-prime');
}

function getOrCreateInstanceIdentity(options = {}) {
  // Identity is written once during the boot allowance. After main-thread write
  // enforcement arms, callers only need this immutable process snapshot.
  if (S.hostedIdentitySnapshot) return { ...S.hostedIdentitySnapshot };
  return withBoundedIdentityLock(() => _primeInstanceIdentityBody(options));
}

// The prime itself: everything getOrCreateInstanceIdentity did before unchanged, and always
// reached through withBoundedIdentityLock's hold (that hold is why its first wrapped write can no
// longer lose to a live predecessor's momentary hold).
function _primeInstanceIdentityBody(options = {}) {
  // Identity is written once during the boot allowance. After main-thread write
  // enforcement arms, callers only need this immutable process snapshot.
  if (S.hostedIdentitySnapshot) return { ...S.hostedIdentitySnapshot };
  // Every table this boot-time bootstrap touches (instance_identity, instance_lineage,
  // ctm_sessions, agent_sessions, runtime_tasks, startup_tasks, resource_leases) is CORE.
  // Route to the core handle so it works post-flip: pre-flip / flag-off getDomainDb('core')
  // === getDb() (byte-identical); post-flip it targets core.db, where these tables live —
  // a bare getDb() here would hit the base file's _retired_split__* and throw at prepare,
  // which is exactly what killed hosted-identity startup on a flipped DB. Runs on the main
  // thread (before the core owner-worker is armed), so a direct domain handle is correct.
  const d = writeLock.getDomainDb('core');
  _ensureHostedPrimarySchema(d);
  const fallbackId = syncOutbox._defaultHostedInstanceId(options);
  const hostname = options.hostname || syncOutbox._identityHostname();
  const port = options.port || process.env.CTM_PORT || '';
  const fingerprints = syncOutbox._hostIdentityFingerprints({ hostname, port });
  const machineId = options.machineId ?? syncOutbox._osMachineIdHashOnce(); // the verdict's primary fact
  const existing = d.prepare('SELECT * FROM instance_identity ORDER BY created_at LIMIT 1').get();
  const ensured = S.ensureHostIdentity({
    dataDir: syncOutbox._hostIdentityDataDir(),
    dbIdentityRow: existing || null,
    liveHostFingerprint: fingerprints.live,
    compatibleHostFingerprints: fingerprints.compatible,
    hostname,
    port,
    fallbackInstanceId: fallbackId,
    // Host rename ≠ clone: the same machine id AND the same port+data dir (stored on the row /
    // in the identity file) make a fingerprint change a hostname change — keep the id.
    liveMachineId: machineId,
    storedMachineId: existing?.machine_id,
    liveHostLocator: fingerprints.locator,
  });
  const identity = ensured.identity;
  const source = ensured.cloneDetected
    ? 'clone_detected'
    : (existing && existing.instance_id === identity.instanceId ? existing.source : identity.source);
  // log every mint so a
  // future flap is one grep away — `[host-identity] mint reason=... prior=... new=...
  // fingerprint=...` — and treat a SECOND mint within this process's lifetime as a bug. The
  // process-cached snapshot (hostedIdentitySnapshot) means this function's body normally runs
  // at most once per process; `_hostIdentityMintCountThisProcess` is intentionally NOT reset by
  // the legitimate initDb/connectDb/closeDb snapshot-clears (a real reconnect to the SAME host is
  // not a flap), so it only climbs past 1 if this process itself independently minted more than
  // once — exactly the symptom (two live-fingerprint computations disagreeing).
  if (ensured.cloneDetected) {
    S._hostIdentityMintCountThisProcess += 1;
    const mintLog = `[host-identity] mint reason=${ensured.reason || 'unknown'} prior=${ensured.priorInstanceId || '(none)'} new=${identity.instanceId} fingerprint=${identity.hostFingerprint || ''}`;
    if (S._hostIdentityMintCountThisProcess > 1) {
      console.error(`${mintLog} (mint #${S._hostIdentityMintCountThisProcess} this process)`);
    } else {
      console.log(mintLog);
    }
  }
  if (ensured.reason === 'host_renamed') {
    console.log(`[host-identity] rename prior_fingerprint=${ensured.priorHostFingerprint || ''} new_fingerprint=${identity.hostFingerprint || ''} instance=${identity.instanceId}`);
  }
  // stamp whether THIS re-mint edge crosses a host boundary,
  // computed from the prior instance_identity row (`existing`, read above and still present here)
  // plus the live OS machine id (it decides alone when both sides know theirs), falling back to
  // this host's fingerprint set (`fingerprints`, :1308-1325) when either is unknown. The verdict is
  // STORED on the edge because the prior row is replaced by the call right below.
  //
  // the edge is written BEFORE the identity row is replaced, and the ORDER is the point.
  // _replaceInstanceIdentityRow DELETEs the prior row, so a failure after it would destroy the only
  // durable statement of "the predecessor's id was mine" — the edge could then never be re-derived
  // and its sessions would be unreachable for good. Written first, both failure modes stay
  // recoverable: nothing replaced ⇒ the next boot re-mints from the same prior row and records the
  // edge again; edge landed but the row did not ⇒ the next boot sees file ≠ row
  // (ensureHostIdentity's `identity_file_db_mismatch`) and mints again, appending one harmless extra
  // edge (isSameOwnerLineage is an undirected closure, so extra edges never strand a row).
  const priorInstanceId = String(existing?.instance_id || '').trim();
  const crossHostForThisEdge = () => S._lineageCrossHost(existing, fingerprints, (priorPort) => syncOutbox._hostIdentityFingerprints({ hostname, port: priorPort }), machineId);
  const lineageRow = syncOutbox._recordInstanceLineage(d, ensured.lineage
    ? { ...ensured.lineage, crossHost: crossHostForThisEdge() }
    // A re-mint detected on a LATER attempt (ensureHostIdentity reports cloneDetected only on the
    // boot that first saw the disagreement) still owes an edge: without one,
    // isSameOwnerLineage(prior, this) is false and every row the prior id owns is invisible to
    // restore.
    : (priorInstanceId && priorInstanceId !== identity.instanceId
      ? { priorInstanceId, newInstanceId: identity.instanceId, reason: 'id_changed', detectedAt: new Date().toISOString(), crossHost: crossHostForThisEdge() }
      : null));
  const row = writeLock._replaceInstanceIdentityRow(d, identity, source, machineId);
  const backfill = writeLock._backfillHostedIdentityProvenance(d, ensured);
  const lineage = ensured.lineage
    ? writeLock._latestInstanceLineage(d, identity.instanceId)
    : writeLock._latestInstanceLineage(d, identity.instanceId);
  S.hostedIdentityState = {
    instanceId: identity.instanceId,
    instance_id: identity.instanceId,
    hostFingerprint: identity.hostFingerprint || '',
    host_fingerprint: identity.hostFingerprint || '',
    identityFilePath: ensured.filePath || S.identityFilePath(syncOutbox._hostIdentityDataDir()),
    identity_file_path: ensured.filePath || S.identityFilePath(syncOutbox._hostIdentityDataDir()),
    cloneDetected: !!ensured.cloneDetected,
    clone_detected: !!ensured.cloneDetected,
    priorInstanceId: ensured.priorInstanceId || '',
    prior_instance_id: ensured.priorInstanceId || '',
    cloneReason: ensured.reason || '',
    clone_reason: ensured.reason || '',
    lineage,
    lineageRow,
    backfill,
  };
  const envId = syncOutbox._hostedToken(options.fallbackInstanceId || process.env.CTM_INSTANCE_ID || '', '');
  S.hostedIdentitySnapshot = {
    ...row,
    env_instance_id: envId,
    env_mismatch: !!(envId && envId !== row.instance_id),
    identity_file_path: S.hostedIdentityState.identity_file_path,
    clone_detected: S.hostedIdentityState.clone_detected,
    clone_reason: S.hostedIdentityState.clone_reason,
    prior_instance_id: S.hostedIdentityState.prior_instance_id,
    lineage,
  };
  return { ...S.hostedIdentitySnapshot };
}

function _ensureHostedPrimarySchema(d = syncOutbox.getDb()) {
  // Every table this function creates (instance_identity,
  // instance_lineage, workspace_bindings, synced_entities, sync_*, resource_leases) is
  // classified 'core' in db-domains.js — a single homogeneous domain — so the whole
  // blob routes through ONE dbFor() resolution rather than the caller-supplied `d`.
  // `d` is kept as a parameter for call-site compatibility (every current caller
  // already passes either getDb() or getDomainDb('core'), both of which `target`
  // subsumes); flag off / pre-flip, target === d === getDb() always.
  const target = writeLock.dbFor('instance_identity');
  const pathKey = syncOutbox._dbPathForHandle(target);
  if (S._hostedSchemaEnsuredHandle === target && S._hostedSchemaEnsuredPath === pathKey && syncOutbox._hostedPrimarySchemaCacheReady(target)) return false;
  target.exec(`
    CREATE TABLE IF NOT EXISTS instance_identity (
      instance_id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      host_fingerprint TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'generated'
    );

    CREATE TABLE IF NOT EXISTS instance_lineage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      prior_instance_id TEXT NOT NULL,
      new_instance_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      detected_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_instance_lineage_new
      ON instance_lineage(new_instance_id, detected_at);
    CREATE INDEX IF NOT EXISTS idx_instance_lineage_prior
      ON instance_lineage(prior_instance_id, detected_at);

    CREATE TABLE IF NOT EXISTS workspace_bindings (
      logical_id TEXT NOT NULL,
      host_instance_id TEXT NOT NULL,
      host_path TEXT NOT NULL,
      git_remote TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (logical_id, host_instance_id)
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_bindings_host
      ON workspace_bindings(host_instance_id, logical_id);

    CREATE TABLE IF NOT EXISTS synced_entities (
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      origin_instance_id TEXT NOT NULL,
      current_owner_instance_id TEXT NOT NULL,
      sync_status TEXT NOT NULL DEFAULT 'local_only',
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (entity_type, origin_instance_id, entity_id)
    );

    CREATE TABLE IF NOT EXISTS sync_id_map (
      entity_type TEXT NOT NULL,
      origin_instance_id TEXT NOT NULL,
      origin_entity_id TEXT NOT NULL,
      local_entity_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (entity_type, origin_instance_id, origin_entity_id)
    );
    CREATE INDEX IF NOT EXISTS idx_sync_id_map_local
      ON sync_id_map(entity_type, local_entity_id);

    CREATE TABLE IF NOT EXISTS sync_outbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      operation_id TEXT NOT NULL UNIQUE,
      source_instance_id TEXT NOT NULL DEFAULT '',
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      op TEXT NOT NULL,
      payload TEXT NOT NULL DEFAULT '{}',
      origin_instance_id TEXT NOT NULL DEFAULT '',
      current_owner_instance_id TEXT NOT NULL DEFAULT '',
      content_generation INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      delivered_at TEXT DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_sync_outbox_delivery
      ON sync_outbox(delivered_at, seq);

    -- where a shipped transcript landed on THIS instance (one row per
    -- (agent_session_id, instance_id)); live-peer column, see lib/instance-id-ownership-manifest.js.
    CREATE TABLE IF NOT EXISTS sync_transcript_replicas (
      agent_session_id TEXT NOT NULL, instance_id TEXT NOT NULL, jsonl_path TEXT NOT NULL,
      sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, written_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (agent_session_id, instance_id));

    CREATE TABLE IF NOT EXISTS sync_outbox_peer_hwm (
      peer_instance_id TEXT PRIMARY KEY,
      last_delivered_seq INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sync_applied (
      source_instance_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      sync_seq INTEGER NOT NULL DEFAULT 0,
      applied_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (source_instance_id, operation_id)
    );

    CREATE TABLE IF NOT EXISTS sync_hwm (
      source_instance_id TEXT PRIMARY KEY,
      last_seq INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sync_session_generation_keys (
      ctm_session_id TEXT NOT NULL,
      content_generation INTEGER NOT NULL,
      key_digest TEXT NOT NULL,
      revoked_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (ctm_session_id, content_generation)
    );

    CREATE TABLE IF NOT EXISTS sync_peer_conflicts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_instance_id TEXT NOT NULL,
      expected_seq INTEGER NOT NULL DEFAULT 0,
      actual_seq INTEGER NOT NULL DEFAULT 0,
      reason TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      conflict_key TEXT NOT NULL DEFAULT '',
      occurrences INTEGER NOT NULL DEFAULT 1,
      last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      resolved_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_sync_peer_conflicts_source
      ON sync_peer_conflicts(source_instance_id, created_at);
  `);

  syncOutbox._invalidateTableExistsMemo(); // the exec above may have created the sync/instance tables
  _ensureSyncedEntitiesOriginKey(target);
  // the hub-side machine registry.
  // The DDL body lives in _ensureMachineRegistrySchema (defined further down this file, next to
  // the other schema-ensure helpers) for the reason stated there.
  _ensureMachineRegistrySchema(target);
  for (const tableName of ['ctm_sessions', 'prompts', 'folders']) {
    writeLock._safeAlterAddColumn(tableName, "origin_instance_id TEXT DEFAULT ''");
    writeLock._safeAlterAddColumn(tableName, "current_owner_instance_id TEXT DEFAULT ''");
    writeLock._safeAlterAddColumn(tableName, "sync_status TEXT DEFAULT 'local_only'");
  }
  for (const tableName of ['ctm_sessions', 'startup_tasks']) {
    writeLock._safeAlterAddColumn(tableName, "workspace_logical_id TEXT DEFAULT ''");
    writeLock._safeAlterAddColumn(tableName, "workspace_rel_path TEXT DEFAULT ''");
  }
  writeLock._safeAlterAddColumn('ctm_sessions', "execution_host_instance_id TEXT DEFAULT ''");
  writeLock._safeAlterAddColumn('ctm_sessions', "parked_at TEXT DEFAULT ''");
  writeLock._safeAlterAddColumn('startup_tasks', "origin_instance_id TEXT DEFAULT ''");
  writeLock._safeAlterAddColumn('startup_tasks', "current_owner_instance_id TEXT DEFAULT ''");
  writeLock._safeAlterAddColumn('startup_tasks', "parked_at TEXT DEFAULT ''");
  writeLock._safeAlterAddColumn('startup_tasks', "park_reason TEXT DEFAULT ''");
  // was this re-mint edge minted ACROSS a host boundary?
  //   1    — the prior instance_identity row's stored host_fingerprint was non-empty and was NOT
  //          in this host's live ∪ compatible fingerprint set at detection (_hostIdentityFingerprints,
  //          below): the DATABASE FILE itself arrived from another machine (a file-clone whose
  //          re-mint rewrote the source host's own rows to another box's).
  //   0    — the stored fingerprint matches this host: a legitimate same-host re-mint (a device
  //          whose own ctm-<host>-<port> alias changed), or no stored fingerprint at all
  // (empty ⇒ cannot prove foreign ⇒ fail toward today's behavior).
  //   NULL — legacy edge minted before this column existed. Treated exactly like 0 everywhere
  //          (restampOwnerLineage only refuses to traverse a literal 1), so pre-existing installs
  //          keep today's claiming behavior.
  // The ALTER lives HERE, in the hosted-schema block, and deliberately NOT in a new
  // lib/migrations/vNN file: instance_lineage is created by the DDL above (not by the versioned
  // ladder), and a post-v18 ALTER against an enrolled table breaks the rollback tests.
  writeLock._safeAlterAddColumn('instance_lineage', 'cross_host INTEGER');
  // the hashed OS machine id of the boot that wrote this row — the cross-host verdict's primary fact.
  writeLock._safeAlterAddColumn('instance_identity', "machine_id TEXT NOT NULL DEFAULT ''");
  writeLock._safeAlterAddColumn('ctm_sessions', "continued_from_session_id TEXT DEFAULT ''");
  writeLock._safeAlterAddColumn('ctm_sessions', "handoff_target_session_id TEXT DEFAULT ''");
  // last known physical-footprint sample, persisted at
  // park/shutdown from the sweep cache (session.footprintMB) so a restarted/parked
  // session's memory footprint is not simply lost between the sweep that sampled it and
  // whatever process next reads it. Nullable, additive -- same idempotent
  // _safeAlterAddColumn contract as every other column in this block.
  writeLock._safeAlterAddColumn('ctm_sessions', 'last_footprint_mb REAL DEFAULT NULL');
  // Session-rename mirror: outcome of pushing a CTM title to the owning coding agent. Declared
  // here so a freshly created ctm_sessions in ANY domain file (core.db under the split) carries the
  // columns; lib/migrations/v24-session-title-mirror.js versions the same DDL for existing installs.
  for (const col of ["title_mirror_state TEXT NOT NULL DEFAULT ''", "title_mirror_error TEXT NOT NULL DEFAULT ''", "title_mirror_value TEXT NOT NULL DEFAULT ''", 'title_mirror_at TEXT']) writeLock._safeAlterAddColumn('ctm_sessions', col);
  writeLock._safeAlterAddColumn('agent_sessions', "origin_instance_id TEXT DEFAULT ''");
  writeLock._safeAlterAddColumn('runtime_tasks', "origin_instance_id TEXT DEFAULT ''");
  writeLock._safeAlterAddColumn('sync_outbox', "source_instance_id TEXT NOT NULL DEFAULT ''");
  writeLock._safeAlterAddColumn('sync_outbox', "origin_instance_id TEXT NOT NULL DEFAULT ''");
  writeLock._safeAlterAddColumn('sync_outbox', "current_owner_instance_id TEXT NOT NULL DEFAULT ''");
  writeLock._safeAlterAddColumn('sync_outbox', 'content_generation INTEGER NOT NULL DEFAULT 0');
  // Per-consumer cursor. `sync_outbox.delivered_at` is ONE global
  // column, so an ack from one consumer marked rows delivered for every consumer (a push-ack
  // could hide rows from the pull worker). `last_served_seq` is this peer's own ceiling —
  // written when GET /api/sync/outbox answers a peer-identified request, and the clamp
  // markSyncOutboxDeliveredThrough applies to an incoming throughSeq. Additive, same
  // guarded ALTER contract as everything else in this ladder.
  writeLock._safeAlterAddColumn('sync_outbox_peer_hwm', 'last_served_seq INTEGER NOT NULL DEFAULT 0');
  writeLock._safeAlterAddColumn('sync_applied', "sync_seq INTEGER NOT NULL DEFAULT 0");
  writeLock._safeAlterAddColumn('startup_tasks', 'content_generation INTEGER NOT NULL DEFAULT 1');
  writeLock._safeAlterAddColumn('sync_peer_conflicts', "status TEXT NOT NULL DEFAULT 'open'");
  writeLock._safeAlterAddColumn('sync_peer_conflicts', "conflict_key TEXT NOT NULL DEFAULT ''");
  writeLock._safeAlterAddColumn('sync_peer_conflicts', "occurrences INTEGER NOT NULL DEFAULT 1");
  writeLock._safeAlterAddColumn('sync_peer_conflicts', "last_seen_at TEXT NOT NULL DEFAULT ''");
  writeLock._safeAlterAddColumn('sync_peer_conflicts', "resolved_at TEXT NOT NULL DEFAULT ''");
  target.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_peer_conflicts_open_key
      ON sync_peer_conflicts(source_instance_id, reason, conflict_key)
      WHERE status = 'open' AND conflict_key != ''
  `);
  S.ensureResourceLeaseSchema(target);
  syncOutbox._invalidateTableExistsMemo();
  if (syncOutbox._hostedPrimarySchemaCacheReady(target)) {
    S._hostedSchemaEnsuredHandle = target;
    S._hostedSchemaEnsuredPath = pathKey;
  }
  return true;
}

function _ensureSyncedEntitiesOriginKey(d) {
  const cols = d.prepare('PRAGMA table_info(synced_entities)').all();
  const pk = cols.filter(c => c.pk > 0).sort((a, b) => a.pk - b.pk).map(c => c.name);
  if (pk.length === 3 && pk[0] === 'entity_type' && pk[1] === 'origin_instance_id' && pk[2] === 'entity_id') return;

  const localInstanceId = _currentHostedInstanceId();
  const rebuild = () => {
    d.exec('DROP TABLE IF EXISTS synced_entities_v2');
    d.exec(`
      CREATE TABLE synced_entities_v2 (
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        origin_instance_id TEXT NOT NULL,
        current_owner_instance_id TEXT NOT NULL,
        sync_status TEXT NOT NULL DEFAULT 'local_only',
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (entity_type, origin_instance_id, entity_id)
      )
    `);
    d.prepare(`
      INSERT OR REPLACE INTO synced_entities_v2 (
        entity_type, entity_id, origin_instance_id, current_owner_instance_id, sync_status, updated_at
      )
      SELECT
        entity_type,
        entity_id,
        COALESCE(NULLIF(origin_instance_id, ''), ?),
        COALESCE(NULLIF(current_owner_instance_id, ''), COALESCE(NULLIF(origin_instance_id, ''), ?)),
        COALESCE(NULLIF(sync_status, ''), 'local_only'),
        COALESCE(NULLIF(updated_at, ''), datetime('now'))
      FROM synced_entities
    `).run(localInstanceId, localInstanceId);
    d.exec(`
      DROP TABLE synced_entities;
      ALTER TABLE synced_entities_v2 RENAME TO synced_entities;
    `);
  };
  if (d.inTransaction) rebuild();
  else d.transaction(rebuild)();
  syncOutbox._invalidateTableExistsMemo(); // synced_entities_v2 was dropped + recreated
}

// DB-backed wrapper
// around lib/host-identity.js's pure isSameOwnerLineage: reads the full instance_lineage table
// (small, control-plane, per BASE_RESIDENT-adjacent core classification — never large) and
// delegates the actual graph-closure decision to the pure function. `currentId` defaults to
// this process's own live instance id when omitted, matching every call site's actual usage
// (comparing SOME candidate id against "am I the same host as this one").
function isSameOwnerLineage(candidateId, currentId) {
  const current = String(currentId || _currentHostedInstanceId() || '').trim();
  if (!writeLock._tableExists('instance_lineage')) return String(candidateId || '').trim() === current;
  return S._isSameOwnerLineagePure(candidateId, current, writeLock._ownerLineageReadRows());
}

// returns the full lineage CONNECTED COMPONENT for `currentId` (every instance id
// transitively linked to it, including itself) as a plain array — for a caller that needs to
// precompute a synchronous, DB-access-free membership check (server.js snapshots this ONCE at
// boot into a plain Set, exactly like it already does for _currentHostedInstanceIdSnapshot, so
// _sessionOwnerDecision's hot path never touches dbModule — see tests/runtime-db-isolation.test.js's
// static "no dbModule." scan of that function).
function getOwnerLineageComponent(currentId) {
  const current = String(currentId || _currentHostedInstanceId() || '').trim();
  if (!current) return [];
  if (!writeLock._tableExists('instance_lineage')) return [current];
  return [...S._ownerLineageComponentPure(current, writeLock._ownerLineageReadRows())];
}

// the one closure (packages/shared/host-identity.js ownerLineageComponent) is called twice
// here — with the default options for the set this host may claim, and with
// `{ traverseCrossHost: true }` to discover the ids that hang off the current host's component
// ONLY across a cloned-DB edge. Those are foreign mirrors: rows they own belong to another
// machine and are never claimed. The private cross-host-only twin this replaces is gone —
// its one extra predicate now lives in the shared closure above (REPLACE IN PLACE).
function restampOwnerLineage(options = {}) {
  if (process.env.CTM_OWNER_LINEAGE_RESTAMP === '0') return { ok: false, skipped: true, reason: 'disabled' };
  const currentId = String(options.currentId || _currentHostedInstanceId() || '').trim();
  if (!currentId) return { ok: false, skipped: true, reason: 'no-current-identity' };
  if (!writeLock._tableExists('instance_lineage')) {
    return { ok: true, restamped: { ...S._RESTAMP_EMPTY_RESULT }, foreignParked: { startup_tasks: 0, ctm_sessions: 0 } };
  }
  const d = writeLock.getDomainDb('core');
  const lineageRows = writeLock._ownerLineageReadRows();
  // Every owner id transitively lineage-linked to currentId (excluding currentId itself — nothing
  // to restamp there). Bounded by the lineage graph's own size, never a full table scan of distinct
  // owner ids beyond what instance_lineage actually references.
  const lineageLinked = [...S._ownerLineageComponentPure(currentId, lineageRows, { traverseCrossHost: true })]
    .filter((id) => id !== currentId);
  const result = { ...S._RESTAMP_EMPTY_RESULT };
  // split the lineage-linked owners by WHICH EDGES connect them to
  // currentId. `claimable` reached currentId without crossing a cross_host = 1 edge (this host's
  // own history, including a live same-host re-mint) — the legacy claim set. `foreign` reached it
  // only across a cloned-DB edge: rows they own belong to another machine and are MIRRORED, never
  // claimed (foreign state is a mirror, never a peer write).
  const sameHostComponent = S._ownerLineageComponentPure(currentId, lineageRows);
  const claimable = lineageLinked.filter((id) => sameHostComponent.has(id));
  const foreign = lineageLinked.filter((id) => !sameHostComponent.has(id));
  const foreignParked = { startup_tasks: 0, ctm_sessions: 0 };
  if (!lineageLinked.length) return { ok: true, restamped: result, foreignParked };
  const txn = d.transaction(() => {
    for (const staleId of claimable) {
      if (writeLock._tableHasColumn('ctm_sessions', 'current_owner_instance_id')) {
        result.ctm_sessions += d.prepare(
          'UPDATE ctm_sessions SET current_owner_instance_id = ? WHERE current_owner_instance_id = ?'
        ).run(currentId, staleId).changes || 0;
      }
      if (writeLock._tableHasColumn('startup_tasks', 'current_owner_instance_id')) {
        result.startup_tasks += d.prepare(
          'UPDATE startup_tasks SET current_owner_instance_id = ? WHERE current_owner_instance_id = ?'
        ).run(currentId, staleId).changes || 0;
      }
      // execution_host_instance_id is stamped separately from current_owner_instance_id and can
      // go stale on its own (a session can keep an alias execution
      // host id, blocking client image sends). origin_instance_id is intentionally left
      // untouched: it is historical provenance, not a live ownership pointer.
      if (writeLock._tableHasColumn('ctm_sessions', 'execution_host_instance_id')) {
        result.ctm_sessions_execution_host += d.prepare(
          'UPDATE ctm_sessions SET execution_host_instance_id = ? WHERE execution_host_instance_id = ?'
        ).run(currentId, staleId).changes || 0;
      }
      // draft canonical ownership is NO LONGER restamped by this independent SQL transaction. A draft
      // row's owner_host_instance_id is part of its versioned canonical snapshot and must be
      // normalized by the single media-store version allocator, AFTER the highest pending journal
      // version has been recovered — otherwise a pending higher journal version could be clobbered
      // by a separately allocated SQL write. The store performs that normalization as one journaled
      // mutation (media-store-options.normalizeOwnerLineage). Every other table below still
      // restamps here.
      // workspace_bindings.host_instance_id is part of the PRIMARY KEY
      // (logical_id, host_instance_id), so a naive rename can collide with a row the live
      // instance already re-registered under currentId for the same logical_id. Resolve the
      // conflict first (delete the stale duplicate — the currentId row is authoritative, it was
      // written by THIS process after the re-mint), then rename every remaining stale row that
      // has no such collision. This never loses a binding that isn't already superseded by a
      // current one, and never throws a UNIQUE/PK constraint error.
      if (writeLock._tableHasColumn('workspace_bindings', 'host_instance_id')) {
        result.workspace_bindings_conflicts_resolved += d.prepare(`
          DELETE FROM workspace_bindings
          WHERE host_instance_id = ?
            AND EXISTS (
              SELECT 1 FROM workspace_bindings b2
              WHERE b2.logical_id = workspace_bindings.logical_id AND b2.host_instance_id = ?
            )
        `).run(staleId, currentId).changes || 0;
        result.workspace_bindings += d.prepare(
          'UPDATE workspace_bindings SET host_instance_id = ? WHERE host_instance_id = ?'
        ).run(currentId, staleId).changes || 0;
      }
      // startup_tasks.ctm_instance_id is a legacy second owner column (distinct value
      // space from the lineage-tracked hosted instance id — see CTM_INSTANCE_ID below — so this
      // is a no-op in production today; restamped anyway for manifest completeness and so a row
      // seeded with a lineage-linked value in a test is covered like every other live pointer).
      if (writeLock._tableHasColumn('startup_tasks', 'ctm_instance_id')) {
        result.startup_tasks_ctm_instance += d.prepare(
          'UPDATE startup_tasks SET ctm_instance_id = ? WHERE ctm_instance_id = ?'
        ).run(currentId, staleId).changes || 0;
      }
      // Found during the manifest census: resource_leases.holder_instance_id is a live
      // holder pointer (lib/resource-lease.js) not named in. Already self-heals
      // within `lease_seconds` (default 30s) via TTL expiry, but restamping converges it to the
      // current id immediately instead of waiting out the TTL.
      if (writeLock._tableHasColumn('resource_leases', 'holder_instance_id')) {
        result.resource_leases += d.prepare(
          'UPDATE resource_leases SET holder_instance_id = ? WHERE holder_instance_id = ?'
        ).run(currentId, staleId).changes || 0;
      }
    }
    // the rows owned by the FOREIGN ids are mirrored, not claimed — in the
    // SAME transaction, so a boot can never observe half a decision. The owner column stays
    // untouched on every table (foreign state is a mirror; ownership leaves a host only via
    // the explicit transfer path), and startup_tasks gets the established parked
    // representation (status='parked' + park_reason='foreign-clone'), the same shape
    // lib/remote-machine-catalog.js reads as "exists, owned elsewhere" and _startupTaskRestorable
    // already refuses to restore. Idempotent: the != 'foreign-clone' predicate makes a second boot
    // over the same cloned DB park nothing new, and an already-'exited' row is left alone (its
    // bookkeeping is terminal).
    //
    // ctm_sessions has NO status/park_reason columns (verified with PRAGMA table_info on a temp-db
    // clone built by this file's own schema: it carries sync_status and parked_at but no park
    // vocabulary — the hosted ALTER block above never adds one), so there is no park
    // representation to write there; leaving its owner untouched IS the fence (no claim, no
    // park), and foreignParked.ctm_sessions stays 0 rather than inventing a second representation.
    if (foreign.length && writeLock._tableHasColumn('startup_tasks', 'status')
      && writeLock._tableHasColumn('startup_tasks', 'park_reason') && writeLock._tableHasColumn('startup_tasks', 'parked_at')) {
      const parkedAt = new Date().toISOString();
      for (const foreignId of foreign) {
        foreignParked.startup_tasks += d.prepare(`
          UPDATE startup_tasks
             SET status = 'parked', park_reason = 'foreign-clone', parked_at = ?
           WHERE current_owner_instance_id = ?
             AND COALESCE(status, 'running') != 'exited'
             AND COALESCE(park_reason, '') != 'foreign-clone'
        `).run(parkedAt, foreignId).changes || 0;
      }
    }
  });
  txn();
  const total = result.ctm_sessions + result.startup_tasks + result.ctm_sessions_execution_host
    + result.workspace_bindings + result.workspace_bindings_conflicts_resolved
    + result.startup_tasks_ctm_instance + result.resource_leases;
  if (total > 0) {
    console.log(`[owner-lineage-restamp] restamped ${total} row(s) to ${currentId} (ctm_sessions=${result.ctm_sessions}, startup_tasks=${result.startup_tasks}, ctm_sessions_execution_host=${result.ctm_sessions_execution_host}, workspace_bindings=${result.workspace_bindings}, workspace_bindings_conflicts_resolved=${result.workspace_bindings_conflicts_resolved}, startup_tasks_ctm_instance=${result.startup_tasks_ctm_instance}, resource_leases=${result.resource_leases})`);
  }
  if (foreignParked.startup_tasks > 0) {
    console.log(`[owner-lineage-restamp] parked ${foreignParked.startup_tasks} foreign row(s) as park_reason='foreign-clone' (owner preserved) — ${foreign.length} id(s) reached ${currentId} only across a cross-host lineage edge`);
  }
  return { ok: true, restamped: result, foreignParked };
}

function listHostedWorkspaceBindings(instanceId = '') {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const d = writeLock.getDomainDb('core');
  _ensureHostedPrimarySchema(d);
  const id = String(instanceId || '').trim();
  // host_instance_id is part of
  // workspace_bindings' PRIMARY KEY and, unlike ctm_sessions / startup_tasks, had NO
  // lineage-tolerant read path at all — a re-mint made every existing binding invisible to
  // listHostedWorkspaceBindings(identity.instance_id) until restampOwnerLineage's next run,
  // hard-failing _startupTaskRestoreCwd / remapWorkspacePath with binding_not_available.
  // getOwnerLineageComponent reuses the same isSameOwnerLineage-backed graph closure every other
  // ownership check already uses — no new comparison written here.
  const { readHostedWorkspaceBindings } = require('../../lib/hosted-sync-read');
  const lineageIds = id ? getOwnerLineageComponent(id) : [];
  const value = lineageIds.length > 1
    ? lineageIds.flatMap((linkedId) => readHostedWorkspaceBindings(d, linkedId))
    : readHostedWorkspaceBindings(d, id);
  S._settingsShadow.recordRead('listHostedWorkspaceBindings', [instanceId], value, { primaryStart });
  return value;
}

function getCurrentHostedInstanceId() {
  return _currentHostedInstanceId();
}

// Strict counterpart to
// _currentHostedInstanceId(). The lenient function above swallows ANY failure — including
// "Database not initialized. Call initDb() first." when this is called before initDb() has
// run — and falls back to _defaultHostedInstanceId(), a hostname/port-derived token that
// LOOKS like a real instance id but is not this process's identity. That swallow is exactly
// what let a boot-order bug (a module-scope `const` capturing this value before initDb() ran)
// silently misclassify every session's ownership after a restart.
//
// This strict path never swallows and never falls back: it lets getOrCreateInstanceIdentity's
// own failure (getDb()'s "Database not initialized" or any other error) propagate to the
// caller, so lib/instance-identity-access.js can distinguish "not ready yet" from "ready with
// a real id" instead of getting a plausible-looking wrong default. It does NOT change the
// lenient function's behavior or any of its existing callers.
function _currentHostedInstanceIdStrict() {
  const identity = getOrCreateInstanceIdentity({
    fallbackInstanceId: process.env.CTM_INSTANCE_ID || '',
    hostname: syncOutbox._identityHostname(),
    port: process.env.CTM_PORT || '',
  });
  const instanceId = String(identity?.instance_id || '').trim();
  if (!instanceId) throw new Error('Instance identity is not available yet');
  return instanceId;
}

function getCurrentHostedInstanceIdStrict() {
  return _currentHostedInstanceIdStrict();
}

function getHostedIdentityState() {
  try {
    getOrCreateInstanceIdentity({
      fallbackInstanceId: process.env.CTM_INSTANCE_ID || '',
      hostname: syncOutbox._identityHostname(),
      port: process.env.CTM_PORT || '',
    });
  } catch {}
  return S.hostedIdentityState ? { ...S.hostedIdentityState } : null;
}

function acquireLease(resourceType, resourceId, opts = {}) {
  // lib/resource-lease.js's whole schema is the single table
  // `resource_leases`, classified 'core' in lib/db-domains.js.
  const d = writeLock.getDomainDb('core');
  return S.acquireResourceLease(d, {
    resourceType,
    resourceId,
    holderInstanceId: opts.holderInstanceId || _currentHostedInstanceId(),
    leaseSeconds: opts.leaseSeconds,
    now: opts.now,
  });
}

function renewLease(resourceType, resourceId, opts = {}) {
  // resource_leases only, core (see acquireLease above).
  const d = writeLock.getDomainDb('core');
  return S.renewResourceLease(d, {
    resourceType,
    resourceId,
    holderInstanceId: opts.holderInstanceId || _currentHostedInstanceId(),
    generation: opts.generation,
    now: opts.now,
  });
}

function transferLease(resourceType, resourceId, opts = {}) {
  // resource_leases only, core (see acquireLease above).
  const d = writeLock.getDomainDb('core');
  return S.transferResourceLease(d, {
    resourceType,
    resourceId,
    newHolderInstanceId: opts.newHolderInstanceId || opts.holderInstanceId || _currentHostedInstanceId(),
    expectedGeneration: opts.expectedGeneration,
    leaseSeconds: opts.leaseSeconds,
    now: opts.now,
    requireStopped: opts.requireStopped,
    stoppedConfirmed: opts.stoppedConfirmed,
    ttlWaited: opts.ttlWaited,
  });
}

function transferSessionOwnership(sessionId, opts = {}) {
  const cleanSessionId = String(sessionId || '').trim();
  if (!cleanSessionId) return { ok: false, error: 'session_id_required' };
  const d = syncOutbox.getDb();
  _ensureHostedPrimarySchema(d);
  const nextOwner = syncOutbox._hostedToken(opts.newOwnerInstanceId || opts.newHolderInstanceId || opts.holderInstanceId || _currentHostedInstanceId(), '');
  if (!nextOwner) return { ok: false, error: 'new_owner_required' };
  const leaseResult = S.transferResourceLease(d, {
    resourceType: 'ctm_session',
    resourceId: cleanSessionId,
    newHolderInstanceId: nextOwner,
    expectedGeneration: opts.expectedGeneration,
    leaseSeconds: opts.leaseSeconds,
    now: opts.now,
    requireStopped: opts.requireStopped,
    stoppedConfirmed: opts.stoppedConfirmed,
    ttlWaited: opts.ttlWaited,
  });
  if (!leaseResult.ok) return leaseResult;
  const updated = d.prepare(`
    UPDATE ctm_sessions
       SET current_owner_instance_id = ?, updated_at = datetime('now')
     WHERE id = ?
  `).run(nextOwner, cleanSessionId);
  return { ...leaseResult, updated: updated.changes || 0 };
}

function _syncOperationId(input = {}) {
  const provided = syncOutbox._hostedToken(input.operationId || input.operation_id || '', '');
  if (provided) return provided;
  const seed = [
    input.sourceInstanceId || input.source_instance_id || _currentHostedInstanceId(),
    input.entityType || input.entity_type || '',
    input.entityId || input.entity_id || '',
    input.op || '',
    Date.now(),
    crypto.randomBytes(8).toString('hex'),
  ].join(':');
  return crypto.createHash('sha256').update(seed).digest('hex');
}

function _syncRowIsLocal(row = {}, localInstanceId = _currentHostedInstanceId()) {
  const origin = syncOutbox._hostedToken(row.origin_instance_id || row.originInstanceId || '', '');
  const owner = syncOutbox._hostedToken(row.current_owner_instance_id || row.currentOwnerInstanceId || '', '');
  if (origin && origin !== localInstanceId) return false;
  if (owner && owner !== localInstanceId) return false;
  return true;
}

function _sessionReplicaOwnedLocallyOnHandle(
  d,
  sessionId,
  localInstanceId = _currentHostedInstanceId(),
  dbForTable = writeLock.dbFor,
) {
  const id = syncOutbox._syncEntityId(sessionId);
  for (const [table, column] of [['startup_tasks', 'ctm_session_id'], ['ctm_sessions', 'id']]) {
    try {
      const row = dbForTable(table).prepare(`SELECT origin_instance_id, current_owner_instance_id FROM ${table} WHERE ${column} = ?`).get(id);
      if (row && _syncRowIsLocal(row, localInstanceId)) return true;
    } catch (error) {
      if (S.classifySqliteError(error) === 'sqlite_missing_relation') {
        syncOutbox._expectedSqlite(`replica-owner:${table}:missing`);
      } else {
        syncOutbox._reportDbError(`replica-owner:${table}`, error, { sessionId: id });
        throw error;
      }
    }
  }
  return false;
}

function _discardStaleSessionReplicaOnHandle(d, sessionId, sourceInstanceId, options = {}) {
  const id = syncOutbox._syncEntityId(sessionId);
  if (!id) return;
  const dbForTable = typeof options.dbForTable === 'function' ? options.dbForTable : writeLock.dbFor;
  if (_sessionReplicaOwnedLocallyOnHandle(
    d,
    id,
    options.localInstanceId || _currentHostedInstanceId(),
    dbForTable,
  )) {
    throw new Error('sync_snapshot_local_owner_rejected');
  }
  // v23 retired session_message_rows(_generations); a replica's conversation now
  // lives in the v2 store, keyed by session_id. Placement/outbox rows reference
  // text items by FK, so they are deleted first.
  const targets = [
    ['conversation_projection_outbox_v2', 'session_id'],
    ['conversation_item_placement_v2', 'session_id'],
    ['conversation_text_items_v2', 'session_id'],
    ['conversation_turn_index_v2', 'session_id'], ['conversation_session_generation_v2', 'session_id'],
    ['conversation_import_stage_v2', 'session_id'],
    ['conversation_session_cutover_v2', 'session_id'],
    ['session_messages', 'ctm_session_id'],
    ['conversation_update_outbox', 'ctm_session_id'],
    ['conversation_projection_state', 'ctm_session_id'],
    ['conversation_content_generations', 'ctm_session_id'],
    ['ctm_runtime_events', 'ctm_session_id'],
    ['ctm_runtime_turns', 'ctm_session_id'],
    ['ctm_runtime_input_envelopes', 'ctm_session_id'],
    ['ctm_runtime_route_snapshots', 'ctm_session_id'],
    ['ctm_runtime_approvals', 'ctm_session_id'],
    // Deleting the goal projection cascades to its immutable contracts,
    // requirements, attempts, evidence, verification facts, and event ledger.
    ['ctm_runtime_goals', 'ctm_session_id'],
    ['runtime_tasks', 'ctm_session_id'],
    ['agent_sessions', 'ctm_session_id'],
    ['startup_tasks', 'ctm_session_id'],
    ['ctm_sessions', 'id'],
  ];
  const failures = [];
  for (const [table, column] of targets) {
    try {
      dbForTable(table).prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(id);
    } catch (error) {
      if (S.classifySqliteError(error) === 'sqlite_missing_relation') {
        syncOutbox._expectedSqlite(`replica-discard:${table}:missing`);
        continue;
      }
      failures.push({ table, error });
      syncOutbox._reportDbError(`replica-discard:${table}`, error, { sessionId: id });
    }
  }

  // These deletes are the retry tombstone. Keep synced_entities until every
  // idempotent domain delete and prior bookkeeping delete has succeeded.
  const bookkeeping = [
    ['sync_id_map', `DELETE FROM sync_id_map
      WHERE entity_type = 'ctm_session' AND origin_instance_id = ? AND origin_entity_id = ?`, [sourceInstanceId, id]],
    ['sync_outbox', `DELETE FROM sync_outbox
      WHERE entity_type = 'ctm_session' AND entity_id = ?`, [id]],
    ['synced_entities', `DELETE FROM synced_entities
      WHERE entity_type = 'ctm_session' AND entity_id = ? AND origin_instance_id = ?`, [id, sourceInstanceId]],
  ];
  if (!failures.length) {
    for (const [table, sql, params] of bookkeeping) {
      try {
        dbForTable(table).prepare(sql).run(...params);
      } catch (error) {
        failures.push({ table, error });
        syncOutbox._reportDbError(`replica-discard:${table}`, error, { sessionId: id });
        break;
      }
    }
  }
  if (failures.length) {
    const error = new Error(`Stale session replica cleanup will retry after ${failures.length} failed delete(s)`);
    error.code = 'CTM_SYNC_REPLICA_DELETE_RETRY';
    error.retryable = true;
    error.failures = failures.map(({ table, error: failure }) => ({
      table,
      code: String(failure?.code || ''),
      message: String(failure?.message || failure),
    }));
    throw error;
  }
}

function _normalizeAndValidateSyncBatchOnHandle(d, options = {}) {
  const sourceInstanceId = options.sourceInstanceId;
  const snapshot = options.snapshot === true;
  const localInstanceId = _currentHostedInstanceId();
  const normalized = [];
  for (const raw of options.entries || []) {
    const seq = snapshot ? Math.max(0, Number(options.snapshotSeq || 0) || 0)
      : Math.max(0, Number(raw.seq || raw.sync_seq || 0) || 0);
    const embeddedSource = syncOutbox._hostedToken(raw.sourceInstanceId || raw.source_instance_id || '', '');
    const entityType = syncOutbox._hostedToken(raw.entityType || raw.entity_type || '', '');
    const entityId = syncOutbox._syncEntityId(raw.entityId || raw.entity_id || '');
    const op = syncOutbox._hostedToken(raw.op || raw.operation || 'upsert', 'upsert');
    const payload = syncOutbox._parseSyncPayload(raw.payload);
    const operationId = _syncOperationId({
      operationId: raw.operationId || raw.operation_id
        || `${snapshot ? 'snapshot:' : ''}${sourceInstanceId}:${seq}:${entityType}:${entityId}:${op}`,
    });
    const originInstanceId = syncOutbox._hostedToken(raw.originInstanceId || raw.origin_instance_id
      || payload.originInstanceId || payload.origin_instance_id || sourceInstanceId, sourceInstanceId);
    const ownerInstanceId = syncOutbox._hostedToken(raw.currentOwnerInstanceId || raw.current_owner_instance_id
      || payload.currentOwnerInstanceId || payload.current_owner_instance_id || sourceInstanceId, sourceInstanceId);
    if (embeddedSource && embeddedSource !== sourceInstanceId) {
      return { ok: false, reason: 'source_instance_mismatch', entityType, entityId, seq };
    }
    if ((!snapshot && !seq) || !entityType || !entityId) {
      return { ok: false, reason: snapshot ? 'invalid_snapshot_entry' : 'invalid_entry', entityType, entityId, seq };
    }
    let contentGeneration = 0;
    let currentGeneration = 0;
    if (entityType === 'ctm_session') {
      contentGeneration = syncOutbox._incomingSyncContentGeneration(raw, payload);
      const current = writeLock._sessionContentGenerationOnHandle(d, entityId);
      currentGeneration = current.generation;
      if (current.fenced) {
        return { ok: false, reason: 'content_generation_fenced', entityType, entityId, seq, contentGeneration, currentGeneration };
      }
      if (contentGeneration < currentGeneration) {
        return { ok: false, reason: 'content_generation_stale', entityType, entityId, seq, contentGeneration, currentGeneration };
      }
      if (contentGeneration > currentGeneration && !snapshot) {
        return { ok: false, reason: 'content_generation_ahead', entityType, entityId, seq, contentGeneration, currentGeneration };
      }
      if (contentGeneration > currentGeneration
          && _sessionReplicaOwnedLocallyOnHandle(d, entityId, localInstanceId)) {
        return { ok: false, reason: 'session_owned_locally', entityType, entityId, seq, contentGeneration, currentGeneration };
      }
      payload.contentGeneration = contentGeneration;
      payload.content_generation = contentGeneration;
    }
    normalized.push({
      seq, operationId, entityType, entityId, op, payload, originInstanceId,
      currentOwnerInstanceId: ownerInstanceId, contentGeneration, currentGeneration,
    });
  }
  return { ok: true, entries: normalized };
}

function _domainOutboxEntryIsLocalOnHandle(d, entry = {}, localInstanceId = _currentHostedInstanceId()) {
  const entityType = syncOutbox._hostedToken(entry.entityType || entry.entity_type || '', '');
  const entityId = syncOutbox._syncEntityId(entry.entityId || entry.entity_id || '');
  const payload = entry.payload && typeof entry.payload === 'object' ? entry.payload : {};
  const direct = {
    origin_instance_id: entry.originInstanceId || entry.origin_instance_id || payload.originInstanceId || payload.origin_instance_id || '',
    current_owner_instance_id: entry.currentOwnerInstanceId || entry.current_owner_instance_id || payload.currentOwnerInstanceId || payload.current_owner_instance_id || '',
  };
  if (!_syncRowIsLocal(direct, localInstanceId)) return false;
  const payloadRow = syncOutbox._syncPayloadRecord(payload, entityType === 'folder' ? 'folder' : entityType === 'prompt' ? 'prompt' : entityType === 'ctm_session' ? 'task' : '');
  if (payloadRow && Object.keys(payloadRow).length && !_syncRowIsLocal(payloadRow, localInstanceId)) return false;
  if (entityType === 'setting' && entityId && writeLock._tableExists('sync_id_map')) {
    const row = d.prepare(`
      SELECT origin_instance_id
      FROM sync_id_map
      WHERE entity_type = 'setting' AND local_entity_id = ?
      ORDER BY updated_at DESC
      LIMIT 1
    `).get(entityId);
    const origin = syncOutbox._hostedToken(row?.origin_instance_id || '', '');
    if (origin && origin !== localInstanceId) return false;
  }
  return true;
}

// the per-machine LAN
// TLS advertisement — the pool machine's `https` LAN listener fingerprint and URLs — persisted on
// the member's `machines` row so a roster push carries it and a receiver can read it back.
//
// SHAPE — ENSURE-ONLY, no ladder step (the same choice as lib/migrations/v63-machine-self-outbound-only.js).
// The release contract requires the ctm ladder versions to ascend with no gap (packages/shared/release-contract.js
// copyVersions: "index N holds M, expected N+1"), so the column is added on FIRST USE instead. It lives
// HERE, beside the `machines` CREATE this file already owns, rather than in a lib/migrations file, so
// db.js's forward closure does not grow for one column (this part is already in it, and this is a
// sanctioned DDL site — lint/ddl-outside-runner.config.json). db/parts/14-record-sync.js (the writers)
// and db/parts/08-migrate-to-2.js (the reader) call it as `currentHosted.ensureMachineLanTls(d)`.
// SQLite has no `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, so the add is guarded by its own PRAGMA read,
// and a handle that already has the column is remembered (WeakSet) so the guard runs once per connection,
// not per call.
//
// The column is a JSON object `{ fingerprint, urls:[…] }` — the LAN listener's lowercase-hex SHA-256 DER
// fingerprint (lib/lan-tls.js) and its `https://<ip>:<port>` URLs — defaulting to '{}'. A row that stores
// '{}' (or a garble, which the reader parses as null) advertises nothing.
const LAN_TLS_DDL = "ALTER TABLE machines ADD COLUMN lan_tls_json TEXT NOT NULL DEFAULT '{}'";

// the per-machine PEER identity
// advertisement — this member's Ed25519 `memberKey` (base64 SPKI DER, lib/peer-identity.js) and its
// own `https` relay origins — persisted on the member's `machines` row so the roster carries it and a
// receiver can read it back. Same ensure-only shape, same rationale and same call sites as
// ensureMachineLanTls above (`currentHosted.ensureMachinePeer(d)` from db/parts/14-record-sync.js and
// db/parts/08-migrate-to-2.js).
//
// The column is a JSON object `{ memberKey, relayOrigins:[…] }` — defaulting to '{}'. A row that stores
// '{}' (or a garble, which the reader parses as null) advertises nothing: no key means no peer lane
// so `relayOrigins` alone are never stored.
const PEER_DDL = "ALTER TABLE machines ADD COLUMN peer_json TEXT NOT NULL DEFAULT '{}'";

// the per-member
// record REVISION — the integer that lets one copy of a member's row be told from an earlier, stale one
// (`applyMemberUpsert` writes the address facts only when the incoming rev is greater). Same ensure-only
// shape, same rationale and same call sites as ensureMachineLanTls/ensureMachinePeer above
// (`currentHosted.ensureMachineRecordRev(d)` from db/parts/14-record-sync.js's writer and
// db/parts/08-migrate-to-2.js's reader).
//
// The column is a plain INTEGER, 0 = "legacy/unversioned" (the value a row written before this work
// package holds).
const RECORD_REV_DDL = 'ALTER TABLE machines ADD COLUMN record_rev INTEGER NOT NULL DEFAULT 0';

function _dbTableExists(db, table) {
  try {
    return !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  } catch {
    return false; // expected: a handle that cannot read sqlite_master (pre-boot) has nothing to alter
  }
}

function _dbTableHasColumn(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  } catch {
    return false; // expected: no such table on an old/partial database -> nothing to alter
  }
}

const _ensured = new WeakSet();
// a SEPARATE memo from `_ensured` on purpose —
// the two columns are added by two independent ensures, and a shared memo would let the first one
// short-circuit the second on a handle that predates both (an old database, which is exactly the case
// these ensures exist for).
const _ensuredPeer = new WeakSet();
// the same separate-memo rule for machines.record_rev — a third independent ensure on handles
// that may predate all three columns.
const _ensuredRecordRev = new WeakSet();

/** Add machines.lan_tls_json if the table exists and lacks it. Idempotent; returns 1 when it altered. */
function ensureMachineLanTls(db) {
  if (!db || _ensured.has(db)) return 0;
  if (!_dbTableExists(db, 'machines')) return 0; // not remembered: the machines CREATE may come later
  let altered = 0;
  if (!_dbTableHasColumn(db, 'machines', 'lan_tls_json')) {
    db.exec(LAN_TLS_DDL);
    altered = 1;
  }
  _ensured.add(db);
  return altered;
}

/** Add machines.record_rev if the table exists and lacks it. Idempotent; returns 1 when it altered. */
function ensureMachineRecordRev(db) {
  if (!db || _ensuredRecordRev.has(db)) return 0;
  if (!_dbTableExists(db, 'machines')) return 0; // not remembered: the machines CREATE may come later
  let altered = 0;
  if (!_dbTableHasColumn(db, 'machines', 'record_rev')) {
    db.exec(RECORD_REV_DDL);
    altered = 1;
  }
  _ensuredRecordRev.add(db);
  return altered;
}

/** Add machines.peer_json if the table exists and lacks it. Idempotent; returns 1 when it altered. */
function ensureMachinePeer(db) {
  if (!db || _ensuredPeer.has(db)) return 0;
  if (!_dbTableExists(db, 'machines')) return 0; // not remembered: the machines CREATE may come later
  let altered = 0;
  if (!_dbTableHasColumn(db, 'machines', 'peer_json')) {
    db.exec(PEER_DDL);
    altered = 1;
  }
  _ensuredPeer.add(db);
  return altered;
}

exports._machinesDb = _machinesDb;
exports.ensureMachineLanTls = ensureMachineLanTls;
exports.ensureMachinePeer = ensureMachinePeer;
exports.ensureMachineRecordRev = ensureMachineRecordRev;
exports._ensureMachineRegistrySchema = _ensureMachineRegistrySchema;
exports._currentHostedInstanceId = _currentHostedInstanceId;
exports.getOrCreateInstanceIdentity = getOrCreateInstanceIdentity;
exports.withBoundedIdentityLock = withBoundedIdentityLock;
exports._ensureHostedPrimarySchema = _ensureHostedPrimarySchema;
exports._ensureSyncedEntitiesOriginKey = _ensureSyncedEntitiesOriginKey;
exports.isSameOwnerLineage = isSameOwnerLineage;
exports.getOwnerLineageComponent = getOwnerLineageComponent;
exports.restampOwnerLineage = restampOwnerLineage;
exports.listHostedWorkspaceBindings = listHostedWorkspaceBindings;
exports.getCurrentHostedInstanceId = getCurrentHostedInstanceId;
exports._currentHostedInstanceIdStrict = _currentHostedInstanceIdStrict;
exports.getCurrentHostedInstanceIdStrict = getCurrentHostedInstanceIdStrict;
exports.getHostedIdentityState = getHostedIdentityState;
exports.acquireLease = acquireLease;
exports.renewLease = renewLease;
exports.transferLease = transferLease;
exports.transferSessionOwnership = transferSessionOwnership;
exports._syncOperationId = _syncOperationId;
exports._syncRowIsLocal = _syncRowIsLocal;
exports._sessionReplicaOwnedLocallyOnHandle = _sessionReplicaOwnedLocallyOnHandle;
exports._discardStaleSessionReplicaOnHandle = _discardStaleSessionReplicaOnHandle;
exports._normalizeAndValidateSyncBatchOnHandle = _normalizeAndValidateSyncBatchOnHandle;
exports._domainOutboxEntryIsLocalOnHandle = _domainOutboxEntryIsLocalOnHandle;
