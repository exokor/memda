'use strict';

// The ONE health-state list the machines rollup's keys are built from. A top-level
// edge on purpose — the dependency lint must see it — and it is acyclic: lib/machine-registry.js
// neither requires this module nor anything that does (server.js is this builder's only caller).
const { HEALTH_STATES } = require('./machine-registry');

const DEFAULT_SCHEMA_VERSION = 1;

function _string(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function _truthy(value) {
  return ['1', 'true', 'yes', 'on'].includes(_string(value).toLowerCase());
}

function _envFlag(env, name) {
  // Real process.env goes through the canonical registry parser; injected
  // test envs (this file's own suite constructs many) keep the original
  // raw truthy-token check verbatim.
  if (env === process.env) return require('./env-flags').boolFlag(name, false);
  return _truthy(env && env[name]);
}

function _syncFeatureEnabled(kind, env, options = {}) {
  if (typeof options.syncFeatureEnabled === 'function') return !!options.syncFeatureEnabled(kind);
  const resolvedEnv = env || process.env;
  if (resolvedEnv === process.env) {
    try {
      const db = require('../db');
      if (typeof db._syncFeatureEnabled === 'function') return !!db._syncFeatureEnabled(kind);
    } catch {}
  }
  // Sync is on when peers are configured — the retired hybrid-sync
  // enable flag is no longer read. Same predicate as db.js's _syncFeatureEnabled and the
  // worker's start gate; the parse lives in lib/hosted-sync-worker.js (it must not require db.js).
  if (!require('./hosted-sync-worker').syncEnabledByConfig(resolvedEnv)) return false;
  const token = String(kind || '').toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  if (!token) return true;
  const flag = resolvedEnv[`CTM_SYNC_${token}_ENABLED`];
  return !['0', 'false', 'no', 'off'].includes(String(flag || '').trim().toLowerCase());
}

function _phase(phase, name, status, conflictPolicy, extra = {}) {
  return {
    phase,
    name,
    status,
    enabled: status === 'available' || status === 'enabled',
    conflictPolicy,
    ...extra,
  };
}

function _phaseEnabledBySchema(hybridEnabled, hasOwnership, hasOutbox) {
  return hybridEnabled && hasOwnership && hasOutbox;
}

// The v2 memory round's last report, wherever the worker keeps it: the peers loop records it
// under lastResult.machineProbe, the machines-only loop under machines (both are the
// _sweepMachines result). null when no sweep has reached a machine yet.
function _brainSyncFromWorker(worker) {
  const probe = worker.lastResult && worker.lastResult.machineProbe;
  if (probe && probe.brainSync && typeof probe.brainSync === 'object') return probe.brainSync;
  const machines = worker.machines;
  if (machines && machines.brainSync && typeof machines.brainSync === 'object') return machines.brainSync;
  return null;
}

// The last sweep's VERDICT, read
// off the worker's own machines block (`status().machines` is the `_sweepMachines` result, which now
// carries `sweep` on every return — probed, empty_scope, discarded and error alike). Served anywhere
// the rest of the rollup is served, so `/api/services/status` (and the instance manifest) can name
// why the fleet stopped moving instead of showing four frozen rows. null = no sweep has returned yet.
function _sweepFromWorker(worker) {
  const sweep = worker && worker.machines && worker.machines.sweep;
  return sweep && typeof sweep === 'object' ? sweep : null;
}

function buildInstanceSyncStatus(options = {}) {
  const env = options.env || process.env;
  const manifest = options.manifest || {};
  const workspaceBindings = options.workspaceBindings || {};
  const localEdge = options.localEdge || {};
  const schema = options.schema || {};
  const schemaProvided = Object.prototype.hasOwnProperty.call(options, 'schema');
  const syncEnabled = _syncFeatureEnabled('', env, options);
  // Sync is on when peers are configured, so a declared mode must not mask it. The
  // manifest always carries a mode (lib/instance-manifest.js:229 defaults an unset CTM_SYNC_MODE
  // to the literal 'none'), which used to make a host with a configured peer — its worker
  // pushing, its producers enqueueing — report `enabled:false` / `mode:'none'` here. The
  // declared mode is honoured when it names a real policy ('hybrid', 'mirror', ...); an
  // absent-or-'none' declaration is "no policy stated", and the peer predicate decides.
  const declaredMode = _string(manifest.sync && manifest.sync.mode) || _string(env.CTM_SYNC_MODE);
  const mode = declaredMode && declaredMode !== 'none' ? declaredMode : (syncEnabled ? 'hybrid' : 'none');
  const hybridEnabled = mode !== 'none' && syncEnabled;
  const instanceId = _string(manifest.instanceId) || _string(env.CTM_INSTANCE_ID);
  const peerInstanceId = _string((manifest.sync && manifest.sync.peerInstanceId) || env.CTM_SYNC_PEER_INSTANCE_ID);
  const hasOwnership = !!schema.ownership?.implemented;
  const hasOutbox = !!schema.outbox?.implemented;
  const hasDurableSyncSchema = _phaseEnabledBySchema(hybridEnabled, hasOwnership, hasOutbox);
  const outboxStats = schema.outbox || {};
  const worker = schema.worker || {};
  // Supplied by the caller (see the `machines` key in the return below).
  const machinesInput = options.machines && typeof options.machines === 'object' ? options.machines : {};

  const warnings = [];
  if (mode !== 'none' && !hybridEnabled) warnings.push('sync_mode_configured_but_hybrid_sync_disabled');
  if (hybridEnabled && !peerInstanceId) warnings.push('sync_enabled_without_peer_instance');
  if (hybridEnabled && schemaProvided && !hasOwnership) warnings.push('sync_enabled_without_ownership_schema');
  if (hybridEnabled && schemaProvided && !hasOutbox) warnings.push('sync_enabled_without_outbox_schema');

  return {
    ok: true,
    schemaVersion: DEFAULT_SCHEMA_VERSION,
    instanceId,
    mode,
    enabled: hybridEnabled,
    peerInstanceId,
    invariant: {
      oneActivePrimaryPerJob: true,
      livePtyHandoff: 'unsupported',
      activeActiveDbReplication: 'unsupported',
      liveSqliteFileSync: 'unsupported',
    },
    ownership: {
      defaultOwnerInstanceId: instanceId,
      mutationOwner: manifest.primary === false ? 'primary-peer' : 'this-instance',
      implemented: hasOwnership,
      tables: schema.ownership?.tables || {},
      rowCounts: schema.ownership?.rowCounts || {},
      fields: [
        'origin_instance_id',
        'current_owner_instance_id',
        'source_instance_id',
        'operation_id',
        'sync_seq',
        'sync_status',
        'conflict_policy',
      ],
    },
    outbox: {
      enabled: hybridEnabled,
      lastInboundSeq: Number.isFinite(Number(outboxStats.lastInboundSeq)) ? Number(outboxStats.lastInboundSeq) : null,
      lastOutboundSeq: Number.isFinite(Number(outboxStats.lastOutboundSeq)) ? Number(outboxStats.lastOutboundSeq) : null,
      durable: hasOutbox,
      pendingCount: Number(outboxStats.pendingCount || 0) || 0,
      appliedSourceCount: Number(outboxStats.appliedSourceCount || 0) || 0,
      conflictCount: Number(outboxStats.conflictCount || 0) || 0,
    },
    transport: {
      enabled: hybridEnabled && worker.started === true,
      started: worker.started === true,
      peerCount: Number(worker.peers || 0) || 0,
      intervalMs: Number(worker.intervalMs || 0) || null,
      running: !!worker.running,
      lastResult: worker.lastResult || null,
      // Per-peer pull records, and what the push half did per peer —
      // {peer, lastAttemptAt, lastOkAt, lastDeliveredSeq, lastError}.
      pull: Array.isArray(worker.lastResult && worker.lastResult.results) ? worker.lastResult.results : [],
      push: Array.isArray(worker.push) ? worker.push : [],
      // The v2 memory round (lib/memory-sync.js runBrainMemberRound,
      // driven by the machine-registry sweep) is the ONLY brain transport left — the v1
      // outbox pair and its local prune were retired with migration 104. The round's report
      // ({ok, members:[...]}) rides the sweep result: `lastResult.machineProbe.brainSync` in
      // the peers loop, `machines.brainSync` in the machines-only loop. null before the first
      // tick that reached a machine.
      brainSync: _brainSyncFromWorker(worker),
    },
    // The machine registry's rollup —
    // how many boxes this hub knows and where they stand. The CALLER supplies it
    // (options.machines, built by lib/machine-registry.js summarizeMachines) because this builder
    // is pure: it opens no handle and probes nothing. Absent input reads as "no machines known",
    // which is the truth for a hub with no registry rows.
    // The state keys come from HEALTH_STATES, never a literal list — the
    // literal one this replaces silently dropped 'restarting' the moment it was added. HEALTH_STATES
    // is a frozen array with no requires of its own, so this is not a cycle.
    machines: {
      count: Number(machinesInput.count || 0) || 0,
      ...Object.fromEntries(HEALTH_STATES.map((state) => [state, Number(machinesInput[state] || 0) || 0])),
      hubNetworkSuspect: machinesInput.hubNetworkSuspect === true,
      // The sweep's own verdict, so a frozen fleet names the branch it took.
      sweep: _sweepFromWorker(worker),
    },
    exchange: {
      workspaceBindingsReady: !!workspaceBindings.enabled,
      workspaceBindingCount: Array.isArray(workspaceBindings.bindings) ? workspaceBindings.bindings.length : 0,
      localEdgeReady: localEdge.status === 'online',
      localEdgeStatus: _string(localEdge.status) || 'disabled',
      mutationGate: 'owner_instance_required',
      liveSessionHandoff: 'stopped_or_checkpointed_only',
    },
    phases: [
      _phase(0, 'instance_manifest', 'available', 'none'),
      _phase(1, 'ownership_schema', hasOwnership ? 'available' : 'planned', 'owner_instance_required'),
      _phase(2, 'transactional_outbox', hasOutbox ? 'available' : 'planned', 'idempotent_consumer'),
      _phase(3, 'prompts_preferences', (hasDurableSyncSchema || _syncFeatureEnabled('prompts', env, options) || _syncFeatureEnabled('folders', env, options) || _syncFeatureEnabled('settings', env, options)) ? 'enabled' : 'planned', 'manual_or_last_writer_wins'),
      // Phase 4 is `enabled` when the completed-session kinds are on AND the schema
      // that carries them exists.
      // Removed the transcripts contribution: a stopped session's transcript is no longer
      // shipped to a peer, so a transcript-replica table can no longer enable this phase.
      _phase(4, 'completed_session_metadata', (hasDurableSyncSchema || _syncFeatureEnabled('completed_sessions', env, options) || _syncFeatureEnabled('sessions', env, options)) ? 'enabled' : 'planned', 'append_only_by_origin'),
      // Brain replication (memories/knowledge/entities/people) is enabled by
      // CONFIGURATION — the same peers predicate as every other sync kind — not by the retired
      // CTM_SYNC_MEMDA_MEMORY_ENABLED opt-in switch (that switch is still honoured as an explicit
      // opt-OUT through the shared helper, so an operator who set '0' keeps it off).
      _phase(5, 'memda_memory_sources', _syncFeatureEnabled('memda_memory', env, options) ? 'enabled' : 'planned', 'append_only_source_records'),
      _phase(6, 'stopped_session_handoff', _envFlag(env, 'CTM_SYNC_STOPPED_SESSION_HANDOFF_ENABLED') ? 'enabled' : 'planned', 'explicit_owner_transfer'),
      _phase(7, 'local_edge_capabilities', _envFlag(env, 'CTM_LOCAL_EDGE_ENABLED') ? 'enabled' : 'planned', 'capability_lease'),
    ],
    warnings,
  };
}

module.exports = {
  buildInstanceSyncStatus,
};
