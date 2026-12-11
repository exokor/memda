// @split-classic-member v3 packages/ctm/public/js/app/models-identity.js 1
// @split-classic-source-sha256 121576367776443f58a19a5aaf6efd6785d3a980c97cd5bbb9f3647a2a40de7a
// public/js/app/models-identity.js — Identity.
// Every client-side model-id normaliser is DELETED: this file
// never parses a model id with a regex of its own. It only reads the one
// identity feed (GET /api/models/identity) through the existing
// CTM->Memda proxy path (relative fetch, same convention as
// models-gateways.js's _portkeyFetchJson — never a raw fetch to a Memda
// port) and renders four surfaces:
//   1. The policy sentence under each route-policy toggle.
//   2. The "also offered via" block in the Edit-provider modal.
//   3. The pending-proposal confirm/reject panel on the Gateways page.
//   4. Identity-grouped options for the worker picker and the session
//      picker.
// Deliberately NOT strict mode, deliberately global-scoped (same convention
// as the rest of public/js/app/) and deliberately the ONLY new UI for this
// section: models-tab.js, models-providers.js and models-gateways.js are already
// at their file-size cap and must not grow, so every one of the four
// surfaces above is wired by WRAPPING the existing global render functions
// from here (monkey-patch, "what does not change" style seam) rather
// than editing those three files' bodies.

var MODELS_IDENTITY_FEED_CACHE = null; // { generated_at, identities: [...], counts, catalog_status }
var MODELS_IDENTITY_FEED_PROMISE = null;
var MODELS_IDENTITY_FEED_LOADED_AT = 0;
var MODELS_IDENTITY_FEED_TTL_MS = 30000;

// The three policy sentences.
var MODELS_IDENTITY_POLICY_SENTENCES = {
  direct: 'Direct: direct routes first; gateway routes are offered, never chosen automatically.',
  portkey: 'Gateway: gateway routes first; direct is offered.',
  auto: 'Auto: direct first; fails over to a gateway route only when direct is out of quota or its circuit is open, and says so.',
};

async function _modelsIdentityFetchJson(url, options) {
  var res = await fetch(url, options || {});
  var data = await res.json().catch(function() { return {}; });
  if (!res.ok || data.error) throw new Error(String(data.error || ('HTTP ' + res.status)));
  return data;
}

// The one identity feed every surface below reads. `force` bypasses the
// short TTL cache (used right after a confirm/reject/rebuild mutates state).
function fetchModelIdentityFeed(force) {
  var fresh = !force && MODELS_IDENTITY_FEED_CACHE && (Date.now() - MODELS_IDENTITY_FEED_LOADED_AT) < MODELS_IDENTITY_FEED_TTL_MS;
  if (fresh) return Promise.resolve(MODELS_IDENTITY_FEED_CACHE);
  if (MODELS_IDENTITY_FEED_PROMISE && !force) return MODELS_IDENTITY_FEED_PROMISE;
  MODELS_IDENTITY_FEED_PROMISE = _modelsIdentityFetchJson('/api/models/identity?projection=grouped&token=' + (window.state ? window.state.token : ''))
    .then(function(data) {
      MODELS_IDENTITY_FEED_CACHE = data;
      MODELS_IDENTITY_FEED_LOADED_AT = Date.now();
      return data;
    })
    .catch(function(/* expected: a Memda hiccup falls back to the last-known feed (or an empty one) rather than throwing into a render path */) {
      MODELS_IDENTITY_FEED_CACHE = MODELS_IDENTITY_FEED_CACHE || { identities: [], counts: {}, catalog_status: 'partial' };
      return MODELS_IDENTITY_FEED_CACHE;
    })
    .finally(function() { MODELS_IDENTITY_FEED_PROMISE = null; });
  return MODELS_IDENTITY_FEED_PROMISE;
}

function fetchModelIdentityPending() {
  return _modelsIdentityFetchJson('/api/models/identity/pending?token=' + (window.state ? window.state.token : ''));
}

// "also offered via" needs `routes[]`, which the
// UNFILTERED feed never carries (fetchModelIdentityFeed's summary shape).
// A `maker` filter switches the server
// to the routes-bearing shape on a narrow result set -- exactly the contract
// this modal needs -- so the modal fetches THIS instead of the cached unfiltered
// feed. Never cached across makers (each Edit-provider open is its own
// small request; the maker-filtered result set is tiny by construction).
function fetchModelIdentityFeedByMaker(maker) {
  return _modelsIdentityFetchJson('/api/models/identity?projection=grouped&maker=' + encodeURIComponent(maker) + '&token=' + (window.state ? window.state.token : ''))
    .catch(function(/* expected: a Memda hiccup must not break the Edit-provider modal -- the "also offered via" block just stays absent */) {
      return { identities: [], counts: {}, catalog_status: 'partial' };
    });
}

