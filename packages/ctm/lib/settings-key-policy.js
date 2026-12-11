'use strict';

// PUT /api/settings used to write
// EVERY key of its body straight into the settings table (`db.setSetting(k, v)` for each entry of
// `Object.entries(body)`). Anyone who could reach the route — a local admin-scope caller today, and a
// remote one with a fresh step-up — could therefore persist an executable / trust-bearing key such as
// `auto_approval_verifier_command` (spawned through `/bin/sh -c`, lib/auto-approval-verifier.js:121-129)
// or `ctm_status_hooks` (run by lib/status-hooks.js:80 through lib/hook-executor.js).
//
// This module is the ONE key policy read by both writers:
//   * lib/api/settings-write.js — PUT /api/settings accepts only class (a).
//   * lib/api/admin-settings.js — PUT /api/admin/settings/:key accepts only class (b).
//
// Step 0 enumeration (every key written through PUT /api/settings in the tree, plus every key read by
// a literal getSetting()/setSetting() call in CTM). Class (b) is "the value reaches spawn/exec/
// execFile/shell, argv, env, require/import, an executed-or-trusted filesystem path, or a trust list".
//
// key                              class  writer -> reader (sink)
// ui_* (prefix family, see below)  (a)    public/index.html:31490 savePrefs -> GET /api/settings?prefix=ui_
// approval_auto_paused:<sessionId>  (a)    parity/sandbox/seed.js:1176 -> approval-agent.js:2787 (isApprovalAutoPaused)
// github_account_session:<id>       (a)    lib/github-session-context.js:832 (server internal) -> :519
// sync.peer_pin.<sha16>             (a)    lib/hosted-sync-worker.js:456 (server internal) -> :442
// prompt_intent_classifier_enabled  (a)    public/js/app/approvals-ui/parts/03.js:268 -> server/parts/30-wait-state.js:411
// auto_approval_verifier_enabled    (a)    power user / API -> lib/auto-approval-verifier.js:379
// auto_approval_verifier_timeout_ms (a)    power user / API -> lib/auto-approval-verifier.js:387
// auto_approval_verifier_command    (b)    lib/auto-approval-verifier.js:382 -> :121-129 spawn via /bin/sh -c
// auto_approval_verifier_args       (b)    lib/auto-approval-verifier.js:385 -> :121-129 spawn argv
// ctm_status_hooks                  (b)    api-prompts.js:7563 (PUT /api/hooks/status) -> lib/status-hooks.js:80 -> lib/hook-executor.js shell
// trusted_repo_roots                (b)    lib/api/admin-settings.js (PUT /api/admin/settings/:key) -> lib/trusted-repos.js (lib/project-config.js spawn gate, lib/status-hooks-config.js hook dispatch, lib/launch-plan-pool.js, lib/landing/config.js) and packages/agent/coding/trusted-repos-client.js (Memda plugin/hook loader)
// approval_blocklist_enabled        (a)    api-prompts.js:7490 (PUT /api/approval/blocklist) -> lib/approval-blocklist-policy.js:78
// approval_blocklist_config         (a)    api-prompts.js:7503 (PUT /api/approval/blocklist) -> lib/approval-blocklist-policy.js:80
// mcp_tool_annotations              (a)    lib/mcp-annotations.js:331 (server harvest) -> lib/mcp-risk.js / approval-agent.js:1447
// perm_scan_cache                   (a)    api-prompts.js:6512 (server cache) -> api-prompts.js:6387
// last_active_project               (a)    lib/session-create/provider-process.js:1353 -> server/init/06.js / api/session-messages/01:960
// backup_dir                        (a)    PUT /api/settings (settings-write.js:31) -> db.js backup writes
// db_path / images_dir              (a)    legacy GET /api/settings allKeys (api-prompts.js:4955)
// default_context_type / editor_theme / auto_version (a) legacy GET /api/settings allKeys (api-prompts.js:4955)
// conversation_discovery_lap        (a)    lib/conversation-discovery-generation.js:25 (server internal)
// prompt_harvest_incremental_cursor (a)    lib/storage/prompt-harvest.js:218 (server internal)
// prompt_lifecycle_refresh_cursor   (a)    lib/storage/prompt-harvest.js:226 (server internal)
// staffing_defaults                 (a)    lib/program/staffing.js:98 (server internal)
// program_lane_suggestion           (a)    PUT /api/settings (settings-write.js) -> lib/program/lane-create.js#laneSuggestionOf
// agent_title_backfill_v1           (a)    server/boot.js:239 (server internal)
// ctm_last_boot_at                  (a)    server internal boot marker
// conversation_model_backfill_done  (a)    server internal migration marker
// conversation_import_last_scan_at  (a)    server internal scan cursor
// session_conversations.retired     (a)    lib/migrations/dc-legacy-row-store-upgrade.js:175
// session_conversations.retirement.status (a) lib/migrations/dc-legacy-row-store-upgrade.js:178
// machines.sshAgentSocket           (a)    PUT /api/settings (Settings card) -> lib/api/machines/parts/02-handle-machine.js -> lib/ssh-agent-socket.js (a socket path in env, never a command)
//
// Nothing outside this list is writable through either route: an unknown key is 400
// `setting_key_not_allowed`, an ADMIN_SETTING_KEYS member through PUT /api/settings is 400
// `setting_key_admin_only`.

