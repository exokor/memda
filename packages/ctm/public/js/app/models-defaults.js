// public/js/app/models-defaults.js — per-role default models, re-pointed at the one model picker.
// The ONE place a role's default model is set: one row per role (Chat, Coding, Background, Judge) read from
// GET /api/models/roles, each with its model, source, price, 7-day usage and a picker, plus a disclosure
// of the tasks that fold into the role and their overrides.
//   * Every row — the roles and every task override — mounts CtmModelPicker.field with the row's
//     purpose (`role:<role>` / `task:<task>`); no row lists models in a <select> any more.
//   * The field owns its own coding-catalog walk (the paged route with a `purpose` param, on open) and its own
//     paid-route acknowledgement, so this file keeps no option list and no ack markup.
//   * Every role and task is set with PUT /api/models/defaults {taskType, identityId, routeMode}
//     (routeMode 'pinned' + modelRegistryId when a route is pinned) — Chat included.
//   * The stored value comes from the last GET /api/models/roles: `identity_id`/`route_mode` when the
//     row carries them (the model_defaults columns), otherwise the row's own legacy registry id.
//   * Every fetch checks res.ok and reports the failure on the row that was changed (no alert, no toast).
// Plain classic script, same global style as the sibling models-*.js files; not strict mode.

var MODELS_DEFAULTS = { data: null, serving: null, pool: null, error: '', loading: false, host: null, open: {}, fields: [] };

var MODELS_DEFAULTS_ROLE_COPY = {
  chat: { label: 'Chat', hint: 'Interactive Memda chat' },
  coding: { label: 'Coding', hint: 'Coding sessions and the coding agent' },
  background: { label: 'Background', hint: 'Unattended loops, extraction and summaries' },
  judge: { label: 'Judge', hint: 'Grades generated text in evals (voice eval, memory judge). A model different from Background avoids grading its own writing.' },
};

// The
// stored follow relation — role -> the role it copies by default — mirroring Memda's own FOLLOWABLE
// (../agent/brain/model-defaults-follow.js:29). Coding follows Chat; Judge follows Background, so
// the grading tasks stay on the background model until the owner picks a different one. GET
// /api/models/roles does not send this table today, so this constant is the client's copy; if the
// route ever returns `followable` on the payload, that is preferred (see _modelsDefaultsFollowable).
var MODELS_DEFAULTS_FOLLOWABLE = { coding: 'chat', judge: 'background' };

var MODELS_DEFAULTS_SANITIZE = {
  ADD_TAGS: ['details', 'summary'],
  ADD_ATTR: ['style', 'type', 'title', 'open', 'placeholder', 'aria-label', 'hidden', 'value',
    'data-models-defaults-panel',
    'data-role-row', 'data-role-source', 'data-role-price', 'data-role-usage', 'data-role-field', 'data-role-purpose',
    'data-model-field', 'data-role-error', 'data-role-tasks', 'data-task-row', 'data-task-field', 'data-task-stored',
    'data-role-stored', 'data-role-reload', 'data-role-serving', 'data-role-serving-fallback',
    'data-role-serving-overhead', 'data-role-serving-refused',
    'data-pool-section', 'data-pool-other', 'data-pool-key', 'data-pool-group', 'data-pool-instance',
    'data-pool-action', 'data-pool-choices', 'data-pool-error', 'data-pool-unservable'],
};

function _modelsDefaultsFetchJson(path, options) {
  return _modelsDefaultsFetchUrl(typeof _modelsApiUrl === 'function' ? _modelsApiUrl(path) : path, options);
}

// The one request/parse pair, over a URL that is ALREADY final (token and, for a machine-routed
// write, `&machine=` appended by the caller). Kept separate so the pool write — whose URL the shared
// `_modelsApiUrl` contract forbids splicing into — reuses the exact same error shape.
function _modelsDefaultsFetchUrl(url, options) {
  return fetch(url, options || {}).then(function(res) {
    return res.json().catch(function() { /* expected: an empty or non-JSON error body reads as {}; the HTTP status carries the failure */ return {}; }).then(function(data) {
      if (!res.ok || data.error) {
        var err = new Error(String(data.error || ('HTTP ' + res.status)));
        err.status = res.status;
        err.body = data;
        throw err;
      }
      return data;
    });
  });
}

function modelsDefaultsPriceText(price) {
  if (!price || (price.input_per_1m == null && price.output_per_1m == null)) return 'price unknown';
  function usd(v) { return v == null ? '?' : '$' + Number(v).toFixed(2); }
  return usd(price.input_per_1m) + ' in / ' + usd(price.output_per_1m) + ' out per 1M';
}