function confirmModelIdentityProposal(registryId, identityId) {
  return _modelsIdentityFetchJson('/api/models/identity/' + encodeURIComponent(registryId) + '/confirm?token=' + (window.state ? window.state.token : ''), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(identityId ? { identity_id: identityId } : {}),
  });
}

function rejectModelIdentityProposal(registryId) {
  return _modelsIdentityFetchJson('/api/models/identity/' + encodeURIComponent(registryId) + '/reject?token=' + (window.state ? window.state.token : ''), { method: 'POST' });
}

function rebuildModelIdentities() {
  return _modelsIdentityFetchJson('/api/models/identity/rebuild?token=' + (window.state ? window.state.token : ''), { method: 'POST' });
}

// POST /api/models/identity/verify {limit:20} always answers 202 with
// { accepted, started, status }; progress is read from the status route.
function verifyModelIdentities() {
  return _modelsIdentityFetchJson('/api/models/identity/verify?token=' + (window.state ? window.state.token : ''), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ limit: 20 }),
  });
}

function fetchModelIdentityVerifyStatus() {
  return _modelsIdentityFetchJson('/api/models/identity/verify/status?token=' + (window.state ? window.state.token : ''));
}

// ---------------------------------------------------------------------------
// The verify block in the pending panel -- run status, polling, and the
// "Model for checking names" field (the shared CtmModelPicker.field).
// The text builders below are pure.
// ---------------------------------------------------------------------------
var MODELS_IDENTITY_POLL_MS = 3000;
var MODELS_IDENTITY_POLL_MAX_FAILS = 5;
var MODELS_IDENTITY_POLL_TIMER = null; // the one poll interval handle

function modelsIdentityRunSummary(run) {
  if (!run || !run.finished_at) return '';
  var text = 'Last check finished ' + new Date(run.finished_at).toLocaleString() + ': ' +
    run.proposed + ' proposed, ' + run.unchanged + ' unchanged, ' + run.disputed + ' disputed, ' + run.errored + ' errored.';
  // Never the raw provider message: it can be long and can carry a URL.
  var err = run.last_error;
  if (err) text += ' ' + (err.hint || ('The last call failed.' + (err.code ? ' (' + err.code + ')' : '')));
  return text;
}

function modelsIdentityStatusLine(status) {
  if (!status) return 'Could not read the status.';
  if (status.state === 'no_pin') return 'No model is set for checking names.';
  if (status.state === 'running') {
    var run = status.run || {};
    return 'Checking ' + (run.done || 0) + ' of ' + (run.planned || 0) + '\u2026';
  }
  var pin = status.pin || {};
  return 'Checking uses ' + pin.provider_id + ' / ' + pin.model_id + (pin.local === false ? ' (not local)' : '') + '. ' +
    (status.pending_low_confidence || 0) + ' names not yet confirmed.';
}

function modelsIdentityPaidConfirmText(pendingCount, estimatedCalls) {
  return 'This model is not local. Checking the ' + pendingCount + ' names not yet confirmed makes about ' + estimatedCalls + ' calls to it.';
}

// Mirrors the server rule: type ollama/mlx/lmstudio, or a base URL whose
// host is loopback, private IPv4, 100.64.0.0/10 or ends in .local. Returns null
// when the row does not carry what the rule needs -- never a guess.
function modelsIdentityIsLocalProvider(provider) {
  if (!provider) return null;
  var type = String(provider.type || '').toLowerCase();
  if (type === 'ollama' || type === 'mlx' || type === 'lmstudio') return true;
  if (typeof provider.base_url !== 'string' || !provider.base_url) return null;
  var m = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@\/]*@)?(\[[^\]]+\]|[^:\/?#]+)/i.exec(provider.base_url);
  if (!m) return null;
  var host = m[1].replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1' || /\.local$/.test(host)) return true;
  var ip = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ip) return false;
  var a = Number(ip[1]);
  var b = Number(ip[2]);
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

// ---------------------------------------------------------------------------
// The names-check model field is the SAME shared picker the
// Chat/Coding/Background rows mount (CtmModelPicker.field, model-picker-field.js)
// over the `task:model_identity` purpose, saved through the one shared helper
// (modelsDefaultsPutChoice, models-defaults.js). This file keeps no option list,
// no <select> and no acknowledgement markup: the field owns its own coding-catalog
// walk, its own paid-route confirmation, and its own "Use paid route" retry.
// ---------------------------------------------------------------------------
var MODELS_IDENTITY_VERIFY_FIELD = null;   // the one mounted field handle
var MODELS_IDENTITY_STORED_CHOICE = null;  // { identity_id, route } | null, from GET /api/models/roles

