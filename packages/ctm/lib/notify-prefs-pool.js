'use strict';

// `ui_notify_prefs` = `{sounds, notifications, rev}` is a server-held notification pref: one
// value per CTM server, shared by every tab and browser of that server through the
// `ui-prefs-changed` broadcast. The generic settings sync cannot carry it — its applier writes with no
// revision compare and never re-broadcasts to browsers — so this module FENCES the key out of that
// path here.
//
// The replication itself moved onto the
// generic pool-config registers (lib/pool-config-registry.js's `ctm.ui_notify_prefs` entry, applied by
// lib/pool-config-adapters.js). This module is now ONLY the fence predicate the generic settings sync
// consults; the private single-key reconciler, its peer routes and its validator are gone. The fence
// export name and this file path stay so db/init/01.js and lib/brand-window-control.js are unchanged.

const { SETTING_KEY: REMOTE_TAB_OWNERS_SETTING_KEY } = require('./remote-tab-interests');
// The pool-config registry is PURE (it requires nothing), so consulting it here opens no require
// cycle the dependency lint watches (lib/** + db.js). Its `isPoolSettingKey` is the ONE
// ctmSetting/ctmUiSetting predicate.
const { isPoolSettingKey } = require('./pool-config-registry');

const SETTING_KEY = 'ui_notify_prefs';
// The brand-window control plane's record key. Its OWNER is `lib/brand-window-control.js`
// (`BRAND_WINDOW_SETTING`); it is declared as a literal here ON PURPOSE — requiring that module would
// close a require cycle the lint's cycleScope watches (`lib/**` + `db.js` + `db/**`):
//   notify-prefs-pool -> brand-window-control -> db-owner-client -> db.js -> db/init/01.js -> notify-prefs-pool
// so the literal is repeated rather than imported. Keep the two equal (they cannot drift silently:
// this comment names the owner, and tests pin the fence on the literal).
const BRAND_WINDOW_SETTING_KEY = 'brand_window';

// The node-local conversation-discovery walk positions. Each value is a position in THIS box's own
// filesystem walk of the transcript corpus — `{projectEntry, afterFile}` for the cursor, `{startScanAt,
// startedAtMs, …}` for the lap, and a local scan watermark — so it means nothing on a peer (applying a
// leaf's cursor here would overwrite the primary's own position) and is written once per
// discovery tick (~20 s). They are the top two setting keys by row count, which is why the fence is
// worth a row here at all.
//
// Declared as LITERALS on purpose: importing either writer would drag api-prompts.js's monolith (and
// its DB handle) onto every consumer of this fence — db/init/01.js is on db.js's boot path — so the
// writers keep their own constants and tests/pool-config-registry.test.js pins each literal to its
// writer (the module, or its source text). Owners:
//   conversation_discovery_cursor    api-prompts.js  DISCOVERY_CURSOR_SETTING
//   conversation_discovery_lap       lib/conversation-discovery-lap.js  DISCOVERY_LAP_SETTING
//   conversation_import_last_scan_at api-prompts.js  (the discovery scan watermark)
// The EFFECTIVE pool capability set
// this box last observed (`['transcript_manifest_v1']` once every pool member advertises it, else
// `[]`). It is this box's own read of the fleet (a primary's roster intersection, or the primary's
// `poolCapabilities` as a leaf heard it), so it is node-local diagnostics — never a value a peer
// should receive through the settings sync. The writer is lib/population-history.js
// (`POOL_CAPABILITIES_SETTING`).
const NODE_LOCAL_SETTING_KEYS = Object.freeze([
  'conversation_discovery_cursor',
  'conversation_discovery_lap',
  'conversation_import_last_scan_at',
  'population_pool_capabilities',
]);

// The ONE fence predicate db.js consults — the local-intent keys the generic settings sync must
// never carry. `ui_notify_prefs` joins `ui_remote_tab_owners` so the
// fence has exactly one definition and db.js keeps its line count (lint/file-size-freeze.json).
// `brand_window` is the third: the brand-window control plane's record key must stay
// node-local before the window is ever wired, so it too is fenced out of the sync outbox here.
// Every CTM-settings pool key (lib/pool-config-registry.js, e.g. `program_lane_suggestion`,
// `ui_theme_mode`, and `ui_notify_prefs` itself) is fenced too, so the generic sync
// never also carries them.
// The node-local walk cursors above join the fence too, on BOTH the live path (this
// predicate, read by db/init/01.js) and the bootstrap seed (lib/storage/population-history-seed.js).
function isLocalIntentSettingKey(key) {
  return key === REMOTE_TAB_OWNERS_SETTING_KEY || key === SETTING_KEY || key === BRAND_WINDOW_SETTING_KEY
    || NODE_LOCAL_SETTING_KEYS.includes(key)
    || isPoolSettingKey(key);
}

module.exports = {
  SETTING_KEY,
  BRAND_WINDOW_SETTING_KEY,
  NODE_LOCAL_SETTING_KEYS,
  isLocalIntentSettingKey,
};