function modelsDefaultsUsageText(usage) {
  usage = usage || {};
  var requests = Number(usage.requests) || 0;
  var text = requests + ' request' + (requests === 1 ? '' : 's') + ' · $' + (Number(usage.cost_usd) || 0).toFixed(2) + ' (7d)';
  if (Number(usage.unpriced) > 0) text += ' · ' + usage.unpriced + ' unpriced';
  return text;
}

// ---------------------------------------------------------------------------
// The role-serving read:
// "what actually served this role". GET /api/models/role-serving?days=7 returns one row per
// (role, pinSource, provider_type, model_id) with its call count. Under each role we name the top
// routes by calls; the line is red (the file's existing danger token) when a pinSource that is
// neither 'role' nor 'explicit' — the hard-coded fallback — carries at least 1% of the role's calls.
//
// The same line now also names each group's mean input-side tokens per call and its
// dollars, and turns red a second time — the rule is RELATIVE on purpose, naming no model and no
// provider, so it works on any install — when one group of a role averages at least
// MODELS_DEFAULTS_OVERHEAD_MIN_TOKENS tokens/call and at least MODELS_DEFAULTS_OVERHEAD_RATIO times
// the smallest mean of its siblings, or when the role has refused calls in the last 24 h. A row
// without the two new fields (an older server) renders exactly as it did before.
// ---------------------------------------------------------------------------
var MODELS_DEFAULTS_SERVING_LIMIT = 3;
var MODELS_DEFAULTS_SERVING_MIN_SHARE = 0.01;
var MODELS_DEFAULTS_OVERHEAD_MIN_TOKENS = 8000;
var MODELS_DEFAULTS_OVERHEAD_RATIO = 8;
var MODELS_DEFAULTS_DANGER = '#f7768e';
var MODELS_DEFAULTS_DIM = 'var(--fg-dim,#565f89)';

// Every /api/models/role-serving row for one role, most calls first.
function modelsDefaultsServingRows(role) {
  var rows = (MODELS_DEFAULTS.serving && Array.isArray(MODELS_DEFAULTS.serving.roles)) ? MODELS_DEFAULTS.serving.roles : [];
  return rows.filter(function(r) { return r && r.role === role; }).sort(function(a, b) {
    return (Number(b.calls) || 0) - (Number(a.calls) || 0);
  });
}

// True when a fallback pinSource (not 'role'/'explicit') carries >= 1% of the role's calls.
function modelsDefaultsServingIsFallback(rows) {
  var total = 0;
  var fallback = 0;
  rows.forEach(function(r) {
    var calls = Number(r.calls) || 0;
    total += calls;
    if (r.pinSource !== 'role' && r.pinSource !== 'explicit') fallback += calls;
  });
  return total > 0 && (fallback / total) >= MODELS_DEFAULTS_SERVING_MIN_SHARE;
}

// The mean input-side tokens of every row that has a positive, finite mean and at least one call —
// the population the overhead rule compares. A zero-call row is not served traffic, and a non-positive
// mean (a group whose rows carry no input tokens at all — the refused calls, which the route reports
// as null) is not a served mean either: including it would make its own minimum zero and throw the
// relative rule open for every sibling.
function _modelsDefaultsServingAvgs(rows) {
  var avgs = [];
  (Array.isArray(rows) ? rows : []).forEach(function(r) {
    var n = Number(r && r.avg_input_tokens);
    if (r && (Number(r.calls) || 0) > 0 && r.avg_input_tokens != null && Number.isFinite(n) && n > 0) avgs.push(n);
  });
  return avgs;
}

// True when some group of ONE role averages at least the floor and at least
// MODELS_DEFAULTS_OVERHEAD_RATIO times the smallest mean among the role's served groups. Relative
// on purpose (no model, no provider): a lone group never trips it, because its own mean is the
// smallest. A row with no avg_input_tokens (an older server) never trips it.
function modelsDefaultsServingIsOverhead(rows) {
  var avgs = _modelsDefaultsServingAvgs(rows);
  if (!avgs.length) return false;
  var min = Math.min.apply(null, avgs);
  return avgs.some(function(a) {
    return a >= MODELS_DEFAULTS_OVERHEAD_MIN_TOKENS && a >= MODELS_DEFAULTS_OVERHEAD_RATIO * min;
  });
}

// The tooltip for the overhead state: it states both token means (the largest and the smallest).
function _modelsDefaultsOverheadTip(role, rows) {
  var avgs = _modelsDefaultsServingAvgs(rows);
  var max = Math.max.apply(null, avgs);
  var min = Math.min.apply(null, avgs);
  var multiple = min > 0 ? ', about ' + Math.round(max / min) + 'x' : '';
  return 'One group of ' + role + ' averages ' + Math.round(max) + ' tokens/call' + multiple
    + ' the smallest mean (' + Math.round(min) + ' tokens/call).';
}

