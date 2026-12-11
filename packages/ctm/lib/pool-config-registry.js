'use strict';

// The
// SCOPE REGISTRY — the ONE list that classifies a config key as `pool`. Everything unlisted is
// `machine`. The registry is PURE: it
// requires nothing, so both the capture loop (lib/pool-config.js), the CTM-settings fence ('s
// isLocalIntentSettingKey) and the lint test (tests/pool-config-registry.test.js) can read it
// without pulling a db handle, a server or a timer into their require graph.
//
// v2: the static
// POOL_KEYS list stays exactly as v1 wrote it (`poolKeys`/`isPoolKey` are unchanged — other code
// depends on the 18 rows). v2 adds a DYNAMIC travel set: `travelSet({discovered})` returns the v1
// rows plus one row per DISCOVERED pool key (CTM `settings` rows and Memda `kv_store` rows whose
// scoped name `scopeOf()` calls 'pool'), bounded by `MAX_DISCOVERED_KEYS`. The last travel set built
// is kept at module level so `isTravellingKey(key)` and `isPoolSettingKey(raw)` (the generic
// settings sync must never also carry a travelling key) can answer without re-running discovery.
//
// The two requires below are both PURE leaves — packages/shared/config-scope.js requires nothing by its own
// contract, and lib/settings-key-policy.js requires nothing (checked: only const/function
// declarations) — so this module keeps its no-db/no-server/no-timer require graph (enforced by a
// lint; the capture loop and the unit tests also read it).
//
// The initial set is EXACTLY 16 keys, in this order — every one has a confirmed HTTP/DB writer
// today. More keys join by adding one line each once their writer is named; the lint
// test is what stops a path/credential/cursor key from ever joining by accident. A 17th,
// `ctm.ui_notify_prefs`, moved the notification pref off the private single-key mechanism onto these
// registers (its writer is public/js/notify-prefs.js:39). The fourth role, `judge`
// (packages/agent/), added an 18th,
// `memda.model_default.judge`, reusing the existing memdaModelDefault adapter (its writer is the same
// PUT /api/models/defaults the other three roles use). The two credential SHARE switches
// (`pool.share.google`, `pool.share.ai_keys`) are 19-20; a 21st, `pool.plugins.expected`, holds the pool's expected plugin set in one register,
// written only by the owner's own route; a 23rd, `pool.harness.backend_selections`, holds the
// additive `api.harness` backend-selection map (`{ [selectorKey]: string }`, owner-written); and a
// 22nd, `ctm.permissions.declined`, records the
// per-machine permission declines the hub keeps for a Mac it
// cannot reach, swept to that Mac by the ordinary register replication.
//
// ENTRY SHAPE: { key, scope:'pool', adapter, arg, policyRef, override? }
//   override   OPTIONAL, and only ever `false` today (`pool.plugins.expected`): the key is
//              OWNER-WRITTEN, so lib/pool-config.js's `setOverride` refuses the generic
//              `PUT /api/pool/config/:key/override` with `override_refused`/`owner_written` BEFORE it
//              reaches the adapter. Absent means the ordinary behaviour (an override is allowed).
//              Replication is unaffected: the owner route writes the CTM setting and the capture loop
//              publishes it like any other register, and a peer's `applyIncoming` is NOT fenced — that
//              is what lets the peer's store hold the expected set for a later reconcile to read.
//   adapter    one of memdaModelDefault | memdaDelegateDefault | ctmSetting | ctmUiSetting, the
//              lib/pool-config-adapters.js verb that reads/applies/clears the underlying store.
//   arg        the adapter's own argument: a role ('chat'|'coding'|'background'|'judge'), a lead agent
//              ('claude'|'codex'|'opencode'|'dsh'), or the RAW CTM settings key WITHOUT the `ctm.`
//              prefix (e.g. `program_lane_suggestion`, `ui_theme_mode`) — the key the settings table
//              actually stores.
//   policyRef  the writer `file:line` the key was inventoried from, so a reviewer can follow
// the entry back to the store it mirrors. Never empty (the lint test enforces it).
//
// in one place: NO entry may name a path, port, base_url, CA PEM, cursor, migration marker
// harvested scan or a session-scoped row (delegate_model_prefs session:*), and no register value may
// carry credential material (values carry ids only). The lint test asserts the predicate directly, so
// a planted `memda.api_key` row fails the suite.

