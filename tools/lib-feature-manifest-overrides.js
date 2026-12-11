'use strict';

// Force-lists, reviewed notes and field pins for the feature-manifest generator
// (tools/generate-feature-manifest.js). DATA ONLY -- the generator owns the mechanics and
// applies these tables in the order documented in buildManifest().
//
// Why this module exists: the generator derives a declaration from a RAW `process.env.<NAME>`
// read. A live flag read through a sanctioned helper (boolFlag/intFlag/strFlag in
// lib/env-flags.js) or through a destructured `env.X` is invisible to that scan, and a RETIRED
// flag has no read at all -- so a plain `--write` would silently drop a live flag from the
// ledger, or un-retire a dead one. Each table below carries the reviewed declaration the
// ledger of record must hold for one of those names. Every name was re-checked against HEAD:
// the live tables name a reader that exists today, the removed table a name with no reader.
//
// Nothing here changes runtime behaviour: the manifest is DECLARATIVE.

const DOC_REF = 'the flag triage in lib-feature-manifest-overrides.js';
// The reviewed triage applied to the bare opt-in switches the heuristic had parked
// at `experimental` with the generator's placeholder expiry (a date now in the past).
const TRIAGE_NOTE = "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence";

// Boolean flags forced `stable`/`defaultOn: true`: the polarity flips and the live
// flags whose read moved onto `boolFlag(name, true)`. A `note` is emitted only where the
// ledger carries one.
const F5_STABLE_OVERRIDES = {
  ctm: [
    { env: "CTM_CODEX_APPSERVER_READINESS", note: "shared enum parser at lib/codex-readiness-flag.js; empty/1 defaults to readiness, 0 disables it, and proxy-shadow/proxy-canary are explicit modes, so the raw process.env scanner cannot discover this stable default-on control" },
    { env: "MEMDA_CRASH_LOG_PATH", note: "Memda crash-log path override, read through resolveCrashLogPath(env) in lib/memda-supervisor.js; no raw process.env read exists, so a plain regeneration would drop ctm_memda_crash_log_path" },
    { env: "CTM_REVIEW_WORKER_SHELL", note: "review-worker shell switch read as an injected env member (lib/session-create/worker-launch-sandbox.js `env.CTM_REVIEW_WORKER_SHELL === '0'`); no raw process.env read exists, so a plain regeneration would drop ctm_ctm_review_worker_shell" },
    { env: "CTM_PAINTED_ROWS_STORE" },
    { env: "CTM_APPROVAL_RULE_RISK_FLOOR" },
    { env: "CTM_TOKEN_STALE_DIAGNOSTIC" },
  ],
  memda: [
    { env: "MEMDA_MODEL_COMPLETION_AUTHORITY" },
    { env: "MEMDA_SKILL_SNAPSHOT_RESPONSIVE" },
    { env: "MEMDA_OLLAMA_FULL_TOOL_CATALOG" },
    { env: "CTM_TELEMETRY" },
    { env: "MEMDA_ARTIFACT_PROVENANCE_V1" },
    { env: "MEMDA_BROWSER_USE" },
    { env: "MEMDA_CODING_EVENT_SPINE" },
    { env: "MEMDA_CODING_HOOK_REGISTRY" },
    { env: "MEMDA_CODING_JOURNAL_NARRATIVE" },
    { env: "MEMDA_MCP_AUTO_CONFIG" },
    { env: "MEMDA_MODEL_GOAL_TOOL" },
  ],
};

