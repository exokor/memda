// Shared browser loader for Memda's paged model lists (GET /api/models/registry).
// One loader: code that needs every row calls fetchAllModelPages, which follows
// next_page_token to the end and returns the complete list or throws -- it never
// returns a partial list as success. Loaded by public/index.html and public/m/index.html;
// it depends on nothing but fetch and an optional `state.token`.

var MODELS_PAGED_PAGE_SIZE = 500;
var MODELS_PAGED_MAX_PAGES = 400;
var MODELS_PAGED_IDS_CHUNK = 100;

function _modelsPagedToken(options) {
  if (options && options.token != null) return String(options.token);
  return (typeof state !== 'undefined' && state && state.token) ? String(state.token) : '';
}

function _modelsPagedError(message, status, payload, retryable) {
  var err = new Error(message);
  err.status = status;
  if (payload !== undefined) err.payload = payload;
  err.retryable = retryable;
  return err;
}

function _modelsPagedOwnerCurrent(options) {
  if (!options || typeof options.isCurrent !== 'function') return true;
  try { return options.isCurrent() === true; } catch (_) { return false; }
}

function _modelsPagedRequireCurrent(options) {
  if (!_modelsPagedOwnerCurrent(options)) {
    var stale = _modelsPagedError('Private model request is no longer current', 0, { code: 'private_state_paused' }, false);
    stale.code = 'private_state_paused';
    throw stale;
  }
}

function _modelsPagedPausedError() {
  var stale = _modelsPagedError('Private model request is no longer current', 0, { code: 'private_state_paused' }, false);
  stale.code = 'private_state_paused';
  return stale;
}

async function _modelsPagedVerifyCurrent(options) {
  _modelsPagedRequireCurrent(options);
  if (!options || typeof options.verifyCurrent !== 'function') return;
  var verified = false;
  try { verified = await options.verifyCurrent() === true; } catch (_) { verified = false; }
  _modelsPagedRequireCurrent(options);
  if (!verified) throw _modelsPagedPausedError();
}

// One GET: transport, JSON and HTTP errors carry .status/.payload like _fetchModelsJson's.
async function _modelsPagedGetJson(fetchImpl, url, label, timeoutMs, options) {
  options = options || {};
  _modelsPagedRequireCurrent(options);
  var externalSignal = options.signal || null;
  var controller = ((timeoutMs > 0 || externalSignal) && typeof AbortController !== 'undefined') ? new AbortController() : null;
  var signal = controller ? controller.signal : externalSignal;
  var abortFromOwner = null;
  if (controller && externalSignal) {
    abortFromOwner = function() { controller.abort(); };
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', abortFromOwner, { once: true });
  }
  /* deadline-exempt: per-page request timeout; cleared in finally, aborts only its own fetch */
  var timer = controller && timeoutMs > 0 ? setTimeout(function() { controller.abort(); }, timeoutMs) : null;
  var response;
  var text;
  try {
    await _modelsPagedVerifyCurrent(options);
    response = await fetchImpl(url, signal ? { cache: 'no-store', signal: signal } : { cache: 'no-store' });
    _modelsPagedRequireCurrent(options);
    text = await response.text();
    await _modelsPagedVerifyCurrent(options);
  } catch (e) {
    if (!_modelsPagedOwnerCurrent(options) || e && e.code === 'private_state_paused') throw _modelsPagedPausedError();
    var failed = _modelsPagedError(e && e.name === 'AbortError'
      ? 'Model API request timed out while loading ' + label
      : 'Model API request failed while loading ' + label + ': ' + ((e && e.message) || e || 'unknown error'), 0, undefined, true);
    failed.cause = e;
    throw failed;
  } finally {
    if (timer) clearTimeout(timer);
    if (externalSignal && abortFromOwner) externalSignal.removeEventListener('abort', abortFromOwner);
  }
  var payload;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch (e) {
    var bad = _modelsPagedError('Model API returned invalid JSON', response.status, undefined, response.status >= 500);
    bad.cause = e;
    throw bad;
  }
  if (!response.ok) {
    var msg = (payload && (payload.error || payload.code)) ? String(payload.error || payload.code) : ('Model API returned HTTP ' + response.status);
    throw _modelsPagedError(msg, response.status, payload,
      response.status === 408 || response.status === 429 || response.status >= 500);
  }
  return payload || {};
}

function _modelsPagedTimeoutMs(options) {
  var t = Number(options && options.timeoutMs);
  if (!Number.isFinite(t) && typeof window !== 'undefined') t = Number(window.__CTM_MODELS_FETCH_TIMEOUT_MS);
  return Number.isFinite(t) ? t : 15000;
}

// options.restartOnInvalidToken (default false): a 400 invalid_page_token mid-walk means the list
// changed under the walk; walk again from the first page ONCE before surfacing the error.
async function fetchAllModelPages(path, options) {
  _modelsPagedRequireCurrent(options);
  try {
    var result = await _modelsPagedWalk(path, options);
    _modelsPagedRequireCurrent(options);
    return result;
  } catch (e) {
    if (e && e.code === 'private_state_paused') throw e;
    await _modelsPagedVerifyCurrent(options);
    var invalid = e && e.status === 400 && e.payload && e.payload.code === 'invalid_page_token';
    if (!(options && options.restartOnInvalidToken === true) || !invalid) throw e;
  }
  await _modelsPagedVerifyCurrent(options);
  return _modelsPagedWalk(path, options);
}