// The refused_24h count for `role` from the response's top-level `refused` list (0 when absent).
function modelsDefaultsServingRefusedCount(role) {
  var list = (MODELS_DEFAULTS.serving && Array.isArray(MODELS_DEFAULTS.serving.refused)) ? MODELS_DEFAULTS.serving.refused : [];
  var entry = list.find(function(r) { return r && r.role === role; });
  return entry ? (Number(entry.refused_24h) || 0) : 0;
}

// 'Served here (7 d): <model> via <pinSource> · <calls> calls · <avg> tokens/call · $<cost>'.
// The last two parts appear only when the server sent them, so a response from an older server that
// carries neither renders the line exactly as it did before.
function modelsDefaultsServingLine(row) {
  var text = 'Served here (7 d): ' + String((row && row.model_id) || 'unknown')
    + ' via ' + String((row && row.pinSource) || 'unknown') + ' · ' + (Number(row && row.calls) || 0) + ' calls';
  var avg = row ? Number(row.avg_input_tokens) : NaN;
  if (row && row.avg_input_tokens != null && Number.isFinite(avg)) text += ' · ' + Math.round(avg) + ' tokens/call';
  var cost = row ? Number(row.cost_usd) : NaN;
  if (row && row.cost_usd != null && Number.isFinite(cost)) text += ' · $' + cost.toFixed(2);
  return text;
}

function modelsDefaultsServingHtml(role) {
  var rows = modelsDefaultsServingRows(role);
  if (!rows.length) return '';
  var fallback = modelsDefaultsServingIsFallback(rows);
  var overhead = modelsDefaultsServingIsOverhead(rows);
  var refused = modelsDefaultsServingRefusedCount(role);
  var red = fallback || overhead || refused > 0;
  var tips = [];
  if (fallback) tips.push('This machine is using a fallback model for ' + role + ', not the one you chose.');
  if (overhead) tips.push(_modelsDefaultsOverheadTip(role, rows));
  if (refused === 1) tips.push('1 call for ' + role + ' was refused in the last 24 h.');
  else if (refused > 0) tips.push(refused + ' calls for ' + role + ' were refused in the last 24 h.');
  var tip = tips.join(' ');
  var lines = rows.slice(0, MODELS_DEFAULTS_SERVING_LIMIT).map(function(r) { return escHtml(modelsDefaultsServingLine(r)); });
  if (refused > 0) lines.push('<span style="color:' + MODELS_DEFAULTS_DANGER + ';">' + escHtml(refused + ' refused in 24 h') + '</span>');
  return '<div data-role-serving' + (fallback ? ' data-role-serving-fallback' : '')
    + (overhead ? ' data-role-serving-overhead' : '') + (refused > 0 ? ' data-role-serving-refused' : '') +
    ' style="font-size:11px;color:' + (red ? MODELS_DEFAULTS_DANGER : MODELS_DEFAULTS_DIM) + ';margin-top:4px;"' +
    (tip ? ' title="' + escHtml(tip) + '" aria-label="' + escHtml(tip) + '"' : '') +
    '>' + lines.join('<br>') + '</div>';
}

// ---------------------------------------------------------------------------
// The field mount. One purpose per row: `role:<role>` for a role row,
// `task:<task>` for an override row — the same strings the route ranking uses.
// ---------------------------------------------------------------------------
function _modelsDefaultsPicker() {
  if (typeof CtmModelPicker !== 'undefined' && CtmModelPicker && typeof CtmModelPicker.field === 'function') return CtmModelPicker;
  if (typeof window !== 'undefined' && window.CtmModelPicker && typeof window.CtmModelPicker.field === 'function') return window.CtmModelPicker;
  return null;
}

function _modelsDefaultsPurpose(role, task) {
  return task ? ('task:' + task) : ('role:' + role);
}

// The follow relation for THIS payload: `data.followable` when the route sends one, else the client
// copy of Memda's FOLLOWABLE (/agent/brain/model-defaults-follow.js:29). Read once per call
// so a payload that grows the table needs no client change.
function _modelsDefaultsFollowable() {
  var fromRoute = MODELS_DEFAULTS.data && MODELS_DEFAULTS.data.followable;
  if (fromRoute && typeof fromRoute === 'object') return fromRoute;
  return MODELS_DEFAULTS_FOLLOWABLE;
}

// The role this role copies by default, or null when it is its own choice (Background, Chat).
function _modelsDefaultsLeader(role) {
  var table = _modelsDefaultsFollowable();
  return Object.prototype.hasOwnProperty.call(table, role) ? table[role] : null;
}

// A role's card label ('Chat', 'Coding', 'Background', 'Judge'), for the "<leader label>" half of a
// follower's "Same as <leader label> · ..." empty row.
function _modelsDefaultsRoleLabel(role) {
  return (MODELS_DEFAULTS_ROLE_COPY[role] || { label: role }).label;
}