// Numeric tunables forced `ops`/`tunable: true` with their reviewed default, read through
// `intFlag(name, def)`/`strFlag` (invisible to the raw scan).
const ENV_FLAGS_TUNABLE_OVERRIDES = {
  ctm: [
    { env: "CTM_METADATA_SYNC_READPOOL_TIMEOUT_MS", default: 10000 },
    { env: "CTM_TOKEN_STALE_DIAGNOSTIC_MS", default: 120000 },
    { env: "CTM_TOKEN_STALE_MS", default: 120000 },
  ],
  memda: [
    { env: "MEMDA_BRAIN_READ_WORKER_MAX_RESULT_BYTES", default: 1024 },
    // chrome-capability.js reads this through `Number(strFlag(...))`; the raw scan cannot
    // see a helper read, so the declaration is kept here (the same shape as its siblings).
    { env: "MEMDA_BROWSER_SCREENSHOT_TIMEOUT_MS", default: 30 },
    { env: "MEMDA_ACTION_MEMORY_EMBEDDING_COOLDOWN_MS", default: 0 },
    { env: "MEMDA_ACTION_MEMORY_EMBEDDING_FAILURE_THRESHOLD", default: 0 },
    { env: "MEMDA_ACTION_MEMORY_EMBEDDING_TIMEOUT_MS", default: 0 },
    { env: "MEMDA_CODE_HASH_REFRESH_MS", default: 600000, note: "numeric tunable; min 60000" },
    { env: "MEMDA_DEADLINE_WRAPUP_RESERVE_MS", default: 0 },
    { env: "MEMDA_HARVEST_MAX_FILE_BYTES", default: 0 },
    { env: "MEMDA_HARVEST_MAX_FILES_PER_SOURCE", default: 0 },
    { env: "MEMDA_HARVEST_MAX_JSONL_LINE_CHARS", default: 0 },
    { env: "MEMDA_HARVEST_MAX_SOURCE_BYTES", default: 0 },
    { env: "MEMDA_HARVEST_MAX_TEXT_CHARS", default: 0 },
    { env: "MEMDA_HARVEST_QUARANTINE_MS", default: 0 },
    { env: "MEMDA_HARVEST_SOURCE_BUDGET_MS", default: 0 },
    { env: "MEMDA_HARVEST_SOURCE_LOG_THRESHOLD_MS", default: 1000 },
    // A later commit moved the telemetry-cleanup batch size read out of packages/agent/api-memda.js
    // (raw `process.env.MEMDA_TELEMETRY_CLEANUP_BATCH_SIZE`) onto `strFlag('...')` in
    // packages/agent/lib/telemetry-db.js, so the raw scan no longer sees it and a plain regeneration
    // would drop the declaration (committed default 10).
    { env: "MEMDA_TELEMETRY_CLEANUP_BATCH_SIZE", default: 10 },
  ],
};

// Genuine config (ports/paths/tokens) read through `strFlag`/`env.X` and forced `ops` with the
// reviewed note -- the shape the heuristic gives a genuine-config NAME, which the scan cannot
// see because the read is not a raw `process.env.X` literal.
const CONFIG_OVERRIDES = {
  ctm: [
    { env: "MEMDA_PORT", note: "genuine config" },
    { env: "MEMDA_DATA_DIR", note: "genuine config" },
    { env: "MEMDA_SESSION_DIR", note: "genuine config" },
    { env: "MEMDA_API_TOKEN", note: "genuine config" },
  ],
  memda: [
    { env: "CTM_DB_PATH", note: "genuine config" },
    { env: "CTM_DB_PG_URL", note: "genuine config" },
    { env: "MEMDA_DB_PG_URL", note: "genuine config" },
    { env: "MEMDA_WORKSPACE_DIR", note: "persona/workspace prompt dir (default ~/.memda), distinct from MEMDA_DATA_DIR" },
    { env: "MEMDA_BENCH_FIXTURE_ROOT", note: "genuine config" },
    // A chrome-path config read through `strFlag(...)` in chrome-capability.js; the raw scan
    // cannot see a helper read, so it is declared here like the other *_PATH config names.
    { env: "MEMDA_CHROME_PATH", note: "genuine config" },
    { env: "MEMDA_LOCKS_DIR", note: "genuine config" },
    { env: "MEMDA_MCP_CTM_HOST", note: "genuine config" },
    { env: "MEMDA_TELEMETRY_URL", note: "genuine config" },
    { env: "MEMDA_WEBHOOK_SECRET", note: "genuine config" },
    // Same move as MEMDA_TELEMETRY_CLEANUP_BATCH_SIZE above: the cleanup checkpoint
    // mode read is now `strFlag('MEMDA_TELEMETRY_CLEANUP_CHECKPOINT_MODE', '')` in
    // packages/agent/lib/telemetry-db.js, invisible to the raw scan.
    { env: "MEMDA_TELEMETRY_CLEANUP_CHECKPOINT_MODE", note: "genuine config" },
    // A security flow-back replaced the three raw `process.env.MEMDA_TELEMETRY_SECRET`
    // reads in packages/agent/http/telemetry-api.js with `telemetryAdminAuth(params)`, which reads the
    // secret through `strFlag('MEMDA_TELEMETRY_SECRET', '')` in packages/agent/lib/telemetry-db.js. The raw
    // scan can no longer see the name, so a plain regeneration drops the declaration the committed
    // manifest still carries.
    { env: "MEMDA_TELEMETRY_SECRET", note: "genuine config" },
  ],
};

