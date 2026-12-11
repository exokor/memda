// public/js/pool-config-shared.js
//
// ONE copy of every DOM-free pool-config presenter the desktop Defaults page and the phone More page
// both need. It is a classic script (no module system, no bundler) and it is loaded by BOTH pages:
//
//   desktop  public/index.html   — right after js/machine-pool-shared.js
//   phone    public/m/index.html — right after js/machine-pool-shared.js
//
// Why a shared file and not two copies: the phone is a second renderer of the same pool config
// (phone = desktop parity), so the pool value, the per-machine state, the failure code and
// the two actions must be the same bytes on both. Anything that touches the DOM, the network or a
// clock stays in the surface that owns it; this file is pure — every interpolated string goes
// through the caller's own escaper.
//
// The API this reads (same origin as the page):
//   GET /api/pool/config -> 200 { instanceId, isHub, registers: Register[], members?: MemberView[] }
//   Register   = { key, value, rev, origin_instance_id, override, override_value, status,
//                  status_code, status_detail, updated_at }   status ∈ served|pending|unservable|override
//   MemberView = { instanceId, displayName, reachable, readAt, registers, roleServing }  (hub only)
//
// Nothing here reads localStorage, sessionStorage or a cookie, calls fetch, or reads a clock.

// ── The pool registry order ─────────────────────────────────────────────────────────
// The embedded mirror of lib/pool-config-registry.js POOL_KEYS' order: the four role defaults, then
// the four delegate defaults, then the CTM settings, then the two credential share switches
// then the pool's expected plugin set (plugin-parity), then the per-machine permission
// declines.
// It is embedded (not required) so this file stays a dependency-free classic script;
// tests/pool-config-shared.test.js asserts it equals the registry's own key order, so it can never
// silently drift.
var POOL_CONFIG_ORDER = [
  'memda.model_default.chat',
  'memda.model_default.coding',
  'memda.model_default.background',
  'memda.model_default.judge',
  'memda.delegate_default.claude',
  'memda.delegate_default.codex',
  'memda.delegate_default.opencode',
  'memda.delegate_default.dsh',
  'ctm.program_lane_suggestion',
  'ctm.staffing_defaults',
  'ctm.approval_blocklist_enabled',
  'ctm.approval_blocklist_config',
  'ctm.prompt_intent_classifier_enabled',
  'ctm.auto_approval_verifier_enabled',
  'ctm.auto_approval_verifier_timeout_ms',
  'ctm.backup_retention_days',
  'ctm.ui_theme_mode',
  'ctm.ui_notify_prefs',
  'pool.share.google',
  'pool.share.ai_keys',
  'pool.plugins.expected',
  'ctm.permissions.declined',
];

var POOL_CONFIG_MODEL_LABELS = { chat: 'Chat', coding: 'Coding', background: 'Background', judge: 'Judge' };
var POOL_CONFIG_DELEGATE_LABELS = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode', dsh: 'DeepSeek Harness' };

// 's replacement notice, as lib/pool-config.js writes it: `seeded: replaced <json>`.
var POOL_CONFIG_SEEDED_PREFIX = 'seeded: replaced ';
// The danger colour already uses for a fallback-served role (models-defaults.js).
var POOL_CONFIG_DANGER = '#f7768e';
var POOL_CONFIG_DIM = 'var(--fg-dim,#565f89)';
// poolConfigValueDisplay's cap for a value it can only render as JSON (the brief's 60 chars).
var POOL_CONFIG_JSON_MAX = 60;
// a collapsed group draws at most this many `label: value` items, then "+N more".
var POOL_CONFIG_SUMMARY_MAX = 3;
// How long a box that is not reachable
// may stay silent before it stops counting as a current problem. Defined ONCE here (a classic-script
// global on both pages; machines-view-model.js reads the global, falling back to the same 24 h under Node).
// A laptop asleep overnight is under 24 h, so a real outage still shows the next morning.
var MACHINE_STALE_AFTER_MS = 24 * 60 * 60 * 1000;
var POOL_MACHINE_STALE_AFTER_MS = MACHINE_STALE_AFTER_MS;

// ── the Machines-page "Shared configuration" groups
// ─────────────────────────────────────────────────────────────────────────────────────────────
// the owner sees GROUPS, never one row per key — so every config key collapses into exactly
// one of four groups. The membership rule is verbatim; the ORDER is the order the section draws.
var POOL_CONFIG_GROUP_LABELS = {
  model: 'AI model choices',
  approvals: 'Approvals & programs',
  appearance: 'Appearance & notifications',
  other: 'Other shared settings',
};
var POOL_CONFIG_GROUP_ORDER = ['model', 'approvals', 'appearance', 'other'];

// model_default/delegate_default → model; approval_/auto_approval_/prompt_intent_/program_/
// staffing_ → approvals; ui_/editor_theme → appearance; everything else → other.
function poolConfigGroupOf(key) {
  var k = String(key == null ? '' : key);
  if (k.indexOf('memda.model_default.') === 0 || k.indexOf('memda.delegate_default.') === 0) return 'model';
  if (k.indexOf('ctm.approval_') === 0 || k.indexOf('ctm.auto_approval_') === 0
    || k.indexOf('ctm.prompt_intent_') === 0 || k.indexOf('ctm.program_') === 0
    || k.indexOf('ctm.staffing_') === 0) return 'approvals';
  if (k.indexOf('ctm.ui_') === 0 || k === 'ctm.editor_theme') return 'appearance';
  return 'other';
}

function poolConfigGroupLabel(groupId) {
  return POOL_CONFIG_GROUP_LABELS[groupId] || POOL_CONFIG_GROUP_LABELS.other;
}

// the credential SHARE switches (`pool.share.google` / `pool.share.ai_keys`, and their
// `ctm.pool.share.*` register-file alias) are not settings rows — the credential groups already draw
// ONE switch per group (poolCredentialGroupHtml), so rendering them again under "Other shared
// settings" showed the owner a raw internal key with a `true`/`false` value. Dropped here, at the one
// place rows are built, so every renderer (groups, per-key rows, phone) agrees.
function poolConfigIsSwitchKey(key) {
  var k = String(key == null ? '' : key);
  return k.indexOf('pool.share.') === 0 || k.indexOf('ctm.pool.share.') === 0;
}

// ── the credential groups ─────────────────────────────────────────────────
// The honesty wording, verbatim: turning a
// switch off removes the pool copies, but it cannot recall a credential a machine already read.
var POOL_UNSHARE_HONESTY = 'If that machine is lost or untrusted, revoke the Google access at myaccount.google.com/permissions and replace the AI provider keys at each provider.';
// The switch-off confirmation text: the plain consequence, then the sentence verbatim.
var POOL_UNSHARE_CONFIRM = 'Stop sharing? This removes the pool copies from the other machines on their next sweep. '
  + 'It cannot revoke a credential a machine has already read. ' + POOL_UNSHARE_HONESTY;

// Each per-machine chip's state → a human-readable reason. A reason is never empty.
// `no_account` is the honest word for a machine with zero Google accounts of its own —
// never `own account`. `unknown` is the null-count word.
var POOL_CRED_STATE_TEXT = {
  using_shared: 'using shared',
  own_account: 'own account',
  own: 'own account',
  no_account: 'no account',
  unknown: 'unknown',
};

