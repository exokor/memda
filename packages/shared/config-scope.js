'use strict';

// The ONE declarations file that gives every config key a scope — pool, machine or secret.
//
// Every key has one declared scope. DECLARATIONS maps a SCOPED key name to { scope, why,
// machineFactOverride? }; FAMILIES maps a prefix to a scope. Scoped key names are
//   ctm.setting.<raw>          a CTM settings-table key, verbatim
//   ctm.ui.<raw without ui_>   a CTM `ui_*` desktop preference
//   memda.kv.<raw>             a Memda brain kv_store key, verbatim
//   memda.model_default.<role> / memda.delegate_default.<lead>   the v1 registry's table-backed rows
//
// Runtime default: scopeOf(name) returns, in order, the declared scope; the family scope;
// 'secret' when SECRET_RE matches; 'machine' when MACHINE_FACT_RE matches; otherwise 'pool'. This is
// the shared default at runtime — the commit-time lint
// (tools/config-scope-lint.js) is what keeps the last branch rare.
//
// This module is PURE: it requires nothing, so the lint, the runtime discovery pass and the tests can
// all read it without pulling a db handle, a server or a timer into their require graph.

// Machine-fact pattern. Together with v1's credential words (SECRET_RE below) a
// match means machine, or secret for the credential words.
//
// KNOWN QUIRK (reported, left verbatim): the `_at$` alternative sits INSIDE the group that
// follows `(^|[._:])`, so it only matches the literal strings `_at` or `X:_at` — never a key whose
// real suffix is `..._installed_at` / `..._boot_at`. Those keys are still classified machine on other
// grounds (their declarations in DECLARATIONS, or `last_`/`scan`/`boot` alternatives), so the quirk
// costs nothing today; fixing it would need its own review because it changes runtime scope for any
// undeclared `*_at` key.
const MACHINE_FACT_RE = /(^|[._:])(path|dir|root|roots|port|url|base_url|host|tls|ca_?cert|pem|cursor|lap|scan|harvest|backfill|migrat|marker|last_|boot|session|active_|pinned_|tab_|pane|width|scrollback|device|this_device|ollama|mlx|lmstudio|local)|_at$/i;

// Credential words (the v1 FORBIDDEN set). A match is 'secret': never pool, never shown.
const SECRET_RE = /api_key|token|secret|credential|auth_profile/i;

// Prefix families: keys that are per-session / per-URL / per-cursor and therefore always machine, no
// per-key declaration needed.
const FAMILIES = Object.freeze([
  { prefix: 'ctm.setting.approval_auto_paused:', scope: 'machine', why: 'per-session flag' },
  { prefix: 'ctm.setting.github_account_session:', scope: 'machine', why: 'per-session selector' },
  { prefix: 'ctm.setting.sync.peer_pin.', scope: 'machine', why: 'peer pin per URL' },
  { prefix: 'memda.kv.model_facts_sync:', scope: 'machine', why: 'sync cursor' },
  { prefix: 'memda.kv.model_gateway_sync:', scope: 'machine', why: 'sync cursor' },
]);