// Reviewed opt-in switches (off by default) read through a helper, forced `ops`/`defaultOn:
// false` with their reviewed note.
const OPTOUT_OVERRIDES = {
  ctm: [
    { env: "CTM_LANDING_PROBE", note: "opt-in: run the per-session landing radar probe on a non-primary (dev) instance; the primary always runs it, sandboxes stay off" },
  ],
  memda: [
    { env: "MEMDA_MODEL", note: "seed only: copied into stored settings at first boot when none exist", doc: "the flag triage in lib-feature-manifest-overrides.js" },
    { env: "MEMDA_PROVIDER", note: "seed only: copied into stored settings at first boot when none exist", doc: "the flag triage in lib-feature-manifest-overrides.js" },
    { env: "MEMDA_IP_LOCATION_LOOKUP", note: "opt-in: IP-based location lookup (location-inference.js networkLocationLookupEnabled, read via boolFlag); off sends nothing to any geolocation service" },
  ],
};

// Retired declarations (lifecycle stage `removed`): no read survives at HEAD, so the raw scan
// cannot see them either. Retiring through the registry -- never just dropping the entry --
// keeps the name declared with the value the code now implements unconditionally, so a stale
// env var warns once instead of being silently ignored.
const REMOVED_OVERRIDES = {
  ctm: [
    { env: "CTM_BRANCH_REVPARSE_TTL_MS", defaultOn: false, note: "retired: no read of this name survives at HEAD; burned-in default 4000." },
    { env: "CTM_BUSY_SCREEN_TRUTH", defaultOn: true, note: "retired: no read of this name survives at HEAD; burned-in true." },
    { env: "CTM_CONV_CHRONO_READ", defaultOn: true, note: "retired: no read of this name survives at HEAD; burned-in true." },
    { env: "CTM_CURSOR_GUARD_ADOPTION", defaultOn: true, note: "retired: no read of this name survives at HEAD; burned-in true." },
    { env: "CTM_METADATA_SYNC_OFFLOAD", defaultOn: true, note: "retired: no read of this name survives at HEAD; burned-in true." },
    { env: "CTM_REVIEW_PROJECTS_CACHE_TTL_MS", defaultOn: false, note: "retired: no read of this name survives at HEAD; burned-in default 30000." },
    { env: "CTM_REVIEW_PROJECTS_DISCOVERY_YIELD_EVERY", defaultOn: false, note: "retired: no read of this name survives at HEAD; burned-in default 25." },
    { env: "CTM_REVIEW_PROJECTS_GIT_CONCURRENCY", defaultOn: false, note: "retired: no read of this name survives at HEAD; burned-in default 2." },
    { env: "CTM_REVIEW_PROJECTS_GIT_TTL_MS", defaultOn: false, note: "retired: no read of this name survives at HEAD; burned-in default 15000." },
    { env: "CTM_ROWS_BACKFILL_WORKER_TIMEOUT_MS", defaultOn: false, note: "retired: no read of this name survives at HEAD; burned-in default 2." },
    { env: "CTM_SQLITE_WRITE_LOCK_STALE_MS", defaultOn: false, note: "retired (the fsevents-churn kernel-write-lock change): the SQLite write lock is a kernel lock on a .mutex lock DB released by the OS when its holder dies, so stale-claim recovery and its age knob were deleted; no read of this name survives." },
    { env: "CTM_MEMDA_EMPTY_PROJECTION_VALID", defaultOn: true, note: "retired: no read of this name survives at HEAD; burned-in true." },
    { env: "CTM_MEMDA_HISTORY_STANDING_REPAIR", defaultOn: true, note: "retired: no read of this name survives at HEAD; burned-in true." },
    { env: "CTM_MEMDA_INLINE_REPAIR_MAX_ROWS", defaultOn: true, note: "retired: no read of this name survives at HEAD; burned-in true." },
    { env: "CTM_MEMDA_PROJECTION_VERDICT_TRUTH", defaultOn: true, note: "retired: no read of this name survives at HEAD; burned-in true." },
    { env: "CTM_MEMDA_RELAY_STALE_MS", defaultOn: false, note: "retired: no read of this name survives at HEAD; burned-in default 5." },
    { env: "CTM_WORKSPACE_IDENTITY_TIMEOUT_MS", defaultOn: false, note: "retired: no read of this name survives at HEAD; burned-in default 15000." },
    { env: "CTM_WORKTREE_BIND_SCAN_ROWS", defaultOn: false, note: "retired: no read of this name survives at HEAD; burned-in default 600." },
    { env: "CTM_WORKTREE_BIND_TRACE", defaultOn: false, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence. retired: no read of this name survives at HEAD; burned-in false." },
    { env: "CTM_WORKTREE_OUTPUT_BIND", defaultOn: true, note: "retired: no read of this name survives at HEAD; burned-in true." },
    { env: "CTM_TOKEN_FREEZE_DIAGNOSTIC", defaultOn: true, note: "retired: no read of this name survives at HEAD; burned-in true." },
    { env: "CTM_TOKEN_FREEZE_DIAGNOSTIC_MS", defaultOn: false, note: "retired: no read of this name survives at HEAD; burned-in default 5." },
  ],
  memda: [
    { env: "MEMDA_GOAL_OBJECTIVE_APPEND", defaultOn: false, note: "retired: the objective is SET, never appended (an earlier default-ON flip had re-enabled the accretion bug). Burned-in false = coding/coding-run-controller.js _runDurableGoal always replaces the objective." },
    { env: "MEMDA_WORKTREE_SNAPSHOTS", defaultOn: true, note: "reaped by tools/flag-reaper.js: stable, defaultOn:true, zero drift for >= 8 weeks and no checked-in override. Constant-folded in coding-orchestrator.js:4767 — worktreeSnapshots: !opts.benchmark (was process.env.MEMDA_WORKTREE_SNAPSHOTS !== '0' && !opts.benchmark). Burned-in true." },
    { env: "MEMDA_TASK_STALE_RUNNING_RESET_MS", defaultOn: false, note: "retired: a legacy task-engine timing knob whose recorded read site was packages/agent/loops/tasks.js — a module since deleted. The job engine replaced that engine (jobs/job-runner.js runDueJobs/recoverLostRuns behind the single `jobs` scheduler registration), and no read of this name survives anywhere in the tree. Burned-in 0 = the tunable's own default." },
    { env: "MEMDA_TASKS_MAINTENANCE_MIN_REMAINING_MS", defaultOn: false, note: "retired: the minimum remaining tick budget the legacy task engine required before it would start maintenance work, recorded at packages/agent/loops/tasks.js — a module since deleted. The job engine replaced that engine (jobs/job-runner.js runDueJobs/recoverLostRuns behind the single `jobs` scheduler registration), so the tick budget has no consumer. Burned-in 0 = the tunable's own default." },
    { env: "CTM_HYBRID_SYNC_ENABLED", defaultOn: false, doc: "the multi-machine sync flags in lib-feature-manifest-overrides.js", note: "retired: both raw reads (packages/shared/storage/pg-backend.js's read, plus the former byte-identical packages/agent/shared/storage/pg-backend.js copy's read — that copy has since been removed) pgSyncFeatureEnabled deleted — sync is now on by configuration (CTM_SYNC_PEERS), not by an opt-in switch." },
    { env: "CTM_NODE", defaultOn: false, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence. retired: no read of this name survives at HEAD; burned-in false." },
    { env: "CTM_REPO_ROOT", defaultOn: true, note: "retired: no read of this name survives at HEAD; burned-in true." },
    { env: "MEMDA_CHAT_TASK_EXECUTION_TIMEOUT_MS", defaultOn: false, note: "retired: no read of this name survives at HEAD; burned-in default 240000." },
    { env: "MEMDA_HOOK_STATE_DIR", defaultOn: true, note: "retired: no read of this name survives at HEAD; burned-in true." },
    { env: "MEMDA_QUESTION_DIGEST_MAX", defaultOn: false, note: "retired: loops/question-digest.js and its inspection route were deleted; the scheduler job was already gone" },
    { env: "MEMDA_SCHEDULER_SKILLS_WORKER_TIMEOUT_MS", defaultOn: false, note: "retired: no read of this name survives at HEAD; burned-in default 120000." },
    { env: "MEMDA_SCRIPT_TASK_EXECUTION_TIMEOUT_MS", defaultOn: false, note: "retired: no read of this name survives at HEAD; burned-in default 30000." },
    { env: "MEMDA_SKILL_DECISION_COALESCE", defaultOn: true, note: "retired: no read of this name survives at HEAD; burned-in true." },
    { env: "MEMDA_SQLITE_WRITE_LOCK_STALE_MS", defaultOn: false, note: "retired (the fsevents-churn kernel-write-lock change): the SQLite write lock is a kernel lock on a .mutex lock DB released by the OS when its holder dies, so stale-claim recovery and its age knob were deleted; no read of this name survives." },
    { env: "MEMDA_TASK_EXECUTION_TIMEOUT_MS", defaultOn: false, note: "retired: no read of this name survives at HEAD; burned-in default 240000." },
    { env: "MEMDA_TASKS_CONTINUE_DELAY_MS", defaultOn: false, note: "retired: no read of this name survives at HEAD; burned-in default 60000." },
    { env: "MEMDA_TASKS_MAX_PER_TICK", defaultOn: true, note: "retired: no read of this name survives at HEAD; burned-in true." },
    { env: "MEMDA_TASKS_MAX_TICK_MS", defaultOn: false, note: "retired: no read of this name survives at HEAD; burned-in default 120000." },
    { env: "MEMDA_CTM_DB_PATH", defaultOn: true, note: "retired: no read of this name survives at HEAD; burned-in true." },
    { env: "MEMDA_KEEP_CTM_PROCESS_ROLE_FOR_EVAL", defaultOn: false, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence. retired: no read of this name survives at HEAD; burned-in false." },
    { env: "MEMDA_SKILL_SELF_HEAL", defaultOn: true, note: "retired: no read of this name survives at HEAD; burned-in true." },
  ],
};

// The reviewed triage: a bare opt-in switch the heuristic parks at `experimental`
// with the generator's placeholder expiry. Each name is pinned to the reviewed
// `ops`/`defaultOn: false` declaration carrying TRIAGE_NOTE and DOC_REF.
const TRIAGED_OPTOUT = {
  ctm: [
    "CTM_ALLOW_INTHREAD_BACKUP_FOR_TESTS", "CTM_ALS_ATTRIBUTION", "CTM_ANALYSIS_WORKER_SHADOW",
    "CTM_APPROVAL_HOOK_SANDBOX", "CTM_APPROVAL_OBS_SYNC", "CTM_AUTH_TEST_WEBAUTHN",
    "CTM_AUTH_TRUST_TEST_REMOTE_HEADER", "CTM_BULK_RESOURCE_LIMITS", "CTM_CF_ACCESS_ENABLED",
    "CTM_CF_ACCESS_REQUIRED", "CTM_CODEX_SANDBOX", "CTM_COOP_LOG",
    "CTM_DAL_CONSOLIDATED", "CTM_DB_OWNER_AUTO_RECYCLE", "CTM_DB_OWNER_STACK_MB",
    "CTM_DEBUG_DIAGNOSTICS", "CTM_DEBUG_MIRROR_FEED", "CTM_DEBUG_SESSION_DIAGNOSTICS",
    "CTM_DEBUG_MEMDA_DEFAULTS", "CTM_DEPLOYMENT_MODE", "CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS",
    "CTM_DISABLE_MS_TUNNEL_RECOVERY", "CTM_DISABLE_SCHEDULER", "CTM_DISABLE_UPDATE_CHECKS",
    "CTM_EXIT_IF_ORPHANED", "CTM_FDA_OPEN_STUB", "CTM_FLIP_CENSUS_OUT",
    "CTM_FS_CENSUS", "CTM_HOSTING_MODE", "CTM_KEEP_OPENAI_ENV_FOR_CODEX",
    "CTM_LAUNCHD_LABEL", "CTM_MANAGED_BROWSER_HEADLESS", "CTM_MANAGED_BY_LAUNCHD",
    "CTM_MEDIA_DEBUG", "CTM_MEDIA_JOURNAL_RESCAN", "CTM_MIN_CLIENT_BUILD_ENFORCE",
    "CTM_NATIVE_MODEL_ARGS_TRACE", "CTM_PERF_DEBUG", "CTM_PERF_LOGS",
    "CTM_READPOOL_TEST_HOOKS", "CTM_REAL_NODE", "CTM_REMOTE",
    "CTM_SESSION_DIAGNOSTIC_SYNC", "CTM_SESSION_TOKEN_BACKFILL", "CTM_SKIP_DOTENV",
    "CTM_SQLITE_STARTUP_FULL_CHECK", "CTM_STORAGE_MIGRATION_BYPASS", "CTM_SYNC_OUTBOX_TEST_THROW",
    "CTM_TEST_ANALYSIS_UPSERT_PAUSE", "CTM_TEST_DB_OWNER_SYNC_WEDGE", "CTM_TEST_HISTORY_RENDER_NULLS",
    "CTM_MEMDA_CANONICAL_AUDIT", "MEMDA_SUPERVISOR_DISABLED", "MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM",
  ],
  memda: [
    "CTM_ALLOW_PRIMARY_DB", "CTM_ASSERT_NO_MAIN_WRITES", "CTM_DEV_INSTANCE",
    "CTM_MAIN_WRITE_INVENTORY", "CTM_PROCESS_ROLE", "CTM_STORAGE_MIGRATION_BYPASS",
    "MEMDA_CODING_USE_CLI", "MEMDA_CONVERSATION_COLLAPSE", "MEMDA_DISABLE_CONNECT_SYNC",
    "MEMDA_DISABLE_OLLAMA", "MEMDA_DISABLE_PORTKEY_SYNC", "MEMDA_DISABLE_UPDATE_CHECKS",
    "MEMDA_EMBEDDING_MODEL", "MEMDA_EVAL_ISOLATE_RUN_AGENT_LOOP_MODULE", "MEMDA_GWS_BINARY",
    "MEMDA_MCP_TRANSPORT_STDIO", "MEMDA_OWNER_NAME", "MEMDA_PERMISSION_PARK_STATE_V2",
    "MEMDA_PLAN_DEBUG", "MEMDA_PROVIDER_BACKPRESSURE_DISABLED", "MEMDA_RECOVERY_LOG_LEVEL",
    "MEMDA_TELEMETRY_CLEANUP_ENABLED", "MEMDA_TELEMETRY_INCLUDE_OWNER_NAME", "MEMDA_TELEMETRY_SERVER",
    "MEMDA_TRAJECTORY_ARTIFACTS", "MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM", "MEMDA_BRAIN_READ_CLASS",
    "MEMDA_CHECKPOINT", "MEMDA_MAIN_CONTRACT", "MEMDA_PROCESS_ROLE",
    "MEMDA_REAL_HOME", "MEMDA_REFLECT_DECAY_CURSOR", "MEMDA_REFLECT_SET_BASED",
    "MEMDA_SKILL_BRAIN_RPC", "MEMDA_SKILL_CONFIG", "MEMDA_SQLITE_STORAGE_POLICY",
    "MEMDA_STORAGE_MIGRATION_BYPASS",
  ],
};

// Names whose reviewed declaration differs from the heuristic in a field the scan cannot
// express (a hand-set numeric default, a retitled note, a polarity the heuristic reads the
// other way). Each pins exactly the fields the ledger of record carries.
const PINNED_OVERRIDES = {
  ctm: [
    { env: "CTM_BULK_IDLE_MS", stage: "ops", tunable: true, default: 30, note: "numeric tunable", expires: null },
    { env: "CTM_CANONICAL_AGENT_EVENTS_LIMIT", stage: "ops", tunable: true, default: 2000, note: "numeric tunable", expires: null },
    { env: "CTM_COOP_HARD_CEILING_MS", stage: "ops", tunable: true, default: 50, note: "numeric tunable", expires: null },
    { env: "CTM_PERM_RULES_CACHE_MS", stage: "ops", tunable: true, default: 5000, note: "numeric tunable", expires: null },
    { env: "CTM_PHONE_REACH_TTL_MS", stage: "ops", tunable: true, default: 60, note: "numeric tunable", expires: null },
    { env: "CTM_READ_CONN_MAX_AGE_MS", stage: "ops", tunable: true, default: 900, note: "numeric tunable", expires: null },
    { env: "CTM_RO_CONN_MAX_AGE_MS", stage: "ops", tunable: true, default: 900, note: "numeric tunable", expires: null },
    { env: "CTM_PROCESS_FOOTPRINT_BUDGET_MB", stage: "ops", tunable: true, default: 8192, note: "numeric tunable; process-footprint pressure budget", expires: null },
    { env: "CTM_OPENCODE_SWITCH_MODEL", stage: "ops", defaultOn: true, note: "genuine config", expires: null },
    { env: "CTM_OPENCODE_SWITCH_SESSION", stage: "ops", defaultOn: true, note: "genuine config", expires: null },
    { env: "CTM_READ_CONN_RECYCLE", stage: "stable", defaultOn: true, expires: null },
    // Updater handoff: read as env[HANDOFF_FLAG] on the injected launch env (lib/claude-updater-handoff.js), invisible to the raw scan.
    { env: "CTM_CLAUDE_UPDATER_HANDOFF", stage: "stable", defaultOn: true, expires: null, doc: "the updater-handoff flag in lib-feature-manifest-overrides.js" },
    { env: "CTM_RO_CONN_MAX_OPS", stage: "ops", tunable: true, default: 5000, note: "numeric tunable", expires: null },
    { env: "CTM_TURN_OUTPUT_QUIET_BACKSTOP_MS", stage: "stable", defaultOn: true, expires: null },
    // These names are read through lib/env-flags.js `sessionJobsEnv`, so the
    // generator's raw-read scan no longer sees them and a plain `--write` would drop their
    // declarations. Each pin reproduces the committed row exactly.
    { env: "CTM_CURSOR_IMPORT_INTERVAL_MS", stage: "ops", tunable: true, default: 3, note: "numeric tunable", expires: null },
    { env: "CTM_GHOST_REAPER_ROWS_PER_RUN", stage: "ops", defaultOn: true, note: "unclassified raw read; needs manual triage", expires: null },
    { env: "CTM_JSONL_RECON_OFFLOAD", stage: "stable", defaultOn: true, expires: null },
    { env: "CTM_JSONL_RECON_PARSE_BATCH", stage: "ops", tunable: true, default: 16, note: "numeric tunable", expires: null },
    { env: "CTM_MAINT_INTERACTIVE_DEFER_MS", stage: "ops", tunable: true, default: 1500, note: "numeric tunable", expires: null },
    { env: "CTM_MAINT_INTERACTIVE_MAX_DEFER_MS", stage: "ops", tunable: true, default: 20000, note: "numeric tunable", expires: null },
    { env: "CTM_METADATA_SYNC_COLD_SWEEP_TICKS", stage: "ops", defaultOn: true, note: "unclassified raw read; needs manual triage", expires: null },
    { env: "CTM_METADATA_SYNC_ROWS_PER_RUN", stage: "ops", defaultOn: true, note: "unclassified raw read; needs manual triage", expires: null },
    { env: "CTM_METADATA_SYNC_WRITE_OFFLOAD", stage: "stable", defaultOn: true, expires: null },
    { env: "CTM_MODEL_SYNC_INTERVAL_MS", stage: "ops", tunable: true, default: 5000, note: "numeric tunable", expires: null },
    { env: "CTM_MODEL_SYNC_OFFLOAD", stage: "stable", defaultOn: true, expires: null },
    { env: "CTM_OPENCODE_IMPORT_INTERVAL_MS", stage: "ops", tunable: true, default: 3, note: "numeric tunable", expires: null },
    { env: "CTM_RELINK_READDIR_TTL_MS", stage: "ops", tunable: true, default: 1500, note: "numeric tunable", expires: null },
    { env: "CTM_RELINK_STAT_READPOOL_TIMEOUT_MS", stage: "ops", tunable: true, default: 10000, note: "numeric tunable", expires: null },
    { env: "CTM_SESSION_COUNT_TRUTH", stage: "stable", defaultOn: true, expires: null },
    { env: "CTM_STARTUP_SCAN_OFFMAIN", stage: "stable", defaultOn: true, expires: null },
    // These names are read through lib/env-flags.js `readPoolClientEnv`, so the
    // generator's raw-read scan no longer sees them and a plain `--write` would drop their
    // declarations. Each pin reproduces the committed row exactly. (CTM_LOAD_SHED is read raw in
    // server/init/01.js too, so the scan still derives it and it needs no pin.)
    { env: "CTM_BULK_READ_PROCESS", stage: "stable", defaultOn: true, expires: null },
    { env: "CTM_READPOOL_IDLE_KEEP", stage: "ops", tunable: true, default: 2, note: "numeric tunable", expires: null },
    { env: "CTM_READPOOL_IDLE_RETIRE_MS", stage: "stable", defaultOn: true, expires: null },
    { env: "CTM_READPOOL_ISOLATE_INTERACTIVE", stage: "stable", defaultOn: true, expires: null },
    { env: "CTM_READPOOL_OP_QUARANTINE", stage: "stable", defaultOn: true, expires: null },
    { env: "CTM_READPOOL_OP_QUARANTINE_COOLDOWN_MS", stage: "ops", tunable: true, default: 5, note: "numeric tunable", expires: null },
    { env: "CTM_READPOOL_OP_QUARANTINE_THRESHOLD", stage: "ops", tunable: true, default: 2, note: "numeric tunable", expires: null },
    { env: "CTM_READ_POOL_SIZE", stage: "ops", tunable: true, default: 0, note: "numeric tunable", expires: null },
    { env: "CTM_READ_WORKER_OLD_MB", stage: "ops", tunable: true, default: 768, note: "numeric tunable", expires: null },
    { env: "CTM_READ_WORKER_STACK_MB", stage: "ops", tunable: true, default: 4, note: "numeric tunable", expires: null },
    { env: "CTM_READ_WORKER_YOUNG_MB", stage: "ops", tunable: true, default: 48, note: "numeric tunable", expires: null },
  ],
  memda: [
    { env: "CTM_DB_DOMAIN_SPLIT", stage: "ops", defaultOn: true, note: "unclassified raw read; needs manual triage", expires: null },
    { env: "CTM_SYNC_PEERS", stage: "ops", defaultOn: true, note: "the multi-machine peer list — sync is enabled iff non-empty. Raw read: packages/shared/storage/pg-backend.js pgSyncFeatureEnabled (replaces CTM_HYBRID_SYNC_ENABLED; the former packages/agent/shared/ duplicate was removed — memda now requires this same file directly); the sync routes read it through lib/env-flags.js.", doc: "the multi-machine sync flags in lib-feature-manifest-overrides.js", expires: null },
    { env: "MEMDA_DEDUP_EMBED_MAX_MS", stage: "ops", tunable: true, default: 60000, note: "numeric tunable", expires: null },
    { env: "CTM_MAIN_WRITE_ESCAPE_MODE", stage: "ops", defaultOn: true, note: "genuine config", expires: null },
    { env: "CTM_MAIN_WRITE_ESCAPE_WINDOW_MS", stage: "ops", tunable: true, default: 60, note: "numeric tunable", expires: null },
    { env: "MEMDA_SCHED_NETWORK_CLASS_ENFORCE", stage: "stable", defaultOn: true, expires: null },
    { env: "MEMDA_BUNDLED_SKILL_NAME", stage: "ops", defaultOn: true, note: "unclassified raw read; needs manual triage", expires: null },
    { env: "MEMDA_DAEMON_HOST", stage: "ops", defaultOn: true, note: "genuine config: daemon connect target for the stdio MCP client; distinct from the MEMDA_HOST bind address", expires: null },
    { env: "MEMDA_MAX_TODO_CONTINUATIONS", stage: "ops", tunable: true, default: 25, note: "numeric tunable", expires: null },
    { env: "MEMDA_RUN_METRICS", stage: "ops", defaultOn: true, note: "unclassified raw read; needs manual triage", expires: null },
    { env: "MEMDA_TELEMETRY", stage: "stable", defaultOn: false, expires: null },
    { env: "MEMDA_SESSION_DIR", stage: "ops", defaultOn: true, note: "genuine config", expires: null },
  ],
};

module.exports = {
  DOC_REF, TRIAGE_NOTE,
  F5_STABLE_OVERRIDES, ENV_FLAGS_TUNABLE_OVERRIDES, CONFIG_OVERRIDES, OPTOUT_OVERRIDES,
  REMOVED_OVERRIDES, TRIAGED_OPTOUT, PINNED_OVERRIDES,
};