// a refusal CODE is never printed raw (v1, "named codes only"). Every code
// lib/pool-credentials.js can put on a credential machine row maps here to plain English: the sweep's
// own refusals (machine_unreachable / forward_unavailable / forward_failed / push_failed / invalid_json
// / member_too_old / waiting_for_holder / http_<status>), the local-row refusals (origin_unknown /
// decrypt_failed / apply_refused:<code>) and the own-count word (unknown). Anything not named — an
// unknown code, or a raw error string — reads the one honest fallback, POOL_CRED_CODE_FALLBACK.
var POOL_CRED_CODE_TEXT = {
  machine_unreachable: "can't reach it",
  forward_unavailable: "can't reach it",
  forward_failed: "can't reach it",
  push_failed: "couldn't send it",
  invalid_json: "couldn't read the reply",
  origin_unknown: 'unknown source',
  decrypt_failed: "couldn't unlock it",
  member_too_old: 'app is too old',
  waiting_for_holder: 'waiting for the machine that has it',
  unknown: 'not available',
};
var POOL_CRED_CODE_FALLBACK = 'not available';

/** The human-readable text for a credential refusal code — NEVER a raw snake_case code. A named code its
 *  phrase, an `http_<status>` "can't reach it", an `apply_refused:<code>` the inner phrase or
 *  "couldn't apply it", and anything else (an unknown code, or a raw error message) the safe fallback. */
function poolCredentialCodeText(code) {
  var c = String(code == null ? '' : code).trim();
  if (!c) return POOL_CRED_CODE_FALLBACK;
  if (Object.prototype.hasOwnProperty.call(POOL_CRED_CODE_TEXT, c)) return POOL_CRED_CODE_TEXT[c];
  if (c.indexOf('http_') === 0) return "can't reach it";
  if (c.indexOf('apply_refused:') === 0) {
    var inner = c.slice('apply_refused:'.length);
    return Object.prototype.hasOwnProperty.call(POOL_CRED_CODE_TEXT, inner) ? POOL_CRED_CODE_TEXT[inner] : "couldn't apply it";
  }
  return POOL_CRED_CODE_FALLBACK;
}

// The five machine-local sign-in surfaces, in the order lib/pool-credential-adapters.js
// collects them, and the words the owner sees.
var POOL_MACHINE_ONLY_LABELS = {
  claude_cli: 'Claude CLI',
  codex: 'Codex',
  github: 'GitHub',
  slack: 'Slack',
  imessage: 'iMessage',
};
var POOL_MACHINE_ONLY_ORDER = ['claude_cli', 'codex', 'github', 'slack', 'imessage'];

// ── key → group / label ─────────────────────────────────────────────────────────────────────────
function poolConfigGroup(key) {
  var k = String(key == null ? '' : key);
  if (k.indexOf('memda.model_default.') === 0) return 'model';
  if (k.indexOf('memda.delegate_default.') === 0) return 'delegate';
  return 'other';
}

// The owner reads words, never a raw key. Every key in the registry gets the
// wording the Settings / Defaults UI already uses for it, where one exists (the Approvals panel's
// "AI intent backstop" toast, the "🛡 Blocklist" tab, the "Program lanes" card, the notification
// popover's "Notification sounds" / "Notifications" rows); a key the map does not know is humanised
// from the key itself by `poolConfigHumaniseKey`. Model / delegate keys keep their existing short
// role names ("Chat", "Claude") via POOL_CONFIG_MODEL_LABELS / POOL_CONFIG_DELEGATE_LABELS.
var POOL_CONFIG_KEY_LABELS = {
  'ctm.program_lane_suggestion': 'Program lanes',
  'ctm.staffing_defaults': 'Staffing defaults',
  'ctm.approval_blocklist_enabled': 'Blocklist',
  'ctm.approval_blocklist_config': 'Blocklist rules',
  'ctm.prompt_intent_classifier_enabled': 'AI intent backstop',
  'ctm.auto_approval_verifier_enabled': 'Verifier',
  'ctm.auto_approval_verifier_timeout_ms': 'Verifier timeout',
  'ctm.backup_retention_days': 'Backup retention',
  'memda.kv.memda_model': 'Memda chat model',
  'memda.kv.memda_provider': 'Memda chat provider',
  'ctm.ui_theme_mode': 'Theme',
  'ctm.ui_notify_prefs': 'Notifications',
  'ctm.editor_theme': 'Editor theme',
  'pool.share.google': 'Google accounts sharing',
  'pool.share.ai_keys': 'AI key sharing',
};