// One line per key. `why` is the scoping reason, copied in the same voice. Keys the lint
// found that census missed are appended at the end of each block with a "lint-added" why (the
// header: "written by hand; the lint adds any it finds").
const DECLARATIONS = Object.freeze({
  // ── ctm.setting.* — pool: owner policy / owner preference (v1 registry or newly travelling) ──
  'ctm.setting.prompt_intent_classifier_enabled': { scope: 'pool', why: 'owner policy; already in the v1 registry' },
  'ctm.setting.auto_approval_verifier_enabled': { scope: 'pool', why: 'owner policy; already in the v1 registry' },
  'ctm.setting.auto_approval_verifier_timeout_ms': { scope: 'pool', why: 'owner policy; already in the v1 registry' },
  'ctm.setting.approval_blocklist_enabled': { scope: 'pool', why: 'owner policy; already in the v1 registry' },
  'ctm.setting.approval_blocklist_config': { scope: 'pool', why: 'owner policy; already in the v1 registry' },
  'ctm.setting.staffing_defaults': { scope: 'pool', why: 'owner policy; already in the v1 registry' },
  'ctm.setting.program_lane_suggestion': { scope: 'pool', why: 'owner policy; already in the v1 registry' },
  'ctm.setting.default_context_type': { scope: 'pool', why: 'owner preference; newly travelling' },
  'ctm.setting.editor_theme': { scope: 'pool', why: 'owner preference; newly travelling' },
  'ctm.setting.auto_version': { scope: 'pool', why: 'owner preference; newly travelling' },
  'ctm.setting.backup_retention_days': { scope: 'pool', why: 'v1 registry (written via a constant, db/parts/08-migrate-to-2.js:448)' },
  // The per-machine permission-decline register. Owner
  // policy for the whole pool of Macs ("not on this Mac"), written by the hub (lib/owner-asks-decide-deps.js)
  // and read back per machine; it travels as the v1 register `ctm.permissions.declined` and must NOT also
  // ride the generic settings sync (`isLocalIntentSettingKey` fences it via `isPoolSettingKey`).
  'ctm.setting.permissions.declined': { scope: 'pool', why: 'owner policy; the store behind the per-machine decline register (lib/owner-asks-decide-deps.js:61)' },

  // ── ctm.setting.* — machine: harvested scans, paths, cursors, markers, trust-bearing ──
  'ctm.setting.mcp_tool_annotations': { scope: 'machine', why: 'harvested scan/cache' },
  'ctm.setting.perm_scan_cache': { scope: 'machine', why: 'harvested scan/cache' },
  'ctm.setting.last_active_project': { scope: 'machine', why: 'paths' },
  'ctm.setting.backup_dir': { scope: 'machine', why: 'paths' },
  'ctm.setting.db_path': { scope: 'machine', why: 'paths' },
  'ctm.setting.images_dir': { scope: 'machine', why: 'paths' },
  'ctm.setting.machines.sshAgentSocket': { scope: 'machine', why: 'paths' },
  'ctm.setting.conversation_discovery_lap': { scope: 'machine', why: 'cursors' },
  'ctm.setting.prompt_harvest_incremental_cursor': { scope: 'machine', why: 'cursors' },
  'ctm.setting.prompt_lifecycle_refresh_cursor': { scope: 'machine', why: 'cursors' },
  'ctm.setting.conversation_import_last_scan_at': { scope: 'machine', why: 'cursors' },
  'ctm.setting.agent_title_backfill_v1': { scope: 'machine', why: 'markers' },
  'ctm.setting.ctm_last_boot_at': { scope: 'machine', why: 'markers' },
  'ctm.setting.conversation_model_backfill_done': { scope: 'machine', why: 'markers' },
  'ctm.setting.session_conversations.retired': { scope: 'machine', why: 'markers' },
  'ctm.setting.session_conversations.retirement.status': { scope: 'machine', why: 'markers' },
  // node-local state written
  // through the settings store. These are the two families the node-local fence covers
  // (lib/notify-prefs-pool.js). Declaring them here is what makes `scopeOf` reject them in
  // discovery: requiring lib/notify-prefs-pool.js from lib/pool-config-registry.js would open the
  // require cycle registry ← notify-prefs-pool (reported; see the registry's header).
  'ctm.setting.brand_window': { scope: 'machine', why: 'node-local brand-window control record (lib/brand-window-control.js:94); machine-only, never pool' },
  'ctm.setting.population_pool_capabilities': { scope: 'machine', why: 'node-local effective pool-capability set (lib/population-history.js; constant declared in lib/sync-transcript-file.js, read by server/parts/47-refresh-session.js)' },
  'ctm.setting.conversation_summary_backfill.v1.status': { scope: 'machine', why: 'node-local backfill run status (lib/conversation-summary-backfill.js:31)' },
  'ctm.setting.conversation_summary_backfill.v1.attempt': { scope: 'machine', why: 'node-local backfill retry counter (lib/conversation-summary-backfill.js:34)' },
  // Owner settings that must stay pool: discovered by the lint's setSetting() enumeration
  // (source 4) and classified here rather than exempted.
  'ctm.setting.claude_lead_default_model': { scope: 'pool', why: 'owner preference; default model a new Claude lead starts on (lib/lead-default-model.js:17)' },
  'ctm.setting.usage_limit.account_label.': { scope: 'pool', why: 'owner preference; per-account display label prefix (lib/usage-limit/service.js:36)' },
  'ctm.setting.auto_approval_verifier_command': { scope: 'machine', why: 'class (b), executable or trust-bearing; never pool' },
  'ctm.setting.auto_approval_verifier_args': { scope: 'machine', why: 'class (b), executable or trust-bearing; never pool' },
  'ctm.setting.ctm_status_hooks': { scope: 'machine', why: 'class (b), executable or trust-bearing; never pool' },
  'ctm.setting.trusted_repo_roots': { scope: 'machine', why: 'class (b), executable or trust-bearing; never pool' },
  'ctm.setting.repo_trust_enforce': { scope: 'machine', why: 'class (b), executable or trust-bearing; never pool' },

  // ── ctm.ui.* — pool: owner display/behaviour preference (12) ──
  'ctm.ui.theme_mode': { scope: 'pool', why: 'owner display/behaviour preference (12)' },
  'ctm.ui.notify_prefs': { scope: 'pool', why: 'owner display/behaviour preference (12)' },
  'ctm.ui.resume_summary_default': { scope: 'pool', why: 'owner display/behaviour preference (12)' },
  'ctm.ui.live_status_prompt_dismissed': { scope: 'pool', why: 'owner display/behaviour preference (12)' },
  'ctm.ui.show_titles': { scope: 'pool', why: 'owner display/behaviour preference (12)' },
  'ctm.ui.show_internal': { scope: 'pool', why: 'owner display/behaviour preference (12)' },
  'ctm.ui.hide_tool_msgs': { scope: 'pool', why: 'owner display/behaviour preference (12)' },
  'ctm.ui.pe_editor_zoom': { scope: 'pool', why: 'owner display/behaviour preference (12)' },
  'ctm.ui.pe_editor_font': { scope: 'pool', why: 'owner display/behaviour preference (12)' },
  'ctm.ui.agent_web_running_send_mode': { scope: 'pool', why: 'owner display/behaviour preference (12)' },
  'ctm.ui.repo_trust_card_answered': { scope: 'pool', why: 'owner display/behaviour preference (12)' },
  'ctm.ui.prompt_shown': { scope: 'pool', why: 'owner display/behaviour preference (12)' },
  // lint-added (census missed the standalone prompt-editor page's own zoom/font prefs,
  // public/prompts.html:3691/3707, written as raw PUT /api/settings bodies).
  'ctm.ui.editor_zoom': { scope: 'pool', why: 'owner display/behaviour preference (lint-added; public/prompts.html:3691)' },
  'ctm.ui.editor_font': { scope: 'pool', why: 'owner display/behaviour preference (lint-added; public/prompts.html:3707)' },

  // ── ctm.ui.* — machine: session ids, layout, device identity, paths, diagnostics (20) ──
  'ctm.ui.active_session': { scope: 'machine', why: 'session ids, layout, device identity, paths, diagnostics (20)' },
  'ctm.ui.tab_order': { scope: 'machine', why: 'session ids, layout, device identity, paths, diagnostics (20)' },
  'ctm.ui.pinned_sessions': { scope: 'machine', why: 'session ids, layout, device identity, paths, diagnostics (20)' },
  'ctm.ui.remote_tab_owners': { scope: 'machine', why: 'session ids, layout, device identity, paths, diagnostics (20)' },
  'ctm.ui.session_scrollback_rows': { scope: 'machine', why: 'session ids, layout, device identity, paths, diagnostics (20)' },
  'ctm.ui.reviewing_session': { scope: 'machine', why: 'session ids, layout, device identity, paths, diagnostics (20)' },
  'ctm.ui.focused_pane': { scope: 'machine', why: 'session ids, layout, device identity, paths, diagnostics (20)' },
  'ctm.ui.active_prompt': { scope: 'machine', why: 'session ids, layout, device identity, paths, diagnostics (20)' },
  'ctm.ui.active_pin_order': { scope: 'machine', why: 'session ids, layout, device identity, paths, diagnostics (20)' },
  'ctm.ui.active_nav': { scope: 'machine', why: 'session ids, layout, device identity, paths, diagnostics (20)' },
  'ctm.ui.active_list_visible_limit': { scope: 'machine', why: 'session ids, layout, device identity, paths, diagnostics (20)' },
  'ctm.ui.active_list_expanded': { scope: 'machine', why: 'session ids, layout, device identity, paths, diagnostics (20)' },
  'ctm.ui.sidebar_width': { scope: 'machine', why: 'session ids, layout, device identity, paths, diagnostics (20)' },
  'ctm.ui.setup_device_label': { scope: 'machine', why: 'session ids, layout, device identity, paths, diagnostics (20)' },
  'ctm.ui.setup_device_scopes': { scope: 'machine', why: 'session ids, layout, device identity, paths, diagnostics (20)' },
  'ctm.ui.this_device': { scope: 'machine', why: 'session ids, layout, device identity, paths, diagnostics (20)' },
  'ctm.ui.setup_expanded_provider': { scope: 'machine', why: 'session ids, layout, device identity, paths, diagnostics (20)' },
  'ctm.ui.review_sources': { scope: 'machine', why: 'session ids, layout, device identity, paths, diagnostics (20)' },
  'ctm.ui.api_state_divergence': { scope: 'machine', why: 'session ids, layout, device identity, paths, diagnostics (20)' },
  'ctm.ui.split_layout': { scope: 'machine', why: 'session ids, layout, device identity, paths, diagnostics (20)' },

  // ── ctm.ui.* — machine: lint-added (census missed these savePref writers) ──
  'ctm.ui.active_sort': { scope: 'machine', why: 'lint-added: session-list sort state (public/index.html savePref writer)' },
  'ctm.ui.active_project_collapsed_keys': { scope: 'machine', why: 'lint-added: session-list collapse state (public/index.html savePref writer)' },
  'ctm.ui.active_computer_filter': { scope: 'machine', why: 'lint-added: session-list filter state (public/index.html savePref writer)' },
  'ctm.ui.worker_expanded_parents': { scope: 'machine', why: 'lint-added: session-list expansion state (public/index.html savePref writer)' },
  'ctm.ui.project_filter': { scope: 'machine', why: 'lint-added: session-list filter state (public/index.html savePref writer)' },
  'ctm.ui.agent_filter': { scope: 'machine', why: 'lint-added: session-list filter state (public/index.html savePref writer)' },
  'ctm.ui.session_sort': { scope: 'machine', why: 'lint-added: session-list sort state (public/index.html savePref writer)' },
  'ctm.ui.pane_id_counter': { scope: 'machine', why: 'lint-added: split-pane id counter (public/index.html savePref writer)' },
  'ctm.ui.queue_panel_width': { scope: 'machine', why: 'lint-added: layout width (public/index.html savePref writer)' },
  'ctm.ui.mcp_profile_by_project': { scope: 'machine', why: 'lint-added: per-project profile map (public/index.html savePref writer)' },
  'ctm.ui.cr_comments_width': { scope: 'machine', why: 'lint-added: review-rail layout width (public/js/review-comments-rail.js savePref writer)' },
  'ctm.ui.cr_tree_width': { scope: 'machine', why: 'lint-added: review-tree layout width (public/js/reviews.js savePref writer)' },
  'ctm.ui.group_expanded': { scope: 'machine', why: 'lint-added: session-tree expansion state (public/js/core/active-session-tree-ui.js savePref writer)' },
  'ctm.ui.program_expanded': { scope: 'machine', why: 'lint-added: session-tree expansion state (public/js/core/active-session-tree-ui-parts.js savePref writer)' },
  'ctm.ui.pinned_projects': { scope: 'machine', why: 'lint-added: pinned project list (public/js/reviews.js savePref writer)' },

  // ── memda.kv.* — pool: owner model/routing/UI choice ──
  'memda.kv.memda_model': { scope: 'pool', why: 'owner model/routing/UI choice' },
  'memda.kv.memda_provider': { scope: 'pool', why: 'owner model/routing/UI choice' },
  'memda.kv.model_routing_policy_mode': { scope: 'pool', why: 'owner model/routing/UI choice' },
  'memda.kv.memda_conversation_collapse': { scope: 'pool', why: 'owner model/routing/UI choice' },

  // ── memda.kv.* — machine: install facts, health, cursors (+ the two cursor FAMILIES above) ──
  'memda.kv.installed_version': { scope: 'machine', why: 'install facts, health, cursors' },
  'memda.kv.first_installed_at': { scope: 'machine', why: 'install facts, health, cursors' },
  'memda.kv.last_upgrade_at': { scope: 'machine', why: 'install facts, health, cursors' },
  'memda.kv.model_routing_policy_last_refresh_at': { scope: 'machine', why: 'install facts, health, cursors' },
  'memda.kv.provider_health_status': { scope: 'machine', why: 'install facts, health, cursors' },
  'memda.kv.service_alerts': { scope: 'machine', why: 'install facts, health, cursors' },

  // ── memda.kv.* — machine: lint-added (census missed these kv writer/reader literals) ──
  'memda.kv.memda_model_': { scope: 'machine', why: 'lint-added: per-provider model override `memda_model_<provider>` (packages/agent/brain/models.js:468)' },
  'memda.kv.memda_owner_name': { scope: 'machine', why: 'lint-added: owner display name (packages/agent/http/setup-api.js:143)' },
  'memda.kv.model_routing_policy_cli_tail': { scope: 'machine', why: 'lint-added: routing policy state (packages/agent/brain/models.js:1932)' },
  'memda.kv.model_routing_policy_finalization_fallback': { scope: 'machine', why: 'lint-added: routing policy state (packages/agent/brain/models.js:1933)' },
  'memda.kv.skill_snapshot_responsive': { scope: 'machine', why: 'lint-added: skill-snapshot flag (packages/agent/skills/skill-snapshot.js:48)' },
  'memda.kv.import:': { scope: 'machine', why: 'lint-added: per-session import record, `import:<sessionId>` (packages/agent/tools/session-sharing.js:156)' },
  'memda.kv.share:': { scope: 'machine', why: 'lint-added: per-session share record, `share:<sessionId>` (packages/agent/tools/session-sharing.js:91)' },

  // ── table-backed v1 registry rows (declared pool so criterion (f) holds) ──
  'memda.model_default.chat': { scope: 'pool', why: 'v1 registry role default (packages/agent/http/model-task-default-route.js:95)' },
  'memda.model_default.coding': { scope: 'pool', why: 'v1 registry role default (packages/agent/http/model-task-default-route.js:95)' },
  'memda.model_default.background': { scope: 'pool', why: 'v1 registry role default (packages/agent/http/model-task-default-route.js:95)' },
  'memda.model_default.judge': { scope: 'pool', why: 'v1 registry role default (packages/agent/http/model-task-default-route.js:95)' },
  'memda.delegate_default.claude': { scope: 'pool', why: 'v1 registry per-lead-agent default (packages/agent/http/model-delegate-pref-admin.js:6)' },
  'memda.delegate_default.codex': { scope: 'pool', why: 'v1 registry per-lead-agent default (packages/agent/http/model-delegate-pref-admin.js:6)' },
  'memda.delegate_default.opencode': { scope: 'pool', why: 'v1 registry per-lead-agent default (packages/agent/http/model-delegate-pref-admin.js:6)' },
  'memda.delegate_default.dsh': { scope: 'pool', why: 'v1 registry per-lead-agent default (packages/agent/http/model-delegate-pref-admin.js:6)' },
  // ── credential SHARE switches ──
  // The two switch keys are v1 registers (`adapter: poolShareSwitch`); declared pool so the v1-registry
  // criterion (f) holds and no switch silently travels as an unrecorded key.
  'pool.share.google': { scope: 'pool', why: 'credential share switch' },
  'pool.share.ai_keys': { scope: 'pool', why: 'credential share switch' },
  // ── the pool's EXPECTED plugin set ──
  // ONE owner-written register (`adapter: poolPluginsExpected`), whose store is a CTM setting. Both
  // spellings travel, so both are declared pool: the setting the adapter reads/writes
  // (packages/ctm/lib/pool-config-adapters.js, written by lib/api/plugin-parity.js:238) and the
  // registry key the capture loop publishes (packages/ctm/lib/pool-config-registry.js:92).
  'ctm.setting.pool_plugins_expected': { scope: 'pool', why: 'owner policy; the store behind the expected-plugin-set register (lib/api/plugin-parity.js:238)' },
  'pool.plugins.expected': { scope: 'pool', why: 'owner policy; the expected-plugin-set register key (lib/pool-config-registry.js:92)' },
  // ── the additive `api.harness` backend SELECTIONS ──
  // ONE owner-written register (`adapter: harnessBackendSelections`) whose store is the CTM setting
  // `harness_backend_selections`, the same owner-policy shape as `pool.plugins.expected` above.
  'pool.harness.backend_selections': { scope: 'pool', why: 'owner policy; the harness backend-selections register key (lib/pool-config-registry.js:117)' },
});