async function _modelsPagedWalk(path, options) {
  options = options || {};
  var listKey = options.listKey || 'models';
  var params = options.params || {};
  var pageSize = options.pageSize || MODELS_PAGED_PAGE_SIZE;
  var maxPages = options.maxPages || MODELS_PAGED_MAX_PAGES;
  var onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  var fetchImpl = options.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  var token = _modelsPagedToken(options);
  var timeoutMs = _modelsPagedTimeoutMs(options);
  var items = [];
  var seen = {};
  var warnings = [];
  var warningKeys = {};
  var status = 'ok';
  var first = null;
  var total = 0;
  var pageToken = '';
  for (var page = 1; ; page++) {
    _modelsPagedRequireCurrent(options);
    if (page > maxPages) throw _modelsPagedError('Model list did not finish within ' + maxPages + ' pages', 0, undefined, false);
    var query = 'page_size=' + encodeURIComponent(pageSize) + (pageToken ? '&page_token=' + encodeURIComponent(pageToken) : '');
    Object.keys(params).forEach(function(k) {
      if (params[k] != null && params[k] !== '') query += '&' + encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
    });
    var url = path + '?' + query + '&token=' + encodeURIComponent(token);
    var body = await _modelsPagedGetJson(fetchImpl, url, path, timeoutMs, options);
    _modelsPagedRequireCurrent(options);
    if (!Array.isArray(body[listKey])) throw _modelsPagedError('Model API response is missing ' + listKey, 200, body, true);
    var next = body.next_page_token;
    if (typeof next !== 'string') throw _modelsPagedError('Model API response has no next_page_token', 200, body, true);
    if (next !== '' && seen[next]) throw _modelsPagedError('Model API repeated a page token', 200, body, false);
    if (next !== '') seen[next] = true;
    if (!first) first = body;
    for (var i = 0; i < body[listKey].length; i++) items.push(body[listKey][i]);
    if (Number.isFinite(Number(body.total_size))) total = Number(body.total_size);
    if (body.catalog_status && body.catalog_status !== 'ok') status = 'partial';
    (Array.isArray(body.catalog_warnings) ? body.catalog_warnings : []).forEach(function(w) {
      var key = String(w && w.code) + '|' + String(w && w.message);
      if (!warningKeys[key]) { warningKeys[key] = true; warnings.push(w); }
    });
    if (onProgress) {
      _modelsPagedRequireCurrent(options);
      onProgress(items.length, total);
      _modelsPagedRequireCurrent(options);
    }
    if (next === '') break;
    pageToken = next;
  }
  return { items: items, total_size: total, catalog_status: status, catalog_warnings: warnings, first: first };
}

async function fetchModelsByIds(ids, options) {
  options = options || {};
  var fetchImpl = options.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  var token = _modelsPagedToken(options);
  var timeoutMs = _modelsPagedTimeoutMs(options);
  var list = Array.isArray(ids) ? ids : [];
  var rows = [];
  for (var i = 0; i < list.length; i += MODELS_PAGED_IDS_CHUNK) {
    _modelsPagedRequireCurrent(options);
    var chunk = list.slice(i, i + MODELS_PAGED_IDS_CHUNK).map(encodeURIComponent).join(',');
    var url = '/api/models/registry?ids=' + chunk + '&token=' + encodeURIComponent(token);
    var body = await _modelsPagedGetJson(fetchImpl, url, '/api/models/registry', timeoutMs, options);
    _modelsPagedRequireCurrent(options);
    if (!Array.isArray(body.models)) throw _modelsPagedError('Model API response is missing models', 200, body, true);
    for (var j = 0; j < body.models.length; j++) rows.push(body.models[j]);
  }
  return rows;
}

// A catalog-sized <select> never renders one <option> per row (about 4,000 of them). The same
// capped shape as the identity selector (modelsIdentitySelectOptionsHtml): the chosen option and
// any `always` option (the built-in default) are listed, then at most MODELS_PICKER_CAP rows that
// match the filter, then a disabled "N more. Type to narrow." line. `options` are
// { value, label, selected, always } for EVERY row; the filter narrows across all of them.
var MODELS_PICKER_CAP = 50;

function modelsCappedOptionsHtml(options, filter) {
  var needle = String(filter || '').trim().toLowerCase();
  var shown = 0;
  var matching = 0;
  var html = '';
  (options || []).forEach(function(opt) {
    var pinned = !!(opt.selected || opt.always);
    var matches = !needle || String(opt.label).toLowerCase().indexOf(needle) !== -1;
    if (!pinned && matches) matching++;
    if (!pinned && !(matches && shown < MODELS_PICKER_CAP)) return;
    if (!pinned) shown++;
    html += '<option value="' + escHtml(opt.value) + '"' + (opt.selected ? ' selected' : '') + '>' + escHtml(opt.label) + '</option>';
  });
  var more = matching - shown;
  return html + (more > 0 ? '<option value="" disabled>' + more + ' more. Type to narrow.</option>' : '');
}