// A discovered key (an app added it after this file was written) still reads as words: drop the
// family prefix, turn its separators into spaces, and sentence-case it.
function poolConfigHumaniseKey(key) {
  var k = String(key == null ? '' : key);
  ['memda.model_default.', 'memda.delegate_default.', 'ctm.', 'pool.'].forEach(function (prefix) {
    if (k.indexOf(prefix) === 0) k = k.slice(prefix.length);
  });
  k = k.replace(/[._-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!k) return 'Setting';
  return k.charAt(0).toUpperCase() + k.slice(1);
}

// The owner-facing name of a config key. Never the raw dashed key.
function poolConfigLabel(key) {
  var k = String(key == null ? '' : key);
  if (Object.prototype.hasOwnProperty.call(POOL_CONFIG_KEY_LABELS, k)) return POOL_CONFIG_KEY_LABELS[k];
  if (k.indexOf('memda.model_default.') === 0) {
    var role = k.slice('memda.model_default.'.length);
    return POOL_CONFIG_MODEL_LABELS[role] || poolConfigHumaniseKey(role);
  }
  if (k.indexOf('memda.delegate_default.') === 0) {
    var agent = k.slice('memda.delegate_default.'.length);
    return POOL_CONFIG_DELEGATE_LABELS[agent] || poolConfigHumaniseKey(agent);
  }
  return poolConfigHumaniseKey(k);
}

// ── one plain name + one-line help per drawable key ──────────────────────────────────
// The owner reads words, never a raw key: POOL_CONFIG_KEY_INFO maps a register key (or a prefix
// family, its entry ending in '.') to { label, help } in plain owner English. `poolConfigRows` draws a
// row ONLY when it finds an entry here AND the entry is not `{ hidden: true }`, so an undescribed key
// can never reach the page as "Queue draft <uuid>" — a bug we hit. `{ hidden: true }`
// marks an internal first-run flag the owner cannot meaningfully change (its value is a one-shot
// marker, not a preference); such a row is dropped exactly like an undescribed one. The completeness
// test pins every POOL_KEYS key and every pool-declared key in packages/shared/config-scope.js DECLARATIONS to
// either a described entry or an explicit `{ hidden: true }`, so nothing is silently hidden.
var POOL_CONFIG_KEY_INFO = {
  // the four role defaults + four delegate defaults ("and every POOL_KEYS key")
  'memda.model_default.chat': { label: 'Chat', help: 'Model a new chat session starts on.' },
  'memda.model_default.coding': { label: 'Coding', help: 'Model a new coding session starts on.' },
  'memda.model_default.background': { label: 'Background', help: 'Model background tasks run on.' },
  'memda.model_default.judge': { label: 'Judge', help: 'Model used to judge answers.' },
  'memda.delegate_default.claude': { label: 'Claude', help: 'Default model for Claude delegate sessions.' },
  'memda.delegate_default.codex': { label: 'Codex', help: 'Default model for Codex delegate sessions.' },
  'memda.delegate_default.opencode': { label: 'OpenCode', help: 'Default model for OpenCode delegate sessions.' },
  'memda.delegate_default.dsh': { label: 'DeepSeek Harness', help: 'Default model for DeepSeek Harness delegate sessions.' },
  // the CTM settings.
  'ctm.program_lane_suggestion': { label: 'Program lanes', help: 'The number of lanes a new program suggests starting with.' },
  'ctm.staffing_defaults': { label: 'Staffing defaults', help: 'The model each program session starts on, per role.' },
  'ctm.approval_blocklist_enabled': { label: 'Blocklist', help: 'Block the commands you have listed.' },
  'ctm.approval_blocklist_config': { label: 'Blocklist rules', help: 'The commands and patterns blocked on every machine.' },
  'ctm.prompt_intent_classifier_enabled': { label: 'AI intent backstop', help: 'Let AI check a prompt before it is sent.' },
  'ctm.auto_approval_verifier_enabled': { label: 'Verifier', help: 'Run a second check before auto-approving.' },
  'ctm.auto_approval_verifier_timeout_ms': { label: 'Verifier timeout', help: 'How long the verifier may take, in milliseconds.' },
  'ctm.backup_retention_days': { label: 'Backup retention', help: 'How many days of database backups each machine keeps.' },
  'ctm.default_context_type': { label: 'Default prompt type', help: 'The type a new prompt starts as, such as coding or writing.' },
  'ctm.editor_theme': { label: 'Editor theme', help: 'Colour theme for the prompt editor.' },
  'ctm.auto_version': { label: 'Auto version', help: 'Save a new version automatically as you edit a prompt.' },
  'ctm.claude_lead_default_model': { label: 'Default model for Claude leads', help: 'Model a new Claude lead session starts on.' },
  // ctm.ui.* owner display/behaviour preferences (packages/shared/config-scope.js pool declarations)
  'ctm.ui_theme_mode': { label: 'Theme', help: 'Light or dark look for every machine.' },
  'ctm.ui_notify_prefs': { label: 'Notifications', help: 'Which notifications every machine shows.' },
  'ctm.ui_resume_summary_default': { label: 'Resume summary', help: 'Show a summary when a session resumes.' },
  'ctm.ui_live_status_prompt_dismissed': { label: 'Live-status setup reminders', help: 'Agents whose setup reminder you dismissed; hidden on every machine.' },
  'ctm.ui_show_titles': { label: 'Show titles', help: 'Show session titles in the list.' },
  'ctm.ui_show_internal': { label: 'Show internal', help: "Include CTM's own internal sessions in analysis and insights." },
  'ctm.ui_hide_tool_msgs': { label: 'Hide tool messages', help: 'Hide tool messages from the timeline.' },
  'ctm.ui_pe_editor_zoom': { label: 'Prompt editor zoom', help: 'Zoom level for the prompt editor.' },
  'ctm.ui_pe_editor_font': { label: 'Prompt editor font', help: 'Font for the prompt editor.' },
  'ctm.ui_agent_web_running_send_mode': { label: 'Running-send mode', help: 'What a message you send while an agent is running does — queue it, or steer the agent.' },
  // Internal first-run markers the owner cannot meaningfully change (a one-shot answer/telemetry flag,
  // not a preference): dropped from the page exactly like an undescribed key.
  'ctm.ui_repo_trust_card_answered': { hidden: true },
  'ctm.ui_prompt_shown': { hidden: true },
  'ctm.ui_editor_zoom': { label: 'Editor zoom', help: 'Zoom level for the prompt editor page.' },
  'ctm.ui_editor_font': { label: 'Editor font', help: 'Font for the prompt editor page.' },
  // memda.kv.* owner model/routing/UI choices (packages/shared/config-scope.js pool declarations)
  'memda.kv.memda_model': { label: 'Memda chat model', help: 'Model Memda chat replies use.' },
  'memda.kv.memda_provider': { label: 'Memda chat provider', help: 'Provider Memda chat replies use.' },
  'memda.kv.model_routing_policy_mode': { label: 'Routing policy mode', help: 'How Memda picks a model for each task.' },
  'memda.kv.memda_conversation_collapse': { label: 'Conversation collapse', help: 'Whether long conversations start collapsed.' },
  // the two credential share switches (the credential groups own their ONE switch; "every POOL_KEYS key")
  'pool.share.google': { label: 'Google accounts sharing', help: 'Share your Google accounts across machines.' },
  'pool.share.ai_keys': { label: 'AI key sharing', help: 'Share your AI provider keys across machines.' },
  // the pool's expected plugin set (plugin-parity): ONE register holding the whole set
  // owner-written through PUT /api/pool/plugins/expected. Both spellings the schema declares travel
  // (packages/shared/config-scope.js DECLARATIONS), so both are described here.
  'pool.plugins.expected': { label: 'Expected plugins', help: 'The plugins every machine in the pool should run.' },
  'ctm.pool_plugins_expected': { label: 'Expected plugins', help: 'The plugins every machine in the pool should run.' },
  // The per-machine permission declines: ONE register holds
  // every machine's decline map, keyed by machine id, written by the hub when the owner declines from the
  // card ("Don't ask again") — the Machines card's own quiet line, never an ask.
  'ctm.permissions.declined': { label: 'Declined permissions', help: 'Permissions you declined; each machine stops asking about them.' },
  // prefix families: the ref/uuid after the prefix is never shown.
  'ctm.usage_limit.account_label.': { label: 'Account name', help: 'Names you gave your AI accounts.' },
};

// The prefix entries of POOL_CONFIG_KEY_INFO, longest first, so the most specific family wins.
var POOL_CONFIG_KEY_INFO_PREFIXES = Object.keys(POOL_CONFIG_KEY_INFO)
  .filter(function (key) { return key.charAt(key.length - 1) === '.'; })
  .sort(function (a, b) { return b.length - a.length; });

/** The {label, help} for a register key (exact, or its prefix family), or null when none is described. */
function poolConfigKeyInfo(key) {
  var k = String(key == null ? '' : key);
  if (!k) return null;
  if (Object.prototype.hasOwnProperty.call(POOL_CONFIG_KEY_INFO, k)) return POOL_CONFIG_KEY_INFO[k];
  for (var i = 0; i < POOL_CONFIG_KEY_INFO_PREFIXES.length; i += 1) {
    if (k.indexOf(POOL_CONFIG_KEY_INFO_PREFIXES[i]) === 0) return POOL_CONFIG_KEY_INFO[POOL_CONFIG_KEY_INFO_PREFIXES[i]];
  }
  return null;
}

// ── Pacific time, never epoch ms ───────────────────────────────────────────────────────────
var POOL_CONFIG_PT_ZONE = 'America/Los_Angeles';

/** "Nov 26, 3:38 AM PT" — pinned to Pacific, never the browser's zone and never UTC. Pure
 *  a finite epoch-ms in, a fixed string out ('' when the input is not a finite number). */
function poolConfigPacificTime(epochMs) {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs)) return '';
  var parts;
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: POOL_CONFIG_PT_ZONE, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
    }).formatToParts(new Date(epochMs));
  } catch (error) {
    // HANDLE: an engine without Intl/formatToParts renders an empty time rather than throwing.
    return '';
  }
  function pick(type) {
    for (var i = 0; i < parts.length; i += 1) if (parts[i].type === type) return parts[i].value;
    return '';
  }
  var month = pick('month'); var day = pick('day'); var hour = pick('hour');
  var minute = pick('minute'); var dayPeriod = pick('dayPeriod');
  if (!month || !day || !hour || !minute) return '';
  return month + ' ' + day + ', ' + hour + ':' + minute + ' ' + dayPeriod + ' PT';
}