function _modelsIdentityPicker() {
  if (typeof CtmModelPicker !== 'undefined' && CtmModelPicker && typeof CtmModelPicker.field === 'function') return CtmModelPicker;
  if (typeof window !== 'undefined' && window.CtmModelPicker && typeof window.CtmModelPicker.field === 'function') return window.CtmModelPicker;
  return null;
}

function _modelsIdentityPutChoiceFn() {
  if (typeof modelsDefaultsPutChoice === 'function') return modelsDefaultsPutChoice;
  if (typeof window !== 'undefined' && typeof window.modelsDefaultsPutChoice === 'function') return window.modelsDefaultsPutChoice;
  return null;
}

// The stored choice for the names check: the strict_tasks entry with task
// 'model_identity' of GET /api/models/roles. A row written by the PUT
// carries identity_id + route_mode (route = the registry id when pinned, else
// 'auto'); a legacy row with a registry id but no identity id opens with no
// selection, exactly like _modelsDefaultsStoredChoice in models-defaults.js.
function _modelsIdentityStoredChoiceFromRoles(data) {
  var rows = (data && data.strict_tasks) || [];
  var row = null;
  for (var i = 0; i < rows.length; i++) {
    if (rows[i] && rows[i].task === 'model_identity') { row = rows[i]; break; }
  }
  if (!row || !row.identity_id) return null;
  var registryId = row.registry_id ? String(row.registry_id) : '';
  return { identity_id: String(row.identity_id), route: (row.route_mode === 'pinned' && registryId) ? registryId : 'auto' };
}

function _modelsIdentityFetchStoredChoice() {
  return _modelsIdentityFetchJson('/api/models/roles?token=' + encodeURIComponent(window.state ? window.state.token : ''))
    .then(function(data) { return _modelsIdentityStoredChoiceFromRoles(data); },
      function(/* expected: a Memda hiccup leaves the field on its empty row rather than failing the whole panel */) { return null; });
}

function _modelsIdentityDestroyVerifyField() {
  if (MODELS_IDENTITY_VERIFY_FIELD && typeof MODELS_IDENTITY_VERIFY_FIELD.destroy === 'function') MODELS_IDENTITY_VERIFY_FIELD.destroy();
  MODELS_IDENTITY_VERIFY_FIELD = null;
}

// One choose = ONE write through the shared helper -- never a second PUT here.
// A 409 comes back as { ok:false, needsAck:true, message } and the picker's own
// "Use paid route" re-calls this with opts.acknowledgePaid. On success the verify
// status is re-read and the block re-rendered, exactly as the old choose path did.
function _modelsIdentityMountVerifyField(panel, block, status) {
  var host = block && block.querySelector ? block.querySelector('[data-identity-verify-field]') : null;
  var picker = _modelsIdentityPicker();
  if (!host || !picker) return;
  var pendingCount = (status && status.pending_low_confidence) || 0;
  MODELS_IDENTITY_VERIFY_FIELD = picker.field(host, {
    purpose: 'task:model_identity',
    label: 'Model for checking names',
    value: MODELS_IDENTITY_STORED_CHOICE,
    empty: { label: 'Not set' },
    onChoose: function(choice, opts) {
      var put = _modelsIdentityPutChoiceFn();
      if (!put) return Promise.resolve({ ok: false, message: 'The model save helper is not on this page.' });
      return put('model_identity', choice, {
        acknowledgePaid: !!(opts && opts.acknowledgePaid),
        ackMessage: function(data) { return modelsIdentityPaidConfirmText(pendingCount, data && data.estimated_calls); },
      }).then(function(result) {
        if (result && result.ok) {
          // The field already saved this choice; remember it so the re-render
          // mounts the field on the value that was just stored.
          MODELS_IDENTITY_STORED_CHOICE = choice ? { identity_id: String(choice.identity_id), route: choice.route || 'auto' } : null;
          _modelsIdentityLoadVerifyStatus(panel);
        }
        return result;
      });
    },
  });
}