const { scopedName, scopeOf } = require('@memda/shared/config-scope');
const { ADMIN_SETTING_KEYS } = require('./settings-key-policy');

const POOL_KEYS = Object.freeze([
  // 1-4: the four role defaults (packages/agent/http/model-task-default-route.js:95 PUT /api/models/defaults).
  { key: 'memda.model_default.chat', scope: 'pool', adapter: 'memdaModelDefault', arg: 'chat', policyRef: 'packages/agent/http/model-task-default-route.js:95' },
  { key: 'memda.model_default.coding', scope: 'pool', adapter: 'memdaModelDefault', arg: 'coding', policyRef: 'packages/agent/http/model-task-default-route.js:95' },
  { key: 'memda.model_default.background', scope: 'pool', adapter: 'memdaModelDefault', arg: 'background', policyRef: 'packages/agent/http/model-task-default-route.js:95' },
  { key: 'memda.model_default.judge', scope: 'pool', adapter: 'memdaModelDefault', arg: 'judge', policyRef: 'packages/agent/http/model-task-default-route.js:95' },
  // 5-8: the per-lead-agent delegate defaults (packages/agent/http/model-delegate-pref-admin.js:6).
  { key: 'memda.delegate_default.claude', scope: 'pool', adapter: 'memdaDelegateDefault', arg: 'claude', policyRef: 'packages/agent/http/model-delegate-pref-admin.js:6' },
  { key: 'memda.delegate_default.codex', scope: 'pool', adapter: 'memdaDelegateDefault', arg: 'codex', policyRef: 'packages/agent/http/model-delegate-pref-admin.js:6' },
  { key: 'memda.delegate_default.opencode', scope: 'pool', adapter: 'memdaDelegateDefault', arg: 'opencode', policyRef: 'packages/agent/http/model-delegate-pref-admin.js:6' },
  { key: 'memda.delegate_default.dsh', scope: 'pool', adapter: 'memdaDelegateDefault', arg: 'dsh', policyRef: 'packages/agent/http/model-delegate-pref-admin.js:6' },
  // 9-16: CTM settings (raw keys, no `ctm.` prefix).
  { key: 'ctm.program_lane_suggestion', scope: 'pool', adapter: 'ctmSetting', arg: 'program_lane_suggestion', policyRef: 'lib/api/settings-write.js:32' },
  { key: 'ctm.staffing_defaults', scope: 'pool', adapter: 'ctmSetting', arg: 'staffing_defaults', policyRef: 'lib/program/staffing.js:98' },
  { key: 'ctm.approval_blocklist_enabled', scope: 'pool', adapter: 'ctmSetting', arg: 'approval_blocklist_enabled', policyRef: 'api-prompts.js:7490' },
  { key: 'ctm.approval_blocklist_config', scope: 'pool', adapter: 'ctmSetting', arg: 'approval_blocklist_config', policyRef: 'api-prompts.js:7503' },
  { key: 'ctm.prompt_intent_classifier_enabled', scope: 'pool', adapter: 'ctmSetting', arg: 'prompt_intent_classifier_enabled', policyRef: 'public/js/app/approvals-ui/parts/03.js:268' },
  { key: 'ctm.auto_approval_verifier_enabled', scope: 'pool', adapter: 'ctmSetting', arg: 'auto_approval_verifier_enabled', policyRef: 'lib/settings-key-policy.js:96' },
  { key: 'ctm.auto_approval_verifier_timeout_ms', scope: 'pool', adapter: 'ctmSetting', arg: 'auto_approval_verifier_timeout_ms', policyRef: 'lib/settings-key-policy.js:97' },
  { key: 'ctm.backup_retention_days', scope: 'pool', adapter: 'ctmSetting', arg: 'backup_retention_days', policyRef: 'db/parts/08-migrate-to-2.js:439' },
  // 17: the ONE ui_* pool key (public/index.html:31514 `savePrefs`).
  { key: 'ctm.ui_theme_mode', scope: 'pool', adapter: 'ctmUiSetting', arg: 'ui_theme_mode', policyRef: 'public/index.html:31514' },
  // 18: the notification pref. The value is the
  // setting's WHOLE value `{sounds, notifications, rev}` — opaque to the registers; the register's own
  // rev decides the pool winner while the inner `rev` stays for the client's tab logic. This key was
  // replicated by the private lib/notify-prefs-pool.js; moves it onto these generic
  // registers. Its value is validated by the ctmUiSetting apply (lib/pool-config-adapters.js).
  { key: 'ctm.ui_notify_prefs', scope: 'pool', adapter: 'ctmUiSetting', arg: 'ui_notify_prefs', policyRef: 'public/js/notify-prefs.js:39' },
  // 19-20: the two credential SHARE switches. A v1 register: value true|false, default false (option B). Turning one on or off on
  // any machine replicates like any other register; the adapter `poolShareSwitch` reads/writes the
  // switch in the CTM settings store, so lib/pool-config.js's capture loop carries it.
  { key: 'pool.share.google', scope: 'pool', adapter: 'poolShareSwitch', arg: 'pool.share.google', policyRef: 'lib/pool-credentials.js:1' },
  { key: 'pool.share.ai_keys', scope: 'pool', adapter: 'poolShareSwitch', arg: 'pool.share.ai_keys', policyRef: 'lib/pool-credentials.js:1' },
  // 21: the pool's EXPECTED plugin set.
  // ONE register carries the whole set as one value (`lib/plugin-parity/expected.js` validates it)
  // replication is the ordinary HLC register (last writer by rev), so "adopt from box X" is just a
  // write here. Its store is the CTM setting `pool_plugins_expected`. `override: false` marks it
  // OWNER-WRITTEN: the generic override route is refused in lib/pool-config.js before the adapter runs.
  { key: 'pool.plugins.expected', scope: 'pool', adapter: 'poolPluginsExpected', arg: 'pool_plugins_expected', policyRef: 'lib/plugin-parity/expected.js:1', override: false },
  // 22: the per-MACHINE permission declines. ONE register holds every machine's decline map, keyed by machine id
  // (`{ <machineId>: { rows: { <rowId>: { at, needKinds, reason? } } } }`); the hub writes a REMOTE
  // machine's entry when the owner declines from the hub, and the pool sweep carries it to the target
  // members never dial. Each Mac reads its OWN slice back (lib/macos-permissions-service.js) and unions it
  // with its local ledger, so the decline holds after any restart with no boot step. Its store is the CTM
  // setting `permissions.declined`; the writer is lib/owner-asks-decide-deps.js#recordSyncedDecline.
  { key: 'ctm.permissions.declined', scope: 'pool', adapter: 'ctmSetting', arg: 'permissions.declined', policyRef: 'packages/ctm/lib/owner-asks-decide-deps.js:61' },
  // 23: the additive `api.harness` backend SELECTIONS. ONE register carries the whole map
  // (`{ [selectorKey]: string }`, selectorKey = `<pluginId>.<id>`), so "switch the pool to backend
  // new" is just a write here. The value defaults to `{}` (nothing flips until the owner writes a
  // value); `override: false` marks it OWNER-WRITTEN like `pool.plugins.expected`, so the generic
  // `PUT /api/pool/config/:key/override` is refused in lib/pool-config.js before the adapter runs.
  // Its store is the CTM setting `harness_backend_selections`; on a successful write the adapter
  // applies only the CHANGED keys through `@memda/shared/plugin-host`'s `applyBackendSelections`, and
  // the last result is readable via lib/pool-config-adapters.js#lastBackendSelectionResult.
  { key: 'pool.harness.backend_selections', scope: 'pool', adapter: 'harnessBackendSelections', arg: 'harness_backend_selections', policyRef: 'lib/pool-config-adapters.js:440', override: false },
]);