/** True for an epoch-ms-shaped number (a 13-digit ms value); such a value is a time, never a raw number. */
function poolConfigIsEpochMs(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1e12 && value < 1e14;
}

// ── value display ────────────────────────────────────────────────────────────────────────
// Compact JSON, truncated to POOL_CONFIG_JSON_MAX chars. A plain string renders as itself (a quoted
// JSON scalar would only add noise); an unserializable value falls back to its String() form.
function poolConfigCompactJson(value) {
  var text;
  if (typeof value === 'string') {
    text = value;
  } else {
    try { text = JSON.stringify(value); } catch (e) { text = String(value); }
  }
  if (text == null) text = '';
  return text.length > POOL_CONFIG_JSON_MAX ? text.slice(0, POOL_CONFIG_JSON_MAX) : text;
}

/**
 * Short text for a pool/delegate/ctm value:
 *   memda.model_default.*    the route's modelRegistryId, or 'unset' for a null value;
 *   memda.delegate_default.* the model/route field the value carries;
 *   anything else            compact JSON, truncated to 60 chars.
 */
function poolConfigValueDisplay(key, value) {
  if (value === null || value === undefined) return 'unset';
  var k = String(key == null ? '' : key);
  if (k.indexOf('memda.model_default.') === 0) {
    var model = value && value.modelRegistryId;
    return model ? String(model) : 'unset';
  }
  if (k.indexOf('memda.delegate_default.') === 0) {
    var v = value || {};
    var field = v.model || v.route_id || v.display || v.identity_id;
    return field ? String(field) : 'unset';
  }
  return poolConfigCompactJson(value);
}

// A nested value's one-word summary: a boolean is "on"/"off", a nested
// object or array is "set" (non-empty) or "none" (empty) — never raw JSON and NEVER a field/item count
// (the fallback printed "em 2 fields · set_by 4 items · tl 2 fiel"). An epoch-ms
// number is its Pacific time, never the raw 13-digit value.
function poolConfigScalarSummary(value) {
  if (value === null || value === undefined) return 'default';
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (typeof value === 'number') return poolConfigIsEpochMs(value) ? poolConfigPacificTime(value) : String(value);
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.length ? 'set' : 'none';
  if (typeof value === 'object') return Object.keys(value).length ? 'set' : 'none';
  return String(value);
}

// a summary too long for its row is cut at a WORD boundary and ends in an ellipsis — never
// mid-word (an earlier bug ended "... · set_by 4 items · tl 2 fiel"). The result is never longer than
// `max`; a single unbroken token is hard-cut rather than left over-long.
function poolConfigTruncateWords(text, max) {
  var s = String(text == null ? '' : text);
  var limit = (typeof max === 'number' && Number.isFinite(max)) ? Math.max(1, Math.trunc(max)) : POOL_CONFIG_JSON_MAX;
  if (s.length <= limit) return s;
  var head = s.slice(0, limit - 1);                 // leave room for the ellipsis
  var cut = head.lastIndexOf(' ');
  if (cut <= 0) cut = head.length;                  // a long unbroken token: hard-cut, still ends in …
  return head.slice(0, cut).replace(/[\s·]+$/, '') + '…';
}

// ctm.staffing_defaults is the one settings row that is not a flat value: lib/program/staffing.js writes
// { v, em:{harness:{model,effort}}, tl:{...}, placement:{prefer_not:}, set_by:[...] }. the owner
// reads the role models in words — "TL claude-opus-5-5 · EM claude-opus-5-5" — never a field count, and
// a row with no role model at all reads "default".
var POOL_STAFFING_ROLES = [['tl', 'TL'], ['em', 'EM']];
var POOL_STAFFING_HARNESSES = ['claude-code', 'codex-cli'];

function poolStaffingSummary(value) {
  var v = value || {};
  var parts = [];
  POOL_STAFFING_ROLES.forEach(function (pair) {
    var bucket = v[pair[0]];
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) return;
    var models = [];
    function addModel(harness) {
      var entry = bucket[harness];
      var model = entry && typeof entry.model === 'string' ? entry.model.trim() : '';
      if (model && models.indexOf(model) === -1) models.push(model);
    }
    // The two known harnesses first (deterministic order), then any harness this file does not know, so
    // a row a newer CTM wrote still has its models named rather than hidden.
    POOL_STAFFING_HARNESSES.forEach(addModel);
    Object.keys(bucket).forEach(function (harness) {
      if (POOL_STAFFING_HARNESSES.indexOf(harness) === -1) addModel(harness);
    });
    if (models.length) parts.push(pair[1] + ' ' + models.join(' / '));
  });
  return parts.length ? parts.join(' · ') : 'default';
}

/**
 * The owner-facing value text for a config row: a role default is its model id, a
 * delegate default the field it carries, a boolean "on"/"off", a switch group its sub-switches in
 * words, and any other object a short "k v · k v" summary — never the raw `{"sounds":true,…}` dump.
 * `poolConfigValueDisplay` stays the terse display the Defaults panel has always used; this is the
 * Machines section's own summary.
 */
function poolConfigValueSummary(key, value) {
  if (value === null || value === undefined) return 'default';
  var k = String(key == null ? '' : key);
  if (k.indexOf('memda.model_default.') === 0) {
    var model = value && value.modelRegistryId;
    return model ? String(model) : 'default';
  }
  if (k.indexOf('memda.delegate_default.') === 0) {
    var v = value || {};
    var field = v.model || v.route_id || v.display || v.identity_id;
    return field ? String(field) : 'default';
  }
  if (k === 'ctm.ui_notify_prefs' && value && typeof value === 'object') {
    return 'sounds ' + (value.sounds ? 'on' : 'off') + ', notifications ' + (value.notifications ? 'on' : 'off');
  }
  if (k === 'ctm.ui_live_status_prompt_dismissed') {
    var dismissed = Array.isArray(value) ? value.length : 0;
    return 'dismissed for ' + dismissed + ' agents';
  }
  if (k === 'ctm.staffing_defaults' && value && typeof value === 'object' && !Array.isArray(value)) {
    return poolStaffingSummary(value);
  }
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (typeof value === 'number') return poolConfigIsEpochMs(value) ? poolConfigPacificTime(value) : String(value);
  if (typeof value === 'string') {
    // A setting whose value is itself a JSON *string* (a store that JSON-encoded an object but whose
    // reader handed back the raw text) must not reach the owner as `{"a":1}`. Parse it and summarise
    // the decoded value; a plain string that merely starts with a brace/bracket is not JSON, so it is
    // shown as itself.
    var trimmed = value.trim();
    if (trimmed.charAt(0) === '{' || trimmed.charAt(0) === '[') {
      var decoded = null;
      try { decoded = JSON.parse(trimmed); } catch (e) { decoded = null; /* expected: a plain string beginning with a brace/bracket is not JSON — show it verbatim */ }
      if (decoded && typeof decoded === 'object') return poolConfigValueSummary(key, decoded);
    }
    return value;
  }
  if (Array.isArray(value)) return value.length ? 'set' : 'none';
  if (typeof value === 'object') {
    var text = Object.keys(value).sort().map(function (name) {
      return name + ' ' + poolConfigScalarSummary(value[name]);
    }).join(' · ');
    return poolConfigTruncateWords(text, POOL_CONFIG_JSON_MAX);
  }
  return String(value);
}