function _modelsIdentityVerifyBlockHtml(status) {
  var html = '<div data-identity-verify-line style="font-size:11px;color:var(--fg,#c0caf5);">' + escHtml(modelsIdentityStatusLine(status)) + '</div>';
  if (!status) return html;
  if (status.state === 'idle') {
    var summary = modelsIdentityRunSummary(status.run);
    if (summary) html += '<div data-identity-verify-summary style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:2px;">' + escHtml(summary) + '</div>';
    html += '<div style="margin-top:6px;"><button type="button" data-identity-verify-run style="padding:5px 9px;border-radius:5px;border:1px solid var(--border,#414868);background:transparent;color:#7aa2f7;cursor:pointer;font-size:11px;">Verify now</button></div>';
  }
  if (status.state !== 'running') html += '<div data-identity-verify-field style="margin-top:6px;max-width:460px;"></div>';
  return html;
}

function _modelsIdentityVerifyBlock(panel) {
  return panel && panel.querySelector ? panel.querySelector('[data-identity-verify-block]') : null;
}

function _modelsIdentityPanelAlive(panel) {
  return !!panel && document.contains(panel);
}

function _modelsIdentityRenderVerifyBlock(panel, status) {
  var block = _modelsIdentityVerifyBlock(panel);
  if (!block) return;
  // An open field popover is never rebuilt by a host render -- the previous
  // field is destroyed (its button removed, its popover closed) before the block
  // is redrawn and a fresh field mounted.
  _modelsIdentityDestroyVerifyField();
  block.innerHTML = DOMPurify.sanitize(_modelsIdentityVerifyBlockHtml(status), { ADD_ATTR: ['style', 'type', 'data-identity-verify-line', 'data-identity-verify-summary', 'data-identity-verify-run', 'data-identity-verify-field'] });
  var runBtn = block.querySelector('[data-identity-verify-run]');
  if (runBtn) runBtn.addEventListener('click', function() { _modelsIdentityOnVerifyClick(panel, runBtn); });
  if (status && status.state !== 'running') _modelsIdentityMountVerifyField(panel, block, status);
}

function _modelsIdentitySetVerifyLine(panel, text) {
  var block = _modelsIdentityVerifyBlock(panel);
  var line = block && block.querySelector('[data-identity-verify-line]');
  if (line) line.textContent = text;
}

function _modelsIdentityStopPoll() {
  if (MODELS_IDENTITY_POLL_TIMER !== null) {
    clearInterval(MODELS_IDENTITY_POLL_TIMER);
    MODELS_IDENTITY_POLL_TIMER = null;
  }
}

// Exactly one interval exists at a time; it stops when the run ends, when the
// panel leaves the document, or after too many failed reads in a row.
function _modelsIdentityStartPoll(panel) {
  _modelsIdentityStopPoll();
  var failures = 0;
  var reading = false;
  /* deadline-exempt: the verify status poll (MODELS_IDENTITY_POLL_MS, one handle at module scope) stops when the run ends, the panel leaves the document, or after five failed reads; a display refresh, not a recovery/activation deadline */
  var handle = setInterval(function() {
    if (!_modelsIdentityPanelAlive(panel)) { _modelsIdentityStopPoll(); return; }
    if (reading) return;
    reading = true;
    fetchModelIdentityVerifyStatus().then(function(status) {
      reading = false;
      if (MODELS_IDENTITY_POLL_TIMER !== handle) return;
      if (!_modelsIdentityPanelAlive(panel)) { _modelsIdentityStopPoll(); return; }
      failures = 0;
      _modelsIdentityRenderVerifyBlock(panel, status);
      if (status.state !== 'running') {
        _modelsIdentityStopPoll();
        renderPendingIdentityPanel();
      }
    }, function() {
      reading = false;
      if (MODELS_IDENTITY_POLL_TIMER !== handle) return;
      if (!_modelsIdentityPanelAlive(panel)) { _modelsIdentityStopPoll(); return; }
      failures += 1;
      _modelsIdentitySetVerifyLine(panel, 'Could not read the status.');
      if (failures > MODELS_IDENTITY_POLL_MAX_FAILS) _modelsIdentityStopPoll();
    });
  }, MODELS_IDENTITY_POLL_MS);
  MODELS_IDENTITY_POLL_TIMER = handle;
}

function _modelsIdentityLoadVerifyStatus(panel) {
  // The stored names-check choice comes from GET /api/models/roles; without the
  // field's module on the page there is nothing to mount, so the read is skipped.
  var choicePromise = _modelsIdentityPicker() ? _modelsIdentityFetchStoredChoice() : Promise.resolve(null);
  return Promise.all([fetchModelIdentityVerifyStatus(), choicePromise]).then(function(results) {
    if (!_modelsIdentityPanelAlive(panel)) return;
    MODELS_IDENTITY_STORED_CHOICE = results[1];
    var status = results[0];
    _modelsIdentityRenderVerifyBlock(panel, status);
    if (status.state === 'running') _modelsIdentityStartPoll(panel);
    else _modelsIdentityStopPoll();
  }, function() {
    if (_modelsIdentityPanelAlive(panel)) _modelsIdentityRenderVerifyBlock(panel, null);
  });
}