// Literals that LOOK like `ui_*` keys but are values of other fields, not keys. The lint reads
// this instead of declaring them.
const NOT_KEYS = Object.freeze([
  // packages/ctm/lib/usage-limit/resumer.js:83,101,246 — the `skip` reason string of a
  // plan-step result (`return { steps: [], skip: 'ui_unknown' }`); it is a value, never a settings key.
  'ctm.ui.unknown',
  // packages/ctm/lib/api/worktrees.js:370 and lib/update-telemetry.js:17,97 — the telemetry
  // EVENT name `ui_action`; a value in an event list, never a settings key.
  'ctm.ui.action',
]);

const FAMILY_PREFIXES = FAMILIES.map((family) => family.prefix);

// class (b) — the executable / trust-bearing settings — is NOT copied here: its one source of
// truth is `packages/ctm/lib/settings-key-policy.js` ADMIN_SETTING_KEYS, and tools/config-scope-lint.js
// cross-checks this file against it (check (d)). Copying the list would be a second copy to drift, and
// requiring it would break this module's purity.

/**
 * The scoped name of a raw key in one family. `family` ∈ {'ctm.setting','ctm.ui','memda.kv'}.
 * 'ctm.ui' strips the raw `ui_` prefix ('ui_theme_mode' → 'ctm.ui.theme_mode'); the others append.
 */