// A stable dedup key for a value: object keys sorted (mirrors lib/pool-config-adapters.js normalizeValue).
function poolConfigValueKey(value) {
  function sort(v) {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') {
      var out = {};
      Object.keys(v).sort().forEach(function (name) { out[name] = sort(v[name]); });
      return out;
    }
    return v;
  }
  try { return JSON.stringify(sort(value)); } catch (e) { return String(value); }
}

// ── per-machine state ───────────────────────────────────────────────────────────────────────────
// `served` | `override` | `unservable` | `pending` | `unknown`. A register with override=1 is the
// machine's own value (it wins); otherwise the register's own status is the verdict.
function poolConfigRegisterState(register) {
  if (!register) return 'unknown';
  if (Number(register.override) === 1) return 'override';
  switch (String(register.status || '')) {
    case 'served': return 'served';
    case 'pending': return 'pending';
    case 'unservable': return 'unservable';
    case 'override': return 'override';
    default: return 'unknown';
  }
}

// One machine's owner-facing name, shared by the config chips and the credential chips so the two
// can never disagree. THIS machine (`self`, or the id `selfInstanceId`) reads "This machine"; another
// machine reads its Machines-page name through the ONE label ladder
// (public/js/core/machine-owner-label.js) — never its instance id. The credential chip below
// reuses this, so a raw instance id where every other row read "This machine" cannot return.
function poolMachineName(machine, selfInstanceId) {
  var m = machine || {};
  var id = m.instanceId == null ? '' : String(m.instanceId);
  var self = m.self === true || (selfInstanceId != null && id !== '' && id === String(selfInstanceId));
  if (self) return 'This machine';
  var lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null;
  if (lib) return lib.nameOf(m, lib.UNNAMED);
  var display = m.displayName == null ? '' : String(m.displayName).trim();
  return display || 'Machine'; // no helper loaded: a name, never an id
}

function poolConfigMachineRow(key, register, base) {
  var reg = register || null;
  var override = !!(reg && Number(reg.override) === 1);
  var overrideValue = reg ? (reg.override_value === undefined ? null : reg.override_value) : null;
  var effective = override ? overrideValue : (reg ? reg.value : null);
  // when the hub last heard from this machine — `readAt` on a MemberView, falling back to
  // `lastSeenAt`; 0/absent means the hub has never seen it.
  var readAt = Number((base && (base.readAt != null ? base.readAt : base.lastSeenAt)) || 0);
  return {
    instanceId: base.instanceId == null ? null : base.instanceId,
    name: poolMachineName(base),
    self: !!base.self,
    reachable: base.reachable !== false,
    readAt: readAt,
    state: base.reachable === false ? 'unknown' : poolConfigRegisterState(reg),
    display: reg ? poolConfigValueSummary(key, effective) : '',
    code: reg && reg.status_code ? String(reg.status_code) : '',
    detail: reg && reg.status_detail ? String(reg.status_detail) : '',
    override: override,
    overrideValue: overrideValue,
    overrideDisplay: override ? poolConfigValueSummary(key, overrideValue) : '',
  };
}

function poolConfigSelfRow(key, register, snapshot) {
  return poolConfigMachineRow(key, register, {
    instanceId: snapshot && snapshot.instanceId,
    displayName: '',
    self: true,
    reachable: true,
    readAt: 0,
  });
}

function poolConfigMemberRow(key, member) {
  var regs = member && Array.isArray(member.registers) ? member.registers : [];
  var register = null;
  for (var i = 0; i < regs.length; i += 1) {
    if (regs[i] && regs[i].key === key) { register = regs[i]; break; }
  }
  return poolConfigMachineRow(key, register, {
    instanceId: member && member.instanceId,
    displayName: member && member.displayName,
    self: false,
    reachable: !(member && member.reachable === false),
    readAt: member && member.readAt,
    lastSeenAt: member && member.lastSeenAt,
  });
}

/**
 * One row per key present in `snapshot.registers`, in registry order (role defaults first, then the
 * delegate defaults, then every other key; a key the registry does not name is kept last, in
 * snapshot order). Each row:
 *   { key, label, group:'model'|'delegate'|'other', poolValue, poolDisplay,
 *     machines:[{ instanceId, name, self, reachable, state, display, code, detail, override,
 *                 overrideValue, overrideDisplay }] }
 * The self row comes from snapshot.registers; member rows come from snapshot.members[*].registers.
 * A non-hub snapshot (no `members`) renders only the self row.
 */
function poolConfigRows(snapshot) {
  var snap = snapshot || {};
  var registers = Array.isArray(snap.registers) ? snap.registers : [];
  var members = Array.isArray(snap.members) ? snap.members : [];
  var byKey = {};
  var present = [];
  var infoByKey = {};
  registers.forEach(function (reg) {
    if (!reg || typeof reg.key !== 'string' || byKey[reg.key]) return;
    if (poolConfigIsSwitchKey(reg.key)) return; // the switch rows are the credential groups' own control
    // a row is drawn ONLY with a plain name + one-line help. An undescribed key (an internal
    // marker, a queue draft, an unknown family) is dropped here, before any renderer sees it; a key
    // whose entry is explicitly `{ hidden: true }` (a first-run internal flag the owner cannot
    // meaningfully change) is dropped the same way — same path, not a second exclusion.
    var info = poolConfigKeyInfo(reg.key);
    if (!info || info.hidden) return;
    byKey[reg.key] = reg;
    infoByKey[reg.key] = info;
    present.push(reg.key);
  });
  var rank = {};
  POOL_CONFIG_ORDER.forEach(function (key, index) { rank[key] = index; });
  var ordered = present.slice().sort(function (a, b) {
    var ra = Object.prototype.hasOwnProperty.call(rank, a) ? rank[a] : POOL_CONFIG_ORDER.length + present.indexOf(a);
    var rb = Object.prototype.hasOwnProperty.call(rank, b) ? rank[b] : POOL_CONFIG_ORDER.length + present.indexOf(b);
    return ra - rb;
  });
  return ordered.map(function (key) {
    var reg = byKey[key];
    var poolValue = reg.value === undefined ? null : reg.value;
    return {
      key: key,
      label: infoByKey[key].label,
      help: infoByKey[key].help,
      group: poolConfigGroup(key),
      poolValue: poolValue,
      poolDisplay: poolConfigValueSummary(key, poolValue),
      machines: [poolConfigSelfRow(key, reg, snap)].concat(
        members.map(function (member) { return poolConfigMemberRow(key, member); }),
      ),
    };
  });
}

/**
 * The distinct values seen for `row.key`, as `[{ value, display }]`: the pool value, every machine's
 * override value, and the value named in a `status_detail` that starts with `seeded: replaced `
 * (the JSON after that prefix; skipped when it does not parse — a truncated dump is not a value).
 * Duplicates (by stable value) collapse to their first sighting.
 */