// The adapter names whose `arg` is a raw CTM settings key — the only entries `isPoolSettingKey`
// answers for (the fence consults it so the generic settings sync never also carries them).
const CTM_SETTING_ADAPTERS = Object.freeze(['ctmSetting', 'ctmUiSetting']);

// v2: discovery is read-only and BOUNDED — at most this many DISCOVERED rows join the
// v1 18 on one pass; past it the extras are skipped and the caller logs `pool_config_discovery_cap`
// once (never a silent truncation).
const MAX_DISCOVERED_KEYS = 200;

// The scoped family a raw CTM settings key belongs to. `ui_*` is the `ctm.ui` family (scopedName
// strips the `ui_`), everything else is `ctm.setting`.
function _ctmFamily(rawKey) {
  return rawKey.startsWith('ui_') ? 'ctm.ui' : 'ctm.setting';
}

// A scoped-name prefix for INTERNAL machine state — Memda brain bookkeeping
// and CTM migration markers. These are machine-local BY NATURE (an install/clone identity, a sync
// clock seed, a subscriber cursor, a grader/label watermark, a crash-loop breaker, an embedding
// selection flag, a schema version, a domain-split completion flag); they are never owner settings and
// must not travel.
//
// WHY HERE AND NOT packages/shared/config-scope.js: config-scope-lint's check (b) calls a DECLARATIONS entry
// whose key no source literal enumerates "stale", and these keys have no getKv()/setKv()/RPC literal
// (they are raw SQL / template keys), so declarations are impossible; and tests/config-scope.test.js
// pins FAMILIES to exactly the five known prefixes with deepEqual, so a family entry is impossible too
// (that test is outside this change's file set). This module is the ONE place the travel set is
// built, so the machine-local decision is applied where the set is formed.
//
// These are the internal-state families the travel set covers: brain identity/sync, the
// conversation subscriber cursor, helper rules, the scheduler crash-loop breaker, embedding
// selection, per-provider model overrides, and CTM's schema/domain-flip markers — none of them
// machine-local config, so they stay out of the travel set.
const INTERNAL_STATE_PREFIXES = Object.freeze([
  'memda.kv.brain_instance_',           // brain identity + clone lineage (packages/agent/brain.js, brain-sync-store.js)
  'memda.kv.brain_sync.',               // sync clock seed / join cursor / membership
  'memda.kv.conversation_subscriber',   // subscriber cursor + epoch
  'memda.kv.helper_rules.',             // grader models, lead burst budget, label/verdict versions
  'memda.kv.scheduler_crashed_mid_run', // scheduler crash-loop breaker
  'memda.kv.embedding:',                // embedding selection state (auto/manual)
  // DECLARATIONS (packages/shared/config-scope.js) calls the per-provider override family
  // `memda.kv.memda_model_` MACHINE, but a declaration is EXACT-match, so `memda_model_<provider>`
  // (packages/agent/brain/models.js:468) resolved to 'pool' at runtime and travelled. The trailing underscore
  // is deliberate: it never swallows the pool-declared `memda.kv.memda_model` / `memda.kv.memda_provider`.
  'memda.kv.memda_model_',              // per-provider model override + registry id
  'ctm.setting.schema_version',         // CTM db schema version marker (db/parts/05-migrate-to.js)
  'ctm.setting.domain_routing_flip:',   // domain-split completion flag (lib/domain-split-boot-assertion.js)
  // The per-session and
  // per-record families below stay internal (never travel to the Machines panel). Spelled as the
  // SCOPED name; the register spelling (`ctm.<raw>`) is matched too, by mapping through scopedNameOfRegisterKey.
  'ctm.setting.queue_draft_',           // per-session queue draft (api-prompts.js `'queue_draft_' + sessionId`)
  'ctm.setting.memda_draft_',           // per-session unsent composer text (api-prompts.js memdaDraftSettingKey)
  'ctm.setting.codex_mcp_launch_failures_', // per-machine MCP launch health (lib/codex-launch-health/parts/01-parse-toml.js)
  'ctm.setting.usage_limit.owner_question.', // per-episode owner-question receipts (lib/program/usage-limit-owner.js)
  'ctm.ui.active_prompt',               // desktop active-prompt pointer (public/index.html savePref('active_prompt'))
]);