// What `role` resolves to, named for a follower's "Same as <leader> · <model>" label: the leader role
// entry's `model_id`, the same text the leader's row header prints (GET /api/models/roles sends no
// display name). A blank leader resolves to no model, so there is nothing to name.
function _modelsDefaultsRoleDisplay(role) {
  var roles = (MODELS_DEFAULTS.data && Array.isArray(MODELS_DEFAULTS.data.roles)) ? MODELS_DEFAULTS.data.roles : [];
  var entry = roles.find(function(r) { return r && r.role === role; });
  return (entry && entry.model_id) ? String(entry.model_id) : '';
}

// The leading "no override" row of the popover, exactly as the old select spelled it.
// Chat has no stored identity of its own until someone picks one — the provider default runs —
// so its row names what actually runs (the row's own model, `row.model_id`, the same text the row
// header prints) instead of a bare "Choose a model" that hides it.
// a follower row (row.follows_task names its leader) reads "Same as <leader label> ·
// <leader display>", or "· not set" while the leader is blank; a row that is its own choice is the
// plain "Same as <leader label>". The leader label comes from the relation table, so Coding reads
// "Same as Chat ..." and Judge reads "Same as Background ...". A role with no leader (Background,
// Chat handled above) is the truthful "Not set".
function _modelsDefaultsEmptyLabel(role, task, row) {
  if (task) return 'Role default';
  if (role === 'chat') {
    var model = row && row.model_id ? String(row.model_id) : '';
    return model ? 'Provider default · ' + model : 'Provider default';
  }
  var leader = _modelsDefaultsLeader(role);
  if (!leader) return 'Not set';
  var leaderLabel = 'Same as ' + _modelsDefaultsRoleLabel(leader);
  if (!row || row.follows_task !== leader) return leaderLabel;
  return leaderLabel + ' · ' + (_modelsDefaultsRoleDisplay(leader) || 'not set');
}

// The stored choice from GET /api/models/roles. A row written by the newer PUT carries identity_id and
// route_mode; a legacy row carries only registry_id, whose identity the catalog knows — until it is
// walked the field opens with no selection and the row header still names the model that is set.
// a row with follows_task set holds no choice of its own — the field opens on the empty row
// ("Same as <leader> · <leader display>") and the served label beside it names the copied model.
function _modelsDefaultsStoredChoice(row) {
  if (!row || row.follows_task || !row.identity_id) return null;
  var registryId = row.registry_id ? String(row.registry_id) : '';
  return { identity_id: String(row.identity_id), route: (row.route_mode === 'pinned' && registryId) ? registryId : 'auto' };
}

function _modelsDefaultsForgetFields(role) {
  MODELS_DEFAULTS.fields = MODELS_DEFAULTS.fields.filter(function(entry) {
    if (entry.role !== role) return true;
    if (typeof entry.field.destroy === 'function') entry.field.destroy();
    return false;
  });
}

function _modelsDefaultsMountField(hostEl, role, task, row, rowEl) {
  var picker = _modelsDefaultsPicker();
  if (!picker || !hostEl) return;
  var label = task ? (task + ' model') : ((MODELS_DEFAULTS_ROLE_COPY[role] || { label: role }).label + ' model');
  var emptyLabel = _modelsDefaultsEmptyLabel(role, task, row);
  var field = picker.field(hostEl, {
    purpose: _modelsDefaultsPurpose(role, task),
    label: label,
    value: _modelsDefaultsStoredChoice(row),
    empty: emptyLabel ? { label: emptyLabel } : undefined,
    onChoose: function(choice, opts) { return modelsDefaultsApply(role, task, choice, rowEl, opts || {}); },
  });
  MODELS_DEFAULTS.fields.push({ role: role, task: task || '', field: field });
}

function _modelsDefaultsFieldHost(attrs) {
  return '<div data-model-field data-role-purpose="' + escHtml(attrs.purpose) + '"></div>';
}

function modelsDefaultsTaskRowHtml(role, task) {
  var override = task.override_registry_id || '';
  var status = !override ? 'uses the role default'
    : (task.stale ? 'saved route no longer available' : 'override: ' + escHtml(task.model_id || override));
  var stored = { identity_id: task.identity_id, registry_id: override, route_mode: task.route_mode };
  return '<div data-task-row="' + escHtml(task.task) + '" style="padding:7px 0;border-top:1px solid var(--border,#414868);">' +
    '<div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:11px;">' +
      '<span style="color:var(--fg,#c0caf5);font-weight:600;">' + escHtml(task.task) + '</span>' +
      '<span style="color:' + (task.stale ? '#e0af68' : 'var(--fg-dim,#565f89)') + ';">' + status + '</span>' +
    '</div>' +
    '<div data-task-field="' + escHtml(task.task) + '" style="margin-top:5px;max-width:460px;">' +
      _modelsDefaultsFieldHost({ purpose: _modelsDefaultsPurpose(role, task.task) }) +
    '</div>' +
    '<span data-task-stored hidden>' + escHtml(JSON.stringify(stored)) + '</span>' +
  '</div>';
}