function poolConfigOverrideChoices(row) {
  var r = row || {};
  var out = [];
  var seen = {};
  function add(value, display) {
    if (value === undefined) return;
    var id = poolConfigValueKey(value);
    if (seen[id]) return;
    seen[id] = true;
    out.push({ value: value, display: display });
  }
  add(r.poolValue === undefined ? null : r.poolValue, r.poolDisplay);
  (Array.isArray(r.machines) ? r.machines : []).forEach(function (machine) {
    if (machine && machine.override) add(machine.overrideValue, machine.overrideDisplay);
  });
  (Array.isArray(r.machines) ? r.machines : []).forEach(function (machine) {
    var raw = machine && machine.detail ? String(machine.detail) : '';
    if (raw.indexOf(POOL_CONFIG_SEEDED_PREFIX) !== 0) return;
    var parsed;
    try { parsed = JSON.parse(raw.slice(POOL_CONFIG_SEEDED_PREFIX.length)); } catch (e) { return; }
    if (parsed === undefined) return;
    add(parsed, poolConfigValueSummary(r.key, parsed));
  });
  return out;
}

// ── HTML ────────────────────────────────────────────────────────────────────────────────────────
// The section's markup: per key a header line "<label>: <poolDisplay> (pool)", then one line per
// machine naming its state, then its action(s). EVERY interpolated value goes through `opts.escape`.
function poolConfigDefaultEscape(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
    return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
  });
}

function poolConfigStateLine(machine, esc) {
  var state = machine.state;
  if (state === 'override') return 'override: ' + esc(machine.overrideDisplay);
  if (state === 'unservable') return 'unservable: ' + esc(machine.code) + ' — ' + esc(machine.detail);
  if (state === 'pending') return 'pending';
  if (state === 'unknown') return machine.reachable ? 'unknown' : 'unknown (unreachable)';
  return 'served';
}

function poolConfigChoicesHtml(row, machine, esc) {
  var choices = poolConfigOverrideChoices(row);
  return '<span class="pool-config-choices" hidden>'
    + '<select data-pool-choices aria-label="Choose a value for this machine">'
    + choices.map(function (choice) {
      return '<option value="' + esc(poolConfigValueKey(choice.value)) + '">' + esc(choice.display) + '</option>';
    }).join('')
    + '</select>'
    + '<button type="button" class="pool-config-apply" data-pool-action="apply"'
    + ' data-pool-key="' + esc(row.key) + '" data-pool-instance="' + esc(machine.instanceId) + '">Apply</button>'
    + '</span>';
}

function poolConfigMachineHtml(row, machine, esc) {
  var red = machine.state === 'unservable';
  var action = machine.override
    ? '<button type="button" class="pool-config-action" data-pool-action="clear"'
      + ' data-pool-key="' + esc(row.key) + '" data-pool-instance="' + esc(machine.instanceId) + '">Use pool value</button>'
    : '<button type="button" class="pool-config-action" data-pool-action="set"'
      + ' data-pool-key="' + esc(row.key) + '" data-pool-instance="' + esc(machine.instanceId) + '">Keep a different value on this machine</button>'
      + poolConfigChoicesHtml(row, machine, esc);
  return '<div class="pool-config-machine" data-pool-instance="' + esc(machine.instanceId) + '"'
    + ' style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11px;margin-top:3px;">'
    + '<span class="pool-config-machine-name" style="color:' + POOL_CONFIG_DIM + ';">' + esc(machine.name) + '</span>'
    + '<span class="pool-config-state"' + (red ? ' data-pool-unservable' : '')
    + ' style="color:' + (red ? POOL_CONFIG_DANGER : POOL_CONFIG_DIM) + ';">' + poolConfigStateLine(machine, esc) + '</span>'
    + '<span class="pool-config-error" data-pool-error style="color:' + POOL_CONFIG_DANGER + ';display:none;"></span>'
    + action
    + '</div>';
}

/**
 * The whole section as an HTML string. `opts.escape` is the calling page's own escaper (desktop
 * escHtml, phone esc); a caller that passes none gets a local one, so nothing is ever interpolated
 * raw.
 */
function poolConfigRowsHtml(rows, opts) {
  var esc = opts && typeof opts.escape === 'function' ? opts.escape : poolConfigDefaultEscape;
  var list = Array.isArray(rows) ? rows : [];
  return list.map(function (row) {
    return '<div class="pool-config-key" data-pool-key="' + esc(row.key) + '" data-pool-group="' + esc(row.group) + '">'
      + '<div class="pool-config-pool" style="font-size:12px;font-weight:600;color:var(--fg,#c0caf5);margin-top:6px;">'
      + esc(row.label) + ': ' + esc(row.poolDisplay) + ' (pool)</div>'
      + row.machines.map(function (machine) { return poolConfigMachineHtml(row, machine, esc); }).join('')
      + '</div>';
  }).join('');
}

// ── the Machines-page "Shared configuration" markup ──────────────────────────────────
// A machine's chip text on a config group row: the pool value it runs ("using it"), the value it kept
// ("own value: <x>"), or the refusal ("can't use: <code>").
function poolConfigMachineChip(machine, esc) {
  var name = esc(machine.name);
  if (machine.state === 'override') return name + ' own value: ' + esc(machine.overrideDisplay);
  if (machine.state === 'unservable') return name + " can't use: " + esc(machine.code || 'unknown');
  if (machine.reachable === false) return name + ' offline';
  return name + ' using it';
}

// a machine the hub cannot reach whose last read is 0 (never seen) or older than the 24 h
// window is stale — it is not a current problem, so it leaves the per-group chips and the k/n count.
// `now` is the section module's clock; without it, only a never-seen (readAt 0) machine is stale.
function poolConfigIsStaleMember(machine, now) {
  if (!machine || machine.reachable !== false) return false;
  var readAt = Number(machine.readAt) || 0;
  if (!readAt) return true;                                  // readAt 0 = never seen
  if (!POOL_MACHINE_STALE_AFTER_MS) return false;
  var n = Number(now);
  if (!Number.isFinite(n)) return false;
  return (n - readAt) >= POOL_MACHINE_STALE_AFTER_MS;
}

// Every distinct machine identity across `rows`, in first-seen order, with the group verdict:
// "using" is true when that machine runs the pool value for EVERY key in the group. Stale
// machines are dropped here, so they are in neither the chips nor the count.
function poolConfigGroupMachines(rows, now) {
  var byId = {};
  var order = [];
  rows.forEach(function (row) {
    (row.machines || []).forEach(function (machine) {
      if (poolConfigIsStaleMember(machine, now)) return;
      var id = machine.instanceId == null ? machine.name : machine.instanceId;
      if (!byId[id]) { byId[id] = { id: id, name: machine.name, anyOverride: false, anyUnreachable: false, first: machine }; order.push(id); }
      if (machine.state === 'override') byId[id].anyOverride = true;
      if (machine.reachable === false) byId[id].anyUnreachable = true;
    });
  });
  return order.map(function (id) { return byId[id]; });
}

// The first machine in the group that is not simply "using it", as the collapsed row's one-line
// reason ("a collapsed row shows 'N/M using it' plus the first non-OK reason"), or ''. a
// stale machine is not a current problem, so it is never the reason.
function poolConfigGroupReason(rows, now) {
  for (var i = 0; i < rows.length; i += 1) {
    var machines = rows[i].machines || [];
    for (var j = 0; j < machines.length; j += 1) {
      var m = machines[j];
      if (poolConfigIsStaleMember(m, now)) continue;
      if (m.state === 'unservable') return m.name + " can't use: " + (m.code || 'unknown');
      if (m.reachable === false) return m.name + ' offline';
    }
  }
  return '';
}