/**
 * The SCOPED name for a register key, so one predicate answers for both spellings.
 *   'ctm.ui_x'   → 'ctm.ui.x'    (the ui_ family strips the raw `ui_`)
 *   'ctm.x'      → 'ctm.setting.x'
 *   'memda.kv.x' → 'memda.kv.x'  (unchanged)
 *   anything else (e.g. 'pool.share.google') is returned unchanged.
 */
function scopedNameOfRegisterKey(registerKey) {
  const key = String(registerKey == null ? '' : registerKey);
  if (key.startsWith('ctm.')) {
    const raw = key.slice('ctm.'.length);
    return scopedName(_ctmFamily(raw), raw);
  }
  return key;
}

/**
 * True iff `name` is internal machine state that must never enter the travel set. Answers
 * for the SCOPED spelling (`ctm.setting.<raw>`, `ctm.ui.<x>`, `memda.kv.<raw>`) AND, via
 * scopedNameOfRegisterKey, the REGISTER spelling (`ctm.<raw>`, `ctm.ui_<x>`) — the fix.
 * An already-scoped name is matched as-is (never re-scoped), so `ctm.setting.my_schema_version` stays
 * false while `ctm.schema_version` is true.
 */
function isInternalStateKey(name) {
  const key = String(name == null ? '' : name);
  if (INTERNAL_STATE_PREFIXES.some((prefix) => key.startsWith(prefix))) return true;
  // A register spelling is `ctm.<raw>` where `<raw>` is NOT already the scoped form.
  if (key.startsWith('ctm.') && !key.startsWith('ctm.setting.') && !key.startsWith('ctm.ui.')) {
    const scoped = scopedNameOfRegisterKey(key);
    return INTERNAL_STATE_PREFIXES.some((prefix) => scoped.startsWith(prefix));
  }
  return false;
}