function _modelsIdentityOnVerifyClick(panel, btn) {
  btn.disabled = true;
  return verifyModelIdentities().then(function(data) {
    var status = data && data.status;
    if (!status) return _modelsIdentityLoadVerifyStatus(panel);
    _modelsIdentityRenderVerifyBlock(panel, status);
    if (status.state === 'running') _modelsIdentityStartPoll(panel);
    else if (status.state === 'idle') renderPendingIdentityPanel();
  }).catch(function(err) {
    btn.disabled = false;
    if (typeof toast === 'function') toast('Verify failed: ' + err.message, { type: 'error', key: 'models-identity-verify-failed' });
  });
}

// The write path for the names check is the one shared helper
// (modelsDefaultsPutChoice, models-defaults.js), called from the field's onChoose
// above -- this file keeps no PUT of its own.

// ---------------------------------------------------------------------------
// The policy sentence, applied to every button-group the two host
// files already render (`[data-route-policy-type]` cards on the Models tab,
// `[data-edit-route-policy]` in the Edit-provider modal). The CURRENT policy
// for a group is read straight off its own buttons' `data-route-policy` /
// `data-edit-route-policy` attribute plus which one carries the "active"
// accent background — the same signal a sighted user already reads, so no
// extra DOM or attribute is needed on the host files.
// ---------------------------------------------------------------------------
function _modelsIdentityActivePolicyFromButtons(buttons) {
  for (var i = 0; i < buttons.length; i++) {
    var btn = buttons[i];
    var bg = (btn.style && btn.style.background) || '';
    if (bg && bg !== 'transparent') {
      return btn.getAttribute('data-route-policy') || btn.getAttribute('data-edit-route-policy') || null;
    }
  }
  return null;
}

function _modelsIdentityInjectExplain(container, policy) {
  if (!container || !policy) return;
  var sentence = MODELS_IDENTITY_POLICY_SENTENCES[policy] || '';
  var node = container.querySelector(':scope > [data-route-policy-explain]');
  if (!node) {
    node = document.createElement('div');
    node.setAttribute('data-route-policy-explain', '1');
    node.style.cssText = 'font-size:10px;color:var(--fg-dim,#565f89);margin-top:6px;line-height:1.4;';
    container.appendChild(node);
  }
  node.textContent = sentence;
}

function applyRoutePolicyExplain(root) {
  root = root || document;
  root.querySelectorAll('[data-route-policy-type]').forEach(function(btn) {
    var group = btn.parentElement; // the button row
    var header = group && group.parentElement; // label + button row, `justify-content:space-between`
    if (!header || !header.parentElement) return;
    var buttons = Array.prototype.filter.call(group.children, function(el) { return el.hasAttribute && el.hasAttribute('data-route-policy'); });
    var policy = _modelsIdentityActivePolicyFromButtons(buttons);
    // The sentence goes on the OUTER card, below the header row -- appending
    // it into the header itself would add a third flex item to a
    // `justify-content:space-between` row built for exactly two.
    _modelsIdentityInjectExplain(header.parentElement, policy);
  });
  root.querySelectorAll('[data-edit-route-policy]').forEach(function(btn) {
    var group = btn.parentElement;
    var header = group && group.parentElement;
    if (!header || !header.parentElement) return;
    var buttons = Array.prototype.filter.call(group.children, function(el) { return el.hasAttribute && el.hasAttribute('data-edit-route-policy'); });
    var policy = _modelsIdentityActivePolicyFromButtons(buttons);
    _modelsIdentityInjectExplain(header.parentElement, policy);
  });
}

// ---------------------------------------------------------------------------
// "Also offered via" — for the provider `type` being edited, each model of the maker with its routes.
// ---------------------------------------------------------------------------
// The source is the feed filtered by MAKER, not by "does this provider already carry a
// route for it" -- a maker's own catalog can be served entirely through OTHER connectors, and that case is exactly
// what this block surfaces. Each model lists ALL of its routes (Direct / Portkey · <integration>) with "Use this
// route" (models-makers.js: PUT /api/models/identity/:id/route-pref) and marks the preferred one.
function _modelsIdentityAlsoOfferedViaHtml(feed, providerType) {
  var relevant = ((feed && feed.identities) || []).filter(function(identity) {
    return identity.maker === providerType && (identity.routes || []).some(function(r) { return r.provider_type !== providerType; });
  });
  if (!relevant.length) return '';
  return '<div data-also-offered-via style="border:1px dashed rgba(125,207,255,0.35);border-radius:8px;background:#1a1b26;padding:9px 11px;margin-top:12px;">' +
    '<div style="font-size:10px;color:#7dcfff;text-transform:uppercase;letter-spacing:0.45px;margin-bottom:4px;">Also offered via</div>' +
    relevant.map(function(identity) {
      return '<div style="padding:3px 0;"><span style="font-size:11px;color:var(--fg,#c0caf5);font-weight:600;">' + escHtml(identity.display_name || identity.identity_id) + '</span>' +
        '<div data-identity-routes="' + escHtml(identity.identity_id) + '">' + modelsMakersRoutesHtml(identity) + '</div></div>';
    }).join('') +
  '</div>';
}