// the distinct stale machines across every row, first-seen order, named once for the section-top
// line. Each carries the reason suffix its card would have: "offline" / "offline since <PT>".
function poolConfigStaleMachines(rows, now) {
  var byId = {};
  var order = [];
  (Array.isArray(rows) ? rows : []).forEach(function (row) {
    ((row && row.machines) || []).forEach(function (machine) {
      if (!poolConfigIsStaleMember(machine, now)) return;
      var id = machine.instanceId == null ? machine.name : machine.instanceId;
      if (byId[id]) return;
      byId[id] = machine;
      order.push(id);
    });
  });
  return order.map(function (id) { return byId[id]; });
}

function poolConfigStaleReason(machine, now) {
  var readAt = Number(machine && machine.readAt) || 0;
  // readAt 0 means the HUB has not read this machine — NOT that it never connected (an old box
  // last seen days ago can have readAt 0). Never claim "never connected"; the honest word is "offline".
  if (!readAt) return 'offline';
  var when = poolConfigPacificTime(readAt);
  return when ? 'offline since ' + when : 'offline';
}

// The one dim "Not counted: …" line the section draws at its top, or '' when nothing is
// stale. Each stale machine is named exactly once.
function poolConfigStaleLine(rows, opts) {
  var esc = opts && typeof opts.escape === 'function' ? opts.escape : poolConfigDefaultEscape;
  var now = opts ? opts.now : undefined;
  var stale = poolConfigStaleMachines(rows, now);
  if (!stale.length) return '';
  var parts = stale.map(function (machine) {
    return esc(machine.name) + ' (' + esc(poolConfigStaleReason(machine, now)) + ')';
  });
  return '<div class="pool-config-not-counted">Not counted: ' + parts.join(', ') + '</div>';
}

// One config group's row: the label, a one-line human value summary, "N/M using it", the first non-OK
// reason, then — only when the group is expanded — the per-machine chips and each key's own line.
// The values live in the summary when collapsed and in the per-key lines when
// expanded, never both at once (`.pool-config-group[open] .pool-config-group-summary` is hidden by CSS).
// the collapsed summary draws at most POOL_CONFIG_SUMMARY_MAX items, then "+N more".
function poolConfigGroupHtml(groupId, rows, opts) {
  var esc = opts && typeof opts.escape === 'function' ? opts.escape : poolConfigDefaultEscape;
  var now = opts ? opts.now : undefined;
  var machines = poolConfigGroupMachines(rows, now);
  var using = machines.filter(function (m) { return !m.anyOverride && !m.anyUnreachable; }).length;
  var items = rows.map(function (row) {
    return esc(row.label || poolConfigLabel(row.key)) + ': ' + esc(poolConfigValueSummary(row.key, row.poolValue));
  });
  var shown = items.slice(0, POOL_CONFIG_SUMMARY_MAX);
  var more = items.length - shown.length;
  var summary = shown.join(' · ') + (more > 0 ? ' +' + more + ' more' : '');
  var reason = poolConfigGroupReason(rows, now);
  var open = groupId === 'other' ? '' : ' open';
  return '<details class="pool-config-group" data-pool-group="' + esc(groupId) + '"' + open + '>'
    + '<summary class="pool-config-group-head">'
    + '<span class="pool-config-group-label">' + esc(poolConfigGroupLabel(groupId)) + '</span>'
    + '<span class="pool-config-group-summary">' + summary + '</span>'
    + '<span class="pool-config-group-count">' + using + '/' + machines.length + ' using it</span>'
    + (reason ? '<span class="pool-config-group-reason">' + esc(reason) + '</span>' : '')
    + '</summary>'
    + '<div class="pool-config-group-machines">'
    + machines.map(function (m) { return '<span class="pool-config-chip" data-pool-instance="' + esc(m.id) + '">' + poolConfigMachineChip(m.first, esc) + '</span>'; }).join('')
    + '</div>'
    + rows.map(function (row) { return poolConfigKeyLine(row, esc); }).join('')
    + '</details>';
}

// One key's own line inside an expanded config group (the pool value; per-machine overrides are text),
// with the key's one-line help dimmed beneath. The label/help come from the row when present
// otherwise from the key's own registry entry, so the line stays human even for a bare row.
function poolConfigKeyLine(row, esc) {
  var info = poolConfigKeyInfo(row.key);
  var label = row.label || (info && info.label) || poolConfigLabel(row.key);
  var help = row.help || (info && info.help) || '';
  return '<div class="pool-config-key" data-pool-key="' + esc(row.key) + '">'
    + '<span class="pool-config-pool-name">' + esc(label) + '</span>: '
    + esc(poolConfigValueSummary(row.key, row.poolValue))
    + (help ? '<span class="pool-config-help">' + esc(help) + '</span>' : '')
    + '</div>';
}

// All four groups, in POOL_CONFIG_GROUP_ORDER, skipping an empty group. The section module
// draws the "Not counted:" line above this, from poolConfigStaleLine.
function poolConfigGroupsHtml(rows, opts) {
  var list = Array.isArray(rows) ? rows : [];
  return POOL_CONFIG_GROUP_ORDER.map(function (groupId) {
    var groupRows = list.filter(function (row) { return poolConfigGroupOf(row.key) === groupId; });
    if (!groupRows.length) return '';
    return poolConfigGroupHtml(groupId, groupRows, opts);
  }).join('');
}

// one machine's chip text on a credential group row. A reason is never empty (v1), and a
// refusal code is never raw — `poolCredentialCodeText` turns it into human-readable text.
// `no_account` names the one fix — the peer that holds the account and the Share switch —
// and degrades to the bare word when no machine in the group holds one. `holder` is that peer's
// displayName (or instanceId), computed by the group renderer; it is absent for every other state.
// `selfInstanceId` is this machine's own id (the section passes it): the self chip reads "This machine"
// through the SAME `poolMachineName` the config chips use — never the raw instance id.
function poolCredentialChip(machine, esc, holder, selfInstanceId) {
  var name = esc(poolMachineName(machine, selfInstanceId));
  var state = String((machine && machine.state) || '');
  var code = String((machine && machine.code) || '');
  var holderName = holder == null ? '' : String(holder);
  if (state === 'using_shared') return name + ': using shared';
  if (state === 'own_account' || state === 'own') return name + ': own account';
  if (state === 'no_account') return holderName ? name + ': no account — turn on Share to use ' + esc(holderName) + "'s" : name + ': no account';
  if (state === 'cant_use') return name + ": can't use: " + esc(poolCredentialCodeText(code));
  if (state === 'waiting_for_holder') return name + ': waiting for holder';
  if (state === 'member_too_old') return name + ': member too old';
  return name + (code ? ': ' + esc(poolCredentialCodeText(code)) : ': ' + esc(state || 'unknown'));
}

/**
 * One credential group as an HTML string: its label, ONE share switch (`data-pool-share=<groupId>`),
 * the item names as TEXT (— never a per-item control), and a chip per machine.
 * `opts.staleInstanceIds` (an id→true map, or a predicate over a machine row) drops the stale
 * machines the section already excluded from the config chips, so a box gone quiet shows no chip here
 * either. `opts.selfInstanceId` is this machine's own id, so the self chip reads "This machine".
 * Every state/code the chip prints goes through human-readable text (`poolCredentialChip`).
 */