/**
 * True iff a REGISTER key is servable — a static POOL_KEYS member, or a discovered
 * key that `_discoveredRow` would accept today (not internal machine state, not a class-(b) admin key
 * and its scoped name resolves to 'pool'). The serve filter and the sweep filter share it
 * so a row an older build captured before its key was classified is never served and never re-pushed.
 */
function isServableRegisterKey(registerKey) {
  const key = String(registerKey == null ? '' : registerKey);
  if (isPoolKey(key)) return true;
  if (isInternalStateKey(key)) return false;
  if (key.startsWith('ctm.')) {
    const raw = key.slice('ctm.'.length);
    const family = _ctmFamily(raw);
    return _discoveredRow(family, raw) !== null;
  }
  if (key.startsWith('memda.kv.')) return _discoveredRow('memda.kv', key.slice('memda.kv.'.length)) !== null;
  return false;
}

// v2: the register row for one discovered raw key, or null when the key never travels
// its scoped name is not pool, it is a
// class-(b) admin key, or it is INTERNAL machine state. The `key`
// spelling is the v1 one (`ctm.<raw>` / `memda.kv.<raw>`) so a v1 row is never renamed; `scopedName`
// is used only for the scopeOf test.
function _discoveredRow(family, rawKey) {
  const raw = String(rawKey == null ? '' : rawKey);
  if (!raw) return null;
  if (family === 'ctm.setting' || family === 'ctm.ui') {
    if (ADMIN_SETTING_KEYS.includes(raw)) return null; // ′: class (b) is always machine
    const name = scopedName(family, raw);
    if (isInternalStateKey(name) || scopeOf(name) !== 'pool') return null;
    return {
      key: `ctm.${raw}`,
      scope: 'pool',
      adapter: raw.startsWith('ui_') ? 'ctmUiSetting' : 'ctmSetting',
      arg: raw,
      policyRef: 'discovered',
    };
  }
  if (family === 'memda.kv') {
    const name = scopedName('memda.kv', raw);
    if (isInternalStateKey(name) || scopeOf(name) !== 'pool') return null;
    return { key: `memda.kv.${raw}`, scope: 'pool', adapter: 'memdaKv', arg: raw, policyRef: 'discovered' };
  }
  return null;
}

// The module-level LAST TRAVEL SET, seeded from the static v1 rows so an answer is
// accurate before any discovery pass has run. Replaced wholesale by travelSet.
let lastTravelKeys = new Set(POOL_KEYS.map((entry) => entry.key));
// The raw CTM settings args of the last travel set (static ∪ discovered) — what isPoolSettingKey
// answers for (the generic settings sync fences exactly these out).
let lastCtmSettingArgs = new Set(
  POOL_KEYS.filter((entry) => CTM_SETTING_ADAPTERS.includes(entry.adapter)).map((entry) => entry.arg)
);