function modelsDefaultsRowHtml(row) {
  var copy = MODELS_DEFAULTS_ROLE_COPY[row.role] || { label: row.role, hint: '' };
  var tasks = Array.isArray(row.tasks) ? row.tasks : [];
  var overrides = tasks.filter(function(t) { return t.override_registry_id; }).length;
  return '<div data-role-row="' + escHtml(row.role) + '" style="border:1px solid var(--border,#414868);border-radius:8px;background:var(--bg-card,#24283b);padding:11px 12px;">' +
    '<div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start;flex-wrap:wrap;">' +
      '<div style="min-width:0;">' +
        '<div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;">' +
          '<span style="font-size:13px;font-weight:700;color:var(--fg,#c0caf5);">' + escHtml(copy.label) + '</span>' +
          '<span data-role-source style="font-size:9px;padding:1px 6px;border-radius:999px;border:1px solid var(--border,#414868);color:var(--fg-dim,#565f89);">' + escHtml(row.source === 'role' ? 'role' : 'default') + '</span>' +
        '</div>' +
        '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:2px;">' + escHtml(copy.hint) + '</div>' +
      '</div>' +
      '<div style="text-align:right;min-width:0;">' +
        '<div style="font-size:12px;color:var(--fg,#c0caf5);font-family:monospace;word-break:break-all;">' + escHtml(row.model_id || 'not set') + (row.provider_type ? ' <span style="color:var(--fg-dim,#565f89);">(' + escHtml(row.provider_type) + ')</span>' : '') + '</div>' +
        (row.stale ? '<div style="font-size:11px;color:#e0af68;margin-top:2px;">saved route no longer available</div>' : '') +
      '</div>' +
    '</div>' +
    '<div style="display:flex;gap:14px;flex-wrap:wrap;font-size:11px;color:var(--fg-dim,#565f89);margin-top:7px;">' +
      '<span data-role-price>' + escHtml(modelsDefaultsPriceText(row.price)) + '</span>' +
      '<span data-role-usage>' + escHtml(modelsDefaultsUsageText(row.usage_7d)) + '</span>' +
    '</div>' +
    modelsDefaultsServingHtml(row.role) +
    '<div data-role-field="' + escHtml(row.role) + '" style="margin-top:8px;max-width:460px;">' +
      _modelsDefaultsFieldHost({ purpose: _modelsDefaultsPurpose(row.role, '') }) +
    '</div>' +
    '<span data-role-stored hidden>' + escHtml(JSON.stringify({ identity_id: row.identity_id, registry_id: row.registry_id, route_mode: row.route_mode })) + '</span>' +
    '<div data-role-error style="display:none;margin-top:6px;font-size:11px;color:#f7768e;"></div>' +
    (tasks.length
      ? '<details data-role-tasks="' + escHtml(row.role) + '"' + (MODELS_DEFAULTS.open[row.role] ? ' open' : '') + ' style="margin-top:8px;">' +
          '<summary style="font-size:11px;color:var(--fg-dim,#565f89);cursor:pointer;">' + tasks.length + ' task' + (tasks.length === 1 ? '' : 's') + ' use this role · ' + overrides + ' override' + (overrides === 1 ? '' : 's') + '</summary>' +
          tasks.map(function(t) { return modelsDefaultsTaskRowHtml(row.role, t); }).join('') +
        '</details>'
      : '') +
  '</div>';
}

// ---------------------------------------------------------------------------
// The shared pool configuration:
// GET /api/pool/config (read alongside the role rows) is rendered by
// public/js/pool-config-shared.js — the SAME renderer the phone More page uses, so both surfaces
// print the same pool value, per-machine state and failure code.
//
// Write path: PUT /api/pool/config/<key>/override { value } sets THIS machine's own override and
// DELETE /api/pool/config/<key>/override clears it (the key holds dots, so it is URL-encoded). A 422
// `override_refused` carries the upstream servery code, shown inline on the machine row.
//
// A MEMBER row's action targets THAT machine through the client's existing per-machine mechanism:
// `&machine=<instanceId>`, the same spelling this surface already uses for a box-scoped provider
// login (`_modelsProviderLoginMachineScope`) and the machines page uses for every proxied write.
// lib/remote-machine-proxy.js now lists the override pair in PROXIED_ROUTES, so the hub forwards the
// write to that member over the peer-bearer leg; the self row is sent plain (no `machine`, no
// forward) exactly as before.
// ---------------------------------------------------------------------------
function _modelsDefaultsPoolShared() {
  if (typeof PoolConfigShared !== 'undefined' && PoolConfigShared && typeof PoolConfigShared.poolConfigRows === 'function') return PoolConfigShared;
  if (typeof window !== 'undefined' && window.PoolConfigShared && typeof window.PoolConfigShared.poolConfigRows === 'function') return window.PoolConfigShared;
  return null;
}