// `afterEl` is the element the block mounts directly AFTER (sibling), not a container to append into.
function renderAlsoOfferedVia(afterEl, providerType, feed) {
  if (!afterEl || !afterEl.parentElement) return;
  var existing = afterEl.parentElement.querySelector('[data-also-offered-via]');
  if (existing) existing.remove();
  var html = _modelsIdentityAlsoOfferedViaHtml(feed, providerType);
  if (!html) return;
  var holder = document.createElement('div');
  holder.innerHTML = DOMPurify.sanitize(html, { ADD_ATTR: ['style', 'data-also-offered-via', 'data-identity-routes', 'data-route-row', 'data-route-label', 'data-route-preferred', 'data-route-pref-identity', 'data-route-pref-registry', 'data-route-pref-error'] });
  var block = holder.firstElementChild;
  afterEl.insertAdjacentElement('afterend', block);
  var byId = {};
  (feed.identities || []).forEach(function(identity) { byId[identity.identity_id] = identity; });
  block.querySelectorAll('[data-identity-routes]').forEach(function(container) {
    modelsMakersMountRoutes(container, byId[container.getAttribute('data-identity-routes')]);
  });
}

// Edit-provider modal wiring (that modal's own toggle).
function _modelsIdentityEnhanceEditProviderModal(type) {
  var dialog = document.getElementById('edit-provider-dialog');
  if (!dialog || dialog.dataset.providerType !== type) return;
  fetchModelIdentityFeedByMaker(type).then(function(feed) {
    var current = document.getElementById('edit-provider-dialog');
    if (!current || current !== dialog) return; // a newer dialog replaced this one while we awaited
    // The anchor sits above the credentials block, inside the dialog's visible scroll box.
    var anchor = dialog.querySelector('#edit-provider-offered-anchor');
    if (anchor) renderAlsoOfferedVia(anchor, type, feed);
    applyRoutePolicyExplain(dialog);
  });
}

// ---------------------------------------------------------------------------
// The pending-proposal panel on the Gateways page.
// ---------------------------------------------------------------------------
function _modelsIdentityPendingRowHtml(row) {
  var corrections = row.corrections || [];
  var evidence = corrections.length ? (corrections[corrections.length - 1].proposed_json || '') : '';
  var evidenceList = [];
  try {
    var parsed = JSON.parse(evidence);
    evidenceList = (parsed && parsed.evidence) || [];
  } catch (e) { /* expected: evidence json may be empty/malformed for a row with no verify pass yet */ }
  var evidenceHtml = evidenceList.length
    ? '<div style="font-size:10px;color:var(--fg-dim,#565f89);margin-top:3px;">' + evidenceList.map(function(ev) { return escHtml((ev && ev.kind) + ': ' + (ev && ev.ref)); }).join(' · ') + '</div>'
    : '';
  return '<div data-pending-identity-row="' + escHtml(row.registry_id) + '" style="border:1px solid var(--border,#414868);border-radius:7px;padding:9px 10px;margin-bottom:6px;background:var(--bg,#1a1b26);">' +
    '<div style="display:flex;justify-content:space-between;gap:8px;align-items:flex-start;">' +
      '<div style="min-width:0;">' +
        '<div style="font-size:12px;color:var(--fg,#c0caf5);"><strong>' + escHtml(row.model_id || row.registry_id) + '</strong> (' + escHtml(row.provider_type || '') + ')</div>' +
        '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:2px;">proposed → ' + escHtml(row.identity_id || 'unlinked') + ' · confidence ' + escHtml(String(row.confidence != null ? row.confidence : '')) + '</div>' +
        evidenceHtml +
      '</div>' +
      '<div style="display:flex;gap:6px;flex-shrink:0;">' +
        '<button type="button" data-pending-confirm="' + escHtml(row.registry_id) + '" style="padding:4px 9px;border-radius:5px;border:1px solid rgba(158,206,106,0.45);background:transparent;color:#9ece6a;cursor:pointer;font-size:11px;">Confirm</button>' +
        '<button type="button" data-pending-reject="' + escHtml(row.registry_id) + '" style="padding:4px 9px;border-radius:5px;border:1px solid rgba(247,118,142,0.45);background:transparent;color:#f7768e;cursor:pointer;font-size:11px;">Reject</button>' +
      '</div>' +
    '</div>' +
  '</div>';
}

