// @a4-section feature-manifest/features-a mode=object (530 members of array FEATURES) -- moved verbatim from ../feature-manifest.js (V lines 25-1084) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
srv.$members(() => [
// @a4-prelude-end
  // !== '0' comparison found; 2 site(s); first: lib/db-owner-op-registry.js:654
  { id: "ctm_ctm_admission_boot_exempt", env: "CTM_ADMISSION_BOOT_EXEMPT", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/agent-session-kernel.js:20
  { id: "ctm_ctm_agent_web_session_cache_cap", env: "CTM_AGENT_WEB_SESSION_CACHE_CAP", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: db.js:15109
  { id: "ctm_ctm_ai_refinement_failed_max_rows", env: "CTM_AI_REFINEMENT_FAILED_MAX_ROWS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: db.js:15108
  { id: "ctm_ctm_ai_refinement_failed_retention_days", env: "CTM_AI_REFINEMENT_FAILED_RETENTION_DAYS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 30, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: db.js:15115
  { id: "ctm_ctm_ai_refinement_prune_max_per_run", env: "CTM_AI_REFINEMENT_PRUNE_MAX_PER_RUN", owner: "ctm-core-team", stage: "ops", tunable: true, default: 5000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // reviewed opt-in triage; 1 site(s); first: db.js:13473
  { id: "ctm_ctm_allow_inthread_backup_for_tests", env: "CTM_ALLOW_INTHREAD_BACKUP_FOR_TESTS", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // reviewed opt-in triage; 1 site(s); first: lib/perf-tracker.js:21
  { id: "ctm_ctm_als_attribution", env: "CTM_ALS_ATTRIBUTION", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // !== '0' comparison found; 1 site(s); first: server.js:27170
  { id: "ctm_ctm_analysis_admission_v2", env: "CTM_ANALYSIS_ADMISSION_V2", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // reviewed opt-in triage; 1 site(s); first: server.js:26753
  { id: "ctm_ctm_analysis_worker_shadow", env: "CTM_ANALYSIS_WORKER_SHADOW", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // !== '0' comparison found; 1 site(s); first: server.js:26752
  { id: "ctm_ctm_analysis_worker_v2", env: "CTM_ANALYSIS_WORKER_V2", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:61012
  { id: "ctm_ctm_app_version_cooldown_ms", env: "CTM_APP_VERSION_COOLDOWN_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 60000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:61011
  { id: "ctm_ctm_app_version_degrade_after", env: "CTM_APP_VERSION_DEGRADE_AFTER", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:61009
  { id: "ctm_ctm_app_version_offload", env: "CTM_APP_VERSION_OFFLOAD", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:61042
  { id: "ctm_ctm_app_version_timeout_ms", env: "CTM_APP_VERSION_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 10000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:61115
  { id: "ctm_ctm_app_version_watch_ms", env: "CTM_APP_VERSION_WATCH_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/approval-breaker.js:14
  { id: "ctm_ctm_approval_breaker_ttl_ms", env: "CTM_APPROVAL_BREAKER_TTL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-09-01", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 2 site(s); first: lib/approval-admission.js:23
  { id: "ctm_ctm_approval_durable_answer", env: "CTM_APPROVAL_DURABLE_ANSWER", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 2 site(s); first: lib/approval-admission.js:36
  { id: "ctm_ctm_approval_durable_command", env: "CTM_APPROVAL_DURABLE_COMMAND", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-09-01", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:771
  { id: "ctm_ctm_approval_echo_release_ms", env: "CTM_APPROVAL_ECHO_RELEASE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 250, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:33081
  { id: "ctm_ctm_approval_hook_park_ms", env: "CTM_APPROVAL_HOOK_PARK_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 590000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // reviewed opt-in triage; 1 site(s); first: server.js:37749
  { id: "ctm_ctm_approval_hook_sandbox", env: "CTM_APPROVAL_HOOK_SANDBOX", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // !== '0' comparison found; 1 site(s); first: api-prompts.js:7162
  { id: "ctm_ctm_approval_network_scoped_learn", env: "CTM_APPROVAL_NETWORK_SCOPED_LEARN", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:3121
  { id: "ctm_ctm_approval_obs_batch_max", env: "CTM_APPROVAL_OBS_BATCH_MAX", owner: "ctm-core-team", stage: "ops", tunable: true, default: 500, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:3120
  { id: "ctm_ctm_approval_obs_flush_ms", env: "CTM_APPROVAL_OBS_FLUSH_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 1500, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:3122
  { id: "ctm_ctm_approval_obs_max_buffer", env: "CTM_APPROVAL_OBS_MAX_BUFFER", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: db.js:15102
  { id: "ctm_ctm_approval_obs_max_rows", env: "CTM_APPROVAL_OBS_MAX_ROWS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 30000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: db.js:15171
  { id: "ctm_ctm_approval_obs_prune_batch", env: "CTM_APPROVAL_OBS_PRUNE_BATCH", owner: "ctm-core-team", stage: "ops", tunable: true, default: 200, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: db.js:15175
  { id: "ctm_ctm_approval_obs_prune_target_ms", env: "CTM_APPROVAL_OBS_PRUNE_TARGET_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 250, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: db.js:15101
  { id: "ctm_ctm_approval_obs_retention_days", env: "CTM_APPROVAL_OBS_RETENTION_DAYS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 7, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // reviewed opt-in triage; 1 site(s); first: server.js:3119
  { id: "ctm_ctm_approval_obs_sync", env: "CTM_APPROVAL_OBS_SYNC", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // !== '0' comparison found; 1 site(s); first: approval-agent.js:120
  { id: "ctm_ctm_approval_repeat_escalate", env: "CTM_APPROVAL_REPEAT_ESCALATE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: approval-agent.js:121
  { id: "ctm_ctm_approval_repeat_max", env: "CTM_APPROVAL_REPEAT_MAX", owner: "ctm-core-team", stage: "ops", tunable: true, default: 3, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: approval-agent.js:122
  { id: "ctm_ctm_approval_repeat_window_ms", env: "CTM_APPROVAL_REPEAT_WINDOW_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 600000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // === '0' early-bailout (same polarity as !== '0'); 1 site(s); first: db.js:13784
  { id: "ctm_ctm_approval_rule_retirement", env: "CTM_APPROVAL_RULE_RETIREMENT", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // forced stable: read through boolFlag(name, true); no raw process.env read; 0 site(s); first: (no raw process.env read; reads via boolFlag)
  { id: "ctm_ctm_approval_rule_risk_floor", env: "CTM_APPROVAL_RULE_RISK_FLOOR", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-11-12", expires: null },
  // numeric-tunable suffix/read shape; 2 site(s); first: db.js:15348
  { id: "ctm_ctm_approval_rules_cache_ms", env: "CTM_APPROVAL_RULES_CACHE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 3 site(s); first: lib/pty-approval-scheduler.js:46
  { id: "ctm_ctm_approval_stability_gap_ms", env: "CTM_APPROVAL_STABILITY_GAP_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-09-01", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: approval-agent.js:156
  { id: "ctm_ctm_approval_volume_notice", env: "CTM_APPROVAL_VOLUME_NOTICE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: approval-agent.js:458
  { id: "ctm_ctm_approver_user_backoff_ms", env: "CTM_APPROVER_USER_BACKOFF_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/scrollback-archive-store.js:22
  { id: "ctm_ctm_archive_flush_ms", env: "CTM_ARCHIVE_FLUSH_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 250, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/scrollback-archive-store.js:21
  { id: "ctm_ctm_archive_max_age_ms", env: "CTM_ARCHIVE_MAX_AGE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 14, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/scrollback-archive-store.js:20
  { id: "ctm_ctm_archive_max_bytes", env: "CTM_ARCHIVE_MAX_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 256, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/scrollback-archive-store.js:33
  { id: "ctm_ctm_archive_pending_max_rows", env: "CTM_ARCHIVE_PENDING_MAX_ROWS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 200000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:22801
  { id: "ctm_ctm_archive_read_max_rows", env: "CTM_ARCHIVE_READ_MAX_ROWS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/scrollback-archive-store.js:19
  { id: "ctm_ctm_archive_shard_ms", env: "CTM_ARCHIVE_SHARD_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 3, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/terminal-archive-topup.js:53
  { id: "ctm_ctm_archive_topup_max_bytes", env: "CTM_ARCHIVE_TOPUP_MAX_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 4, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // === '0' early-bailout (same polarity as !== '0'); 1 site(s); first: lib/memda-action-plan-policy.js:71
  { id: "ctm_ctm_artifact_capability_v1_accept", env: "CTM_ARTIFACT_CAPABILITY_V1_ACCEPT", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // === '0' early-bailout (same polarity as !== '0'); 1 site(s); first: lib/memda-action-plan-policy.js:72
  { id: "ctm_ctm_artifact_capability_v1_secret", env: "CTM_ARTIFACT_CAPABILITY_V1_SECRET", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // === '0' early-bailout (same polarity as !== '0'); 1 site(s); first: lib/memda-action-plan-policy.js:67
  { id: "ctm_ctm_artifact_capability_v2_accept", env: "CTM_ARTIFACT_CAPABILITY_V2_ACCEPT", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // no polarity/tunable/config pattern matched; 1 site(s); first: lib/auth-context.js:36
  { id: "ctm_ctm_auth_test_tokens", env: "CTM_AUTH_TEST_TOKENS", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // reviewed opt-in triage; 7 site(s); first: lib/mobile-auth-api.js:351
  { id: "ctm_ctm_auth_test_webauthn", env: "CTM_AUTH_TEST_WEBAUTHN", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // reviewed opt-in triage; 1 site(s); first: lib/auth-context.js:63
  { id: "ctm_ctm_auth_trust_test_remote_header", env: "CTM_AUTH_TRUST_TEST_REMOTE_HEADER", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // !== '0' comparison found; 1 site(s); first: server.js:21372
  { id: "ctm_ctm_background_agents_running", env: "CTM_BACKGROUND_AGENTS_RUNNING", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:64184
  { id: "ctm_ctm_background_output_lane", env: "CTM_BACKGROUND_OUTPUT_LANE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:2645
  { id: "ctm_ctm_background_transcript_import_max_bytes", env: "CTM_BACKGROUND_TRANSCRIPT_IMPORT_MAX_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // genuine-config name pattern; 4 site(s); first: db.js:286
  { id: "ctm_ctm_backup_dir", env: "CTM_BACKUP_DIR", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "genuine config" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:52583
  { id: "ctm_ctm_backup_overdue_ms", env: "CTM_BACKUP_OVERDUE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: db.js:12778
  { id: "ctm_ctm_backup_status_swr", env: "CTM_BACKUP_STATUS_SWR", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // genuine-config name pattern; 1 site(s); first: db.js:12751
  { id: "ctm_ctm_backup_target", env: "CTM_BACKUP_TARGET", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "genuine config" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:5455
  { id: "ctm_ctm_best_of_boot_delay_ms", env: "CTM_BEST_OF_BOOT_DELAY_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 5000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:65178
  { id: "ctm_ctm_boot_degraded_listen", env: "CTM_BOOT_DEGRADED_LISTEN", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:13772
  { id: "ctm_ctm_boot_listener_deadline_ms", env: "CTM_BOOT_LISTENER_DEADLINE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:13770
  { id: "ctm_ctm_boot_listener_watchdog", env: "CTM_BOOT_LISTENER_WATCHDOG", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: lib/regex-scan-bound.js:46
  { id: "ctm_ctm_bound_text_regex_scan", env: "CTM_BOUND_TEXT_REGEX_SCAN", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // removed via registry lifecycle; 0 site(s); first: (no read remains; burned-in)
  { id: "ctm_ctm_branch_revparse_ttl_ms", env: "CTM_BRANCH_REVPARSE_TTL_MS", owner: "ctm-core-team", stage: "removed", defaultOn: false, since: "2026-08-24", expires: null, note: "retired: no read of this name survives at HEAD; burned-in default 4000." },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:45406
  { id: "ctm_ctm_broadcast_build_slice_ms", env: "CTM_BROADCAST_BUILD_SLICE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 24, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:45390
  { id: "ctm_ctm_broadcast_elide_noop", env: "CTM_BROADCAST_ELIDE_NOOP", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:45370
  { id: "ctm_ctm_broadcast_payload_cache", env: "CTM_BROADCAST_PAYLOAD_CACHE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:45371
  { id: "ctm_ctm_broadcast_payload_cache_ttl_ms", env: "CTM_BROADCAST_PAYLOAD_CACHE_TTL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:45510
  { id: "ctm_ctm_broadcast_prewarm_min_misses", env: "CTM_BROADCAST_PREWARM_MIN_MISSES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 5, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:45511
  { id: "ctm_ctm_broadcast_prewarm_retry_ms", env: "CTM_BROADCAST_PREWARM_RETRY_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 30000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:45554
  { id: "ctm_ctm_broadcast_prewarm_timeout_ms", env: "CTM_BROADCAST_PREWARM_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 15000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:812
  { id: "ctm_ctm_browser_qos_v2", env: "CTM_BROWSER_QOS_V2", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric tunable; 1 site(s); first: lib/bulk-read-service-client.js:105
  { id: "ctm_ctm_bulk_idle_ms", env: "CTM_BULK_IDLE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 30, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: lib/db-owner-work-signal.js:38
  { id: "ctm_ctm_bulk_min_slice_ms", env: "CTM_BULK_MIN_SLICE_MS", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/bulk-read-service-client.js:111
  { id: "ctm_ctm_bulk_queue_max", env: "CTM_BULK_QUEUE_MAX", owner: "ctm-core-team", stage: "ops", tunable: true, default: 128, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/bulk-read-service-client.js:114
  { id: "ctm_ctm_bulk_queue_max_bytes", env: "CTM_BULK_QUEUE_MAX_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 64, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 2 site(s); first: lib/bulk-read-service-client.js:81
  { id: "ctm_ctm_bulk_read_old_mb", env: "CTM_BULK_READ_OLD_MB", owner: "ctm-core-team", stage: "ops", tunable: true, default: 192, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // reviewed field pin; 0 site(s); first: (no raw process.env read; pinned declaration)
  { id: "ctm_ctm_bulk_read_process", env: "CTM_BULK_READ_PROCESS", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 2 site(s); first: lib/bulk-read-service-client.js:82
  { id: "ctm_ctm_bulk_read_young_mb", env: "CTM_BULK_READ_YOUNG_MB", owner: "ctm-core-team", stage: "ops", tunable: true, default: 48, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // reviewed opt-in triage; 1 site(s); first: workers/bulk-read-service-process.js:89
  { id: "ctm_ctm_bulk_resource_limits", env: "CTM_BULK_RESOURCE_LIMITS", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // removed via registry lifecycle; 0 site(s); first: (no read remains; burned-in)
  { id: "ctm_ctm_busy_screen_truth", env: "CTM_BUSY_SCREEN_TRUTH", owner: "ctm-core-team", stage: "removed", defaultOn: true, since: "2026-08-24", expires: null, note: "retired: no read of this name survives at HEAD; burned-in true." },
  // numeric-tunable suffix/read shape; 1 site(s); first: bin/typing-latency-canary.js:112
  { id: "ctm_ctm_canary_applied_p95_ms", env: "CTM_CANARY_APPLIED_P95_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // no polarity/tunable/config pattern matched; 2 site(s); first: server.js:40683
  { id: "ctm_ctm_canary_fault", env: "CTM_CANARY_FAULT", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // numeric-tunable suffix/read shape; 1 site(s); first: bin/typing-latency-canary.js:117
  { id: "ctm_ctm_canary_min_applied_samples", env: "CTM_CANARY_MIN_APPLIED_SAMPLES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: bin/typing-latency-canary.js:118
  { id: "ctm_ctm_canary_min_painted_samples", env: "CTM_CANARY_MIN_PAINTED_SAMPLES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: bin/typing-latency-canary.js:116
  { id: "ctm_ctm_canary_painted_max_ms", env: "CTM_CANARY_PAINTED_MAX_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: bin/typing-latency-canary.js:113
  { id: "ctm_ctm_canary_painted_p50_ms", env: "CTM_CANARY_PAINTED_P50_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: bin/typing-latency-canary.js:114
  { id: "ctm_ctm_canary_painted_p95_ms", env: "CTM_CANARY_PAINTED_P95_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: bin/typing-latency-canary.js:115
  { id: "ctm_ctm_canary_painted_p99_ms", env: "CTM_CANARY_PAINTED_P99_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // no polarity/tunable/config pattern matched; 1 site(s); first: bin/typing-latency-canary.js:119
  { id: "ctm_ctm_canary_required_providers", env: "CTM_CANARY_REQUIRED_PROVIDERS", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // genuine-config name pattern; 1 site(s); first: bin/typing-latency-canary.js:130
  { id: "ctm_ctm_canary_url", env: "CTM_CANARY_URL", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "genuine config" },
  // numeric tunable; 1 site(s); first: workers/read-pool-environment.js:6
  { id: "ctm_ctm_canonical_agent_events_limit", env: "CTM_CANONICAL_AGENT_EVENTS_LIMIT", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:7721
  { id: "ctm_ctm_canonical_hydrate_batch_size", env: "CTM_CANONICAL_HYDRATE_BATCH_SIZE", owner: "ctm-core-team", stage: "ops", tunable: true, default: 4, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:7732
  { id: "ctm_ctm_canonical_hydrate_timeout_ms", env: "CTM_CANONICAL_HYDRATE_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 30000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // genuine-config name pattern; 1 site(s); first: server.js:14698
  { id: "ctm_ctm_canonical_public_origin", env: "CTM_CANONICAL_PUBLIC_ORIGIN", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "genuine config" },
  // !== '0' comparison found; 1 site(s); first: server.js:24662
  { id: "ctm_ctm_catchup_requeue_debounce", env: "CTM_CATCHUP_REQUEUE_DEBOUNCE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:24665
  { id: "ctm_ctm_catchup_requeue_min_interval_ms", env: "CTM_CATCHUP_REQUEUE_MIN_INTERVAL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 30000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: api-prompts.js:3657
  { id: "ctm_ctm_caughtup_ingest_members_only", env: "CTM_CAUGHTUP_INGEST_MEMBERS_ONLY", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // reviewed opt-in triage; 1 site(s); first: server.js:14629
  { id: "ctm_ctm_cf_access_enabled", env: "CTM_CF_ACCESS_ENABLED", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // reviewed opt-in triage; 1 site(s); first: server.js:14630
  { id: "ctm_ctm_cf_access_required", env: "CTM_CF_ACCESS_REQUIRED", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // no polarity/tunable/config pattern matched; 3 site(s); first: server.js:45945
  { id: "ctm_ctm_chip_headline", env: "CTM_CHIP_HEADLINE", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // !== '0' comparison found; 1 site(s); first: lib/conversation-commit-kernel.js:45
  { id: "ctm_ctm_chronological_order_key", env: "CTM_CHRONOLOGICAL_ORDER_KEY", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:45405
  { id: "ctm_ctm_chunked_broadcast", env: "CTM_CHUNKED_BROADCAST", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: db.js:8121
  { id: "ctm_ctm_classify_domain_max_bytes", env: "CTM_CLASSIFY_DOMAIN_MAX_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 65536, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: db.js:8118
  { id: "ctm_ctm_classify_domain_sample_bound", env: "CTM_CLASSIFY_DOMAIN_SAMPLE_BOUND", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 2 site(s); first: server.js:801
  { id: "ctm_ctm_classify_tail_bound", env: "CTM_CLASSIFY_TAIL_BOUND", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/coding-agent-models.js:103
  { id: "ctm_ctm_claude_model_jsonl_tail_bytes", env: "CTM_CLAUDE_MODEL_JSONL_TAIL_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 512, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:299
  { id: "ctm_ctm_claude_projects_readdir_ttl_ms", env: "CTM_CLAUDE_PROJECTS_READDIR_TTL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 250, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 2 site(s); first: server.js:35660
  { id: "ctm_ctm_claude_ready_detector_v2", env: "CTM_CLAUDE_READY_DETECTOR_V2", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // === '0' early-bailout (same polarity as !== '0'); 1 site(s); first: server.js:35818
  { id: "ctm_ctm_claude_resume_loading", env: "CTM_CLAUDE_RESUME_LOADING", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // reviewed field pin; 0 site(s); first: (no raw process.env read; pinned declaration)
  { id: "ctm_ctm_claude_updater_handoff", env: "CTM_CLAUDE_UPDATER_HANDOFF", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-11-27", expires: null, doc: "the updater-handoff flag in lib-feature-manifest-overrides.js" },
  // genuine-config name pattern; 1 site(s); first: bin/client-write-path-lint.js:7
  { id: "ctm_ctm_client_write_path_lint_root", env: "CTM_CLIENT_WRITE_PATH_LINT_ROOT", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "genuine config" },
  // !== '0' comparison found; 1 site(s); first: server.js:848
  { id: "ctm_ctm_client_ws_liveness", env: "CTM_CLIENT_WS_LIVENESS", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // shared enum parser at lib/codex-readiness-flag.js; empty/1 defaults to readiness, 0 disables it, and proxy-shadow/proxy-canary are explicit modes, so the raw process.env scanner cannot discover this stable default-on control; 0 site(s); first: (no raw process.env read; reads via boolFlag)
  { id: "ctm_ctm_codex_appserver_readiness", env: "CTM_CODEX_APPSERVER_READINESS", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null, note: "shared enum parser at lib/codex-readiness-flag.js; empty/1 defaults to readiness, 0 disables it, and proxy-shadow/proxy-canary are explicit modes, so the raw process.env scanner cannot discover this stable default-on control" },
  // genuine-config name pattern; 1 site(s); first: lib/codex-paths.js:128
  { id: "ctm_ctm_codex_archived_sessions_dir", env: "CTM_CODEX_ARCHIVED_SESSIONS_DIR", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "genuine config" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/terminal-output-flush.js:7
  { id: "ctm_ctm_codex_bulk_input_min_bytes", env: "CTM_CODEX_BULK_INPUT_MIN_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 64, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // genuine-config name pattern; 1 site(s); first: lib/codex-session-prune.js:25
  { id: "ctm_ctm_codex_cli_bin", env: "CTM_CODEX_CLI_BIN", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "genuine config" },
  // !== '0' comparison found; 1 site(s); first: server.js:64182
  { id: "ctm_ctm_codex_draft_scan", env: "CTM_CODEX_DRAFT_SCAN", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:64183
  { id: "ctm_ctm_codex_draft_scan_ms", env: "CTM_CODEX_DRAFT_SCAN_MS", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/session-token-usage.js:323
  { id: "ctm_ctm_codex_full_scan_chunk_bytes", env: "CTM_CODEX_FULL_SCAN_CHUNK_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 1024, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // === '0' early-bailout (same polarity as !== '0'); 1 site(s); first: server.js:46344
  { id: "ctm_ctm_codex_full_scan_recovery", env: "CTM_CODEX_FULL_SCAN_RECOVERY", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:46361
  { id: "ctm_ctm_codex_full_scan_timeout_ms", env: "CTM_CODEX_FULL_SCAN_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 60000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:1978
  { id: "ctm_ctm_codex_history_rows_stale_alarm_ms", env: "CTM_CODEX_HISTORY_ROWS_STALE_ALARM_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // === '0' early-bailout (same polarity as !== '0'); 2 site(s); first: lib/codex-launch-health.js:689
  { id: "ctm_ctm_codex_mcp_auto_disable", env: "CTM_CODEX_MCP_AUTO_DISABLE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/coding-agent-models.js:191
  { id: "ctm_ctm_codex_model_jsonl_tail_bytes", env: "CTM_CODEX_MODEL_JSONL_TAIL_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 512, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // === '0' early-bailout (same polarity as !== '0'); 1 site(s); first: api-prompts.js:2687
  { id: "ctm_ctm_codex_prompt_audit", env: "CTM_CODEX_PROMPT_AUDIT", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 2 site(s); first: server.js:35662
  { id: "ctm_ctm_codex_resume_cwd_guard", env: "CTM_CODEX_RESUME_CWD_GUARD", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // === '0' early-bailout (same polarity as !== '0'); 1 site(s); first: server.js:35817
  { id: "ctm_ctm_codex_resume_loading", env: "CTM_CODEX_RESUME_LOADING", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:35824
  { id: "ctm_ctm_codex_resume_loading_max_ms", env: "CTM_CODEX_RESUME_LOADING_MAX_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 600000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:1974
  { id: "ctm_ctm_codex_rollout_durable_stale_render_ms", env: "CTM_CODEX_ROLLOUT_DURABLE_STALE_RENDER_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:1951
  { id: "ctm_ctm_codex_rollout_history", env: "CTM_CODEX_ROLLOUT_HISTORY", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:1966
  { id: "ctm_ctm_codex_rollout_history_max_lines", env: "CTM_CODEX_ROLLOUT_HISTORY_MAX_LINES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 1000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:1972
  { id: "ctm_ctm_codex_rollout_history_max_lines_reflow", env: "CTM_CODEX_ROLLOUT_HISTORY_MAX_LINES_REFLOW", owner: "ctm-core-team", stage: "ops", tunable: true, default: 5000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:1960
  { id: "ctm_ctm_codex_rollout_history_msg_cap", env: "CTM_CODEX_ROLLOUT_HISTORY_MSG_CAP", owner: "ctm-core-team", stage: "ops", tunable: true, default: 1500, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:39318
  { id: "ctm_ctm_codex_rollout_history_tail_seed_msgs", env: "CTM_CODEX_ROLLOUT_HISTORY_TAIL_SEED_MSGS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 256, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/session-history.js:282
  { id: "ctm_ctm_codex_rollout_index_ttl_ms", env: "CTM_CODEX_ROLLOUT_INDEX_TTL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 120000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // reviewed opt-in triage; 1 site(s); first: server.js:37748
  { id: "ctm_ctm_codex_sandbox", env: "CTM_CODEX_SANDBOX", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:1957
  { id: "ctm_ctm_codex_semantic_max_bytes", env: "CTM_CODEX_SEMANTIC_MAX_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // genuine-config name pattern; 1 site(s); first: lib/codex-paths.js:42
  { id: "ctm_ctm_codex_sessions_dir", env: "CTM_CODEX_SESSIONS_DIR", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "genuine config" },
  // === '0' early-bailout (same polarity as !== '0'); 1 site(s); first: lib/codex-launch-health.js:875
  { id: "ctm_ctm_codex_skill_repair", env: "CTM_CODEX_SKILL_REPAIR", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:4316
  { id: "ctm_ctm_codex_spinner_tick_running", env: "CTM_CODEX_SPINNER_TICK_RUNNING", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:35705
  { id: "ctm_ctm_codex_update_dialog_skip", env: "CTM_CODEX_UPDATE_DIALOG_SKIP", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:66160
  { id: "ctm_ctm_codex_watch_day_dirs", env: "CTM_CODEX_WATCH_DAY_DIRS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 3, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/transcript-cursor.js:18
  { id: "ctm_ctm_compact_bak_stat_ttl_ms", env: "CTM_COMPACT_BAK_STAT_TTL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:7610
  { id: "ctm_ctm_control_snapshot_reconcile_ms", env: "CTM_CONTROL_SNAPSHOT_RECONCILE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 60, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:7583
  { id: "ctm_ctm_control_snapshot_timeout_ms", env: "CTM_CONTROL_SNAPSHOT_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 10, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // removed via registry lifecycle; 0 site(s); first: (no read remains; burned-in)
  { id: "ctm_ctm_conv_chrono_read", env: "CTM_CONV_CHRONO_READ", owner: "ctm-core-team", stage: "removed", defaultOn: true, since: "2026-08-24", expires: null, note: "retired: no read of this name survives at HEAD; burned-in true." },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/conversation-source-registry.js:32
  { id: "ctm_ctm_conv_debt_attempt_ceiling", env: "CTM_CONV_DEBT_ATTEMPT_CEILING", owner: "ctm-core-team", stage: "ops", tunable: true, default: 5, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:831
  { id: "ctm_ctm_conv_order_authority", env: "CTM_CONV_ORDER_AUTHORITY", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:7702
  { id: "ctm_ctm_conv_projection_diag_interval_ms", env: "CTM_CONV_PROJECTION_DIAG_INTERVAL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 15, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 4 site(s); first: server.js:804
  { id: "ctm_ctm_conv_tail_truth", env: "CTM_CONV_TAIL_TRUTH", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:343
  { id: "ctm_ctm_conversation_convergence_full_rebuild_limit", env: "CTM_CONVERSATION_CONVERGENCE_FULL_REBUILD_LIMIT", owner: "ctm-core-team", stage: "ops", tunable: true, default: 3, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:342
  { id: "ctm_ctm_conversation_convergence_window_ms", env: "CTM_CONVERSATION_CONVERGENCE_WINDOW_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 60, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:3634
  { id: "ctm_ctm_conversation_discovery_audit_interval_ms", env: "CTM_CONVERSATION_DISCOVERY_AUDIT_INTERVAL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 60, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:3351
  { id: "ctm_ctm_conversation_discovery_ttl_ms", env: "CTM_CONVERSATION_DISCOVERY_TTL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:4052
  { id: "ctm_ctm_conversation_import_budget_ms", env: "CTM_CONVERSATION_IMPORT_BUDGET_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // no polarity/tunable/config pattern matched; 1 site(s); first: api-prompts.js:338
  { id: "ctm_ctm_conversation_import_event_driven", env: "CTM_CONVERSATION_IMPORT_EVENT_DRIVEN", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:340
  { id: "ctm_ctm_conversation_import_event_driven_min_interval_ms", env: "CTM_CONVERSATION_IMPORT_EVENT_DRIVEN_MIN_INTERVAL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:2839
  { id: "ctm_ctm_conversation_import_failure_cooldown_max_ms", env: "CTM_CONVERSATION_IMPORT_FAILURE_COOLDOWN_MAX_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:2835
  { id: "ctm_ctm_conversation_import_failure_cooldown_ms", env: "CTM_CONVERSATION_IMPORT_FAILURE_COOLDOWN_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:246
  { id: "ctm_ctm_conversation_import_force_bytes", env: "CTM_CONVERSATION_IMPORT_FORCE_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:65762
  { id: "ctm_ctm_conversation_import_interval_ms", env: "CTM_CONVERSATION_IMPORT_INTERVAL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 8000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:250
  { id: "ctm_ctm_conversation_import_livelock_cooldown_ms", env: "CTM_CONVERSATION_IMPORT_LIVELOCK_COOLDOWN_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:248
  { id: "ctm_ctm_conversation_import_livelock_limit", env: "CTM_CONVERSATION_IMPORT_LIVELOCK_LIMIT", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:249
  { id: "ctm_ctm_conversation_import_livelock_window_ms", env: "CTM_CONVERSATION_IMPORT_LIVELOCK_WINDOW_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:4055
  { id: "ctm_ctm_conversation_import_max_per_run", env: "CTM_CONVERSATION_IMPORT_MAX_PER_RUN", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:4056
  { id: "ctm_ctm_conversation_import_max_processed_per_run", env: "CTM_CONVERSATION_IMPORT_MAX_PROCESSED_PER_RUN", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:245
  { id: "ctm_ctm_conversation_import_min_interval_ms", env: "CTM_CONVERSATION_IMPORT_MIN_INTERVAL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:4058
  { id: "ctm_ctm_conversation_import_reserve_first", env: "CTM_CONVERSATION_IMPORT_RESERVE_FIRST", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:4059
  { id: "ctm_ctm_conversation_import_retry_after_ms", env: "CTM_CONVERSATION_IMPORT_RETRY_AFTER_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:266
  { id: "ctm_ctm_conversation_import_slice_budget_ms", env: "CTM_CONVERSATION_IMPORT_SLICE_BUDGET_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:9736
  { id: "ctm_ctm_conversation_import_slice_ms", env: "CTM_CONVERSATION_IMPORT_SLICE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 25, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:3544
  { id: "ctm_ctm_conversation_import_slow_candidate_ms", env: "CTM_CONVERSATION_IMPORT_SLOW_CANDIDATE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // === '0' early-bailout (same polarity as !== '0'); 1 site(s); first: server.js:10260
  { id: "ctm_ctm_conversation_import_sweep", env: "CTM_CONVERSATION_IMPORT_SWEEP", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:10301
  { id: "ctm_ctm_conversation_import_worker_timeout_ms", env: "CTM_CONVERSATION_IMPORT_WORKER_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 15, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:2249
  { id: "ctm_ctm_conversation_index_row_cap", env: "CTM_CONVERSATION_INDEX_ROW_CAP", owner: "ctm-core-team", stage: "ops", tunable: true, default: 250000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // genuine-config name pattern; 1 site(s); first: server.js:64223
  { id: "ctm_ctm_conversation_migration_control_dir", env: "CTM_CONVERSATION_MIGRATION_CONTROL_DIR", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "genuine config" },
  // === '0' early-bailout (same polarity as !== '0'); 1 site(s); first: lib/migrations/v16-memda-submit-order.js:199
  { id: "ctm_ctm_conversation_order_repair", env: "CTM_CONVERSATION_ORDER_REPAIR", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:10612
  { id: "ctm_ctm_conversation_permanent_stale_ms", env: "CTM_CONVERSATION_PERMANENT_STALE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 5, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/conversation-publication-backoff.js:6
  { id: "ctm_ctm_conversation_publication_backoff_max_ms", env: "CTM_CONVERSATION_PUBLICATION_BACKOFF_MAX_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 30, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:10586
  { id: "ctm_ctm_conversation_publication_interval_ms", env: "CTM_CONVERSATION_PUBLICATION_INTERVAL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 1000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: api-prompts.js:3630
  { id: "ctm_ctm_conversation_source_audit", env: "CTM_CONVERSATION_SOURCE_AUDIT", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:3632
  { id: "ctm_ctm_conversation_source_audit_batch", env: "CTM_CONVERSATION_SOURCE_AUDIT_BATCH", owner: "ctm-core-team", stage: "ops", tunable: true, default: 25, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: api-prompts.js:3629
  { id: "ctm_ctm_conversation_source_debt", env: "CTM_CONVERSATION_SOURCE_DEBT", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:3637
  { id: "ctm_ctm_conversation_source_permanent_stale_ms", env: "CTM_CONVERSATION_SOURCE_PERMANENT_STALE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // === '0' early-bailout (same polarity as !== '0'); 4 site(s); first: db.js:17943
  { id: "ctm_ctm_conversation_v2_history", env: "CTM_CONVERSATION_V2_HISTORY", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // no polarity/tunable/config pattern matched; 1 site(s); first: lib/transcript-store.js:1780
  { id: "ctm_ctm_conversation_v2_transcript_ingest", env: "CTM_CONVERSATION_V2_TRANSCRIPT_INGEST", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // !== '0' comparison found; 1 site(s); first: lib/api/session-messages.js:161
  { id: "ctm_ctm_conversation_v3", env: "CTM_CONVERSATION_V3", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:19775
  { id: "ctm_ctm_conversations_list_readpool_cooldown_ms", env: "CTM_CONVERSATIONS_LIST_READPOOL_COOLDOWN_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 30000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:19774
  { id: "ctm_ctm_conversations_list_readpool_degrade_after", env: "CTM_CONVERSATIONS_LIST_READPOOL_DEGRADE_AFTER", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:19806
  { id: "ctm_ctm_conversations_list_readpool_timeout_ms", env: "CTM_CONVERSATIONS_LIST_READPOOL_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 30000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/db-owner-cooperative-scheduler.js:34
  { id: "ctm_ctm_coop_breach_breaker_n", env: "CTM_COOP_BREACH_BREAKER_N", owner: "ctm-core-team", stage: "ops", tunable: true, default: 8, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/db-owner-cooperative-scheduler.js:37
  { id: "ctm_ctm_coop_gate_log_interval_ms", env: "CTM_COOP_GATE_LOG_INTERVAL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 10, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric tunable; 1 site(s); first: server.js:65769
  { id: "ctm_ctm_coop_hard_ceiling_ms", env: "CTM_COOP_HARD_CEILING_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 50, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/db-owner-cooperative-scheduler.js:25
  { id: "ctm_ctm_coop_identical_failure_quarantine", env: "CTM_COOP_IDENTICAL_FAILURE_QUARANTINE", owner: "ctm-core-team", stage: "ops", tunable: true, default: 10, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // reviewed opt-in triage; 2 site(s); first: api-prompts.js:2736
  { id: "ctm_ctm_coop_log", env: "CTM_COOP_LOG", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/db-owner-cooperative-scheduler.js:24
  { id: "ctm_ctm_coop_max_breaches", env: "CTM_COOP_MAX_BREACHES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 5, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: lib/db-owner-cooperative-scheduler.js:33
  { id: "ctm_ctm_coop_progress_breaker", env: "CTM_COOP_PROGRESS_BREAKER", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:65764
  { id: "ctm_ctm_coop_slice_budget_ms", env: "CTM_COOP_SLICE_BUDGET_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/db-owner-cooperative-scheduler.js:35
  { id: "ctm_ctm_coop_soft_quarantine_base_ms", env: "CTM_COOP_SOFT_QUARANTINE_BASE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/db-owner-cooperative-scheduler.js:36
  { id: "ctm_ctm_coop_soft_quarantine_max_ms", env: "CTM_COOP_SOFT_QUARANTINE_MAX_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 60, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // removed via registry lifecycle; 0 site(s); first: (no read remains; burned-in)
  { id: "ctm_ctm_cursor_guard_adoption", env: "CTM_CURSOR_GUARD_ADOPTION", owner: "ctm-core-team", stage: "removed", defaultOn: true, since: "2026-08-24", expires: null, note: "retired: no read of this name survives at HEAD; burned-in true." },
  // numeric tunable; 0 site(s); first: (no raw process.env read; pinned declaration)
  { id: "ctm_ctm_cursor_import_interval_ms", env: "CTM_CURSOR_IMPORT_INTERVAL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 3, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:11008
  { id: "ctm_ctm_cursor_import_slice_size", env: "CTM_CURSOR_IMPORT_SLICE_SIZE", owner: "ctm-core-team", stage: "ops", tunable: true, default: 1, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:11031
  { id: "ctm_ctm_cursor_import_worker_timeout_ms", env: "CTM_CURSOR_IMPORT_WORKER_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 5, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:24192
  { id: "ctm_ctm_cursor_readpool_degrade_after", env: "CTM_CURSOR_READPOOL_DEGRADE_AFTER", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:24193
  { id: "ctm_ctm_cursor_readpool_degrade_cooldown_ms", env: "CTM_CURSOR_READPOOL_DEGRADE_COOLDOWN_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 30000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:24208
  { id: "ctm_ctm_cursor_readpool_timeout_ms", env: "CTM_CURSOR_READPOOL_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 15000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // reviewed opt-in triage; 1 site(s); first: lib/dal.js:111
  { id: "ctm_ctm_dal_consolidated", env: "CTM_DAL_CONSOLIDATED", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // genuine-config name pattern; 2 site(s); first: lib/main-db-census.js:55
  { id: "ctm_ctm_data_dir", env: "CTM_DATA_DIR", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "genuine config" },
  // numeric-tunable suffix/read shape; 2 site(s); first: db.js:1855
  { id: "ctm_ctm_db_cache_kib", env: "CTM_DB_CACHE_KIB", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: lib/main-db-census.js:180
  { id: "ctm_ctm_db_census", env: "CTM_DB_CENSUS", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/main-db-census.js:41
  { id: "ctm_ctm_db_census_budget_ms", env: "CTM_DB_CENSUS_BUDGET_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 600000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // no polarity/tunable/config pattern matched; 1 site(s); first: lib/main-db-census.js:74
  { id: "ctm_ctm_db_census_max_keys", env: "CTM_DB_CENSUS_MAX_KEYS", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/main-db-census.js:38
  { id: "ctm_ctm_db_census_stack_ms", env: "CTM_DB_CENSUS_STACK_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 60000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // no polarity/tunable/config pattern matched; 1 site(s); first: db.js:2618
  { id: "ctm_ctm_db_domain_split", env: "CTM_DB_DOMAIN_SPLIT", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:65833
  { id: "ctm_ctm_db_domain_split_advance_interval_ms", env: "CTM_DB_DOMAIN_SPLIT_ADVANCE_INTERVAL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 4, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // === '0' early-bailout (same polarity as !== '0'); 1 site(s); first: server.js:65862
  { id: "ctm_ctm_db_domain_split_autoflip", env: "CTM_DB_DOMAIN_SPLIT_AUTOFLIP", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: lib/domain-split-migration.js:1208
  { id: "ctm_ctm_db_domain_split_fast_cutover", env: "CTM_DB_DOMAIN_SPLIT_FAST_CUTOVER", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: db.js:3866
  { id: "ctm_ctm_db_domain_split_reclaim", env: "CTM_DB_DOMAIN_SPLIT_RECLAIM", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: db.js:3867
  { id: "ctm_ctm_db_domain_split_reclaim_grace_ms", env: "CTM_DB_DOMAIN_SPLIT_RECLAIM_GRACE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 259, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: db.js:6791
  { id: "ctm_ctm_db_domain_split_verify_defer_after", env: "CTM_DB_DOMAIN_SPLIT_VERIFY_DEFER_AFTER", owner: "ctm-core-team", stage: "ops", tunable: true, default: 10, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // reviewed opt-in triage; 2 site(s); first: lib/db-owner-worker-client.js:296
  { id: "ctm_ctm_db_owner_auto_recycle", env: "CTM_DB_OWNER_AUTO_RECYCLE", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // numeric-tunable suffix/read shape; 1 site(s); first: workers/db-owner-worker.js:202
  { id: "ctm_ctm_db_owner_auto_recycle_after", env: "CTM_DB_OWNER_AUTO_RECYCLE_AFTER", owner: "ctm-core-team", stage: "ops", tunable: true, default: 3, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/db-owner-op-deadline.js:9
  { id: "ctm_ctm_db_owner_bulk_deadline_ms", env: "CTM_DB_OWNER_BULK_DEADLINE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 10, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: workers/db-owner-worker.js:211
  { id: "ctm_ctm_db_owner_high_lane_limit", env: "CTM_DB_OWNER_HIGH_LANE_LIMIT", owner: "ctm-core-team", stage: "ops", tunable: true, default: 64, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: workers/db-owner-worker.js:212
  { id: "ctm_ctm_db_owner_low_lane_limit", env: "CTM_DB_OWNER_LOW_LANE_LIMIT", owner: "ctm-core-team", stage: "ops", tunable: true, default: 256, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: workers/db-owner-worker.js:208
  { id: "ctm_ctm_db_owner_low_lane_quota", env: "CTM_DB_OWNER_LOW_LANE_QUOTA", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/db-owner-worker-client.js:291
  { id: "ctm_ctm_db_owner_old_mb", env: "CTM_DB_OWNER_OLD_MB", owner: "ctm-core-team", stage: "ops", tunable: true, default: 1024, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: lib/db-owner-worker-client.js:309
  { id: "ctm_ctm_db_owner_parent_watchdog", env: "CTM_DB_OWNER_PARENT_WATCHDOG", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/db-owner-worker-client.js:316
  { id: "ctm_ctm_db_owner_parent_watchdog_hog_ms", env: "CTM_DB_OWNER_PARENT_WATCHDOG_HOG_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/db-owner-worker-client.js:312
  { id: "ctm_ctm_db_owner_parent_watchdog_poll_ms", env: "CTM_DB_OWNER_PARENT_WATCHDOG_POLL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/db-owner-worker-client.js:320
  { id: "ctm_ctm_db_owner_parent_watchdog_wedge_ms", env: "CTM_DB_OWNER_PARENT_WATCHDOG_WEDGE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: workers/db-owner-worker.js:207
  { id: "ctm_ctm_db_owner_priority_queue", env: "CTM_DB_OWNER_PRIORITY_QUEUE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: workers/db-owner-worker.js:198
  { id: "ctm_ctm_db_owner_quarantine_ms", env: "CTM_DB_OWNER_QUARANTINE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 60, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: workers/db-owner-worker.js:227
  { id: "ctm_ctm_db_owner_slow_op_warn_ms", env: "CTM_DB_OWNER_SLOW_OP_WARN_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // reviewed opt-in triage; 1 site(s); first: lib/db-owner-worker-client.js:293
  { id: "ctm_ctm_db_owner_stack_mb", env: "CTM_DB_OWNER_STACK_MB", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // numeric-tunable suffix/read shape; 1 site(s); first: workers/db-owner-worker.js:210
  { id: "ctm_ctm_db_owner_urgent_lane_limit", env: "CTM_DB_OWNER_URGENT_LANE_LIMIT", owner: "ctm-core-team", stage: "ops", tunable: true, default: 64, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: workers/db-owner-worker.js:209
  { id: "ctm_ctm_db_owner_urgent_lane_quota", env: "CTM_DB_OWNER_URGENT_LANE_QUOTA", owner: "ctm-core-team", stage: "ops", tunable: true, default: 8, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/db-owner-op-quarantine.js:20
  { id: "ctm_ctm_db_owner_wedge_limit", env: "CTM_DB_OWNER_WEDGE_LIMIT", owner: "ctm-core-team", stage: "ops", tunable: true, default: 120, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: workers/db-owner-worker.js:228
  { id: "ctm_ctm_db_owner_wedge_ms", env: "CTM_DB_OWNER_WEDGE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 5000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: workers/db-owner-worker.js:229
  { id: "ctm_ctm_db_owner_wedge_profile_ms", env: "CTM_DB_OWNER_WEDGE_PROFILE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 5000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/db-owner-op-quarantine.js:19
  { id: "ctm_ctm_db_owner_wedge_window_ms", env: "CTM_DB_OWNER_WEDGE_WINDOW_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 120, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:7028
  { id: "ctm_ctm_db_owner_worker", env: "CTM_DB_OWNER_WORKER", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: workers/db-owner-worker.js:157
  { id: "ctm_ctm_db_owner_worker_busy_retries", env: "CTM_DB_OWNER_WORKER_BUSY_RETRIES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 3, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // no polarity/tunable/config pattern matched; 1 site(s); first: lib/db-owner-worker-client.js:263
  { id: "ctm_ctm_db_owner_worker_degrade_after", env: "CTM_DB_OWNER_WORKER_DEGRADE_AFTER", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/db-owner-worker-client.js:272
  { id: "ctm_ctm_db_owner_worker_degrade_cooldown_ceil_ms", env: "CTM_DB_OWNER_WORKER_DEGRADE_COOLDOWN_CEIL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/db-owner-worker-client.js:268
  { id: "ctm_ctm_db_owner_worker_degrade_cooldown_ms", env: "CTM_DB_OWNER_WORKER_DEGRADE_COOLDOWN_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/db-owner-worker-client.js:244
  { id: "ctm_ctm_db_owner_worker_write_lock_timeout_ms", env: "CTM_DB_OWNER_WORKER_WRITE_LOCK_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/db-owner-worker-client.js:292
  { id: "ctm_ctm_db_owner_young_mb", env: "CTM_DB_OWNER_YOUNG_MB", owner: "ctm-core-team", stage: "ops", tunable: true, default: 64, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // no polarity/tunable/config pattern matched; 2 site(s); first: server.js:34
  { id: "ctm_ctm_db_shadow_replay", env: "CTM_DB_SHADOW_REPLAY", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // !== '0' comparison found; 1 site(s); first: lib/db-owner-oom-backoff.js:15
  { id: "ctm_ctm_dbworker_oom_backoff", env: "CTM_DBWORKER_OOM_BACKOFF", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: lib/db-owner-oom-backoff.js:13
  { id: "ctm_ctm_dbworker_oom_threshold", env: "CTM_DBWORKER_OOM_THRESHOLD", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // reviewed opt-in triage; 1 site(s); first: server.js:3019
  { id: "ctm_ctm_debug_diagnostics", env: "CTM_DEBUG_DIAGNOSTICS", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // reviewed opt-in triage; 2 site(s); first: lib/memda-default-model.js:12
  { id: "ctm_ctm_debug_memda_defaults", env: "CTM_DEBUG_MEMDA_DEFAULTS", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // reviewed opt-in triage; 2 site(s); first: workers/session-host-pool-process.js:219
  { id: "ctm_ctm_debug_mirror_feed", env: "CTM_DEBUG_MIRROR_FEED", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // reviewed opt-in triage; 1 site(s); first: server.js:3018
  { id: "ctm_ctm_debug_session_diagnostics", env: "CTM_DEBUG_SESSION_DIAGNOSTICS", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // === '0' early-bailout (same polarity as !== '0'); 1 site(s); first: lib/conversation-import-priority.js:47
  { id: "ctm_ctm_delta_interactive_priority", env: "CTM_DELTA_INTERACTIVE_PRIORITY", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // reviewed opt-in triage; 1 site(s); first: server.js:9308
  { id: "ctm_ctm_deployment_mode", env: "CTM_DEPLOYMENT_MODE", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // !== '0' comparison found; 2 site(s); first: workers/claude-desktop-index-process.js:143
  { id: "ctm_ctm_desktop_index_idle_exit_ms", env: "CTM_DESKTOP_INDEX_IDLE_EXIT_MS", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // reviewed opt-in triage; 2 site(s); first: server.js:11119
  { id: "ctm_ctm_disable_claude_desktop_sessions", env: "CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // reviewed opt-in triage; 1 site(s); first: server.js:65607
  { id: "ctm_ctm_disable_ms_tunnel_recovery", env: "CTM_DISABLE_MS_TUNNEL_RECOVERY", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // reviewed opt-in triage; 1 site(s); first: server.js:65696
  { id: "ctm_ctm_disable_scheduler", env: "CTM_DISABLE_SCHEDULER", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // reviewed opt-in triage; 1 site(s); first: server.js:65687
  { id: "ctm_ctm_disable_update_checks", env: "CTM_DISABLE_UPDATE_CHECKS", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:3373
  { id: "ctm_ctm_discovery_budget_ms", env: "CTM_DISCOVERY_BUDGET_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 750, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:3372
  { id: "ctm_ctm_discovery_max_files", env: "CTM_DISCOVERY_MAX_FILES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 500, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: lib/domain-split-migration.js:490
  { id: "ctm_ctm_domain_split_auto_unpark", env: "CTM_DOMAIN_SPLIT_AUTO_UNPARK", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // genuine-config name pattern; 2 site(s); first: server.js:51543
  { id: "ctm_ctm_draft_owner_assert_mode", env: "CTM_DRAFT_OWNER_ASSERT_MODE", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "genuine config" },
  // !== '0' comparison found; 1 site(s); first: api-prompts.js:3660
  { id: "ctm_ctm_drain_bytecomplete_shortcircuit", env: "CTM_DRAIN_BYTECOMPLETE_SHORTCIRCUIT", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:35741
  { id: "ctm_ctm_drain_max_bytes", env: "CTM_DRAIN_MAX_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:35737
  { id: "ctm_ctm_drain_max_idle_hours", env: "CTM_DRAIN_MAX_IDLE_HOURS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 24, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:35745
  { id: "ctm_ctm_drain_mru_top_k", env: "CTM_DRAIN_MRU_TOP_K", owner: "ctm-core-team", stage: "ops", tunable: true, default: 3, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:1985
  { id: "ctm_ctm_durable_snapshot_versioned", env: "CTM_DURABLE_SNAPSHOT_VERSIONED", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:18325
  { id: "ctm_ctm_event_delta_offthread", env: "CTM_EVENT_DELTA_OFFTHREAD", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: lib/perf-tracker.js:38
  { id: "ctm_ctm_event_loop_delay_monitor", env: "CTM_EVENT_LOOP_DELAY_MONITOR", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/perf-tracker.js:40
  { id: "ctm_ctm_event_loop_delay_resolution_ms", env: "CTM_EVENT_LOOP_DELAY_RESOLUTION_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 20, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:4494
  { id: "ctm_ctm_evicted_buffer_rehydrate", env: "CTM_EVICTED_BUFFER_REHYDRATE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:24330
  { id: "ctm_ctm_exclusions_cache_ttl_ms", env: "CTM_EXCLUSIONS_CACHE_TTL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // no polarity/tunable/config pattern matched; 1 site(s); first: server.js:9321
  { id: "ctm_ctm_execution_host_display_name", env: "CTM_EXECUTION_HOST_DISPLAY_NAME", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // no polarity/tunable/config pattern matched; 2 site(s); first: server.js:9307
  { id: "ctm_ctm_execution_host_kind", env: "CTM_EXECUTION_HOST_KIND", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // no polarity/tunable/config pattern matched; 1 site(s); first: server.js:9307
  { id: "ctm_ctm_execution_kind", env: "CTM_EXECUTION_KIND", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // reviewed opt-in triage; 1 site(s); first: server.js:6521
  { id: "ctm_ctm_exit_if_orphaned", env: "CTM_EXIT_IF_ORPHANED", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:39169
  { id: "ctm_ctm_exited_snapshot_max_bytes", env: "CTM_EXITED_SNAPSHOT_MAX_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 8, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // reviewed opt-in triage; 1 site(s); first: server.js:53243
  { id: "ctm_ctm_fda_open_stub", env: "CTM_FDA_OPEN_STUB", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // === '0' early-bailout (same polarity as !== '0'); 1 site(s); first: lib/remote-feedback-client.js:62
  { id: "ctm_ctm_feedback", env: "CTM_FEEDBACK", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // genuine-config name pattern; 1 site(s); first: lib/remote-feedback-client.js:16
  { id: "ctm_ctm_feedback_url", env: "CTM_FEEDBACK_URL", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "genuine config" },
  // !== '0' comparison found; 1 site(s); first: server.js:528
  { id: "ctm_ctm_fence_resize_repair", env: "CTM_FENCE_RESIZE_REPAIR", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // reviewed opt-in triage; 1 site(s); first: bin/flip-read-census-preload.js:35
  { id: "ctm_ctm_flip_census_out", env: "CTM_FLIP_CENSUS_OUT", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // !== '0' comparison found; 1 site(s); first: server.js:810
  { id: "ctm_ctm_flow_seed_exempt", env: "CTM_FLOW_SEED_EXEMPT", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:806
  { id: "ctm_ctm_flush_byte_cap", env: "CTM_FLUSH_BYTE_CAP", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:805
  { id: "ctm_ctm_flush_verdict_memo", env: "CTM_FLUSH_VERDICT_MEMO", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: db.js:13450
  { id: "ctm_ctm_flush_wal_min_interval_ms", env: "CTM_FLUSH_WAL_MIN_INTERVAL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 10000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/session-resource-sampler.js:20
  { id: "ctm_ctm_footprint_sample_ttl_ms", env: "CTM_FOOTPRINT_SAMPLE_TTL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 15, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:4511
  { id: "ctm_ctm_fp_memo", env: "CTM_FP_MEMO", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: lib/ws/state-sync.js:520
  { id: "ctm_ctm_frame_nack", env: "CTM_FRAME_NACK", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/perf-tracker.js:895
  { id: "ctm_ctm_freeze_probe_ms", env: "CTM_FREEZE_PROBE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:483
  { id: "ctm_ctm_fresh_process_adopt", env: "CTM_FRESH_PROCESS_ADOPT", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:24540
  { id: "ctm_ctm_freshness_reuse_page_count", env: "CTM_FRESHNESS_REUSE_PAGE_COUNT", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // reviewed opt-in triage; 1 site(s); first: lib/sync-io-census.js:127
  { id: "ctm_ctm_fs_census", env: "CTM_FS_CENSUS", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/sync-io-census.js:30
  { id: "ctm_ctm_fs_census_budget_ms", env: "CTM_FS_CENSUS_BUDGET_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 60000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // no polarity/tunable/config pattern matched; 1 site(s); first: lib/sync-io-census.js:31
  { id: "ctm_ctm_fs_census_max_keys", env: "CTM_FS_CENSUS_MAX_KEYS", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/sync-io-census.js:29
  { id: "ctm_ctm_fs_census_stack_ms", env: "CTM_FS_CENSUS_STACK_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 60000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 2 site(s); first: server.js:65936
  { id: "ctm_ctm_fts_deferred_index", env: "CTM_FTS_DEFERRED_INDEX", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/transcript-store.js:509
  { id: "ctm_ctm_fts_drain_slice_rows", env: "CTM_FTS_DRAIN_SLICE_ROWS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 500, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/api/session-messages.js:1480
  { id: "ctm_ctm_fts_lag_alert_rows", env: "CTM_FTS_LAG_ALERT_ROWS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // === '0' early-bailout (same polarity as !== '0'); 1 site(s); first: db.js:17387
  { id: "ctm_ctm_fts_rowid_reindex", env: "CTM_FTS_ROWID_REINDEX", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:19456
  { id: "ctm_ctm_ghost_reaper_cooldown_ms", env: "CTM_GHOST_REAPER_COOLDOWN_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 30000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:19455
  { id: "ctm_ctm_ghost_reaper_degrade_after", env: "CTM_GHOST_REAPER_DEGRADE_AFTER", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // unclassified raw read; needs manual triage; 0 site(s); first: (no raw process.env read; pinned declaration)
  { id: "ctm_ctm_ghost_reaper_rows_per_run", env: "CTM_GHOST_REAPER_ROWS_PER_RUN", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:19468
  { id: "ctm_ctm_ghost_reaper_timeout_ms", env: "CTM_GHOST_REAPER_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 15000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 2 site(s); first: bin/worktree-worker-scale-test.js:56
  { id: "ctm_ctm_git_test_spawn_delay_ms", env: "CTM_GIT_TEST_SPAWN_DELAY_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:844
  { id: "ctm_ctm_grid_provenance", env: "CTM_GRID_PROVENANCE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // no polarity/tunable/config pattern matched; 1 site(s); first: lib/storage/prompt-harvest.js:1122
  { id: "ctm_ctm_harvest_max_files_per_run", env: "CTM_HARVEST_MAX_FILES_PER_RUN", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/storage/prompt-harvest.js:156
  { id: "ctm_ctm_harvest_msg_batch", env: "CTM_HARVEST_MSG_BATCH", owner: "ctm-core-team", stage: "ops", tunable: true, default: 250, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:7355
  { id: "ctm_ctm_harvest_rss_guard_fraction", env: "CTM_HARVEST_RSS_GUARD_FRACTION", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0.8, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 2 site(s); first: server.js:11764
  { id: "ctm_ctm_harvest_timer_budget_ms", env: "CTM_HARVEST_TIMER_BUDGET_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 5000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:11774
  { id: "ctm_ctm_harvest_worker_timeout_ms", env: "CTM_HARVEST_WORKER_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/storage/prompt-harvest.js:15
  { id: "ctm_ctm_harvest_yield_lines", env: "CTM_HARVEST_YIELD_LINES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 500, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/session-host-adapters.js:590
  { id: "ctm_ctm_headless_status_refresh_ms", env: "CTM_HEADLESS_STATUS_REFRESH_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 5, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:49093
  { id: "ctm_ctm_heartbeat_full_reconcile_ms", env: "CTM_HEARTBEAT_FULL_RECONCILE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 60, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:49167
  { id: "ctm_ctm_heartbeat_token_discovery_cooldown_ms", env: "CTM_HEARTBEAT_TOKEN_DISCOVERY_COOLDOWN_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 30000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:49166
  { id: "ctm_ctm_heartbeat_token_discovery_degrade_after", env: "CTM_HEARTBEAT_TOKEN_DISCOVERY_DEGRADE_AFTER", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:49243
  { id: "ctm_ctm_heartbeat_token_discovery_timeout_ms", env: "CTM_HEARTBEAT_TOKEN_DISCOVERY_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 10, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // === '0' early-bailout (same polarity as !== '0'); 1 site(s); first: server.js:49362
  { id: "ctm_ctm_heartbeat_truth_batch_offload", env: "CTM_HEARTBEAT_TRUTH_BATCH_OFFLOAD", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:14975
  { id: "ctm_ctm_history_deferred_queue", env: "CTM_HISTORY_DEFERRED_QUEUE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // genuine-config name pattern; 3 site(s); first: lib/server-config.js:33
  { id: "ctm_ctm_host", env: "CTM_HOST", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "genuine config" },
  // genuine-config name pattern; 2 site(s); first: workers/session-host-pool-process.js:44
  { id: "ctm_ctm_host_control_socket", env: "CTM_HOST_CONTROL_SOCKET", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "genuine config" },
  // no polarity/tunable/config pattern matched; 1 site(s); first: server.js:9321
  { id: "ctm_ctm_host_label", env: "CTM_HOST_LABEL", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // !== '0' comparison found; 1 site(s); first: workers/session-host-process.js:57
  { id: "ctm_ctm_host_output_batch", env: "CTM_HOST_OUTPUT_BATCH", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: workers/session-host-process.js:102
  { id: "ctm_ctm_host_output_batch_bytes", env: "CTM_HOST_OUTPUT_BATCH_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 8, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: workers/session-host-process.js:101
  { id: "ctm_ctm_host_output_batch_ms", env: "CTM_HOST_OUTPUT_BATCH_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 8, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: workers/session-host-pool-process.js:67
  { id: "ctm_ctm_host_pool_empty_exit_check_ms", env: "CTM_HOST_POOL_EMPTY_EXIT_CHECK_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 60, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 2 site(s); first: workers/session-host-pool-process.js:64
  { id: "ctm_ctm_host_pool_empty_exit_ms", env: "CTM_HOST_POOL_EMPTY_EXIT_MS", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // genuine-config name pattern; 2 site(s); first: workers/session-host-pool-process.js:46
  { id: "ctm_ctm_host_snapshot_dir", env: "CTM_HOST_SNAPSHOT_DIR", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "genuine config" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:51952
  { id: "ctm_ctm_hosted_context_ttl_ms", env: "CTM_HOSTED_CONTEXT_TTL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 20, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:7638
  { id: "ctm_ctm_hosted_storage_read_timeout_ms", env: "CTM_HOSTED_STORAGE_READ_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 15000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // reviewed opt-in triage; 1 site(s); first: server.js:9308
  { id: "ctm_ctm_hosting_mode", env: "CTM_HOSTING_MODE", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:65219
  { id: "ctm_ctm_http_shutdown_force_ms", env: "CTM_HTTP_SHUTDOWN_FORCE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 1000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:65220
  { id: "ctm_ctm_http_shutdown_timeout_ms", env: "CTM_HTTP_SHUTDOWN_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 1000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:47508
  { id: "ctm_ctm_hydration_aligned", env: "CTM_HYDRATION_ALIGNED", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:6742
  { id: "ctm_ctm_identity_ready_gate", env: "CTM_IDENTITY_READY_GATE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 2 site(s); first: lib/image-delivery-reconciler.js:106
  { id: "ctm_ctm_image_ack_evidence", env: "CTM_IMAGE_ACK_EVIDENCE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:40316
  { id: "ctm_ctm_image_ack_window_ms", env: "CTM_IMAGE_ACK_WINDOW_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 8000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:40670
  { id: "ctm_ctm_image_age_alarm_ms", env: "CTM_IMAGE_AGE_ALARM_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 10000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:11652
  { id: "ctm_ctm_image_canary_start_delay_ms", env: "CTM_IMAGE_CANARY_START_DELAY_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: db.js:292
  { id: "ctm_ctm_image_hash_chunk_bytes", env: "CTM_IMAGE_HASH_CHUNK_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 512, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:40446
  { id: "ctm_ctm_image_optimistic_ack", env: "CTM_IMAGE_OPTIMISTIC_ACK", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:40458
  { id: "ctm_ctm_image_parallel_uploads", env: "CTM_IMAGE_PARALLEL_UPLOADS", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:40652
  { id: "ctm_ctm_image_reconcile_ms", env: "CTM_IMAGE_RECONCILE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 1000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: api-prompts.js:233
  { id: "ctm_ctm_image_serve_draft_fallback", env: "CTM_IMAGE_SERVE_DRAFT_FALLBACK", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:40438
  { id: "ctm_ctm_image_server_delivery", env: "CTM_IMAGE_SERVER_DELIVERY", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:40450
  { id: "ctm_ctm_image_submit_guard", env: "CTM_IMAGE_SUBMIT_GUARD", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:40461
  { id: "ctm_ctm_image_worker_normalize", env: "CTM_IMAGE_WORKER_NORMALIZE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:45397
  { id: "ctm_ctm_immediate_broadcast_memo", env: "CTM_IMMEDIATE_BROADCAST_MEMO", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: lib/conversation-commit-kernel.js:194
  { id: "ctm_ctm_import_cursor_decouple", env: "CTM_IMPORT_CURSOR_DECOUPLE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:447
  { id: "ctm_ctm_import_full_rebuild_defer_max_ms", env: "CTM_IMPORT_FULL_REBUILD_DEFER_MAX_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/memda-incremental-import.js:41
  { id: "ctm_ctm_import_heap_budget_mb", env: "CTM_IMPORT_HEAP_BUDGET_MB", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: lib/memda-incremental-import.js:34
  { id: "ctm_ctm_import_heap_guard", env: "CTM_IMPORT_HEAP_GUARD", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: api-prompts.js:314
  { id: "ctm_ctm_import_idle_giant_drain", env: "CTM_IMPORT_IDLE_GIANT_DRAIN", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/memda-repair.js:184
  { id: "ctm_ctm_incident_dedup_window_ms", env: "CTM_INCIDENT_DEDUP_WINDOW_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: workers/db-owner-worker.js:56
  { id: "ctm_ctm_ingest_admission", env: "CTM_INGEST_ADMISSION", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: lib/transcript-store.js:2934
  { id: "ctm_ctm_ingest_advances_row_cursor", env: "CTM_INGEST_ADVANCES_ROW_CURSOR", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 3 site(s); first: server.js:24874
  { id: "ctm_ctm_ingest_deadletter", env: "CTM_INGEST_DEADLETTER", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/ingest-admission.js:33
  { id: "ctm_ctm_ingest_hard_wal_bytes", env: "CTM_INGEST_HARD_WAL_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 128, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/ingest-admission.js:39
  { id: "ctm_ctm_ingest_soft_delay_ms", env: "CTM_INGEST_SOFT_DELAY_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 50, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 2 site(s); first: server.js:11982
  { id: "ctm_ctm_ingest_soft_wal_bytes", env: "CTM_INGEST_SOFT_WAL_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 32, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/ingest-admission.js:35
  { id: "ctm_ctm_ingest_sojourn_hard_ms", env: "CTM_INGEST_SOJOURN_HARD_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 1000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/ingest-admission.js:34
  { id: "ctm_ctm_ingest_sojourn_soft_ms", env: "CTM_INGEST_SOJOURN_SOFT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 100, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/ingest-admission.js:37
  { id: "ctm_ctm_ingest_sojourn_soft_sustain_ms", env: "CTM_INGEST_SOJOURN_SOFT_SUSTAIN_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 1000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: workers/db-owner-worker.js:65
  { id: "ctm_ctm_ingest_wal_repair", env: "CTM_INGEST_WAL_REPAIR", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: workers/db-owner-worker.js:66
  { id: "ctm_ctm_ingest_wal_repair_interval_ms", env: "CTM_INGEST_WAL_REPAIR_INTERVAL_MS", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: lib/session-stream.js:26
  { id: "ctm_ctm_input_latency_telemetry", env: "CTM_INPUT_LATENCY_TELEMETRY", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:35648
  { id: "ctm_ctm_input_readiness", env: "CTM_INPUT_READINESS", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:35649
  { id: "ctm_ctm_input_ready_gate", env: "CTM_INPUT_READY_GATE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: lib/transcript-store.js:2876
  { id: "ctm_ctm_insertchunk_lean_tx", env: "CTM_INSERTCHUNK_LEAN_TX", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // no polarity/tunable/config pattern matched; 1 site(s); first: server.js:13747
  { id: "ctm_ctm_installation_id", env: "CTM_INSTALLATION_ID", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // no polarity/tunable/config pattern matched; 7 site(s); first: db.js:682
  { id: "ctm_ctm_instance_id", env: "CTM_INSTANCE_ID", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // no polarity/tunable/config pattern matched; 3 site(s); first: db.js:682
  { id: "ctm_ctm_instance_tag", env: "CTM_INSTANCE_TAG", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:66194
  { id: "ctm_ctm_interactive_delta_max_bytes", env: "CTM_INTERACTIVE_DELTA_MAX_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 256, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:38886
  { id: "ctm_ctm_interactive_serialize_timeout_ms", env: "CTM_INTERACTIVE_SERIALIZE_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 3000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:1682
  { id: "ctm_ctm_journal_lag_alarm_ms", env: "CTM_JOURNAL_LAG_ALARM_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 5000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: db.js:2559
  { id: "ctm_ctm_journal_size_limit_bytes", env: "CTM_JOURNAL_SIZE_LIMIT_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 64, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:19483
  { id: "ctm_ctm_jsonl_recon_cooldown_ms", env: "CTM_JSONL_RECON_COOLDOWN_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 30000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:19482
  { id: "ctm_ctm_jsonl_recon_degrade_after", env: "CTM_JSONL_RECON_DEGRADE_AFTER", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // reviewed field pin; 0 site(s); first: (no raw process.env read; pinned declaration)
  { id: "ctm_ctm_jsonl_recon_offload", env: "CTM_JSONL_RECON_OFFLOAD", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric tunable; 0 site(s); first: (no raw process.env read; pinned declaration)
  { id: "ctm_ctm_jsonl_recon_parse_batch", env: "CTM_JSONL_RECON_PARSE_BATCH", owner: "ctm-core-team", stage: "ops", tunable: true, default: 16, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/fs-watcher.js:57
  { id: "ctm_ctm_jsonl_rescan_dirs_per_tick", env: "CTM_JSONL_RESCAN_DIRS_PER_TICK", owner: "ctm-core-team", stage: "ops", tunable: true, default: 4, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // no polarity/tunable/config pattern matched; 1 site(s); first: lib/sanitize-anthropic-auth.js:126
  { id: "ctm_ctm_keep_anthropic_env_for_claude", env: "CTM_KEEP_ANTHROPIC_ENV_FOR_CLAUDE", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // reviewed opt-in triage; 1 site(s); first: lib/sanitize-openai-auth.js:64
  { id: "ctm_ctm_keep_openai_env_for_codex", env: "CTM_KEEP_OPENAI_ENV_FOR_CODEX", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // opt-in: run the per-session landing radar probe on a non-primary (dev) instance; the primary always runs it, sandboxes stay off; 0 site(s); first: (no raw process.env read; opt-in switch)
  { id: "ctm_ctm_landing_probe", env: "CTM_LANDING_PROBE", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-11-06", expires: null, note: "opt-in: run the per-session landing radar probe on a non-primary (dev) instance; the primary always runs it, sandboxes stay off" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:23214
  { id: "ctm_ctm_last_good_full_msg_max", env: "CTM_LAST_GOOD_FULL_MSG_MAX", owner: "ctm-core-team", stage: "ops", tunable: true, default: 200, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 2 site(s); first: server.js:6331
  { id: "ctm_ctm_launch_plan_cache", env: "CTM_LAUNCH_PLAN_CACHE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // reviewed opt-in triage; 2 site(s); first: server.js:14347
  { id: "ctm_ctm_launchd_label", env: "CTM_LAUNCHD_LABEL", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // !== '0' comparison found; 1 site(s); first: server.js:522
  { id: "ctm_ctm_lease_revoke_notify", env: "CTM_LEASE_REVOKE_NOTIFY", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:6565
  { id: "ctm_ctm_legacy_row_store_auto_upgrade", env: "CTM_LEGACY_ROW_STORE_AUTO_UPGRADE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 3 site(s); first: server.js:11765
  { id: "ctm_ctm_lifecycle_refresh_budget_ms", env: "CTM_LIFECYCLE_REFRESH_BUDGET_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 3000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/storage/prompt-harvest.js:244
  { id: "ctm_ctm_lifecycle_refresh_interval_ms", env: "CTM_LIFECYCLE_REFRESH_INTERVAL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:45378
  { id: "ctm_ctm_light_payload_memo", env: "CTM_LIGHT_PAYLOAD_MEMO", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:45379
  { id: "ctm_ctm_light_payload_memo_ttl_ms", env: "CTM_LIGHT_PAYLOAD_MEMO_TTL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 3000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:19779
  { id: "ctm_ctm_list_lastgood_cache", env: "CTM_LIST_LASTGOOD_CACHE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:65132
  { id: "ctm_ctm_listener_slow_retry_ms", env: "CTM_LISTENER_SLOW_RETRY_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 30, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:626
  { id: "ctm_ctm_load_pause_threshold", env: "CTM_LOAD_PAUSE_THRESHOLD", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:624
  { id: "ctm_ctm_load_shed", env: "CTM_LOAD_SHED", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:627
  { id: "ctm_ctm_load_shed_hysteresis_ms", env: "CTM_LOAD_SHED_HYSTERESIS_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:625
  { id: "ctm_ctm_load_shed_threshold", env: "CTM_LOAD_SHED_THRESHOLD", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/load-pressure.js:18
  { id: "ctm_ctm_load_swap_threshold", env: "CTM_LOAD_SWAP_THRESHOLD", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // === '0' early-bailout (same polarity as !== '0'); 1 site(s); first: lib/timestamped-output.js:8
  { id: "ctm_ctm_log_timestamps", env: "CTM_LOG_TIMESTAMPS", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // genuine-config name pattern; 2 site(s); first: lib/main-db-census.js:65
  { id: "ctm_ctm_main_db_request_mode", env: "CTM_MAIN_DB_REQUEST_MODE", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "genuine config" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/main-db-census.js:53
  { id: "ctm_ctm_main_db_request_persist_delay_ms", env: "CTM_MAIN_DB_REQUEST_PERSIST_DELAY_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 5000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // no polarity/tunable/config pattern matched; 1 site(s); first: lib/main-db-census.js:47
  { id: "ctm_ctm_main_db_request_ring", env: "CTM_MAIN_DB_REQUEST_RING", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // genuine-config name pattern; 1 site(s); first: lib/main-db-census.js:54
  { id: "ctm_ctm_main_db_request_violations_file", env: "CTM_MAIN_DB_REQUEST_VIOLATIONS_FILE", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "genuine config" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/main-db-census.js:51
  { id: "ctm_ctm_main_db_request_warn_interval_ms", env: "CTM_MAIN_DB_REQUEST_WARN_INTERVAL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: lib/main-db-census.js:181
  { id: "ctm_ctm_main_db_tripwire", env: "CTM_MAIN_DB_TRIPWIRE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // no polarity/tunable/config pattern matched; 1 site(s); first: lib/main-db-census.js:46
  { id: "ctm_ctm_main_db_tripwire_recent_ops", env: "CTM_MAIN_DB_TRIPWIRE_RECENT_OPS", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // no polarity/tunable/config pattern matched; 1 site(s); first: lib/main-db-census.js:43
  { id: "ctm_ctm_main_db_tripwire_ring", env: "CTM_MAIN_DB_TRIPWIRE_RING", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/main-db-census.js:42
  { id: "ctm_ctm_main_db_tripwire_slow_ms", env: "CTM_MAIN_DB_TRIPWIRE_SLOW_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 600000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/main-db-census.js:45
  { id: "ctm_ctm_main_db_tripwire_top_max", env: "CTM_MAIN_DB_TRIPWIRE_TOP_MAX", owner: "ctm-core-team", stage: "ops", tunable: true, default: 256, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/main-db-census.js:44
  { id: "ctm_ctm_main_db_tripwire_warn_interval_ms", env: "CTM_MAIN_DB_TRIPWIRE_WARN_INTERVAL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 3600000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:43339
  { id: "ctm_ctm_main_sha_probe_ttl_ms", env: "CTM_MAIN_SHA_PROBE_TTL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 5000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // genuine-config name pattern; 1 site(s); first: scripts/check-main-thread-contract.js:7
  { id: "ctm_ctm_main_thread_contract_root", env: "CTM_MAIN_THREAD_CONTRACT_ROOT", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "genuine config" },
  // genuine-config name pattern; 1 site(s); first: bin/main-thread-lint.js:14
  { id: "ctm_ctm_main_thread_lint_root", env: "CTM_MAIN_THREAD_LINT_ROOT", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "genuine config" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:22359
  { id: "ctm_ctm_main_transcript_fallback_rows", env: "CTM_MAIN_TRANSCRIPT_FALLBACK_ROWS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 200, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 2 site(s); first: lib/perf-tracker.js:287
  { id: "ctm_ctm_mainloop_desched_involctx", env: "CTM_MAINLOOP_DESCHED_INVOLCTX", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 2 site(s); first: lib/perf-tracker.js:284
  { id: "ctm_ctm_mainloop_desched_load", env: "CTM_MAINLOOP_DESCHED_LOAD", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // genuine-config name pattern; 2 site(s); first: bin/mainloop-sync-io-lint.js:51
  { id: "ctm_ctm_mainloop_sync_io_lint_root", env: "CTM_MAINLOOP_SYNC_IO_LINT_ROOT", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "genuine config" },
  // numeric tunable; 0 site(s); first: (no raw process.env read; pinned declaration)
  { id: "ctm_ctm_maint_interactive_defer_ms", env: "CTM_MAINT_INTERACTIVE_DEFER_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 1500, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric tunable; 0 site(s); first: (no raw process.env read; pinned declaration)
  { id: "ctm_ctm_maint_interactive_max_defer_ms", env: "CTM_MAINT_INTERACTIVE_MAX_DEFER_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 20000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:19413
  { id: "ctm_ctm_maintenance_stat_cooldown_ms", env: "CTM_MAINTENANCE_STAT_COOLDOWN_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 30000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:19412
  { id: "ctm_ctm_maintenance_stat_degrade_after", env: "CTM_MAINTENANCE_STAT_DEGRADE_AFTER", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // reviewed opt-in triage; 1 site(s); first: server.js:6888
  { id: "ctm_ctm_managed_browser_headless", env: "CTM_MANAGED_BROWSER_HEADLESS", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // reviewed opt-in triage; 1 site(s); first: bin/storage-migration-supervisor.js:234
  { id: "ctm_ctm_managed_by_launchd", env: "CTM_MANAGED_BY_LAUNCHD", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/size-cap.js:25
  { id: "ctm_ctm_max_parse_bytes", env: "CTM_MAX_PARSE_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // reviewed opt-in triage; 1 site(s); first: lib/media-store.js:136
  { id: "ctm_ctm_media_debug", env: "CTM_MEDIA_DEBUG", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/media-store.js:169
  { id: "ctm_ctm_media_drain_defer_retry_ms", env: "CTM_MEDIA_DRAIN_DEFER_RETRY_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: lib/media-store.js:165
  { id: "ctm_ctm_media_drain_escalate", env: "CTM_MEDIA_DRAIN_ESCALATE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/media-store.js:167
  { id: "ctm_ctm_media_drain_escalate_ms", env: "CTM_MEDIA_DRAIN_ESCALATE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 5, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: lib/media-store.js:348
  { id: "ctm_ctm_media_journal_gc", env: "CTM_MEDIA_JOURNAL_GC", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // no polarity/tunable/config pattern matched; 1 site(s); first: lib/media-journal.js:311
  { id: "ctm_ctm_media_journal_gc_keep", env: "CTM_MEDIA_JOURNAL_GC_KEEP", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // reviewed opt-in triage; 1 site(s); first: lib/media-journal.js:250
  { id: "ctm_ctm_media_journal_rescan", env: "CTM_MEDIA_JOURNAL_RESCAN", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // !== '0' comparison found; 1 site(s); first: server.js:607
  { id: "ctm_ctm_media_write_behind", env: "CTM_MEDIA_WRITE_BEHIND", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: lib/memda-external-actions.js:439
  { id: "ctm_ctm_memda_action_audit_append", env: "CTM_MEMDA_ACTION_AUDIT_APPEND", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:64188
  { id: "ctm_ctm_memda_activity_header_copy", env: "CTM_MEMDA_ACTIVITY_HEADER_COPY", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // === '0' early-bailout (same polarity as !== '0'); 2 site(s); first: lib/conversation-integrity-audit.js:66
  { id: "ctm_ctm_memda_activity_recency", env: "CTM_MEMDA_ACTIVITY_RECENCY", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:64187
  { id: "ctm_ctm_memda_activity_render_dedup", env: "CTM_MEMDA_ACTIVITY_RENDER_DEDUP", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // reviewed opt-in triage; 1 site(s); first: server.js:6020
  { id: "ctm_ctm_memda_canonical_audit", env: "CTM_MEMDA_CANONICAL_AUDIT", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:6022
  { id: "ctm_ctm_memda_canonical_audit_interval_ms", env: "CTM_MEMDA_CANONICAL_AUDIT_INTERVAL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 300, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:6006
  { id: "ctm_ctm_memda_canonical_prewarm_batch", env: "CTM_MEMDA_CANONICAL_PREWARM_BATCH", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:6007
  { id: "ctm_ctm_memda_canonical_prewarm_interval_ms", env: "CTM_MEMDA_CANONICAL_PREWARM_INTERVAL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 30, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: api-prompts.js:3688
  { id: "ctm_ctm_memda_checkpoint_converge", env: "CTM_MEMDA_CHECKPOINT_CONVERGE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: api-prompts.js:3689
  { id: "ctm_ctm_memda_checkpoint_max_attempts", env: "CTM_MEMDA_CHECKPOINT_MAX_ATTEMPTS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 3, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: api-prompts.js:2842
  { id: "ctm_ctm_memda_delta_projection", env: "CTM_MEMDA_DELTA_PROJECTION", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // removed via registry lifecycle; 0 site(s); first: (no read remains; burned-in)
  { id: "ctm_ctm_memda_empty_projection_valid", env: "CTM_MEMDA_EMPTY_PROJECTION_VALID", owner: "ctm-core-team", stage: "removed", defaultOn: true, since: "2026-08-24", expires: null, note: "retired: no read of this name survives at HEAD; burned-in true." },
  // !== '0' comparison found; 2 site(s); first: lib/conversation-integrity-audit.js:30
  { id: "ctm_ctm_memda_event_time_fidelity", env: "CTM_MEMDA_EVENT_TIME_FIDELITY", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:31307
  { id: "ctm_ctm_memda_gen_reconcile", env: "CTM_MEMDA_GEN_RECONCILE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/memda-ctm-history.js:1012
  { id: "ctm_ctm_memda_history_cache_budget_bytes", env: "CTM_MEMDA_HISTORY_CACHE_BUDGET_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/memda-ctm-history.js:1011
  { id: "ctm_ctm_memda_history_cache_min_bytes", env: "CTM_MEMDA_HISTORY_CACHE_MIN_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 4, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:832
  { id: "ctm_ctm_memda_history_http_fallback", env: "CTM_MEMDA_HISTORY_HTTP_FALLBACK", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:834
  { id: "ctm_ctm_memda_history_lifecycle_presentation", env: "CTM_MEMDA_HISTORY_LIFECYCLE_PRESENTATION", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:833
  { id: "ctm_ctm_memda_history_lifecycle_shadow", env: "CTM_MEMDA_HISTORY_LIFECYCLE_SHADOW", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:23127
  { id: "ctm_ctm_memda_history_meta_cooldown_ms", env: "CTM_MEMDA_HISTORY_META_COOLDOWN_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 30000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:23126
  { id: "ctm_ctm_memda_history_meta_degrade_after", env: "CTM_MEMDA_HISTORY_META_DEGRADE_AFTER", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: lib/memda-history-migration-supervisor.js:39
  { id: "ctm_ctm_memda_history_pressure_escape", env: "CTM_MEMDA_HISTORY_PRESSURE_ESCAPE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:34418
  { id: "ctm_ctm_memda_history_readpool_degrade_after", env: "CTM_MEMDA_HISTORY_READPOOL_DEGRADE_AFTER", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:34419
  { id: "ctm_ctm_memda_history_readpool_degrade_cooldown_ms", env: "CTM_MEMDA_HISTORY_READPOOL_DEGRADE_COOLDOWN_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 30000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:34421
  { id: "ctm_ctm_memda_history_readpool_timeout_ms", env: "CTM_MEMDA_HISTORY_READPOOL_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 30000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:34561
  { id: "ctm_ctm_memda_history_serialize_max_messages", env: "CTM_MEMDA_HISTORY_SERIALIZE_MAX_MESSAGES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 20, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // removed via registry lifecycle; 0 site(s); first: (no read remains; burned-in)
  { id: "ctm_ctm_memda_history_standing_repair", env: "CTM_MEMDA_HISTORY_STANDING_REPAIR", owner: "ctm-core-team", stage: "removed", defaultOn: true, since: "2026-08-24", expires: null, note: "retired: no read of this name survives at HEAD; burned-in true." },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:23131
  { id: "ctm_ctm_memda_history_window_cooldown_ms", env: "CTM_MEMDA_HISTORY_WINDOW_COOLDOWN_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 30000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:23130
  { id: "ctm_ctm_memda_history_window_degrade_after", env: "CTM_MEMDA_HISTORY_WINDOW_DEGRADE_AFTER", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: lib/migrations/dc-memda-identity-rekey.js:426
  { id: "ctm_ctm_memda_identity_backfill", env: "CTM_MEMDA_IDENTITY_BACKFILL", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 2 site(s); first: lib/memda-ctm-history.js:56
  { id: "ctm_ctm_memda_import_liveness", env: "CTM_MEMDA_IMPORT_LIVENESS", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // removed via registry lifecycle; 0 site(s); first: (no read remains; burned-in)
  { id: "ctm_ctm_memda_inline_repair_max_rows", env: "CTM_MEMDA_INLINE_REPAIR_MAX_ROWS", owner: "ctm-core-team", stage: "removed", defaultOn: true, since: "2026-08-24", expires: null, note: "retired: no read of this name survives at HEAD; burned-in true." },
  // !== '0' comparison found; 1 site(s); first: server.js:64189
  { id: "ctm_ctm_memda_live_narration_bubble", env: "CTM_MEMDA_LIVE_NARRATION_BUBBLE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: lib/memda-ctm-history.js:60
  { id: "ctm_ctm_memda_narration_rows", env: "CTM_MEMDA_NARRATION_ROWS", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: lib/memda-ctm-history.js:64
  { id: "ctm_ctm_memda_narration_single_source", env: "CTM_MEMDA_NARRATION_SINGLE_SOURCE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: lib/memda-history-projection.js:307
  { id: "ctm_ctm_memda_parent_adoption", env: "CTM_MEMDA_PARENT_ADOPTION", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:31356
  { id: "ctm_ctm_memda_permission_reconcile_ms", env: "CTM_MEMDA_PERMISSION_RECONCILE_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 15, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:64186
  { id: "ctm_ctm_memda_plain_status_copy", env: "CTM_MEMDA_PLAIN_STATUS_COPY", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // removed via registry lifecycle; 0 site(s); first: (no read remains; burned-in)
  { id: "ctm_ctm_memda_projection_verdict_truth", env: "CTM_MEMDA_PROJECTION_VERDICT_TRUTH", owner: "ctm-core-team", stage: "removed", defaultOn: true, since: "2026-08-24", expires: null, note: "retired: no read of this name survives at HEAD; burned-in true." },
  // === '0' early-bailout (same polarity as !== '0'); 1 site(s); first: lib/memda-client.js:390
  { id: "ctm_ctm_memda_proxy_timeout_ms", env: "CTM_MEMDA_PROXY_TIMEOUT_MS", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // removed via registry lifecycle; 0 site(s); first: (no read remains; burned-in)
  { id: "ctm_ctm_memda_relay_stale_ms", env: "CTM_MEMDA_RELAY_STALE_MS", owner: "ctm-core-team", stage: "removed", defaultOn: false, since: "2026-08-24", expires: null, note: "retired: no read of this name survives at HEAD; burned-in default 5." },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:7989
  { id: "ctm_ctm_memda_repair_budget", env: "CTM_MEMDA_REPAIR_BUDGET", owner: "ctm-core-team", stage: "ops", tunable: true, default: 6, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // === '0' early-bailout (same polarity as !== '0'); 1 site(s); first: lib/memda-row-kind.js:6
  { id: "ctm_ctm_memda_sidecar_rows", env: "CTM_MEMDA_SIDECAR_ROWS", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/memda-client.js:417
  { id: "ctm_ctm_memda_skill_run_proxy_timeout_ms", env: "CTM_MEMDA_SKILL_RUN_PROXY_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 300000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/memda-client.js:67
  { id: "ctm_ctm_memda_sse_max_frame_bytes", env: "CTM_MEMDA_SSE_MAX_FRAME_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 1024, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:45741
  { id: "ctm_ctm_memda_token_summary_timeout_ms", env: "CTM_MEMDA_TOKEN_SUMMARY_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 1500, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:45740
  { id: "ctm_ctm_memda_token_summary_ttl_ms", env: "CTM_MEMDA_TOKEN_SUMMARY_TTL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 5000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:34559
  { id: "ctm_ctm_memda_tool_output_display_cap", env: "CTM_MEMDA_TOOL_OUTPUT_DISPLAY_CAP", owner: "ctm-core-team", stage: "ops", tunable: true, default: 32, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: lib/ws-send-admission.js:111
  { id: "ctm_ctm_memda_ws_class_split", env: "CTM_MEMDA_WS_CLASS_SPLIT", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:11192
  { id: "ctm_ctm_message_backfill_worker_timeout_ms", env: "CTM_MESSAGE_BACKFILL_WORKER_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: db.js:18259
  { id: "ctm_ctm_message_rewrite_chunk", env: "CTM_MESSAGE_REWRITE_CHUNK", owner: "ctm-core-team", stage: "ops", tunable: true, default: 500, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // unclassified raw read; needs manual triage; 0 site(s); first: (no raw process.env read; pinned declaration)
  { id: "ctm_ctm_metadata_sync_cold_sweep_ticks", env: "CTM_METADATA_SYNC_COLD_SWEEP_TICKS", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // removed via registry lifecycle; 0 site(s); first: (no read remains; burned-in)
  { id: "ctm_ctm_metadata_sync_offload", env: "CTM_METADATA_SYNC_OFFLOAD", owner: "ctm-core-team", stage: "removed", defaultOn: true, since: "2026-08-24", expires: null, note: "retired: no read of this name survives at HEAD; burned-in true." },
  // numeric tunable; 0 site(s); first: (no raw process.env read; reads via intFlag)
  { id: "ctm_ctm_metadata_sync_readpool_timeout_ms", env: "CTM_METADATA_SYNC_READPOOL_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 10000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // unclassified raw read; needs manual triage; 0 site(s); first: (no raw process.env read; pinned declaration)
  { id: "ctm_ctm_metadata_sync_rows_per_run", env: "CTM_METADATA_SYNC_ROWS_PER_RUN", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "unclassified raw read; needs manual triage" },
  // reviewed field pin; 0 site(s); first: (no raw process.env read; pinned declaration)
  { id: "ctm_ctm_metadata_sync_write_offload", env: "CTM_METADATA_SYNC_WRITE_OFFLOAD", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: db.js:1509
  { id: "ctm_ctm_migration_snapshot_max_bytes", env: "CTM_MIGRATION_SNAPSHOT_MAX_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 128, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // reviewed opt-in triage; 1 site(s); first: server.js:40472
  { id: "ctm_ctm_min_client_build_enforce", env: "CTM_MIN_CLIENT_BUILD_ENFORCE", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/terminal-snapshot-options.js:48
  { id: "ctm_ctm_mirror_background_rows", env: "CTM_MIRROR_BACKGROUND_ROWS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 300, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: workers/session-host-process.js:58
  { id: "ctm_ctm_mirror_control_flush_guard", env: "CTM_MIRROR_CONTROL_FLUSH_GUARD", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: lib/terminal-snapshot-options.js:31
  { id: "ctm_ctm_mirror_foreground_rows", env: "CTM_MIRROR_FOREGROUND_ROWS", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: lib/terminal-snapshot-options.js:32
  { id: "ctm_ctm_mirror_rightsize", env: "CTM_MIRROR_RIGHTSIZE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/terminal-snapshot-options.js:73
  { id: "ctm_ctm_mirror_trim_max_rows_per_sweep", env: "CTM_MIRROR_TRIM_MAX_ROWS_PER_SWEEP", owner: "ctm-core-team", stage: "ops", tunable: true, default: 8000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/terminal-snapshot-options.js:60
  { id: "ctm_ctm_mirror_trim_step_rows", env: "CTM_MIRROR_TRIM_STEP_ROWS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 250, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:19575
  { id: "ctm_ctm_model_sync_cooldown_ms", env: "CTM_MODEL_SYNC_COOLDOWN_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 30000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:19574
  { id: "ctm_ctm_model_sync_degrade_after", env: "CTM_MODEL_SYNC_DEGRADE_AFTER", owner: "ctm-core-team", stage: "ops", tunable: true, default: 2, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric tunable; 0 site(s); first: (no raw process.env read; pinned declaration)
  { id: "ctm_ctm_model_sync_interval_ms", env: "CTM_MODEL_SYNC_INTERVAL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 5000, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // reviewed field pin; 0 site(s); first: (no raw process.env read; pinned declaration)
  { id: "ctm_ctm_model_sync_offload", env: "CTM_MODEL_SYNC_OFFLOAD", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/coding-agent-models.js:36
  { id: "ctm_ctm_model_sync_signature_ttl_ms", env: "CTM_MODEL_SYNC_SIGNATURE_TTL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 10, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // genuine-config name pattern; 2 site(s); first: lib/microsoft-dev-tunnel-setup.js:625
  { id: "ctm_ctm_ms_tunnel_access_mode", env: "CTM_MS_TUNNEL_ACCESS_MODE", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "genuine config" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/microsoft-dev-tunnel-setup.js:2511
  { id: "ctm_ctm_ms_tunnel_probe_retries", env: "CTM_MS_TUNNEL_PROBE_RETRIES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 2 site(s); first: lib/microsoft-dev-tunnel-setup.js:2514
  { id: "ctm_ctm_ms_tunnel_probe_retry_delay_ms", env: "CTM_MS_TUNNEL_PROBE_RETRY_DELAY_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/microsoft-dev-tunnel-setup.js:2508
  { id: "ctm_ctm_ms_tunnel_probe_timeout_ms", env: "CTM_MS_TUNNEL_PROBE_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:14541
  { id: "ctm_ctm_ms_tunnel_wake_drift_ms", env: "CTM_MS_TUNNEL_WAKE_DRIFT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:14540
  { id: "ctm_ctm_ms_tunnel_watchdog_interval_ms", env: "CTM_MS_TUNNEL_WATCHDOG_INTERVAL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:24350
  { id: "ctm_ctm_msg_cache_session_invalidate", env: "CTM_MSG_CACHE_SESSION_INVALIDATE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: lib/session-messages-page.js:120
  { id: "ctm_ctm_msg_content_inline_max", env: "CTM_MSG_CONTENT_INLINE_MAX", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: server.js:24348
  { id: "ctm_ctm_msg_response_cache", env: "CTM_MSG_RESPONSE_CACHE", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:24352
  { id: "ctm_ctm_msg_response_cache_max", env: "CTM_MSG_RESPONSE_CACHE_MAX", owner: "ctm-core-team", stage: "ops", tunable: true, default: 256, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:24353
  { id: "ctm_ctm_msg_response_cache_max_bytes", env: "CTM_MSG_RESPONSE_CACHE_MAX_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 64, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:24354
  { id: "ctm_ctm_msg_response_cache_max_entry_bytes", env: "CTM_MSG_RESPONSE_CACHE_MAX_ENTRY_BYTES", owner: "ctm-core-team", stage: "ops", tunable: true, default: 8, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:24355
  { id: "ctm_ctm_msg_response_cache_ttl_ms", env: "CTM_MSG_RESPONSE_CACHE_TTL_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 15, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // !== '0' comparison found; 1 site(s); first: lib/session-messages-projection.js:53
  { id: "ctm_ctm_msg_stable_id", env: "CTM_MSG_STABLE_ID", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // !== '0' comparison found; 1 site(s); first: server.js:37746
  { id: "ctm_ctm_native_agent_model_args", env: "CTM_NATIVE_AGENT_MODEL_ARGS", owner: "ctm-core-team", stage: "stable", defaultOn: true, since: "2026-08-24", expires: null },
  // reviewed opt-in triage; 1 site(s); first: server.js:37747
  { id: "ctm_ctm_native_model_args_trace", env: "CTM_NATIVE_MODEL_ARGS_TRACE", owner: "ctm-core-team", stage: "ops", defaultOn: false, since: "2026-08-24", expires: null, doc: "the flag triage in lib-feature-manifest-overrides.js", note: "opt-in switch, triaged from the generator's placeholder expiry; removal needs the reaper's evidence" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:9007
  { id: "ctm_ctm_online_backup_bytes_per_sec", env: "CTM_ONLINE_BACKUP_BYTES_PER_SEC", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:9008
  { id: "ctm_ctm_online_backup_max_timeout_ms", env: "CTM_ONLINE_BACKUP_MAX_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 0, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // numeric-tunable suffix/read shape; 1 site(s); first: server.js:9004
  { id: "ctm_ctm_online_backup_timeout_ms", env: "CTM_ONLINE_BACKUP_TIMEOUT_MS", owner: "ctm-core-team", stage: "ops", tunable: true, default: 15, since: "2026-08-24", expires: null, note: "numeric tunable" },
  // genuine-config name pattern; 1 site(s); first: lib/coding-agent-models.js:222
  { id: "ctm_ctm_opencode_db_path", env: "CTM_OPENCODE_DB_PATH", owner: "ctm-core-team", stage: "ops", defaultOn: true, since: "2026-08-24", expires: null, note: "genuine config" },
// @a4-epilogue-begin
], { length: 530 });
}; // @a4-epilogue-end