// The ONE fetch/write/choice glue now lives in public/js/pool-config-controller.js —
// this panel supplies its own transport (`_modelsDefaultsFetchJson`, which puts the token on the query
// through `_modelsApiUrl`) and its own escaper, and re-renders through the panel's own render on every
// write. The panel's write path (PUT/DELETE /api/pool/config/<key>/override, `&machine=<id>` for a
// member row) is exactly the controller's, so the phone More page and the Machines page run the same code.
var _modelsDefaultsPoolCtrl = null;
function modelsDefaultsPoolController() {
  if (_modelsDefaultsPoolCtrl) return _modelsDefaultsPoolCtrl;
  if (typeof createPoolConfigController !== 'function') return null;
  var ctrl = createPoolConfigController({
    fetchJson: _modelsDefaultsFetchJson,
    esc: typeof escHtml === 'function' ? escHtml : undefined,
    toast: function (text) { if (typeof window !== 'undefined' && typeof window.toast === 'function') window.toast(text); },
    onReload: function () { MODELS_DEFAULTS.pool = ctrl.snapshot(); modelsDefaultsRender(); },
  });
  // The panel already read the snapshot alongside the role rows; hand it over so the controller's write
  // path scopes a SELF row correctly without a second read at mount.
  if (MODELS_DEFAULTS.pool) ctrl.setSnapshot(MODELS_DEFAULTS.pool);
  _modelsDefaultsPoolCtrl = ctrl;
  return ctrl;
}

// The pool rows for the current snapshot, or null when the shared module / snapshot is absent (a
// server without the route, or the test harness) — the section is simply not rendered then.
function modelsDefaultsPoolRows() {
  var shared = _modelsDefaultsPoolShared();
  var ctrl = modelsDefaultsPoolController();
  var snapshot = (ctrl && ctrl.snapshot()) || MODELS_DEFAULTS.pool;
  if (!shared || !snapshot || !Array.isArray(snapshot.registers)) return null;
  try { return shared.poolConfigRows(snapshot); } catch (e) { return []; }
}

function modelsDefaultsPoolHtml() {
  var shared = _modelsDefaultsPoolShared();
  var rows = modelsDefaultsPoolRows();
  if (!shared || !rows || !rows.length) return '';
  var groups = { model: [], delegate: [], other: [] };
  rows.forEach(function(r) { (groups[r.group] || groups.other).push(r); });
  var esc = typeof escHtml === 'function' ? escHtml : undefined;
  var h = '<div style="margin-top:12px;border-top:1px solid var(--border,#414868);padding-top:10px;">' +
    '<div style="font-size:11px;color:var(--fg-dim,#565f89);">Shared pool configuration — the value every machine runs unless it overrides it.</div>';
  if (groups.model.length || groups.delegate.length) {
    h += '<div data-pool-section>' + shared.poolConfigRowsHtml(groups.model.concat(groups.delegate), { escape: esc }) + '</div>';
  }
  if (groups.other.length) {
    h += '<details data-pool-other style="margin-top:6px;">' +
      '<summary style="font-size:11px;color:var(--fg-dim,#565f89);cursor:pointer;">Other shared settings</summary>' +
      '<div data-pool-section>' + shared.poolConfigRowsHtml(groups.other, { escape: esc }) + '</div>' +
    '</details>';
  }
  return h + '</div>';
}

// ONE delegated listener, bound ONCE per host node by the controller, which owns the set/apply/clear
// actions, the machine scoping and the `override_refused` message this panel used to spell out here.
function modelsDefaultsWirePool(host) {
  var ctrl = modelsDefaultsPoolController();
  if (ctrl && typeof ctrl.wire === 'function') ctrl.wire(host);
}