function _modelsIdentityPendingPanelHtml(rows) {
  return '<section data-pending-identity-panel style="margin-top:16px;">' +
    '<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:8px;">' +
      '<span style="font-size:14px;font-weight:700;color:var(--fg,#c0caf5);">Pending identity proposals</span>' +
      '<div style="display:flex;gap:6px;">' +
        '<button type="button" data-rebuild-identities style="padding:5px 9px;border-radius:5px;border:1px solid var(--border,#414868);background:transparent;color:#7aa2f7;cursor:pointer;font-size:11px;">Rebuild identities</button>' +
      '</div>' +
    '</div>' +
    '<div data-identity-verify-block style="margin-bottom:10px;"></div>' +
    '<div data-pending-identity-rows>' +
      (rows.length ? rows.map(_modelsIdentityPendingRowHtml).join('') : '<div style="font-size:11px;color:var(--fg-dim,#565f89);">No proposals awaiting review.</div>') +
    '</div>' +
  '</section>';
}

function _modelsIdentityWirePendingPanel(panel) {
  var rowsHolder = panel.querySelector('[data-pending-identity-rows]');
  panel.querySelectorAll('[data-pending-confirm]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      var registryId = btn.getAttribute('data-pending-confirm');
      confirmModelIdentityProposal(registryId).then(function() {
        var row = rowsHolder.querySelector('[data-pending-identity-row="' + CSS.escape(registryId) + '"]');
        if (row) row.remove();
        fetchModelIdentityFeed(true);
      }).catch(function(err) { if (typeof toast === 'function') toast('Confirm failed: ' + err.message, { type: 'error', key: 'models-identity-confirm-failed' }); });
    });
  });
  panel.querySelectorAll('[data-pending-reject]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      var registryId = btn.getAttribute('data-pending-reject');
      rejectModelIdentityProposal(registryId).then(function() {
        var row = rowsHolder.querySelector('[data-pending-identity-row="' + CSS.escape(registryId) + '"]');
        if (row) row.remove();
        fetchModelIdentityFeed(true);
      }).catch(function(err) { if (typeof toast === 'function') toast('Reject failed: ' + err.message, { type: 'error', key: 'models-identity-reject-failed' }); });
    });
  });
  var rebuildBtn = panel.querySelector('[data-rebuild-identities]');
  if (rebuildBtn) rebuildBtn.addEventListener('click', function() {
    rebuildBtn.disabled = true;
    rebuildModelIdentities().then(function() { return renderPendingIdentityPanel(); }).finally(function() { rebuildBtn.disabled = false; });
  });
  _modelsIdentityLoadVerifyStatus(panel);
}

// Renders/refreshes the pending panel as a sibling right after the existing
// `#models-gateways-section` container -- no new markup in index.html.
function renderPendingIdentityPanel() {
  var host = document.getElementById('models-gateways-section');
  if (!host || !host.parentElement) return Promise.resolve();
  return fetchModelIdentityPending().then(function(data) {
    var rows = (data && data.proposals) || [];
    var existing = host.parentElement.querySelector('[data-pending-identity-panel]');
    if (existing) existing.remove();
    _modelsIdentityStopPoll();
    var holder = document.createElement('div');
    holder.innerHTML = DOMPurify.sanitize(_modelsIdentityPendingPanelHtml(rows), { ADD_ATTR: ['style', 'data-pending-identity-panel', 'data-pending-identity-rows', 'data-pending-identity-row', 'data-pending-confirm', 'data-pending-reject', 'data-rebuild-identities', 'data-identity-verify-block'] });
    var panel = holder.firstElementChild;
    host.insertAdjacentElement('afterend', panel);
    _modelsIdentityWirePendingPanel(panel);
  }).catch(function() { /* expected: best-effort panel, a Memda hiccup must not break the Gateways page */ });
}