function poolCredentialGroupHtml(group, opts) {
  var g = group || {};
  var esc = opts && typeof opts.escape === 'function' ? opts.escape : poolConfigDefaultEscape;
  var selfInstanceId = opts && opts.selfInstanceId != null ? opts.selfInstanceId : null;
  var items = (Array.isArray(g.items) ? g.items : []).map(function (item) { return esc((item && item.label) || (item && item.itemKey) || ''); }).filter(Boolean);
  var staleIds = (opts && opts.staleInstanceIds) || null;
  function isStale(machine) {
    if (!staleIds || !machine) return false;
    if (typeof staleIds === 'function') return staleIds(machine) === true;
    var id = machine.instanceId;
    return id != null && staleIds[id] === true;
  }
  var machines = (Array.isArray(g.machines) ? g.machines : []).filter(function (m) { return !isStale(m); });
  var shared = !!g.shared;
  // the first machine in THIS group that holds its own Google account — the peer a
  // `no_account` chip points the owner at ("turn on Share to use <holder>'s").
  var holder = machines.filter(function (m) { return m && m.state === 'own_account'; })[0];
  var holderName = holder ? poolMachineName(holder, selfInstanceId) : '';
  return '<div class="pool-cred-group" data-pool-cred-group="' + esc(g.groupId) + '">'
    + '<div class="pool-cred-head">'
    + '<span class="pool-cred-label">' + esc(g.label || g.groupId) + '</span>'
    + '<label class="pool-cred-share"><input type="checkbox" data-pool-share="' + esc(g.groupId) + '"' + (shared ? ' checked' : '') + '> Share</label>'
    + '</div>'
    + (items.length ? '<div class="pool-cred-items">' + items.join(', ') + '</div>' : '')
    + '<div class="pool-cred-machines">'
    + machines.map(function (m) { return '<span class="pool-cred-chip" data-pool-instance="' + esc(m.instanceId) + '">' + poolCredentialChip(m, esc, holderName, selfInstanceId) + '</span>'; }).join('')
    + '</div>'
    + '</div>';
}

/**
 * The read-only "Signed in on each machine (not shareable)" block. `rows` is the
 * status payload's `machineOnly`: one `{ instanceId, provider, code, detail }` per machine/surface.
 * Each provider prints "N/M" — the machines that report `signed_in` over the machines seen.
 */
function poolMachineOnlyHtml(rows, opts) {
  var esc = opts && typeof opts.escape === 'function' ? opts.escape : poolConfigDefaultEscape;
  var list = (Array.isArray(rows) ? rows : []).filter(function (row) { return row && row.provider; });
  var machines = {};
  var byProvider = {};
  list.forEach(function (row) {
    machines[row.instanceId == null ? '' : row.instanceId] = true;
    var bucket = byProvider[row.provider] || (byProvider[row.provider] = { signedIn: 0, total: 0 });
    bucket.total += 1;
    if (row.code === 'signed_in') bucket.signedIn += 1;
  });
  var total = Object.keys(machines).length;
  var providers = POOL_MACHINE_ONLY_ORDER.filter(function (p) { return byProvider[p]; })
    .concat(Object.keys(byProvider).filter(function (p) { return POOL_MACHINE_ONLY_ORDER.indexOf(p) === -1; }));
  if (!providers.length) return '';   // nothing reported: no empty "Signed in on each machine" shell
  var line = providers.map(function (provider) {
    var bucket = byProvider[provider];
    return '<span class="pool-mo-row" data-mo-provider="' + esc(provider) + '">'
      + esc(POOL_MACHINE_ONLY_LABELS[provider] || provider) + ' ' + bucket.signedIn + '/' + (total || bucket.total) + '</span>';
  }).join(' · ');
  return '<div class="pool-machine-only" data-pool-machine-only>'
    + '<div class="pool-machine-only-title">Signed in on each machine (not shareable)</div>'
    + '<div class="pool-machine-only-rows">' + line + '</div>'
    + '</div>';
}

var PoolConfigShared = {
  POOL_CONFIG_ORDER: POOL_CONFIG_ORDER,
  POOL_CONFIG_SEEDED_PREFIX: POOL_CONFIG_SEEDED_PREFIX,
  POOL_CONFIG_DANGER: POOL_CONFIG_DANGER,
  POOL_CONFIG_JSON_MAX: POOL_CONFIG_JSON_MAX,
  poolConfigGroup: poolConfigGroup,
  poolConfigLabel: poolConfigLabel,
  POOL_CONFIG_KEY_LABELS: POOL_CONFIG_KEY_LABELS,
  poolConfigHumaniseKey: poolConfigHumaniseKey,
  // the described-key map, its lookup, the PT formatter and the summary cap.
  POOL_CONFIG_KEY_INFO: POOL_CONFIG_KEY_INFO,
  poolConfigKeyInfo: poolConfigKeyInfo,
  POOL_CONFIG_SUMMARY_MAX: POOL_CONFIG_SUMMARY_MAX,
  MACHINE_STALE_AFTER_MS: POOL_MACHINE_STALE_AFTER_MS,
  poolConfigPacificTime: poolConfigPacificTime,
  poolConfigValueDisplay: poolConfigValueDisplay,
  poolConfigValueSummary: poolConfigValueSummary,
  poolConfigScalarSummary: poolConfigScalarSummary,
  poolConfigTruncateWords: poolConfigTruncateWords,
  poolStaffingSummary: poolStaffingSummary,
  poolConfigCompactJson: poolConfigCompactJson,
  poolConfigValueKey: poolConfigValueKey,
  poolConfigRegisterState: poolConfigRegisterState,
  poolConfigRows: poolConfigRows,
  poolConfigOverrideChoices: poolConfigOverrideChoices,
  poolConfigRowsHtml: poolConfigRowsHtml,
  // the Machines-page "Shared configuration" presenters.
  POOL_CONFIG_GROUP_LABELS: POOL_CONFIG_GROUP_LABELS,
  POOL_CONFIG_GROUP_ORDER: POOL_CONFIG_GROUP_ORDER,
  POOL_UNSHARE_HONESTY: POOL_UNSHARE_HONESTY,
  POOL_UNSHARE_CONFIRM: POOL_UNSHARE_CONFIRM,
  POOL_MACHINE_ONLY_ORDER: POOL_MACHINE_ONLY_ORDER,
  POOL_MACHINE_ONLY_LABELS: POOL_MACHINE_ONLY_LABELS,
  poolConfigGroupOf: poolConfigGroupOf,
  poolConfigGroupLabel: poolConfigGroupLabel,
  poolConfigIsSwitchKey: poolConfigIsSwitchKey,
  poolConfigMachineChip: poolConfigMachineChip,
  poolMachineName: poolMachineName,
  poolConfigGroupMachines: poolConfigGroupMachines,
  poolConfigGroupReason: poolConfigGroupReason,
  poolConfigIsStaleMember: poolConfigIsStaleMember,
  poolConfigStaleMachines: poolConfigStaleMachines,
  poolConfigStaleLine: poolConfigStaleLine,
  poolConfigGroupHtml: poolConfigGroupHtml,
  poolConfigGroupsHtml: poolConfigGroupsHtml,
  poolCredentialChip: poolCredentialChip,
  POOL_CRED_CODE_TEXT: POOL_CRED_CODE_TEXT,
  poolCredentialCodeText: poolCredentialCodeText,
  poolCredentialGroupHtml: poolCredentialGroupHtml,
  poolMachineOnlyHtml: poolMachineOnlyHtml,
};

if (typeof module === 'object' && module.exports) module.exports = PoolConfigShared;
if (typeof window !== 'undefined') window.PoolConfigShared = PoolConfigShared;