function modelsDefaultsPanelHtml() {
  var data = MODELS_DEFAULTS.data;
  var h = '<section data-models-defaults-panel style="margin:10px 0 14px;">' +
    '<div style="display:flex;justify-content:space-between;align-items:baseline;gap:10px;flex-wrap:wrap;margin-bottom:8px;">' +
      '<div style="font-size:14px;font-weight:700;color:var(--fg,#c0caf5);">Defaults</div>' +
      '<div style="font-size:11px;color:var(--fg-dim,#565f89);">One model per role. Each change saves at once.' +
        ' <button type="button" data-shared-config-link onclick="typeof showMachinesPanel === \'function\' && showMachinesPanel()"' +
        ' style="font-size:11px;color:#7aa2f7;background:transparent;border:0;padding:0;cursor:pointer;text-align:left;">' +
        'Shared across machines — manage on Machines → Shared configuration</button></div>' +
    '</div>';
  if (!data) {
    h += MODELS_DEFAULTS.error
      ? '<div style="font-size:12px;color:#f7768e;">Could not read the defaults: ' + escHtml(MODELS_DEFAULTS.error) + ' <button type="button" data-role-reload style="margin-left:6px;padding:3px 8px;border-radius:5px;border:1px solid var(--border,#414868);background:transparent;color:#7aa2f7;cursor:pointer;font-size:11px;">Retry</button></div>'
      : '<div style="font-size:12px;color:var(--fg-dim,#565f89);">Loading defaults...</div>';
    return h + '</section>';
  }
  h += '<div style="display:grid;gap:8px;">' + (data.roles || []).map(modelsDefaultsRowHtml).join('') + '</div>';
  h += modelsDefaultsPoolHtml();
  h += '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:8px;">Embeddings: ' + escHtml((data.embeddings && data.embeddings.model) || 'not set') + ' (change it under Memory Search).</div>';
  return h + '</section>';
}

function _modelsDefaultsShowError(row, message) {
  var el = row && row.querySelector ? row.querySelector('[data-role-error]') : null;
  if (!el) return;
  el.textContent = message || '';
  el.style.display = message ? 'block' : 'none';
}

function modelsDefaultsLoad(force) {
  if (MODELS_DEFAULTS.loading) return MODELS_DEFAULTS.promise;
  if (MODELS_DEFAULTS.data && !force) return Promise.resolve(MODELS_DEFAULTS.data);
  MODELS_DEFAULTS.loading = true;
  MODELS_DEFAULTS.error = '';
  // The role rows, the role-serving read and the pool-config read are fetched together; a
  // failed auxiliary read never hides the role rows (it leaves its line out — a server without the
  // pool route renders exactly as before).
  MODELS_DEFAULTS.promise = Promise.all([
    _modelsDefaultsFetchJson('/api/models/roles'),
    _modelsDefaultsFetchJson('/api/models/role-serving?days=7').catch(function() { return null; }),
    _modelsDefaultsFetchJson('/api/pool/config').catch(function() { return null; }),
  ]).then(function(results) {
    MODELS_DEFAULTS.data = results[0];
    MODELS_DEFAULTS.serving = results[1];
    MODELS_DEFAULTS.pool = results[2];
    if (_modelsDefaultsPoolCtrl) _modelsDefaultsPoolCtrl.setSnapshot(results[2]);   // keep the controller's write scope in step with each reload
    return results[0];
  }).catch(function(err) {
    MODELS_DEFAULTS.error = err && err.message ? err.message : 'request failed';
    return null;
  }).then(function(data) {
    MODELS_DEFAULTS.loading = false;
    return data;
  });
  return MODELS_DEFAULTS.promise;
}

// Re-render ONE row from the current data and wire it again. The row's fields are destroyed first:
// — the field's popover is never rebuilt by a host render, and a field whose row is going away
// closes it rather than leaving an orphan anchored to a detached button.
function modelsDefaultsRenderRow(role) {
  var host = MODELS_DEFAULTS.host;
  var row = MODELS_DEFAULTS.data && (MODELS_DEFAULTS.data.roles || []).find(function(r) { return r.role === role; });
  var node = host && row ? host.querySelector('[data-role-row="' + role + '"]') : null;
  if (!node) return false;
  _modelsDefaultsForgetFields(role);
  node.outerHTML = DOMPurify.sanitize(modelsDefaultsRowHtml(row), MODELS_DEFAULTS_SANITIZE);
  var fresh = host.querySelector('[data-role-row="' + role + '"]');
  if (fresh) modelsDefaultsWireRow(fresh);
  return true;
}

