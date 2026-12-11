'use strict';

// Core owner authority and telemetry-only read-pool operations. Kept separate
// from the shared dispatcher contract so its vendored runtime stays bounded.
const CTM_DOMAIN_OPERATION_META = {
  getSessionQueueOrigin: { kind: 'read', equality: 'exact', domain: 'core', tables: ['session_queue_origin'] },
  backfillSessionQueueOrigins: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['session_queue_origin', 'ctm_sessions', 'worker_sessions'] },
  setSessionLeadEffort: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['session_lead_effort'] },
  deleteSessionLeadEffort: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['session_lead_effort'] },
  setSessionLeadModel: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['session_lead_model'] },
  insertSessionLeadModelIfAbsent: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['session_lead_model'] },
  deleteSessionLeadModel: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['session_lead_model'] },
  recordLeadModelPinScan: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['lead_model_pin_scans'] },
  setSessionLeadRoute: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['session_lead_route'] },
  deleteSessionLeadRoute: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['session_lead_route'] },
  setSessionLeadToken: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['session_lead_token'] },
  deleteSessionLeadToken: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['session_lead_token'] },
  saveCodingModelProfile: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['coding_model_profiles'] },
  // The durable
  // launch-generation allocator and the coding-session model-owner operations are OWNER-LOCAL
  // core operations. The production model runtimes reach them through server.js's
  // `_runCtmDbWorkerOp`, whose domain routing (`lib/dal.js#resolveDomain`) reads exactly this
  // table: with no entry here it resolves null and the op silently falls through to the BASE
  // (firehose) worker, which then opens a SECOND core.db handle of its own instead of using the
  // dedicated core writer queue. `sqlite-only`/`exact`/`core` is the existing owner-local
  // convention above — no queue, worker class, retry, timeout or schema is declared here.
  // `tables` lists every table the op reads or writes (reserve reads the persisted floors it
  // allocates above; adopt is the union of reserve's and bind's).
  reserveCodingSessionGeneration: {
    kind: 'sqlite-only', equality: 'exact', domain: 'core',
    tables: ['coding_session_launch_generations', 'coding_session_model_state', 'session_lead_route', 'session_lead_token', 'session_lead_token_staging', 'session_subagent_pick_launch', 'coding_model_transitions'],
  },
  adoptCodingSessionModelOwner: {
    kind: 'sqlite-only', equality: 'exact', domain: 'core',
    tables: ['coding_session_launch_generations', 'coding_session_model_state', 'session_lead_route', 'session_lead_token', 'session_lead_token_staging', 'session_subagent_pick_launch', 'coding_model_transitions', 'agent_sessions', 'startup_tasks'],
  },
  bindCodingSessionModelState: {
    kind: 'sqlite-only', equality: 'exact', domain: 'core',
    tables: ['coding_session_model_state', 'coding_session_launch_generations', 'agent_sessions', 'startup_tasks'],
  },
  persistCodingSessionModelObservation: {
    kind: 'sqlite-only', equality: 'exact', domain: 'core',
    tables: ['coding_session_model_state', 'agent_sessions', 'startup_tasks'],
  },
  // The approved
  // session-model-intent read is owner-local core metadata — a plain bounded read of ONE table, with
  // no table guessing. It is deliberately NOT a mutation: the existing begin/commit transition
  // transport stays the only way approved intent is written, and there is no generic intent writer.
  getSessionModelIntent: { kind: 'read', equality: 'exact', domain: 'core', tables: ['session_model_intent'] },
  // This extends the two EXISTING transition writes with the intent table they now read/write, plus
  // the parent/mapped-owner rows `begin` checks a new approval against (ctm_sessions parent and the
  // real agent_sessions owner mapping). Every previously declared table is preserved.
  beginCodingModelTransition: {
    kind: 'sqlite-only', equality: 'exact', domain: 'core',
    tables: ['coding_model_transitions', 'session_model_intent', 'ctm_sessions', 'agent_sessions'],
  },
  advanceCodingModelTransition: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['coding_model_transitions'] },
  commitCodingModelTransition: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['coding_model_transitions', 'session_model_intent', 'session_lead_route', 'session_lead_effort', 'session_lead_token', 'session_lead_token_staging', 'startup_tasks', 'sync_outbox', 'agent_sessions'] },
  recordCodingModelTransitionFork: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['coding_model_transitions', 'session_lead_token_staging'] },
  stageSessionLeadToken: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['session_lead_token_staging'] },
  clearStagedSessionLeadToken: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['session_lead_token_staging'] },
  getActiveCodingModelTransitionForSession: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['coding_model_transitions'] },
  recordLeadRouteLaunchOwnership: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['session_lead_route', 'session_lead_token'] },
  upsertDelegatePrefMirrorFromLadder: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['delegate_pref_mirror'] },
  setSessionSubagentPickLaunch: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['session_subagent_pick_launch'] },
  deleteOwnedSessionSubagentPickLaunch: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['session_subagent_pick_launch', 'delegate_pref_mirror'] },
  deleteDelegatePrefMirrorSession: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['delegate_pref_mirror'] },
  runOwnerAuthMutation: { kind: 'write', equality: 'exact', domain: 'core' },
  readOwnerAuthStore: { kind: 'read', equality: 'exact', domain: 'core' },
  hasTerminalDraftRequestCancellation: { kind: 'read', equality: 'exact', domain: 'core' },
  // The owner CAS that converts a legacy workspace identity and the owner-authorized
  // provider source-generation binding are core-domain metadata mutations (write/exact).
  revalidateSessionWorkspaceSelection: { kind: 'write', equality: 'exact', domain: 'core', tables: ['session_workspace_activity'] },
  bindSessionWorkspaceActivitySource: { kind: 'write', equality: 'exact', domain: 'core', tables: ['session_workspace_activity'] },
  hubRoleStoreMutate: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['hub_role', 'hub_role_operations', 'machine_responsibilities', 'population_assignment', 'population_origin_bindings', 'coordinator_switch', 'machine_id_aliases', 'instance_lineage'] }, // The hub role store's one owner-mutation surface (lib/storage/hub-role-store.js store, ensure-only schema in lib/migrations/hub-role.js) — hub_role, hub_role_operations, machine_responsibilities, the population_assignment singleton, the population_origin_bindings roots and the coordinator_switch rows are all core rows of the same file; `machine_id_aliases` (the durable proven old→new id mapping, ensure-only schema in lib/migrations/hub-role.js) and `instance_lineage` (the core lineage graph the alias-heal reads for the machine's own prior ids) are the two extra core tables the alias ops read/write
  // OWNER HALF: the linear history journal's single owner-mutation surface
  // (lib/storage/population-history-store.js, ensure-only schema in lib/migrations/population-history.js).
  // `write` + `requiresPg` (NOT sqlite-only), exactly like applySyncEntries: this op also writes FILES
  // (the transcript chunks its per-source applier lands), so its reconcilable row-level intent is a
  // durable data mutation and not a host-local side effect. All five tables are core — the same file as
  // the ctm_sessions rows it journals — so Gate 2i's tables list matches the domain tag exactly.
  populationHistoryMutate: { kind: 'write', equality: 'exact', requiresPg: true, domain: 'core', tables: ['population_history_entries', 'population_history_sources', 'population_history_fanout', 'population_history_replicas', 'population_history_file_seed'] },
  // Verified peer host observations belong to this hub's telemetry owner.
  recordPeerHostSamples: { kind: 'sqlite-only', equality: 'exact', domain: 'telemetry', tables: ['peer_host_samples', 'peer_host_history'] },
  readPeerHostHistory: { kind: 'read', equality: 'exact', domain: 'telemetry', tables: ['peer_host_samples', 'peer_host_history'] },
  latestContextTruthBatch: { kind: 'read', equality: 'exact', domain: 'telemetry' },
  readCanonicalAgentEvents: { kind: 'read', equality: 'exact', domain: 'telemetry' },
  readSessionDiagnostics: { kind: 'read', equality: 'exact', domain: 'telemetry' },
  readRuntimeThreadHistory: { kind: 'read', equality: 'exact', domain: 'telemetry' },
  listPromptExecutions: { kind: 'read', equality: 'exact', domain: 'telemetry' },
  listPromptExecutionPairs: { kind: 'read', equality: 'exact', domain: 'telemetry' },
  listPromptExecutionSessions: { kind: 'read', equality: 'exact', domain: 'telemetry' },
  promptExecutionStats: { kind: 'read', equality: 'exact', domain: 'telemetry' },
};

// The session_workspace_activity owner-write names are DERIVED from the metadata above —
// never a hand-kept second list, so a new declaration cannot drift from the registry that
// lib/db-domains.js's CTM_WRITE_OPS concatenates (Gate 2c/2c-inventory requires every
// domain-tagged write op to be registered there).
const WORKSPACE_ACTIVITY_OWNER_WRITE_OPS = Object.freeze(
  Object.entries(CTM_DOMAIN_OPERATION_META)
    .filter(([, meta]) => meta.kind === 'write' && Array.isArray(meta.tables)
      && meta.tables.includes('session_workspace_activity'))
    .map(([name]) => name),
);

module.exports = { CTM_DOMAIN_OPERATION_META, WORKSPACE_ACTIVITY_OWNER_WRITE_OPS };