function scopedName(family, rawKey) {
  const raw = String(rawKey == null ? '' : rawKey);
  if (family === 'ctm.setting') return `ctm.setting.${raw}`;
  if (family === 'ctm.ui') return `ctm.ui.${raw.replace(/^ui_/, '')}`;
  if (family === 'memda.kv') return `memda.kv.${raw}`;
  throw new Error(`config-scope: unknown family ${family}`);
}

/** The declared scope for `name`, or undefined when it has none. */
function declaredScope(name) {
  const entry = Object.prototype.hasOwnProperty.call(DECLARATIONS, name) ? DECLARATIONS[name] : null;
  return entry ? entry.scope : undefined;
}

/** True iff `name` is declared, or sits under one of the FAMILIES prefixes. */
function isDeclared(name) {
  if (Object.prototype.hasOwnProperty.call(DECLARATIONS, name)) return true;
  return FAMILY_PREFIXES.some((prefix) => String(name).startsWith(prefix));
}

/** declared → family → SECRET_RE ⇒ 'secret' → MACHINE_FACT_RE ⇒ 'machine' → 'pool'. */
function scopeOf(name) {
  const key = String(name == null ? '' : name);
  const declared = declaredScope(key);
  if (declared) return declared;
  const family = FAMILIES.find((f) => key.startsWith(f.prefix));
  if (family) return family.scope;
  if (SECRET_RE.test(key)) return 'secret';
  if (MACHINE_FACT_RE.test(key)) return 'machine';
  return 'pool';
}

module.exports = {
  DECLARATIONS,
  FAMILIES,
  NOT_KEYS,
  MACHINE_FACT_RE,
  SECRET_RE,
  scopedName,
  scopeOf,
  isDeclared,
};