// One save path for every model_defaults picker on the page. It resolves
// to the picker's onChoose contract: {ok:true} | {ok:false, needsAck?:true, message, data?}.
//   choice === null && taskType is a follower → follow: {taskType, followsTask:<leader>}
//   choice === null (any other task)          → clear:  {taskType, routeMode:'pinned', modelRegistryId:null}
//   choice.route === 'auto'                   → {taskType, identityId, routeMode:'auto'}
//   otherwise                                 → {taskType, identityId, routeMode:'pinned', modelRegistryId: choice.route}
// The leader comes from the same relation table the empty label reads (Coding → chat, Judge →
// background), so a role that stops following once an explicit pick or clear is written takes the
// clear body below.
// opts.acknowledgePaid re-sends a paid route the 409 refused; opts.ackMessage(data) names the wait.
async function modelsDefaultsPutChoice(taskType, choice, opts) {
  opts = opts || {};
  var body;
  if (!choice) {
    var leader = _modelsDefaultsLeader(taskType);
    body = leader
      ? { taskType: taskType, followsTask: leader }
      : { taskType: taskType, routeMode: 'pinned', modelRegistryId: null };
  } else if (choice.route === 'auto') {
    body = { taskType: taskType, identityId: choice.identity_id, routeMode: 'auto' };
  } else {
    body = { taskType: taskType, identityId: choice.identity_id, routeMode: 'pinned', modelRegistryId: choice.route };
  }
  if (opts.acknowledgePaid) body.acknowledge_paid = true;
  try {
    await _modelsDefaultsFetchJson('/api/models/defaults', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { ok: true };
  } catch (err) {
    var data = (err && err.body) || {};
    if (err && err.status === 409 && (err.message === 'paid_route_needs_ack' || data.error === 'paid_route_needs_ack')) {
      return { ok: false, needsAck: true, message: (typeof opts.ackMessage === 'function' ? opts.ackMessage(data) : 'Uses a paid route'), data: data };
    }
    return { ok: false, message: 'Could not save: ' + (err && err.message ? err.message : err) };
  }
}

if (typeof window !== 'undefined') window.modelsDefaultsPutChoice = modelsDefaultsPutChoice;

// One choose = ONE write through the shared helper, then the row is re-read and re-rendered. `choice`
// is the field's {identity_id, route} | null (the "empty" row); `opts.acknowledgePaid` re-sends a paid
// route the 409 refused. The verdict the field needs is {ok} | {ok:false,needsAck,message}.
async function modelsDefaultsApply(role, task, choice, rowEl, opts) {
  opts = opts || {};
  _modelsDefaultsShowError(rowEl, '');
  var result = await modelsDefaultsPutChoice(task || role, choice, opts);
  if (!result || !result.ok) {
    // A needsAck verdict keeps the popover open with the helper's message; every other failure is
    // reported inline on the row that was changed, exactly as before.
    if (!(result && result.needsAck)) _modelsDefaultsShowError(rowEl, (result && result.message) || 'Could not save');
    return result || { ok: false, message: 'Could not save' };
  }
  try {
    var data = await _modelsDefaultsFetchJson('/api/models/roles');
    MODELS_DEFAULTS.data = data;
    modelsDefaultsRenderRow(role);
    return { ok: true };
  } catch (err) {
    var message = 'Could not save: ' + (err && err.message ? err.message : err);
    _modelsDefaultsShowError(rowEl, message);
    return { ok: false, message: message };
  }
}

function modelsDefaultsWireRow(rowEl) {
  var role = rowEl.getAttribute('data-role-row');
  var dataRow = MODELS_DEFAULTS.data && (MODELS_DEFAULTS.data.roles || []).find(function(r) { return r.role === role; }) || null;
  var roleHost = rowEl.querySelector('[data-role-field]');
  if (roleHost) _modelsDefaultsMountField(roleHost, role, null, dataRow, rowEl);
  var tasks = Array.isArray(dataRow && dataRow.tasks) ? dataRow.tasks : [];
  tasks.forEach(function(task) {
    var host = null;
    rowEl.querySelectorAll('[data-task-field]').forEach(function(node) {
      if (!host && node.getAttribute('data-task-field') === task.task) host = node;
    });
    if (!host) return;
    _modelsDefaultsMountField(host, role, task.task, task, rowEl);
  });
  var details = rowEl.querySelector('[data-role-tasks]');
  if (details) details.addEventListener('toggle', function() { MODELS_DEFAULTS.open[role] = !!details.open; });
}

function modelsDefaultsRender() {
  var host = MODELS_DEFAULTS.host;
  if (!host) return;
  MODELS_DEFAULTS.fields.forEach(function(entry) { if (typeof entry.field.destroy === 'function') entry.field.destroy(); });
  MODELS_DEFAULTS.fields = [];
  host.innerHTML = DOMPurify.sanitize(modelsDefaultsPanelHtml(), MODELS_DEFAULTS_SANITIZE);
  host.querySelectorAll('[data-role-row]').forEach(modelsDefaultsWireRow);
  modelsDefaultsWirePool(host);
  var retry = host.querySelector('[data-role-reload]');
  if (retry) retry.addEventListener('click', function() { modelsDefaultsLoad(true).then(modelsDefaultsRender); });
}

// Mounted under the Providers header. The host node outlives each header re-render (it is re-attached,
// not rebuilt), so an open field popover is never torn down by a header re-render.
function modelsDefaultsMount(parentEl) {
  if (!parentEl) return;
  if (!MODELS_DEFAULTS.host) MODELS_DEFAULTS.host = document.createElement('div');
  parentEl.appendChild(MODELS_DEFAULTS.host);
  modelsDefaultsRender();
  if (!MODELS_DEFAULTS.data && !MODELS_DEFAULTS.error && !MODELS_DEFAULTS.loading) modelsDefaultsLoad(false).then(modelsDefaultsRender);
}