// While a catalog search is active at most MODELS_CATALOG_SEARCH_CAP matching rows are built in total, in
// group order; `more` counts the matches left out. Group headers still count every match.
var MODELS_CATALOG_SEARCH_CAP = 200;

function modelsCapCatalogGroups(groups, order, cap) {
  var left = cap;
  var shown = {};
  var more = 0;
  order.forEach(function(key) {
    shown[key] = groups[key].slice(0, Math.max(0, left));
    left -= shown[key].length;
    more += groups[key].length - shown[key].length;
  });
  return { shown: shown, more: more };
}

// A panel that remounts when the model list arrives drops what the user typed. Call this BEFORE the
// remount: it reads the filter text and whether the filter had focus, and returns restore(), which is
// called AFTER the new filter exists, with a function that re-lists the options for the restored text.
function modelsKeepFilterAcrossRemount(block, filterSelector) {
  var old = block.querySelector(filterSelector);
  var value = old ? old.value : '';
  var focused = !!old && typeof document !== 'undefined' && document.activeElement === old;
  return function(next, relist) {
    if (!next) return;
    if (value) { next.value = value; relist(); }
    if (focused && typeof next.focus === 'function') next.focus();
  };
}

// The model list loads when the user reaches for the selector (focus/typing); completion re-renders and remounts this panel.
function _modelsIdentityRequestRegistry() {
  if (typeof _modelsRegistryLoaded !== 'undefined' && !_modelsRegistryLoaded && typeof _ensureModelsRegistryLoaded === 'function') _ensureModelsRegistryLoaded();
}

// Typing in `input` rewrites `select`'s options from getOptions(); the select's current value
// stays listed, so choosing a row found by typing survives the next filter keystroke.
function modelsBindCappedFilter(input, select, getOptions) {
  input.addEventListener('input', function() {
    select.innerHTML = DOMPurify.sanitize(modelsCappedOptionsHtml(getOptions(), input.value), { ADD_ATTR: ['selected', 'disabled', 'value'] });
  });
}

// Catalog table markup (rows are built only for expanded groups); moved here from models-tab.js to keep that file from growing.
var MODELS_CATALOG_SANITIZE = { ADD_ATTR: ['style', 'data-toggle-provider', 'data-provider'] };

function _modelsCatalogRowHtml(m) {
  var caps = [];
  try { caps = Array.isArray(m.capabilities) ? m.capabilities : JSON.parse(m.capabilities || '[]'); } catch(e) { /* expected: capabilities may be a plain string that is not JSON; it is handled just below */ }
  if (typeof caps === 'string') caps = [caps];
  var ctx = m.max_context_tokens;
  var ctxStr = ctx ? (ctx >= 1000000 ? (ctx / 1000000).toFixed(0) + 'M' : ctx >= 1000 ? Math.round(ctx / 1000) + 'K' : ctx) : '-';
  return '<tr class="model-row" style="border-top:1px solid var(--border,#292e42);">' +
    '<td style="padding:6px 14px;color:var(--fg,#c0caf5);">' + escHtml(m.display_name || m.model_id || '') + (m.is_fine_tuned ? ' <span style="color:#bb9af7;font-size:10px;">fine-tuned</span>' : '') + '</td>' +
    '<td style="padding:6px 10px;color:#e0af68;font-family:monospace;font-size:11px;">' + _costExact(m.cost_per_1m_input) + '</td>' +
    '<td style="padding:6px 10px;color:#e0af68;font-family:monospace;font-size:11px;">' + _costExact(m.cost_per_1m_output) + '</td>' +
    '<td style="padding:6px 10px;color:var(--fg-dim,#565f89);font-family:monospace;font-size:11px;">' + ctxStr + '</td>' +
    '<td style="padding:6px 10px;font-family:monospace;font-size:11px;">' + _speedBar(m.speed_tier) + '</td>' +
    '<td style="padding:6px 10px;">' + caps.map(_capBadge).join('') + '</td>' +
  '</tr>';
}

function _modelsCatalogTableHtml(pModels) {
  return '<table style="width:100%;border-collapse:collapse;font-size:12px;">' +
    '<thead><tr style="background:var(--bg,#1a1b26);color:var(--fg-dim,#565f89);text-align:left;">' +
      '<th style="padding:6px 14px;font-weight:500;">Model</th>' +
      '<th style="padding:6px 10px;font-weight:500;width:90px;">Input</th>' +
      '<th style="padding:6px 10px;font-weight:500;width:90px;">Output</th>' +
      '<th style="padding:6px 10px;font-weight:500;width:80px;">Context</th>' +
      '<th style="padding:6px 10px;font-weight:500;width:70px;">Speed</th>' +
      '<th style="padding:6px 10px;font-weight:500;">Capabilities</th>' +
    '</tr></thead><tbody>' + pModels.map(_modelsCatalogRowHtml).join('') + '</tbody></table>';
}