/** The registry rows, in order. Frozen; callers must not mutate. */
function poolKeys() {
  return POOL_KEYS;
}

/** True iff `key` is a registry key (the `memda.*` / `ctm.*` spelling, not a raw settings key). */
function isPoolKey(key) {
  return POOL_KEYS.some((entry) => entry.key === key);
}

/**
 * True iff `settingKey` (a RAW CTM settings key, e.g. `program_lane_suggestion`) is carried by a
 * ctmSetting/ctmUiSetting registry entry — the v1 rows, or a key in the last travel set that
 * discovery found. That is exactly the set fences out of the generic settings sync.
 */
function isPoolSettingKey(settingKey) {
  if (POOL_KEYS.some((entry) => CTM_SETTING_ADAPTERS.includes(entry.adapter) && entry.arg === settingKey)) return true;
  return lastCtmSettingArgs.has(settingKey);
}

/**
 * True iff `key` (a register spelling, `ctm.*` / `memda.kv.*`) is in the module-level LAST TRAVEL
 * SET — the v1 rows plus the discovered rows of the most recent `travelSet()` call.
 */
function isTravellingKey(key) {
  return lastTravelKeys.has(String(key == null ? '' : key));
}

/**
 * The registry entry for `key` resolved from its SPELLING ALONE — a static v1 row, or a
 * `ctm.<raw>` / `memda.kv.<raw>` key whose scoped name scopeOf() calls 'pool' and whose family
 * adapter exists. `null` for anything else (machine fact, secret, class-(b) admin, unknown family).
 *
 * This does NOT consult the last travel set: it is what a peer's register is validated against when
 * this machine has not discovered that key locally. lib/pool-config.js
 * gates the call on this instance actually running discovery, so a v1-shaped instance stays
 * default-deny.
 */
function travellingEntry(key) {
  const name = String(key == null ? '' : key);
  const staticRow = POOL_KEYS.find((entry) => entry.key === name);
  if (staticRow) return staticRow;
  if (name.startsWith('ctm.')) return _discoveredRow(_ctmFamily(name.slice(4)), name.slice(4));
  if (name.startsWith('memda.kv.')) return _discoveredRow('memda.kv', name.slice('memda.kv.'.length));
  return null;
}

/**
 * v2: build the TRAVEL SET — the v1 rows plus one row per discovered raw key
 * (CTM `settings` keys in `discovered.ctmSettings`, Memda `kv_store` keys in `discovered.memdaKv`)
 * that is not already a v1 row. Bounded by MAX_DISCOVERED_KEYS. Records the result as the
 * module-level last travel set (isTravellingKey / isPoolSettingKey read it) and returns
 * `{ rows, capped }`. Pure: no store is touched, the caller lists the keys.
 */
function travelSet({ discovered } = {}) {
  const ctmRaw = discovered && Array.isArray(discovered.ctmSettings) ? discovered.ctmSettings : [];
  const kvRaw = discovered && Array.isArray(discovered.memdaKv) ? discovered.memdaKv : [];
  const seen = new Set(POOL_KEYS.map((entry) => entry.key));
  const discoveredKeys = [];
  let capped = false;
  const add = (row) => {
    if (!row || seen.has(row.key)) return;
    if (discoveredKeys.length >= MAX_DISCOVERED_KEYS) { capped = true; return; }
    seen.add(row.key);
    discoveredKeys.push(row);
  };
  for (const raw of ctmRaw) add(_discoveredRow(_ctmFamily(String(raw == null ? '' : raw)), raw));
  for (const raw of kvRaw) add(_discoveredRow('memda.kv', raw));
  const rows = [...POOL_KEYS, ...discoveredKeys];
  lastTravelKeys = new Set(rows.map((entry) => entry.key));
  lastCtmSettingArgs = new Set(
    rows.filter((entry) => CTM_SETTING_ADAPTERS.includes(entry.adapter)).map((entry) => entry.arg)
  );
  return { rows, capped };
}

module.exports = { poolKeys, isPoolKey, isPoolSettingKey, isTravellingKey, travellingEntry, travelSet, isInternalStateKey, scopedNameOfRegisterKey, isServableRegisterKey, MAX_DISCOVERED_KEYS };