// Prefix families. A family is allowed only because the enumeration shows it is a real family of
// non-executable preferences written by one client helper or one server subsystem — no class (b) key
// matches any prefix below.
const SETTING_KEY_PREFIX_FAMILIES = Object.freeze([
  {
    // The desktop SPA's whole preference namespace: `savePrefs()` writes `ui_<key>` for every pref
    // (public/index.html:31490-31507, `savePref` at :31510) and the sidebar reads them back with
    // `GET /api/settings?prefix=ui_` (public/index.html:31566). Also written by public/js/setup.js
    // (`ui_setup_device_label`, `ui_setup_device_scopes`), public/js/prompts.js:3584/3597
    // (`ui_pe_editor_zoom`, `ui_pe_editor_font`) and parity/sandbox/seed.js:1179. Members seen in the
    // tree: ui_theme_mode, ui_sidebar_width, ui_tab_order, ui_active_session, ui_pinned_sessions,
    // ui_remote_tab_owners, ui_notify_prefs, ui_review_sources, ui_resume_summary_default,
    // ui_live_status_prompt_dismissed, ui_setup_expanded_provider. `ui_review_sources` carries browse
    // roots for the review panel (server/init/12.js:467); they are read, never executed.
    prefix: 'ui_',
    comment: 'desktop UI preferences written by the SPA savePrefs helper and read via GET /api/settings?prefix=ui_',
  },
  {
    // Session-scoped approval auto-pause: one boolean per CTM session id
    // (`approval-agent.js:2781` builds `approval_auto_paused:<sessionId>`), written by the approval
    // action route (server/parts/15-runtime-dev.js:426/434/445) and by parity/sandbox/seed.js:1176.
    // A pause marker — no command, path or trust decision rides on it.
    prefix: 'approval_auto_paused:',
    comment: 'per-session approval auto-pause flag (approval-agent.js:2781); written by the approval action route',
  },
  {
    // Server-internal: the saved GitHub account selector for one CTM session
    // (lib/github-session-context.js:53 prefix, written at :832 through the owner-mutation proxy).
    prefix: 'github_account_session:',
    comment: 'per-session saved GitHub account selector (lib/github-session-context.js:53); server internal, no client writer',
  },
  {
    // Server-internal: the pinned hosted-sync peer identity per peer base URL
    // (lib/hosted-sync-worker.js:423 `sync.peer_pin.<sha256[:16]>`).
    prefix: 'sync.peer_pin.',
    comment: 'hosted-sync peer pin per peer URL (lib/hosted-sync-worker.js:423); server internal, no client writer',
  },
]);

// Class (a): plain preferences / server-internal bookkeeping. Writable through PUT /api/settings.
const ALLOWED_SETTING_KEYS = Object.freeze([
  'prompt_intent_classifier_enabled', // AI intent backstop toggle; written by public/js/app/approvals-ui/parts/03.js:268
  'auto_approval_verifier_enabled', // turns the LLM auto-approval verifier on/off; read by lib/auto-approval-verifier.js:379
  'auto_approval_verifier_timeout_ms', // verifier subprocess timeout in ms (a number); read by lib/auto-approval-verifier.js:387
  'approval_blocklist_enabled', // blocklist on/off; its own writer is POST /api/approval/blocklist (api-prompts.js:7490)
  'approval_blocklist_config', // blocklist patterns/exceptions (regexes, never executed); api-prompts.js:7503
  'mcp_tool_annotations', // harvested MCP tool risk annotations; lib/mcp-annotations.js:331 (server harvest)
  'perm_scan_cache', // cached permission scan payload; api-prompts.js:6512 (server cache)
  'last_active_project', // last active project directory (used to sort recent sessions); lib/session-create/provider-process.js:1353
  'backup_dir', // backup output directory; PUT /api/settings special-case in lib/api/settings-write.js:31
  'db_path', // legacy GET /api/settings allKeys entry (api-prompts.js:4955); a read path, never executed
  'images_dir', // legacy GET /api/settings allKeys entry (api-prompts.js:4955)
  'default_context_type', // legacy GET /api/settings allKeys entry (api-prompts.js:4955)
  'editor_theme', // legacy GET /api/settings allKeys entry (api-prompts.js:4955)
  'auto_version', // legacy GET /api/settings allKeys entry (api-prompts.js:4955)
  'conversation_discovery_lap', // discovery generation cursor; lib/conversation-discovery-generation.js:25
  'prompt_harvest_incremental_cursor', // harvest cursor; lib/storage/prompt-harvest.js:196
  'prompt_lifecycle_refresh_cursor', // lifecycle refresh cursor; lib/storage/prompt-harvest.js:197
  'staffing_defaults', // program staffing defaults (JSON); lib/program/staffing.js:34
  // The CTM-wide lane SUGGESTION a program without its own
  // `charter.max_lanes` is read from (lib/program/lane-create.js#laneSuggestionOf). An integer 1..999,
  // refused 400 by lib/api/settings-write.js when it is anything else; unset means 16. Plain data — no
  // command, path or trust decision rides on it.
  'program_lane_suggestion',
  'agent_title_backfill_v1', // one-time title-backfill marker; server/boot.js:216
  'ctm_last_boot_at', // boot timestamp marker
  'conversation_model_backfill_done', // one-time model-backfill marker
  'conversation_import_last_scan_at', // conversation-import scan cursor
  'session_conversations.retired', // legacy-row upgrade flag; lib/migrations/dc-legacy-row-store-upgrade.js:5
  'session_conversations.retirement.status', // legacy-row upgrade status; lib/migrations/dc-legacy-row-store-upgrade.js:6
  // The explicit ssh-agent socket
  // `POST /api/machines/ssh-add` uses, winning over env/launchd/XDG discovery. A string path; an EMPTY
  // STRING (or null) means unset → discovery. Read by the ssh-add route (lib/api/machines/parts/
  // 02-handle-machine.js#handleMachinesSshAdd -> lib/cloud-add.js -> lib/ssh-agent-socket.js). Plain
  // data: the value is a socket PATH handed to `ssh-add -l` in ENV, never executed as a command line,
  // so it is class (a) — no command, argv or trust decision rides on it.
  'machines.sshAgentSocket',
]);

