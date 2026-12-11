'use strict';
(function() {
const SETUP = {};

var _setupInitVisit = null;
var _activeSetupTab = 'integrations';
var _selectedProvider = 'anthropic';
var _mcpPort = 3457;
var _embedProvidersCache = null;
var _embedRefreshTimer = null;
var _connectedServicesRefreshTimer = null;
var _isConfigured = false;
var _setupTabsBound = false;
var _providerPickerBound = false;
var _pcardAccordionBound = false;
var _setupMemoryCaptureBound = false;
var _setupMemoryCaptureTimer = null;
var _retiredSetupTabs = new Set(['provider']);
var _setupTempMemory = {
  activeTab: 'integrations',
  values: null,
  details: null,
  scroll: null,
  selectedProvider: null,
  selectedPhoneAccessMethod: null,
  phoneAccessMethodTouched: false,
  pendingRestore: false,
  capturedAt: 0,
};
var _microsoftSetupInFlight = false;
var _microsoftProgressPollTimer = null;
var _microsoftProbeInFlight = false;
var _microsoftLoginCheckInFlight = false;
var _microsoftTunnelProbe = null;
var _lastPhoneAdminHealth = null;
var _phoneHealthTimer = null;
// Pending pairing requests drive the Phones card pill ("k waiting").
var _pendingPairingRequestCount = 0;
// Dev Tunnels sign-in account type. GitHub sign-ins expire on an hours-to-days
// scale and break the tunnel until re-login; Microsoft accounts refresh silently.
// Resolution: explicit user choice (persisted) > server's last-used provider >
// 'microsoft' (recommended default).
var _microsoftLoginProviderChoice = '';
try { _microsoftLoginProviderChoice = localStorage.getItem('ctm-ms-login-provider') || ''; } catch { /* expected: privacy mode may deny localStorage reads */ }

function _msLoginProvider() {
  var ms = (_lastNetworkSettings || {}).microsoft_dev_tunnel || {};
  var observed = (ms.managed_tunnel && ms.managed_tunnel.login && ms.managed_tunnel.login.provider)
    || (ms.signed_in && ms.login_provider);
  if (observed === 'microsoft' || observed === 'github') return observed;
  if (_microsoftLoginProviderChoice === 'microsoft' || _microsoftLoginProviderChoice === 'github') {
    return _microsoftLoginProviderChoice;
  }
  if (ms.login_provider === 'github' || ms.login_provider === 'microsoft') return ms.login_provider;
  return 'microsoft';
}

function _msProviderLabel(provider) {
  return (provider || _msLoginProvider()) === 'github' ? 'GitHub' : 'Microsoft';
}

function _renderMicrosoftLoginProvider() {
  var provider = _msLoginProvider();
  var msBtn = document.getElementById('setup-ms-provider-microsoft');
  var ghBtn = document.getElementById('setup-ms-provider-github');
  if (msBtn) {
    msBtn.setAttribute('aria-pressed', provider === 'microsoft' ? 'true' : 'false');
    msBtn.disabled = _microsoftSetupInFlight;
  }
  if (ghBtn) {
    ghBtn.setAttribute('aria-pressed', provider === 'github' ? 'true' : 'false');
    ghBtn.disabled = _microsoftSetupInFlight;
  }
}

function setMicrosoftLoginProvider(provider) {
  if (provider !== 'microsoft' && provider !== 'github') return;
  var previous = _msLoginProvider();
  _microsoftLoginProviderChoice = provider;
  try { localStorage.setItem('ctm-ms-login-provider', provider); } catch { /* expected: privacy mode may deny localStorage writes */ }
  _renderMicrosoftLoginProvider();
  _renderMicrosoftDeviceCodeChoice(_lastNetworkSettings || {});
  var ms = (_lastNetworkSettings || {}).microsoft_dev_tunnel || {};
  if (provider !== previous && ms.signed_in) {
    _setMicrosoftActionStatus('Next sign-in will use a ' + _msProviderLabel(provider) + ' account. Click "Use Different Account" to switch now.', '');
  }
}

// Human-readable "what happened last" line from the managed host_events ring
// buffer (drop diagnosis: credential expiry vs relay disconnects).
function _msLastHostEventText(events) {
  if (!Array.isArray(events) || !events.length) return '';
  var ev = events[events.length - 1];
  if (!ev || !ev.type) return '';
  var labels = {
    credential_expired: 'Dev Tunnels sign-in expired',
    auth_failure: 'tunnel authorization failed',
    connection_lost: 'tunnel relay connection lost',
    reconnected: 'tunnel relay reconnected',
    signed_in: 'Dev Tunnels signed in',
    host_started: 'tunnel started',
    tunnel_offline: 'tunnel went offline',
    tunnel_error: 'tunnel reported an error',
  };
  var what = labels[ev.type] || String(ev.type).replace(/_/g, ' ');
  var when = ev.at ? new Date(ev.at).toLocaleString() : '';
  return 'Last event: ' + what + (when ? ' (' + when + ').' : '.');
}

async function tryOtherMicrosoftLoginProvider() {
  var other = _msLoginProvider() === 'github' ? 'microsoft' : 'github';
  setMicrosoftLoginProvider(other);
  var btn = document.getElementById('setup-ms-login-try-other');
  if (btn) { btn.disabled = true; btn.textContent = 'Starting...'; }
  try {
    await _postMicrosoftTunnelLogin(true, { forceNew: true });
    _setMicrosoftActionStatus(_msProviderLabel(other) + ' sign-in started. Enter the displayed code on the ' + _msProviderLabel(other) + ' page.', 'ok');
  } catch (e) {
    _setMicrosoftActionStatus(e.message || 'Could not start ' + _msProviderLabel(other) + ' sign-in', 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}
// Dev Tunnel default is app-gated ("ctm_authenticated"): the URL is reachable and
// CTM's own passkey + device-token auth is the gate. This is the only mode the
// phone PWA/WebSocket can use — Dev Tunnels "private" mode uses an interactive
// edge sign-in that a PWA's fetch/WebSocket can't follow. Private is an explicit
// opt-in (and is migrated back to app-gated on headless restart by the backend).
var _microsoftTunnelAccessMode = 'ctm_authenticated';
var _microsoftTunnelAccessModeTouched = false;
var _activeDeviceClaim = null;
var _recommendedPhoneCopiedValue = '';
var _recommendedPhoneCopiedUntil = 0;
var _recommendedPhoneCopyTimer = null;
var _deviceClaimScopeUpdateTimer = null;
var _deviceClaimScopeUpdateSeq = 0;
var _deviceScopeControlsBound = false;
var _deviceLabelPersistTimer = null;
var _deviceLabelUserTouched = false;
var _lastPersistedDeviceLabel = '';
var _deviceLabelSaveInFlight = null;
var _deviceLabelQueuedValue = null;
var _deviceLabelLifecycleBound = false;
var _deviceScopePersistTimer = null;
var _deviceScopeUserTouched = false;
var _lastPersistedDeviceScopesKey = '';
var _deviceScopeLifecycleBound = false;
var _pairingRequestsPollTimer = null;
// ── Go-Live Wizard ────────────────────────────────────────────
var _golivePollTimer = null;
var _goliveToggleBound = false;
var _goliveLoaded = false;
var _goliveStepBusy = Object.create(null);
var _goliveLastSteps = [];
var _goliveLastPeers = [];
var _goliveDeviceCodeState = { code: '', issuedAtMs: 0 };
var _goliveCountdownTimer = null;
var DEVICE_LABEL_SETTING_KEY = 'ui_setup_device_label';
var DEVICE_SCOPE_SETTING_KEY = 'ui_setup_device_scopes';
var DEVICE_SCOPE_VALUES = ['read', 'respond', 'create', 'admin'];
var DEFAULT_DEVICE_SCOPES = ['read', 'respond'];
var DEFAULT_DEVICE_LABEL = 'Owner iPhone';

// ── Toast (delegates to dashboard's showToast) ──────────────────────
function setupToast(msg, type) {
  if (typeof showToast === 'function') {
    var color = type === 'error' ? 'var(--red, #f7768e)'
      : type === 'warning' ? 'var(--yellow, #e0af68)'
      : 'var(--green, #9ece6a)';
    var prefix = type === 'error' ? '\u2715 ' : type === 'warning' ? '\u26a0 ' : '\u2713 ';
    showToast(prefix + msg, color, 3500);
  }
}

function _reportSetupPollError(scope, error) {
  window.ClientErrors.report('setup-poll:' + scope, error);
  return error && error.message ? error.message : String(error || 'poll failed');
}

function _setupPollTimeoutText(message, lastError) {
  return lastError ? message + ' Last error: ' + lastError : message;
}

function _setupPollTimedOut(attempts, maxAttempts) {
  return Number(attempts || 0) > Number(maxAttempts || 0);
}

function _normalizeSetupDeviceLabel(label) {
  var clean = String(label || '').trim().replace(/\s+/g, ' ');
  return clean || DEFAULT_DEVICE_LABEL;
}

function _deviceLabelInput() {
  return document.getElementById('setup-device-label');
}

function _applyPersistedDeviceLabel(label, options) {
  var input = _deviceLabelInput();
  if (!input) return;
  var clean = _normalizeSetupDeviceLabel(label);
  var opts = options || {};
  // Browser reloads can restore focus to this field before setup status
  // returns. Focus alone is not an edit; only protect text typed in the
  // current page lifetime.
  if (opts.force || !_deviceLabelUserTouched) {
    input.value = clean;
  }
  _lastPersistedDeviceLabel = clean;
}

async function _writeDeviceLabelSetting(label) {
  var clean = _normalizeSetupDeviceLabel(label);
  if (clean === _lastPersistedDeviceLabel) return clean;
  var body = {};
  body[DEVICE_LABEL_SETTING_KEY] = clean;
  var headers = { 'Content-Type': 'application/json' };
  if (typeof state !== 'undefined' && state && state.clientId) headers['X-CTM-Client-Id'] = state.clientId;
  var r = await fetch('/api/settings', {
    method: 'PUT',
    headers: headers,
    body: JSON.stringify(body),
  });
  var d = await r.json().catch(function() { return {}; });
  if (!r.ok || d.busy || d.error) throw new Error(d.error || 'Phone label save failed');
  _lastPersistedDeviceLabel = clean;
  return clean;
}

function _queueDeviceLabelSave(label) {
  var clean = _normalizeSetupDeviceLabel(label);
  _deviceLabelQueuedValue = clean;

  if (_deviceLabelSaveInFlight) return _deviceLabelSaveInFlight;

  function runNext() {
    var next = _deviceLabelQueuedValue;
    _deviceLabelQueuedValue = null;
    if (!next || next === _lastPersistedDeviceLabel) {
      _deviceLabelSaveInFlight = null;
      return Promise.resolve(_lastPersistedDeviceLabel || next || DEFAULT_DEVICE_LABEL);
    }
    _deviceLabelSaveInFlight = _writeDeviceLabelSetting(next)
      .catch(function(e) {
        _setDeviceError(e.message || 'Phone label save failed');
        throw e;
      })
      .finally(function() {
        _deviceLabelSaveInFlight = null;
        if (_deviceLabelQueuedValue && _deviceLabelQueuedValue !== _lastPersistedDeviceLabel) {
          runNext();
        }
      });
    return _deviceLabelSaveInFlight;
  }

  return runNext();
}

function _persistDeviceLabel(label, options) {
  var opts = options || {};
  var clean = _normalizeSetupDeviceLabel(label);
  if (opts.immediate) {
    clearTimeout(_deviceLabelPersistTimer);
    _deviceLabelPersistTimer = null;
    return _queueDeviceLabelSave(clean);
  }
  clearTimeout(_deviceLabelPersistTimer);
  _deviceLabelPersistTimer = setTimeout(function() {
    _queueDeviceLabelSave(clean).catch(function() {});
  }, 150);
  return Promise.resolve(clean);
}

function _flushDeviceLabelOnPageHide() {
  if (!_deviceLabelUserTouched) return;
  var clean = _deviceLabelValue();
  var body = {};
  body[DEVICE_LABEL_SETTING_KEY] = clean;
  try {
    fetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      keepalive: true,
    }).catch(function() {});
  } catch { /* best effort during unload */ }
}

function initDeviceLabelLifecycle() {
  if (_deviceLabelLifecycleBound) return;
  _deviceLabelLifecycleBound = true;
  window.addEventListener('pagehide', _flushDeviceLabelOnPageHide);
}

async function loadDeviceLabelSetting() {
  try {
    var r = await fetch('/api/settings?key=' + encodeURIComponent(DEVICE_LABEL_SETTING_KEY));
    var d = await r.json();
    if (!r.ok || d.busy) return;
    if (d && d.value) _applyPersistedDeviceLabel(d.value);
  } catch { /* setup status also carries this value */ }
}

function _normalizeDeviceScopes(scopes) {
  var raw = Array.isArray(scopes) ? scopes : String(scopes || '').split(',');
  var seen = {};
  raw.forEach(function(item) {
    var scope = String(item || '').trim().toLowerCase();
    if (DEVICE_SCOPE_VALUES.indexOf(scope) >= 0) seen[scope] = true;
  });
  if (seen.admin) {
    DEVICE_SCOPE_VALUES.forEach(function(scope) { seen[scope] = true; });
  }
  var out = DEVICE_SCOPE_VALUES.filter(function(scope) { return !!seen[scope]; });
  return out.length ? out : DEFAULT_DEVICE_SCOPES.slice();
}

function _applyPersistedDeviceScopes(scopes, options) {
  var normalized = _normalizeDeviceScopes(scopes);
  var opts = options || {};
  if (opts.force || !_deviceScopeUserTouched) {
    var selected = {};
    normalized.forEach(function(scope) { selected[scope] = true; });
    document.querySelectorAll('#setup-device-card [data-device-scope]').forEach(function(cb) {
      cb.checked = !!selected[cb.getAttribute('data-device-scope')];
    });
    _normalizeDeviceScopeCheckboxes();
  }
  _lastPersistedDeviceScopesKey = _scopeKey(normalized);
  if (!_deviceClaimVisible()) {
    _setDeviceScopeStatus('Selected permissions for the next QR: ' + _scopeListText(_selectedDeviceScopes()) + '.', '');
  }
}

async function _writeDeviceScopeSetting(scopes) {
  var normalized = _normalizeDeviceScopes(scopes);
  var key = _scopeKey(normalized);
  if (key === _lastPersistedDeviceScopesKey) return normalized;
  var body = {};
  body[DEVICE_SCOPE_SETTING_KEY] = normalized;
  var headers = { 'Content-Type': 'application/json' };
  if (typeof state !== 'undefined' && state && state.clientId) headers['X-CTM-Client-Id'] = state.clientId;
  var r = await fetch('/api/settings', {
    method: 'PUT',
    headers: headers,
    body: JSON.stringify(body),
  });
  var d = await r.json().catch(function() { return {}; });
  if (!r.ok || d.busy || d.error) throw new Error(d.error || 'Phone permission save failed');
  _lastPersistedDeviceScopesKey = key;
  return normalized;
}

function _persistDeviceScopes(scopes, options) {
  var opts = options || {};
  var normalized = _normalizeDeviceScopes(scopes);
  if (opts.immediate) {
    clearTimeout(_deviceScopePersistTimer);
    _deviceScopePersistTimer = null;
    return _writeDeviceScopeSetting(normalized);
  }
  clearTimeout(_deviceScopePersistTimer);
  _deviceScopePersistTimer = setTimeout(function() {
    _writeDeviceScopeSetting(normalized).catch(function(e) {
      _setDeviceError(e.message || 'Phone permission save failed');
    });
  }, 150);
  return Promise.resolve(normalized);
}

function _flushDeviceScopesOnPageHide() {
  if (!_deviceScopeUserTouched) return;
  var body = {};
  body[DEVICE_SCOPE_SETTING_KEY] = _selectedDeviceScopes();
  try {
    fetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      keepalive: true,
    }).catch(function() {});
  } catch { /* best effort during unload */ }
}

function initDeviceScopeLifecycle() {
  if (_deviceScopeLifecycleBound) return;
  _deviceScopeLifecycleBound = true;
  window.addEventListener('pagehide', _flushDeviceScopesOnPageHide);
}

async function loadDeviceScopeSetting() {
  try {
    var r = await fetch('/api/settings?key=' + encodeURIComponent(DEVICE_SCOPE_SETTING_KEY));
    var d = await r.json();
    if (!r.ok || d.busy) return;
    if (d && d.value) _applyPersistedDeviceScopes(d.value);
    else _lastPersistedDeviceScopesKey = _scopeKey(_selectedDeviceScopes());
  } catch {
    _lastPersistedDeviceScopesKey = _scopeKey(_selectedDeviceScopes());
  }
}

// ── Tab navigation ──────────────────────────────────────────────────
function _setSetupActiveTab(target) {
  if (!target || _retiredSetupTabs.has(target)) target = 'integrations';
  if (!document.getElementById('setup-section-' + target)) target = 'integrations';
  _activeSetupTab = target;
  _setupTempMemory.activeTab = target;
  var tabs = document.querySelectorAll('#setup-panel .setup-tab');
  tabs.forEach(function(t) {
    var active = t.dataset.tab === target;
    t.style.background = '';
    t.style.color = '';
    t.classList.toggle('active', active);
  });
  document.querySelectorAll('#setup-panel .setup-section').forEach(function(p) {
    p.style.display = p.id === 'setup-section-' + target ? '' : 'none';
  });
  // Tell the Mac-permissions tab which tab is active so it polls only while it is visible.
  if (window.MacPermissions && typeof window.MacPermissions.onSetupTabChange === 'function') {
    try { window.MacPermissions.onSetupTabChange(target); } catch { /* expected: the mac-permissions hook is optional */ }
  }
  if (target === 'backups' && typeof window.loadBackupsData === 'function') {
    window.loadBackupsData();
  }
}

function _setupTabFromLocation() {
  var hash = (window.location.hash || '').replace(/^#/, '');
  if (hash === 'devices' || hash === 'setup-access' || hash === 'setup-devices') return 'access';
  if (hash === 'backups') return 'backups';
  if (hash.indexOf('setup&') === 0) {
    var parts = hash.split('&');
    for (var i = 1; i < parts.length; i++) {
      var eq = parts[i].indexOf('=');
      if (eq > 0 && parts[i].slice(0, eq) === 'tab') return decodeURIComponent(parts[i].slice(eq + 1));
    }
  }
  return '';
}

function _initialSetupTab() {
  var target = _setupTabFromLocation() || _setupTempMemory.activeTab || _activeSetupTab || 'integrations';
  return _retiredSetupTabs.has(target) ? 'integrations' : target;
}

function _setupFieldKey(el) {
  if (!el || !el.tagName) return '';
  if (el.id) return 'id:' + el.id;
  var authRadio = el.getAttribute && el.getAttribute('data-auth-radio');
  if (authRadio) return 'data-auth-radio:' + authRadio;
  var toggle = el.getAttribute && el.getAttribute('data-toggle');
  if (toggle) return 'data-toggle:' + toggle;
  if (el.name) return 'name:' + el.name + ':value:' + String(el.value || '');
  return '';
}

function _querySetupFieldByKey(key) {
  if (!key) return null;
  if (key.indexOf('id:') === 0) return document.getElementById(key.slice(3));
  if (typeof CSS === 'undefined' || !CSS.escape) return null;
  if (key.indexOf('data-auth-radio:') === 0) {
    return document.querySelector('#setup-panel [data-auth-radio="' + CSS.escape(key.slice('data-auth-radio:'.length)) + '"]');
  }
  if (key.indexOf('data-toggle:') === 0) {
    return document.querySelector('#setup-panel [data-toggle="' + CSS.escape(key.slice('data-toggle:'.length)) + '"]');
  }
  if (key.indexOf('name:') === 0) {
    var parts = key.slice(5).split(':value:');
    return document.querySelector('#setup-panel [name="' + CSS.escape(parts[0] || '') + '"][value="' + CSS.escape(parts[1] || '') + '"]');
  }
  return null;
}

function captureSetupTempState(options) {
  var opts = options || {};
  var panel = document.getElementById('setup-panel');
  if (!panel) return;
  var values = {};
  panel.querySelectorAll('input, textarea, select').forEach(function(el) {
    var key = _setupFieldKey(el);
    if (!key) return;
    var type = String(el.type || '').toLowerCase();
    values[key] = (type === 'checkbox' || type === 'radio')
      ? { checked: !!el.checked }
      : { value: el.value };
  });
  var details = {};
  panel.querySelectorAll('details[id]').forEach(function(el) {
    details[el.id] = !!el.open;
  });
  var scroll = {};
  panel.querySelectorAll('.setup-section[id], #setup-panel').forEach(function(el) {
    if (el.id) scroll[el.id] = Number(el.scrollTop || 0);
  });
  _setupTempMemory = {
    activeTab: _activeSetupTab || _setupTempMemory.activeTab || 'integrations',
    values: values,
    details: details,
    scroll: scroll,
    selectedProvider: _selectedProvider,
    selectedPhoneAccessMethod: typeof _selectedPhoneAccessMethod !== 'undefined' ? _selectedPhoneAccessMethod : null,
    phoneAccessMethodTouched: typeof _phoneAccessMethodTouched !== 'undefined' ? !!_phoneAccessMethodTouched : false,
    pendingRestore: Object.prototype.hasOwnProperty.call(opts, 'pendingRestore') ? !!opts.pendingRestore : true,
    capturedAt: Date.now(),
  };
}

function restoreSetupTempState(options) {
  var opts = options || {};
  var memory = _setupTempMemory || {};
  if (!memory.values && !memory.details && !memory.activeTab) return;
  if (memory.activeTab) _setSetupActiveTab(memory.activeTab);
  if (memory.selectedProvider) _selectedProvider = memory.selectedProvider;
  if (memory.selectedPhoneAccessMethod) {
    _selectedPhoneAccessMethod = memory.selectedPhoneAccessMethod;
    _phoneAccessMethodTouched = !!memory.phoneAccessMethodTouched;
    if (typeof _renderAccessMethodSelection === 'function') _renderAccessMethodSelection(_lastNetworkSettings || {});
    if (typeof _applySelectedPhoneOrigin === 'function') _applySelectedPhoneOrigin(_lastNetworkSettings || {}, false);
  }
  Object.keys(memory.values || {}).forEach(function(key) {
    var el = _querySetupFieldByKey(key);
    var stored = memory.values[key];
    if (!el || !stored) return;
    if (key === 'id:setup-device-origin'
      && _selectedPhoneAccessMethod === 'microsoft'
      && typeof _microsoftTunnelOrigin === 'function'
      && _microsoftTunnelOrigin(_lastNetworkSettings || {})) {
      return;
    }
    if (Object.prototype.hasOwnProperty.call(stored, 'checked')) {
      el.checked = !!stored.checked;
    } else if (Object.prototype.hasOwnProperty.call(stored, 'value')) {
      el.value = stored.value;
    }
  });
  Object.keys(memory.details || {}).forEach(function(id) {
    var el = document.getElementById(id);
    if (el && el.tagName === 'DETAILS') el.open = !!memory.details[id];
  });
  Object.keys(memory.scroll || {}).forEach(function(id) {
    var el = document.getElementById(id);
    if (el) el.scrollTop = memory.scroll[id] || 0;
  });
  if (memory.selectedPhoneAccessMethod && typeof _applySelectedPhoneOrigin === 'function') {
    _applySelectedPhoneOrigin(_lastNetworkSettings || {}, _selectedPhoneAccessMethod === 'microsoft');
  }
  if (opts.final) memory.pendingRestore = false;
}

function _restoreSetupTempStateSoon() {
  if (!_setupTempMemory || !_setupTempMemory.pendingRestore) return;
  // Show the draft at once; SETUP.init's Promise.allSettled continuation is the
  // only place that finalizes, after every loader has settled.
  restoreSetupTempState();
}

function initSetupTempMemoryCapture() {
  if (_setupMemoryCaptureBound) return;
  var panel = document.getElementById('setup-panel');
  if (!panel) return;
  _setupMemoryCaptureBound = true;
  function scheduleCapture() {
    clearTimeout(_setupMemoryCaptureTimer);
    _setupMemoryCaptureTimer = setTimeout(function() {
      captureSetupTempState({ pendingRestore: !!(_setupTempMemory && _setupTempMemory.pendingRestore) });
    }, 50);
  }
  panel.addEventListener('input', scheduleCapture, true);
  panel.addEventListener('change', scheduleCapture, true);
  panel.addEventListener('toggle', scheduleCapture, true);
}

function initSetupTabs() {
  if (_setupTabsBound) return;
  _setupTabsBound = true;
  var tabs = document.querySelectorAll('#setup-panel .setup-tab');
  tabs.forEach(function(tab) {
    // A tab built after init (the Mac-permissions module sets this flag) already owns its click.
    if (tab.__setupTabBound) return;
    tab.__setupTabBound = true;
    tab.addEventListener('click', function() {
      var target = tab.dataset.tab;
      _setSetupActiveTab(target);
    });
  });
}

// ── Provider picker ─────────────────────────────────────────────────
// ── Provider toggle cards ────────────────────────────────────────
// Wires up the per-provider .pcard elements: toggles, default star,
// auth-method radio sub-cards, Save/Test/Refresh buttons. Replaces the
// old single-picker initProviderPicker.

function _keyInputIdFor(type) {
  return type === 'anthropic' ? 'setup-api-key'
    : type === 'openai' ? 'setup-openai-key'
    : type === 'google' ? 'setup-google-key'
    : type === 'deepseek' ? 'setup-deepseek-key'
    : type === 'moonshot' ? 'setup-moonshot-key'
    : type === 'zai' ? 'setup-zai-key'
    : type === 'typesafe' ? 'setup-typesafe-key' : null;
}

function initProviderPicker() {
  if (_providerPickerBound) return;
  _providerPickerBound = true;

  // Toggle on/off
  document.querySelectorAll('#setup-panel input[data-toggle]').forEach(function(cb) {
    cb.addEventListener('change', async function() {
      var type = cb.getAttribute('data-toggle');
      var body = document.querySelector('#setup-panel [data-body="' + CSS.escape(type) + '"]');
      if (body) body.style.display = cb.checked ? '' : 'none';
      // Persist toggle (no required api_key on disable; key field stays as-is)
      await fetch('/api/setup/save-provider', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: type, enabled: cb.checked }),
      }).catch(function() { /* surface via health dashboard refresh */ });
      if (cb.checked && type === 'ollama') checkOllamaStatus();
      if (cb.checked) loadModels(type);
      loadHealthDashboard();
    });
  });

  // Auth-method radios — switch active method, persist immediately. DELEGATED on `change`
  // (which bubbles) so plugin-contributed rows rendered after init behave identically.
  document.addEventListener('change', async function(e) {
    var radio = e.target && e.target.matches && e.target.matches('#setup-panel input[data-auth-radio]') ? e.target : null;
    if (!radio || !radio.checked) return;
    var parts = radio.getAttribute('data-auth-radio').split(':');
    var type = parts[0], method = parts[1];
    _renderActiveAuthMethod(type, method);
    if (type === 'google' && method === 'gemini_cli') { await saveProviderCard('google'); return; }
    try {
      await fetch('/api/setup/save-provider', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: type, auth_method: method }) });
    } catch (_) { /* dashboard will reflect failure */ }
    if (type === 'anthropic' && method === 'oauth_proxy') loadOauthProxyStatus();
  });

  // Save buttons (per-card)
  document.querySelectorAll('#setup-panel button[data-save-provider]').forEach(function(btn) {
    btn.addEventListener('click', function() { saveProviderCard(btn.getAttribute('data-save-provider')); });
  });
  // Test buttons (per-card) — reuses dashboard's testOneProvider for consistency
  document.querySelectorAll('#setup-panel button[data-test-provider]').forEach(function(btn) {
    btn.addEventListener('click', function() { testOneProvider(btn.getAttribute('data-test-provider')); });
  });
  // Refresh-models buttons
  document.querySelectorAll('#setup-panel button[data-refresh-models]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      var type = btn.getAttribute('data-refresh-models');
      var keyId = _keyInputIdFor(type);
      var keyOverride = keyId ? (document.getElementById(keyId) || {}).value : '';
      loadModels(type, { force: true, apiKey: keyOverride });
    });
  });

  // API key input → debounced model refresh (preserves prior behavior)
  ['setup-api-key', 'setup-openai-key', 'setup-google-key', 'setup-deepseek-key', 'setup-moonshot-key', 'setup-zai-key'].forEach(function(id) {
    var providerByInput = { 'setup-api-key': 'anthropic', 'setup-openai-key': 'openai', 'setup-google-key': 'google', 'setup-deepseek-key': 'deepseek', 'setup-moonshot-key': 'moonshot', 'setup-zai-key': 'zai' };
    var input = document.getElementById(id);
    if (!input) return;
    input.addEventListener('input', function() { scheduleKeyChange(providerByInput[id], id); });
  });
}

// ── Plugin-contributed auth methods (packages/shared/plugin-host api.auth.registerMethod) ──────────
// Core's own five rows are literal markup in index.html; every other row and its body come
// from the setup API, so the wizard never names a plugin's method. `_pluginAuthApi` caches
// one read of /api/setup/detected-credentials; the sync accessors below serve the models UI.
var _pluginAuthApiPromise = null, _pluginAuthApiData = {};
function _pluginAuthApi() {
  if (!_pluginAuthApiPromise && typeof fetch === 'function') _pluginAuthApiPromise = fetch('/api/setup/detected-credentials').then(function(r) { return r.json(); }).catch(function() { return {}; }); // expected: a page with no setup API still renders core rows
  return _pluginAuthApiPromise || Promise.resolve({});
}
function _pluginAuthMethods() { if (!_pluginAuthApiPromise) _pluginAuthApi(); return _pluginAuthApiData.authMethods || []; }
function _pluginAuthMethodLabel(id) { var m = _pluginAuthMethods().filter(function(x) { return x && x.id === id; })[0]; return m ? (m.label || m.id) : null; }

// Render one row + one body per contributed method into the per-type mounts, visible only while its own detector reports detected; server text is escaped.
function _renderPluginAuthRows(api) {
  (api.authMethods || []).forEach(function(m) { (m.providers || ['anthropic']).forEach(function(type) {
    var mount = document.querySelector('#setup-panel [data-plugin-auth-rows="' + CSS.escape(type) + '"]');
    if (!mount || mount.querySelector('[data-auth-row]')) return;
    var hit = (api.detectors || []).some(function(d) { return d.authMethod === m.id && d.provider === type && d.detected; });
    mount.innerHTML = '<label class="pcard-auth-row" data-auth-row="' + _escHtml(type + ':' + m.id) + '" style="display:' + (hit ? 'flex' : 'none') + ';align-items:center;gap:8px;padding:8px 10px;border:1px solid var(--border);border-radius:6px;cursor:pointer;transition:0.15s;">' +
      '<input type="radio" name="auth-' + _escHtml(type) + '" value="' + _escHtml(m.id) + '" data-auth-radio="' + _escHtml(type + ':' + m.id) + '"><span style="font-size:13px;font-weight:500;">' + _escHtml(m.label || m.id) + '</span></label>';
    var body = document.querySelector('#setup-panel [data-plugin-auth-contents="' + CSS.escape(type) + '"]'); if (body) body.innerHTML = '<div class="pcard-auth-content" data-auth-content="' + _escHtml(type + ':' + m.id) + '" style="display:none;"><div style="font-size:12px;color:var(--fg-dim);margin-bottom:8px;">' + _escHtml(m.description || '') + '</div></div>';
  }); });
}

function _renderActiveAuthMethod(type, method) {
  // Highlight the radio row + show only that method's content
  document.querySelectorAll('#setup-panel [data-auth-row^="' + CSS.escape(type) + ':"]').forEach(function(row) {
    var rowMethod = row.getAttribute('data-auth-row').split(':')[1];
    row.classList.toggle('is-active', rowMethod === method);
  });
  document.querySelectorAll('#setup-panel [data-auth-content^="' + CSS.escape(type) + ':"]').forEach(function(c) {
    var contentMethod = c.getAttribute('data-auth-content').split(':')[1];
    c.style.display = contentMethod === method ? '' : 'none';
  });
}

async function detectGeminiCliApiKey() {
  var statusEl = document.querySelector('#setup-panel [data-cli-status="gemini"]');
  if (statusEl) statusEl.textContent = 'Detecting Gemini CLI credentials...';
  var r = await fetch('/api/setup/detect-gemini-cli');
  var d = await r.json();
  if (!d.found || !d.api_key) {
    var msg = d.error || d.hint || 'Gemini CLI credentials could not create a Gemini API key';
    if (statusEl) statusEl.textContent = msg;
    throw new Error(msg);
  }
  var keyInput = document.getElementById('setup-google-key');
  if (keyInput) keyInput.value = d.api_key;
  var modelEl = document.getElementById('setup-google-model');
  if (modelEl && d.model) modelEl.value = d.model;
  if (statusEl) statusEl.textContent = d.source || 'Detected Gemini CLI and created an API key';
  return d;
}

async function saveProviderCard(type) {
  var resultEl = document.querySelector('#setup-panel [data-test-result="' + CSS.escape(type) + '"]');
  if (resultEl) { resultEl.className = 'test-result'; resultEl.textContent = 'Saving…'; resultEl.style.display = 'inline'; }
  try {
    var keyId = _keyInputIdFor(type);
    var apiKey = keyId ? ((document.getElementById(keyId) || {}).value || '').trim() : '';
    var modelEl = document.getElementById(_selectIdFor(type));
    var model = modelEl ? modelEl.value : '';
    var authRadio = document.querySelector('#setup-panel input[name="auth-' + CSS.escape(type) + '"]:checked');
    var authMethod = authRadio ? authRadio.value : 'api_key';
    if (type === 'google' && authMethod === 'gemini_cli' && !apiKey) {
      var detected = await detectGeminiCliApiKey();
      apiKey = detected.api_key || apiKey;
      if (detected.model) model = detected.model;
    }
    var body = { type: type, model: model, auth_method: authMethod, enabled: true };
    if (apiKey) body.api_key = apiKey;
    var r = await fetch('/api/setup/save-provider', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    var d = await r.json();
    if (d.ok) {
      if (model) _applyProviderModelSelection(type, model);
      if (resultEl) { resultEl.className = 'test-result ok'; resultEl.textContent = '✓ Saved'; }
      setTimeout(function() { if (resultEl) { resultEl.style.display = 'none'; } }, 4000);
      if (type === 'anthropic' && authMethod === 'oauth_proxy') loadOauthProxyStatus();
      loadHealthDashboard();
    } else {
      if (resultEl) { resultEl.className = 'test-result fail'; resultEl.textContent = '✕ ' + (d.error || 'Save failed'); }
    }
  } catch (e) {
    if (resultEl) { resultEl.className = 'test-result fail'; resultEl.textContent = '✕ ' + e.message; }
  }
}

// ── Dynamic model list loading ──────────────────────────────────────
// Cache: { '<provider>:<keyFingerprint>': [{id,name,capabilities}, ...] }
var _modelsCache = {};
var _keyDebounceTimers = {};
var _providerModelPrefs = {};

function _keyFingerprint(key) {
  if (!key) return 'env';
  // Don't send the full key into a cache key — short prefix + length is enough
  // to detect "user changed the key" without ever logging the secret.
  return String(key).slice(0, 8) + ':' + String(key).length;
}

function _selectIdFor(provider) {
  return provider === 'openai' ? 'setup-openai-model'
    : provider === 'google' ? 'setup-google-model'
    : provider === 'ollama' ? 'setup-ollama-model'
    : provider === 'deepseek' ? 'setup-deepseek-model'
    : provider === 'moonshot' ? 'setup-moonshot-model'
    : provider === 'zai' ? 'setup-zai-model'
    : provider === 'typesafe' ? 'setup-typesafe-model'
    : 'setup-memda-model';
}

function _rememberProviderModel(provider, model) {
  if (!provider) return;
  if (model) _providerModelPrefs[provider] = model;
  else delete _providerModelPrefs[provider];
}

function _preferredModelFor(provider, sel) {
  return _providerModelPrefs[provider] || (sel ? sel.value : '');
}

function _applyProviderModelSelection(provider, model) {
  if (!model) return;
  _rememberProviderModel(provider, model);
  var sel = document.getElementById(_selectIdFor(provider));
  if (!sel) return;
  for (var i = 0; i < sel.options.length; i++) {
    if (sel.options[i].value === model) {
      sel.value = model;
      return;
    }
  }
  var opt = document.createElement('option');
  opt.value = model;
  opt.textContent = model + ' (custom)';
  sel.insertBefore(opt, sel.firstChild);
  sel.value = model;
}

function initProviderModelPreferenceTracking() {
  ['anthropic', 'openai', 'google', 'ollama', 'deepseek', 'moonshot', 'zai'].forEach(function(provider) {
    var sel = document.getElementById(_selectIdFor(provider));
    if (!sel || sel.dataset.modelPrefBound === '1') return;
    sel.dataset.modelPrefBound = '1';
    sel.addEventListener('change', function() {
      _rememberProviderModel(provider, sel.value);
    });
  });
}

async function loadModels(provider, opts) {
  opts = opts || {};
  var sel = document.getElementById(_selectIdFor(provider));
  if (!sel) return;
  var keyOverride = (opts.apiKey || '').trim();
  var cacheKey = provider + ':' + _keyFingerprint(keyOverride);
  if (_modelsCache[cacheKey] && !opts.force) {
    _renderModelOptions(sel, _modelsCache[cacheKey], _preferredModelFor(provider, sel));
    return;
  }
  // Don't capture sel.value here — loadStatus may set the saved model AFTER this
  // function runs but BEFORE fetch resolves. _renderModelOptions reads it at render time.
  sel.disabled = true;
  try {
    var r;
    if (keyOverride) {
      // POST so the API key never lands in URL / access logs / browser history / Referer.
      r = await fetch('/api/setup/list-models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: provider, apiKey: keyOverride }),
      });
    } else {
      r = await fetch('/api/setup/list-models?provider=' + encodeURIComponent(provider));
    }
    var d = await r.json();
    var models = (d && Array.isArray(d.models)) ? d.models : [];
    if (models.length > 0) {
      _modelsCache[cacheKey] = models;
      _renderModelOptions(sel, models, _preferredModelFor(provider, sel));
    }
  } catch { /* keep existing options on error */ }
  sel.disabled = false;
}

function _renderModelOptions(sel, models, preferredValue) {
  preferredValue = preferredValue || sel.value;
  while (sel.firstChild) sel.removeChild(sel.firstChild);
  models.forEach(function(m) {
    var opt = document.createElement('option');
    opt.value = m.id;
    var capList = [];
    if (Array.isArray(m.capabilities)) {
      capList = m.capabilities;
    } else if (m.capabilities && typeof m.capabilities === 'object') {
      for (var k in m.capabilities) if (m.capabilities[k]) capList.push(k);
    }
    var capLabels = capList
      .filter(function(c) { return c !== 'streaming' && c !== 'chat'; })
      .slice(0, 3)
      .join(', ');
    opt.textContent = (m.name || m.id) + (capLabels ? ' — ' + capLabels : '');
    sel.appendChild(opt);
  });
  // Preserve current selection if still listed; otherwise re-add it as a "(custom)" entry
  // so the user's stored model isn't silently swapped out.
  if (preferredValue) {
    for (var i = 0; i < sel.options.length; i++) {
      if (sel.options[i].value === preferredValue) { sel.value = preferredValue; return; }
    }
    var custom = document.createElement('option');
    custom.value = preferredValue;
    custom.textContent = preferredValue + ' (custom)';
    sel.insertBefore(custom, sel.firstChild);
    sel.value = preferredValue;
  }
}

function scheduleKeyChange(provider, inputId) {
  var input = document.getElementById(inputId);
  if (!input) return;
  if (_keyDebounceTimers[provider]) clearTimeout(_keyDebounceTimers[provider]);
  _keyDebounceTimers[provider] = setTimeout(function() {
    var v = input.value.trim();
    if (v) loadModels(provider, { apiKey: v, force: true });
  }, 600);
}

async function checkOllamaStatus() {
  var el = document.getElementById('setup-ollama-status');
  if (!el) return;
  el.textContent = 'Checking Ollama...';
  try {
    var r = await fetch('http://localhost:11434/api/tags');
    var d = await r.json();
    var models = (d.models || []).map(function(m) { return m.name; });
    if (models.length > 0) {
      el.textContent = 'Ollama running \u2014 ' + models.length + ' model' + (models.length !== 1 ? 's' : '') + ' available';
      el.style.color = 'var(--green)';
      var sel = document.getElementById('setup-ollama-model');
      while (sel.firstChild) sel.removeChild(sel.firstChild);
      models.forEach(function(m) {
        var opt = document.createElement('option');
        opt.value = m; opt.textContent = m;
        sel.appendChild(opt);
      });
    } else {
      el.textContent = 'Ollama running \u2014 no models. Run: ollama pull gemma4:e4b';
      el.style.color = 'var(--yellow)';
    }
  } catch {
    el.textContent = 'Ollama not running. Install from ollama.com, then run: ollama serve';
    el.style.color = 'var(--red)';
  }
}

// ── Load status ─────────────────────────────────────────────────────
async function loadStatus() {
  try {
    var r = await fetch('/api/setup/status');
    var d = await r.json();
    if (d.owner_name) document.getElementById('setup-owner-name').value = d.owner_name;
    if (d.device_label) _applyPersistedDeviceLabel(d.device_label);
    renderTranscriptRetention(d.transcript_retention);

    var activeProvider = d.memda_provider || (d.has_api_key ? 'anthropic' : null);
    if (activeProvider && document.querySelector('#setup-panel .provider-card[data-type="' + activeProvider + '"]')) {
      _selectedProvider = activeProvider;
      document.querySelector('#setup-panel .provider-card[data-type="' + activeProvider + '"]').click();
    }

    if (d.has_api_key || activeProvider === 'ollama') {
      document.getElementById('setup-api-dot').className = 'status-dot ok';
    }
    if (d.has_api_key) {
      document.getElementById('setup-api-key').placeholder = '\u2022\u2022\u2022\u2022\u2022 (configured)';
    }
    if (d.memda_model) {
      var selId = _selectIdFor(activeProvider);
      var sel = document.getElementById(selId);
      if (sel) {
        var preferredModel = (activeProvider && _providerModelPrefs[activeProvider]) || d.memda_model;
        var found = false;
        for (var i = 0; i < sel.options.length; i++) {
          if (sel.options[i].value === preferredModel) { sel.value = preferredModel; found = true; break; }
        }
        if (!found) {
          var opt = document.createElement('option');
          opt.value = preferredModel; opt.textContent = preferredModel;
          sel.insertBefore(opt, sel.firstChild);
          sel.value = preferredModel;
        }
      }
    }
    // Slack status now handled by loadConnectedServices()
    if (d.version) {
      if (typeof window.setAppVersion === 'function') {
        window.setAppVersion(d.version, { product: 'create-memda' });
      } else {
        var vl = document.getElementById('setup-version-label');
        if (vl) vl.textContent = 'CTM / Memda v' + d.version;
      }
    }
    if (d.ctm_data_dir) document.getElementById('setup-ctm-data-dir').value = d.ctm_data_dir;
    if (d.memda_data_dir) document.getElementById('setup-memda-data-dir').value = d.memda_data_dir;
    _isConfigured = d.has_api_key || activeProvider === 'ollama';
  } catch { /* ignore */ }
}

// ── Test key ────────────────────────────────────────────────────────
async function testKey() {
  var resultEl = document.getElementById('setup-test-result');
  resultEl.className = 'test-result';
  resultEl.textContent = '\u27F3 Testing API key\u2026';
  resultEl.style.display = 'block';
  try {
    var r = await fetch('/api/setup/test-key');
    var d = await r.json();
    if (d.ok) {
      resultEl.className = 'test-result ok';
      resultEl.textContent = '\u2713 Working \u2014 using ' + d.model;
      document.getElementById('setup-api-dot').className = 'status-dot ok';
    } else {
      resultEl.className = 'test-result fail';
      resultEl.textContent = '\u2715 ' + (d.error || 'Key test failed');
    }
  } catch (e) {
    resultEl.className = 'test-result fail';
    resultEl.textContent = '\u2715 ' + e.message;
  }
}

// ── Save config ─────────────────────────────────────────────────────
async function saveConfig() {
  var btn = document.getElementById('setup-save-btn');
  var errMsg = document.getElementById('setup-save-err');
  var testEl = document.getElementById('setup-test-result');
  errMsg.style.display = 'none';
  testEl.style.display = 'none';
  btn.disabled = true;
  btn.textContent = 'Saving\u2026';

  var ownerVal = document.getElementById('setup-owner-name').value.trim();
  var apiVal = '';
  var modelVal = '';
  if (_selectedProvider === 'anthropic') {
    apiVal = document.getElementById('setup-api-key').value.trim();
    modelVal = document.getElementById('setup-memda-model').value;
  } else if (_selectedProvider === 'openai') {
    apiVal = document.getElementById('setup-openai-key').value.trim();
    modelVal = document.getElementById('setup-openai-model').value;
  } else if (_selectedProvider === 'google') {
    apiVal = document.getElementById('setup-google-key').value.trim();
    modelVal = document.getElementById('setup-google-model').value;
  } else if (_selectedProvider === 'ollama') {
    modelVal = document.getElementById('setup-ollama-model').value;
  } else if (_selectedProvider === 'deepseek') {
    apiVal = document.getElementById('setup-deepseek-key').value.trim();
    modelVal = document.getElementById('setup-deepseek-model').value;
  } else if (_selectedProvider === 'moonshot') {
    apiVal = document.getElementById('setup-moonshot-key').value.trim();
    modelVal = document.getElementById('setup-moonshot-model').value;
  } else if (_selectedProvider === 'zai') {
    var zaiKeyEl = document.getElementById('setup-zai-key');
    var zaiModelEl = document.getElementById('setup-zai-model');
    apiVal = zaiKeyEl ? zaiKeyEl.value.trim() : '';
    modelVal = zaiModelEl ? zaiModelEl.value : 'glm-5.2';
  }

  if (!ownerVal) {
    errMsg.textContent = 'Name is required.';
    errMsg.style.display = 'block';
    btn.disabled = false; btn.textContent = 'Save'; return;
  }

  try {
    var body = { owner_name: ownerVal, model: modelVal, provider: _selectedProvider };
    if (apiVal) body.api_key = apiVal;
    var r = await fetch('/api/setup/save', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    var d = await r.json();
    if (d.ok) {
      document.getElementById('setup-owner-dot').className = 'status-dot ok';
      document.getElementById('setup-api-dot').className = 'status-dot ok';
      setupToast('Settings saved \u2014 ' + _selectedProvider);
      if (_selectedProvider !== 'ollama') setTimeout(testKey, apiVal ? 1800 : 400);
    } else {
      errMsg.textContent = d.error || 'Save failed.';
      errMsg.style.display = 'block';
    }
  } catch (e) {
    errMsg.textContent = e.message;
    errMsg.style.display = 'block';
  }
  btn.disabled = false; btn.textContent = 'Save';
}

// ── Slack ────────────────────────────────────────────────────────────
async function connectSlack() {
  var btn = document.getElementById('setup-svc-slack-btn');
  var pollSetupStatus = function() {
    var attempts = 0;
    var lastPollError = '';
    var poll = setInterval(async function() {
      attempts++;
      try {
        var sr = await fetch('/api/setup/status');
        if (!sr.ok) throw new Error('HTTP ' + sr.status);
        var sd = await sr.json();
        if (sd.slack_connected) {
          clearInterval(poll);
          setupToast('Slack connected' + (sd.slack_team ? ' \u00b7 ' + sd.slack_team : ''));
          loadConnectedServices();
          return;
        }
      } catch (error) {
        lastPollError = _reportSetupPollError('slack-setup-status', error);
      }
      if (_setupPollTimedOut(attempts, 150)) {
        clearInterval(poll);
        btn.textContent = _setupPollTimeoutText('Timed out \u2014 try again', lastPollError);
        btn.disabled = false;
      }
    }, 2000);
  };
  try {
    btn.disabled = true; btn.textContent = 'Connecting\u2026';
    var r = await fetch('/api/memda/slack/auth', { method: 'POST' });
    var d = await r.json();
    if (d.ok && d.already) {
      setupToast('Slack already connected');
      await loadConnectedServices();
    } else if (d.ok && d.flowId) {
      btn.textContent = 'Waiting for browser\u2026';
      var attempts = 0;
      var lastPollError = '';
      var poll = setInterval(async function() {
        attempts++;
        try {
          var pr = await fetch('/api/memda/auth/flows/poll/' + encodeURIComponent(d.flowId));
          if (!pr.ok) throw new Error('HTTP ' + pr.status);
          var pd = await pr.json();
          if (pd.status === 'complete') {
            clearInterval(poll);
            setupToast('Slack connected' + (pd.team ? ' \u00b7 ' + pd.team : ''));
            await loadConnectedServices();
            return;
          } else if (pd.status === 'error') {
            clearInterval(poll);
            btn.textContent = 'Connect Slack'; btn.disabled = false;
            setupToast(pd.error || 'Slack connection failed', 'error');
            return;
          }
        } catch (error) {
          lastPollError = _reportSetupPollError('slack-auth-flow', error);
        }
        if (_setupPollTimedOut(attempts, 150)) {
          clearInterval(poll);
          btn.textContent = _setupPollTimeoutText('Timed out \u2014 try again', lastPollError);
          btn.disabled = false;
        }
      }, 2000);
    } else if (d.ok) {
      btn.textContent = 'Waiting for browser\u2026';
      pollSetupStatus();
    } else {
      btn.textContent = d.error || 'Failed'; btn.disabled = false;
      setupToast(d.error || 'Slack connection failed', 'error');
    }
  } catch { btn.textContent = 'Connect Slack'; btn.disabled = false; }
}

// ── Connected Services (Google, Slack, macOS) ────────────────────────

var _setupPrivateServicesLifetime = null;
var _gwsRenderContext = null;
var SETUP_SESSION_CACHE_MAX_AGE_MS = 10 * 60 * 1000;

function _getSetupPrivateServicesLifetime() {
  if (_setupPrivateServicesLifetime) return _setupPrivateServicesLifetime;
  var api = window.CTMSetupPrivateServicesLifetime;
  if (!api || typeof api.create !== 'function') return null;
  _setupPrivateServicesLifetime = api.create({
    getAccess: function() { return window.CTMRootPrivateAccess; },
    getToken: function() { return typeof state !== 'undefined' && typeof state.token === 'string' ? state.token : null; },
    fetch: function() { return fetch.apply(window, arguments); },
    readProfileSourceForm: function() {
      var labelEl = document.getElementById('setup-gws-profile-label');
      var configEl = document.getElementById('setup-gws-profile-config-dir');
      var binaryEl = document.getElementById('setup-gws-profile-binary');
      var keyringEl = document.getElementById('setup-gws-profile-keyring');
      return {
        label: labelEl ? labelEl.value.trim() : '',
        configDir: configEl ? configEl.value.trim() : '',
        binary: binaryEl && binaryEl.value.trim() ? binaryEl.value.trim() : 'gws',
        keyringBackend: keyringEl ? keyringEl.value : '',
      };
    },
    getEventSource: function() { return typeof EventSource === 'function' ? EventSource : null; },
    AbortController: window.AbortController || (typeof AbortController === 'function' ? AbortController : null),
    window: window,
    document: document,
    setTimeout: function(callback, delay) { return window.setTimeout(callback, delay); },
    clearTimeout: function(timer) { return window.clearTimeout(timer); },
    setRefreshTimer: function(timer) { _connectedServicesRefreshTimer = timer; },
    clearRefreshTimer: function(timer) { if (_connectedServicesRefreshTimer === timer) _connectedServicesRefreshTimer = null; },
    setInterval: function(callback, delay) { return window.setInterval(callback, delay); },
    clearInterval: function(timer) { return window.clearInterval(timer); },
    now: function() { return Date.now(); },
    isSetupVisible: _isSetupVisibleForRefresh,
    refreshAccessHealth: _refreshAccessHealthOnReturn,
    renderConnectedServices: function(context, data, options) { return _renderConnectedServices(data, options, context); },
    renderMcpIntegrations: function(context, data, options, nodes, claimCurrent) {
      return _renderMcpIntegrations(data, options, context, nodes, claimCurrent);
    },
    getMcpPort: function() { return _mcpPort; },
    renderLoadError: function(context) {
      if (!_setupPrivateServicesLifetime?.isCurrent(context)) return false;
      _syncGoogleReauthAlert(null);
      var container = document.getElementById('setup-svc-accounts-list');
      var error = document.createElement('div');
      error.style.cssText = 'color:var(--fg-dim);font-size:12px;padding:8px 0;';
      error.textContent = 'Could not load services.';
      if (container) container.replaceChildren(error);
      return true;
    },
    clearView: function(view) {
      if (view.container) view.container.replaceChildren();
      if (view.reauthAlert) view.reauthAlert.remove();
      if (view.matrixEl) view.matrixEl.replaceChildren();
      if (view.dotEl) view.dotEl.className = 'status-dot missing';
      if (view.slackBtn) { view.slackBtn.style.display = ''; view.slackBtn.textContent = 'Connect Slack'; view.slackBtn.disabled = false; }
      if (view.addBtn) { view.addBtn.title = ''; view.addBtn.style.opacity = ''; }
    },
    setupToast: function() { return setupToast.apply(null, arguments); },
    toastOAuthNotice: _toastGoogleOAuthNotice,
    confirm: function(message) { return window.confirm(message); },
    handleGoogleAuthError: function(context, data, profileId) { return _handleGoogleAuthError(data, profileId, context); },
    reportPollError: _reportSetupPollError,
    pollTimeoutText: _setupPollTimeoutText,
    pollTimedOut: _setupPollTimedOut,
    findGoogleAccount: _findGoogleAccount,
    onDisposeError: function() {},
    onAbortError: function() {},
    onCacheError: function() {},
  });
  return _setupPrivateServicesLifetime;
}

function _readSetupSessionCache(key) {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    var raw = sessionStorage.getItem(key);
    if (!raw) return null;
    var parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.data) return null;
    if (parsed.savedAt && (Date.now() - Number(parsed.savedAt)) > SETUP_SESSION_CACHE_MAX_AGE_MS) return null;
    return { data: parsed.data, savedAt: parsed.savedAt || 0 };
  } catch {
    return null;
  }
}

function _writeSetupSessionCache(key, data) {
  try {
    if (typeof sessionStorage === 'undefined' || !data) return;
    sessionStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), data: data }));
  } catch { /* expected: sessionStorage may be unavailable or full */ }
}

function _cacheAgeText(savedAt) {
  if (!savedAt) return '';
  var diff = Date.now() - Number(savedAt);
  if (!Number.isFinite(diff) || diff < 0) return '';
  if (diff < 60000) return 'cached just now';
  if (diff < 3600000) return 'cached ' + Math.floor(diff / 60000) + ' min ago';
  return 'cached ' + Math.floor(diff / 3600000) + 'h ago';
}

function _setupRefreshNote(text, savedAt) {
  var note = document.createElement('div');
  note.className = 'integration-desc';
  note.setAttribute('data-setup-cache-state', 'refreshing');
  note.style.padding = '2px 0 6px';
  var age = _cacheAgeText(savedAt);
  note.textContent = age ? text + ' (' + age + ')' : text;
  return note;
}

function _timeAgo(dateStr) {
  if (!dateStr) return 'never';
  var diff = Date.now() - new Date(dateStr).getTime();
  if (diff < 60000) return 'just now';
  if (diff < 3600000) return Math.floor(diff / 60000) + ' min ago';
  if (diff < 86400000) return Math.floor(diff / 3600000) + 'h ago';
  return Math.floor(diff / 86400000) + 'd ago';
}

function _googleAccountFallbackMeta(email) {
  var raw = String(email || '');
  var domain = raw.indexOf('@') >= 0 ? raw.split('@').pop().toLowerCase() : '';
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    return {
      accountKind: 'personal',
      accountLabel: 'Personal',
      accountDescription: 'Personal Google account',
      domain: domain,
    };
  }
  if (domain) {
    return {
      accountKind: 'work',
      accountLabel: 'Work',
      accountDescription: 'Workspace: ' + domain,
      domain: domain,
    };
  }
  return {
    accountKind: 'google',
    accountLabel: 'Google',
    accountDescription: 'Google account',
    domain: null,
  };
}

function _googleAccountMeta(acct) {
  var fallback = _googleAccountFallbackMeta(acct && acct.email);
  return {
    accountKind: acct.accountKind || fallback.accountKind,
    accountLabel: acct.accountLabel || fallback.accountLabel,
    accountDescription: acct.accountDescription || fallback.accountDescription,
    domain: acct.domain || fallback.domain,
  };
}

function _googleAccountServices(acct) {
  var apiNames = ['Calendar', 'Gmail', 'Drive', 'Docs', 'Sheets', 'Tasks'];
  var connected = [];
  var unavailable = [];
  var apis = acct.apis || {};
  for (var i = 0; i < apiNames.length; i++) {
    var label = apiNames[i];
    var key = label.toLowerCase();
    if (apis[key] === true) connected.push(label);
    else if (apis[key] === false) unavailable.push(label);
  }
  return { connected: connected, unavailable: unavailable };
}

function _servicePill(label, tone) {
  var pill = document.createElement('span');
  pill.className = 'integration-pill integration-pill-' + (tone || 'neutral');
  pill.textContent = label;
  return pill;
}

function _googleAccountHealth(acct) {
  var health = (acct && acct.health) || {};
  var profileOk = typeof health.profileOk === 'boolean' ? health.profileOk : !!(acct && acct.tokenValid);
  var legacyApiValues = Object.values((acct && acct.apis) || {});
  var apiOk = typeof health.apiOk === 'boolean'
    ? health.apiOk
    : (legacyApiValues.length ? legacyApiValues.every(Boolean) : null);
  var agentOk = typeof health.agentOk === 'boolean'
    ? health.agentOk
    : !!(acct && acct.routerStatus && acct.routerStatus.agentOk);
  return {
    profileOk: profileOk,
    apiOk: apiOk,
    agentOk: agentOk,
    connected: profileOk && apiOk !== false && agentOk,
  };
}

function _googleProfileTone(profile) {
  if (!profile) return 'neutral';
  var source = profile.source || profile.profileSource;
  if (source && source !== 'system' && source !== 'env-override') return 'work';
  if (source === 'system') return profile.oauthClient && profile.oauthClient.kind === 'generic-gws' ? 'warning' : 'info';
  return 'info';
}

function _googleProfilePurpose(profile) {
  if (!profile) return 'Google account source';
  if (profile.purpose) return profile.purpose;
  if (profile.source && profile.source !== 'system' && profile.source !== 'env-override') return 'Best for work or managed Google Workspace accounts';
  if (profile.source === 'system') return 'Best for personal Google accounts or generic gws';
  if (profile.source === 'env-override') return 'Configured by environment';
  return 'Helper-managed Google Workspace account source';
}

function _renderGoogleProfileChooser(data, context) {
  var profiles = (data && (data.profiles || (data.detectedConfig && data.detectedConfig.profiles))) || [];
  profiles = profiles.filter(function(p) { return p && p.hasClientSecret; });
  if (profiles.length <= 1) return null;

  var wrap = document.createElement('div');
  wrap.className = 'integration-summary google-profile-chooser';

  var title = document.createElement('div');
  title.className = 'integration-summary-title';
  title.textContent = 'Google account sources';
  wrap.appendChild(title);

  var desc = document.createElement('div');
  desc.className = 'integration-desc';
  desc.textContent = 'Memda keeps each Google account on the OAuth client that created it. Use an organization-approved helper for work accounts; use generic gws for personal accounts.';
  wrap.appendChild(desc);

  var rows = document.createElement('div');
  rows.className = 'google-profile-list';
  for (var i = 0; i < profiles.length; i++) {
    var profile = profiles[i];
    var row = document.createElement('div');
    row.className = 'google-profile-row';

    var info = document.createElement('div');
    info.style.minWidth = '0';
    var name = document.createElement('div');
    name.className = 'integration-name';
    name.textContent = profile.label || profile.id;
    info.appendChild(name);

    var meta = document.createElement('div');
    meta.className = 'integration-desc';
    var client = profile.oauthClient || {};
    meta.textContent = _googleProfilePurpose(profile) +
      (profile.projectId ? ' · ' + profile.projectId : '') +
      (client.maskedClientId ? ' · ' + client.maskedClientId : '');
    info.appendChild(meta);
    row.appendChild(info);

    var actions = document.createElement('div');
    actions.className = 'google-profile-actions';
    var sourceLabel = profile.source && profile.source !== 'system' && profile.source !== 'env-override' ? 'Work' : 'Personal/generic';
    actions.appendChild(_servicePill(sourceLabel, _googleProfileTone(profile)));
    var btn = document.createElement('button');
    btn.className = 'setup-btn setup-btn-secondary btn-xs';
    btn.textContent = 'Add account';
    btn.title = 'Add another Google account on this source. Accounts already connected here keep syncing — you do not need to reconnect them.';
    btn.setAttribute('data-gws-profile-add', profile.id);
    btn.onclick = (function(profileId, viewContext, sourceButton) {
      return function() { addGoogleAccount(profileId, viewContext, sourceButton); };
    })(profile.id, context, btn);
    actions.appendChild(btn);
    row.appendChild(actions);

    rows.appendChild(row);
  }
  wrap.appendChild(rows);
  return wrap;
}

function _renderGoogleProfileManualForm(data) {
  var profiles = (data && (data.profiles || (data.detectedConfig && data.detectedConfig.profiles))) || [];
  var hasOrganizationSource = profiles.some(function(p) {
    return p && p.hasClientSecret && p.source && p.source !== 'system' && p.source !== 'env-override';
  });
  if (hasOrganizationSource) return null;

  var wrap = document.createElement('div');
  wrap.className = 'integration-summary google-profile-chooser';

  var title = document.createElement('div');
  title.className = 'integration-summary-title';
  title.textContent = 'Add organization GWS source';
  wrap.appendChild(title);

  var desc = document.createElement('div');
  desc.className = 'integration-desc';
  desc.textContent = 'If your company provides a separate GWS helper or OAuth client, add its config directory once. Memda will use it for work accounts.';
  wrap.appendChild(desc);

  var form = document.createElement('div');
  form.className = 'google-profile-form';

  var label = document.createElement('input');
  label.type = 'text';
  label.id = 'setup-gws-profile-label';
  label.className = 'setup-input google-profile-label';
  label.placeholder = 'Source name';
  label.value = 'Work gws';
  form.appendChild(label);

  var configDir = document.createElement('input');
  configDir.type = 'text';
  configDir.id = 'setup-gws-profile-config-dir';
  configDir.className = 'setup-input google-profile-config-dir';
  configDir.placeholder = '/path/to/.config/gws';
  form.appendChild(configDir);

  var binary = document.createElement('input');
  binary.type = 'text';
  binary.id = 'setup-gws-profile-binary';
  binary.className = 'setup-input google-profile-binary';
  binary.placeholder = 'GWS binary (optional)';
  form.appendChild(binary);

  var keyring = document.createElement('select');
  keyring.id = 'setup-gws-profile-keyring';
  keyring.className = 'setup-input google-profile-keyring';
  [
    { value: '', label: 'Auto keyring' },
    { value: 'file', label: 'File keyring' },
    { value: 'keyring', label: 'System keyring' },
  ].forEach(function(opt) {
    var o = document.createElement('option');
    o.value = opt.value;
    o.textContent = opt.label;
    keyring.appendChild(o);
  });
  form.appendChild(keyring);

  var btn = document.createElement('button');
  btn.id = 'setup-gws-profile-save-btn';
  btn.className = 'setup-btn setup-btn-secondary google-profile-save';
  btn.textContent = 'Save source';
  btn.onclick = saveGoogleProfileSource;
  form.appendChild(btn);

  wrap.appendChild(form);
  return wrap;
}

function _renderGoogleOAuthClientForm() {
  var wrap = document.createElement('details');
  wrap.id = 'setup-gws-oauth-client-form';
  wrap.className = 'integration-summary google-profile-chooser';

  var summary = document.createElement('summary');
  summary.className = 'integration-summary-title';
  summary.textContent = 'Add OAuth client';
  summary.title = 'Add an organization-approved Google OAuth client from its downloaded client_secret.json file.';
  wrap.appendChild(summary);

  var desc = document.createElement('div');
  desc.className = 'integration-desc';
  desc.textContent = 'Paste the downloaded Google OAuth client JSON. Memda stores it in a private local file and never returns the client secret from an API.';
  wrap.appendChild(desc);

  var form = document.createElement('div');
  form.className = 'google-profile-form';
  var fields = [
    { id: 'setup-gws-client-label', placeholder: 'Source name', value: 'Work OAuth client' },
    { id: 'setup-gws-client-domains', placeholder: 'Suggested domains (comma-separated)', value: '' },
  ];
  fields.forEach(function(field) {
    var input = document.createElement('input');
    input.type = 'text';
    input.id = field.id;
    input.className = 'setup-input';
    input.placeholder = field.placeholder;
    input.value = field.value;
    form.appendChild(input);
  });
  var secret = document.createElement('textarea');
  secret.id = 'setup-gws-client-json';
  secret.className = 'setup-input';
  secret.rows = 5;
  secret.placeholder = 'Paste client_secret.json';
  secret.autocomplete = 'off';
  secret.spellcheck = false;
  form.appendChild(secret);
  var button = document.createElement('button');
  button.id = 'setup-gws-client-save-btn';
  button.className = 'setup-btn setup-btn-secondary';
  button.textContent = 'Save OAuth client';
  button.onclick = saveGoogleOAuthClient;
  form.appendChild(button);
  wrap.appendChild(form);
  return wrap;
}

function _renderGoogleAccountRow(acct) {
  var row = document.createElement('div');
  row.className = 'integration google-account-card';
  row.setAttribute('data-google-account-kind', acct.accountKind || _googleAccountMeta(acct).accountKind);

  var info = document.createElement('div');
  info.className = 'integration-info';
  info.style.minWidth = '0';

  var icon = document.createElement('div');
  icon.className = 'integration-icon';
  var health = _googleAccountHealth(acct);
  var dotColor = health.connected ? 'var(--green)' : (health.profileOk ? 'var(--yellow)' : 'var(--red)');
  var dotSpan = document.createElement('span');
  dotSpan.style.cssText = 'display:inline-block;width:10px;height:10px;border-radius:50%;background:' + dotColor;
  icon.appendChild(dotSpan);

  var text = document.createElement('div');
  text.className = 'google-account-body';

  var meta = _googleAccountMeta(acct);
  var services = _googleAccountServices(acct);

  var heading = document.createElement('div');
  heading.className = 'google-account-heading';

  var name = document.createElement('div');
  name.className = 'integration-name';
  name.textContent = acct.email;
  heading.appendChild(name);

  var badges = document.createElement('div');
  badges.className = 'google-account-badges';
  badges.appendChild(_servicePill(meta.accountLabel, meta.accountKind === 'personal' ? 'info' : 'work'));
  if (acct.profileLabel) badges.appendChild(_servicePill(acct.profileLabel, _googleProfileTone(acct)));
  if (health.connected) badges.appendChild(_servicePill('Connected ✓', 'success'));
  badges.appendChild(_servicePill(health.profileOk ? 'Profile ✓' : 'Profile unavailable', health.profileOk ? 'success' : 'warning'));
  badges.appendChild(_servicePill(health.apiOk === null ? 'API checking' : (health.apiOk ? 'API ✓' : 'API unavailable'), health.apiOk === null ? 'neutral' : (health.apiOk ? 'success' : 'warning')));
  var routingPill = _servicePill(health.agentOk ? 'Agent ✓' : 'Agent unavailable', health.agentOk ? 'success' : 'warning');
  if (acct.routerStatus && acct.routerStatus.reason) routingPill.title = acct.routerStatus.reason;
  badges.appendChild(routingPill);
  badges.appendChild(_servicePill(acct.tokenValid ? 'Auto-sync on' : 'Sync paused', acct.tokenValid ? 'success' : 'warning'));
  heading.appendChild(badges);
  text.appendChild(heading);

  var descLine = document.createElement('div');
  descLine.className = 'integration-desc';
  descLine.textContent = meta.accountDescription + (acct.tokenValid
    ? ' · Memda syncs this account automatically in the background.'
    : ' · Memda will not sync this account until it is reconnected.') +
    (acct.profileLabel ? ' Source: ' + acct.profileLabel + '.' : '');
  text.appendChild(descLine);

  var serviceLine = document.createElement('div');
  serviceLine.className = 'integration-pill-row';
  if (services.connected.length) {
    for (var i = 0; i < services.connected.length; i++) {
      serviceLine.appendChild(_servicePill(services.connected[i], 'success'));
    }
  } else {
    serviceLine.appendChild(_servicePill(acct.tokenValid ? 'Checking services' : 'No active services', 'neutral'));
  }
  for (var j = 0; j < services.unavailable.length; j++) {
    serviceLine.appendChild(_servicePill(services.unavailable[j] + ' off', 'warning'));
  }
  text.appendChild(serviceLine);

  var syncLine = document.createElement('div');
  syncLine.className = 'integration-desc';
  syncLine.textContent = 'Last sync: ' + _timeAgo(acct.lastSync);
  syncLine.title = 'Last sync reports background ingestion recency. It does not prove OAuth, API, or coding-agent routing health.';
  text.appendChild(syncLine);

  if (acct.authIssue) {
    var issueLine = document.createElement('div');
    issueLine.className = 'integration-desc';
    issueLine.style.color = 'var(--yellow)';
    issueLine.textContent = acct.authIssue;
    text.appendChild(issueLine);
  }

  info.appendChild(icon);
  info.appendChild(text);
  row.appendChild(info);

  var actions = document.createElement('div');
  actions.style.cssText = 'display:flex;gap:6px;align-items:center;flex-shrink:0;';

  if (!acct.tokenValid) {
    var reauthBtn = document.createElement('button');
    reauthBtn.className = 'setup-btn setup-btn-secondary btn-xs';
    reauthBtn.textContent = 'Reconnect';
    reauthBtn.style.cssText = 'color:var(--red);border-color:rgba(248,81,73,0.3);';
    reauthBtn.setAttribute('data-email', acct.email);
    if (acct.profileId) reauthBtn.setAttribute('data-profile-id', acct.profileId);
    reauthBtn.onclick = function() { reauthGoogleAccount(this.getAttribute('data-email'), this.getAttribute('data-profile-id')); };
    actions.appendChild(reauthBtn);
  } else if (acct.isDefault) {
    var defBadge = document.createElement('span');
    defBadge.className = 'badge badge-connected';
    defBadge.textContent = 'Source primary';
    defBadge.title = 'Primary account inside this Google account source. Automatic sync reads every connected account.';
    actions.appendChild(defBadge);
  } else {
    var defBtn = document.createElement('button');
    defBtn.className = 'setup-btn setup-btn-secondary btn-xs';
    defBtn.textContent = 'Set source primary';
    defBtn.title = 'Use this account first within this Google account source. Automatic sync reads every connected account.';
    defBtn.setAttribute('data-email', acct.email);
    if (acct.profileId) defBtn.setAttribute('data-profile-id', acct.profileId);
    defBtn.onclick = function() { setDefaultGoogleAccount(this.getAttribute('data-email'), this.getAttribute('data-profile-id')); };
    actions.appendChild(defBtn);
  }

  var removeBtn = document.createElement('button');
  removeBtn.className = 'setup-btn setup-btn-secondary btn-xs';
  removeBtn.textContent = 'Remove';
  removeBtn.style.cssText = 'color:var(--red);border-color:rgba(248,81,73,0.3);';
  removeBtn.setAttribute('data-email', acct.email);
  if (acct.profileId) removeBtn.setAttribute('data-profile-id', acct.profileId);
  removeBtn.onclick = function() { removeGoogleAccount(this.getAttribute('data-email'), this.getAttribute('data-profile-id')); };
  actions.appendChild(removeBtn);

  row.appendChild(actions);
  return row;
}

function _renderGoogleAutomationSummary(data) {
  var accounts = data.accounts || [];
  if (!accounts.length) return null;

  var valid = accounts.filter(function(a) { return a.tokenValid; });
  var paused = accounts.length - valid.length;
  var kinds = {};
  for (var i = 0; i < accounts.length; i++) {
    var meta = _googleAccountMeta(accounts[i]);
    kinds[meta.accountLabel] = true;
  }

  var summary = document.createElement('div');
  summary.className = 'integration-summary';
  summary.setAttribute('data-gws-automation-summary', 'true');

  var title = document.createElement('div');
  title.className = 'integration-summary-title';
  title.textContent = 'Google Workspace automation';
  summary.appendChild(title);

  var desc = document.createElement('div');
  desc.className = 'integration-desc';
  var parts = [
    valid.length + ' active',
    paused + ' paused',
    Object.keys(kinds).join(' + ') || 'Google',
  ];
  desc.textContent = 'Memda automatically syncs every connected account in the background. ' +
    'Browser sign-in only opens when you click Connect or Reconnect. ' +
    parts.join(' · ') + '.';
  summary.appendChild(desc);

  return summary;
}

function _latestGwsFlowForAccount(acct, context) {
  var lifetime = _getSetupPrivateServicesLifetime();
  var ownerContext = context || _gwsRenderContext;
  return lifetime && ownerContext ? lifetime.latestFlow(ownerContext, acct) : null;
}

function _renderGoogleReauthAlert(data) {
  var accounts = (data && data.accounts) || [];
  var paused = accounts.filter(function(acct) {
    return acct && (!acct.tokenValid || acct.reauthRequired || acct.authIssue);
  });
  if (!paused.length) return null;
  var hasPending = paused.some(function(acct) {
    var flow = _latestGwsFlowForAccount(acct);
    return flow && flow.status !== 'complete' && flow.status !== 'error';
  });
  var hasError = paused.some(function(acct) {
    var flow = _latestGwsFlowForAccount(acct);
    return flow && flow.status === 'error';
  });

  var notice = document.createElement('div');
  notice.className = 'integration-notice google-reauth-alert';
  notice.setAttribute('data-gws-reauth-alert', 'true');

  var title = document.createElement('div');
  title.className = 'integration-notice-title';
  if (hasPending) {
    title.textContent = paused.length === 1
      ? 'Google account reconnect in progress'
      : 'Google account reconnects in progress';
  } else if (hasError) {
    title.textContent = paused.length === 1
      ? 'Google reconnect failed'
      : 'Some Google reconnects failed';
  } else {
    title.textContent = paused.length === 1
      ? 'Google account needs reconnection'
      : paused.length + ' Google accounts need reconnection';
  }
  notice.appendChild(title);

  var desc = document.createElement('div');
  desc.className = 'integration-desc';
  desc.textContent = hasPending
    ? 'Memda is waiting for Google authorization and credential save. Keep the browser sign-in tab open until this finishes.'
    : 'Memda will skip paused Google accounts for Gmail, Drive, Calendar, and background sync until they are reconnected.';
  notice.appendChild(desc);

  var list = document.createElement('div');
  list.className = 'google-reauth-list';
  for (var i = 0; i < paused.length; i++) {
    var acct = paused[i];
    var meta = _googleAccountMeta(acct);
    var row = document.createElement('div');
    row.className = 'google-reauth-row';

    var body = document.createElement('div');
    body.className = 'google-reauth-body';
    var email = document.createElement('div');
    email.className = 'google-reauth-email';
    email.textContent = acct.email || 'Unknown Google account';
    body.appendChild(email);
    var details = document.createElement('div');
    details.className = 'integration-desc';
    var reason = acct.reauthRequired ? 'Credentials expired' : (acct.authIssue || 'Sync paused');
    var flow = _latestGwsFlowForAccount(acct);
    if (flow && flow.status === 'error') {
      reason = flow.userMessage || flow.error || 'Google reconnect failed';
    } else if (flow && flow.status === 'complete') {
      reason = flow.userMessage || 'Google sign-in finished, but this account still needs attention';
    } else if (flow) {
      reason = flow.userMessage || 'Reconnect in progress';
    }
    details.textContent = reason + ' · ' + meta.accountLabel + (acct.profileLabel ? ' · ' + acct.profileLabel : '');
    body.appendChild(details);
    row.appendChild(body);

    var btn = document.createElement('button');
    btn.className = 'setup-btn setup-btn-secondary btn-xs google-reauth-button';
    btn.textContent = flow && flow.status !== 'complete' && flow.status !== 'error' ? 'Waiting\u2026' : 'Reconnect';
    btn.disabled = !!(flow && flow.status !== 'complete' && flow.status !== 'error');
    btn.setAttribute('data-email', acct.email || '');
    if (acct.profileId) btn.setAttribute('data-profile-id', acct.profileId);
    btn.onclick = function() { reauthGoogleAccount(this.getAttribute('data-email'), this.getAttribute('data-profile-id')); };
    row.appendChild(btn);

    list.appendChild(row);
  }
  notice.appendChild(list);
  return notice;
}

function _findGoogleAccount(data, email, profileId) {
  var accounts = (data && data.accounts) || [];
  var expectedEmail = String(email || '').toLowerCase();
  var expectedProfile = profileId ? String(profileId) : null;
  for (var i = 0; i < accounts.length; i++) {
    var acct = accounts[i];
    if (!acct || String(acct.email || '').toLowerCase() !== expectedEmail) continue;
    if (expectedProfile && String(acct.profileId || '') !== expectedProfile) continue;
    return acct;
  }
  return null;
}

function _syncGoogleReauthAlert(data) {
  var existing = document.getElementById('setup-gws-reauth-alert');
  var next = _renderGoogleReauthAlert(data);
  if (!next) {
    if (existing) existing.remove();
    return;
  }
  next.id = 'setup-gws-reauth-alert';
  var header = document.querySelector('#setup-panel .setup-header');
  if (!header) return;
  if (existing) existing.replaceWith(next);
  else header.appendChild(next);
}

function _renderGoogleOAuthNotice(data) {
  var cfg = data && data.detectedConfig;
  var client = cfg && cfg.oauthClient;
  if (!client || !client.warningKind) return null;

  var notice = document.createElement('div');
  notice.className = 'integration-notice';
  notice.setAttribute('data-gws-oauth-notice', client.warningKind);

  var title = document.createElement('div');
  title.className = 'integration-notice-title';
  title.textContent = client.warningTitle || 'Google OAuth client notice';
  notice.appendChild(title);

  var desc = document.createElement('div');
  desc.className = 'integration-desc';
  var bits = [];
  if (client.warningText) bits.push(client.warningText);
  if (client.label || client.maskedClientId || cfg.projectId) {
    var meta = [];
    if (client.label) meta.push(client.label);
    if (cfg.projectId) meta.push(cfg.projectId);
    if (client.maskedClientId) meta.push(client.maskedClientId);
    bits.push('Active client: ' + meta.join(' / ') + '.');
  }
  if (cfg.configDir) bits.push('Config: ' + cfg.configDir + '.');
  desc.textContent = bits.join(' ');
  notice.appendChild(desc);

  return notice;
}

function _toastGoogleOAuthNotice(d) {
  var client = d && d.detectedConfig && d.detectedConfig.oauthClient;
  if (!client || client.warningKind !== 'google_unverified_app') return;
  setupToast('Google may show an app-verification warning; that is about the OAuth app, not your account.', 'warning');
}

function _renderMacosNativeRow(info) {
  if (!info.available || !/^(darwin)?$/.test(CtmServerOsText.fromSettings(_lastNetworkSettings))) return null;
  var row = document.createElement('div');
  row.className = 'integration';

  var infoDiv = document.createElement('div');
  infoDiv.className = 'integration-info';

  var icon = document.createElement('div');
  icon.className = 'integration-icon';
  icon.textContent = '\uD83C\uDF4E';

  var text = document.createElement('div');
  var name = document.createElement('div');
  name.className = 'integration-name';
  name.textContent = 'macOS Native';
  text.appendChild(name);

  var desc = document.createElement('div');
  desc.className = 'integration-desc';
  var parts = [];
  if (info.calendar) parts.push('Calendar (EventKit)');
  if (info.email) parts.push('Email (Mail.app)');
  desc.textContent = parts.join(' \u00b7 ');
  text.appendChild(desc);

  // Messages line under Calendar/Email \u2014
  // status dot + count/sync text, an FDA button when access is missing, and an
  // SMS/RCS opt-in toggle that PUTs adapters.imessage.services.
  var msgLine = _renderMacosMessagesLine(info.messages);
  if (msgLine) text.appendChild(msgLine);

  infoDiv.appendChild(icon);
  infoDiv.appendChild(text);
  row.appendChild(infoDiv);

  var badge = document.createElement('span');
  badge.className = 'badge badge-ready';
  badge.textContent = 'Auto';
  row.appendChild(badge);
  return row;
}

function _renderMacosMessagesLine(messages) {
  if (!messages) return null;
  var wrap = document.createElement('div');
  wrap.className = 'integration-desc';
  wrap.style.marginTop = '6px';
  wrap.style.display = 'flex';
  wrap.style.alignItems = 'center';
  wrap.style.flexWrap = 'wrap';
  wrap.style.gap = '6px';

  var dot = document.createElement('span');
  dot.className = 'status-dot';
  dot.id = 'setup-svc-messages-dot';
  wrap.appendChild(dot);

  var label = document.createElement('span');
  label.id = 'setup-svc-messages-text';
  var fdaBtn = null;

  if (!messages.dbPresent) {
    dot.style.background = 'var(--fg-dim, #666)';
    label.textContent = 'Messages: Messages database not found';
  } else if (!messages.fullDiskAccess) {
    dot.style.background = '#e03131';
    label.textContent = 'Messages: Grant Full Disk Access';
    fdaBtn = document.createElement('button');
    fdaBtn.type = 'button';
    fdaBtn.className = 'memda-btn';
    fdaBtn.id = 'setup-svc-messages-fda-btn';
    fdaBtn.textContent = 'Grant Full Disk Access';
    fdaBtn.onclick = function() {
      fetch('/api/capabilities/open-fda', { method: 'POST' }).catch(function() { /* expected: opens System Settings best-effort; a failed fetch just means the settings pane didn't open, nothing to recover client-side */ });
    };
  } else if (!messages.lastIngestAt) {
    dot.style.background = '#e0a040';
    label.textContent = 'Messages: ingest has not run yet';
  } else {
    dot.style.background = 'var(--green, #9ece6a)';
    var count = messages.count != null ? messages.count : 0;
    label.textContent = 'Messages: ' + count + ' messages \u00b7 synced ' + _timeAgo(messages.lastIngestAt);
  }
  wrap.appendChild(label);
  if (fdaBtn) wrap.appendChild(fdaBtn);

  // SMS/RCS opt-in + Text Message Forwarding link. Shown regardless of FDA/ingest
  // state so the preference is always visible/settable.
  var smsLabel = document.createElement('label');
  smsLabel.style.cursor = 'pointer';
  smsLabel.style.display = 'inline-flex';
  smsLabel.style.alignItems = 'center';
  smsLabel.style.gap = '4px';
  var smsCheckbox = document.createElement('input');
  smsCheckbox.type = 'checkbox';
  smsCheckbox.id = 'setup-svc-messages-sms-toggle';
  smsCheckbox.checked = Array.isArray(messages.servicesConfigured) && messages.servicesConfigured.indexOf('SMS') !== -1;
  smsCheckbox.onchange = function() {
    var services = smsCheckbox.checked ? ['iMessage', 'SMS', 'RCS'] : ['iMessage'];
    fetch('/api/memda/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ adapters: { imessage: { services: services } } }),
    }).then(function() { return loadConnectedServices(); }).catch(function() { /* expected: best-effort save+refresh; the checkbox stays as the user left it and the next scheduled refresh will reconcile it */ });
  };
  smsLabel.appendChild(smsCheckbox);
  smsLabel.appendChild(document.createTextNode('Include SMS/RCS texts'));
  wrap.appendChild(smsLabel);

  var howToLink = document.createElement('a');
  howToLink.href = 'https://support.apple.com/en-us/102545';
  howToLink.target = '_blank';
  howToLink.rel = 'noopener';
  howToLink.style.fontSize = '11px';
  howToLink.textContent = 'How to turn on Text Message Forwarding';
  wrap.appendChild(howToLink);

  return wrap;
}

function _renderSlackRow(info) {
  var row = document.createElement('div');
  row.className = 'integration';

  var infoDiv = document.createElement('div');
  infoDiv.className = 'integration-info';

  var icon = document.createElement('div');
  icon.className = 'integration-icon';
  icon.textContent = '\uD83D\uDCAC';

  var text = document.createElement('div');
  var name = document.createElement('div');
  name.className = 'integration-name';
  name.textContent = 'Slack' + (info.team ? ' \u00b7 ' + info.team : '');
  text.appendChild(name);

  var desc = document.createElement('div');
  desc.className = 'integration-desc';
  desc.textContent = 'Sync messages, search conversations';
  text.appendChild(desc);

  infoDiv.appendChild(icon);
  infoDiv.appendChild(text);
  row.appendChild(infoDiv);

  if (info.connected) {
    var badge = document.createElement('span');
    badge.className = 'badge badge-connected';
    badge.textContent = 'Connected';
    row.appendChild(badge);
  }

  return row;
}

function _renderServiceMatrix(accounts, slack, macosNative) {
  var services = [
    { icon: '\uD83D\uDCC5', name: 'Calendar', key: 'calendar', hasMacos: macosNative.calendar },
    { icon: '\uD83D\uDCE7', name: 'Email', key: 'gmail', hasMacos: macosNative.email },
    { icon: '\uD83D\uDCC1', name: 'Drive', key: 'drive', hasMacos: false },
    { icon: '\uD83D\uDCCA', name: 'Sheets', key: 'sheets', hasMacos: false },
    { icon: '\uD83D\uDCDD', name: 'Docs', key: 'docs', hasMacos: false },
    { icon: '\u2611\uFE0F', name: 'Tasks', key: 'tasks', hasMacos: false },
    { icon: '\uD83D\uDCAC', name: 'Slack', key: 'slack', hasMacos: false },
    // Messages row reads macosNative.messages
    // rather than a Google api key \u2014 connected+synced counts as active.
    { icon: '\uD83D\uDCAC', name: 'Messages', key: 'messages', hasMacos: false },
  ];

  var frag = document.createDocumentFragment();
  for (var i = 0; i < services.length; i++) {
    var svc = services[i];
    var googleCount = 0;
    var googlePending = false;
    if (svc.key !== 'slack' && svc.key !== 'messages') {
      for (var j = 0; j < accounts.length; j++) {
        var acct = accounts[j] || {};
        var apis = acct.apis || {};
        if (apis[svc.key]) googleCount++;
        if (acct.tokenValid && acct.apiHealthPending && apis[svc.key] !== true) googlePending = true;
      }
    }

    var sources = [];
    if (svc.key === 'slack') {
      if (slack.connected) sources.push(slack.team || 'Slack');
    } else if (svc.key === 'messages') {
      var messages = macosNative.messages || {};
      if (messages.fullDiskAccess && messages.lastIngestAt) sources.push('macOS (synced)');
    } else {
      if (googleCount > 0) sources.push(_googleSourceLabel(accounts, svc.key));
      else if (googlePending) sources.push('Checking Google');
      if (svc.hasMacos && macosNative.available) sources.push('macOS');
    }

    var active = sources.length > 0;
    var pending = googlePending && googleCount === 0 && svc.key !== 'slack';

    var row = document.createElement('div');
    row.className = 'integration';
    row.style.padding = '6px 0';
    if (!active) row.style.opacity = '0.4';

    var infoDiv = document.createElement('div');
    infoDiv.className = 'integration-info';

    var iconDiv = document.createElement('div');
    iconDiv.className = 'integration-icon';
    iconDiv.style.fontSize = '14px';
    iconDiv.textContent = svc.icon;

    var textDiv = document.createElement('div');
    var nameDiv = document.createElement('div');
    nameDiv.className = 'integration-name';
    nameDiv.style.fontSize = '13px';
    nameDiv.textContent = svc.name;
    textDiv.appendChild(nameDiv);

    var descDiv = document.createElement('div');
    descDiv.className = 'integration-desc';
    descDiv.textContent = active ? sources.join(' + ') : 'Not connected';
    textDiv.appendChild(descDiv);

    infoDiv.appendChild(iconDiv);
    infoDiv.appendChild(textDiv);
    row.appendChild(infoDiv);

    if (active) {
      var badge = document.createElement('span');
      badge.className = 'badge ' + (pending ? 'badge-ready' : 'badge-connected');
      badge.textContent = pending ? 'Checking' : 'Active';
      row.appendChild(badge);
    }

    frag.appendChild(row);
  }
  return frag;
}

function _googleSourceLabel(accounts, serviceKey) {
  var kinds = {};
  var count = 0;
  for (var i = 0; i < accounts.length; i++) {
    if (accounts[i].apis && accounts[i].apis[serviceKey]) {
      count++;
      kinds[_googleAccountMeta(accounts[i]).accountLabel] = true;
    }
  }
  var labels = Object.keys(kinds);
  if (labels.length) return 'Google: ' + labels.join(' + ');
  return 'Google (' + count + ')';
}

function _isSetupVisibleForRefresh() {
  var panel = document.getElementById('setup-panel');
  if (panel && panel.classList.contains('active')) return true;
  var hash = window.location && window.location.hash ? window.location.hash : '';
  return /^#(?:setup(?:&|$)|setup-access$|setup-devices$|devices$)/.test(hash);
}

function _scheduleConnectedServicesRefresh() {
  return _getSetupPrivateServicesLifetime()?.scheduleRefresh() || false;
}

function initConnectedServicesLifecycle() {
  return _getSetupPrivateServicesLifetime()?.initConnectedServicesLifecycle() || false;
}

function _initGwsAccountsStream(context) {
  return _getSetupPrivateServicesLifetime()?.ensureStream(context) || false;
}

function _renderConnectedServices(d, opts, context) {
  var lifetime = _getSetupPrivateServicesLifetime();
  if (!lifetime || !context || !lifetime.isCurrent(context)) return false;
  var previousRenderContext = _gwsRenderContext;
  _gwsRenderContext = context;
  try {
  opts = opts || {};
  d = d || {};
  var container = document.getElementById('setup-svc-accounts-list');
  var matrixEl = document.getElementById('setup-svc-matrix');
  var dotEl = document.getElementById('setup-svc-dot');
  var slackBtn = document.getElementById('setup-svc-slack-btn');
  var addBtn = document.getElementById('setup-svc-add-google-btn');

  _syncGoogleReauthAlert(d);
  var reauthAlert = document.getElementById('setup-gws-reauth-alert');
  var alertButtons = document.querySelectorAll('#setup-gws-reauth-alert button.google-reauth-button');
  for (var alertIndex = 0; alertIndex < alertButtons.length; alertIndex++) {
    (function(btn) {
      var email = btn.getAttribute('data-email');
      var profileId = btn.getAttribute('data-profile-id');
      btn.onclick = function() { reauthGoogleAccount(email, profileId, context, btn); };
      lifetime.bindControl(context, btn);
    })(alertButtons[alertIndex]);
  }

  var frag = document.createDocumentFragment();
  var hasAnyAccount = false;

  if (opts.refreshing) {
    frag.appendChild(_setupRefreshNote(opts.refreshText || 'Refreshing service health...', opts.savedAt));
  }

  var oauthNotice = _renderGoogleOAuthNotice(d);
  if (oauthNotice) frag.appendChild(oauthNotice);

  var profileChooser = _renderGoogleProfileChooser(d, context);
  if (profileChooser) frag.appendChild(profileChooser);

  var profileManualForm = _renderGoogleProfileManualForm(d);
  if (profileManualForm) {
    var saveButton = profileManualForm.querySelector('#setup-gws-profile-save-btn');
    if (saveButton) {
      saveButton.onclick = function() { saveGoogleProfileSource(context, saveButton); };
      lifetime.bindControl(context, saveButton);
    }
    frag.appendChild(profileManualForm);
  }

  frag.appendChild(_renderGoogleOAuthClientForm());

  var automationSummary = _renderGoogleAutomationSummary(d);
  if (automationSummary) frag.appendChild(automationSummary);

  // Slack row
  if (d.slack && d.slack.connected) {
    frag.appendChild(_renderSlackRow(d.slack));
    hasAnyAccount = true;
    if (slackBtn) slackBtn.style.display = 'none';
  } else {
    if (slackBtn) { slackBtn.style.display = ''; slackBtn.textContent = 'Connect Slack'; slackBtn.disabled = false; }
  }

  // Google account rows
  if (d.accounts && d.accounts.length > 0) {
    for (var i = 0; i < d.accounts.length; i++) {
      frag.appendChild(_renderGoogleAccountRow(d.accounts[i]));
    }
    var accountReauthButtons = frag.querySelectorAll('button.google-reauth-button');
    for (var reauthIndex = 0; reauthIndex < accountReauthButtons.length; reauthIndex++) {
      (function(btn) {
        var email = btn.getAttribute('data-email');
        var profileId = btn.getAttribute('data-profile-id');
        btn.onclick = function() { reauthGoogleAccount(email, profileId, context, btn); };
        lifetime.bindControl(context, btn);
      })(accountReauthButtons[reauthIndex]);
    }
    hasAnyAccount = true;
  }

  // macOS native row
  if (d.macosNative) {
    var macRow = _renderMacosNativeRow(d.macosNative);
    if (macRow) { frag.appendChild(macRow); hasAnyAccount = true; }
  }

  if (!hasAnyAccount) {
    var empty = document.createElement('div');
    empty.style.cssText = 'color:var(--fg-dim);font-size:12px;padding:8px 0;';
    empty.textContent = 'No services connected yet.';
    frag.appendChild(empty);
  }

  if (addBtn) {
    addBtn.onclick = function() { addGoogleAccount(null, context, addBtn); };
    lifetime.bindControl(context, addBtn);
  }
  lifetime.bindControls(context, frag);
  if (container) container.replaceChildren(frag);

  // Update add button state
  if (addBtn) {
    if (!d.hasClientSecret) {
      addBtn.title = 'Configure a gws profile with client_secret.json first';
      addBtn.style.opacity = '0.5';
    } else {
      var activeProfile = d.detectedConfig && d.detectedConfig.profileLabel ? d.detectedConfig.profileLabel : '';
      addBtn.title = activeProfile ? 'Connect using ' + activeProfile : '';
      addBtn.style.opacity = '';
    }
  }

  // Service matrix
  if (matrixEl) {
    matrixEl.replaceChildren(_renderServiceMatrix(d.accounts || [], d.slack || {}, d.macosNative || {}));
  }

  // Status dot
  if (dotEl) {
    var googleValid = (d.accounts || []).some(function(a) { return _googleAccountHealth(a).connected; });
    var slackOk = d.slack && d.slack.connected;
    var macOk = d.macosNative && d.macosNative.available;
    dotEl.className = (googleValid || slackOk || macOk) ? 'status-dot ok' : 'status-dot missing';
  }
  lifetime.trackView(context, { container: container, reauthAlert: reauthAlert,
    matrixEl: matrixEl, dotEl: dotEl, slackBtn: slackBtn, addBtn: addBtn });
  return lifetime.isCurrent(context);
  } finally {
    _gwsRenderContext = previousRenderContext;
  }
}

function loadConnectedServices(context) {
  // GitHub starts independently of the GWS load. The already-loaded services module owns
  // the shared bootstrap; memoization stays on this function for the page's lifetime.
  var api = typeof window !== 'undefined' ? window.CTMSetupPrivateServicesLifetime : null;
  if (!loadConnectedServices.githubStart && api && typeof api.createGitHubCardBootstrap === 'function') {
    loadConnectedServices.githubStart = api.createGitHubCardBootstrap({
      window: window,
      document: document,
      getToken: function() {
        return typeof state !== 'undefined' && typeof state.token === 'string' ? state.token : null;
      },
      setupToast: function(message, type) { return setupToast(message, type); },
    });
  }
  if (loadConnectedServices.githubStart) loadConnectedServices.githubStart();
  return _getSetupPrivateServicesLifetime()?.loadConnectedServices(context) || Promise.resolve(null);

}

// Turn an account_mismatch (user picked the wrong Google account in the chooser)
// into a one-click recovery instead of a dead-end error. Returns true if it handled
// the error; otherwise the caller shows the plain error toast.
function _handleGoogleAuthError(pd, profileId, context) {
  var lifetime = _getSetupPrivateServicesLifetime();
  if (!lifetime || !context) return Promise.resolve(false);
  return lifetime.handleGoogleAuthError(context, pd, profileId);
}

function addGoogleAccount(profileId, context, button) {
  var btn = button || (profileId
    ? document.querySelector('[data-gws-profile-add="' + profileId + '"]')
    : document.getElementById('setup-svc-add-google-btn'));
  if (!btn) btn = document.getElementById('setup-svc-add-google-btn');
  return _getSetupPrivateServicesLifetime()?.addGoogleAccount(profileId, context, btn) || false;
}

function saveGoogleProfileSource(context, button) {
  return _getSetupPrivateServicesLifetime()?.saveGoogleProfileSource(context, button) || false;
}

function saveGoogleOAuthClient() {
  return _getSetupPrivateServicesLifetime()?.saveGoogleOAuthClient() || false;
}

function removeGoogleAccount(email, profileId) {
  return _getSetupPrivateServicesLifetime()?.removeGoogleAccount(email, profileId) || false;
}

function setDefaultGoogleAccount(email, profileId) {
  return _getSetupPrivateServicesLifetime()?.setDefaultGoogleAccount(email, profileId) || false;
}

function reauthGoogleAccount(email, profileId, context, button) {
  return _getSetupPrivateServicesLifetime()?.reauthGoogleAccount(email, profileId, context, button) || false;
}

// ── Detect key ──────────────────────────────────────────────────────
async function detectKey() {
  var btn = document.getElementById('setup-detect-btn');
  var errMsg = document.getElementById('setup-save-err');
  var testEl = document.getElementById('setup-test-result');
  errMsg.style.display = 'none'; testEl.style.display = 'none';
  btn.disabled = true; btn.textContent = 'Detecting\u2026';
  try {
    var r = await fetch('/api/setup/detect-key');
    var d = await r.json().catch(function() { return {}; }); // expected: a refusal body may not be JSON
    // Detect-key returns raw credentials, so the server answers it only for this machine's
    // own browser (403 loopback_only from a remote device); say so instead of "no key found".
    if (r.status === 403 && d.error === 'loopback_only') {
      d = { found: false, hint: 'Auto-detect reads keys from this machine and only runs in a browser on the machine itself. Enter the key manually here.' };
    }
    if (d.found) {
      document.getElementById('setup-api-key').value = '';
      document.getElementById('setup-api-key').placeholder = '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022 (from ' + (d.source || 'environment') + ')';
      document.getElementById('setup-api-dot').className = 'status-dot ok';
      if (d.model) {
        document.getElementById('setup-memda-model').value = d.model;
      }
      var ownerVal = document.getElementById('setup-owner-name').value.trim();
      var modelVal = document.getElementById('setup-memda-model').value;
      var saveBody = { owner_name: ownerVal, model: modelVal };
      if (d.gateway) saveBody.gateway = d.gateway; else saveBody.api_key = d.key;
      await fetch('/api/setup/save', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(saveBody),
      });
      setupToast('Detected: ' + (d.source || 'environment'));
      setTimeout(testKey, 1800);
    } else {
      errMsg.textContent = d.hint || 'No API key found. Enter one manually.';
      errMsg.style.display = 'block';
    }
  } catch (e) { errMsg.textContent = e.message; errMsg.style.display = 'block'; }
  btn.textContent = 'Auto-detect'; btn.disabled = false;
}

// ── Data dirs ───────────────────────────────────────────────────────
async function saveDataDirs() {
  var errMsg = document.getElementById('setup-dir-err');
  errMsg.style.display = 'none';
  var ctmDir = document.getElementById('setup-ctm-data-dir').value.trim();
  var memdaDir = document.getElementById('setup-memda-data-dir').value.trim();
  if (!ctmDir && !memdaDir) { errMsg.textContent = 'Enter at least one path.'; errMsg.style.display = 'block'; return; }
  var checks = await Promise.all([
    ctmDir ? fetch('/api/setup/check-dir', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({dir: ctmDir}) }).then(function(r){return r.json();}) : {exists:false},
    memdaDir ? fetch('/api/setup/check-dir', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({dir: memdaDir}) }).then(function(r){return r.json();}) : {exists:false},
  ]);
  var ctmCheck = checks[0], memdaCheck = checks[1];
  var copyData = false;
  var hasExisting = ctmCheck.has_ctm_db || memdaCheck.has_brain_db;
  if (hasExisting) {
    var parts = [];
    if (ctmCheck.has_ctm_db) parts.push('CTM database');
    if (memdaCheck.has_brain_db) parts.push('Memda brain');
    if (!confirm('Found existing ' + parts.join(' and ') + ' at the new path.\n\nClick OK to use it, or Cancel to abort.')) return;
  } else {
    copyData = confirm('The new directory is empty. Copy current databases to it?\n\nOK = Copy  |  Cancel = Start fresh');
  }
  try {
    var r = await fetch('/api/setup/save-dirs', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ctm_data_dir: ctmDir, memda_data_dir: memdaDir, copy_data: copyData }),
    });
    var d = await r.json();
    if (d.ok) {
      setupToast('Directories saved \u2014 restarting\u2026');
      setTimeout(function() { window.location.reload(); }, 4000);
    } else { errMsg.textContent = d.error || 'Save failed.'; errMsg.style.display = 'block'; }
  } catch (e) { errMsg.textContent = e.message; errMsg.style.display = 'block'; }
}

// ── Phone access / transport ────────────────────────────────────────
var _lastNetworkSettings = null;
var _lastRemoteStatus = null;
var _selectedPhoneAccessMethod = 'microsoft';
var _phoneAccessMethodTouched = false;

function _setNetworkStatus(text, ok) {
  var el = document.getElementById('setup-network-status');
  if (el) {
    el.textContent = text;
    el.style.color = ok ? 'var(--green, #9ece6a)' : 'var(--fg-dim)';
  }
  var dot = document.getElementById('setup-network-dot');
  if (dot) dot.className = 'status-dot ' + (ok ? 'ok' : 'missing');
}

function _upsertOption(select, value, label) {
  for (var i = 0; i < select.options.length; i++) {
    if (select.options[i].value === value) {
      select.options[i].textContent = label;
      return;
    }
  }
  var opt = document.createElement('option');
  opt.value = value;
  opt.textContent = label;
  select.appendChild(opt);
}

function _firstListValue(value) {
  return String(value || '').split(/[\s,]+/).map(function(s) { return s.trim(); }).filter(Boolean)[0] || '';
}

function _originFromUrl(value) {
  try { return new URL(value).origin; } catch { return ''; }
}

function _originFromHost(value) {
  var host = _firstListValue(value);
  if (!host) return '';
  return _originFromUrl(/^https?:\/\//i.test(host) ? host : 'https://' + host);
}

function _isLoopbackOrigin(value) {
  try {
    var u = new URL(String(value || ''), window.location.href);
    var host = String(u.hostname || '').toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch (_) {
    return false;
  }
}

function _normalizedOrigin(value) {
  try {
    return new URL(String(value || '').trim(), window.location.href).origin.toLowerCase();
  } catch (_) {
    return '';
  }
}

// The `relay` block GET /api/setup/network already returns
// ({ configured, available, hostname, connected, cert_not_after, usage }). The
// rev-1 hosted relay app origin is gone: the relay's phone URL is this box's own
// https://<hostname>/m/.
function _memdaRelayStatus(d) {
  var direct = d && d.relay;
  if (direct) return direct;
  return (_lastNetworkSettings && _lastNetworkSettings.relay) || null;
}

function _relayMobileUrl(relay) {
  return relay && relay.hostname ? 'https://' + relay.hostname + '/m/' : '';
}

function _firstRemoteOrigin(values) {
  var list = Array.isArray(values) ? values : String(values || '').split(/[\s,]+/);
  for (var i = 0; i < list.length; i++) {
    var raw = String(list[i] || '').trim();
    if (!raw) continue;
    var origin = _originFromUrl(raw) || _originFromHost(raw);
    if (origin && !_isLoopbackOrigin(origin)) return origin;
  }
  return '';
}

function _cloudflareOrigin(d) {
  var cf = (d && d.cloudflare_access) || {};
  var auto = (d && d.cloudflare_automation) || {};
  var managed = auto.managed_tunnel || {};
  var managedOrigin = _originFromUrl(managed.mobile_url || '') || _originFromUrl(managed.origin || '') || _originFromHost(managed.hostname || '');
  if (managedOrigin) return managedOrigin;
  return _originFromHost(Array.isArray(cf.hosts) ? cf.hosts.join(',') : cf.hosts);
}

function _remoteRelayStatus(d) {
  return (d && d.remote_relay) || _lastRemoteStatus || null;
}

function _memdaRemoteReady(d) {
  var remote = _remoteRelayStatus(d);
  return !!(remote && remote.ok && remote.configured);
}

function _memdaRemoteHostedPairingReady(d) {
  var relay = _memdaRelayStatus(d);
  return !!(relay && relay.configured && relay.connected);
}

function _memdaRemoteMobileUrl(d) {
  return _relayMobileUrl(_memdaRelayStatus(d));
}

function _memdaRemoteUsableMobileUrl(d) {
  return _memdaRemoteHostedPairingReady(d) ? _memdaRemoteMobileUrl(d) : '';
}

function _canonicalPhoneOrigin(d) {
  var sources = [
    d && d.canonical_origin,
    d && d.canonicalOrigin,
    d && d.origin_stability && d.origin_stability.canonical,
    d && d.remote_relay && d.remote_relay.canonical_origin,
    d && d.remote_relay && d.remote_relay.canonicalOrigin,
    _lastRemoteStatus && _lastRemoteStatus.canonical_origin,
    _lastRemoteStatus && _lastRemoteStatus.canonicalOrigin,
  ];
  for (var i = 0; i < sources.length; i++) {
    var item = sources[i];
    var raw = item && typeof item === 'object' ? (item.origin || item.canonical_origin) : item;
    var origin = _normalizedOrigin(raw);
    if (origin && !_isLoopbackOrigin(origin)) return origin;
  }
  return '';
}

function _microsoftTunnelStatus(d) {
  return (d && d.microsoft_dev_tunnel) || {};
}

function _microsoftTunnelReady(d) {
  var ms = _microsoftTunnelStatus(d);
  var managed = ms.managed_tunnel || {};
  return !!(ms.installed && ms.signed_in && managed.running && (managed.origin || ms.origin));
}

function _microsoftTunnelCanStart(d) {
  var ms = _microsoftTunnelStatus(d);
  return !!(ms.installed && ms.signed_in);
}

function _microsoftTunnelAccess(ms) {
  ms = ms || {};
  var managed = ms.managed_tunnel || {};
  return managed.access || ms.access || {};
}

function _normalizeMicrosoftTunnelAccessMode(mode) {
  var raw = String(mode || '').trim().toLowerCase().replace(/[-\s]+/g, '_');
  if (raw === 'private' || raw === 'microsoft' || raw === 'private_microsoft') return 'private_microsoft';
  if (raw === 'anonymous' || raw === 'public' || raw === 'ctm_auth' || raw === 'ctm_authenticated') return 'ctm_authenticated';
  return '';
}

function _microsoftTunnelCurrentAccessMode(ms) {
  ms = ms || {};
  var managed = ms.managed_tunnel || {};
  var access = _microsoftTunnelAccess(ms);
  return _normalizeMicrosoftTunnelAccessMode(access.mode || managed.access_mode || ms.access_mode) || 'ctm_authenticated';
}

function _microsoftTunnelSelectedAccessMode(ms) {
  if (!_microsoftTunnelAccessModeTouched) {
    var current = _microsoftTunnelCurrentAccessMode(ms);
    _microsoftTunnelAccessMode = current === 'ctm_authenticated' ? current : 'ctm_authenticated';
  }
  return _normalizeMicrosoftTunnelAccessMode(_microsoftTunnelAccessMode) || 'ctm_authenticated';
}

function _microsoftTunnelUsesCtmAuth(ms) {
  return _microsoftTunnelSelectedAccessMode(ms) === 'ctm_authenticated';
}

function _microsoftAccessModeMatchesSelection(ms) {
  return _microsoftTunnelCurrentAccessMode(ms) === _microsoftTunnelSelectedAccessMode(ms);
}

function _microsoftNeedsPrivateAccessReset(ms) {
  var access = _microsoftTunnelAccess(ms);
  return !!(access.needs_private_reset || access.stale_anonymous_access || (access.mode === 'private_microsoft' && access.anonymous_connect));
}

function _microsoftTunnelAccountText(ms) {
  ms = ms || {};
  return ms.account && (ms.account.display || ms.account.email || ms.account.name || ms.account.id) || '';
}

function _microsoftKeepAwakeStatus(ms) {
  return (ms && ms.keep_awake) || {};
}

function _microsoftAvailabilityCopy(ms, ready) {
  ms = ms || {};
  var managed = ms.managed_tunnel || {};
  var keepAwake = _microsoftKeepAwakeStatus(ms);
  if (ready && keepAwake.enabled && keepAwake.running) {
    return { text: 'Keeping this Mac awake for phone access.', tone: 'ok' };
  }
  if (ready && keepAwake.enabled && !keepAwake.running) {
    return { text: keepAwake.error || 'Keep-awake is enabled but not active. Use Recover now or turn it off and on again.', tone: 'warn' };
  }
  if (ready) {
    return { text: 'Available while this Mac is awake. Enable keep-awake if your phone must reconnect after idle time.', tone: '' };
  }
  if (managed.desired_running && !managed.running) {
    return { text: managed.watchdog_error || 'Tunnel should be running. CTM will try to recover it after wake.', tone: managed.watchdog_error ? 'error' : 'warn' };
  }
  return { text: 'Start the tunnel before phone access can stay available.', tone: '' };
}

function _microsoftTunnelPhoneAuthText(ms) {
  if (_microsoftNeedsPrivateAccessReset(ms)) {
    return 'Anonymous tunnel access is still enabled. Reset to private before relying on the phone URL.';
  }
  if (_microsoftTunnelUsesCtmAuth(ms)) {
    return 'The phone URL reaches CTM directly. CTM still requires pairing, device token, route permissions, and a paired device token.';
  }
  return 'Remote browsers pass Microsoft/GitHub tunnel auth first; CTM still requires pairing, device token, route permissions, and a paired device token.';
}

function _microsoftTunnelOrigin(d) {
  var ms = _microsoftTunnelStatus(d);
  var managed = ms.managed_tunnel || {};
  return _originFromUrl(managed.mobile_url || '')
    || _originFromUrl(ms.mobile_url || '')
    || _originFromUrl(managed.origin || '')
    || _originFromUrl(ms.origin || '');
}

function _tailscaleOrigin(d) {
  var health = _healthByMethod.tailscale || {};
  if (health.pairable && health.origin) return _originFromUrl(health.origin);
  return '';
}

function _defaultPhoneAccessMethod(d) {
  // Prefer the live recommended method (the one that's actually working); else Microsoft
  // tunnel (simplest — no VPN app, no custom domain).
  if (_lastConnectionHealth && _lastConnectionHealth.recommended) return _lastConnectionHealth.recommended;
  return 'microsoft';
}

function _preferredPhoneOrigin(d, method) {
  var selected = method || _selectedPhoneAccessMethod || _defaultPhoneAccessMethod(d);
  if (selected === 'microsoft') {
    var microsoftHealth = _healthByMethod.microsoft || {};
    return microsoftHealth.pairable ? _originFromUrl(microsoftHealth.origin || '') : '';
  }
  if (selected === 'memda') {
    var memdaHealth = _healthByMethod.memda || {};
    return memdaHealth.pairable ? _originFromUrl(memdaHealth.origin || '') : '';
  }
  return _tailscaleOrigin(d);
}

function _setPhoneOrigin(origin, force) {
  var deviceOrigin = document.getElementById('setup-device-origin');
  if (!deviceOrigin || !origin) return false;
  var current = String(deviceOrigin.value || '').trim();
  var previousAuto = deviceOrigin.getAttribute('data-auto-origin') || '';
  var shouldSet = force
    || !current
    || current === window.location.origin
    || _isLoopbackOrigin(current)
    || current === previousAuto;
  if (shouldSet) {
    deviceOrigin.value = origin;
    deviceOrigin.setAttribute('data-auto-origin', origin);
    return current !== origin;
  }
  return false;
}

function _clearPhoneOriginIfAuto() {
  var deviceOrigin = document.getElementById('setup-device-origin');
  if (!deviceOrigin) return;
  var current = String(deviceOrigin.value || '').trim();
  var previousAuto = deviceOrigin.getAttribute('data-auto-origin') || '';
  if (!current || current === previousAuto) {
    deviceOrigin.value = '';
    deviceOrigin.setAttribute('data-auto-origin', '');
  }
}

function _phoneOriginEmptyHint(method) {
  if (method === 'memda') return 'Connect Memda Remote to generate a phone URL';
  if (method === 'microsoft') return 'Start the Microsoft tunnel to generate a phone URL';
  return 'Sign in to Tailscale to generate a phone URL';
}

function _recommendedPhoneUrlIsCopyable(value) {
  return /^https?:\/\//i.test(String(value || '').trim());
}

function _renderRecommendedPhoneCopy(value) {
  var button = document.getElementById('setup-phone-best-copy');
  var label = document.getElementById('setup-phone-best-copy-label');
  if (!button && !label) return;
  var text = String(value || '').trim();
  var copyable = _recommendedPhoneUrlIsCopyable(text);
  if (_recommendedPhoneCopyTimer && text !== _recommendedPhoneCopiedValue) {
    clearTimeout(_recommendedPhoneCopyTimer);
    _recommendedPhoneCopyTimer = null;
  }
  var copied = copyable
    && text === _recommendedPhoneCopiedValue
    && Date.now() < _recommendedPhoneCopiedUntil;
  if (button) {
    button.disabled = !copyable;
    button.classList.toggle('is-copied', copied);
    button.setAttribute('data-copy-value', copyable ? text : '');
    button.setAttribute('aria-label', copyable ? ('Copy phone URL ' + text) : 'No phone URL available to copy');
  }
  if (label) label.textContent = copied ? 'Copied' : 'Copy';
}

async function _writeTextToClipboard(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    await navigator.clipboard.writeText(text);
    return;
  }
  var area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.left = '-9999px';
  area.style.top = '0';
  document.body.appendChild(area);
  area.select();
  try {
    var ok = document.execCommand && document.execCommand('copy');
    if (!ok) throw new Error('Copy command failed');
  } finally {
    area.remove();
  }
}

function _renderRecommendedPhoneOrigin(origin, method) {
  // Until /api/setup/network resolves, _lastNetworkSettings is null and we
  // cannot know the real origin yet — show an explicit loading state instead
  // of a fake placeholder URL that reads as a real (wrong) value.
  var loaded = _lastNetworkSettings !== null;
  var label = document.getElementById('setup-phone-best-label');
  var memdaReady = method === 'memda' && _memdaRemoteHostedPairingReady(_lastNetworkSettings || {});
  var canonical = _canonicalPhoneOrigin(_lastNetworkSettings || {});
  var usingCanonical = !!(canonical && origin && _normalizedOrigin(origin) === canonical);
  if (label) label.textContent = method === 'memda'
    ? (memdaReady ? 'Memda Relay URL' : 'Memda Relay status')
    : (usingCanonical ? 'Stable phone URL' : (method === 'microsoft' ? 'Microsoft tunnel URL' : 'Recommended Tailscale URL'));
  var best = document.getElementById('setup-phone-best-url');
  var bestText = !loaded
    ? 'Resolving…'
    : (method === 'memda'
      ? (memdaReady ? _memdaRemoteUsableMobileUrl(_lastNetworkSettings || {}) : 'Relay not connected')
      : (origin ? origin.replace(/\/+$/, '') + '/m/' : (method === 'microsoft' ? 'Connection not ready' : '')));
  if (best) best.textContent = bestText;
  _renderRecommendedPhoneCopy(bestText);
  var phoneInput = document.getElementById('setup-device-origin');
  if (phoneInput) phoneInput.placeholder = origin
    ? ''
    : (!loaded ? 'Resolving phone URL…' : (memdaReady ? '' : _phoneOriginEmptyHint(method)));
}

function _renderPhoneSetupGuidance(method, d) {
  var title = document.getElementById('setup-phone-guidance-title');
  var body = document.getElementById('setup-phone-guidance-body');
  if (!title || !body) return;
  if (method === 'microsoft') {
    var ms = _microsoftTunnelStatus(d);
    title.textContent = 'Phone setup: Microsoft tunnel';
    body.textContent = (_healthByMethod.microsoft || {}).pairable === true
      ? 'Open the Microsoft tunnel URL in Safari or Chrome, then scan or open the CTM pairing link. ' + _microsoftTunnelPhoneAuthText(ms)
      : ((_healthByMethod.microsoft || {}).detail || 'Wait for the Microsoft tunnel connection check, or click Set Up if it is not configured.');
    return;
  }
  if (method === 'memda') {
    title.textContent = 'Phone setup: Memda Relay';
    body.textContent = _memdaRemoteHostedPairingReady(d)
      ? 'Open ' + _memdaRemoteMobileUrl(d) + ' on your phone, then complete the pairing link from this Mac. CTM keeps running locally and the phone sends typed remote-control actions through your own relay.'
      : 'This Mac is not enrolled in a Memda Relay, so there is no relay phone URL yet. Enroll a relay slug below, or choose Microsoft tunnel or Tailscale for phone access.';
    return;
  }
  title.textContent = 'Phone setup: Tailscale';
  body.textContent = 'Install the Tailscale app on your phone, sign in to the same tailnet as this Mac, and keep the VPN connected before opening the pairing link.';
}

function _hideDeviceClaim() {
  var panel = document.getElementById('setup-device-claim');
  var img = document.getElementById('setup-device-qr');
  var url = document.getElementById('setup-device-claim-url');
  if (panel) panel.style.display = 'none';
  if (img) img.removeAttribute('src');
  if (url) url.textContent = '';
  _activeDeviceClaim = null;
  clearTimeout(_deviceClaimScopeUpdateTimer);
  _setDeviceScopeStatus('Choose permissions before Pair Phone. CTM saves them and writes them into the QR claim when it is created.', '');
}

function _renderDeviceClaimAction(d) {
  var btn = document.getElementById('setup-device-pair-btn');
  var originInput = document.getElementById('setup-device-origin');
  if (!btn) return;
  var method = _selectedPhoneAccessMethod || _defaultPhoneAccessMethod(d);
  if (method === 'microsoft') {
    var msHealth = _healthByMethod.microsoft || {};
    var msReady = msHealth.pairable === true;
    btn.disabled = !msReady;
    btn.textContent = msReady ? 'Pair Phone' : 'Connection Not Ready';
    if (originInput) originInput.disabled = !msReady;
    if (!msReady) {
      _hideDeviceClaim();
      _setDeviceScopeStatus(msHealth.detail || 'Wait for the Microsoft tunnel connection check before creating a QR.', 'warn');
    } else if (!_deviceClaimVisible()) {
      _setDeviceScopeStatus('Selected permissions for the next QR: ' + _scopeListText(_selectedDeviceScopes()) + '.', '');
    }
    return;
  }
  if (method === 'memda') {
    var hostedReady = _memdaRemoteHostedPairingReady(d);
    btn.disabled = !hostedReady;
    btn.textContent = hostedReady ? 'Pair with Memda Relay' : 'Relay Not Connected';
    if (originInput) originInput.disabled = !hostedReady;
    if (!hostedReady) {
      _hideDeviceClaim();
      _setDeviceScopeStatus('The Memda Relay client on this Mac is not connected. These permission choices are saved for the next QR after pairing is available.', 'warn');
    } else if (!_deviceClaimVisible()) {
      _setDeviceScopeStatus('Selected permissions for the next Memda Relay QR: ' + _scopeListText(_selectedDeviceScopes()) + '.', '');
    }
    return;
  }
  if (originInput) originInput.disabled = false;
  btn.disabled = false;
  btn.textContent = 'Pair Phone';
  if (!_deviceClaimVisible()) {
    _setDeviceScopeStatus('Selected permissions for the next QR: ' + _scopeListText(_selectedDeviceScopes()) + '.', '');
  }
}

function _applySelectedPhoneOrigin(d, force) {
  var method = _selectedPhoneAccessMethod || _defaultPhoneAccessMethod(d);
  var origin = _preferredPhoneOrigin(d, method);
  var originChanged = false;
  if (origin) originChanged = _setPhoneOrigin(origin, !!force || method === 'microsoft');
  else _clearPhoneOriginIfAuto();
  _renderRecommendedPhoneOrigin(origin, method);
  _renderPhoneSetupGuidance(method, d);
  if (originChanged) _invalidateVisibleDeviceClaimForOrigin(origin);
  else _validateVisibleDeviceClaimOrigin();
  _renderDeviceClaimAction(d);
}

function _setMethodBadge(id, text, tone) {
  var el = document.getElementById(id);
  if (!el) return;
  el.textContent = text;
  el.className = 'setup-method-badge' + (tone ? ' ' + tone : '');
}

// The "Used for pairing" pill carries the selection state. The method
// tiles that used aria-pressed were deleted, so this only toggles the pill.
function _setMethodButton(id, selected) {
  var pill = document.getElementById(id + '-inuse');
  if (pill) pill.hidden = !selected;
}

function _setMicrosoftActionStatus(text, tone) {
  var el = document.getElementById('setup-ms-action-status');
  if (!el) return;
  el.textContent = text || '';
  el.style.display = text ? '' : 'none';
  el.style.color = tone === 'error' ? 'var(--red, #f7768e)'
    : (tone === 'ok' ? 'var(--green, #9ece6a)'
      : (tone === 'warning' ? 'var(--yellow, #e0af68)' : 'var(--fg-dim)'));
}

function _sleep(ms) {
  return new Promise(function(resolve) { setTimeout(resolve, ms); });
}

function _setMicrosoftStep(id, state) {
  var el = document.getElementById(id);
  if (!el) return;
  el.classList.remove('done', 'active', 'pending');
  el.classList.add(state || 'pending');
}

function _processTail(process) {
  return process && process.tail ? String(process.tail).trim() : '';
}

function _renderMicrosoftProgress(progress) {
  var panel = document.getElementById('setup-ms-progress');
  if (!panel) return;
  var stateEl = document.getElementById('setup-ms-progress-state');
  var logEl = document.getElementById('setup-ms-progress-log');
  var fallback = document.getElementById('setup-ms-login-fallback');
  var note = document.getElementById('setup-ms-login-note');
  var loginUrl = document.getElementById('setup-ms-login-url');
  var codeWrap = document.getElementById('setup-ms-login-code-wrap');
  var codeEl = document.getElementById('setup-ms-login-code');
  var copyCode = document.getElementById('setup-ms-login-copy');
  var checkLogin = document.getElementById('setup-ms-login-check');
  var regenerateCode = document.getElementById('setup-ms-login-regenerate');
  var install = progress && progress.install || {};
  var login = progress && progress.login || {};
  var installTail = _processTail(install);
  var loginTail = _processTail(login);
  var signedInProgress = !!login.signed_in;
  var hasLoginFallback = !signedInProgress && !!(login.login_url || login.device_code);
  var show = !!(install.running || login.running || installTail || loginTail || hasLoginFallback || install.error || login.error);
  panel.style.display = show ? '' : 'none';
  if (!show) return;

  var state = 'Waiting...';
  if (install.running) state = 'Installing Microsoft Dev Tunnels...';
  else if (install.error) state = 'Install failed';
  else if (typeof install.exit_code === 'number' && install.exit_code !== 0) state = 'Install exited with code ' + install.exit_code;
  else if (login.error) state = 'Sign-in failed';
  else if (typeof login.exit_code === 'number' && login.exit_code !== 0) state = 'Sign-in exited with code ' + login.exit_code;
  else if (login.signed_in) state = 'Signed in';
  else if (login.running) state = 'Waiting for sign-in...';
  else if (login.finished_at) state = 'Sign-in process finished';
  else if (install.finished_at) state = 'Install finished';
  if (stateEl) stateEl.textContent = state;

  if (loginUrl) {
    var loginProvider = login.provider_label || (String(login.login_url || '').indexOf('github.com') >= 0 ? 'GitHub' : 'Microsoft');
    loginUrl.href = login.login_url || '#';
    loginUrl.textContent = login.device_code ? 'Open ' + loginProvider + ' code page' : 'Open sign-in page';
    loginUrl.style.display = login.login_url ? '' : 'none';
  }
  var isBrowserAuth = String(login.auth_mode || '') === 'browser';
  if (note) {
    var noteProvider = login.provider_label || (String(login.login_url || '').indexOf('github.com') >= 0 ? 'GitHub' : 'Microsoft');
    note.textContent = login.device_code
      ? 'Enter this code on the ' + noteProvider + ' page. Nothing will be sent to your phone; CTM does not choose your account.'
      : (isBrowserAuth
        ? 'Your browser opens to the Microsoft sign-in. Finish every prompt — CTM completes sign-in automatically once Dev Tunnels signs in. If the browser did not open, use the link below.'
        : 'Finish the Microsoft/GitHub sign-in in the browser. CTM will detect the account only after Dev Tunnels signs in.');
  }
  var localhostNote = document.getElementById('setup-ms-login-localhost-note');
  if (localhostNote) {
    // Browser-auth (the default for Microsoft on devtunnel >= 1.0.1886) completes
    // via a localhost listener, so there is NO bogus localhost error to warn about.
    // The legacy device-code flow bounces some Microsoft accounts to a localhost
    // reply URL that nothing is listening on AND never completes the sign-in — so
    // if we are ever on that path, tell the truth instead of falsely reassuring.
    var providerIsGitHub = String(login.provider || '').toLowerCase() === 'github'
      || String(login.provider_label || '').toLowerCase() === 'github'
      || String(login.login_url || '').indexOf('github.com') >= 0;
    var showLocalhostNote = !signedInProgress && !!login.device_code && !providerIsGitHub;
    if (showLocalhostNote) {
      localhostNote.textContent = 'If your browser ends on a “localhost can’t be reached” / “must include ‘response_type’” error, this device-code sign-in did NOT complete. Click the Microsoft account button to retry with browser sign-in (recommended), or use GitHub.';
    }
    localhostNote.style.display = showLocalhostNote ? '' : 'none';
  }
  if (codeEl) codeEl.textContent = login.device_code || '';
  if (codeWrap) codeWrap.style.display = login.device_code ? '' : 'none';
  if (copyCode) copyCode.style.display = login.device_code ? '' : 'none';
  if (checkLogin) {
    checkLogin.style.display = hasLoginFallback || login.finished_at ? '' : 'none';
    checkLogin.disabled = !!_microsoftLoginCheckInFlight;
    checkLogin.textContent = _microsoftLoginCheckInFlight ? 'Checking...' : 'Check Sign-In';
  }
  if (regenerateCode) {
    regenerateCode.style.display = login.device_code ? '' : 'none';
    regenerateCode.disabled = !!_microsoftSetupInFlight;
    regenerateCode.title = 'Start a fresh ' + _msProviderLabel() + ' device-code sign-in if this code expired.';
  }
  var tryOther = document.getElementById('setup-ms-login-try-other');
  if (tryOther) {
    // Sign-in failed or is dragging: offer the other account type so a broken
    // Microsoft login is never a dead end (and vice versa).
    var otherLabel = _msLoginProvider() === 'github' ? 'Microsoft' : 'GitHub';
    tryOther.textContent = 'Try ' + otherLabel + ' instead';
    tryOther.style.display = (login.error || login.error_code || hasLoginFallback) && !signedInProgress ? '' : 'none';
  }
  if (fallback) fallback.style.display = hasLoginFallback ? '' : 'none';

  if (logEl) {
    var blocks = [];
    if (installTail) blocks.push('$ ' + (install.command || CtmServerOsText.devtunnelInstall(CtmServerOsText.fromSettings(_lastNetworkSettings))) + '\n' + installTail);
    if (loginTail) blocks.push('$ ' + (login.command || 'devtunnel user login -g -d') + '\n' + loginTail);
    logEl.textContent = blocks.join('\n\n').slice(-24000) || 'Waiting for command output...';
    logEl.scrollTop = logEl.scrollHeight;
  }
}

async function copyMicrosoftLoginCode() {
  var codeEl = document.getElementById('setup-ms-login-code');
  var code = codeEl ? String(codeEl.textContent || '').trim() : '';
  if (!code) return;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(code);
      setupToast('Microsoft sign-in code copied');
    }
  } catch {
    setupToast('Copy failed', 'error');
  }
}

async function checkMicrosoftTunnelLogin(options) {
  var opts = options || {};
  if (_microsoftLoginCheckInFlight) return null;
  _microsoftLoginCheckInFlight = true;
  var err = document.getElementById('setup-network-err');
  var btn = document.getElementById('setup-ms-login-check');
  if (err && !opts.silent) err.style.display = 'none';
  if (btn) { btn.disabled = true; btn.textContent = 'Checking...'; }
  try {
    var r = await fetch('/api/setup/network/microsoft-dev-tunnel/login/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    var d = await r.json();
    var setup = d.setup || d.microsoft_dev_tunnel || null;
    if (setup) {
      var settings = _lastNetworkSettings || {};
      settings.microsoft_dev_tunnel = setup;
      _lastNetworkSettings = settings;
      _renderMicrosoftDevTunnelSetup(setup, settings);
      _renderAccessMethodSelection(settings);
      _renderPhoneSetupGuidance(_selectedPhoneAccessMethod || 'microsoft', settings);
    }
    if (d.progress) _renderMicrosoftProgress(d.progress);
    if (d.ok) {
      var display = d.account && d.account.display ? d.account.display : '';
      if (!opts.silent) _setMicrosoftActionStatus(display ? 'Dev Tunnels signed in as ' + display + '.' : 'Dev Tunnels sign-in verified.', 'ok');
      return d;
    }
    if (!opts.silent) _setMicrosoftActionStatus(d.error || 'Dev Tunnels is not signed in yet. Finish the browser sign-in, then check again.', 'warning');
    return d;
  } catch (e) {
    if (!opts.silent) {
      if (err) { err.textContent = e.message; err.style.display = 'block'; }
      _setMicrosoftActionStatus(e.message || 'Could not check Dev Tunnels sign-in', 'error');
    }
    return null;
  } finally {
    _microsoftLoginCheckInFlight = false;
    if (btn) { btn.disabled = false; btn.textContent = 'Check Sign-In'; }
  }
}

async function regenerateMicrosoftLoginCode() {
  var err = document.getElementById('setup-network-err');
  var btn = document.getElementById('setup-ms-login-regenerate');
  if (err) err.style.display = 'none';
  var original = btn ? btn.textContent : 'New Code';
  if (btn) { btn.disabled = true; btn.textContent = 'Starting...'; }
  try {
    await _postMicrosoftTunnelLogin(true, { forceNew: true });
    _setMicrosoftActionStatus('New GitHub sign-in code generated. Use the newest code shown below.', 'ok');
    setupToast('New Microsoft tunnel sign-in code generated');
  } catch (e) {
    if (err) { err.textContent = e.message; err.style.display = 'block'; }
    _setMicrosoftActionStatus(e.message || 'Could not generate a new sign-in code', 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = original; }
  }
}

async function _loadMicrosoftProgress() {
  try {
    var r = await fetch('/api/setup/network/microsoft-dev-tunnel/progress');
    var d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || 'Microsoft tunnel progress unavailable');
    _renderMicrosoftProgress(d.progress || {});
    var login = d.progress && d.progress.login || {};
    var ms = _lastNetworkSettings && _lastNetworkSettings.microsoft_dev_tunnel || {};
    var checkedAt = Date.parse(login.login_checked_at || '');
    var checkStale = !Number.isFinite(checkedAt) || Date.now() - checkedAt > 5000;
    // The CLI subprocess has exited but its signed-in state hasn't been confirmed yet.
    var finishedUnverified = login.configured
      && !login.running
      && !!login.finished_at
      && login.exit_code === 0
      && !login.signed_in
      && !ms.signed_in;
    // A device-code sign-in is still running. The browser may already have completed
    // auth (showing the harmless localhost error) before the CLI subprocess settles,
    // so poll `devtunnel user show` as the source of truth — this flips the page to
    // Connected on its own instead of waiting on process exit or a manual check.
    // Device-code shows a code; browser-auth (auth_mode==='browser') has a
    // login_url and no code. Both complete asynchronously while the CLI process
    // is still running, so poll user show in either mode.
    var runningDeviceUnverified = login.configured
      && !!login.running
      && (!!login.device_code || String(login.auth_mode || '') === 'browser' || !!login.login_url)
      && !login.signed_in
      && !ms.signed_in;
    var shouldCheckLogin = (finishedUnverified || runningDeviceUnverified)
      && !_microsoftLoginCheckInFlight
      && checkStale;
    if (shouldCheckLogin) {
      checkMicrosoftTunnelLogin({ silent: true }).catch(function() {});
    }
    return d.progress || {};
  } catch (e) {
    _setMicrosoftActionStatus(e.message || 'Microsoft tunnel progress unavailable', 'error');
    return {};
  }
}

function _startMicrosoftProgressPolling() {
  if (_microsoftProgressPollTimer) return;
  _microsoftProgressPollTimer = setInterval(function() {
    _loadMicrosoftProgress().then(function(progress) {
      var install = progress && progress.install || {};
      var login = progress && progress.login || {};
      if (!_microsoftSetupInFlight && !install.running && !login.running) {
        clearInterval(_microsoftProgressPollTimer);
        _microsoftProgressPollTimer = null;
      }
    });
  }, 1500);
}

function _renderMicrosoftTunnelTraffic(traffic) {
  var list = document.getElementById('setup-ms-traffic');
  if (!list) return;
  var entries = traffic && Array.isArray(traffic.entries) ? traffic.entries : [];
  if (!entries.length) {
    list.innerHTML = '<div class="setup-device-empty">No Microsoft tunnel traffic captured yet.</div>';
    return;
  }
  list.innerHTML = entries.slice(0, 12).map(function(entry) {
    var status = Number(entry.status || 0);
    var statusTone = status >= 200 && status < 400 ? 'var(--green, #9ece6a)' : (status >= 400 ? 'var(--red, #f7768e)' : 'var(--fg-dim)');
    var when = entry.at ? new Date(entry.at).toLocaleTimeString() : '';
    return '<div class="setup-device-row">'
      + '<div style="min-width:0;">'
      + '<strong>' + _escHtml((entry.method || 'GET') + ' ' + (entry.path || '/')) + '</strong>'
      + '<span>' + _escHtml(entry.host || '') + '</span>'
      + '</div>'
      + '<div style="text-align:right;min-width:90px;">'
      + '<span style="display:block;color:' + statusTone + ';">' + _escHtml(String(status || '')) + '</span>'
      + '<span>' + _escHtml(when) + ' / ' + _escHtml(String(entry.duration_ms || 0)) + 'ms</span>'
      + '</div>'
      + '</div>';
  }).join('');
}

function _microsoftProbeTone(probe, ms) {
  if (!probe || !probe.checked) return '';
  if (probe.ctm_reachable) return 'status-ok';
  if (probe.blocked_by_tunnel_auth || probe.diagnosis === 'tunnel_auth_required') {
    return _microsoftTunnelUsesCtmAuth(ms) ? 'status-error' : 'status-ok';
  }
  return 'status-error';
}

function _microsoftProbeStatusText(probe, ms) {
  if (_microsoftProbeInFlight) return 'Checking the phone URL...';
  if (!probe || !probe.checked) return 'Run this when the phone cannot load the tunnel URL.';
  if (probe.ctm_reachable) return 'CTM is reachable through the tunnel from this Mac.';
  if (probe.blocked_by_tunnel_auth || probe.diagnosis === 'tunnel_auth_required') {
    return _microsoftTunnelUsesCtmAuth(ms) ? 'Unexpected Microsoft sign-in gate is blocking CTM.' : 'Private Microsoft sign-in gate is active.';
  }
  if (probe.diagnosis === 'timeout') return 'The tunnel URL timed out before CTM responded.';
  if (probe.diagnosis === 'not_configured') return 'Start the tunnel before checking the phone URL.';
  return probe.status ? ('Tunnel check returned HTTP ' + probe.status + '.') : 'The tunnel URL is not reachable from this Mac.';
}

function _microsoftProbeNoteText(probe, ms) {
  if (_microsoftProbeInFlight) return 'CTM is checking the same devtunnels.ms URL your phone opens.';
  if (!probe || !probe.checked) {
    return _microsoftTunnelUsesCtmAuth(ms)
      ? 'CTM-authenticated mode should reach CTM without a Microsoft/GitHub browser challenge, then CTM asks the phone to pair or sign in.'
      : 'Private Microsoft mode may show the provider sign-in gate before CTM. After that, CTM asks the phone to pair or sign in with its CTM device token.';
  }
  if (probe.ctm_reachable) {
    return 'The Mac-side check reached CTM. If the phone still fails, refresh the phone page and check the CTM traffic list below.';
  }
  if (probe.blocked_by_tunnel_auth || probe.diagnosis === 'tunnel_auth_required') {
    return _microsoftTunnelUsesCtmAuth(ms)
      ? 'This is not expected for CTM-authenticated mode. Apply the selected mode, then check the URL again.'
      : 'This is expected for private Microsoft Dev Tunnel access. Complete Microsoft/GitHub sign-in in the phone browser, then CTM will enforce pairing and device permissions.';
  }
  return probe.message || 'Use Recover Now if the tunnel process should be running, then check the URL again.';
}

function _renderMicrosoftTunnelProbe(probe, ms, ready) {
  var panel = document.getElementById('setup-ms-connectivity');
  var status = document.getElementById('setup-ms-connectivity-status');
  var note = document.getElementById('setup-ms-connectivity-note');
  var btn = document.getElementById('setup-ms-probe');
  if (!panel) return;
  panel.style.display = ready ? '' : 'none';
  panel.classList.remove('status-ok', 'status-warn', 'status-error');
  var tone = _microsoftProbeTone(probe, ms);
  if (tone) panel.classList.add(tone);
  if (status) status.textContent = _microsoftProbeStatusText(probe, ms);
  if (note) note.textContent = _microsoftProbeNoteText(probe, ms);
  if (btn) {
    btn.disabled = !ready || _microsoftProbeInFlight;
    btn.textContent = _microsoftProbeInFlight ? 'Checking...' : 'Check URL';
  }
}

function _renderMicrosoftPrivateAccessWarning(ms) {
  var warning = document.getElementById('setup-ms-private-warning');
  var resetBtn = document.getElementById('setup-ms-reset-private');
  if (!warning) return false;
  var needsReset = _microsoftNeedsPrivateAccessReset(ms);
  warning.style.display = needsReset ? '' : 'none';
  if (resetBtn) {
    resetBtn.disabled = !needsReset || _microsoftSetupInFlight;
    resetBtn.textContent = _microsoftSetupInFlight ? 'Working...' : 'Reset to private';
  }
  return needsReset;
}

function _renderMicrosoftDevTunnelSetup(ms, d) {
  ms = ms || {};
  var managed = ms.managed_tunnel || {};
  var keepAwake = _microsoftKeepAwakeStatus(ms);
  var ready = _microsoftTunnelReady(d || _lastNetworkSettings || {});
  var installed = !!ms.installed;
  var signedIn = !!ms.signed_in;
  var commands = ms.commands || {};
  var summary = document.getElementById('setup-ms-summary');
  var account = document.getElementById('setup-ms-account');
  var mobileUrl = document.getElementById('setup-ms-mobile-url');
  var inspectUrl = document.getElementById('setup-ms-inspect-url');
  var setupBtn = document.getElementById('setup-ms-setup');
  var switchLoginBtn = document.getElementById('setup-ms-switch-login');
  var stopBtn = document.getElementById('setup-ms-stop');
  var installCommand = document.getElementById('setup-ms-install-command');
  var loginCommand = document.getElementById('setup-ms-login-command');
  var runCommand = document.getElementById('setup-ms-command');
  var panelStatus = document.getElementById('setup-ms-panel-status');
  var readyLinks = document.getElementById('setup-ms-ready-links');
  var securityNote = document.getElementById('setup-ms-security-note');
  var availabilityStatus = document.getElementById('setup-ms-availability-status');
  var availabilityNote = document.getElementById('setup-ms-availability-note');
  var keepAwakeInput = document.getElementById('setup-ms-keep-awake');
  var keepAwakeLabel = document.getElementById('setup-ms-keep-awake-label');
  var recoverBtn = document.getElementById('setup-ms-recover');
  var mobile = managed.mobile_url || ms.mobile_url || '';
  var inspect = managed.inspect_url || ms.inspect_url || '';
  var accountText = _microsoftTunnelAccountText(ms);
  var availability = _microsoftAvailabilityCopy(ms, ready);
  var needsPrivateReset = _microsoftNeedsPrivateAccessReset(ms);
  var accessMode = _microsoftTunnelSelectedAccessMode(ms);
  var currentAccessMode = _microsoftTunnelCurrentAccessMode(ms);
  var accessModeMatches = currentAccessMode === accessMode;
  var ctmAuthenticated = accessMode === 'ctm_authenticated';
  var ctmModeBtn = document.getElementById('setup-ms-mode-ctm');
  var privateModeBtn = document.getElementById('setup-ms-mode-private');
  var providerLabel = _msProviderLabel();
  _renderMicrosoftPrivateAccessWarning(ms);
  _renderMicrosoftLoginProvider();
  _renderMicrosoftDeviceCodeChoice(d || _lastNetworkSettings || {});

  if (ctmModeBtn) {
    ctmModeBtn.setAttribute('aria-pressed', ctmAuthenticated ? 'true' : 'false');
    ctmModeBtn.disabled = _microsoftSetupInFlight;
  }
  if (privateModeBtn) {
    privateModeBtn.setAttribute('aria-pressed', !ctmAuthenticated ? 'true' : 'false');
    privateModeBtn.disabled = _microsoftSetupInFlight;
  }

  var devtunnelOutdated = installed && ms.version_ok === false;
  if (summary) {
    if (devtunnelOutdated) {
      summary.textContent = 'Your Dev Tunnels CLI (' + (ms.version || 'older version') + ') is too old for Microsoft sign-in on this ' + (CtmServerOsText.osName(CtmServerOsText.fromSettings(_lastNetworkSettings)) || 'server') + ' — it needs ' + (ms.min_version || '1.0.1886') + ' or newer. Click "Set Up" to update it (runs: ' + CtmServerOsText.devtunnelUpgrade(CtmServerOsText.fromSettings(_lastNetworkSettings)) + '), then sign in.';
    } else if (!installed) {
      summary.textContent = 'CTM can install Microsoft Dev Tunnels, open sign-in on this Mac, then start a browser URL for your phone.';
    } else if (!signedIn) {
      summary.textContent = 'Sign in once with ' + providerLabel + ' on this Mac. After sign-in finishes, CTM starts the tunnel and creates the phone pairing QR.';
    } else if (needsPrivateReset) {
      summary.textContent = ctmAuthenticated
        ? 'Microsoft tunnel is ready for CTM-authenticated phone access. CTM will apply this mode before sharing the URL.'
        : 'Microsoft tunnel is running, but anonymous connect access is still enabled from older setup. Reset to private before sharing the URL.';
    } else if (ready && accessModeMatches) {
      summary.textContent = ctmAuthenticated
        ? 'Microsoft tunnel is running in CTM-authenticated mode. Open the phone URL and CTM will handle pairing and sign-in.'
        : 'Microsoft tunnel is running privately. Open the phone URL, pass Microsoft/GitHub tunnel auth, then CTM will handle pairing and sign-in.';
    } else if (ready) {
      summary.textContent = ctmAuthenticated
        ? 'Microsoft tunnel is running with the private Microsoft gate. Apply CTM-authenticated mode so the phone can reach CTM directly.'
        : 'Microsoft tunnel is running with CTM-authenticated access. Apply private Microsoft gate if you want provider auth before CTM.';
    } else {
      summary.textContent = 'CTM can start the tunnel, make the URL reachable by the phone, and create the phone pairing QR.';
    }
  }
  if (account) {
    account.textContent = signedIn && accountText ? 'Signed in as ' + accountText : '';
    account.style.display = signedIn && accountText ? '' : 'none';
  }
  if (mobileUrl) mobileUrl.textContent = mobile || 'Start tunnel first';
  if (inspectUrl) inspectUrl.textContent = inspect || 'Start tunnel first';
  if (readyLinks) readyLinks.style.display = ready ? '' : 'none';
  if (panelStatus) {
    panelStatus.textContent = needsPrivateReset
      ? 'Reset to private'
      : ready && accessModeMatches
      ? (keepAwake.enabled && keepAwake.running ? 'Ready, kept awake' : 'Ready')
      : ready
      ? 'Apply mode'
      : (!installed ? 'Needs setup' : (!signedIn ? 'Sign in required' : 'Ready to start'));
  }
  if (availabilityStatus) {
    availabilityStatus.textContent = availability.text;
    availabilityStatus.className = 'setup-tunnel-availability-status' + (availability.tone ? ' ' + availability.tone : '');
  }
  if (availabilityNote) {
    var lastRecovered = managed.last_watchdog_recovered_at ? new Date(managed.last_watchdog_recovered_at).toLocaleString() : '';
    var baseNote = keepAwake.enabled
      ? (keepAwake.running ? 'macOS sleep prevention is active while CTM is running.' : 'CTM will try to restart the keep-awake assertion automatically.')
      : (lastRecovered ? 'Last tunnel recovery: ' + lastRecovered : 'Default mode recovers after wake, but it cannot serve the phone while the Mac is asleep.');
    var lastEvent = _msLastHostEventText(managed.host_events);
    availabilityNote.textContent = lastEvent ? baseNote + ' ' + lastEvent : baseNote;
  }
  if (keepAwakeInput) {
    keepAwakeInput.checked = !!keepAwake.enabled;
    keepAwakeInput.disabled = !ready || keepAwake.supported === false || _microsoftSetupInFlight;
  }
  if (keepAwakeLabel) {
    keepAwakeLabel.classList.toggle('disabled', !ready || keepAwake.supported === false || _microsoftSetupInFlight);
    keepAwakeLabel.title = keepAwake.supported === false
      ? (String(keepAwake.reason || '').trim() || 'Keep-awake is not supported on this server.')
      : (!ready ? 'Start the Microsoft tunnel before enabling keep-awake mode.' : '');
  }
  if (recoverBtn) {
    recoverBtn.disabled = !(managed.configured && managed.desired_running) || _microsoftSetupInFlight;
  }
  if (installCommand) installCommand.textContent = commands.install && commands.install.display ? commands.install.display : CtmServerOsText.devtunnelInstall(CtmServerOsText.fromSettings(_lastNetworkSettings));
  if (loginCommand) loginCommand.textContent = commands.login && commands.login.display ? commands.login.display : 'devtunnel user login';
  if (runCommand) runCommand.textContent = managed.run_command || (commands.host_temporary && commands.host_temporary.display) || '';
  _setMicrosoftStep('setup-ms-step-install', installed ? 'done' : 'active');
  _setMicrosoftStep('setup-ms-step-login', signedIn ? 'done' : (installed ? 'active' : 'pending'));
  _setMicrosoftStep('setup-ms-step-run', ready && accessModeMatches ? 'done' : (installed && signedIn ? 'active' : 'pending'));
  if (setupBtn) {
    setupBtn.disabled = (ready && accessModeMatches) || _microsoftSetupInFlight;
    setupBtn.textContent = ready && accessModeMatches
      ? 'Ready'
      : (_microsoftSetupInFlight ? 'Working...' : (devtunnelOutdated ? 'Update Dev Tunnels' : (!installed ? 'Set Up' : (!signedIn ? 'Open Sign-In' : (ready ? 'Apply Mode' : 'Start Tunnel')))));
    setupBtn.title = ready && accessModeMatches ? 'Microsoft tunnel phone access is ready to use.' : '';
  }
  if (switchLoginBtn) {
    switchLoginBtn.style.display = installed && signedIn ? '' : 'none';
    switchLoginBtn.disabled = _microsoftSetupInFlight;
    switchLoginBtn.textContent = 'Use Different Account';
    switchLoginBtn.title = 'Sign out of the current Dev Tunnels account and start ' + providerLabel + ' device sign-in.';
  }
  if (stopBtn) {
    stopBtn.disabled = !ready;
  }
  if (securityNote) {
    securityNote.textContent = needsPrivateReset
      ? 'Anonymous Dev Tunnel connect access is detected. Reset to private before sharing the desktop or phone URL.'
      : (ctmAuthenticated
        ? 'CTM-authenticated mode creates a connect-only anonymous Dev Tunnel rule so the browser can reach CTM. CTM still requires pairing, device token, route permissions, and a paired device token.'
        : (ready
          ? 'Private Microsoft tunnel is running. Remote browsers pass Microsoft/GitHub tunnel auth first; CTM still requires pairing, device token, route permissions, and a paired device token.'
          : 'Private Microsoft gate creates no anonymous tunnel access; remote browsers must pass Microsoft/GitHub auth before CTM loads.'));
  }
  _renderMicrosoftTunnelTraffic(ms.traffic || {});
  _renderMicrosoftTunnelProbe(_microsoftTunnelProbe || ms.public_probe || null, ms, ready);
}

function _microsoftHostSupportsDeviceCode(settings) {
  var data = settings || {};
  var host = data.host_info && typeof data.host_info === 'object' ? data.host_info
    : (data.host && typeof data.host === 'object' ? data.host : {});
  var platform = String(data.host_platform || data.hostPlatform || data.platform || host.platform || '').toLowerCase();
  var headless = data.host_headless === true || data.hostHeadless === true || data.headless === true || host.headless === true;
  return platform === 'linux' && headless;
}

function _renderMicrosoftDeviceCodeChoice(settings) {
  var choice = document.getElementById('setup-ms-device-code-choice');
  var checkbox = document.getElementById('setup-ms-use-device-code');
  if (!choice || !checkbox) return;
  var allowed = _microsoftHostSupportsDeviceCode(settings) && _msLoginProvider() === 'microsoft';
  choice.style.display = allowed ? '' : 'none';
  checkbox.disabled = !allowed || _microsoftSetupInFlight;
  if (!allowed) checkbox.checked = false;
}

function _renderAccessMethodSelection(d) {
  if (!_phoneAccessMethodTouched) _selectedPhoneAccessMethod = _defaultPhoneAccessMethod(d);
  var method = _selectedPhoneAccessMethod || 'microsoft';
  var ms = (d && d.microsoft_dev_tunnel) || {};
  var ts = (d && d.tailscale) || {};
  var remote = _remoteRelayStatus(d) || {};
  var memdaReady = _memdaRemoteReady(d);
  var tsReady = _tailscaleSetupReady(ts, d);
  var msReady = _microsoftTunnelReady(d);
  var msCanStart = _microsoftTunnelCanStart(d);
  var msNeedsPrivateReset = _microsoftNeedsPrivateAccessReset(ms);
  var msModeMismatch = msReady && !_microsoftAccessModeMatchesSelection(ms);
  _setMethodButton('setup-method-microsoft', method === 'microsoft');
  _setMethodButton('setup-method-memda', method === 'memda');
  _setMethodButton('setup-method-tailscale', method === 'tailscale');
  // Live connection-health overlays the setup-state badge when we have a health record
  // (Ready / Attention / Offline–Reconnect / Expired–Reconnect / Error); not_configured
  // falls back to the setup wizard state (Install / Sign in / Start / Set up).
  _applyHealthBadge('microsoft', 'setup-method-microsoft-badge',
    msNeedsPrivateReset ? 'Reset' : (msModeMismatch ? 'Apply' : (msReady ? 'Ready' : (msCanStart ? 'Start' : (ms.installed ? 'Sign in' : 'Install')))),
    msNeedsPrivateReset ? 'warn' : (msModeMismatch ? 'warn' : (msReady ? 'ok' : (msCanStart ? 'info' : (ms.installed ? 'warn' : 'missing')))));
  _applyHealthBadge('memda', 'setup-method-memda-badge',
    _memdaRemoteHostedPairingReady(d) ? 'Ready' : (memdaReady ? 'Relay pending' : 'Set up'),
    _memdaRemoteHostedPairingReady(d) ? 'ok' : (memdaReady ? 'warn' : 'info'));
  _applyHealthBadge('tailscale', 'setup-method-tailscale-badge',
    tsReady ? 'Ready' : (ts.available ? 'Auto setup' : 'Not detected'),
    tsReady ? 'ok' : (ts.available ? 'info' : 'missing'));
  // A re-render never opens, closes, shows or hides a card. The card
  // itself is the only disclosure control; the pills above carry the status.

  var memdaStatus = document.getElementById('setup-memda-remote-panel-status');
  if (memdaStatus) {
    memdaStatus.textContent = _memdaRemoteHostedPairingReady(d)
      ? 'Hosted Memda Relay ready'
      : (memdaReady ? 'Hosted relay not connected yet' : 'Memda Remote setup is unavailable.');
  }

  var tsStatus = document.getElementById('setup-tailscale-panel-status');
  if (tsStatus) {
    var tsHealth = _healthByMethod['tailscale'];
    var tsShared = (tsHealth && tsHealth.tailnet_shared) || ts.shared_tailnet;
    tsStatus.textContent = tsShared
      ? 'This looks like a shared/organization tailnet your phone can’t join — the Tailscale URL won’t open on your phone. Use the Microsoft tunnel instead.'
      : (tsReady
        ? 'Ready on ' + (ts.origin || 'the Tailscale URL')
        : (ts.available ? 'Auto setup can generate HTTPS and restart CTM.' : 'Install and sign in to Tailscale on this Mac first.'));
  }
  // When a method is live-broken, its panel status line shows the health detail (so the
  // single status truth is consistent with the badge + alert banner).
  [['microsoft', 'setup-ms-panel-status'], ['memda', 'setup-memda-remote-panel-status'], ['tailscale', 'setup-tailscale-panel-status']].forEach(function(pair) {
    var rec = _healthByMethod[pair[0]];
    var el = document.getElementById(pair[1]);
    if (el && rec && rec.state !== 'ok' && rec.state !== 'not_configured') el.textContent = rec.detail;
  });
}

// Called from a method card's summary onclick, which fires before the
// native toggle. Select the method only when the card is about to open.
function onAccessCardSummary(method, summaryEl) {
  var card = summaryEl && summaryEl.parentNode;
  if (card && !card.open) selectPhoneAccessMethod(method === 'relay' ? 'memda' : method);
}
SETUP.onAccessCardSummary = onAccessCardSummary;

// #setup&tab=access&card=<key> deep link.
function _accessCardFromLocation() {
  var hash = (window.location.hash || '').replace(/^#/, '');
  if (hash.indexOf('setup&') !== 0) return '';
  var parts = hash.split('&');
  for (var i = 1; i < parts.length; i++) {
    var eq = parts[i].indexOf('=');
    if (eq > 0 && parts[i].slice(0, eq) === 'card') return decodeURIComponent(parts[i].slice(eq + 1));
  }
  return '';
}

function _openAccessCardFromLocation() {
  var key = _accessCardFromLocation();
  if (!key || !/^[a-z]+$/.test(key)) return;
  var card = document.querySelector('#setup-section-access details[data-access-card="' + key + '"]');
  if (!card || card.hidden) return;
  card.open = true;
  if (card.scrollIntoView) card.scrollIntoView({ block: 'start' });
}

function selectPhoneAccessMethod(method) {
  _selectedPhoneAccessMethod = method === 'tailscale' ? 'tailscale' : (method === 'memda' ? 'memda' : 'microsoft');
  _phoneAccessMethodTouched = true;
  var d = _lastNetworkSettings || {};
  _renderAccessMethodSelection(d);
  _applySelectedPhoneOrigin(d, true);
}

// ---- Connection health: live status + expiry + Reconnect + auto-recovery -------------
function _methodDisplayName(method) {
  return method === 'microsoft' ? 'Microsoft tunnel'
    : method === 'memda' ? 'Memda Remote'
    : method === 'tailscale' ? 'Tailscale' : String(method || '');
}

function _isBrokenHealth(state) { return state === 'offline' || state === 'expired' || state === 'error' || state === 'blocked'; }

// Copy of lib/tunnel-egress-ledger.js's
// formatTunnelBytes — browser code cannot require the server lib, and the wording must be
// byte-identical on the phone and here. MB with 0 decimals below 1 GB, GB with 1 decimal at/above.
function _formatTunnelBytes(bytes) {
  var n = Number(bytes);
  var value = (n && isFinite(n) && n > 0) ? n : 0;
  var GB = 1024 * 1024 * 1024;
  if (value >= GB) return (value / GB).toFixed(1) + ' GB';
  return Math.floor(value / (1024 * 1024)) + ' MB';
}

// The blocked-until instant in local time (the badge and the blocked toast share it);
// 'the block elapses' when the record lacks the field.
function _blockedUntilLocal(rec) {
  var until = (rec && rec.tunnel_block && rec.tunnel_block.blocked_until)
    ? new Date(rec.tunnel_block.blocked_until).toLocaleString()
    : 'the block elapses';
  return until;
}

function _healthBadgeForState(state, rec) {
  switch (state) {
    case 'ok': return { text: 'Ready', tone: 'ok' };
    case 'warning': return { text: 'Attention', tone: 'warn' };
    case 'offline': return { text: 'Offline — Reconnect', tone: 'error' };
    case 'expired': return { text: 'Expired — Reconnect', tone: 'error' };
    case 'error': return { text: 'Error', tone: 'error' };
    // Microsoft's edge is refusing every request to this tunnel (HTTP 429, account quota).
    // Reconnecting cannot help — the block is Microsoft's — so no Reconnect action is offered.
    case 'blocked': return { text: 'Blocked by Microsoft until ' + _blockedUntilLocal(rec), tone: 'error' };
    default: return null; // not_configured → fall back to the setup-state badge
  }
}

// Use the live health badge when we have one; otherwise the setup-state fallback.
function _applyHealthBadge(method, badgeId, fallbackText, fallbackTone) {
  var rec = _healthByMethod[method];
  var hb = rec ? _healthBadgeForState(rec.state, rec) : null;
  if (hb) _setMethodBadge(badgeId, hb.text, hb.tone);
  else _setMethodBadge(badgeId, fallbackText, fallbackTone);
}

async function loadConnectionHealth() {
  try {
    var r = await fetch('/api/setup/connection-health');
    var d = await r.json();
    if (!r.ok || !d || d.ok === false) return;
    _lastConnectionHealth = d;
    _healthByMethod = {};
    (d.methods || []).forEach(function(m) { _healthByMethod[m.method] = m; });
    _renderConnectionHealth(d);
  } catch (e) { /* keep last rendered state; retry next tick */ }
}

function _scheduleConnectionHealthPoll() {
  clearTimeout(_connectionHealthTimer);
  _connectionHealthTimer = setTimeout(function() {
    var section = document.getElementById('setup-section-access');
    var visible = section && section.offsetParent !== null;
    if (visible) loadConnectionHealth();
    _scheduleConnectionHealthPoll();
  }, 20000);
}

// Re-fetch health the moment the user returns to the tab/window, so a connection they
// fixed externally auto-recovers immediately (not just on the next 20s poll).
function _refreshAccessHealthOnReturn() {
  var section = document.getElementById('setup-section-access');
  if (section && section.offsetParent !== null) {
    loadConnectionHealth();
    loadPhoneAccessHealth();
  }
}

// A dim line in the Microsoft tunnel panel
// with the byte-identical wording the phone renders server-side ("Tunnel data this month:
// <N MB|N.N GB> of 5 GB." — trailing period included). Element is created here (no static
// HTML owns it); text is escaped.
function _renderTunnelEgressLine(health) {
  var copyBlock = document.querySelector('#setup-microsoft-details .setup-tunnel-copy');
  if (!copyBlock) return;
  var el = document.getElementById('setup-ms-egress');
  var egress = health && health.tunnel_egress;
  if (!egress) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.id = 'setup-ms-egress';
    el.className = 'setup-tunnel-account'; // existing dim 11px style
    copyBlock.appendChild(el);
  }
  // Trailing period: byte-identical to the phone's server-built string.
  el.textContent = 'Tunnel data this month: ' + _formatTunnelBytes(egress.period_bytes) + ' of 5 GB.';
}

// Microsoft's OWN account bandwidth meter (read from
// `devtunnel limits -j`), rendered next to the local-ledger egress line. Text is byte-identical
// to the phone's server-built line (phone-access-health.tunnelSection): element created here (no
// static HTML owns it), textContent only (never innerHTML).
function _renderMicrosoftAccountUsageLine(health) {
  var copyBlock = document.querySelector('#setup-microsoft-details .setup-tunnel-copy');
  if (!copyBlock) return;
  var el = document.getElementById('setup-ms-account-usage');
  var account = health && health.tunnel_account_usage;
  if (!account) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.id = 'setup-ms-account-usage';
    el.className = 'setup-tunnel-account'; // existing dim 11px style
    copyBlock.appendChild(el);
  }
  el.textContent = 'Microsoft account: ' + account.used_text + ' of ' + account.limit_text
    + ' used (' + account.percent + '%).';
}

// The Host-mode advisory — shown when the
// tunnel rewrites Host to localhost and CTM classifies by the forwarded headers instead.
// The STRING is server-built (connection-health `tunnel_host_header_note`, one wording shared
// with the phone); this renders it verbatim, non-blocking, dim style, textContent only.
function _renderTunnelHostHeaderLine(health) {
  var copyBlock = document.querySelector('#setup-microsoft-details .setup-tunnel-copy');
  if (!copyBlock) return;
  var el = document.getElementById('setup-ms-host-header');
  var note = health && health.tunnel_host_header_mismatch === true
    ? String(health.tunnel_host_header_note || '')
    : '';
  if (!note) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.id = 'setup-ms-host-header';
    el.className = 'setup-tunnel-account'; // existing dim 11px style
    copyBlock.appendChild(el);
  }
  el.textContent = note;
}

// The pace projection past the quota.
// The STRING is server-built (connection-health `tunnel_egress_pace_note`, the same bytes the
// phone's tunnel section renders); this renders it verbatim, dim style, textContent only.
function _renderTunnelPaceLine(health) {
  var copyBlock = document.querySelector('#setup-microsoft-details .setup-tunnel-copy');
  if (!copyBlock) return;
  var el = document.getElementById('setup-ms-egress-pace');
  var note = health && health.tunnel_egress_pace_note ? String(health.tunnel_egress_pace_note) : '';
  if (!note) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.id = 'setup-ms-egress-pace';
    el.className = 'setup-tunnel-account'; // existing dim 11px style
    copyBlock.appendChild(el);
  }
  el.textContent = note;
}

// The vendor-reconciliation line — Microsoft's meter moved more than the ledger
// counted. Server-built (`tunnel_egress_unaccounted_note`), byte-identical to the phone section.
function _renderTunnelUnaccountedLine(health) {
  var copyBlock = document.querySelector('#setup-microsoft-details .setup-tunnel-copy');
  if (!copyBlock) return;
  var el = document.getElementById('setup-ms-egress-unaccounted');
  var note = health && health.tunnel_egress_unaccounted_note
    ? String(health.tunnel_egress_unaccounted_note) : '';
  if (!note) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.id = 'setup-ms-egress-unaccounted';
    el.className = 'setup-tunnel-account'; // existing dim 11px style
    copyBlock.appendChild(el);
  }
  el.textContent = note;
}

function _renderConnectionHealth(health) {
  // Re-render badges/status with the health overlay (uses _healthByMethod), then the
  // Reconnect banner and any transition notifications.
  _renderAccessMethodSelection(_lastNetworkSettings || {});
  _renderTunnelEgressLine(health);
  _renderMicrosoftAccountUsageLine(health);
  _renderTunnelHostHeaderLine(health);
  _renderTunnelPaceLine(health);
  _renderTunnelUnaccountedLine(health);
  // Decide the invalidation reason BEFORE _applySelectedPhoneOrigin, which hides the claim and writes
  // the method health detail ("Tunnel offline.") over it; re-assert the reason after.
  var invalidatedReason = '';
  if (_activeDeviceClaim && health && health.eligibility_revision
    && _activeDeviceClaim.eligibilityRevision !== health.eligibility_revision) {
    var claimOrigin = _activeDeviceClaim.origin;
    var stillPairable = (health.pairable_origins || []).some(function(value) { return _originFromUrl(value) === claimOrigin; });
    if (claimOrigin && !stillPairable && claimOrigin !== _cloudflareOrigin(_lastNetworkSettings || {})) {
      invalidatedReason = 'That phone URL is no longer healthy. CTM is repairing it; create a fresh QR after recovery.';
    } else {
      _activeDeviceClaim.eligibilityRevision = health.eligibility_revision;
    }
  }
  _applySelectedPhoneOrigin(_lastNetworkSettings || {}, false);
  if (invalidatedReason) { _hideDeviceClaim(); _setDeviceScopeStatus(invalidatedReason, 'warn'); }
  _renderAccessHealthAlert((health && health.methods) || []);
  ((health && health.methods) || []).forEach(function(record) {
    if (!_isBrokenHealth(record.state)) _brokenConnectionToastState.delete(record.method);
  });
  ((health && health.transitions) || []).forEach(function(t) {
    var rec = _healthByMethod[t.method] || {};
    if (!_isBrokenHealth(rec.state) || _brokenConnectionToastState.has(t.method)) return;
    _brokenConnectionToastState.add(t.method);
    // A Microsoft quota block is not repairable from here: no "click to reconnect" toast.
    if (rec.state === 'blocked') {
      if (typeof showToast === 'function') {
        showToast(
          'Microsoft Dev Tunnels is refusing this tunnel until ' + _blockedUntilLocal(rec),
          'var(--red, #e5484d)',
          9000,
          null,
          { key: 'conn-blocked:' + t.method, rateLimitMs: 30000 },
        ); // Reconnecting cannot help — the block is Microsoft's
      }
      return;
    }
    var verb = rec.state === 'expired' ? 'expired' : (rec.state === 'error' ? 'has an error' : 'is offline');
    _notifyConnectionBroken(t.method, _methodDisplayName(t.method) + ' ' + verb, rec.detail || '');
  });
}

var _brokenConnectionToastState = new Set();

function _renderAccessHealthAlert(records) {
  var el = document.getElementById('setup-access-alert');
  if (!el) return;
  var broken = (records || []).filter(function(r) { return _isBrokenHealth(r.state); });
  if (!broken.length) { el.style.display = 'none'; el.innerHTML = ''; return; }
  var KNOWN = { microsoft: 1, memda: 1, tailscale: 1, cloudflare: 1 };
  el.innerHTML = broken.map(function(r) {
    var method = KNOWN[r.method] ? r.method : ''; // whitelist before it enters the onclick
    var name = _escHtml(_methodDisplayName(r.method));
    var detail = _escHtml(r.detail || (r.state === 'expired' ? 'Expired — reconnect.' : 'Offline — reconnect.'));
    var btn = (r.action && method)
      ? '<button type="button" class="btn small" onclick="SETUP.triggerReconnect(\'' + method + '\')">Reconnect</button>'
      : '';
    return '<div class="setup-access-alert-row"><span>&#9888; <strong>' + name + '</strong> — ' + detail + '</span>' + btn + '</div>';
  }).join('');
  el.style.display = '';
}

function _notifyConnectionBroken(method, title, detail) {
  try {
    if (typeof showToast === 'function') {
      showToast(
        title + ' — click to reconnect',
        'var(--red, #e5484d)',
        9000,
        function() { triggerReconnect(method); },
        { key: 'conn:' + method, rateLimitMs: 30000 },
      );
    }
  } catch (e) {}
  try {
    // Top-bar speaker button: "Notifications" off suppresses the browser
    // notification only — the connection/error toast above is not a notification
    // and stays. An absent /js/notify-prefs.js keeps today's behaviour.
    var notifyPrefs = typeof window !== 'undefined' ? window.CtmNotifyPrefs : null;
    var notificationsOn = !(notifyPrefs && typeof notifyPrefs.notificationsEnabled === 'function') || notifyPrefs.notificationsEnabled();
    if (notificationsOn && typeof Notification !== 'undefined' && Notification.permission === 'granted' && document.hidden) {
      new Notification('Phone access offline', {
        body: title + (detail ? ' — ' + detail : ''),
        // Silent pop-up whenever the speaker button is muted (no-op if the module is absent).
        silent: !!(notifyPrefs && typeof notifyPrefs.soundsEnabled === 'function' && !notifyPrefs.soundsEnabled()),
      });
    }
  } catch (e) { /* expected: Notification API unavailable in this context */ }
}

async function triggerReconnect(method) {
  var rec = _healthByMethod[method];
  if (!rec || !rec.action || !rec.action.endpoint) { loadConnectionHealth(); return; }
  try {
    var verb = rec.action.method || 'POST';
    var opts = { method: verb };
    if (verb !== 'GET') { opts.headers = { 'Content-Type': 'application/json' }; opts.body = '{}'; }
    await fetch(rec.action.endpoint, opts);
  } catch (e) {}
  setTimeout(loadConnectionHealth, 800); // re-probe so the badge/banner auto-recover
}

function _phoneHealthTone(level) {
  if (level === 'error' || level === 'blocked') return 'error';
  if (level === 'warning' || level === 'degraded') return 'warn';
  return 'ok';
}

function _phoneHealthAge(value) {
  var n = Number(value || 0);
  if (!n) return '';
  var seconds = Math.max(1, Math.round((Date.now() - n) / 1000));
  if (seconds < 60) return seconds + 's ago';
  var minutes = Math.round(seconds / 60);
  if (minutes < 60) return minutes + 'm ago';
  var hours = Math.round(minutes / 60);
  if (hours < 48) return hours + 'h ago';
  return new Date(n).toLocaleString();
}

function _setupPhoneHealthRow(label, value, tone) {
  return '<div class="setup-phone-health-row">'
    + '<span>' + _escHtml(label) + '</span>'
    + '<strong class="' + _escHtml(tone || '') + '">' + _escHtml(value || '0') + '</strong>'
    + '</div>';
}

function _renderPhoneAccessAdminHealth(payload) {
  var card = document.getElementById('setup-phone-health-card');
  if (!card) return;
  if (!payload || payload.ok === false) {
    card.className = 'setup-phone-health-card error';
    card.innerHTML = '<div class="setup-phone-health-head"><div><strong>Phone health unavailable</strong><span>Could not load the end-to-end phone access check.</span></div><span class="setup-method-badge error">Error</span></div>';
    _renderPhonesBadge();
    return;
  }
  _lastPhoneAdminHealth = payload;
  var health = payload.current || {};
  var devices = payload.devices || {};
  var push = payload.push || {};
  var ws = payload.websocket || {};
  var denials = Array.isArray(payload.recent_auth_denials) ? payload.recent_auth_denials : [];
  var level = health.level || health.state || 'ok';
  var tone = _phoneHealthTone(level);
  var rows = [
    _setupPhoneHealthRow('Paired phones', String(devices.authorized || 0) + ' authorized / ' + String(devices.connected || 0) + ' connected', (devices.connected || 0) ? 'ok' : 'warn'),
    _setupPhoneHealthRow('Push alerts', String(push.active_subscription_count || 0) + ' active / ' + String(push.failing_subscription_count || 0) + ' failing', (push.failing_subscription_count || 0) ? 'warn' : 'ok'),
    _setupPhoneHealthRow('Live sockets', String(ws.client_count || 0) + ' total / ' + String(ws.remote_client_count || 0) + ' phone', (ws.remote_client_count || 0) ? 'ok' : ''),
    _setupPhoneHealthRow('Auth denials', String(denials.length) + ' in 24h', denials.length ? 'warn' : 'ok'),
  ].join('');
  var pushDetail = push.last_failure
    ? '<div class="setup-phone-health-note warn">Last push failure ' + _escHtml(_phoneHealthAge(push.last_failure)) + (push.last_failure_reason ? ': ' + _escHtml(push.last_failure_reason) : '') + '</div>'
    : (push.last_delivery ? '<div class="setup-phone-health-note">Last push delivered ' + _escHtml(_phoneHealthAge(push.last_delivery)) + '</div>' : '');
  var currentOrigin = health.current_origin || ((payload.remote || {}).current_origin) || '';
  card.className = 'setup-phone-health-card ' + tone;
  card.innerHTML = ''
    + '<div class="setup-phone-health-head">'
    + '  <div><span>End-to-end phone health</span><strong>' + _escHtml(health.title || 'Phone access') + '</strong><small>' + _escHtml(health.message || 'No current issue detected.') + '</small></div>'
    + '  <span class="setup-method-badge ' + (tone === 'ok' ? 'ok' : tone === 'warn' ? 'warn' : 'error') + '">' + _escHtml(health.state || level) + '</span>'
    + '</div>'
    + (currentOrigin ? '<div class="setup-phone-health-origin">' + _escHtml(currentOrigin) + '</div>' : '')
    + '<div class="setup-phone-health-grid">' + rows + '</div>'
    + pushDetail
    + (denials.length ? '<div class="setup-phone-health-note warn">Recent denial: ' + _escHtml(denials[0].code || denials[0].action || 'auth denied') + '</div>' : '');
  _renderPhonesBadge();
}

// The Phones card pill reads "k waiting" (warn) while pairing requests are
// pending, else "n paired" toned by the phone-health level, else "Checking".
function _renderPhonesBadge() {
  var el = document.getElementById('setup-phones-badge');
  if (!el) return;
  var text = 'Checking';
  var tone = 'info';
  if (_pendingPairingRequestCount > 0) {
    text = _pendingPairingRequestCount + ' waiting';
    tone = 'warn';
  } else if (_lastPhoneAdminHealth) {
    var h = _lastPhoneAdminHealth.current || {};
    var d = _lastPhoneAdminHealth.devices || {};
    var t = _phoneHealthTone(h.level || h.state || 'ok');
    text = String(d.authorized || 0) + ' paired';
    tone = t === 'ok' ? 'ok' : (t === 'warn' ? 'warn' : 'error');
  }
  el.textContent = text;
  el.className = 'setup-method-badge ' + tone;
}

async function loadPhoneAccessHealth() {
  try {
    var r = await fetch('/api/phone/admin-health');
    var d = await r.json();
    if (!r.ok || !d || d.ok === false) throw new Error(d.error || 'Phone access health unavailable');
    _renderPhoneAccessAdminHealth(d);
  } catch (e) {
    _renderPhoneAccessAdminHealth({ ok: false, error: e && e.message ? e.message : 'Phone access health unavailable' });
  }
}

function _schedulePhoneAccessHealthPoll() {
  clearTimeout(_phoneHealthTimer);
  _phoneHealthTimer = setTimeout(function() {
    var section = document.getElementById('setup-section-access');
    var visible = section && section.offsetParent !== null;
    if (visible) loadPhoneAccessHealth();
    _schedulePhoneAccessHealthPoll();
  }, 20000);
}

// Plugin Access rows render in public/js/app/plugin-access.js (setup.js is size-frozen).
// The module owns the whole renderer — the row, the inline action form and the action call —
// and reads nothing from this closure: the card-summary handler (which owns the open/close act) and
// the tunnel-byte formatter it shares with the phone arrive as `deps`.
function _renderAccessMethods(d) {
  if (window.PluginAccess) {
    window.PluginAccess.renderAccessMethods(d, {
      onCardSummary: onAccessCardSummary,
      formatBytes: _formatTunnelBytes,
    });
  }
}

async function loadMemdaRemoteStatus() {
  try {
    var r = await fetch('/api/remote/status');
    var d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || 'Memda Remote unavailable');
    _lastRemoteStatus = d;
    if (_lastNetworkSettings) _lastNetworkSettings.remote_relay = d;
    _renderAccessMethodSelection(_lastNetworkSettings || { remote_relay: d });
    _applySelectedPhoneOrigin(_lastNetworkSettings || { remote_relay: d }, false);
    return d;
  } catch (e) {
    var fallback = { ok: false, error: e.message || 'Memda Remote unavailable', devices: [] };
    _lastRemoteStatus = fallback;
    return fallback;
  }
}

function _applyTailscaleSuggestion(ts, force) {
  if (!ts || !ts.available) return;
  var select = document.getElementById('setup-ctm-host');
  if (select && ts.host) {
    _upsertOption(select, ts.host, ts.host + ' - Tailscale');
    if (force || !select.value || select.value === '127.0.0.1') select.value = ts.host;
  }
  var cert = document.getElementById('setup-tls-cert');
  var key = document.getElementById('setup-tls-key');
  var origins = document.getElementById('setup-allowed-origins');
  var deviceOrigin = document.getElementById('setup-device-origin');
  if (cert && (force || !cert.value)) cert.value = ts.cert_path || '';
  if (key && (force || !key.value)) key.value = ts.key_path || '';
  if (origins && (force || !origins.value)) origins.value = ts.origin || '';
  if (deviceOrigin && ts.origin && (force || !deviceOrigin.value || deviceOrigin.value === window.location.origin || _isLoopbackOrigin(deviceOrigin.value))) {
    deviceOrigin.value = ts.origin;
    deviceOrigin.setAttribute('data-auto-origin', ts.origin);
  }
}

function _tailscaleSetupReady(ts, d) {
  if (!ts || !ts.available || !d) return false;
  var tls = d.tls || {};
  var host = String(d.requested_host || d.host || '');
  var origins = Array.isArray(d.allowed_origins) ? d.allowed_origins : [];
  var originReady = origins.indexOf(ts.origin || '') !== -1;
  var hostReady = !!ts.host && host === ts.host;
  return d.scheme === 'https' && !!tls.configured && hostReady && originReady;
}

function _renderTailscaleSetup(ts, d) {
  var box = document.getElementById('setup-tailscale-automation');
  if (!box) return;
  var summary = document.getElementById('setup-tailscale-summary');
  var mobileUrl = document.getElementById('setup-tailscale-mobile-url');
  var command = document.getElementById('setup-tailscale-command');
  var btn = document.getElementById('setup-tailscale-apply');
  var generate = document.getElementById('setup-tailscale-generate-cert');
  box.style.display = '';
  if (!ts || !ts.available) {
    if (summary) summary.textContent = ts && ts.error ? ts.error : 'Tailscale is not detected on this Mac. Install and sign in to Tailscale here, then install the phone app and sign in to the same tailnet.';
    if (mobileUrl) mobileUrl.textContent = '';
    if (command) command.textContent = '';
    if (btn) btn.disabled = true;
    if (generate) generate.disabled = true;
    return;
  }

  var ready = _tailscaleSetupReady(ts, d);
  if (btn) {
    btn.disabled = ready;
    btn.textContent = ready ? 'Ready' : 'Set Up';
    btn.title = ready ? 'Tailscale phone access is ready to use.' : '';
  }
  if (generate) {
    generate.disabled = ready;
    if (!ready) generate.checked = true;
  }
  if (summary) {
    summary.textContent = ready
      ? 'Tailscale phone access is ready. Open the URL below only after the phone Tailscale VPN is connected.'
      : 'Detected ' + ts.dns_name + ' on ' + ts.host + '. CTM can generate the certificate, save the origin, and restart.';
  }
  if (mobileUrl) mobileUrl.textContent = ts.mobile_url || '';
  if (command) command.textContent = ts.cert_command_display || '';

  var hasConfiguredRemote = !!(d && d.tls && d.tls.configured) || !!(Array.isArray(d && d.allowed_origins) && d.allowed_origins.length);
  if (!hasConfiguredRemote) _applyTailscaleSuggestion(ts, true);
}

async function loadNetworkSettings() {
  var visit = _setupInitVisit;
  if (!visit) return null;
  var err = document.getElementById('setup-network-err');
  if (err) err.style.display = 'none';
  var select = document.getElementById('setup-ctm-host');
  if (!select) return;
  try {
    var r = await fetch('/api/setup/network');
    var d = await r.json();
    if (!r.ok) throw new Error(d.error || 'Network settings unavailable');
    try {
      var remoteRes = await fetch('/api/remote/status');
      var remoteStatus = await remoteRes.json();
      if (visit !== _setupInitVisit) return null;
      if (remoteRes.ok && remoteStatus.ok) {
        d.remote_relay = remoteStatus;
        _lastRemoteStatus = remoteStatus;
      }
    } catch (_) {}
    if (visit !== _setupInitVisit) return null;
    _lastNetworkSettings = d;
    while (select.firstChild) select.removeChild(select.firstChild);
    var candidates = Array.isArray(d.candidates) ? d.candidates : [];
    for (var i = 0; i < candidates.length; i++) {
      var c = candidates[i];
      var label = c.kind === 'tailscale'
        ? c.value + ' - Tailscale (' + c.interface + ')'
        : c.value + ' - localhost only';
      _upsertOption(select, c.value, label);
    }
    if (!candidates.some(function(c) { return c.value === d.requested_host || c.value === d.host; })) {
      _upsertOption(select, d.requested_host || d.host || '127.0.0.1', (d.requested_host || d.host) + ' - current');
    }
    select.value = d.requested_host || d.host || '127.0.0.1';
    var cert = document.getElementById('setup-tls-cert');
    var key = document.getElementById('setup-tls-key');
    var origins = document.getElementById('setup-allowed-origins');
    if (cert) cert.value = d.tls && d.tls.cert_path ? d.tls.cert_path : '';
    if (key) key.value = d.tls && d.tls.key_path ? d.tls.key_path : '';
    if (origins) origins.value = Array.isArray(d.allowed_origins) ? d.allowed_origins.join(', ') : '';
    _renderMicrosoftDevTunnelSetup(d.microsoft_dev_tunnel || null, d);
    _loadMicrosoftProgress();
    _renderAccessMethods(d);
    _renderTailscaleSetup(d.tailscale || null, d);
    _renderAccessMethodSelection(d);
    _applySelectedPhoneOrigin(d, false);
    void loadMicrosoftOwnerAccess();
    var hasTailnet = candidates.some(function(c) { return c.kind === 'tailscale'; });
    var mode = d.scheme === 'https' ? 'HTTPS' : 'HTTP';
    var msReady = _microsoftTunnelReady(d);
    var statusText = mode + ' on ' + (d.host || '127.0.0.1') + ':' + d.port
      + (hasTailnet ? '' : ' - no Tailscale address detected')
      + (msReady ? ' - Microsoft tunnel ready' : '');
    _setNetworkStatus(statusText, msReady || (d.scheme === 'https' && hasTailnet));
    _restoreSetupTempStateSoon();
    return d;
  } catch (e) {
    if (visit !== _setupInitVisit) return null;
    if (err) { err.textContent = e.message; err.style.display = 'block'; }
    _setNetworkStatus('Network settings unavailable', false);
    // Network settings never loaded — clear the "Resolving…" loading state so
    // the Pairing Origin field doesn't stay stuck on it. Let the user type one.
    var bestUrl = document.getElementById('setup-phone-best-url');
    if (bestUrl && bestUrl.textContent === 'Resolving…') bestUrl.textContent = 'Unavailable';
    _renderRecommendedPhoneCopy((bestUrl && bestUrl.textContent) || 'Unavailable');
    var phoneInput = document.getElementById('setup-device-origin');
    if (phoneInput && phoneInput.placeholder === 'Resolving phone URL…') {
      phoneInput.placeholder = 'Enter your phone URL manually';
    }
    return null;
  }
}

async function saveNetworkSettings() {
  var err = document.getElementById('setup-network-err');
  if (err) err.style.display = 'none';
  var host = (document.getElementById('setup-ctm-host') || {}).value || '127.0.0.1';
  var cert = (document.getElementById('setup-tls-cert') || {}).value || '';
  var key = (document.getElementById('setup-tls-key') || {}).value || '';
  var origins = (document.getElementById('setup-allowed-origins') || {}).value || '';
  if (typeof window.confirm === 'function' && !window.confirm('CTM will save these network settings and restart CTM. Continue?')) return;
  try {
    var r = await fetch('/api/setup/network', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        host: host,
        tls_cert: cert,
        tls_key: key,
        allowed_origins: origins,
        restart: true,
      }),
    });
    var d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || 'Save failed');
    setupToast('Network settings saved - restarting...');
    setTimeout(function() { window.location.reload(); }, 4500);
  } catch (e) {
    if (err) { err.textContent = e.message; err.style.display = 'block'; }
  }
}

async function loadMicrosoftOwnerAccess() {
  return window.DesktopOwnerAccess.loadMicrosoftOwnerAccess();
}

async function startMicrosoftOwnerEnrollment() {
  return window.DesktopOwnerAccess.startMicrosoftOwnerEnrollment();
}

async function bindMicrosoftOwner() {
  return window.DesktopOwnerAccess.bindMicrosoftOwner();
}

async function unbindMicrosoftOwner() {
  return window.DesktopOwnerAccess.unbindMicrosoftOwner();
}

async function _postMicrosoftTunnelInstall() {
  _startMicrosoftProgressPolling();
  var r = await fetch('/api/setup/network/microsoft-dev-tunnel/install', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  var d = await r.json();
  // The Linux install command is `bash -c 'curl … | bash'`, so the server
  // refuses the first POST and hands back the exact command. Show it verbatim, and only then
  // re-POST with it echoed as `confirmCommand` — a refusal is never silently treated as success.
  if (r.status === 400 && d && d.code === 'install_confirm_required') {
    var command = d.command || '';
    if (!window.confirm('Install Microsoft Dev Tunnels by running:\n\n' + command)) {
      _setMicrosoftActionStatus('Install cancelled.', '');
      return null;
    }
    r = await fetch('/api/setup/network/microsoft-dev-tunnel/install', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmCommand: command }),
    });
    d = await r.json();
  }
  if (!r.ok || !d.ok) throw new Error(d.error || 'Could not install Microsoft Dev Tunnels');
  _renderMicrosoftProgress(d.progress || {});
  return d;
}

async function _postMicrosoftTunnelLogin(deviceCode, options) {
  options = options || {};
  _startMicrosoftProgressPolling();
  var provider = _msLoginProvider();
  var useMicrosoftDeviceCode = provider === 'microsoft'
    && deviceCode !== false
    && _microsoftHostSupportsDeviceCode(_lastNetworkSettings || {})
    && !!(document.getElementById('setup-ms-use-device-code') || {}).checked;
  var wantDeviceCode = provider === 'github' ? (deviceCode !== false) : useMicrosoftDeviceCode;
  var r = await fetch('/api/setup/network/microsoft-dev-tunnel/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_code: wantDeviceCode, provider: provider, force_new: !!options.forceNew }),
  });
  var d = await r.json();
  if (!r.ok || !d.ok) throw new Error(d.error || 'Could not start devtunnel login');
  var commandText = d.login && d.login.command ? d.login.command : 'devtunnel user login';
  var loginCommand = document.getElementById('setup-ms-login-command');
  if (loginCommand) loginCommand.textContent = commandText;
  _renderMicrosoftProgress(d.progress || {});
  return d;
}

async function _waitForMicrosoftInstall(timeoutMs, intervalMs) {
  var deadline = Date.now() + (timeoutMs || 600000);
  var interval = intervalMs || 1500;
  while (Date.now() < deadline) {
    var progress = await _loadMicrosoftProgress();
    var install = progress && progress.install || {};
    var d = await loadNetworkSettings();
    var ms = (d && d.microsoft_dev_tunnel) || {};
    if (ms.installed) return d;
    if (!install.running && install.configured && install.finished_at) {
      var code = typeof install.exit_code === 'number' ? install.exit_code : 'unknown';
      throw new Error(install.error || 'Microsoft Dev Tunnels install finished but was not detected. Exit code: ' + code);
    }
    await _sleep(interval);
  }
  throw new Error('Timed out waiting for Microsoft Dev Tunnels install to finish.');
}

async function _waitForMicrosoftSignIn(timeoutMs, intervalMs) {
  var deadline = Date.now() + (timeoutMs || 90000);
  var interval = intervalMs || 2000;
  while (Date.now() < deadline) {
    var progress = await _loadMicrosoftProgress();
    var d = await loadNetworkSettings();
    var ms = (d && d.microsoft_dev_tunnel) || {};
    if (ms.signed_in) return d;
    if (ms.installed === false) throw new Error('Microsoft Dev Tunnels is no longer detected after install.');
    var login = progress && progress.login || {};
    if (login.error_code) {
      throw new Error(login.error || 'Microsoft sign-in failed. Start sign-in again from CTM.');
    }
    if (!login.running && login.configured && login.finished_at && login.exit_code !== 0) {
      throw new Error(login.error || 'Microsoft sign-in process exited before CTM detected a signed-in account.');
    }
    await _sleep(interval);
  }
  return null;
}

async function setupMicrosoftTunnel() {
  if (_microsoftSetupInFlight) return;
  _microsoftSetupInFlight = true;
  var err = document.getElementById('setup-network-err');
  var btn = document.getElementById('setup-ms-setup');
  if (err) err.style.display = 'none';
  if (btn) { btn.disabled = true; btn.textContent = 'Working...'; }
  try {
    var d = await loadNetworkSettings() || _lastNetworkSettings || {};
    var ms = d.microsoft_dev_tunnel || {};
    if (_microsoftTunnelReady(d) && _microsoftAccessModeMatchesSelection(ms)) {
      _setMicrosoftActionStatus('Microsoft tunnel is already ready.', 'ok');
      return;
    }

    if (!ms.installed || ms.version_ok === false) {
      var upgrading = ms.installed && ms.version_ok === false;
      _setMicrosoftActionStatus(upgrading ? 'Updating Microsoft Dev Tunnels…' : 'Installing Microsoft Dev Tunnels...', '');
      if (btn) btn.textContent = upgrading ? 'Updating...' : 'Installing...';
      // A null result means the user declined the install command — stop here, status already set.
      if (!await _postMicrosoftTunnelInstall()) return;
      d = await _waitForMicrosoftInstall(600000, 1500) || {};
      ms = d.microsoft_dev_tunnel || {};
      if (!ms.installed) throw new Error('Install finished, but CTM still cannot find the devtunnel CLI.');
    }

    if (!ms.signed_in) {
      var signInLabel = _msProviderLabel();
      _setMicrosoftActionStatus('Opening ' + signInLabel + ' sign-in. Enter the code shown below on the ' + signInLabel + ' page; no phone notification is sent.', '');
      if (btn) btn.textContent = 'Waiting...';
      await _postMicrosoftTunnelLogin(true);
      d = await _waitForMicrosoftSignIn(90000, 2000);
      if (!d) {
        _setMicrosoftActionStatus('Sign-in is still waiting. Enter the displayed code on the ' + signInLabel + ' page, choose the account there, then click Set Up again.', '');
        return;
      }
      ms = d.microsoft_dev_tunnel || {};
    }

    if (!_microsoftTunnelReady(d) || !_microsoftAccessModeMatchesSelection(ms)) {
      await startMicrosoftTunnel();
    }
  } catch (e) {
    if (err) { err.textContent = e.message; err.style.display = 'block'; }
    _setMicrosoftActionStatus(e.message || 'Microsoft tunnel setup failed', 'error');
  } finally {
    _microsoftSetupInFlight = false;
    var latest = _lastNetworkSettings || {};
    _renderMicrosoftDevTunnelSetup((latest && latest.microsoft_dev_tunnel) || {}, latest);
  }
}

async function startMicrosoftTunnelLogin(deviceCode) {
  var err = document.getElementById('setup-network-err');
  var btn = document.getElementById('setup-ms-setup');
  if (err) err.style.display = 'none';
  var original = btn ? btn.textContent : 'Open Sign-In';
  if (btn) { btn.disabled = true; btn.textContent = 'Starting...'; }
  try {
    await _postMicrosoftTunnelLogin(deviceCode !== false);
    _setMicrosoftActionStatus('Sign-in started. Enter the displayed code on the ' + _msProviderLabel() + ' page; CTM will detect the account after Dev Tunnels finishes.', 'ok');
    setupToast('Microsoft tunnel login started');
  } catch (e) {
    if (err) { err.textContent = e.message; err.style.display = 'block'; }
    _setMicrosoftActionStatus(e.message || 'Microsoft tunnel login failed', 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = original; }
  }
}

async function switchMicrosoftTunnelLogin() {
  var err = document.getElementById('setup-network-err');
  var btn = document.getElementById('setup-ms-switch-login');
  if (err) err.style.display = 'none';
  if (btn) { btn.disabled = true; btn.textContent = 'Signing out...'; }
  _setMicrosoftActionStatus('Signing out of the current Dev Tunnels account...', '');
  try {
    var logoutRes = await fetch('/api/setup/network/microsoft-dev-tunnel/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    var logoutData = await logoutRes.json();
    if (!logoutRes.ok || !logoutData.ok) throw new Error(logoutData.error || 'Could not sign out of Dev Tunnels');
    if (_lastNetworkSettings) {
      _lastNetworkSettings.microsoft_dev_tunnel = logoutData.setup || _lastNetworkSettings.microsoft_dev_tunnel || {};
    }
    _renderMicrosoftDevTunnelSetup((_lastNetworkSettings || {}).microsoft_dev_tunnel || {}, _lastNetworkSettings || {});
    var switchLabel = _msProviderLabel();
    _setMicrosoftActionStatus('Signed out. Starting ' + switchLabel + ' sign-in now...', '');
    if (btn) btn.textContent = 'Opening ' + switchLabel + '...';
    var loginData = await _postMicrosoftTunnelLogin(true, { forceNew: true });
    _renderMicrosoftProgress(loginData.progress || {});
    _setMicrosoftActionStatus(switchLabel + ' sign-in started. Enter the displayed code on the ' + switchLabel + ' page, then click Set Up again after it finishes.', 'ok');
    setupToast(switchLabel + ' sign-in started');
  } catch (e) {
    if (err) { err.textContent = e.message; err.style.display = 'block'; }
    _setMicrosoftActionStatus(e.message || 'Could not switch Dev Tunnels account', 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Use Different Account'; }
  }
}

async function startMicrosoftTunnel() {
  var err = document.getElementById('setup-network-err');
  var btn = document.getElementById('setup-ms-setup');
  if (err) err.style.display = 'none';
  _setMicrosoftActionStatus('Starting Microsoft tunnel...', '');
  var original = btn ? btn.textContent : 'Start Tunnel';
  if (btn) { btn.disabled = true; btn.textContent = 'Starting...'; }
  var completed = false;
  try {
    var settings = _lastNetworkSettings || {};
    var mode = _microsoftTunnelSelectedAccessMode(settings.microsoft_dev_tunnel || {});
    var r = await fetch('/api/setup/network/microsoft-dev-tunnel/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ access_mode: mode }),
    });
    var d = await r.json();
    // An outbound-only machine takes no inbound path, so the 409's token is a policy
    // sentence, not a failure — the same wording public/js/machine-access-shared.js shows for it.
    if (d && d.error === 'outbound_only_machine') {
      throw new Error('This machine dials out; it cannot accept a local relay setup.');
    }
    if (!r.ok || !d.ok) throw new Error(d.error || 'Microsoft tunnel setup failed');
    var values = d.values || {};
    var origins = document.getElementById('setup-allowed-origins');
    if (origins) origins.value = Array.isArray(values.allowed_origins) ? values.allowed_origins.join(', ') : (values.allowed_origins || '');
    var updatedNetwork = _lastNetworkSettings || {};
    updatedNetwork.microsoft_dev_tunnel = {
      installed: true,
      available: true,
      signed_in: true,
      account: updatedNetwork.microsoft_dev_tunnel && updatedNetwork.microsoft_dev_tunnel.account || {},
      origin: values.origin,
      mobile_url: values.mobile_url,
      inspect_url: values.inspect_url,
      tunnel_id: values.tunnel_id,
      managed_tunnel: values.managed_tunnel || {},
      keep_awake: updatedNetwork.microsoft_dev_tunnel && updatedNetwork.microsoft_dev_tunnel.keep_awake || {},
      traffic: d.microsoft_dev_tunnel && d.microsoft_dev_tunnel.traffic || { entries: [] },
      commands: updatedNetwork.microsoft_dev_tunnel && updatedNetwork.microsoft_dev_tunnel.commands || {},
    };
    if (Array.isArray(values.allowed_origins)) updatedNetwork.allowed_origins = values.allowed_origins;
    _lastNetworkSettings = updatedNetwork;
    _selectedPhoneAccessMethod = 'microsoft';
    _phoneAccessMethodTouched = true;
    var phoneOrigin = _originFromUrl(values.mobile_url || '') || values.origin || '';
    _setPhoneOrigin(phoneOrigin, true);
    _renderMicrosoftDevTunnelSetup(updatedNetwork.microsoft_dev_tunnel, updatedNetwork);
    _renderAccessMethodSelection(updatedNetwork);
    _renderRecommendedPhoneOrigin(phoneOrigin, 'microsoft');
    _renderPhoneSetupGuidance('microsoft', updatedNetwork);
    _renderDeviceClaimAction(updatedNetwork);
    _setNetworkStatus('Microsoft tunnel ready', true);
    _setMicrosoftActionStatus(mode === 'ctm_authenticated'
      ? 'Microsoft tunnel is ready. The phone URL should load CTM directly, then CTM will handle pairing.'
      : 'Microsoft tunnel is ready. Sign in to Microsoft/GitHub in the phone browser, then CTM will handle pairing.',
      'ok');
    setupToast('Microsoft tunnel ready');
    completed = true;
    var createClaim = !!(document.getElementById('setup-ms-create-claim') || {}).checked;
    if (createClaim && phoneOrigin) {
      try {
        await createDeviceClaim({ origin: phoneOrigin, throwOnError: true });
      } catch (claimErr) {
        _setDeviceError(claimErr.message || 'Phone pairing QR failed');
      }
    }
  } catch (e) {
    if (err) { err.textContent = e.message; err.style.display = 'block'; }
    _setNetworkStatus('Microsoft tunnel setup failed', false);
    _setMicrosoftActionStatus(e.message || 'Microsoft tunnel setup failed', 'error');
  } finally {
    if (!completed && btn) { btn.disabled = false; btn.textContent = original; }
  }
}

async function toggleMicrosoftKeepAwake(enabled) {
  var err = document.getElementById('setup-network-err');
  var input = document.getElementById('setup-ms-keep-awake');
  if (err) err.style.display = 'none';
  if (input) input.disabled = true;
  _setMicrosoftActionStatus(enabled ? 'Enabling keep-awake mode...' : 'Disabling keep-awake mode...', '');
  try {
    var r = await fetch('/api/setup/network/microsoft-dev-tunnel/keep-awake', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: !!enabled }),
    });
    var d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || 'Could not update keep-awake mode');
    var settings = _lastNetworkSettings || {};
    settings.microsoft_dev_tunnel = settings.microsoft_dev_tunnel || {};
    settings.microsoft_dev_tunnel.keep_awake = d.keep_awake || {};
    _lastNetworkSettings = settings;
    _renderMicrosoftDevTunnelSetup(settings.microsoft_dev_tunnel, settings);
    _setMicrosoftActionStatus(enabled ? 'Keep-awake is on. CTM will prevent idle system sleep while phone access is active.' : 'Keep-awake is off. Phone access works while this Mac stays awake.', 'ok');
    setupToast(enabled ? 'Keep-awake enabled' : 'Keep-awake disabled');
  } catch (e) {
    if (input) input.checked = !enabled;
    if (err) { err.textContent = e.message; err.style.display = 'block'; }
    _setMicrosoftActionStatus(e.message || 'Could not update keep-awake mode', 'error');
  } finally {
    var latest = _lastNetworkSettings || {};
    _renderMicrosoftDevTunnelSetup((latest && latest.microsoft_dev_tunnel) || {}, latest);
  }
}

async function recoverMicrosoftTunnel() {
  var err = document.getElementById('setup-network-err');
  var btn = document.getElementById('setup-ms-recover');
  if (err) err.style.display = 'none';
  if (btn) btn.disabled = true;
  _setMicrosoftActionStatus('Checking Microsoft tunnel recovery...', '');
  try {
    var r = await fetch('/api/setup/network/microsoft-dev-tunnel/recover', { method: 'POST' });
    var d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || 'Microsoft tunnel recovery failed');
    var latest = await loadNetworkSettings();
    if (latest && latest.microsoft_dev_tunnel) {
      _renderMicrosoftDevTunnelSetup(latest.microsoft_dev_tunnel, latest);
    }
    _setMicrosoftActionStatus(d.recovered ? 'Microsoft tunnel recovered.' : 'Microsoft tunnel checked; no restart was needed.', 'ok');
    setupToast(d.recovered ? 'Microsoft tunnel recovered' : 'Microsoft tunnel checked');
  } catch (e) {
    if (err) { err.textContent = e.message; err.style.display = 'block'; }
    _setMicrosoftActionStatus(e.message || 'Microsoft tunnel recovery failed', 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function resetMicrosoftTunnelPrivateAccess() {
  if (_microsoftSetupInFlight) return;
  _microsoftSetupInFlight = true;
  var err = document.getElementById('setup-network-err');
  var btn = document.getElementById('setup-ms-reset-private');
  if (err) err.style.display = 'none';
  if (btn) { btn.disabled = true; btn.textContent = 'Resetting...'; }
  _setMicrosoftActionStatus('Resetting Microsoft Dev Tunnel access to private...', '');
  try {
    var settings = _lastNetworkSettings || await loadNetworkSettings() || {};
    var ms = settings.microsoft_dev_tunnel || {};
    var managed = ms.managed_tunnel || {};
    var r = await fetch('/api/setup/network/microsoft-dev-tunnel/reset-private', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tunnel_id: managed.tunnel_id || ms.tunnel_id || '' }),
    });
    var d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || 'Could not reset Microsoft tunnel access to private');
    var latest = d.microsoft_dev_tunnel || await loadNetworkSettings();
    if (latest && latest.microsoft_dev_tunnel) {
      settings = latest;
    } else {
      settings.microsoft_dev_tunnel = {
        ...ms,
        managed_tunnel: {
          ...managed,
          ...(d.managed_tunnel || {}),
          access: d.access || (d.managed_tunnel && d.managed_tunnel.access) || {},
        },
        access: d.access || {},
      };
    }
    _microsoftTunnelAccessMode = 'private_microsoft';
    _microsoftTunnelAccessModeTouched = true;
    _lastNetworkSettings = settings;
    _renderMicrosoftDevTunnelSetup(settings.microsoft_dev_tunnel || {}, settings);
    _renderAccessMethodSelection(settings);
    _renderPhoneSetupGuidance(_selectedPhoneAccessMethod || 'microsoft', settings);
    _setMicrosoftActionStatus('Anonymous access removed. Microsoft Dev Tunnel is private again.', 'ok');
    setupToast('Microsoft tunnel reset to private');
  } catch (e) {
    if (err) { err.textContent = e.message; err.style.display = 'block'; }
    _setMicrosoftActionStatus(e.message || 'Could not reset Microsoft tunnel access to private', 'error');
  } finally {
    _microsoftSetupInFlight = false;
    var latestSettings = _lastNetworkSettings || {};
    _renderMicrosoftDevTunnelSetup((latestSettings && latestSettings.microsoft_dev_tunnel) || {}, latestSettings);
  }
}

async function setMicrosoftTunnelAccessMode(mode) {
  var normalized = _normalizeMicrosoftTunnelAccessMode(mode) || 'ctm_authenticated';
  if (_microsoftTunnelAccessMode === normalized && _microsoftTunnelAccessModeTouched) return;
  _microsoftTunnelAccessMode = normalized;
  _microsoftTunnelAccessModeTouched = true;
  var settings = _lastNetworkSettings || {};
  var ms = settings.microsoft_dev_tunnel || {};
  _renderMicrosoftDevTunnelSetup(ms, settings);
  _renderPhoneSetupGuidance(_selectedPhoneAccessMethod || 'microsoft', settings);
  var ready = _microsoftTunnelReady(settings);
  if (ready && !_microsoftAccessModeMatchesSelection(ms)) {
    _setMicrosoftActionStatus(normalized === 'ctm_authenticated'
      ? 'CTM-authenticated mode selected. Click Apply Mode to let phones reach CTM (CTM passkey + device token still gate access).'
      : 'Private Microsoft gate selected. Click Apply Mode — note: the interactive sign-in breaks the phone PWA/WebSocket, so use this only for a plain desktop browser.',
      '');
  } else {
    _setMicrosoftActionStatus(normalized === 'ctm_authenticated'
      ? 'CTM-authenticated mode selected for the next tunnel start.'
      : 'Private Microsoft gate selected for the next tunnel start (breaks the phone PWA — desktop browser only).',
      '');
  }
}

async function probeMicrosoftTunnel() {
  var err = document.getElementById('setup-network-err');
  var latest = _lastNetworkSettings || {};
  var ms = latest.microsoft_dev_tunnel || {};
  if (err) err.style.display = 'none';
  _microsoftProbeInFlight = true;
  _renderMicrosoftTunnelProbe(_microsoftTunnelProbe, ms, _microsoftTunnelReady(latest));
  try {
    var r = await fetch('/api/setup/network/microsoft-dev-tunnel/probe');
    var d = await r.json();
    var probe = d.probe || {};
    _microsoftTunnelProbe = probe;
    if (d.microsoft_dev_tunnel) {
      latest.microsoft_dev_tunnel = {
        ...ms,
        ...d.microsoft_dev_tunnel,
        public_probe: probe,
      };
      _lastNetworkSettings = latest;
    }
    _renderMicrosoftDevTunnelSetup((_lastNetworkSettings || {}).microsoft_dev_tunnel || ms, _lastNetworkSettings || latest);
    if (probe.blocked_by_tunnel_auth || probe.diagnosis === 'tunnel_auth_required') {
      _setMicrosoftActionStatus(_microsoftTunnelUsesCtmAuth((_lastNetworkSettings || {}).microsoft_dev_tunnel || ms)
        ? 'The phone URL is still blocked by Microsoft tunnel auth. Apply CTM-authenticated mode, then check again.'
        : 'Private Microsoft sign-in gate is active. Sign in on the phone browser, then CTM will ask for pairing.',
        _microsoftTunnelUsesCtmAuth((_lastNetworkSettings || {}).microsoft_dev_tunnel || ms) ? 'error' : 'ok');
    } else if (probe.ctm_reachable) {
      _setMicrosoftActionStatus('Phone URL reached CTM from this Mac.', 'ok');
    } else {
      _setMicrosoftActionStatus(probe.message || 'Phone URL check did not reach CTM.', 'error');
    }
  } catch (e) {
    _microsoftTunnelProbe = {
      checked: true,
      diagnosis: 'probe_failed',
      reachable: false,
      ctm_reachable: false,
      message: e.message || 'Phone URL check failed.',
    };
    _renderMicrosoftTunnelProbe(_microsoftTunnelProbe, ms, _microsoftTunnelReady(latest));
    if (err) { err.textContent = e.message || 'Phone URL check failed.'; err.style.display = 'block'; }
    _setMicrosoftActionStatus(e.message || 'Phone URL check failed.', 'error');
  } finally {
    _microsoftProbeInFlight = false;
    latest = _lastNetworkSettings || latest;
    _renderMicrosoftTunnelProbe(_microsoftTunnelProbe, (latest && latest.microsoft_dev_tunnel) || ms, _microsoftTunnelReady(latest));
  }
}

async function stopMicrosoftTunnel() {
  var err = document.getElementById('setup-network-err');
  if (err) err.style.display = 'none';
  try {
    var r = await fetch('/api/setup/network/microsoft-dev-tunnel/stop', { method: 'POST' });
    var d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || 'Could not stop Microsoft tunnel');
    _setMicrosoftActionStatus('Microsoft tunnel stopped.', '');
    setupToast('Microsoft tunnel stopped');
    if (_lastNetworkSettings && _lastNetworkSettings.microsoft_dev_tunnel) {
      _lastNetworkSettings.microsoft_dev_tunnel.keep_awake = d.keep_awake || {};
    }
    await loadNetworkSettings();
  } catch (e) {
    if (err) { err.textContent = e.message; err.style.display = 'block'; }
    _setMicrosoftActionStatus(e.message || 'Could not stop Microsoft tunnel', 'error');
  }
}

async function clearMicrosoftTunnelTraffic() {
  try {
    var r = await fetch('/api/setup/network/microsoft-dev-tunnel/traffic/clear', { method: 'POST' });
    var d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || 'Could not clear traffic');
    var ms = (_lastNetworkSettings && _lastNetworkSettings.microsoft_dev_tunnel) || {};
    ms.traffic = d.traffic || { entries: [] };
    if (_lastNetworkSettings) _lastNetworkSettings.microsoft_dev_tunnel = ms;
    _renderMicrosoftTunnelTraffic(ms.traffic);
  } catch (e) {
    _setMicrosoftActionStatus(e.message || 'Could not clear traffic', 'error');
  }
}

async function applyTailscaleSetup() {
  var err = document.getElementById('setup-network-err');
  var btn = document.getElementById('setup-tailscale-apply');
  var generate = document.getElementById('setup-tailscale-generate-cert');
  if (err) err.style.display = 'none';
  var message = 'CTM will generate or renew the Tailscale HTTPS certificate, save the phone access settings, and restart CTM. Continue?';
  if (typeof window.confirm === 'function' && !window.confirm(message)) return;
  var original = btn ? btn.textContent : 'Set Up';
  var completed = false;
  if (btn) { btn.disabled = true; btn.textContent = 'Setting up...'; }
  try {
    var r = await fetch('/api/setup/network/tailscale-auto', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        generate_cert: !generate || generate.checked,
        restart: true,
      }),
    });
    var d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || 'Tailscale setup failed');
    var values = d.values || {};
    var select = document.getElementById('setup-ctm-host');
    if (select && values.host) {
      _upsertOption(select, values.host, values.host + ' - Tailscale');
      select.value = values.host;
    }
    var cert = document.getElementById('setup-tls-cert');
    var key = document.getElementById('setup-tls-key');
    var origins = document.getElementById('setup-allowed-origins');
    if (cert) cert.value = values.tls_cert || '';
    if (key) key.value = values.tls_key || '';
    if (origins) origins.value = Array.isArray(values.allowed_origins) ? values.allowed_origins.join(', ') : (values.allowed_origins || '');
    if (values.allowed_origins && values.allowed_origins[0]) {
      _selectedPhoneAccessMethod = 'tailscale';
      _phoneAccessMethodTouched = true;
      _setPhoneOrigin(values.allowed_origins[0], true);
      _renderRecommendedPhoneOrigin(values.allowed_origins[0], 'tailscale');
      _renderPhoneSetupGuidance('tailscale', _lastNetworkSettings || {});
      _renderAccessMethodSelection(_lastNetworkSettings || {});
    }
    _setNetworkStatus('Tailscale settings saved - restarting...', true);
    setupToast('Tailscale access saved - restarting...');
    completed = true;
    if (btn) { btn.disabled = true; btn.textContent = 'Restarting...'; }
    setTimeout(function() { window.location.reload(); }, 4500);
  } catch (e) {
    if (err) { err.textContent = e.message; err.style.display = 'block'; }
    _setNetworkStatus('Tailscale setup failed', false);
  } finally {
    if (!completed && btn) { btn.disabled = false; btn.textContent = original; }
  }
}

function _selectedDeviceScopes() {
  var scopes = [];
  document.querySelectorAll('#setup-device-card [data-device-scope]').forEach(function(cb) {
    if (cb.checked) scopes.push(cb.getAttribute('data-device-scope'));
  });
  return _normalizeDeviceScopes(scopes);
}

function _scopeLabel(scope) {
  return scope === 'read' ? 'Read'
    : scope === 'respond' ? 'Respond'
    : scope === 'create' ? 'Create'
    : scope === 'admin' ? 'Admin'
    : scope;
}

function _scopeListText(scopes) {
  return (scopes || []).map(_scopeLabel).join(', ');
}

function _scopeKey(scopes) {
  return (scopes || []).slice().sort().join(',');
}

function _deviceLabelValue() {
  var label = (_deviceLabelInput() || {}).value || DEFAULT_DEVICE_LABEL;
  label = String(label || '').trim().replace(/\s+/g, ' ');
  return label || DEFAULT_DEVICE_LABEL;
}

function _setDeviceScopeStatus(msg, kind) {
  var el = document.getElementById('setup-device-scope-status');
  if (!el) return;
  el.textContent = msg || '';
  el.className = 'setup-scope-status' + (kind ? ' ' + kind : '');
}

function _normalizeDeviceScopeCheckboxes(changed) {
  var admin = document.querySelector('#setup-device-card [data-device-scope="admin"]');
  if (admin && admin.checked) {
    document.querySelectorAll('#setup-device-card [data-device-scope]').forEach(function(cb) {
      cb.checked = true;
    });
  } else if (changed && changed.getAttribute('data-device-scope') === 'admin' && !changed.checked) {
    // Keep the lower-risk scopes selected when turning Admin off.
    ['read', 'respond'].forEach(function(scope) {
      var cb = document.querySelector('#setup-device-card [data-device-scope="' + scope + '"]');
      if (cb) cb.checked = true;
    });
  }
}

function _deviceClaimVisible() {
  var panel = document.getElementById('setup-device-claim');
  return !!(_activeDeviceClaim && _activeDeviceClaim.id && panel && panel.style.display !== 'none');
}

function _deviceClaimOrigin(claim) {
  if (!claim) return '';
  return _originFromUrl(claim.origin || claim.claimUrl || '');
}

function _currentDeviceOrigin() {
  var originInput = document.getElementById('setup-device-origin');
  return _originFromUrl(originInput && originInput.value || '');
}

function _validateVisibleDeviceClaimOrigin() {
  if (!_deviceClaimVisible()) return;
  var visibleOrigin = _deviceClaimOrigin(_activeDeviceClaim);
  var currentOrigin = _currentDeviceOrigin();
  if (visibleOrigin && currentOrigin && visibleOrigin !== currentOrigin) {
    _hideDeviceClaim();
    _setDeviceScopeStatus('The tunnel URL changed. The old QR was hidden; click Pair Phone to create a fresh QR for ' + currentOrigin + '.', 'warn');
  }
}

function _invalidateVisibleDeviceClaimForOrigin(origin) {
  if (!_deviceClaimVisible()) return;
  var visibleOrigin = _deviceClaimOrigin(_activeDeviceClaim);
  var nextOrigin = _originFromUrl(origin || '');
  if (visibleOrigin && nextOrigin && visibleOrigin === nextOrigin) return;
  _hideDeviceClaim();
  _setDeviceScopeStatus('The tunnel URL changed. The old QR was hidden; click Pair Phone to create a fresh QR for ' + (nextOrigin || 'the active URL') + '.', 'warn');
}

function _rememberDeviceClaim(claim) {
  _activeDeviceClaim = claim && claim.id ? {
    id: claim.id,
    label: claim.label || _deviceLabelValue(),
    scopes: Array.isArray(claim.scopes) ? claim.scopes.slice() : _selectedDeviceScopes(),
    claimUrl: claim.claimUrl || claim.local_pair_url || claim.pairing_url || '',
    origin: _originFromUrl(claim.origin || claim.claimUrl || claim.local_pair_url || claim.pairing_url || ''),
    eligibilityRevision: (_lastConnectionHealth && _lastConnectionHealth.eligibility_revision) || '',
  } : null;
  if (_activeDeviceClaim) {
    _setDeviceScopeStatus(
      'Visible QR: ' + _activeDeviceClaim.label + ' with ' + _scopeListText(_activeDeviceClaim.scopes) + '. Changes update this same QR; refresh the phone claim page to pick them up.',
      'ok'
    );
  }
}

async function _syncVisibleDeviceClaimScopes() {
  if (!_deviceClaimVisible()) return;
  var seq = ++_deviceClaimScopeUpdateSeq;
  var claimId = _activeDeviceClaim.id;
  var scopes = _selectedDeviceScopes();
  var label = _deviceLabelValue();
  _setDeviceScopeStatus('Updating the visible QR...', 'warn');
  try {
    var r = await fetch('/api/auth/device-claims/' + encodeURIComponent(claimId), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: label, scopes: scopes }),
    });
    var d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.message || d.error || 'Claim update failed');
    if (seq !== _deviceClaimScopeUpdateSeq) return;
    _activeDeviceClaim.scopes = Array.isArray(d.claim && d.claim.scopes) ? d.claim.scopes.slice() : scopes;
    _activeDeviceClaim.label = d.claim && d.claim.label ? d.claim.label : label;
    _setDeviceScopeStatus(
      'Updated this QR to ' + _activeDeviceClaim.label + ' with ' + _scopeListText(_activeDeviceClaim.scopes) + '. On the phone, refresh the same claim URL before tapping Verify & Pair.',
      'ok'
    );
    setupToast('Phone QR updated');
  } catch (e) {
    if (seq !== _deviceClaimScopeUpdateSeq) return;
    var msg = String(e && e.message || 'Claim update failed');
    if (/claim_(already_used|expired|canceled|not_found)/.test(msg)) {
      _activeDeviceClaim = null;
      _setDeviceScopeStatus('That QR can no longer be changed. Click Pair Phone to create a fresh QR with the selected permissions.', 'warn');
      return;
    }
    _setDeviceScopeStatus(msg + '. The visible QR still has its previous label/permissions until this update succeeds.', 'error');
  }
}

function _onDeviceScopesChanged(event) {
  var target = event && event.target;
  _deviceScopeUserTouched = true;
  _normalizeDeviceScopeCheckboxes(target);
  var scopes = _selectedDeviceScopes();
  _persistDeviceScopes(scopes, { immediate: true }).catch(function(e) {
    _setDeviceError(e.message || 'Phone permission save failed');
  });
  // Keep any pending pairing-request rows' "Approve will grant" preview in
  // sync with the checkboxes without a full re-render (avoids losing focus).
  document.querySelectorAll('[data-pairing-grant-preview]').forEach(function(el) {
    el.textContent = 'Approve will grant: ' + _scopeListText(scopes);
  });
  if (!_deviceClaimVisible()) {
    _setDeviceScopeStatus('Selected permissions for the next QR: ' + _scopeListText(scopes) + '. CTM will remember this after restart.', '');
    return;
  }
  if (_scopeKey(scopes) === _scopeKey(_activeDeviceClaim.scopes)) {
    _setDeviceScopeStatus('Visible QR: ' + (_activeDeviceClaim.label || _deviceLabelValue()) + ' with ' + _scopeListText(scopes) + '.', 'ok');
    return;
  }
  clearTimeout(_deviceClaimScopeUpdateTimer);
  _deviceClaimScopeUpdateSeq += 1;
  _setDeviceScopeStatus('Permissions changed. Updating this QR...', 'warn');
  _deviceClaimScopeUpdateTimer = setTimeout(_syncVisibleDeviceClaimScopes, 250);
}

function _onDeviceLabelChanged() {
  _deviceLabelUserTouched = true;
  var label = _deviceLabelValue();
  _persistDeviceLabel(label, { immediate: true }).catch(function() {});
  if (!_deviceClaimVisible()) {
    _setDeviceScopeStatus('New QR label: ' + label + '. CTM will remember this after restart.', '');
    return;
  }
  if (label === _activeDeviceClaim.label) {
    _setDeviceScopeStatus('Visible QR: ' + label + ' with ' + _scopeListText(_activeDeviceClaim.scopes) + '.', 'ok');
    return;
  }
  clearTimeout(_deviceClaimScopeUpdateTimer);
  _deviceClaimScopeUpdateSeq += 1;
  _setDeviceScopeStatus('Device label changed. Updating this QR...', 'warn');
  _deviceClaimScopeUpdateTimer = setTimeout(_syncVisibleDeviceClaimScopes, 250);
}

function _invalidateVisibleDeviceClaim(reason) {
  if (!_deviceClaimVisible()) return;
  _hideDeviceClaim();
  _setDeviceScopeStatus(reason || 'Pairing details changed. Click Pair Phone to create a fresh QR.', 'warn');
}

function initDeviceScopeControls() {
  if (_deviceScopeControlsBound) return;
  _deviceScopeControlsBound = true;
  _normalizeDeviceScopeCheckboxes();
  document.querySelectorAll('#setup-device-card [data-device-scope]').forEach(function(cb) {
    cb.addEventListener('change', _onDeviceScopesChanged);
  });
  var origin = document.getElementById('setup-device-origin');
  if (origin) {
    origin.addEventListener('input', function() {
      _invalidateVisibleDeviceClaim('Pairing origin changed. Click Pair Phone to create a fresh QR for the new URL.');
    });
  }
  var label = document.getElementById('setup-device-label');
  if (label) {
    label.addEventListener('input', _onDeviceLabelChanged);
    label.addEventListener('change', function() {
      _deviceLabelUserTouched = true;
      _persistDeviceLabel(_deviceLabelValue(), { immediate: true }).catch(function(e) {
        _setDeviceError(e.message || 'Phone label save failed');
      });
    });
  }
  _setDeviceScopeStatus('Selected permissions for the next QR: ' + _scopeListText(_selectedDeviceScopes()) + '.', '');
}

function _setDeviceError(msg) {
  var err = document.getElementById('setup-device-err');
  if (!err) return;
  err.textContent = msg || '';
  err.style.display = msg ? 'block' : 'none';
}

// A row's scope write — same shape as saveDeviceLabel just below (PATCH /api/auth/devices/:id).
// The checkbox markup, the admin⇒all rule and the reload/error wiring live in
// /js/device-scope-editor.js: this file is at its file-size freeze, so the device-row editor and the
// row presentation helpers it needs MOVED there (a move, not a compaction) and only the call sites stay.
async function _patchDeviceScopes(deviceId, scopes) {
  var r = await fetch('/api/auth/devices/' + encodeURIComponent(deviceId), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scopes: scopes }),
  });
  var d = await r.json();
  if (!r.ok || !d.ok) throw new Error(d.message || d.error || 'Phone access update failed');
  setupToast('Phone access updated');
}

function _deviceIsRemoved(device) {
  if (!device) return false;
  var auth = String(device.authorization_status || '').toLowerCase();
  var conn = String(device.connection_status || '').toLowerCase();
  return !!device.revoked_at || auth === 'revoked' || conn === 'revoked';
}

function _activeConnectionDevices(devices) {
  return (Array.isArray(devices) ? devices : []).filter(function(device) {
    return !_deviceIsRemoved(device);
  });
}

function _removedConnectionNote(total, visible) {
  var hidden = Math.max(0, Number(total || 0) - Number(visible || 0));
  if (!hidden) return '';
  return '<div class="setup-device-archive-note">' + hidden + ' removed connection' + (hidden === 1 ? ' is' : 's are') + ' hidden.</div>';
}

function _renderDevices(devices) {
  var list = document.getElementById('setup-device-list');
  if (!list) return;
  var allRows = Array.isArray(devices) ? devices : [];
  var rows = _activeConnectionDevices(allRows);
  if (!rows.length) {
    list.innerHTML = '<div class="setup-device-empty">No active paired phones yet.</div>' + _removedConnectionNote(allRows.length, rows.length);
    return;
  }
  list.innerHTML = rows.map(function(d) {
    var last = d.last_used_at ? new Date(d.last_used_at).toLocaleString() : 'Never used';
    var duplicate = window.DeviceScopeEditor.duplicateText(d);
    var duplicateAction = window.DeviceScopeEditor.duplicateActionText(d);
    return '<div class="setup-device-row" data-device-id="' + _escHtml(d.id || '') + '">'
      + '<div class="setup-device-main">'
      + '<label class="setup-device-label-editor"><span>Paired device label</span><input type="text" value="' + _escHtml(d.label || 'Phone') + '" autocomplete="off" data-device-label-input></label>'
      + '<span class="setup-device-meta">' + _escHtml(window.DeviceScopeEditor.detailText(d)) + '</span>'
      + (duplicate ? '<span class="setup-device-duplicate">' + _escHtml(duplicate) + '</span>' : '')
      + window.DeviceScopeEditor.rowHtml(d)
      + '</div>'
      + '<div class="setup-device-actions">'
      + '<span class="setup-device-status ' + _escHtml(window.DeviceScopeEditor.statusClass(d)) + '">' + _escHtml(window.DeviceScopeEditor.statusLabel(d)) + '</span>'
      + '<span class="setup-device-last">Last seen: ' + _escHtml(last) + '</span>'
      + (duplicateAction ? '<button class="setup-btn setup-btn-secondary btn-xs" type="button" data-device-keep-duplicates="' + _escHtml(d.id) + '">' + _escHtml(duplicateAction) + '</button>' : '')
      + '<button class="setup-btn setup-btn-secondary btn-xs" type="button" data-device-save-label="' + _escHtml(d.id) + '">Save</button>'
      + '<button class="setup-btn setup-btn-danger btn-xs" type="button" data-device-remove="' + _escHtml(d.id) + '">Remove</button>'
      + '</div>'
      + '</div>';
  }).join('') + _removedConnectionNote(allRows.length, rows.length);
  list.querySelectorAll('[data-device-remove]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      removeDeviceConnection(btn.getAttribute('data-device-remove'));
    });
  });
  list.querySelectorAll('[data-device-keep-duplicates]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      revokeDuplicateDeviceConnections(btn.getAttribute('data-device-keep-duplicates'));
    });
  });
  list.querySelectorAll('[data-device-save-label]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      var row = btn.closest('.setup-device-row');
      var input = row ? row.querySelector('[data-device-label-input]') : null;
      saveDeviceLabel(btn.getAttribute('data-device-save-label'), input ? input.value : '');
    });
  });
  list.querySelectorAll('[data-device-label-input]').forEach(function(input) {
    input.addEventListener('keydown', function(e) {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      var row = input.closest('.setup-device-row');
      var btn = row ? row.querySelector('[data-device-save-label]') : null;
      if (btn) btn.click();
    });
    input.addEventListener('change', function() {
      var row = input.closest('.setup-device-row');
      var btn = row ? row.querySelector('[data-device-save-label]') : null;
      if (btn) btn.click();
    });
  });
  window.DeviceScopeEditor.bind(list, {
    patch: _patchDeviceScopes,
    reload: loadDevices,
    showError: _setDeviceError,
  });
}

function _pairingRequestDetailText(request) {
  var details = [];
  if (request && request.device_hint) details.push(request.device_hint);
  if (request && request.origin) {
    try { details.push(new URL(request.origin).host); }
    catch { details.push(request.origin); }
  }
  if (request && request.expires_at) {
    var remaining = Number(request.expires_at) - Date.now();
    if (remaining > 0) details.push('expires in ' + Math.max(1, Math.ceil(remaining / 60000)) + ' min');
  }
  return details.join(' · ');
}

function _renderPairingRequests(requests) {
  var list = document.getElementById('setup-pairing-requests');
  var rows = Array.isArray(requests) ? requests.filter(function(request) {
    return request && request.status === 'pending';
  }) : [];
  // The Phones card pill counts pending requests, including zero.
  _pendingPairingRequestCount = rows.length;
  if (!list) {
    _renderPhonesBadge();
    return;
  }
  if (!rows.length) {
    list.innerHTML = '';
    _renderPhonesBadge();
    return;
  }
  list.innerHTML = '<div class="setup-device-empty" style="margin-top:10px;color:var(--yellow);">Phone requests waiting for approval</div>'
    + rows.map(function(request) {
      return '<div class="setup-device-row setup-pairing-request-row" data-pairing-request-row="' + _escHtml(request.id) + '">'
        + '<div class="setup-device-main">'
        + '<strong>Approve phone code ' + _escHtml(request.code || '') + '</strong>'
        + '<span class="setup-device-meta">' + _escHtml(request.label || 'Phone') + '</span>'
        // Requested scopes are promoted out of small
        // meta text into their own visible line, plus a live preview of what
        // Approve will actually grant (the permission-selector checkboxes
        // below, NOT necessarily what the phone asked for).
        + (request.scopes && request.scopes.length ? '<span class="setup-device-meta" style="color:var(--yellow);font-weight:650;" data-pairing-requested-scopes>Requested permissions: ' + _escHtml(_scopeListText(request.scopes)) + '</span>' : '')
        + '<span class="setup-device-meta" data-pairing-grant-preview>Approve will grant: ' + _escHtml(_scopeListText(_selectedDeviceScopes())) + '</span>'
        + '<span class="setup-device-meta">' + _escHtml(_pairingRequestDetailText(request)) + '</span>'
        + '</div>'
        + '<div class="setup-device-actions">'
        + '<span class="setup-device-status recent">Waiting</span>'
        + '<button class="setup-btn setup-btn-primary btn-xs" type="button" data-pairing-approve="' + _escHtml(request.id) + '">Approve</button>'
        + '<button class="setup-btn setup-btn-secondary btn-xs" type="button" data-pairing-reject="' + _escHtml(request.id) + '">Reject</button>'
        + '</div>'
        + '</div>';
    }).join('');
  list.querySelectorAll('[data-pairing-approve]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      approvePairingRequest(btn.getAttribute('data-pairing-approve'));
    });
  });
  list.querySelectorAll('[data-pairing-reject]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      rejectPairingRequest(btn.getAttribute('data-pairing-reject'));
    });
  });
  _renderPhonesBadge();
}

function _schedulePairingRequestsPoll(delayMs) {
  clearTimeout(_pairingRequestsPollTimer);
  _pairingRequestsPollTimer = setTimeout(function() {
    loadPairingRequests().catch(function() {});
  }, Math.max(2000, Number(delayMs || 5000)));
}

async function loadPairingRequests() {
  try {
    var r = await fetch('/api/auth/pairing-requests');
    var d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || 'Pairing requests unavailable');
    var requests = d.requests || [];
    _renderPairingRequests(requests);
    _schedulePairingRequestsPoll(requests.length ? 3000 : 5000);
    return requests;
  } catch (e) {
    var list = document.getElementById('setup-pairing-requests');
    if (list) list.innerHTML = '<div class="setup-device-empty" style="margin-top:10px;color:var(--red);">' + _escHtml(e.message || 'Pairing requests unavailable') + '</div>';
    _schedulePairingRequestsPoll(8000);
    return [];
  }
}

async function approvePairingRequest(requestId) {
  if (!requestId) return;
  _setDeviceError('');
  try {
    await _persistDeviceLabel(_deviceLabelValue(), { immediate: true });
    await _persistDeviceScopes(_selectedDeviceScopes(), { immediate: true });
    var r = await fetch('/api/auth/pairing-requests/' + encodeURIComponent(requestId) + '/approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: _deviceLabelValue(), scopes: _selectedDeviceScopes() }),
    });
    var d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.message || d.error || 'Pairing approval failed');
    setupToast('Phone pairing approved');
    await loadPairingRequests();
  } catch (e) {
    _setDeviceError(e.message || 'Pairing approval failed');
  }
}

async function rejectPairingRequest(requestId) {
  if (!requestId) return;
  _setDeviceError('');
  try {
    var r = await fetch('/api/auth/pairing-requests/' + encodeURIComponent(requestId) + '/reject', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    var d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.message || d.error || 'Pairing rejection failed');
    setupToast('Phone pairing rejected', 'warning');
    await loadPairingRequests();
  } catch (e) {
    _setDeviceError(e.message || 'Pairing rejection failed');
  }
}

// ── Go-Live Wizard card ───────────────────────────────────────
// Server-side state machine (lib/golive-plan.js), dumb client: this card only
// renders GET /api/setup/golive and posts step actions. Polling follows the
// file's existing setInterval-style pattern (see _startMicrosoftProgressPolling
// above) — faster while a step is running, slower otherwise, and stopped
// entirely while the card is collapsed (design explicitly rejects SSE).

function _goliveStatusWord(status) {
  return status === 'verified' ? 'Verified'
    : status === 'running' ? 'Running'
    : status === 'user_action' ? 'You'
    : status === 'failed' ? 'Failed'
    : status === 'skipped' ? 'Skipped'
    : 'Pending';
}

function _goliveStepTone(status) {
  return status === 'verified' ? 'ok'
    : status === 'running' ? 'info'
    : status === 'user_action' ? 'warn'
    : status === 'failed' ? 'error'
    : status === 'skipped' ? 'missing'
    : 'missing';
}

function _goliveStatusGlyph(status) {
  return status === 'verified' ? '✓ '
    : status === 'running' ? '⏳ '
    : status === 'failed' ? '✗ '
    : status === 'skipped' ? '– '
    : '';
}

function _goliveEvidenceSummary(evidence) {
  if (!evidence || typeof evidence !== 'object') return '';
  var parts = [];
  Object.keys(evidence).forEach(function(k) {
    var v = evidence[k];
    if (v === null || v === undefined) return;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      parts.push(k + '=' + v);
    }
  });
  return parts.slice(0, 4).join(' · ');
}

function _goliveCanSkip(step) {
  if (!step || step.status === 'verified' || step.status === 'skipped') return false;
  if (step.id === 'router_check') return true;
  if (step.id === 'private_path') return step.status === 'user_action' || step.status === 'failed';
  return false;
}

function _goliveTrackDeviceCode(code) {
  if (!code) return;
  if (_goliveDeviceCodeState.code !== code) {
    _goliveDeviceCodeState = { code: code, issuedAtMs: Date.now() };
  }
}

function _goliveDeviceCodeCountdownText() {
  if (!_goliveDeviceCodeState.code) return '';
  var remainingMs = (15 * 60 * 1000) - (Date.now() - _goliveDeviceCodeState.issuedAtMs);
  if (remainingMs <= 0) return 'This code may have expired — use Check sign-in, or Regenerate from the Access tab.';
  var totalSec = Math.floor(remainingMs / 1000);
  var mm = Math.floor(totalSec / 60);
  var ss = totalSec % 60;
  return 'Expires in ~' + mm + ':' + (ss < 10 ? '0' : '') + ss + ' (approximate)';
}

function _goliveStartCountdownTicker() {
  if (_goliveCountdownTimer) return;
  _goliveCountdownTimer = setInterval(function() {
    var el = document.getElementById('setup-golive-devcode-countdown');
    if (!el) return;
    el.textContent = _goliveDeviceCodeCountdownText();
  }, 1000);
}

function _goliveStopCountdownTicker() {
  clearInterval(_goliveCountdownTimer);
  _goliveCountdownTimer = null;
}

function _goliveActionsHtml(step) {
  var busy = !!_goliveStepBusy[step.id];
  var html = '';
  var ua = step.user_action;
  if (step.status === 'user_action' && ua) {
    if (ua.kind === 'visit_url') {
      html += '<a class="setup-btn setup-btn-secondary btn-xs" target="_blank" rel="noopener" href="' + _escHtml(ua.url || '#') + '">Open</a>';
      html += '<button class="setup-btn setup-btn-primary btn-xs" type="button" data-golive-run="' + _escHtml(step.id) + '"' + (busy ? ' disabled' : '') + '>'
        + (busy ? 'Checking…' : "I've done this — re-check") + '</button>';
    } else if (ua.kind === 'device_code') {
      html += '<button class="setup-btn setup-btn-primary btn-xs" type="button" data-golive-run="' + _escHtml(step.id) + '"' + (busy ? ' disabled' : '') + '>'
        + (busy ? 'Checking…' : 'Check sign-in') + '</button>';
    } else if (ua.kind === 'confirm') {
      if (step.id === 'router_check') {
        html += '<button class="setup-btn setup-btn-primary btn-xs" type="button" data-golive-confirm-run="' + _escHtml(step.id) + '" disabled' + (busy ? ' data-golive-busy' : '') + '>'
          + (busy ? 'Working…' : 'Confirm') + '</button>';
      } else {
        html += '<button class="setup-btn setup-btn-primary btn-xs" type="button" data-golive-run="' + _escHtml(step.id) + '"' + (busy ? ' disabled' : '') + '>'
          + (busy ? 'Working…' : (ua.label || 'Confirm')) + '</button>';
      }
    }
  } else if (step.status === 'failed' || step.status === 'pending') {
    html += '<button class="setup-btn setup-btn-primary btn-xs" type="button" data-golive-run="' + _escHtml(step.id) + '"' + (busy ? ' disabled' : '') + '>'
      + (busy ? 'Running…' : (step.status === 'failed' ? 'Retry' : 'Run')) + '</button>';
  }
  if (_goliveCanSkip(step)) {
    html += '<button class="setup-btn setup-btn-secondary btn-xs" type="button" data-golive-skip="' + _escHtml(step.id) + '">Skip</button>';
  }
  return html;
}

function _renderGoliveUserActionBody(step) {
  var ua = step.status === 'user_action' ? step.user_action : null;
  if (!ua) return '';
  if (ua.kind === 'visit_url') {
    return '<div style="margin-top:4px;">'
      + '<span class="setup-device-meta">Visit: <code style="word-break:break-all;">' + _escHtml(ua.url || '') + '</code></span>'
      + '</div>';
  }
  if (ua.kind === 'device_code') {
    var code = ua.code || '';
    if (!ua.redacted) _goliveTrackDeviceCode(code);
    return '<div style="margin-top:6px;display:flex;flex-direction:column;gap:6px;">'
      + (ua.redacted
        ? '<span class="setup-device-meta">Sign-in code is hidden on this connection — open from this machine or the tailnet to reveal it.</span>'
        : ('<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">'
          + '<code id="setup-golive-devcode" style="font-size:22px;letter-spacing:4px;padding:6px 10px;border:1px solid var(--border);border-radius:8px;">' + _escHtml(code || '——') + '</code>'
          + '<button class="setup-btn setup-btn-secondary btn-xs" type="button" data-golive-copy-code="' + _escHtml(code) + '"' + (code ? '' : ' disabled') + '>Copy</button>'
          + '</div>'))
      + (ua.login_url ? '<a class="setup-btn setup-btn-secondary btn-xs" style="align-self:flex-start;" target="_blank" rel="noopener" href="' + _escHtml(ua.login_url) + '">Open sign-in page</a>' : '')
      + '<span class="setup-device-meta" id="setup-golive-devcode-countdown">' + _escHtml(ua.redacted ? '' : _goliveDeviceCodeCountdownText()) + '</span>'
      + '</div>';
  }
  if (ua.kind === 'confirm' && step.id === 'router_check') {
    return '<div style="margin-top:6px;">'
      + '<label style="display:flex;align-items:flex-start;gap:6px;font-size:12px;color:var(--fg-dim);">'
      + '<input type="checkbox" data-golive-confirm-checkbox="router_check" style="margin-top:2px;">'
      + '<span>' + _escHtml(ua.label || 'Confirm there are no port forwards for this host.') + '</span>'
      + '</label></div>';
  }
  return '';
}

function _renderGoliveStepRow(step, index) {
  var tone = _goliveStepTone(step.status);
  var evidenceText = _goliveEvidenceSummary(step.evidence);
  var main = '<strong><span style="display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:999px;background:rgba(122,162,247,0.15);color:var(--accent);font-weight:700;font-size:11px;margin-right:7px;vertical-align:middle;">'
    + (index + 1) + '</span>' + _escHtml(step.title || step.id) + '</strong>';
  if (step.detail) main += '<span class="setup-device-meta">' + _escHtml(step.detail) + '</span>';
  if (evidenceText) main += '<span class="setup-device-meta" style="opacity:0.8;">Evidence: ' + _escHtml(evidenceText) + '</span>';
  main += _renderGoliveUserActionBody(step);
  var badgeText = step.status === 'user_action' ? 'You' : (_goliveStatusGlyph(step.status) + _goliveStatusWord(step.status));
  var actionsHtml = '<span class="setup-method-badge ' + tone + '">' + _escHtml(badgeText) + '</span>' + _goliveActionsHtml(step);
  return '<div class="setup-device-row" data-golive-step-row="' + _escHtml(step.id) + '" style="align-items:flex-start;">'
    + '<div class="setup-device-main">' + main + '</div>'
    + '<div class="setup-device-actions">' + actionsHtml + '</div>'
    + '</div>';
}

function _goliveStepEvidence(steps, id) {
  var s = steps.find(function(x) { return x.id === id; });
  return (s && s.evidence && typeof s.evidence === 'object') ? s.evidence : null;
}

function _renderGoliveDoneCard(steps) {
  var tunnelEv = _goliveStepEvidence(steps, 'tunnel_create') || {};
  var mt = (tunnelEv.setup && tunnelEv.setup.managed_tunnel) || tunnelEv.managed_tunnel || {};
  var publicUrl = mt.origin || '';
  var privateEv = _goliveStepEvidence(steps, 'private_path') || {};
  var privateUrl = (privateEv.serve && privateEv.serve.serve_url) || '';
  var idEv = _goliveStepEvidence(steps, 'identity_lock') || {};
  var instanceId = idEv.instance_id || '';
  var pairEv = _goliveStepEvidence(steps, 'pair_passkey') || {};
  var deviceCount = Number(pairEv.devices || 0);
  return '<div class="setup-device-row" style="align-items:flex-start;flex-direction:column;gap:8px;">'
    + '<strong style="color:var(--green);">Go-live complete</strong>'
    + '<span class="setup-device-meta">Public URL: ' + (publicUrl ? '<code>' + _escHtml(publicUrl) + '</code>' : 'not available') + '</span>'
    + '<span class="setup-device-meta">Private URL: ' + (privateUrl ? '<code>' + _escHtml(privateUrl) + '</code>' : 'not available') + '</span>'
    + '<span class="setup-device-meta">Instance: ' + (instanceId ? '<code>' + _escHtml(instanceId) + '</code>' : 'unknown') + '</span>'
    + '<span class="setup-device-meta">Paired devices: ' + deviceCount + '</span>'
    + '<div class="setup-device-meta"><strong>Recovery order</strong>'
    + '<ol style="margin:4px 0 0 18px;padding:0;">'
    + '<li>Try the stable public URL.</li>'
    + '<li>Try the private Tailscale/LAN URL.</li>'
    + '<li>Use Tailscale SSH to inspect or restart the tunnel connector.</li>'
    + '<li>If on the LAN, connect directly over SSH.</li>'
    + '<li>Fall back to local console access only if every remote path fails.</li>'
    + '</ol></div>'
    + '</div>';
}

function _renderGolivePeers(peers) {
  var root = document.getElementById('setup-golive-peers');
  if (!root) return;
  if (!Array.isArray(peers) || !peers.length) { root.innerHTML = ''; return; }
  root.innerHTML = '<div class="setup-step-label" style="margin-top:14px;">Other machines</div>'
    + peers.map(function(p) {
      var name = p.display_name || p.hostname || p.instance_id || p.url || 'peer';
      var line;
      if (p.golive) {
        line = p.golive.verified + '/' + p.golive.total + ' verified'
          + (p.golive.active_step ? ', blocked on ' + p.golive.active_step : '')
          + (Array.isArray(p.golive.failed) && p.golive.failed.length ? ' — failed: ' + p.golive.failed.join(', ') : '');
      } else {
        line = p.note || 'no go-live data yet';
      }
      return '<div class="setup-device-row">'
        + '<div class="setup-device-main">'
        + '<strong>' + _escHtml(name) + '</strong>'
        + '<span class="setup-device-meta">' + _escHtml(line) + '</span>'
        + '</div>'
        + '<div class="setup-device-actions">'
        + (p.address ? '<a class="setup-btn setup-btn-secondary btn-xs" target="_blank" rel="noopener" href="' + _escHtml(p.address) + '">Open</a>' : '')
        + '</div>'
        + '</div>';
    }).join('');
}

function _bindGoliveStepEvents() {
  var root = document.getElementById('setup-golive-steps');
  if (!root) return;
  root.querySelectorAll('[data-golive-run]').forEach(function(btn) {
    btn.addEventListener('click', function() { runGoliveStep(btn.getAttribute('data-golive-run')); });
  });
  root.querySelectorAll('[data-golive-skip]').forEach(function(btn) {
    btn.addEventListener('click', function() { skipGoliveStep(btn.getAttribute('data-golive-skip')); });
  });
  root.querySelectorAll('[data-golive-copy-code]').forEach(function(btn) {
    btn.addEventListener('click', function() { _copyGoliveDeviceCode(btn.getAttribute('data-golive-copy-code')); });
  });
  root.querySelectorAll('[data-golive-confirm-checkbox]').forEach(function(cb) {
    cb.addEventListener('change', function() {
      var id = cb.getAttribute('data-golive-confirm-checkbox');
      var confirmBtn = root.querySelector('[data-golive-confirm-run="' + id + '"]');
      if (confirmBtn && !confirmBtn.hasAttribute('data-golive-busy')) confirmBtn.disabled = !cb.checked;
    });
  });
  root.querySelectorAll('[data-golive-confirm-run]').forEach(function(btn) {
    btn.addEventListener('click', function() { runGoliveStep(btn.getAttribute('data-golive-confirm-run')); });
  });
}

async function _copyGoliveDeviceCode(code) {
  if (!code) return;
  try {
    await _writeTextToClipboard(code);
    setupToast('Sign-in code copied');
  } catch (e) {
    setupToast('Copy failed', 'error');
  }
}

function _renderGolivePlanFromCache() {
  var steps = _goliveLastSteps;
  var stepsRoot = document.getElementById('setup-golive-steps');
  var doneRoot = document.getElementById('setup-golive-done');
  var summaryLine = document.getElementById('setup-golive-summary-line');
  var badge = document.getElementById('setup-golive-progress-badge');
  var dot = document.getElementById('setup-golive-dot');
  if (!stepsRoot) return;
  if (!steps.length) {
    stepsRoot.innerHTML = '<div class="setup-device-empty">' + (_goliveLoaded ? 'Go-live status unavailable.' : 'Loading go-live status…') + '</div>';
    if (doneRoot) { doneRoot.style.display = 'none'; doneRoot.innerHTML = ''; }
    return;
  }
  var verifiedCount = steps.filter(function(s) { return s.status === 'verified' || s.status === 'skipped'; }).length;
  var hasFailed = steps.some(function(s) { return s.status === 'failed'; });
  var allDone = verifiedCount === steps.length;
  if (summaryLine) {
    summaryLine.textContent = allDone
      ? 'All ' + steps.length + ' steps complete.'
      : (verifiedCount + ' of ' + steps.length + ' steps complete.');
  }
  if (badge) {
    badge.textContent = allDone ? 'Live' : (verifiedCount + '/' + steps.length);
    badge.className = 'setup-method-badge ' + (allDone ? 'ok' : (hasFailed ? 'error' : 'info'));
  }
  if (dot) dot.className = 'status-dot ' + (allDone ? 'ok' : (hasFailed ? 'warn' : 'missing'));

  stepsRoot.innerHTML = steps.map(function(step, i) { return _renderGoliveStepRow(step, i); }).join('');
  _bindGoliveStepEvents();

  var hasDeviceCodePrompt = steps.some(function(s) {
    return s.status === 'user_action' && s.user_action && s.user_action.kind === 'device_code' && !s.user_action.redacted;
  });
  if (hasDeviceCodePrompt && _goliveOpen()) _goliveStartCountdownTicker();
  else _goliveStopCountdownTicker();

  if (doneRoot) {
    if (allDone) {
      doneRoot.style.display = '';
      doneRoot.innerHTML = _renderGoliveDoneCard(steps);
    } else {
      doneRoot.style.display = 'none';
      doneRoot.innerHTML = '';
    }
  }
  _renderGolivePeers(_goliveLastPeers);
}

// The go-live card is a <details>; it polls only while it is open.
function _goliveOpen() {
  var card = document.getElementById('setup-golive-card');
  return !!(card && card.open);
}

function _scheduleGolivePoll() {
  clearTimeout(_golivePollTimer);
  _golivePollTimer = null;
  if (!_goliveOpen()) return;
  var running = _goliveLastSteps.some(function(s) { return s.status === 'running'; });
  var delay = running ? 4000 : 15000;
  _golivePollTimer = setTimeout(function() { loadGolivePlan(); }, delay);
}

async function loadGolivePlan() {
  try {
    var r = await fetch('/api/setup/golive');
    var d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || 'Go-live status unavailable');
    _goliveLastSteps = Array.isArray(d.steps) ? d.steps : [];
    _goliveLastPeers = Array.isArray(d.peers) ? d.peers : [];
    _goliveLoaded = true;
    _renderGolivePlanFromCache();
    _scheduleGolivePoll();
    return d;
  } catch (e) {
    var summaryLine = document.getElementById('setup-golive-summary-line');
    if (summaryLine) summaryLine.textContent = e.message || 'Go-live status unavailable';
    _scheduleGolivePoll();
    return null;
  }
}

async function runGoliveStep(id, input) {
  if (!id || _goliveStepBusy[id]) return;
  _goliveStepBusy[id] = true;
  _renderGolivePlanFromCache();
  try {
    var r = await fetch('/api/setup/golive/step', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: id, input: input || {} }),
    });
    var d = await r.json().catch(function() { return {}; });
    if (!r.ok || !d.ok) throw new Error(d.error || 'Go-live step failed');
    setupToast('Go-live: ' + (d.step ? _goliveStatusWord(d.step.status) : 'updated') + ' — ' + (d.step && d.step.title || id));
  } catch (e) {
    setupToast(e.message || 'Go-live step failed', 'error');
  } finally {
    delete _goliveStepBusy[id];
    await loadGolivePlan();
  }
}

async function skipGoliveStep(id) {
  if (!id) return;
  if (typeof window.confirm === 'function' && !window.confirm('Skip this go-live step? You can come back and run it later from this card.')) return;
  try {
    var r = await fetch('/api/setup/golive/skip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: id, reason: 'skipped from wizard UI' }),
    });
    var d = await r.json().catch(function() { return {}; });
    if (!r.ok || !d.ok) throw new Error(d.error || 'Skip failed');
    setupToast('Step skipped');
  } catch (e) {
    setupToast(e.message || 'Skip failed', 'error');
  } finally {
    await loadGolivePlan();
  }
}

async function resetGoliveWizard() {
  if (typeof window.confirm === 'function' && !window.confirm('Reset the go-live wizard? This forgets confirmations and skip reasons; every step re-verifies from scratch on next load.')) return;
  try {
    var r = await fetch('/api/setup/golive/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    var d = await r.json().catch(function() { return {}; });
    if (!r.ok || !d.ok) throw new Error(d.error || 'Reset failed');
    setupToast('Go-live wizard reset');
  } catch (e) {
    setupToast(e.message || 'Reset failed', 'error');
  } finally {
    await loadGolivePlan();
  }
}

async function removeDeviceConnection(deviceId) {
  if (!deviceId) return;
  if (typeof window.confirm === 'function' && !window.confirm('Remove this phone connection from CTM? It will need to pair again before it can control this Mac.')) return;
  _setDeviceError('');
  try {
    var r = await fetch('/api/auth/devices/' + encodeURIComponent(deviceId), { method: 'DELETE' });
    var d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.message || d.error || 'Device remove failed');
    setupToast('Phone connection removed');
    await loadDevices();
    if (_lastRemoteStatus) await loadMemdaRemoteStatus();
  } catch (e) {
    _setDeviceError(e.message || 'Device remove failed');
  }
}

var revokeDevice = removeDeviceConnection;

async function revokeDuplicateDeviceConnections(deviceId) {
  if (!deviceId) return;
  if (typeof window.confirm === 'function' && !window.confirm('Keep this phone pairing and revoke other active duplicate pairings for the same phone?')) return;
  _setDeviceError('');
  try {
    var r = await fetch('/api/auth/device-duplicates/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keep_device_id: deviceId }),
    });
    var d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.message || d.error || 'Duplicate cleanup failed');
    setupToast(d.revoked ? 'Duplicate phone pairings revoked' : 'No active duplicate pairings to revoke');
    await loadDevices();
    if (_lastRemoteStatus) await loadMemdaRemoteStatus();
  } catch (e) {
    _setDeviceError(e.message || 'Duplicate cleanup failed');
  }
}

async function saveDeviceLabel(deviceId, label) {
  var clean = String(label || '').trim().replace(/\s+/g, ' ') || 'Phone';
  _setDeviceError('');
  try {
    var r = await fetch('/api/auth/devices/' + encodeURIComponent(deviceId), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: clean }),
    });
    var d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.message || d.error || 'Device update failed');
    await _persistDeviceLabel(clean, { immediate: true });
    setupToast('Phone label saved');
    await loadDevices();
  } catch (e) {
    _setDeviceError(e.message || 'Device update failed');
  }
}

async function loadDevices() {
  _setDeviceError('');
  try {
    var r = await fetch('/api/auth/devices');
    var d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || 'Device list unavailable');
    _renderDevices(d.devices || []);
  } catch (e) {
    _setDeviceError(e.message);
  }
}

async function createDeviceClaim(options) {
  var opts = options && typeof options === 'object' && !options.currentTarget ? options : {};
  _setDeviceError('');
  var label = _deviceLabelValue();
  var explicitOrigin = Object.prototype.hasOwnProperty.call(opts, 'origin') && opts.origin;
  var method = _selectedPhoneAccessMethod || _defaultPhoneAccessMethod(_lastNetworkSettings || {});
  // Relay rev 2: the relay origin https://<host> is a direct CTM origin, so it
  // pairs exactly like the tunnel and Tailscale (health-gated device claim).
  if (!explicitOrigin && (method === 'microsoft' || method === 'tailscale' || method === 'memda')) {
    var methodHealth = _healthByMethod[method] || {};
    if (!methodHealth.pairable || !methodHealth.origin) {
      var healthMessage = methodHealth.detail
        || 'CTM is still checking and repairing this phone URL. Wait a moment, then try again.';
      _hideDeviceClaim();
      _setDeviceError(healthMessage);
      loadConnectionHealth();
      if (opts.throwOnError) throw new Error(healthMessage);
      return null;
    }
  }
  var preferredOrigin = _preferredPhoneOrigin(_lastNetworkSettings || {}, method);
  var origin = opts.origin
    || (method === 'microsoft' && preferredOrigin)
    || (method === 'memda' && (_healthByMethod.memda || {}).origin)
    || (document.getElementById('setup-device-origin') || {}).value
    || preferredOrigin
    || window.location.origin;
  try {
    await _persistDeviceLabel(label, { immediate: true });
    await _persistDeviceScopes(_selectedDeviceScopes(), { immediate: true });
    var r = await fetch('/api/auth/device-claims', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: label, scopes: _selectedDeviceScopes(), origin: origin }),
    });
    var d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || 'Pairing claim failed');
    var panel = document.getElementById('setup-device-claim');
    var img = document.getElementById('setup-device-qr');
    var url = document.getElementById('setup-device-claim-url');
    if (img) img.src = d.claim.qr_data_url || '';
    if (url) url.textContent = d.claim.claimUrl || '';
    if (panel) panel.style.display = '';
    _rememberDeviceClaim(d.claim);
    setupToast('Phone pairing QR ready');
    return d.claim;
  } catch (e) {
    _setDeviceError(e.message);
    if (opts.throwOnError) throw e;
    return null;
  }
}

async function copyDeviceClaimUrl() {
  var el = document.getElementById('setup-device-claim-url');
  var text = el ? el.textContent : '';
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    setupToast('Pairing link copied');
  } catch {
    _setDeviceError('Copy failed');
  }
}

async function copyRecommendedPhoneUrl() {
  var button = document.getElementById('setup-phone-best-copy');
  var best = document.getElementById('setup-phone-best-url');
  var text = String((button && button.getAttribute('data-copy-value')) || (best && best.textContent) || '').trim();
  if (!_recommendedPhoneUrlIsCopyable(text)) {
    _renderRecommendedPhoneCopy(text);
    return;
  }
  try {
    await _writeTextToClipboard(text);
    _recommendedPhoneCopiedValue = text;
    _recommendedPhoneCopiedUntil = Date.now() + 1800;
    _renderRecommendedPhoneCopy(text);
    if (_recommendedPhoneCopyTimer) clearTimeout(_recommendedPhoneCopyTimer);
    _recommendedPhoneCopyTimer = setTimeout(function() {
      _recommendedPhoneCopyTimer = null;
      var currentBest = document.getElementById('setup-phone-best-url');
      _renderRecommendedPhoneCopy((currentBest && currentBest.textContent) || text);
    }, 1850);
    setupToast('Phone URL copied');
  } catch (_) {
    setupToast('Copy failed', 'error');
  }
}

// ── MCP Integrations ────────────────────────────────────────────────
var MCP_ICONS = {
  'Claude Code': '\uD83E\uDD16',
  'Claude Code Global': '\uD83E\uDD16',
  'Codex': '\u25CE',
  'Cursor': '\u2328\uFE0F',
  'Windsurf': '\uD83C\uDF0A',
  'Claude Desktop': '\uD83D\uDDA5\uFE0F',
};
var MCP_STATUS_MAP = {
  configured:     { label: 'Connected', cls: 'badge-connected' },
  not_configured: { label: 'Not configured', cls: 'badge-missing' },
  wrong_port:     { label: 'Wrong port', cls: 'badge-warn' },
  invalid_config: { label: 'Invalid config', cls: 'badge-warn' },
  not_installed:  { label: 'Not installed', cls: 'badge-dim' },
};

function mcpDimMsg(text) {
  var d = document.createElement('div');
  d.style.cssText = 'color:var(--fg-dim);font-size:12px;padding:8px 0;';
  d.textContent = text;
  return d;
}

function mcpActionText(item) {
  if (item.status === 'configured') return 'Ready for new agent sessions. Restart the AI tool if it was already open.';
  if (item.status === 'not_configured') return 'Repair Configs will add the memda MCP server entry.';
  if (item.status === 'wrong_port') return 'Repair Configs will update the memda entry to the current Memda port.';
  if (item.status === 'invalid_config') return 'Fix the JSON syntax in this file, then run Repair Configs again.';
  return '';
}

function buildMcpRow(item) {
  var info = MCP_STATUS_MAP[item.status] || { label: item.status, cls: 'badge-dim' };
  var row = document.createElement('div');
  row.className = 'integration';

  var infoDiv = document.createElement('div');
  infoDiv.className = 'integration-info';

  var iconDiv = document.createElement('div');
  iconDiv.className = 'integration-icon';
  iconDiv.textContent = MCP_ICONS[item.tool] || '\uD83D\uDD27';

  var textWrap = document.createElement('div');
  var nameDiv = document.createElement('div');
  nameDiv.className = 'integration-name';
  nameDiv.textContent = item.tool;
  textWrap.appendChild(nameDiv);

  if (item.status !== 'not_installed' && item.configPath) {
    var descDiv = document.createElement('div');
    descDiv.className = 'integration-desc';
    descDiv.textContent = item.configPath;
    textWrap.appendChild(descDiv);
  }
  var actionText = mcpActionText(item);
  if (actionText) {
    var actionDiv = document.createElement('div');
    actionDiv.className = 'integration-desc integration-action';
    actionDiv.textContent = actionText;
    textWrap.appendChild(actionDiv);
  }

  infoDiv.appendChild(iconDiv);
  infoDiv.appendChild(textWrap);

  var badge = document.createElement('span');
  badge.className = 'badge ' + info.cls;
  badge.textContent = info.label;

  row.appendChild(infoDiv);
  row.appendChild(badge);
  return row;
}

async function _renderMcpIntegrations(d, opts, context, nodes, claimCurrent) {
  opts = opts || {};
  d = d || {};
  if (!context || !nodes) return false;
  var container = nodes.container;
  var testBtn = nodes.testButton;
  var fixBtn = nodes.fixButton;
  var portEls = [nodes.portDisplay, nodes.portDisplayToml];
  async function current() {
    if (!await context.verify()) return false;
    if (typeof claimCurrent !== 'function' || claimCurrent() !== true) return false;
    return document.getElementById('setup-mcp-integrations') === container
      && document.getElementById('setup-mcp-test-btn') === testBtn
      && document.getElementById('setup-mcp-fix-btn') === fixBtn
      && document.getElementById('setup-mcp-port-display') === nodes.portDisplay
      && document.getElementById('setup-mcp-port-display-toml') === nodes.portDisplayToml;
  }
  if (!await current()) return false;

  if (d.memdaPort) {
    if (!await current()) return false;
    _mcpPort = d.memdaPort;
    for (var portIndex = 0; portIndex < portEls.length; portIndex++) {
      if (!await current()) return false;
      if (portEls[portIndex]) portEls[portIndex].textContent = d.memdaPort;
    }
  }

  var frag = document.createDocumentFragment();
  if (opts.refreshing) {
    if (!await current()) return false;
    frag.appendChild(_setupRefreshNote(opts.refreshText || 'Refreshing integration status...', opts.savedAt));
  }

  if (opts.errorText || !d.data || !d.data.length) {
    if (!await current()) return false;
    frag.appendChild(mcpDimMsg(opts.errorText || 'No AI tools detected.'));
    if (!await current()) return false;
    if (container) container.replaceChildren(frag);
    if (!await current()) return false;
    if (testBtn) testBtn.disabled = false;
    if (!await current()) return false;
    if (fixBtn) fixBtn.style.display = 'none';
    return await current();
  }

  var needsFix = false;
  for (var i = 0; i < d.data.length; i++) {
    if (!await current()) return false;
    var item = d.data[i];
    if (item.status === 'not_configured' || item.status === 'wrong_port' || item.status === 'invalid_config') needsFix = true;
    frag.appendChild(buildMcpRow(item));
  }
  if (!await current()) return false;
  if (container) container.replaceChildren(frag);
  if (!await current()) return false;
  if (testBtn) testBtn.disabled = false;
  if (!await current()) return false;
  if (fixBtn) fixBtn.style.display = needsFix ? '' : 'none';
  return await current();
}

function loadMcpIntegrations(context) {
  return _getSetupPrivateServicesLifetime()?.loadMcpIntegrations(context) || false;
}

function testMcpConnection() {
  return _getSetupPrivateServicesLifetime()?.testMcpConnection() || false;
}

function fixMcpConfigs() {
  return _getSetupPrivateServicesLifetime()?.fixMcpConfigs() || false;
}

// ── Embeddings ──────────────────────────────────────────────────────
var EMBED_ICONS = { google: '\uD83D\uDD2E', voyage: '\uD83D\uDE80', openai: '\uD83E\uDD16', ollama: '\uD83E\uDD99' };
var EMBED_PROVIDER_ORDER = ['text-embedding-004', 'nomic-embed-text', 'text-embedding-3-small', 'voyage-3-lite'];

function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return '0 B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(0) + ' KB';
  if (bytes < 1073741824) return (bytes / 1048576).toFixed(0) + ' MB';
  return (bytes / 1073741824).toFixed(1) + ' GB';
}

function _embedDimMsg(text) {
  var d = document.createElement('div');
  d.style.cssText = 'color:var(--fg-dim);font-size:12px;padding:4px 0;';
  d.textContent = text;
  return d;
}

function _embedPolicyLabel(policy) {
  if (policy === 'local_only') return 'Local only';
  if (policy === 'cloud_allowed') return 'Cloud allowed';
  if (policy === 'off') return 'Off';
  return 'Auto, local first';
}

function _embedPolicyHint(policy) {
  if (policy === 'local_only') return 'Uses Ollama only. Memory text stays on this machine.';
  if (policy === 'cloud_allowed') return 'Uses local first, then an existing cloud embedding key if local is unavailable.';
  if (policy === 'off') return 'Disables semantic Memory Search. Keyword search still works.';
  return 'Turns on local semantic search automatically and asks before using cloud embeddings.';
}

function _embedProviderLabel(model, providers) {
  var found = (providers || []).filter(function(p) { return p.model === model; })[0];
  return found ? found.label : model;
}

function _embedMakeButton(label, className, onClick) {
  var btn = document.createElement('button');
  btn.className = className || 'setup-btn setup-btn-secondary btn-xs';
  btn.textContent = label;
  btn.onclick = onClick;
  return btn;
}

function _embedAddBenefitDetails(parent, totalMemories) {
  var details = document.createElement('details');
  details.className = 'embed-learn-more';
  var summary = document.createElement('summary');
  summary.textContent = 'Learn about benefits and ROI';
  details.appendChild(summary);

  var list = document.createElement('ul');
  [
    'Finds memories by meaning, so Memda can recover context even when your wording changed.',
    'Reduces repeated explanations because older sessions, notes, and work facts become easier to retrieve.',
    'Local embeddings are private and free. Cloud embeddings require opt-in because memory text is sent to the provider.',
    totalMemories > 0
      ? 'Current corpus: about ' + totalMemories.toLocaleString() + ' searchable memory items once backfill completes.'
      : 'It starts helping as soon as Memda has memories to index.',
  ].forEach(function(text) {
    var li = document.createElement('li');
    li.textContent = text;
    list.appendChild(li);
  });
  details.appendChild(list);
  parent.appendChild(details);
}

function renderEmbeddingAutoPanel(data, providers) {
  var setupState = data.setup || {};
  var panel = document.createElement('div');
  panel.className = 'embed-auto-panel embed-auto-' + (setupState.status || 'unknown');

  var top = document.createElement('div');
  top.className = 'embed-auto-top';

  var title = document.createElement('div');
  title.className = 'embed-auto-title';
  title.textContent = setupState.status === 'off'
    ? 'Memory Search is off'
    : (setupState.activeLabel ? 'Memory Search is on' : 'Memory Search is ready to automate');
  top.appendChild(title);

  var policy = document.createElement('span');
  policy.className = 'badge badge-ready';
  policy.textContent = _embedPolicyLabel(setupState.policy);
  policy.title = _embedPolicyHint(setupState.policy);
  top.appendChild(policy);
  panel.appendChild(top);

  var body = document.createElement('div');
  body.className = 'embed-auto-body';
  body.textContent = setupState.message || 'Semantic search indexes memory in the background.';
  panel.appendChild(body);

  var remediation = setupState.remediation;
  var settledStatuses = ['active', 'manual_active', 'ready'];
  if (remediation && remediation.message && settledStatuses.indexOf(setupState.status) === -1) {
    var remed = document.createElement('div');
    remed.className = 'embed-remediation';
    remed.textContent = remediation.message;
    if (typeof remediation.command === 'string') {
      var cmd = document.createElement('code');
      cmd.textContent = remediation.command;
      remed.appendChild(cmd);
    } else if (typeof remediation.recommended_local_model === 'string') {
      var cmdLocal = document.createElement('code');
      cmdLocal.textContent = 'ollama pull ' + remediation.recommended_local_model;
      remed.appendChild(cmdLocal);
    }
    panel.appendChild(remed);
  }

  if (setupState.status === 'cloud_opt_in_available') {
    var warning = document.createElement('div');
    warning.className = 'embed-optin-warning';
    warning.textContent = 'Cloud opt-in sends memory text and search queries to the selected embedding provider. Use this when recall quality matters more than local-only processing.';
    panel.appendChild(warning);
  }

  _embedAddBenefitDetails(panel, data.totalMemories || 0);

  var actions = document.createElement('div');
  actions.className = 'embed-policy-actions';

  if (setupState.status === 'off') {
    actions.appendChild(_embedMakeButton('Turn on auto', 'setup-btn setup-btn-primary btn-xs', function() {
      setEmbeddingPolicy('local_first');
    }));
  } else if (setupState.cloudOptInAvailable) {
    var cloudLabel = setupState.cloudAvailableModel
      ? 'Allow cloud Memory Search (' + _embedProviderLabel(setupState.cloudAvailableModel, providers) + ')'
      : 'Allow cloud Memory Search';
    actions.appendChild(_embedMakeButton(cloudLabel, 'setup-btn setup-btn-primary btn-xs', function() {
      setEmbeddingPolicy('cloud_allowed');
    }));
    actions.appendChild(_embedMakeButton('Stay local only', 'setup-btn setup-btn-secondary btn-xs', function() {
      setEmbeddingPolicy('local_only');
    }));
  } else {
    actions.appendChild(_embedMakeButton('Auto local first', 'setup-btn setup-btn-secondary btn-xs' + (setupState.policy === 'local_first' ? ' active' : ''), function() {
      setEmbeddingPolicy('local_first');
    }));
    actions.appendChild(_embedMakeButton('Local only', 'setup-btn setup-btn-secondary btn-xs' + (setupState.policy === 'local_only' ? ' active' : ''), function() {
      setEmbeddingPolicy('local_only');
    }));
    actions.appendChild(_embedMakeButton('Cloud allowed', 'setup-btn setup-btn-secondary btn-xs' + (setupState.policy === 'cloud_allowed' ? ' active' : ''), function() {
      setEmbeddingPolicy('cloud_allowed');
    }));
    actions.appendChild(_embedMakeButton('Off', 'setup-btn setup-btn-secondary btn-xs' + (setupState.policy === 'off' ? ' active' : ''), function() {
      setEmbeddingPolicy('off');
    }));
  }

  panel.appendChild(actions);
  return panel;
}

async function loadEmbeddings() {
  var container = document.getElementById('setup-embed-providers');
  var statsEl = document.getElementById('setup-embed-stats');
  var nudgeEl = document.getElementById('setup-embed-nudge');
  var dotEl = document.getElementById('setup-embed-dot');

  try {
    var r = await fetch('/api/setup/embeddings');
    var d = await r.json();
    if (!d.providers || d.providers.length === 0) {
      var emptyFrag = document.createDocumentFragment();
      emptyFrag.appendChild(renderEmbeddingAutoPanel(d, []));
      emptyFrag.appendChild(_embedDimMsg('No embedding providers available.'));
      container.replaceChildren(emptyFrag);
      if (dotEl) dotEl.className = 'status-dot missing';
      if (statsEl) statsEl.textContent = 'No embedding provider active';
      if (nudgeEl) nudgeEl.style.display = 'none';
      return;
    }

    var sorted = d.providers
      .filter(function(p) { return EMBED_PROVIDER_ORDER.indexOf(p.model) !== -1 || p.embeddingCount > 0; })
      .sort(function(a, b) {
        var ai = EMBED_PROVIDER_ORDER.indexOf(a.model);
        var bi = EMBED_PROVIDER_ORDER.indexOf(b.model);
        return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
      });

    _embedProvidersCache = sorted;
    var frag = document.createDocumentFragment();
    frag.appendChild(renderEmbeddingAutoPanel(d, sorted));
    var hasActive = false, hasGeminiKey = false, activeUnreachable = false;

    for (var i = 0; i < sorted.length; i++) {
      var p = sorted[i];
      if (p.isActive) { hasActive = true; if (p.reachable === false) activeUnreachable = true; }
      if (p.model === 'text-embedding-004' && p.hasKey) hasGeminiKey = true;

      var row = document.createElement('div');
      row.className = 'embed-row' + (p.isActive ? ' active' : '');

      var info = document.createElement('div');
      info.className = 'embed-row-info';

      var icon = document.createElement('div');
      icon.className = 'embed-row-icon';
      icon.textContent = EMBED_ICONS[p.provider] || '\uD83D\uDCE6';

      var text = document.createElement('div');
      text.className = 'embed-row-text';

      var name = document.createElement('div');
      name.className = 'embed-row-name';
      name.textContent = p.label + ' ';
      if (p.cost === 'Free') {
        var freeBadge = document.createElement('span');
        freeBadge.className = 'badge-free';
        freeBadge.textContent = 'FREE';
        name.appendChild(freeBadge);
      }

      var modelName = document.createElement('div');
      modelName.style.cssText = 'font-size:12px;color:var(--fg-dim);font-family:monospace;margin-top:1px;';
      modelName.textContent = p.model;

      var desc = document.createElement('div');
      desc.className = 'embed-row-desc';
      var descParts = [p.desc];
      if (p.cost !== 'Free') descParts.push(p.cost);
      descParts.push(p.dimensions + 'd');
      if (p.embeddingCount > 0) {
        descParts.push(p.embeddingCount.toLocaleString() + ' embedded');
        if (p.sizeBytes) descParts.push('~' + formatBytes(p.sizeBytes));
      }
      desc.textContent = descParts.join(' \u00b7 ');

      text.appendChild(name);
      text.appendChild(modelName);
      text.appendChild(desc);
      info.appendChild(icon);
      info.appendChild(text);
      row.appendChild(info);

      var actions = document.createElement('div');
      actions.className = 'embed-row-actions';

      if (p.isActive) {
        var activeBadge = document.createElement('span');
        activeBadge.className = 'badge badge-connected';
        activeBadge.textContent = 'Active';
        actions.appendChild(activeBadge);
        if (p.reachable === false) {
          var warnBadge = document.createElement('span');
          warnBadge.className = 'badge badge-missing';
          warnBadge.style.cssText = 'margin-left:6px;background:rgba(255,180,50,0.12);color:#e0a040;border-color:rgba(255,180,50,0.3);';
          warnBadge.textContent = p.provider === 'ollama' ? 'Not running' : 'Unreachable';
          warnBadge.title = p.provider === 'ollama'
            ? 'Ollama is not running. Start it with: ollama serve'
            : 'Provider API is not reachable. Check your API key or network.';
          actions.appendChild(warnBadge);
        }
      } else if (p.hasKey) {
        var useBtn = document.createElement('button');
        useBtn.className = 'setup-btn setup-btn-secondary btn-xs';
        useBtn.textContent = 'Use';
        useBtn.setAttribute('data-model', p.model);
        useBtn.setAttribute('data-label', p.label);
        useBtn.onclick = function() { switchEmbedding(this.getAttribute('data-model'), this.getAttribute('data-label')); };
        actions.appendChild(useBtn);
        if (p.embeddingCount > 0) {
          var delBtn = document.createElement('button');
          delBtn.className = 'setup-btn setup-btn-secondary btn-xs';
          delBtn.style.color = 'var(--red)';
          delBtn.style.borderColor = 'rgba(248,81,73,0.3)';
          delBtn.textContent = 'Delete';
          delBtn.setAttribute('data-model', p.model);
          delBtn.setAttribute('data-label', p.label);
          delBtn.setAttribute('data-count', String(p.embeddingCount));
          delBtn.onclick = function() { deleteEmbedding(this.getAttribute('data-model'), this.getAttribute('data-label'), parseInt(this.getAttribute('data-count'))); };
          actions.appendChild(delBtn);
        }
      } else {
        var noKeyBadge = document.createElement('span');
        noKeyBadge.className = 'badge badge-missing';
        noKeyBadge.textContent = 'No API key';
        actions.appendChild(noKeyBadge);
      }

      row.appendChild(actions);
      frag.appendChild(row);
    }

    container.replaceChildren(frag);
    dotEl.className = hasActive ? (activeUnreachable ? 'status-dot warn' : 'status-dot ok') : 'status-dot missing';

    var activeProvider = sorted.filter(function(x) { return x.isActive; })[0];
    var bp = d.backfillProgress;
    if (bp && bp.embedded > 0 && bp.remaining > 0) {
      var pct = Math.round(bp.embedded / bp.total * 100);
      var etaStr = bp.etaMinutes ? (bp.etaMinutes < 60 ? '~' + bp.etaMinutes + ' min left' : '~' + Math.round(bp.etaMinutes / 60) + 'h left') : '';
      var rateStr = bp.ratePerMin > 0 ? bp.ratePerMin + '/min' : '';
      statsEl.textContent = bp.embedded.toLocaleString() + ' / ' + bp.total.toLocaleString() + ' embedded (' + pct + '%)' + (rateStr ? ' \u00b7 ' + rateStr : '') + (etaStr ? ' \u00b7 ' + etaStr : '');
      clearTimeout(_embedRefreshTimer);
      _embedRefreshTimer = setTimeout(loadEmbeddings, 30000);
    } else if (bp && bp.embedded > 0 && bp.remaining <= 0) {
      statsEl.textContent = bp.embedded.toLocaleString() + ' / ' + bp.total.toLocaleString() + ' memories embedded';
    } else if (hasActive && bp && bp.remaining > 0) {
      statsEl.textContent = 'Backfill starting \u2014 ' + bp.total.toLocaleString() + ' memories to embed';
      clearTimeout(_embedRefreshTimer);
      _embedRefreshTimer = setTimeout(loadEmbeddings, 15000);
    } else if (hasActive) {
      statsEl.textContent = 'Backfill in progress \u2014 ' + d.totalMemories.toLocaleString() + ' memories to embed';
      clearTimeout(_embedRefreshTimer);
      _embedRefreshTimer = setTimeout(loadEmbeddings, 30000);
    } else {
      statsEl.textContent = 'No embedding provider active';
    }

    var usingFree = activeProvider && activeProvider.cost === 'Free';
    nudgeEl.style.display = (!hasGeminiKey && !usingFree) ? 'block' : 'none';

  } catch (e) {
    container.replaceChildren(_embedDimMsg('Could not load embedding status.'));
  }
}

async function switchEmbedding(model, label) {
  var currentActive = _embedProvidersCache && _embedProvidersCache.find(function(p) { return p.isActive; });
  var nextProvider = _embedProvidersCache && _embedProvidersCache.find(function(p) { return p.model === model; });
  var hasOldEmbeddings = currentActive && currentActive.embeddingCount > 0;
  var msg = 'Switch to ' + label + '?\n\nThis will start embedding all memories with the new provider.';
  if (nextProvider && nextProvider.provider !== 'ollama') {
    msg += '\n\nPrivacy note: this sends memory text and future search queries to ' + label + ' for embeddings. Use Auto local-first or Local only if you want local processing.';
  }
  if (hasOldEmbeddings) {
    msg += '\n\nOld ' + currentActive.label + ' embeddings (' + currentActive.embeddingCount.toLocaleString() + ') are preserved \u2014 you can delete them from this page to save space.';
  }
  if (!confirm(msg)) return;
  try {
    var r = await fetch('/api/setup/embeddings/switch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: model }),
    });
    var d = await r.json();
    if (d.ok) {
      setupToast('Switched to ' + label);
      setTimeout(loadEmbeddings, 2000);
    } else {
      setupToast(d.message || 'Switch failed', 'error');
    }
  } catch (e) { setupToast(e.message, 'error'); }
}

async function setEmbeddingPolicy(policy) {
  if (policy === 'cloud_allowed') {
    var ok = confirm('Allow cloud Memory Search?\n\nThis can improve recall when local embeddings are unavailable, but memory text and search queries will be sent to the selected cloud embedding provider. You can switch back to Local only at any time.');
    if (!ok) return;
  }
  try {
    var r = await fetch('/api/setup/embeddings/policy', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ policy: policy }),
    });
    var d = await r.json();
    if (d.ok) {
      setupToast('Memory Search: ' + _embedPolicyLabel(d.policy || policy));
      setTimeout(loadEmbeddings, 800);
    } else {
      setupToast(d.message || 'Policy update failed', 'error');
    }
  } catch (e) { setupToast(e.message, 'error'); }
}

async function deleteEmbedding(model, label, count) {
  if (!confirm('Delete ' + count.toLocaleString() + ' embeddings from ' + label + '?\n\nThis frees disk space but cannot be undone.')) return;
  try {
    var r = await fetch('/api/setup/embeddings/delete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: model }),
    });
    var d = await r.json();
    if (d.ok) {
      setupToast('Deleted ' + (d.deleted || 0) + ' embeddings');
      loadEmbeddings();
    } else {
      setupToast(d.error || 'Delete failed', 'error');
    }
  } catch (e) { setupToast(e.message, 'error'); }
}

// ── Provider-card accordion ────────────────────────────────────────
// Collapse-by-default. One provider open at a time. Clicking ★ or the
// enable/disable toggle does not expand/collapse — those have their own
// handlers and we filter them out via closest() check.
//
// State source of truth = the DOM (`aria-expanded` on the header). We
// persist the open card type via savePref so reload restores it.

function _allPcardHeaders() {
  return document.querySelectorAll('#setup-panel [data-pcard-header]');
}

// Inject a brand-mark SVG into each provider card's header. Called from
// SETUP.init() after the static HTML is in place. Idempotent — re-running
// is a no-op.
//
// SVG construction uses createElementNS rather than innerHTML for two
// reasons:
//   (1) An SVG inserted via DOMParser+appendChild loses its SVG namespace
//       inside an HTML document — its <title> element gets rendered as
//       visible body text instead of a tooltip, which is what we briefly
//       shipped before this rewrite.
//   (2) our innerHTML XSS lint flags it as a hazard.
//       Path data here is hardcoded and not user-controlled, but using
//       DOM APIs makes that immediate to a reviewer.
var SVG_NS = 'http://www.w3.org/2000/svg';

// Brand-icon catalogue. Each entry returns { viewBox, paths[], color } —
// `paths` is a list of `d` strings for path elements (one for simple marks,
// multiple for compound marks). Color is the brand tint applied to the
// wrapping span; the <path> elements themselves use fill="currentColor"
// so the wrapper drives them.
var SETUP_BRAND_DATA = {
  anthropic: {
    viewBox: '0 0 248 248',
    color: '#D97757',
    paths: ['M52.4285 162.873L98.7844 136.879L99.5485 134.602L98.7844 133.334H96.4921L88.7237 132.862L62.2346 132.153L39.3113 131.207L17.0249 130.026L11.4214 128.844L6.2 121.873L6.7094 118.447L11.4214 115.257L18.171 115.847L33.0711 116.911L55.485 118.447L71.6586 119.392L95.728 121.873H99.5485L100.058 120.337L98.7844 119.392L97.7656 118.447L74.5877 102.732L49.4995 86.1905L36.3823 76.62L29.3779 71.7757L25.8121 67.2858L24.2839 57.3608L30.6515 50.2716L39.3113 50.8623L41.4763 51.4531L50.2636 58.1879L68.9842 72.7209L93.4357 90.6804L97.0015 93.6343L98.4374 92.6652L98.6571 91.9801L97.0015 89.2625L83.757 65.2772L69.621 40.8192L63.2534 30.6579L61.5978 24.632C60.9565 22.1032 60.579 20.0111 60.579 17.4246L67.8381 7.49965L71.9133 6.19995L81.7193 7.49965L85.7946 11.0443L91.9074 24.9865L101.714 46.8451L116.996 76.62L121.453 85.4816L123.873 93.6343L124.764 96.1155H126.292V94.6976L127.566 77.9197L129.858 57.3608L132.15 30.8942L132.915 23.4505L136.608 14.4708L143.994 9.62643L149.725 12.344L154.437 19.0788L153.8 23.4505L150.998 41.6463L145.522 70.1215L141.957 89.2625H143.994L146.414 86.7813L156.093 74.0206L172.266 53.698L179.398 45.6635L187.803 36.802L193.152 32.5484H203.34L210.726 43.6549L207.415 55.1159L196.972 68.3492L188.312 79.5739L175.896 96.2095L168.191 109.585L168.882 110.689L170.738 110.53L198.755 104.504L213.91 101.787L231.994 98.7149L240.144 102.496L241.036 106.395L237.852 114.311L218.495 119.037L195.826 123.645L162.07 131.592L161.696 131.893L162.137 132.547L177.36 133.925L183.855 134.279H199.774L229.447 136.524L237.215 141.605L241.8 147.867L241.036 152.711L229.065 158.737L213.019 154.956L175.45 145.977L162.587 142.787H160.805V143.85L171.502 154.366L191.242 172.089L215.82 195.011L217.094 200.682L213.91 205.172L210.599 204.699L188.949 188.394L180.544 181.069L161.696 165.118H160.422V166.772L164.752 173.152L187.803 207.771L188.949 218.405L187.294 221.832L181.308 223.959L174.813 222.777L161.187 203.754L147.305 182.486L136.098 163.345L134.745 164.2L128.075 235.42L125.019 239.082L117.887 241.8L111.902 237.31L108.718 229.984L111.902 215.452L115.722 196.547L118.779 181.541L121.58 162.873L123.291 156.636L123.14 156.219L121.773 156.449L107.699 175.752L86.304 204.699L69.3663 222.777L65.291 224.431L58.2867 220.768L58.9235 214.27L62.8713 208.48L86.304 178.705L100.44 160.155L109.551 149.507L109.462 147.967L108.959 147.924L46.6977 188.512L35.6182 189.93L30.7788 185.44L31.4156 178.115L33.7079 175.752L52.4285 162.873Z'],
  },
  openai: {
    viewBox: '0 0 24 24',
    color: '#10A37F',  // OpenAI signature green (chat.openai.com / docs)
    paths: ['M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z'],
  },
  google: {
    viewBox: '0 0 24 24',
    color: '#4285F4',
    paths: ['M12.48 10.92v3.28h7.84c-.24 1.84-.853 3.187-1.787 4.133-1.147 1.147-2.933 2.4-6.053 2.4-4.827 0-8.6-3.893-8.6-8.72s3.773-8.72 8.6-8.72c2.6 0 4.507 1.027 5.907 2.347l2.307-2.307C18.747 1.44 16.133 0 12.48 0 5.867 0 .307 5.387.307 12s5.56 12 12.173 12c3.573 0 6.267-1.173 8.373-3.36 2.16-2.16 2.84-5.213 2.84-7.667 0-.76-.053-1.467-.173-2.053H12.48z'],
  },
  ollama: {
    viewBox: '0 0 24 24',
    color: 'currentColor',  // monochrome llama — inherits heading text colour
    paths: ['M16.361 10.26a.894.894 0 0 0-.558.47l-.072.148.001.207c0 .193.004.217.059.353.076.193.152.312.291.448.24.238.51.3.872.205a.86.86 0 0 0 .517-.436.752.752 0 0 0 .08-.498c-.064-.453-.33-.782-.724-.897a1.06 1.06 0 0 0-.466 0zm-9.203.005c-.305.096-.533.32-.65.639a1.187 1.187 0 0 0-.06.52c.057.309.31.59.598.667.362.095.632.033.872-.205.14-.136.215-.255.291-.448.055-.136.059-.16.059-.353l.001-.207-.072-.148a.894.894 0 0 0-.565-.472 1.02 1.02 0 0 0-.474.007Zm4.184 2c-.131.071-.223.25-.195.383.031.143.157.288.353.407.105.063.112.072.117.136.004.038-.01.146-.029.243-.02.094-.036.194-.036.222.002.074.07.195.143.253.064.052.076.054.255.059.164.005.198.001.264-.03.169-.082.212-.234.15-.525-.052-.243-.042-.28.087-.355.137-.08.281-.219.324-.314a.365.365 0 0 0-.175-.48.394.394 0 0 0-.181-.033c-.126 0-.207.03-.355.124l-.085.053-.053-.032c-.219-.13-.259-.145-.391-.143a.396.396 0 0 0-.193.032zm.39-2.195c-.373.036-.475.05-.654.086-.291.06-.68.195-.951.328-.94.46-1.589 1.226-1.787 2.114-.04.176-.045.234-.045.53 0 .294.005.357.043.524.264 1.16 1.332 2.017 2.714 2.173.3.033 1.596.033 1.896 0 1.11-.125 2.064-.727 2.493-1.571.114-.226.169-.372.22-.602.039-.167.044-.23.044-.523 0-.297-.005-.355-.045-.531-.288-1.29-1.539-2.304-3.072-2.497a6.873 6.873 0 0 0-.855-.031zm.645.937a3.283 3.283 0 0 1 1.44.514c.223.148.537.458.671.662.166.251.26.508.303.82.02.143.01.251-.043.482-.08.345-.332.705-.672.957a3.115 3.115 0 0 1-.689.348c-.382.122-.632.144-1.525.138-.582-.006-.686-.01-.853-.042-.57-.107-1.022-.334-1.35-.68-.264-.28-.385-.535-.45-.946-.03-.192.025-.509.137-.776.136-.326.488-.73.836-.963.403-.269.934-.46 1.422-.512.187-.02.586-.02.773-.002zm-5.503-11a1.653 1.653 0 0 0-.683.298C5.617.74 5.173 1.666 4.985 2.819c-.07.436-.119 1.04-.119 1.503 0 .544.064 1.24.155 1.721.02.107.031.202.023.208a8.12 8.12 0 0 1-.187.152 5.324 5.324 0 0 0-.949 1.02 5.49 5.49 0 0 0-.94 2.339 6.625 6.625 0 0 0-.023 1.357c.091.78.325 1.438.727 2.04l.13.195-.037.064c-.269.452-.498 1.105-.605 1.732-.084.496-.095.629-.095 1.294 0 .67.009.803.088 1.266.095.555.288 1.143.503 1.534.071.128.243.393.264.407.007.003-.014.067-.046.141a7.405 7.405 0 0 0-.548 1.873c-.062.417-.071.552-.071.991 0 .56.031.832.148 1.279L3.42 24h1.478l-.05-.091c-.297-.552-.325-1.575-.068-2.597.117-.472.25-.819.498-1.296l.148-.29v-.177c0-.165-.003-.184-.057-.293a.915.915 0 0 0-.194-.25 1.74 1.74 0 0 1-.385-.543c-.424-.92-.506-2.286-.208-3.451.124-.486.329-.918.544-1.154a.787.787 0 0 0 .223-.531c0-.195-.07-.355-.224-.522a3.136 3.136 0 0 1-.817-1.729c-.14-.96.114-2.005.69-2.834.563-.814 1.353-1.336 2.237-1.475.199-.033.57-.028.776.01.226.04.367.028.512-.041.179-.085.268-.19.374-.431.093-.215.165-.333.36-.576.234-.29.46-.489.822-.729.413-.27.884-.467 1.352-.561.17-.035.25-.04.569-.04.319 0 .398.005.569.04a4.07 4.07 0 0 1 1.914.997c.117.109.398.457.488.602.034.057.095.177.132.267.105.241.195.346.374.43.14.068.286.082.503.045.343-.058.607-.053.943.016 1.144.23 2.14 1.173 2.581 2.437.385 1.108.276 2.267-.296 3.153-.097.15-.193.27-.333.419-.301.322-.301.722-.001 1.053.493.539.801 1.866.708 3.036-.062.772-.26 1.463-.533 1.854a2.096 2.096 0 0 1-.224.258.916.916 0 0 0-.194.25c-.054.109-.057.128-.057.293v.178l.148.29c.248.476.38.823.498 1.295.253 1.008.231 2.01-.059 2.581a.845.845 0 0 0-.044.098c0 .006.329.009.732.009h.73l.02-.074.036-.134c.019-.076.057-.3.088-.516.029-.217.029-1.016 0-1.258-.11-.875-.295-1.57-.597-2.226-.032-.074-.053-.138-.046-.141.008-.005.057-.074.108-.152.376-.569.607-1.284.724-2.228.031-.26.031-1.378 0-1.628-.083-.645-.182-1.082-.348-1.525a6.083 6.083 0 0 0-.329-.7l-.038-.064.131-.194c.402-.604.636-1.262.727-2.04a6.625 6.625 0 0 0-.024-1.358 5.512 5.512 0 0 0-.939-2.339 5.325 5.325 0 0 0-.95-1.02 8.097 8.097 0 0 1-.186-.152.692.692 0 0 1 .023-.208c.208-1.087.201-2.443-.017-3.503-.19-.924-.535-1.658-.98-2.082-.354-.338-.716-.482-1.15-.455-.996.059-1.8 1.205-2.116 3.01a6.805 6.805 0 0 0-.097.726c0 .036-.007.066-.015.066a.96.96 0 0 1-.149-.078A4.857 4.857 0 0 0 12 3.03c-.832 0-1.687.243-2.456.698a.958.958 0 0 1-.148.078c-.008 0-.015-.03-.015-.066a6.71 6.71 0 0 0-.097-.725C8.997 1.392 8.337.319 7.46.048a2.096 2.096 0 0 0-.585-.041Zm.293 1.402c.248.197.523.759.682 1.388.03.113.06.244.069.292.007.047.026.152.041.233.067.365.098.76.102 1.24l.002.475-.12.175-.118.178h-.278c-.324 0-.646.041-.954.124l-.238.06c-.033.007-.038-.003-.057-.144a8.438 8.438 0 0 1 .016-2.323c.124-.788.413-1.501.696-1.711.067-.05.079-.049.157.013zm9.825-.012c.17.126.358.46.498.888.28.854.36 2.028.212 3.145-.019.14-.024.151-.057.144l-.238-.06a3.693 3.693 0 0 0-.954-.124h-.278l-.119-.178-.119-.175.002-.474c.004-.669.066-1.19.214-1.772.157-.623.434-1.185.68-1.382.078-.062.09-.063.159-.012z'],
  },
  deepseek: {
    viewBox: '0 0 24 24',
    color: '#4D6BFE',  // DeepSeek's signature blue
    paths: ['M23.748 4.651c-.254-.124-.364.113-.512.233-.051.04-.094.09-.137.137-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.155-.708-.311-.955-.65-.172-.24-.219-.509-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.094.172.187.129.323-.082.28-.18.553-.266.833-.055.179-.137.218-.328.14a5.5 5.5 0 0 1-1.737-1.179c-.857-.828-1.631-1.743-2.597-2.46a12 12 0 0 0-.689-.47c-.985-.957.13-1.743.387-1.836.27-.098.094-.433-.778-.428-.872.003-1.67.295-2.687.685a3 3 0 0 1-.465.136 9.6 9.6 0 0 0-2.883-.101c-1.885.21-3.39 1.1-4.497 2.622C.082 8.776-.231 10.854.152 13.02c.403 2.284 1.568 4.175 3.36 5.653 1.857 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.132-.284 4.994-1.86.47.234.962.328 1.78.398.629.058 1.235-.031 1.705-.129.735-.155.684-.836.418-.961-2.155-1.004-1.682-.595-2.112-.926 1.095-1.295 2.768-3.598 3.284-6.733.05-.346.115-.834.108-1.114-.004-.171.035-.238.23-.257a4.2 4.2 0 0 0 1.545-.475c1.397-.763 1.96-2.016 2.093-3.517.02-.23-.004-.467-.247-.588M11.58 18.168c-2.088-1.642-3.101-2.183-3.52-2.16-.39.024-.32.472-.234.763.09.288.207.487.371.74.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.168-1.361-.801-2.5-1.86-3.301-3.306-.775-1.393-1.225-2.888-1.299-4.482-.02-.385.094-.522.477-.592a4.7 4.7 0 0 1 1.53-.038c2.131.311 3.946 1.264 5.467 2.774.868.86 1.525 1.887 2.202 2.89.72 1.066 1.494 2.082 2.48 2.915.348.291.626.513.892.677-.802.09-2.14.109-3.055-.615zm1.001-6.44a.306.306 0 0 1 .415-.287.3.3 0 0 1 .113.074.3.3 0 0 1 .086.214c0 .17-.136.307-.308.307a.303.303 0 0 1-.306-.307m3.11 1.596c-.2.081-.4.151-.591.16a1.25 1.25 0 0 1-.798-.254c-.274-.23-.47-.358-.551-.758a1.7 1.7 0 0 1 .015-.588c.07-.327-.007-.537-.238-.727-.188-.156-.426-.199-.689-.199a.6.6 0 0 1-.254-.078.253.253 0 0 1-.114-.358a1 1 0 0 1 .192-.21c.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.392.451.462.576.685.915.176.264.336.536.446.848.066.194-.02.353-.25.45'],
  },
  moonshot: {
    viewBox: '0 0 24 24',
    color: '#8b5cf6',
    paths: ['M20.74 13.92A8.5 8.5 0 0 1 10.08 3.26 8.75 8.75 0 1 0 20.74 13.92Z'],
  },
};

// Display-cased labels for the SVG <title> / aria-label. Falls back to a
// naive capitalize-first if a key isn't here, but every entry in
// SETUP_BRAND_DATA should have one — multi-word brand names like DeepSeek
// don't survive the simple title-case otherwise (it'd render "Deepseek").
var SETUP_BRAND_TITLES = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google',
  ollama: 'Ollama',
  deepseek: 'DeepSeek',
  moonshot: 'Moonshot / Kimi',
  mlx: 'MLX',
};

function _buildBrandSvg(key, sizePx) {
  var data = SETUP_BRAND_DATA[key];
  if (!data) return null;
  var label = SETUP_BRAND_TITLES[key] || (key.charAt(0).toUpperCase() + key.slice(1));
  var svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'brand-icon brand-icon-' + key);
  svg.setAttribute('width', String(sizePx));
  svg.setAttribute('height', String(sizePx));
  svg.setAttribute('viewBox', data.viewBox);
  svg.setAttribute('aria-label', label);
  svg.setAttribute('role', 'img');
  var title = document.createElementNS(SVG_NS, 'title');
  title.textContent = label;
  svg.appendChild(title);
  data.paths.forEach(function(d) {
    var p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('fill', 'currentColor');
    p.setAttribute('d', d);
    svg.appendChild(p);
  });
  return svg;
}

function populateBrandIconsForPcards() {
  // Each pcard header looks like:
  //   <div data-pcard-header="anthropic" ...>
  //     <div ...>
  //       <span class="pcard-chevron">▶</span>
  //       <span class="status-dot" data-provider-dot="anthropic"></span>
  //       <h2>Anthropic</h2>
  //       ...
  // We insert the brand-icon AFTER the status-dot and BEFORE the <h2> so
  // the visual order becomes:  ▶ ●(status) 🟠(brand) Anthropic
  _allPcardHeaders().forEach(function(hdr) {
    if (hdr.querySelector('.brand-icon')) return; // idempotent
    var key = hdr.getAttribute('data-pcard-header');
    if (!key) return;
    var svg = _buildBrandSvg(key, 16);
    if (!svg) return;
    var statusDot = hdr.querySelector('[data-provider-dot]');
    if (!statusDot || !statusDot.parentNode) return;
    var wrap = document.createElement('span');
    wrap.style.display = 'inline-flex';
    wrap.style.alignItems = 'center';
    wrap.style.flexShrink = '0';
    var brandColor = SETUP_BRAND_DATA[key].color;
    if (brandColor !== 'currentColor') wrap.style.color = brandColor;
    wrap.appendChild(svg);
    statusDot.parentNode.insertBefore(wrap, statusDot.nextSibling);
  });
}

function collapsePcardAll() {
  _allPcardHeaders().forEach(function(hdr) {
    var type = hdr.getAttribute('data-pcard-header');
    var body = document.getElementById('pcard-body-' + type);
    hdr.setAttribute('aria-expanded', 'false');
    if (body) body.style.display = 'none';
  });
}

function expandPcard(type) {
  if (!type) return;
  collapsePcardAll();
  var hdr = document.querySelector('#setup-panel [data-pcard-header="' + CSS.escape(type) + '"]');
  var body = document.getElementById('pcard-body-' + type);
  if (!hdr || !body) return;
  hdr.setAttribute('aria-expanded', 'true');
  body.style.display = '';
  _selectedProvider = type; // keep legacy global in sync
}

function togglePcard(type) {
  var hdr = document.querySelector('#setup-panel [data-pcard-header="' + CSS.escape(type) + '"]');
  if (!hdr) return;
  var isOpen = hdr.getAttribute('aria-expanded') === 'true';
  if (isOpen) {
    collapsePcardAll();
    savePref('setup_expanded_provider', '');
  } else {
    expandPcard(type);
    savePref('setup_expanded_provider', type);
  }
}

// Walk up from a click target — return true when the click should NOT toggle
// the accordion (i.e. user clicked the star, the toggle switch, or anything
// inside the body).
function _clickShouldSkipToggle(target) {
  if (!target || target.nodeType !== 1) return false;
  if (target.closest('.pcard-toggle')) return true;
  if (target.closest('.pcard-body')) return true;
  return false;
}

function initPcardAccordion() {
  if (_pcardAccordionBound) return;
  _pcardAccordionBound = true;

  _allPcardHeaders().forEach(function(hdr) {
    hdr.addEventListener('click', function(e) {
      if (_clickShouldSkipToggle(e.target)) return;
      var type = hdr.getAttribute('data-pcard-header');
      togglePcard(type);
    });
    hdr.addEventListener('keydown', function(e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (e.target !== hdr) return; // only when header itself is focused
      e.preventDefault();
      var type = hdr.getAttribute('data-pcard-header');
      togglePcard(type);
    });
  });

  // The collapsed card itself is also an affordance: users naturally click
  // the broad card surface, not just the text row. Keep body/control clicks
  // isolated, and let the header own collapse/open toggling.
  document.querySelectorAll('#setup-panel .pcard').forEach(function(card) {
    card.addEventListener('click', function(e) {
      if (_clickShouldSkipToggle(e.target)) return;
      if (e.target && e.target.closest && e.target.closest('[data-pcard-header]')) return;
      var hdr = card.querySelector('[data-pcard-header]');
      if (!hdr || hdr.getAttribute('aria-expanded') === 'true') return;
      togglePcard(hdr.getAttribute('data-pcard-header'));
    });
  });

  // Esc collapses, but only when focus isn't in an editable field — that's
  // the user's "I'm done with this card" gesture, not "I want to clear my
  // input". Wired on document so it works even when nothing inside the card
  // is focused.
  document.addEventListener('keydown', function(e) {
    if (e.key !== 'Escape') return;
    var ae = document.activeElement;
    if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT' || ae.isContentEditable)) return;
    var anyOpen = document.querySelector('#setup-panel [data-pcard-header][aria-expanded="true"]');
    if (anyOpen) {
      collapsePcardAll();
      savePref('setup_expanded_provider', '');
    }
  });
}

// Decide which card to open after the page settles. Saved pref wins; fall
// back to /api/setup/providers.default_provider; fall back to none.
// savePref() in index.html stores values under the `ui_` prefix so we read
// the same prefix here.
async function restoreExpandedPcard() {
  try {
    var saved = '';
    try {
      var token = (typeof window.state !== 'undefined' && window.state.token) ? window.state.token : '';
      var sr = await fetch('/api/settings?prefix=ui_setup_expanded_provider&token=' + encodeURIComponent(token));
      var sd = await sr.json();
      saved = (sd && sd.ui_setup_expanded_provider) || '';
    } catch (_) { /* fall through */ }
    if (saved && document.querySelector('#setup-panel [data-pcard-header="' + CSS.escape(saved) + '"]')) {
      expandPcard(saved);
      return;
    }
    var r = await fetch('/api/setup/providers');
    var d = await r.json();
    var defaultType = d && d.default_provider;
    if (defaultType && document.querySelector('#setup-panel [data-pcard-header="' + CSS.escape(defaultType) + '"]')) {
      expandPcard(defaultType);
    }
  } catch (_) { /* leave all collapsed */ }
}

function _storageField(id) {
  var el = document.getElementById(id);
  return el ? String(el.value || '').trim() : '';
}

function _setStorageStatus(message, kind) {
  var status = document.getElementById('setup-storage-status');
  if (!status) return;
  status.textContent = message || '';
  status.className = 'setup-storage-status' + (kind ? ' ' + kind : '');
}

function _storagePayload() {
  var move = document.getElementById('setup-storage-move-backups');
  return {
    services: {
      ctm: {
        data_dir: _storageField('setup-storage-ctm-data-dir'),
        backup_dir: _storageField('setup-storage-ctm-backup-dir'),
        move_backups: !move || move.checked,
      },
      memda: {
        data_dir: _storageField('setup-storage-memda-data-dir'),
        backup_dir: _storageField('setup-storage-memda-backup-dir'),
        move_backups: !move || move.checked,
      },
    },
  };
}

function _renderStoragePlan(plan) {
  var box = document.getElementById('setup-storage-plan');
  var applyBtn = document.getElementById('setup-storage-apply-btn');
  if (!box) return;
  if (!plan) {
    box.style.display = 'none';
    box.textContent = '';
    if (applyBtn) applyBtn.disabled = true;
    return;
  }
  var changes = [];
  ['ctm', 'memda'].forEach(function(name) {
    var svc = plan.services && plan.services[name];
    if (!svc) return;
    if (svc.data_dir_changed) changes.push(svc.label + ' live DB: ' + svc.current_data_dir + ' -> ' + svc.target_data_dir);
    if (svc.backup_dir_changed) changes.push(svc.label + ' backups: ' + svc.current_backup_dir + ' -> ' + svc.target_backup_dir);
  });
  var warnings = Array.isArray(plan.warnings) ? plan.warnings : [];
  box.style.display = 'block';
  box.innerHTML = ''
    + '<h3>' + (changes.length ? 'Migration Preview' : 'No storage changes detected') + '</h3>'
    + (changes.length ? '<ul>' + changes.map(function(line) { return '<li>' + _escHtml(line) + '</li>'; }).join('') + '</ul>' : '<div class="setup-backup-folder-status">The configured live and backup paths already match the requested values.</div>')
    + (warnings.length ? '<div class="setup-backup-folder-status">Warnings</div><ul>' + warnings.map(function(w) { return '<li>' + _escHtml(w.message || String(w)) + '</li>'; }).join('') + '</ul>' : '')
    + (plan.steps && plan.steps.length ? '<div class="setup-backup-folder-status">Steps: ' + _escHtml(plan.steps.join(' -> ')) + '</div>' : '');
  if (applyBtn) applyBtn.disabled = changes.length === 0;
}

async function saveBackupDir() {
  var status = document.getElementById('setup-storage-status');
  if (status) status.textContent = 'Saving backup folders...';
  try {
    var move = document.getElementById('setup-storage-move-backups');
    var r = await fetch('/api/storage/backup-dirs', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ctm_backup_dir: _storageField('setup-storage-ctm-backup-dir'),
        memda_backup_dir: _storageField('setup-storage-memda-backup-dir'),
        move_existing: !move || move.checked,
      }),
    });
    var d = await r.json().catch(function() { return {}; });
    if (!r.ok || d.error || d.ok === false) {
      var details = d.errors && d.errors.length ? ': ' + d.errors.map(function(e) { return e.service + ' ' + e.error; }).join('; ') : '';
      throw new Error((d.error || 'Failed to save backup folders') + details);
    }
    _setStorageStatus('Backup folders saved. Existing backup snapshots were ' + (!move || move.checked ? 'moved when needed.' : 'left in place.'), 'ok');
    _renderStoragePlan(null);
    setupToast('Backup folders saved');
    if (typeof window.loadBackupsData === 'function') window.loadBackupsData();
  } catch (e) {
    _setStorageStatus(e.message || String(e), 'error');
  }
}

async function resetBackupDir() {
  ['setup-storage-ctm-backup-dir', 'setup-storage-memda-backup-dir'].forEach(function(id) {
    var input = document.getElementById(id);
    if (input) input.value = '';
  });
  return saveBackupDir();
}

async function previewStorageMigration() {
  _setStorageStatus('Building storage migration preview...');
  try {
    var r = await fetch('/api/storage/migration/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(_storagePayload()),
    });
    var d = await r.json().catch(function() { return {}; });
    if (!r.ok || d.error) throw new Error(d.error || 'Failed to preview storage migration');
    _renderStoragePlan(d.plan);
    _setStorageStatus(d.plan && d.plan.requires_restart
      ? 'Live database changes require a supervised maintenance window.'
      : 'Backup-only changes can be applied without restarting services.', 'ok');
  } catch (e) {
    _renderStoragePlan(null);
    _setStorageStatus(e.message || String(e), 'error');
  }
}

async function applyStorageMigration() {
  if (!window.confirm('Apply the storage change now? CTM will stop services, copy and verify the database files, update configuration, then restart CTM and Memda.')) return;
  _setStorageStatus('Starting supervised storage migration...');
  try {
    var payload = _storagePayload();
    payload.confirm = true;
    var r = await fetch('/api/storage/migration/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    var d = await r.json().catch(function() { return {}; });
    if (!r.ok || d.error || d.ok === false) throw new Error(d.error || 'Failed to start storage migration');
    _renderStoragePlan(d.plan);
    _setStorageStatus(d.migration
      ? 'Migration started. CTM may briefly disconnect while the supervisor restarts services.'
      : 'Storage changes applied.', 'ok');
    if (typeof window.loadBackupsData === 'function') window.loadBackupsData();
  } catch (e) {
    _setStorageStatus(e.message || String(e), 'error');
  }
}

async function loadConversationMigrationStatus() {
  var target = document.getElementById('setup-conversation-migration-status');
  if (!target) return;
  try {
    var response = await fetch('/api/storage/conversation-migration/status', { cache: 'no-store' });
    var body = await response.json().catch(function() { return {}; });
    if (!response.ok || !body.data) throw new Error('status unavailable');
    var data = body.data;
    var reclaimed = Object.keys(data.databases || {}).reduce(function(total, key) {
      return total + Number(data.databases[key].reclaimedBytes || 0);
    }, 0);
    var details = data.state === 'complete'
      ? 'complete · reclaimed ' + formatBytes(reclaimed)
      : data.state + ' · ' + data.phase;
    if (data.errorCode) details += ' · ' + data.errorCode;
    target.textContent = 'Conversation cleanup status: ' + details;
    target.className = 'setup-storage-status ' + (data.state === 'failed' ? 'error' : (data.state === 'complete' ? 'ok' : ''));
    if (data.active) setTimeout(loadConversationMigrationStatus, 2000);
  } catch (_) {
    target.textContent = 'Conversation cleanup status: unavailable';
    target.className = 'setup-storage-status error';
  }
}

// ── Public API ──────────────────────────────────────────────────────
SETUP.init = function() {
  var visit = {};
  _setupInitVisit = visit;
  loadConversationMigrationStatus();
  _setSetupActiveTab(_initialSetupTab());
  initSetupTabs();
  initProviderPicker();
  // Reflect the saved Dev Tunnels sign-in account choice before network data loads.
  _renderMicrosoftLoginProvider();
  initProviderModelPreferenceTracking();
  initPcardAccordion();
  initConnectedServicesLifecycle();
  initDeviceScopeControls();
  initDeviceScopeLifecycle();
  initDeviceLabelLifecycle();
  initSetupTempMemoryCapture();
  // Inject the brand-mark SVG for each provider card (anthropic / openai /
  // google / ollama / mlx). The card headers carry data-pcard-header="<key>";
  // we read that and populate a brand-icon slot just before the status-dot
  // so the card reads "🅰 Anthropic" / "🅾 OpenAI" / "🆗 Google" at a glance
  // instead of relying on the colour of the status-dot alone for branding.
  // Defined in index.html (window.brandIconSvg) — falls back to an empty
  // string if that helper hasn't been loaded yet for any reason.
  populateBrandIconsForPcards();
  var deviceLabelPromise = loadDeviceLabelSetting();
  var deviceScopePromise = loadDeviceScopeSetting();
  var statusPromise = loadStatus();
  // Load card states first (sets toggles + auth radios), THEN decide which
  // single card to expand. restoreExpandedPcard reads /api/settings + falls
  // back to /api/setup/providers.default_provider.
  var providerPromise = loadProviderCardStates().then(restoreExpandedPcard);
  var connectedPromise = loadConnectedServices();
  var mcpPromise = loadMcpIntegrations();
  var embeddingsPromise = loadEmbeddings();
  var hooksPromise = loadStatusHooks();
  var networkPromise = loadNetworkSettings();
  loadConnectionHealth();
  loadPhoneAccessHealth();
  _scheduleConnectionHealthPoll();
  _schedulePhoneAccessHealthPoll();
  var devicesPromise = loadDevices();
  var pairingRequestsPromise = loadPairingRequests();
  var healthPromise = loadHealthDashboard();
  _scheduleHealthPoll();
  var golivePromise = loadGolivePlan();
  _restoreSetupTempStateSoon();
  Promise.allSettled([
    statusPromise,
    providerPromise,
    connectedPromise,
    mcpPromise,
    embeddingsPromise,
    hooksPromise,
    deviceLabelPromise,
    deviceScopePromise,
    networkPromise,
    devicesPromise,
    pairingRequestsPromise,
    healthPromise,
    golivePromise,
  ]).then(function() {
    if (visit !== _setupInitVisit) return;
    if (_setupTempMemory && _setupTempMemory.pendingRestore) restoreSetupTempState({ final: true });
  });
  // The go-live card owns its own polling — load and poll on open, stop
  // the poll and countdown on close (the old toggleGoliveCard behaviour).
  var goliveCard = document.getElementById('setup-golive-card');
  if (goliveCard && !_goliveToggleBound) {
    _goliveToggleBound = true;
    goliveCard.addEventListener('toggle', function() {
      if (goliveCard.open) {
        loadGolivePlan();
      } else {
        clearTimeout(_golivePollTimer);
        _golivePollTimer = null;
        _goliveStopCountdownTicker();
      }
    });
  }
  // Honour #setup&tab=access&card=<key> after the initial tab is applied.
  _openAccessCardFromLocation();
};

function renderTranscriptRetention(check) {
  var dot = document.getElementById('setup-transcript-retention-dot');
  var value = document.getElementById('setup-transcript-retention-value');
  var counts = document.getElementById('setup-transcript-retention-counts');
  if (!dot || !value || !counts || !check) return;
  var level = check.state === 'ok' ? 'ok' : (check.state === 'error' ? 'error' : 'warn');
  dot.className = 'status-dot ' + level;
  var r = check.retention || {};
  value.textContent = check.state === 'error' ? check.detail
    : 'cleanupPeriodDays ' + r.days + ' (' + r.source + (r.file ? ': ' + r.file : '') + ')';
  var c = check.counts || {};
  counts.textContent = 'archived ' + (c.archived || 0) + ' / cold ' + (c.cold || 0) + ' / trashed ' + (c.trashed || 0);
}

async function loadStatusHooks() {
  try {
    var token = (typeof window.state !== 'undefined' && window.state.token) ? window.state.token : '';
    var r = await fetch('/api/hooks/status?token=' + encodeURIComponent(token));
    if (!r.ok) return;
    var data = await r.json();
    var cfg = (data && data.global) || {};
    var $en = document.getElementById('setup-hooks-enabled');
    var $idle = document.getElementById('setup-hooks-on-idle');
    var $busy = document.getElementById('setup-hooks-on-busy');
    var $wait = document.getElementById('setup-hooks-on-waiting');
    var $to = document.getElementById('setup-hooks-timeout');
    if ($en) $en.checked = cfg.enabled !== false;
    if ($idle) $idle.value = cfg.onIdle || '';
    if ($busy) $busy.value = cfg.onBusy || '';
    if ($wait) $wait.value = cfg.onWaitingInput || '';
    if ($to) $to.value = cfg.timeoutMs || 10000;
  } catch (e) { /* non-fatal */ }
}

async function saveStatusHooks() {
  var result = document.getElementById('setup-hooks-save-result');
  if (result) { result.textContent = 'Saving…'; result.style.color = 'var(--fg-dim)'; }
  try {
    var token = (typeof window.state !== 'undefined' && window.state.token) ? window.state.token : '';
    var body = {
      enabled: (document.getElementById('setup-hooks-enabled') || {}).checked !== false,
      onIdle: (document.getElementById('setup-hooks-on-idle') || {}).value || '',
      onBusy: (document.getElementById('setup-hooks-on-busy') || {}).value || '',
      onWaitingInput: (document.getElementById('setup-hooks-on-waiting') || {}).value || '',
      timeoutMs: Number((document.getElementById('setup-hooks-timeout') || {}).value) || 10000,
    };
    var r = await fetch('/api/hooks/status?token=' + encodeURIComponent(token), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    var data = await r.json();
    if (!r.ok) throw new Error(data.error || 'save failed');
    if (result) { result.textContent = 'Saved.'; result.style.color = 'var(--green)'; }
    setTimeout(function() { if (result) result.textContent = ''; }, 3000);
  } catch (e) {
    if (result) { result.textContent = e.message; result.style.color = 'var(--red)'; }
  }
}

// ── Provider card state restore ──────────────────────────────────
// Pulls /api/setup/providers and reflects toggle / star / auth_method / model
// onto the new pcard UI. Runs after loadStatus so that loadStatus can no-op
// the old single-picker globals safely.

async function loadProviderCardStates() {
  try {
    // Contributed auth rows first: the radio restore below matches data-auth-radio.
    _pluginAuthApiData = await _pluginAuthApi();
    _renderPluginAuthRows(_pluginAuthApiData);
    var r = await fetch('/api/setup/providers');
    var d = await r.json();
    var providers = Array.isArray(d.providers) ? d.providers : [];
    for (var i = 0; i < providers.length; i++) {
      var p = providers[i];
      var toggle = document.querySelector('#setup-panel input[data-toggle="' + CSS.escape(p.type) + '"]');
      if (toggle) toggle.checked = !!p.enabled;
      // Bodies are collapsed by default; the post-load expansion logic in
      // SETUP.init decides which one to open (saved pref → default → none).
      // Don't force display based on `enabled` — that re-clutters the page.
      // Active auth method
      var method = p.auth_method || 'api_key';
      var radio = document.querySelector('#setup-panel input[data-auth-radio="' + CSS.escape(p.type + ':' + method) + '"]');
      if (radio) {
        radio.checked = true;
        _renderActiveAuthMethod(p.type, method);
        if (p.type === 'anthropic' && method === 'oauth_proxy') {
          loadOauthProxyStatus();
        }
      }
      // Pre-fill model dropdown if backend has a per-provider model
      if (p.model) _applyProviderModelSelection(p.type, p.model);
      else _rememberProviderModel(p.type, '');
    }
  } catch (_) {
    // Backend not available — cards stay in their initial empty state
  }
}

// ── Provider Health Dashboard ───────────────────────────────────
// Polls /api/setup/providers every 30s and renders one row per provider.
// Per-provider "Test" hits /api/setup/test-provider; "Test All" parallel-fans-out.
// Hidden when AI Provider tab isn't visible (saves polling cycles when user is
// elsewhere in the app).

var _healthPollTimer = null;
var _healthRunningTests = new Set();
// Live connection-health (Access page): poll /api/setup/connection-health, drive badges +
// Reconnect banner + transition notifications + auto-recovery.
var _connectionHealthTimer = null;
var _healthByMethod = {};
var _lastConnectionHealth = null;

function _healthDotColor(p) {
  if (!p.enabled) return 'var(--fg-dim)';
  if (p.status === 'ok') return 'var(--green)';
  if (p.status === 'error') return 'var(--red)';
  if (!p.has_key && p.type !== 'ollama') return 'var(--fg-dim)';
  return 'var(--yellow)';
}

function _escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function _healthRowText(p) {
  var parts = [];
  parts.push('<span style="font-weight:500;min-width:90px;display:inline-block;">' + _escHtml(p.name || p.type) + '</span>');
  if (!p.enabled) {
    parts.push('<span style="color:var(--fg-dim);">disabled</span>');
  } else if (!p.has_key && p.type !== 'ollama') {
    // Be specific about WHAT'S missing — "not configured" misleads users
    // who already starred this provider as default ("but it shows DEFAULT
    // below, why does Health say it's not set up?"). The DEFAULT badge
    // means "user-preferred default provider"; Health's signal here means
    // "no credentials provisioned yet." Spelling that out + nudging the
    // user toward the action ("+ Add" → scroll + expand below) closes
    // the loop.
    parts.push('<span style="color:var(--fg-dim);">no API key yet</span>');
  } else if (p.model) {
    parts.push('<span style="color:var(--fg-dim);font-family:ui-monospace,monospace;">' + _escHtml(p.model) + '</span>');
  } else {
    parts.push('<span style="color:var(--fg-dim);">no default model</span>');
  }
  if (p.last_tested && p.last_latency_ms) {
    parts.push('<span style="color:var(--fg-dim);">' + Number(p.last_latency_ms) + 'ms</span>');
  }
  if (p.last_tested) {
    parts.push('<span style="color:var(--fg-dim);">' + _escHtml(_timeAgo(p.last_tested) || '') + '</span>');
  }
  if (p.last_error) {
    parts.push('<span style="color:var(--red);font-size:11px;">' + _escHtml(String(p.last_error).slice(0, 80)) + '</span>');
  }
  return parts.join(' <span style="color:var(--fg-dim);">·</span> ');
}

async function loadHealthDashboard() {
  var rows = document.getElementById('setup-health-rows');
  if (!rows) return;
  try {
    var r = await fetch('/api/setup/providers');
    var d = await r.json();
    var providers = Array.isArray(d.providers) ? d.providers : [];
    if (providers.length === 0) {
      var empty = '<div style="color:var(--fg-dim);padding:6px 0;font-size:12px;">No providers configured yet. Pick one below to get started.</div>';
      rows.innerHTML = window.DOMPurify ? DOMPurify.sanitize(empty) : empty;
      return;
    }
    var html = '';
    for (var i = 0; i < providers.length; i++) {
      var p = providers[i];
      var dotColor = _healthDotColor(p);
      var testing = _healthRunningTests.has(p.type);
      var safeType = _escHtml(p.type);
      var actionBtn;
      if (!p.has_key && p.type !== 'ollama') {
        actionBtn = '<a href="javascript:void(0)" data-scroll-to="' + safeType + '" style="color:var(--accent);font-size:12px;text-decoration:none;cursor:pointer;">+ Add</a>';
      } else {
        actionBtn = '<button class="setup-btn setup-btn-secondary" data-test-type="' + safeType + '" style="padding:3px 8px;font-size:11px;" ' + (testing ? 'disabled' : '') + '>' + (testing ? 'Testing…' : 'Test') + '</button>';
      }
      var lastBorder = (i === providers.length - 1) ? 'border-bottom:none;' : 'border-bottom:1px solid var(--border);';
      html += '<div style="display:flex;align-items:center;gap:10px;padding:6px 0;' + lastBorder + '">'
        + '<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:' + dotColor + ';flex-shrink:0;" aria-hidden="true"></span>'
        + '<span style="flex:1;display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' + _healthRowText(p) + '</span>'
        + actionBtn
        + '</div>';
    }
    // DOMPurify allows our inline-style markup; data-* attrs survive sanitization.
    rows.innerHTML = window.DOMPurify ? DOMPurify.sanitize(html, { ADD_ATTR: ['data-test-type', 'data-scroll-to'] }) : html;
    // Wire up click handlers (event delegation avoids inline onclick HTML injection vector).
    rows.querySelectorAll('[data-test-type]').forEach(function(b) {
      b.addEventListener('click', function() { testOneProvider(b.getAttribute('data-test-type')); });
    });
    rows.querySelectorAll('[data-scroll-to]').forEach(function(a) {
      a.addEventListener('click', function() { _scrollToProviderCard(a.getAttribute('data-scroll-to')); });
    });
  } catch (e) {
    var err = '<div style="color:var(--red);padding:6px 0;font-size:12px;">Failed to load health: ' + _escHtml(e.message) + '</div>';
    rows.innerHTML = window.DOMPurify ? DOMPurify.sanitize(err) : err;
  }
}

function _scheduleHealthPoll() {
  clearTimeout(_healthPollTimer);
  _healthPollTimer = setTimeout(function() {
    var section = document.getElementById('setup-section-provider');
    var visible = section && section.offsetParent !== null;
    if (visible) loadHealthDashboard();
    _scheduleHealthPoll();
  }, 30000);
}

async function testOneProvider(type) {
  if (_healthRunningTests.has(type)) return;
  _healthRunningTests.add(type);
  loadHealthDashboard();
  try {
    var body = { type: type };
    var authRadio = document.querySelector('#setup-panel input[name="auth-' + CSS.escape(type) + '"]:checked');
    if (authRadio && authRadio.value) body.auth_method = authRadio.value;
    var modelEl = document.getElementById(_selectIdFor(type));
    if (modelEl && modelEl.value) body.model = modelEl.value;
    var r = await fetch('/api/setup/test-provider', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    var d = await r.json();
    if (d.ok) setupToast(type + ': ' + (d.model ? 'OK — ' + d.model : 'OK'));
    else setupToast(type + ': ' + (d.error || 'failed'), 'error');
  } catch (e) {
    setupToast(type + ': ' + e.message, 'error');
  } finally {
    _healthRunningTests.delete(type);
    if (type === 'anthropic') loadOauthProxyStatus();
    loadHealthDashboard();
  }
}

async function testAllProviders() {
  var btn = document.getElementById('setup-health-test-all');
  if (btn) { btn.disabled = true; btn.textContent = 'Testing…'; }
  try {
    var r = await fetch('/api/setup/providers');
    var d = await r.json();
    var enabled = (d.providers || []).filter(function(p) { return p.enabled && (p.has_key || p.type === 'ollama'); });
    await Promise.all(enabled.map(function(p) { return testOneProvider(p.type); }));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Test All'; }
  }
}

// Live status for the Anthropic OAuth Proxy auth-method row.
// Polls /api/setup/oauth-proxy/status. Shows: running pill on the row hint,
// detailed token-source line in the body. Cheap (only when this method is
// the active selection) — intentionally not on a 30s timer.
async function loadOauthProxyStatus() {
  var hint = document.querySelector('#setup-panel [data-oauth-proxy-status]');
  var body = document.querySelector('#setup-panel [data-proxy-status]');
  try {
    var r = await fetch('/api/setup/oauth-proxy/status');
    var d = await r.json();
    var running = !!d.running;
    var oauthOk = !!(d.health && d.health.oauth_token_present);
    if (hint) {
      hint.style.color = running ? 'var(--green)' : 'var(--fg-dim)';
      hint.textContent = running
        ? '● running on :' + (d.port || 3458)
        : '○ not started';
    }
    if (body) {
      if (!running) {
        body.style.color = 'var(--fg-dim)';
        body.innerHTML = window.DOMPurify
          ? DOMPurify.sanitize('<span>Proxy not running. Selecting this radio starts it automatically.</span>')
          : 'Proxy not running.';
      } else if (oauthOk) {
        var src = (d.health && d.health.oauth_source) || 'env';
        body.style.color = 'var(--green)';
        body.innerHTML = window.DOMPurify
          ? DOMPurify.sanitize('<span>● Proxy running on :' + (d.port || 3458) + ' · token source: <code style="font-size:11px;background:var(--bg);padding:1px 4px;border-radius:3px;">' + _escHtml(src) + '</code></span>')
          : 'Proxy running.';
      } else {
        body.style.color = 'var(--yellow, #fab005)';
        body.innerHTML = window.DOMPurify
          ? DOMPurify.sanitize('<span>⚠ Proxy running but OAuth token not found. Run <code style="font-size:11px;background:var(--bg);padding:1px 4px;border-radius:3px;">claude auth login</code> in your terminal.</span>')
          : 'Proxy running but no OAuth token.';
      }
    }
  } catch (e) {
    if (hint) { hint.style.color = 'var(--red)'; hint.textContent = '✕ status unavailable'; }
    if (body) { body.style.color = 'var(--red)'; body.textContent = '✕ ' + e.message; }
  }
}

function _scrollToProviderCard(type) {
  // [DO-NOT-REVERT] Container is `#setup-section-provider` — the previous
  // `#setup-provider-picker` selector was a stale ID that doesn't exist
  // anywhere in the rendered DOM, so every "+ Add" link in the Provider
  // Health dashboard silently no-op'd: querySelector returned null, the
  // early `return` below fired, and the user pressed Add forever with no
  // visible response (filed as "press Add for DeepSeek doesn't work" /
  // also affects Anthropic / OpenAI / Google / Ollama).
  var card = document.querySelector('#setup-section-provider [data-type="' + CSS.escape(type) + '"]');
  if (!card) return;
  card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  card.style.transition = 'box-shadow 0.3s';
  card.style.boxShadow = '0 0 0 3px rgba(88,166,255,0.4)';
  setTimeout(function() { card.style.boxShadow = ''; }, 1200);
  // Provider cards collapse by default (initPcardAccordion). When the user
  // clicks "+ Add" to enter credentials, expand the body so the API-key
  // input is immediately reachable — without this, scroll lands on a
  // collapsed header and the user has to click again to expand.
  var hdr = card.querySelector('[data-pcard-header]');
  if (hdr && hdr.getAttribute('aria-expanded') !== 'true' && typeof expandPcard === 'function') {
    expandPcard(type);
  }
  // Focus the primary credential input (api_key by default) so the user
  // can start typing immediately. Wait one frame for the body to become
  // visible after expandPcard.
  requestAnimationFrame(function() {
    var input = card.querySelector('input[type="password"], input[type="text"][placeholder*="sk-"], input[type="text"][placeholder*="key"]');
    if (input) try { input.focus(); } catch (e) {}
  });
}

SETUP.cleanup = function() {
  _setupInitVisit = null;
  if (_deviceLabelUserTouched) _persistDeviceLabel(_deviceLabelValue(), { immediate: true }).catch(function() {});
  captureSetupTempState({ pendingRestore: true });
  clearTimeout(_setupMemoryCaptureTimer);
  _setupMemoryCaptureTimer = null;
  clearTimeout(_embedRefreshTimer);
  _embedRefreshTimer = null;
  clearTimeout(_connectedServicesRefreshTimer);
  _connectedServicesRefreshTimer = null;
  clearTimeout(_healthPollTimer);
  _healthPollTimer = null;
  clearTimeout(_pairingRequestsPollTimer);
  _pairingRequestsPollTimer = null;
  clearTimeout(_phoneHealthTimer);
  _phoneHealthTimer = null;
};

// Expose functions called from onclick attributes in HTML
SETUP.saveConfig = saveConfig;
SETUP.detectKey = detectKey;
SETUP.testAllProviders = testAllProviders;
SETUP.testOneProvider = testOneProvider;
SETUP._scrollToProviderCard = _scrollToProviderCard;
SETUP.loadHealthDashboard = loadHealthDashboard;
SETUP.loadOauthProxyStatus = loadOauthProxyStatus;
SETUP.connectSlack = connectSlack;
SETUP.addGoogleAccount = addGoogleAccount;
SETUP.saveGoogleProfileSource = saveGoogleProfileSource;
SETUP.saveGoogleOAuthClient = saveGoogleOAuthClient;
SETUP.removeGoogleAccount = removeGoogleAccount;
SETUP.setDefaultGoogleAccount = setDefaultGoogleAccount;
SETUP.reauthGoogleAccount = reauthGoogleAccount;
SETUP.testMcpConnection = testMcpConnection;
SETUP.fixMcpConfigs = fixMcpConfigs;
SETUP.saveDataDirs = saveDataDirs;
SETUP.saveBackupDir = saveBackupDir;
SETUP.resetBackupDir = resetBackupDir;
SETUP.previewStorageMigration = previewStorageMigration;
SETUP.applyStorageMigration = applyStorageMigration;
SETUP.loadConversationMigrationStatus = loadConversationMigrationStatus;
SETUP.showTab = _setSetupActiveTab;
SETUP.loadNetworkSettings = loadNetworkSettings;
SETUP.saveNetworkSettings = saveNetworkSettings;
SETUP.selectPhoneAccessMethod = selectPhoneAccessMethod;
SETUP.triggerReconnect = triggerReconnect;
SETUP.loadConnectionHealth = loadConnectionHealth;
SETUP.loadPhoneAccessHealth = loadPhoneAccessHealth;
SETUP.setupMicrosoftTunnel = setupMicrosoftTunnel;
SETUP.startMicrosoftTunnel = startMicrosoftTunnel;
SETUP.stopMicrosoftTunnel = stopMicrosoftTunnel;
SETUP.setMicrosoftTunnelAccessMode = setMicrosoftTunnelAccessMode;
SETUP.startMicrosoftTunnelLogin = startMicrosoftTunnelLogin;
SETUP.switchMicrosoftTunnelLogin = switchMicrosoftTunnelLogin;
SETUP.setMicrosoftLoginProvider = setMicrosoftLoginProvider;
SETUP.tryOtherMicrosoftLoginProvider = tryOtherMicrosoftLoginProvider;
SETUP.toggleMicrosoftKeepAwake = toggleMicrosoftKeepAwake;
SETUP.recoverMicrosoftTunnel = recoverMicrosoftTunnel;
SETUP.resetMicrosoftTunnelPrivateAccess = resetMicrosoftTunnelPrivateAccess;
SETUP.probeMicrosoftTunnel = probeMicrosoftTunnel;
SETUP.copyMicrosoftLoginCode = copyMicrosoftLoginCode;
SETUP.checkMicrosoftTunnelLogin = checkMicrosoftTunnelLogin;
SETUP.regenerateMicrosoftLoginCode = regenerateMicrosoftLoginCode;
SETUP.loadMicrosoftOwnerAccess = loadMicrosoftOwnerAccess;
SETUP.startMicrosoftOwnerEnrollment = startMicrosoftOwnerEnrollment;
SETUP.bindMicrosoftOwner = bindMicrosoftOwner;
SETUP.unbindMicrosoftOwner = unbindMicrosoftOwner;
SETUP.clearMicrosoftTunnelTraffic = clearMicrosoftTunnelTraffic;
SETUP.applyTailscaleSetup = applyTailscaleSetup;
SETUP.loadDevices = loadDevices;
SETUP.loadPairingRequests = loadPairingRequests;
SETUP.approvePairingRequest = approvePairingRequest;
SETUP.rejectPairingRequest = rejectPairingRequest;
SETUP.removeDeviceConnection = removeDeviceConnection;
SETUP.revokeDevice = revokeDevice;
SETUP.createDeviceClaim = createDeviceClaim;
SETUP.copyDeviceClaimUrl = copyDeviceClaimUrl;
SETUP.copyRecommendedPhoneUrl = copyRecommendedPhoneUrl;
SETUP.loadMemdaRemoteStatus = loadMemdaRemoteStatus;
SETUP.saveStatusHooks = saveStatusHooks;
SETUP._renderMicrosoftProgress = _renderMicrosoftProgress; // exposed for render specs
SETUP.loadGolivePlan = loadGolivePlan;
SETUP.runGoliveStep = runGoliveStep;
SETUP.skipGoliveStep = skipGoliveStep;
SETUP.resetGoliveWizard = resetGoliveWizard;

window.SETUP = SETUP;
if (document.getElementById('setup-panel')?.classList.contains('active')
  || /^#(?:setup(?:&|$)|setup-access$|setup-devices$|devices$|backups$)/.test(window.location.hash || '')) {
  requestAnimationFrame(function() {
    if (window.SETUP === SETUP) SETUP.init();
  });
}
})();

// Settings control for the CTM-wide program lane SUGGESTION that
// lib/program/lane-create.js#laneSuggestionOf reads (a program's own number, else this, else 16).
// Built at runtime next to the Status-Change Hooks card because index.html is size-frozen.
(function installProgramLaneSuggestion() {
const PROGRAM_LANE_SUGGESTION_KEY = 'program_lane_suggestion';
const CARD_ID = 'setup-program-lane-suggestion-card';
const INPUT_ID = 'setup-program-lane-suggestion';
const RESULT_ID = 'setup-program-lane-suggestion-result';
function ensureProgramLaneSuggestionCard() {
  if (document.getElementById(CARD_ID)) return true;
  const hooksCard = document.getElementById('setup-status-hooks-card');
  if (!hooksCard || !hooksCard.parentNode) return false;
  const card = document.createElement('div');
  card.className = 'card';
  card.id = CARD_ID;
  card.innerHTML = '<h2>Program lanes</h2><p>How many lanes a Super Agent program may run before it asks you first. '
    + 'This is a suggestion, not a hard cap: an EM can go past it with your own words, and a program can carry its own number. Empty = 16.</p>'
    + '<div class="input-row"><label for="' + INPUT_ID + '">Suggested lanes per program</label><input type="number" id="' + INPUT_ID
    + '" min="1" max="999" step="1" inputmode="numeric" placeholder="16" autocomplete="off"></div><div class="btn-row">'
    + '<button class="setup-btn setup-btn-primary" type="button" onclick="SETUP.saveProgramLaneSuggestion()">Save</button>'
    + '<span class="test-result" id="' + RESULT_ID + '"></span></div>';
  hooksCard.parentNode.insertBefore(card, hooksCard.nextSibling);
  return true;
}

async function loadProgramLaneSuggestion() {
  if (!ensureProgramLaneSuggestionCard()) return;
  try {
    const r = await fetch('/api/settings?key=' + encodeURIComponent(PROGRAM_LANE_SUGGESTION_KEY));
    const d = await r.json();
    if (!r.ok || !d || d.busy) return;
    const v = Number(d.value);
    document.getElementById(INPUT_ID).value = d.value !== null && d.value !== '' && Number.isInteger(v) ? String(v) : '';
  } catch (e) { /* expected: a page with no settings API still renders the card with an empty field (= 16) */ }
}

async function saveProgramLaneSuggestion() {
  ensureProgramLaneSuggestionCard();
  const input = document.getElementById(INPUT_ID);
  const result = document.getElementById(RESULT_ID);
  const show = (text, color) => { if (result) { result.textContent = text; result.style.color = color; } };
  const raw = input ? String(input.value).trim() : '';
  const parsed = Number(raw);
  if (raw !== '' && (!Number.isInteger(parsed) || parsed < 1 || parsed > 999)) {
    show('Suggested lanes per program must be a whole number 1..999, or empty for 16.', 'var(--red)');
    return;
  }
  const body = {};
  body[PROGRAM_LANE_SUGGESTION_KEY] = null; // empty = clear: programs fall back to the default of 16
  if (raw !== '') body[PROGRAM_LANE_SUGGESTION_KEY] = parsed;
  show('Saving...', 'var(--fg-dim)');
  try {
    const r = await fetch('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await r.json().catch(() => ({})); // expected: a refusal body may not be JSON
    if (!r.ok || data.error) throw new Error(data.message || data.error || 'save failed');
    show('Saved.', 'var(--green)');
  } catch (e) { show(e.message, 'var(--red)'); }
}

const SETUP = window.SETUP;
if (!SETUP) return;
SETUP.loadProgramLaneSuggestion = loadProgramLaneSuggestion;
SETUP.saveProgramLaneSuggestion = saveProgramLaneSuggestion;
const baseInit = SETUP.init;
if (typeof baseInit === 'function') {
  SETUP.init = function initWithProgramLaneSuggestion() {
    const out = baseInit.apply(this, arguments);
    loadProgramLaneSuggestion();
    return out;
  };
}
})();