// ---------------------------------------------------------------------------
// Identity-grouped picker options.
// ---------------------------------------------------------------------------
// The worker picker (models-tab.js
// `_delegatedWorkerRouteOptions`). Returns the SAME {value, label, selected}
// shape the host file's fallback builds, grouped by identity so the
// caller's <optgroup>-free HTML join still reads as grouped (labels carry
// the identity name once per group). Grouping reads `model.identity_id` /
// `model.identity_display_name` straight off each registry row -- the
// SERVER stamps those via a model_identity_map join (http/model-admin.js)
// on the same `models` array this function already receives, so this no
// longer depends on the unfiltered identity feed (which, by design, never
// carries `routes[]` and therefore could never group anything).
function buildWorkerRouteOptions(providers, models, selectedModelRegistryId, builtInRoute) {
  var out = [{ value: '', label: (builtInRoute && builtInRoute.label) || 'Vendor default', selected: !selectedModelRegistryId }];
  var seenGroup = {};
  (providers || []).filter(function(p) { return p && p.enabled !== false && p.enabled !== 0; }).forEach(function(provider) {
    var providerId = String(provider.id || '');
    if (!providerId) return;
    var providerName = provider.name || (typeof _providerTypeName === 'function' ? _providerTypeName(provider.type) : provider.type);
    (models || []).filter(function(m) { return m && String(m.provider_id) === providerId && m.enabled !== false && m.enabled !== 0; }).forEach(function(model) {
      var groupLabel = model.identity_display_name || model.identity_id || '';
      var prefix = (groupLabel && !seenGroup[groupLabel]) ? '[' + groupLabel + '] ' : '';
      seenGroup[groupLabel] = true;
      out.push({
        value: providerId + '|' + model.id,
        label: prefix + providerName + ' · ' + (model.model_id || model.display_name || model.id),
        selected: !!selectedModelRegistryId && String(model.id) === String(selectedModelRegistryId),
      });
    });
  });
  return out;
}

// ---------------------------------------------------------------------------
// Wiring: wrap the existing global render functions rather than editing
// models-tab.js / models-providers.js / models-gateways.js bodies (those
// three stay exactly at their current line count).
// ---------------------------------------------------------------------------
(function wireModelsIdentity() {
  if (typeof window === 'undefined') return;

  if (typeof window.showModelProviderEditDialog === 'function') {
    var _origShowEditDialog = window.showModelProviderEditDialog;
    window.showModelProviderEditDialog = function(type) {
      var result = _origShowEditDialog.apply(this, arguments);
      _modelsIdentityEnhanceEditProviderModal(String(type || '').trim().toLowerCase());
      return result;
    };
  }

  if (typeof window.renderModelProviders === 'function') {
    var _origRenderModelProviders = window.renderModelProviders;
    window.renderModelProviders = function() {
      var result = _origRenderModelProviders.apply(this, arguments);
      applyRoutePolicyExplain(document.getElementById('models-providers-grid') || document);
      return result;
    };
  }

  if (typeof window.renderModelGateways === 'function') {
    var _origRenderModelGateways = window.renderModelGateways;
    window.renderModelGateways = function() {
      var result = _origRenderModelGateways.apply(this, arguments);
      renderPendingIdentityPanel();
      return result;
    };
  }

  // The worker picker groups straight off `models[].identity_id`
  // -- no feed fetch, no cold-cache fallback needed,
  // so every render is grouped from the first paint.
  if (typeof window._delegatedWorkerRouteOptions === 'function') {
    window._delegatedWorkerRouteOptions = function(providers, models, selectedModelRegistryId) {
      var builtIn = (typeof _delegatedWorkerVendorOption === 'function') ? _delegatedWorkerVendorOption() : { label: 'Vendor default' };
      return buildWorkerRouteOptions(providers, models, selectedModelRegistryId, builtIn);
    };
  }
})();

window.ModelsIdentity = {
  fetchFeed: fetchModelIdentityFeed,
  fetchFeedByMaker: fetchModelIdentityFeedByMaker,
  fetchPending: fetchModelIdentityPending,
  confirm: confirmModelIdentityProposal,
  reject: rejectModelIdentityProposal,
  rebuild: rebuildModelIdentities,
  applyRoutePolicyExplain: applyRoutePolicyExplain,
  renderAlsoOfferedVia: renderAlsoOfferedVia,
  renderPendingPanel: renderPendingIdentityPanel,
  fetchVerifyStatus: fetchModelIdentityVerifyStatus,
  statusLine: modelsIdentityStatusLine,
  runSummary: modelsIdentityRunSummary,
  paidConfirmText: modelsIdentityPaidConfirmText,
  isLocalProvider: modelsIdentityIsLocalProvider,
  mountVerifyBlock: _modelsIdentityLoadVerifyStatus,
  buildWorkerRouteOptions: buildWorkerRouteOptions,
  POLICY_SENTENCES: MODELS_IDENTITY_POLICY_SENTENCES,
};