// Class (b): executable / trust-bearing. NOT writable through PUT /api/settings; only through
// PUT /api/admin/settings/:key (lib/api/admin-settings.js), which validates the value per key.
const ADMIN_SETTING_KEYS = Object.freeze([
  // The subprocess override for the LLM auto-approval verifier. With no args it is run through
  // `/bin/sh -c` (lib/auto-approval-verifier.js:121-129), so its value IS a command line.
  'auto_approval_verifier_command',
  // The argv for that subprocess; each element is passed straight to spawn() when non-empty
  // (lib/auto-approval-verifier.js:121-129).
  'auto_approval_verifier_args',
  // Status-change hooks: onIdle/onBusy/onWaitingInput are shell command strings executed by
  // lib/status-hooks.js:80 through lib/hook-executor.js. Its own UI route is PUT /api/hooks/status
  // (api-prompts.js:7563).
  'ctm_status_hooks',
  // Trust list of realpaths whose repo-level .ctm.json / .ctm-hooks.json config CTM may execute.
  // This route is its only write path.
  // Readers: packages/ctm/lib/trusted-repos.js — CTM's own trust checks (lib/project-config.js
  // spawn gate, lib/status-hooks-config.js hook dispatch, lib/launch-plan-pool.js, lib/landing/config.js)
  // through the published control snapshot, and the `land` CLI through its loopback read
  // (`GET /api/settings?key=trusted_repo_roots`) — plus packages/agent/coding/trusted-repos-client.js for
  // Memda's plugin/hook loader.
  'trusted_repo_roots',
  // The ENFORCEMENT switch for the trust list above. Boolean only — the
  // admin route refuses every other shape (lib/api/admin-settings.js#validateAdminSettingValue), and
  // nothing reads it as truthy: only the literal `true` turns enforcement on, and even then only
  // together with a usable `trusted_repo_roots` array (lib/trusted-repos.js). Written through
  // PUT /api/admin/settings/repo_trust_enforce, and read through the same settings GET as the list.
  // A machine that has never written it — every machine today, including one running an older CTM —
  // gets the earlier behaviour: every repository trusted, no refusal, no hold.
  'repo_trust_enforce',
]);

const ADMIN_SETTING_KEY_SET = new Set(ADMIN_SETTING_KEYS);

function matchesPrefixFamily(key) {
  const value = String(key || '');
  return SETTING_KEY_PREFIX_FAMILIES.some((family) => value.startsWith(family.prefix));
}

function isAdminSettingKey(key) {
  return ADMIN_SETTING_KEY_SET.has(String(key || ''));
}

function isAllowedSettingKey(key) {
  const value = String(key || '');
  // An admin key is never "allowed", even if a future prefix family would otherwise match it.
  if (isAdminSettingKey(value)) return false;
  return ALLOWED_SETTING_KEYS.includes(value) || matchesPrefixFamily(value);
}

/** 'admin' | 'allowed' | 'unknown' — the single classification both writers read. */
function classifySettingKey(key) {
  if (isAdminSettingKey(key)) return 'admin';
  if (isAllowedSettingKey(key)) return 'allowed';
  return 'unknown';
}

module.exports = {
  SETTING_KEY_PREFIX_FAMILIES,
  ALLOWED_SETTING_KEYS,
  ADMIN_SETTING_KEYS,
  isAdminSettingKey,
  isAllowedSettingKey,
  classifySettingKey,
};
