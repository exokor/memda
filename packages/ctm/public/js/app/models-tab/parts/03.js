// @split-classic-member v3 packages/ctm/public/js/app/models-tab.js 3
// @split-classic-source-sha256 6921029f98e5476adfa16ded327fd015b0e4b422a477b1fbffeb6378cd7a59b0
// The server's refusal ids are machine copy — the card says what the user
// can do about each one. Anything unrecognised still names its id, never a blank.
function _modelsProviderLoginErrorText(errorId) {
  var id = String(errorId === null || errorId === undefined ? '' : errorId);
  if (id === 'code_format_invalid') return "That doesn't look like a sign-in code. Paste the code, or the page address, from the sign-in page.";
  if (id === 'code_state_mismatch') return 'That code is from a different sign-in. Use the link above and try again.';
  if (id === 'code_from_loopback_redirect') return 'That page came from a localhost link. Use the Open sign-in page link above.';
  if (id === 'login_tab_gone' || id === 'provider_login_not_open') return 'The sign-in tab closed. Start Sign in again.';
  if (id === 'code_entry_not_supported') return 'This sign-in does not take a code here.';
  return 'Could not send the code (' + id + ').';
}

// The way the code travels decides the fragment — never the provider id.
// 'browser' (Codex) shows the one-time code the tab printed for the browser,
// 'paste' (Claude) takes the code the browser shows back, '' waits for the page.
// Same markup and same labels on every host.
function _modelsProviderLoginCodeEntryHtml(flow) {
  var entry = (flow && flow.codeEntry) || '';
  var hintStyle = _modelsProviderLoginHintStyle();
  if (entry === 'browser') {
    return '<code data-sign-in-user-code style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;background:var(--bg,#1a1b26);border:1px solid var(--border,#414868);border-radius:4px;padding:2px 6px;color:var(--fg,#c0caf5);">'
        + escHtml((flow && flow.userCode) || '') + '</code>'
      + '<button type="button" data-sign-in-copy-code style="' + _modelsProviderLoginButtonStyle(false) + '">Copy code</button>'
      + '<span data-sign-in-hint style="' + hintStyle + '">Enter this code on the sign-in page.</span>';
  }
  if (entry === 'paste') {
    return '<input data-sign-in-code type="text" inputmode="text" autocomplete="off" spellcheck="false" placeholder="Paste the code from the sign-in page" style="font-size:11px;padding:4px 7px;border-radius:5px;border:1px solid var(--border,#414868);background:var(--bg,#1a1b26);color:var(--fg,#c0caf5);min-width:240px;" />'
      + '<button type="button" data-sign-in-code-submit style="' + _modelsProviderLoginButtonStyle(true) + '">Submit code</button>'
      + '<span data-sign-in-hint style="' + hintStyle + '">After you sign in, the page shows a code. Paste it here (the page address works too).</span>'
      + '<span data-sign-in-error style="font-size:11px;color:#f7768e;"></span>';
  }
  return '<span data-sign-in-hint style="' + hintStyle + '">Waiting for the sign-in page…</span>';
}

// The machine scope. The SAME `&machine=<id>` fragment the picker routes carry
// (machineQueryParam(), public/js/core/session-commands.js) — spelled here rather than called,
// because machineQueryParam() reads the PICKER's selection and the machine a card is scoped to is
// an explicit argument, not that selection. '' produces nothing, so every unscoped URL is
// byte-identical to its earlier self.
//
// It is appended to the URL _modelsApiUrl() RETURNS, never to its argument: _modelsApiUrl appends
// `?token=`/`&token=` to whatever it is handed, so a fragment spliced into the pathname would end
// up before the token and the query would read `…/login&machine=x?token=…` — a route the hub does
// not serve. `&machine=` is always well-formed here because _modelsApiUrl always emits a query.
function _modelsProviderLoginMachineScope(machineId) {
  var id = machineId === null || machineId === undefined ? '' : String(machineId).trim();
  return id ? '&machine=' + encodeURIComponent(id) : '';
}

// One POST, one meaning: hand the pasted code to the sign-in tab. The value
// is never logged, toasted or written anywhere but the input itself, and the button
// stays disabled until the answer arrives (so a second Enter cannot double-post).
// `opts.machineId` targets the box that owns the flow — the hub forwards to it.
function _modelsProviderLoginSubmitCode(providerId, inputEl, errorEl, btn, opts) {
  var options = opts || {};
  if (!providerId || !inputEl) return Promise.resolve();
  var submitBtn = btn || null;
  var errorSpan = errorEl || null;
  if (submitBtn && submitBtn.disabled) return Promise.resolve();
  if (submitBtn) submitBtn.disabled = true;
  if (errorSpan) errorSpan.textContent = '';
  var refuse = function(errorId) {
    if (errorSpan) errorSpan.textContent = _modelsProviderLoginErrorText(errorId);
    if (submitBtn) submitBtn.disabled = false;
  };
  return fetch(_modelsApiUrl('/api/providers/' + encodeURIComponent(providerId) + '/login/code')
    + _modelsProviderLoginMachineScope(options.machineId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: String(inputEl.value || '') }),
  })
    .then(
      function(r) {
        return r.json().then(
          function(data) { return { ok: r.ok, data: data }; },
          function() { return { ok: r.ok, data: null }; },
        );
      },
      function() { return null; },
    )
    .then(function(result) {
      if (!result) {
        refuse('network_error');
        return null;
      }
      if (result.ok) {
        if (typeof toast === 'function') toast('Code sent to the sign-in tab');
        inputEl.value = '';
        return _modelsProviderLoginRefresh(options);
      }
      refuse((result.data && result.data.error) || 'unknown_error');
      return null;
    });
}

// The clipboard is the browser's, and its refusal is a label, never an exception
// escaping to the console. No timer: the label holds until the next render.
function _modelsProviderLoginCopyCode(code, btn) {
  var label = function(text) { if (btn) btn.textContent = text; };
  try {
    navigator.clipboard.writeText(String(code || '')).then(
      function() { label('Copied'); },
      function() { label('Copy failed'); },
    );
  } catch (e) {
    label('Copy failed');
  }
}

function _modelsProviderLoginButtonStyle(primary) {
  return primary
    ? 'padding:5px 10px;border-radius:5px;border:1px solid rgba(224,175,104,0.55);background:rgba(224,175,104,0.12);color:#e0af68;cursor:pointer;font-size:11px;font-weight:700;'
    : 'padding:5px 10px;border-radius:5px;border:1px solid var(--border,#414868);background:transparent;color:var(--fg,#c0caf5);cursor:pointer;font-size:11px;';
}

// The card's sign-in action area. Same markup and same labels on every host.
//
// `flowOverride` (undefined = read the card's own payload) and `opts.machineId` let a
// DIFFERENT surface — the Machines page — render this same block for a REMOTE machine. With a
// machineId the block is machine-scoped: the tab button is never offered (the sign-in tab
// lives on the box, there is no local session to activate), and the caller fills the block for its
// own row. Called with no flow and no opts (the card's own call site) the output is unchanged.
function _modelsProviderLoginActionsHtml(preset, flowOverride, opts) {
  var options = opts || {};
  var machineId = options.machineId === null || options.machineId === undefined ? '' : String(options.machineId).trim();
  if (!_modelsProviderIdForPreset(preset)) return '';
  var flow = flowOverride === undefined ? _modelsProviderLoginFlowFor(preset) : flowOverride;
  var status = _modelsCodingAgentStatusFor(preset, _modelsCodingAgentAccountFor(preset));
  if (_modelsProviderLoginFlowIsOpen(flow)) {
    var parts = [];
    var url = _modelsProviderLoginUrl(flow.verificationUrl);
    if (url) {
      parts.push('<a data-open-sign-in-page href="' + escHtml(url) + '" target="_blank" rel="noopener" style="' + _modelsProviderLoginButtonStyle(true) + 'text-decoration:none;display:inline-block;">Open sign-in page</a>');
    }
    parts.push(_modelsProviderLoginCodeEntryHtml(flow));
    if (flow.sessionId && !machineId) {
      parts.push('<button type="button" data-show-sign-in-tab="' + escHtml(flow.sessionId) + '" style="' + _modelsProviderLoginButtonStyle(false) + '">Show sign-in tab</button>');
    }
    return parts.join('');
  }
  // A machine-scoped block with no open flow renders nothing: the Machines page owns that row's
  // own Sign in button (data-machine-sign-in), so a second one here would double the affordance.
  if (machineId) return '';
  var failed = !!(flow && flow.status === 'failed');
  var html = '';
  if (failed) {
    var exitCode = (flow.exitCode === null || flow.exitCode === undefined) ? null : flow.exitCode;
    html += '<span data-sign-in-failed style="font-size:11px;color:#f7768e;">'
      + escHtml(exitCode === null ? 'Sign-in failed. Try again.' : ('Sign-in failed (exit ' + exitCode + '). Try again.'))
      + '</span>';
  }
  if (status.signedIn === false || failed) {
    html += '<button type="button" data-sign-in-agent="' + escHtml(preset.id) + '" style="' + _modelsProviderLoginButtonStyle(true) + '">Sign in</button>';
  }
  return html;
}

// `login` defaults to the card's own payload, so the card's call sites are unchanged; a
// machine-scoped poll passes the payload it just fetched for that box.
function _modelsProviderLoginHasOpenFlow(login) {
  var source = login === undefined ? _modelsProviderLogin : login;
  var providers = (source && source.providers) || {};
  return Object.keys(providers).some(function(id) {
    return _modelsProviderLoginFlowIsOpen(providers[id] && providers[id].flow);
  });
}

function _modelsProviderLoginStopPoll() {
  if (_modelsProviderLoginPollTimer) {
    clearTimeout(_modelsProviderLoginPollTimer);
    _modelsProviderLoginPollTimer = null;
  }
  _modelsProviderLoginPolling = false;
}

// What a login-state payload contributes to the card — per provider
// (sorted, so key order never matters): `status`, `credential`, every field of `flow`
// and every field of `account` EXCEPT `checkedAt`, which is the probe's own timestamp
// and is not rendered anywhere. Two payloads with the same key paint the same card.
function _modelsProviderLoginRenderKey(login) {
  var stable = function stableJson(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
    if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
    return '{' + Object.keys(value).sort().map(function(k) {
      return JSON.stringify(k) + ':' + stableJson(value[k]);
    }).join(',') + '}';
  };
  var providers = (login && login.providers) || {};
  return Object.keys(providers).sort().map(function(id) {
    var entry = providers[id] || {};
    var account = entry.account;
    if (account && typeof account === 'object' && !Array.isArray(account)) {
      account = Object.keys(account).reduce(function(kept, k) {
        if (k !== 'checkedAt') kept[k] = account[k];
        return kept;
      }, {});
    }
    return stable([id, entry.status, entry.credential, entry.flow, account]);
  }).join('\n');
}

// Re-reads login-state and re-renders. Never rejects: a failed poll keeps the last
// payload, so an open flow stays visible while the next poll retries. The repaint
// happens only when the payload's fingerprint moved (a fix): a tick that only
// re-stamped `account.checkedAt` leaves the card — and any sign-in draft in it — alone.
// `opts.machineId` reads the BOX's login-state through the hub's proxy. The payload
// is kept per machine and never painted as this machine's own card (that is what
// `opts.onPayload` is for: the Machines page repaints ITS row), so the two readers cannot
// contaminate each other.
function _modelsProviderLoginRefresh(opts) {
  var options = opts || {};
  var machineId = options.machineId === null || options.machineId === undefined ? '' : String(options.machineId).trim();
  return fetch(_modelsApiUrl('/api/providers/login-state') + _modelsProviderLoginMachineScope(options.machineId), { cache: 'no-store' })
    .then(function(r) { return r.ok ? r.json() : null; })
    .then(function(data) {
      if (machineId) {
        if (data && data.providers) _modelsProviderLoginMachines[machineId] = data;
        if (typeof options.onPayload === 'function') options.onPayload(_modelsProviderLoginMachines[machineId] || null);
        return _modelsProviderLoginMachines[machineId] || null;
      }
      if (data && data.providers) _modelsProviderLogin = data;
      var key = _modelsProviderLoginRenderKey(_modelsProviderLogin);
      if (key !== _modelsProviderLoginLastRenderKey) {
        _modelsProviderLoginLastRenderKey = key;
        _modelsRefreshAgentStatusUi();
      }
      return _modelsProviderLogin;
    })
    .catch(function() {
      return machineId ? (_modelsProviderLoginMachines[machineId] || null) : _modelsProviderLogin;
    });
}

// The ONE 2 s poll. `opts.machineId` scopes it to a box: same timer, same stop condition —
// a machine-scoped poll stops as soon as THAT box reports no open flow.
function _modelsProviderLoginPoll(opts) {
  var options = opts || {};
  var machineId = options.machineId === null || options.machineId === undefined ? '' : String(options.machineId).trim();
  if (_modelsProviderLoginPollTimer) return;
  _modelsProviderLoginPolling = true;
  _modelsProviderLoginPollTimer = setTimeout(function() {
    _modelsProviderLoginPollTimer = null;
    _modelsProviderLoginRefresh(options).then(function() {
      if (!_modelsProviderLoginPolling) return;
      var source = machineId ? _modelsProviderLoginMachines[machineId] : _modelsProviderLogin;
      if (!_modelsProviderLoginHasOpenFlow(source)) { _modelsProviderLoginPolling = false; return; }
      _modelsProviderLoginPoll(options);
    });
  }, _MODELS_PROVIDER_LOGIN_POLL_MS);
}

// Called from the card's own render pass: a flow that is still open when the page is
// re-entered keeps polling, so its completed/failed transition is never missed.
function _modelsProviderLoginEnsurePoll() {
  if (_modelsProviderLoginHasOpenFlow()) _modelsProviderLoginPoll();
}

// POST opens the login tab; the flow then arrives through the login-state poll.
// `opts.machineId` opens the tab on THAT box through the hub's proxy.
function _modelsProviderLoginStart(preset, btn, opts) {
  var options = opts || {};
  var providerId = _modelsProviderIdForPreset(preset);
  if (!providerId) return Promise.resolve(null);
  if (btn) { btn.disabled = true; btn.textContent = 'Opening...'; }
  return fetch(_modelsApiUrl('/api/providers/' + encodeURIComponent(providerId) + '/login')
    + _modelsProviderLoginMachineScope(options.machineId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  }).then(function(r) {
    return r.json().catch(function() { return null; }).then(function(data) { return { ok: r.ok, code: r.status, data: data }; });
  }).then(function(result) {
    // 409 = the previous login tab is still alive: that IS the flow to show, so it is
    // not an error the user needs to hear about.
    if (!result.ok && result.code !== 409) {
      var reason = (result.data && (result.data.message || result.data.error)) || ('HTTP ' + result.code);
      if (typeof toast === 'function') toast('Could not start sign-in: ' + reason, { type: 'error', duration: 5000 });
    }
    _modelsProviderLoginPolling = true;
    return _modelsProviderLoginRefresh(options).then(function() {
      if (_modelsProviderLoginHasOpenFlow(options.machineId ? _modelsProviderLoginMachines[String(options.machineId).trim()] : undefined)) _modelsProviderLoginPoll(options);
      else _modelsProviderLoginPolling = false;
      return result;
    });
  }).catch(function(e) {
    // HANDLE: a refused/offline POST is reported to the user; the card is left as it was.
    if (typeof toast === 'function') toast('Could not start sign-in: ' + (e && e.message ? e.message : e), { type: 'error', duration: 5000 });
    _modelsProviderLoginPolling = false;
    return null;
  });
}

// ── AI Providers → Usage tab ────────────────────────────────────────────────
function _modelsUsageChipValue() {
  var s = _modelsUsageSummary;
  if (!s || !s.totals) return _modelsUsageLoading ? 'Loading…' : 'No usage';
  var tok = Number(s.totals.total_tokens || 0);
  return tok > 0 ? _compactNum(tok) + ' tok' : 'No usage';
}
function _modelsUsageChipDetail() {
  var s = _modelsUsageSummary;
  var winLabel = (function() {
    var w = _MODELS_USAGE_WINDOWS.find(function(x) { return x.id === _modelsUsageWindow; });
    return w ? w.label : _modelsUsageWindow;
  })();
  if (!s || !s.totals) return winLabel;
  var cc = s.costConfidence || s.cost_confidence || {};
  var missing = Number(cc.missing_rows || s.totals.missing_cost_rows || 0);
  var calls = Number(s.totals.calls || 0);
  var cost = (calls > 0 && missing >= calls) ? 'Unknown' : _fmtCostUSD(Number(s.totals.cost_usd || 0));
  return (cost ? cost + ' · ' : '') + winLabel + (missing > 0 ? ' · cost gaps' : '');
}

function _modelsUsageSetWindow(w) {
  if (_modelsUsageWindow === w) return;
  _modelsUsageWindow = w;
  try { localStorage.setItem('ctm_models_usage_window', w); } catch (_) {}
  _ensureModelsUsageLoaded(_modelsLoadSeq, true);
}

function _modelsUsageStartAutoRefresh() {
  _modelsUsageStopAutoRefresh();
  // Light poll only while the Usage tab is open — no SSE. 45s is plenty for a
  // consumption dashboard.
  _modelsUsageAutoRefreshTimer = setInterval(function() {
    if (!_isModelsRouteActive() || _modelsSectionTab !== 'usage') { _modelsUsageStopAutoRefresh(); return; }
    _ensureModelsUsageLoaded(_modelsLoadSeq, true);
  }, 45000);
}
function _modelsUsageStopAutoRefresh() {
  if (_modelsUsageAutoRefreshTimer) { clearInterval(_modelsUsageAutoRefreshTimer); _modelsUsageAutoRefreshTimer = null; }
}

function _ensureModelsUsageLoaded(loadSeq, force) {
  if (!force && _modelsUsageSummary && _modelsUsageLoadedWindow === _modelsUsageWindow) {
    return Promise.resolve(_modelsUsageSummary);
  }
  if (_modelsUsageLoadInFlight && !force) return _modelsUsageLoadInFlight;
  _modelsUsageLoading = true;
  _modelsUsageError = '';
  var win = _modelsUsageWindow;
  if (_modelsSectionTab === 'usage') renderModelsUsage();
  var p = _fetchModelsJson('/api/models/usage-summary?window=' + encodeURIComponent(win)).then(function(res) {
    _modelsUsageSummary = res || null;
    _modelsUsageLoadedWindow = win;
    _modelsUsageLoading = false;
    if (_isModelsRouteActive()) { renderModelsUsage(); renderModelsUsageDefaults(_modelsLastProviders || [], _modelsLastModels || [], _modelsLastGateways || [], _modelsLastTierData || {}, _modelsLastShadowConfig || {}, _modelsLastScorecard || {}); }
    return res;
  }).catch(function(e) {
    _modelsUsageLoading = false;
    _modelsUsageError = (e && e.message) || 'Failed to load usage';
    if (_modelsSectionTab === 'usage') renderModelsUsage();
    return null;
  }).finally(function() { _modelsUsageLoadInFlight = null; });
  _modelsUsageLoadInFlight = p;
  return p;
}

function _usageTokenCell(label, value, accent, detail) {
  return '<div style="min-width:0;">' +
    '<div style="font-size:10px;color:var(--fg-dim,#565f89);text-transform:uppercase;letter-spacing:0.4px;margin-bottom:2px;">' + escHtml(label) + '</div>' +
    '<div style="font-size:14px;color:' + (accent || 'var(--fg,#c0caf5)') + ';font-weight:600;">' + escHtml(value) + '</div>' +
    (detail ? '<div style="font-size:10px;color:var(--fg-dim,#565f89);margin-top:2px;white-space:normal;">' + escHtml(detail) + '</div>' : '') +
  '</div>';
}

function _usageBadge(text, tone) {
  var tones = {
    good: 'background:rgba(158,206,106,0.12);border-color:rgba(158,206,106,0.35);color:#9ece6a;',
    warn: 'background:rgba(224,175,104,0.12);border-color:rgba(224,175,104,0.35);color:#e0af68;',
    bad: 'background:rgba(247,118,142,0.10);border-color:rgba(247,118,142,0.35);color:#f7768e;',
    info: 'background:rgba(125,207,255,0.10);border-color:rgba(125,207,255,0.35);color:#7dcfff;',
  };
  return '<span style="display:inline-flex;align-items:center;max-width:100%;padding:2px 7px;border-radius:999px;border:1px solid var(--border,#414868);font-size:10px;font-weight:700;line-height:1.35;' + (tones[tone] || '') + '">' + escHtml(text) + '</span>';
}

function _usageDateLabel(value) {
  var s = String(value || '').trim();
  if (!s) return 'Never';
  var m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : s.slice(0, 16);
}

function _usageSourceLabel(value) {
  var s = String(value || '').trim();
  if (s === 'memda.chat') return 'Memda chat';
  if (s === 'memda.coding') return 'Memda coding ledger';
  if (s === 'ctm' || s.indexOf('ctm.') === 0) return 'CTM background';
  return s || 'Unknown source';
}

function _usageModelLabel(bucket) {
  if (!bucket) return '';
  return String(bucket.model_id || bucket.model_registry_id || '').trim();
}

function _usageModelText(bucket) {
  if (!bucket) return 'Unknown model';
  return String(bucket.model_name || bucket.model_id || bucket.model_registry_id || '').trim() || 'Unknown model';
}

function _usageProviderText(bucket) {
  if (!bucket) return 'unknown';
  return String(bucket.provider_name || bucket.provider_type || bucket.gateway_type || '').trim() || 'unknown';
}

function _usageDefaultText(row) {
  if (!row) return 'Not configured';
  var model = _usageModelText(row);
  var provider = _usageProviderText(row);
  return provider && provider !== 'unknown' ? provider + ' / ' + model : model;
}

function _usageCostStatus(row) {
  var missing = Number(row && row.missing_cost_rows || 0);
  if (missing > 0) return { label: missing + ' missing', tone: 'warn' };
  if (row && row.cost_usd == null) return { label: 'Unknown', tone: 'warn' };
  return { label: 'Priced', tone: 'good' };
}

function _usageCostText(row) {
  if (row && row.cost_usd == null) return 'Unknown';
  return _fmtCostUSD(Number(row && row.cost_usd || 0)) || '$0.00';
}

function _usageFreshness(row, totals) {
  if (!row || Number(row.calls || 0) <= 0) return { label: 'No usage', tone: 'warn' };
  var last = String(row.last_seen_at || '');
  var totalLast = String(totals && totals.last_seen_at || '');
  if (!last || !totalLast || last === totalLast) return { label: 'Fresh', tone: 'good' };
  var lastMs = Date.parse(last);
  var totalMs = Date.parse(totalLast);
  if (Number.isFinite(lastMs) && Number.isFinite(totalMs) && totalMs - lastMs > 48 * 60 * 60 * 1000) {
    return { label: 'Historical', tone: 'warn' };
  }
  return { label: 'Recent', tone: 'info' };
}

function _usageBucketColumn(title, bucket, accent) {
  if (!bucket) {
    return '<div style="flex:1 1 200px;min-width:0;background:var(--bg,#1a1b26);border:1px solid var(--border,#414868);border-radius:8px;padding:12px;">' +
      '<div style="font-size:12px;color:var(--fg,#c0caf5);font-weight:700;margin-bottom:8px;">' + escHtml(title) + '</div>' +
      '<div style="font-size:12px;color:var(--fg-dim,#565f89);">No calls in this window.</div>' +
    '</div>';
  }
  var input = Number(bucket.input_tokens || 0);
  var output = Number(bucket.output_tokens || 0);
  var cached = Number(bucket.cached_input_tokens || 0);
  var calls = Number(bucket.calls || 0);
  var total = Number(bucket.total_tokens || (input + output));
  var status = _usageCostStatus(bucket);
  return '<div style="flex:1 1 200px;min-width:0;background:var(--bg,#1a1b26);border:1px solid ' + (accent || 'var(--border,#414868)') + '55;border-radius:8px;padding:12px;">' +
    '<div style="display:flex;align-items:center;gap:6px;margin-bottom:10px;">' +
      '<span style="width:7px;height:7px;border-radius:50%;background:' + (accent || '#7aa2f7') + ';"></span>' +
      '<span style="font-size:12px;color:var(--fg,#c0caf5);font-weight:700;">' + escHtml(title) + '</span>' +
    '</div>' +
    '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">' +
      _usageTokenCell('Total', _compactNum(total)) +
      _usageTokenCell('Cost', _usageCostText(bucket)) +
      _usageTokenCell('Input', _compactNum(input)) +
      _usageTokenCell('Output', _compactNum(output)) +
      _usageTokenCell('Cached', _compactNum(cached)) +
      _usageTokenCell('Calls', String(calls), null, _usageDateLabel(bucket.last_seen_at)) +
    '</div>' +
    '<div style="margin-top:10px;">' + _usageBadge(status.label, status.tone) + '</div>' +
  '</div>';
}

function _usageTrendSparkline(trend) {
  if (!trend || !trend.length) return '';
  var sorted = trend.slice().sort(function(a, b) { return String(a.day) < String(b.day) ? -1 : 1; });
  var vals = sorted.map(function(d) { return Number(d.total_tokens || 0); });
  var w = 320, ht = 46, pad = 3;
  var max = Math.max.apply(null, vals) || 1;
  var pts = vals.map(function(v, i) {
    var x = pad + (i / Math.max(vals.length - 1, 1)) * (w - 2 * pad);
    var y = ht - pad - (v / max) * (ht - 2 * pad);
    return x.toFixed(1) + ',' + y.toFixed(1);
  }).join(' ');
  var first = sorted[0].day, last = sorted[sorted.length - 1].day;
  return '<svg width="' + w + '" height="' + ht + '" viewBox="0 0 ' + w + ' ' + ht + '" style="max-width:100%;height:auto;">' +
    '<polyline points="' + pts + '" fill="none" stroke="#7dcfff" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' +
  '</svg>' +
  '<div style="display:flex;justify-content:space-between;font-size:10px;color:var(--fg-dim,#565f89);margin-top:2px;"><span>' + escHtml(first) + '</span><span>' + escHtml(last) + '</span></div>';
}

function _usageSimpleTable(title, rows, nameKey, emptyText) {
  var body = '';
  if (!rows || !rows.length) {
    body = '<div style="font-size:12px;color:var(--fg-dim,#565f89);padding:8px 0;">' + escHtml(emptyText || 'No data in this window.') + '</div>';
  } else {
    body = '<table style="width:100%;border-collapse:collapse;font-size:12px;">' +
      '<thead><tr style="color:var(--fg-dim,#565f89);text-align:left;">' +
        '<th style="padding:4px 8px 4px 0;font-weight:600;">' + escHtml(title) + '</th>' +
        '<th style="padding:4px 8px;font-weight:600;text-align:right;">Calls</th>' +
        '<th style="padding:4px 8px;font-weight:600;text-align:right;">Tokens</th>' +
        '<th style="padding:4px 0 4px 8px;font-weight:600;text-align:right;">Cost</th>' +
      '</tr></thead><tbody>';
    rows.forEach(function(r) {
      var name = String(r[nameKey] || '-'); if (nameKey === 'session_id' && name !== '-') name = '<a href="/usage.html?session_id=' + encodeURIComponent(name) + '" target="_blank" rel="noopener" style="color:var(--accent,#7aa2f7);">' + escHtml(name) + '</a>'; else name = escHtml(name);
      var status = _usageCostStatus(r);
      body += '<tr style="border-top:1px solid var(--border,#414868);">' +
        '<td style="padding:5px 8px 5px 0;color:var(--fg,#c0caf5);word-break:break-word;">' + name + '</td>' +
        '<td style="padding:5px 8px;text-align:right;color:var(--fg-dim,#9aa5ce);">' + escHtml(String(Number(r.calls || 0))) + '</td>' +
        '<td style="padding:5px 8px;text-align:right;color:var(--fg,#c0caf5);">' + escHtml(_compactNum(Number(r.total_tokens || 0))) + '</td>' +
        '<td style="padding:5px 0 5px 8px;text-align:right;color:var(--fg-dim,#9aa5ce);">' + escHtml(_usageCostText(r)) + '<div style="margin-top:3px;">' + _usageBadge(status.label, status.tone) + '</div></td>' +
      '</tr>';
    });
    body += '</tbody></table>';
  }
  return '<div style="flex:1 1 320px;min-width:0;background:var(--bg-card,#24283b);border:1px solid var(--border,#414868);border-radius:8px;padding:12px;">' + body + '</div>';
}

function _usageObservedSource(rows, matcher) {
  var candidates = (rows || []).filter(function(r) { return matcher(String(r.source || '')); });
  if (!candidates.length) return null;
  var top = candidates.slice().sort(function(a, b) {
    return Number(b.total_tokens || 0) - Number(a.total_tokens || 0);
  })[0];
  return candidates.reduce(function(acc, r) {
    acc.calls += Number(r.calls || 0);
    acc.input_tokens += Number(r.input_tokens || 0);
    acc.output_tokens += Number(r.output_tokens || 0);
    acc.total_tokens += Number(r.total_tokens || 0);
    acc.cached_input_tokens += Number(r.cached_input_tokens || 0);
    acc.reasoning_output_tokens += Number(r.reasoning_output_tokens || 0);
    acc.cost_usd += Number(r.cost_usd || 0);
    acc.missing_cost_rows += Number(r.missing_cost_rows || 0);
    if (r.first_seen_at && (!acc.first_seen_at || String(r.first_seen_at) < String(acc.first_seen_at))) acc.first_seen_at = r.first_seen_at;
    if (r.last_seen_at && (!acc.last_seen_at || String(r.last_seen_at) > String(acc.last_seen_at))) acc.last_seen_at = r.last_seen_at;
    return acc;
  }, {
    source: top.source,
    provider_type: top.provider_type,
    model_id: top.model_id,
    model_registry_id: top.model_registry_id,
    calls: 0,
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    cached_input_tokens: 0,
    reasoning_output_tokens: 0,
    cost_usd: 0,
    missing_cost_rows: 0,
    first_seen_at: null,
    last_seen_at: null,
    top_model_id: _usageModelText(top),
    top_provider_type: _usageProviderText(top),
  });
}

function _usageCurrentRoutingTable(summary) {
  var current = (summary && (summary.currentDefaults || summary.current_defaults)) || {};
  var routes = current.routes || {};
  var sourceRows = summary.bySourceModel || [];
  var defs = [
    {
      label: 'Memda chat',
      current: routes.memda_chat,
      observed: _usageObservedSource(sourceRows, function(s) { return s === 'memda.chat'; }),
    },
    {
      label: 'CTM background',
      current: routes.ctm_background,
      observed: _usageObservedSource(sourceRows, function(s) { return s === 'ctm' || s.indexOf('ctm.') === 0; }),
    },
    {
      label: 'Memda coding ledger',
      current: routes.memda_coding,
      observed: _usageObservedSource(sourceRows, function(s) { return s === 'memda.coding'; }),
    },
  ];
  var body = defs.map(function(row) {
    var observed = row.observed;
    var freshness = _usageFreshness(observed, summary.totals);
    var topModel = observed ? (observed.top_provider_type + ' / ' + observed.top_model_id) : 'No usage in window';
    var currentText = _usageDefaultText(row.current);
    var statusLabel = freshness.label;
    var statusTone = freshness.tone;
    if (row.current && observed && row.current.model_id && observed.top_model_id && String(row.current.model_id) !== String(observed.top_model_id)) {
      statusLabel = freshness.label === 'Fresh' ? 'Mixed models' : 'Historical mix';
      statusTone = 'warn';
    }
    return '<tr style="border-top:1px solid var(--border,#414868);">' +
      '<td style="padding:7px 8px 7px 0;color:var(--fg,#c0caf5);font-weight:700;">' + escHtml(row.label) + '</td>' +
      '<td style="padding:7px 8px;color:var(--fg,#c0caf5);word-break:break-word;">' + escHtml(currentText) + '</td>' +
      '<td style="padding:7px 8px;color:var(--fg,#c0caf5);word-break:break-word;">' + escHtml(topModel) + '</td>' +
      '<td style="padding:7px 8px;text-align:right;color:var(--fg-dim,#9aa5ce);">' + escHtml(String(Number(observed && observed.calls || 0))) + '</td>' +
      '<td style="padding:7px 8px;text-align:right;color:var(--fg,#c0caf5);">' + escHtml(_compactNum(Number(observed && observed.total_tokens || 0))) + '</td>' +
      '<td style="padding:7px 8px;color:var(--fg-dim,#9aa5ce);white-space:nowrap;">' + escHtml(_usageDateLabel(observed && observed.last_seen_at)) + '</td>' +
      '<td style="padding:7px 0 7px 8px;">' + _usageBadge(statusLabel, statusTone) + '</td>' +
    '</tr>';
  }).join('');
  return '<div style="background:var(--bg-card,#24283b);border:1px solid var(--border,#414868);border-radius:8px;padding:12px 16px;margin-bottom:16px;">' +
    '<div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:9px;">' +
      '<div style="font-size:12px;color:var(--fg-dim,#565f89);text-transform:uppercase;letter-spacing:0.4px;">Current routing vs observed usage</div>' +
      '<div style="font-size:11px;color:var(--fg-dim,#565f89);">Defaults are current config; observed models are historical ledger rows.</div>' +
    '</div>' +
    '<div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-size:12px;min-width:760px;">' +
      '<thead><tr style="color:var(--fg-dim,#565f89);text-align:left;">' +
        '<th style="padding:4px 8px 4px 0;font-weight:700;">Route</th>' +
        '<th style="padding:4px 8px;font-weight:700;">Current default</th>' +
        '<th style="padding:4px 8px;font-weight:700;">Top observed model</th>' +
        '<th style="padding:4px 8px;font-weight:700;text-align:right;">Calls</th>' +
        '<th style="padding:4px 8px;font-weight:700;text-align:right;">Tokens</th>' +
        '<th style="padding:4px 8px;font-weight:700;">Last seen</th>' +
        '<th style="padding:4px 0 4px 8px;font-weight:700;">Status</th>' +
      '</tr></thead><tbody>' + body + '</tbody></table></div>' +
  '</div>';
}

function _usageSourceModelTable(rows) {
  rows = (rows || []).slice().sort(function(a, b) {
    return Number(b.total_tokens || 0) - Number(a.total_tokens || 0);
  }).slice(0, 15);
  if (!rows.length) {
    return '<div style="background:var(--bg-card,#24283b);border:1px solid var(--border,#414868);border-radius:8px;padding:14px;margin-bottom:16px;font-size:12px;color:var(--fg-dim,#565f89);">No model/source rows in this window.</div>';
  }
  var body = rows.map(function(r) {
    var status = _usageCostStatus(r);
    return '<tr style="border-top:1px solid var(--border,#414868);">' +
      '<td style="padding:7px 8px 7px 0;color:var(--fg,#c0caf5);font-weight:700;word-break:break-word;">' + escHtml(_usageSourceLabel(r.source)) + '</td>' +
      '<td style="padding:7px 8px;color:var(--fg,#c0caf5);word-break:break-word;">' + escHtml(_usageModelText(r)) + '</td>' +
      '<td style="padding:7px 8px;color:var(--fg-dim,#9aa5ce);">' + escHtml(_usageProviderText(r)) + '</td>' +
      '<td style="padding:7px 8px;text-align:right;color:var(--fg-dim,#9aa5ce);">' + escHtml(String(Number(r.calls || 0))) + '</td>' +
      '<td style="padding:7px 8px;text-align:right;color:#7dcfff;font-weight:700;">' + escHtml(_compactNum(Number(r.total_tokens || 0))) + '</td>' +
      '<td style="padding:7px 8px;text-align:right;color:var(--fg-dim,#9aa5ce);">' + escHtml(_compactNum(Number(r.input_tokens || 0))) + '</td>' +
      '<td style="padding:7px 8px;text-align:right;color:var(--fg-dim,#9aa5ce);">' + escHtml(_compactNum(Number(r.output_tokens || 0))) + '</td>' +
      '<td style="padding:7px 8px;text-align:right;color:var(--fg-dim,#9aa5ce);">' + escHtml(_compactNum(Number(r.cached_input_tokens || 0))) + '</td>' +
      '<td style="padding:7px 8px;text-align:right;color:var(--fg,#c0caf5);">' + escHtml(_usageCostText(r)) + '</td>' +
      '<td style="padding:7px 8px;color:var(--fg-dim,#9aa5ce);white-space:nowrap;">' + escHtml(_usageDateLabel(r.last_seen_at)) + '</td>' +
      '<td style="padding:7px 0 7px 8px;">' + _usageBadge(status.label, status.tone) + '</td>' +
    '</tr>';
  }).join('');
  return '<div style="background:var(--bg-card,#24283b);border:1px solid var(--border,#414868);border-radius:8px;padding:12px 16px;margin-bottom:16px;">' +
    '<div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:9px;">' +
      '<div style="font-size:12px;color:var(--fg-dim,#565f89);text-transform:uppercase;letter-spacing:0.4px;">Model and source breakdown</div>' +
      '<div style="font-size:11px;color:var(--fg-dim,#565f89);">Grouped by source, provider, model, and registry id.</div>' +
    '</div>' +
    '<div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-size:12px;min-width:980px;">' +
      '<thead><tr style="color:var(--fg-dim,#565f89);text-align:left;">' +
        '<th style="padding:4px 8px 4px 0;font-weight:700;">Source</th>' +
        '<th style="padding:4px 8px;font-weight:700;">Model</th>' +
        '<th style="padding:4px 8px;font-weight:700;">Provider</th>' +
        '<th style="padding:4px 8px;font-weight:700;text-align:right;">Calls</th>' +
        '<th style="padding:4px 8px;font-weight:700;text-align:right;">Total</th>' +
        '<th style="padding:4px 8px;font-weight:700;text-align:right;">Input</th>' +
        '<th style="padding:4px 8px;font-weight:700;text-align:right;">Output</th>' +
        '<th style="padding:4px 8px;font-weight:700;text-align:right;">Cached</th>' +
        '<th style="padding:4px 8px;font-weight:700;text-align:right;">Cost</th>' +
        '<th style="padding:4px 8px;font-weight:700;">Last seen</th>' +
        '<th style="padding:4px 0 4px 8px;font-weight:700;">Cost status</th>' +
      '</tr></thead><tbody>' + body + '</tbody></table></div>' +
  '</div>';
}

function _usageRouteBreakdownTable(rows) {
  rows = (rows || []).filter(function(r) { return String(r.route_label || '').trim(); }).slice(0, 10);
  if (!rows.length) return '';
  return _usageSimpleTable('Route label', rows, 'route_label', 'No route labels recorded.');
}

function _usageAgentLabel(adapter) {
  var s = String(adapter || '').trim().toLowerCase();
  if (s === 'claude' || s === 'claude-code') return 'Claude Code';
  if (s === 'codex' || s === 'openai') return 'Codex';
  if (s === 'memda' || s === 'memda' || s === 'memda-coding') return 'Memda coding';
  if (s === 'gemini' || s === 'gemini-cli') return 'Gemini CLI';
  if (s === 'opencode') return 'OpenCode';
  if (s === 'dsh' || s === 'deepseek-harness' || s === 'deepseek') return 'DeepSeek Harness';
  return s || 'Unknown runtime';
}

function _usageAgentModelText(row) {
  var model = String(row && row.model || '').trim();
  var provider = String(row && row.provider || '').trim();
  if (provider && model) return provider + ' / ' + model;
  return model || provider || 'Unknown model';
}

function _usageAgentSummarySection(agentUsage) {
  if (!agentUsage) return '';
  if (agentUsage.unavailable) {
    return '<div style="font-size:12px;color:#e0af68;background:rgba(224,175,104,0.08);border:1px solid rgba(224,175,104,0.3);border-radius:8px;padding:10px 12px;margin-bottom:12px;">Coding agent session usage is unavailable: ' + escHtml(agentUsage.error || 'CTM runtime DB is not initialized') + '</div>';
  }
  var totals = agentUsage.totals || {};
  var sessions = Number(totals.sessions || 0);
  if (!sessions) return '';
  var pricedSessions = Number(totals.priced_sessions || 0);
  var missingCostSessions = Number(totals.missing_cost_sessions || 0);
  var agentCostText = pricedSessions > 0 ? (_fmtCostUSD(Number(totals.cost_usd || 0)) || '$0.00') : 'Unknown';
  var agentCostDetail = pricedSessions + '/' + sessions + ' priced' + (missingCostSessions ? '; ' + missingCostSessions + ' unknown' : '');
  var rows = (agentUsage.byAdapter || []).slice().sort(function(a, b) {
    return Number(b.latest_total_tokens || 0) - Number(a.latest_total_tokens || 0);
  });
  var body = rows.map(function(row) {
    return '<tr style="border-top:1px solid var(--border,#414868);">' +
      '<td style="padding:7px 8px 7px 0;color:var(--fg,#c0caf5);font-weight:700;">' + escHtml(_usageAgentLabel(row.adapter)) + '</td>' +
      '<td style="padding:7px 8px;color:var(--fg,#c0caf5);word-break:break-word;">' + escHtml(_usageAgentModelText(row)) + '</td>' +
      '<td style="padding:7px 8px;text-align:right;color:var(--fg-dim,#9aa5ce);">' + escHtml(String(Number(row.sessions || 0))) + '</td>' +
      '<td style="padding:7px 8px;text-align:right;color:#7dcfff;font-weight:700;">' + escHtml(_compactNum(Number(row.latest_total_tokens || 0))) + '</td>' +
      '<td style="padding:7px 8px;text-align:right;color:var(--fg,#c0caf5);">' + escHtml(_compactNum(Number(row.latest_context_tokens || 0))) + '</td>' +
      '<td style="padding:7px 8px;text-align:right;color:#9ece6a;font-weight:700;">' + escHtml(Number(row.priced_sessions || 0) > 0 ? (_fmtCostUSD(Number(row.cost_usd || 0)) || '$0.00') : 'Unknown') + '</td>' +
      '<td style="padding:7px 8px;text-align:right;color:var(--fg-dim,#9aa5ce);">' + escHtml(_compactNum(Number(row.observed_delta_tokens || 0))) + '</td>' +
      '<td style="padding:7px 0 7px 8px;color:var(--fg-dim,#9aa5ce);white-space:nowrap;">' + escHtml(_usageDateLabel(row.last_seen_at)) + '</td>' +
    '</tr>';
  }).join('');
  var topSessions = (agentUsage.bySession || []).slice(0, 6).map(function(row) {
    return '<tr style="border-top:1px solid var(--border,#414868);">' +
      '<td style="padding:6px 8px 6px 0;color:var(--fg,#c0caf5);font-weight:700;">' + escHtml(_usageAgentLabel(row.adapter)) + '</td>' +
      '<td style="padding:6px 8px;color:var(--fg-dim,#9aa5ce);word-break:break-all;">' + escHtml(String(row.ctm_session_id || '').slice(0, 12) || '-') + '</td>' +
      '<td style="padding:6px 8px;color:var(--fg,#c0caf5);word-break:break-word;">' + escHtml(_usageAgentModelText(row)) + '</td>' +
      '<td style="padding:6px 8px;text-align:right;color:#7dcfff;font-weight:700;">' + escHtml(_compactNum(Number(row.total_tokens || 0))) + '</td>' +
      '<td style="padding:6px 0 6px 8px;text-align:right;color:#9ece6a;font-weight:700;">' + escHtml(row.cost_usd == null ? 'Unknown' : (_fmtCostUSD(Number(row.cost_usd || 0)) || '$0.00')) + '</td>' +
    '</tr>';
  }).join('');
  return '<div style="background:linear-gradient(180deg,rgba(125,207,255,0.08),rgba(122,162,247,0.04));border:1px solid rgba(125,207,255,0.28);border-radius:10px;padding:12px 16px;margin-bottom:16px;">' +
    '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:10px;">' +
      '<div><div style="font-size:13px;color:var(--fg,#c0caf5);font-weight:800;">Coding agent session usage</div>' +
      '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:2px;">CTM runtime token snapshots. Headline tokens exclude cache reads; estimated cost includes cache reads/writes when the runtime reports a breakdown.</div></div>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;">' +
        _usageBadge(sessions + ' session' + (sessions === 1 ? '' : 's'), 'info') +
        _usageBadge(_compactNum(Number(totals.latest_total_tokens || 0)) + ' latest cumulative', 'good') +
        _usageBadge(agentCostText + ' estimated cost', pricedSessions > 0 ? 'good' : 'warn') +
        _usageBadge(agentCostDetail, missingCostSessions ? 'warn' : 'info') +
        _usageBadge(_compactNum(Number(totals.observed_delta_tokens || 0)) + ' window delta lower-bound', 'warn') +
        (totals.truncated ? _usageBadge('truncated', 'bad') : '') +
      '</div>' +
    '</div>' +
    '<div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-size:12px;min-width:760px;">' +
      '<thead><tr style="color:var(--fg-dim,#565f89);text-align:left;">' +
        '<th style="padding:4px 8px 4px 0;font-weight:700;">Runtime</th>' +
        '<th style="padding:4px 8px;font-weight:700;">Top model/provider</th>' +
        '<th style="padding:4px 8px;font-weight:700;text-align:right;">Sessions</th>' +
        '<th style="padding:4px 8px;font-weight:700;text-align:right;">Latest cumulative</th>' +
        '<th style="padding:4px 8px;font-weight:700;text-align:right;">Current context</th>' +
        '<th style="padding:4px 8px;font-weight:700;text-align:right;">Est. cost</th>' +
        '<th style="padding:4px 8px;font-weight:700;text-align:right;">Window delta lower-bound</th>' +
        '<th style="padding:4px 0 4px 8px;font-weight:700;">Last seen</th>' +
      '</tr></thead><tbody>' + body + '</tbody></table></div>' +
    (topSessions ? '<details style="margin-top:10px;"><summary style="cursor:pointer;color:#7aa2f7;font-size:12px;font-weight:700;">Top session snapshots</summary><div style="overflow-x:auto;margin-top:8px;"><table style="width:100%;border-collapse:collapse;font-size:12px;min-width:600px;">' +
      '<thead><tr style="color:var(--fg-dim,#565f89);text-align:left;"><th style="padding:4px 8px 4px 0;">Runtime</th><th style="padding:4px 8px;">CTM session</th><th style="padding:4px 8px;">Model</th><th style="padding:4px 8px;text-align:right;">Latest cumulative</th><th style="padding:4px 0 4px 8px;text-align:right;">Est. cost</th></tr></thead><tbody>' + topSessions + '</tbody></table></div></details>' : '') +
  '</div>';
}

function renderModelsUsage() {
  var el = document.getElementById('models-usage-section');
  if (!el) return;
  var winButtons = '<div role="tablist" aria-label="Usage window" style="display:inline-flex;gap:2px;background:var(--bg,#1a1b26);border:1px solid var(--border,#414868);border-radius:7px;padding:2px;">';
  _MODELS_USAGE_WINDOWS.forEach(function(w) {
    var active = w.id === _modelsUsageWindow;
    winButtons += '<button data-usage-window="' + w.id + '" aria-selected="' + (active ? 'true' : 'false') + '" style="padding:5px 12px;border-radius:5px;border:none;cursor:pointer;font-size:12px;font-weight:600;background:' + (active ? 'var(--accent,#7aa2f7)' : 'transparent') + ';color:' + (active ? '#1a1b26' : 'var(--fg-dim,#565f89)') + ';">' + escHtml(w.label) + '</button>';
  });
  winButtons += '</div>';

  var s = _modelsUsageSummary;
  var agentUsage = s && (s.agentUsage || s.agent_usage) || null;
  var agentTotals = agentUsage && agentUsage.totals || {};
  var agentSessions = Number(agentTotals.sessions || 0);
  var header = '<div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:14px;">' +
    '<div><div style="font-size:15px;font-weight:700;color:var(--fg,#c0caf5);">AI Usage</div>' +
    '<div style="font-size:12px;color:var(--fg-dim,#565f89);margin-top:2px;">API-call ledger rows and coding-agent session counters are separate fact sets. Current defaults are shown separately from historical usage.</div></div>' +
    winButtons +
  '</div>';

  var h = header;
  if (_modelsUsageError) {
    h += '<div style="font-size:12px;color:#f7768e;background:rgba(247,118,142,0.08);border:1px solid rgba(247,118,142,0.3);border-radius:8px;padding:10px 12px;">' + escHtml(_modelsUsageError) + '</div>';
  } else if (!s && _modelsUsageLoading) {
    h += '<div style="font-size:12px;color:var(--fg-dim,#565f89);padding:12px;">Loading usage...</div>';
  } else if (!s || (!s.totals && !agentSessions) || (s.totals && Number(s.totals.calls || 0) === 0 && !agentSessions)) {
    h += '<div style="font-size:12px;color:var(--fg-dim,#565f89);background:var(--bg-card,#24283b);border:1px solid var(--border,#414868);border-radius:8px;padding:16px;">No ledger rows in this window yet. Usage is captured only when Memda, CTM, or coding sources write model-usage rows.</div>';
  } else {
    var t = s.totals || {};
    var cc = s.costConfidence || s.cost_confidence || {};
    var missingCost = Number(cc.missing_rows || t.missing_cost_rows || 0);
    var localFreeRows = Number(cc.local_free_rows || 0);
    var activeModels = {};
    (s.bySourceModel || s.byModel || []).forEach(function(r) {
      var key = _usageProviderText(r) + '/' + _usageModelText(r);
      if (key && key !== 'unknown/Unknown model') activeModels[key] = true;
    });
    var modelCount = Object.keys(activeModels).length || (s.byModel || []).length;
    var costDetail = missingCost > 0
      ? (missingCost + ' rows missing cost')
      : (localFreeRows > 0 ? (localFreeRows + ' local/free rows; other rows priced') : 'all rows priced');
    var ledgerCalls = Number(t.calls || 0);
    var ledgerSpend = ledgerCalls > 0 && missingCost >= ledgerCalls ? 'Unknown' : (_fmtCostUSD(Number(t.cost_usd || 0)) || '$0.00');
    h += '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;background:var(--bg-card,#24283b);border:1px solid var(--border,#414868);border-radius:8px;padding:12px 16px;margin-bottom:14px;">' +
      _usageTokenCell('Ledger spend', ledgerSpend, '#9ece6a', costDetail) +
      _usageTokenCell('Ledger tokens', _compactNum(Number(t.total_tokens || 0)), '#7dcfff', 'input + output + cached/reasoning when reported') +
      _usageTokenCell('Ledger requests', String(Number(t.calls || 0)), null, 'deduped by source/request') +
      _usageTokenCell('Agent latest tokens', _compactNum(Number(agentTotals.latest_total_tokens || 0)), '#73daca', agentSessions ? (agentSessions + ' runtime snapshot session' + (agentSessions === 1 ? '' : 's')) : 'no CTM runtime snapshots') +
      _usageTokenCell('Active models', String(modelCount), '#bb9af7', 'ledger models observed in window') +
      _usageTokenCell('Last event', _usageDateLabel(t.last_seen_at), '#e0af68', 'ledger freshness') +
    '</div>';

    if (missingCost > 0) {
      h += '<div style="font-size:12px;color:#e0af68;background:rgba(224,175,104,0.08);border:1px solid rgba(224,175,104,0.3);border-radius:8px;padding:10px 12px;margin-bottom:12px;">Cost gap: ' + escHtml(String(missingCost)) + ' ledger row' + (missingCost === 1 ? '' : 's') + ' have unknown pricing, so spend is a lower-bound. Local/free rows are counted separately.</div>';
    }
    var codingLastSeen = s.coding && String(s.coding.last_seen_at || '');
    var totalLastSeen = s.totals && String(s.totals.last_seen_at || '');
    var agentLastSeen = String(agentTotals.last_seen_at || '');
    var hasFresherAgentSnapshot = agentSessions > 0 && agentLastSeen && codingLastSeen && agentLastSeen >= codingLastSeen;
    if (s.coding && s.totals && codingLastSeen && totalLastSeen && codingLastSeen !== totalLastSeen && !hasFresherAgentSnapshot) {
      h += '<div style="font-size:12px;color:#7dcfff;background:rgba(125,207,255,0.08);border:1px solid rgba(125,207,255,0.28);border-radius:8px;padding:10px 12px;margin-bottom:12px;">Memda coding ledger last seen ' + escHtml(_usageDateLabel(s.coding.last_seen_at)) + '; the page total may be fresher because other sources wrote later rows.</div>';
    }

    h += _usageAgentSummarySection(agentUsage);
    h += _usageCurrentRoutingTable(s);
    h += _usageSourceModelTable(s.bySourceModel || []);

    // Process cards keep source-level totals visible after the primary model table.
    var dm = s.defaultModel || {};
    var memdaModel = _usageModelLabel(dm.memda);
    h += '<div style="margin-bottom:6px;font-size:12px;color:var(--fg-dim,#565f89);text-transform:uppercase;letter-spacing:0.4px;">Default model — by process</div>' +
      '<div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:16px;">' +
        _usageBucketColumn('Memda (chat)' + (memdaModel ? ' · ' + memdaModel : ''), dm.memda, '#bb9af7') +
        _usageBucketColumn('CTM (background)', dm.ctm, '#ffd166') +
      '</div>';

    var coding = s.coding;
    var codingModel = _usageModelLabel(coding);
    h += '<div style="margin-bottom:6px;font-size:12px;color:var(--fg-dim,#565f89);text-transform:uppercase;letter-spacing:0.4px;">Coding-agent model (separate)</div>' +
      '<div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:16px;">' +
        _usageBucketColumn('Memda coding ledger' + (codingModel ? ' · ' + codingModel : ''), coding, '#73daca') +
      '</div>';

    var spark = _usageTrendSparkline(s.trend);
    if (spark) {
      h += '<div style="background:var(--bg-card,#24283b);border:1px solid var(--border,#414868);border-radius:8px;padding:12px 16px;margin-bottom:16px;">' +
        '<div style="font-size:12px;color:var(--fg-dim,#565f89);text-transform:uppercase;letter-spacing:0.4px;margin-bottom:8px;">Per-day trend (total tokens)</div>' +
        spark +
      '</div>';
    }

    var byFeature = (s.byFeature || []).filter(function(r) { return String(r.source || '') === 'ctm' || String(r.source || '').indexOf('ctm') === 0; });
    var routeTable = _usageRouteBreakdownTable(s.byRoute || []);
    h += '<div style="display:flex;gap:12px;flex-wrap:wrap;">' +
      _usageSimpleTable('CTM task', byFeature, 'feature', 'No CTM background calls yet.') +
      _usageSimpleTable('Session', s.bySession || [], 'session_id', 'No per-session usage yet.') +
      routeTable +
    '</div>';

    if ((s.byProvider || []).length) {
      h += '<div style="display:flex;gap:12px;flex-wrap:wrap;margin-top:12px;">' +
        _usageSimpleTable('Provider', s.byProvider || [], 'provider_type', 'No provider usage yet.') +
      '</div>';
    }
    h += '<div style="font-size:11px;color:var(--fg-dim,#565f89);background:var(--bg-card,#24283b);border:1px solid var(--border,#414868);border-radius:8px;padding:10px 12px;margin-top:12px;">Ledger totals count only rows written to the Memda model usage ledger. Coding-agent session usage comes from CTM runtime token snapshots. Headline session tokens keep the existing cache-read-excluded total for continuity; estimated cost uses the full reported breakdown, including cache reads/writes and reasoning, when pricing is known.</div>';
  }

  el.innerHTML = DOMPurify.sanitize(h, {
    ADD_TAGS: ['svg', 'polyline', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'details', 'summary'],
    ADD_ATTR: ['style', 'role', 'aria-label', 'aria-selected', 'data-usage-window', 'viewBox', 'points', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'width', 'height', 'colspan'],
  });
  el.querySelectorAll('[data-usage-window]').forEach(function(btn) {
    btn.addEventListener('click', function() { _modelsUsageSetWindow(btn.dataset.usageWindow); });
  });
}

function renderModelsUsageDefaults(providers, models, gateways, tierData, shadowData, scoreData) {
  var el = document.getElementById('models-usage-defaults-section');
  if (!el) return;
  var activeProviders = (providers || []).filter(_modelsProviderEnabled).length;
  var defaultProvider = _modelsFindDefaultProvider(providers);
  var ctmDefault = _modelsSetupDefaultSelection(providers);
  var balanced = _modelsTierPreview(tierData, 'balanced');
  var quality = _modelsTierPreview(tierData, 'quality');
  var fast = _modelsTierPreview(tierData, 'fast');
  var shadow = (shadowData && shadowData.shadow) || {};
  var scoreCount = Array.isArray(scoreData && scoreData.scorecard) ? scoreData.scorecard.length : 0;
  var portkey = _portkeyGateway(gateways);
  var hasPortkey = !!(portkey && (portkey.configured || (portkey.routes || []).length));
  var providerText = defaultProvider
    ? ((defaultProvider.name || _providerTypeName(_modelsProviderType(defaultProvider))) + ' · ' + _providerConnectionLabel(defaultProvider))
    : 'No active provider';
  var ctmDefaultValue = ctmDefault.type
    ? ctmDefault.providerName
    : (balanced || fast || providerText);
  var ctmDefaultDetail = ctmDefault.type
    ? _modelsDefaultModelText(ctmDefault)
    : 'default route';
  _ensureModelsAgentStatus(false);
  var agentSummary = _modelsCodingAgentSummary();
  var gatewayDetail = hasPortkey
    ? ((portkey.provider_count || portkey.verified_provider_count || 0) + ' providers · ' + (portkey.model_count || portkey.imported_models_count || 0) + ' models')
    : 'not connected';
  var providerModelCount = (providers || []).reduce(function(sum, provider) {
    return sum + (Number(provider && provider.model_count) || 0);
  }, 0);
  var modelTotal = models.length || providerModelCount;
  var subtitle = modelTotal + ' models across ' + activeProviders + ' AI provider' + (activeProviders !== 1 ? 's' : '');
  var h = '<section aria-label="Provider overview" style="margin:-2px 0 14px;">' +
    '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:10px;">' +
      '<div style="min-width:220px;">' +
        '<div style="font-size:12px;color:var(--fg-dim,#565f89);">' + escHtml(subtitle) + '</div>' +
      '</div>' +
      '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;justify-content:flex-end;">' +
        '<button id="models-add-provider-btn" style="padding:6px 14px;border-radius:6px;background:var(--accent,#7aa2f7);color:#1a1b26;border:none;cursor:pointer;font-weight:600;font-size:13px;white-space:nowrap;">+ Add Provider</button>' +
      '</div>' +
    '</div>' +
    '<div style="display:flex;gap:8px;align-items:stretch;flex-wrap:wrap;">' +
      _modelsOverviewChip('CTM / Memda', ctmDefaultValue, ctmDefaultDetail, 'models-provider-access-header', '#ffd166') +
      _modelsOverviewChip('Usage', _modelsUsageChipValue(), _modelsUsageChipDetail(), 'models-usage-section', '#7dcfff') +
      _modelsOverviewChip('Coding Agents', agentSummary.value, agentSummary.detail, 'models-coding-agents-section', agentSummary.accent) +
      _modelsOverviewChip('Gateway', hasPortkey ? 'Portkey connected' : 'No gateway', gatewayDetail, 'models-gateways-section', hasPortkey ? '#7dcfff' : '#e0af68') +
      _modelsOverviewChip('Operations', shadow.enabled ? 'Shadow on' : 'Shadow off', scoreCount + ' scorecard' + (scoreCount === 1 ? '' : 's'), 'models-operations-section', shadow.enabled ? '#9ece6a' : '#e0af68') +
    '</div>' +
  '</section>';
  el.innerHTML = DOMPurify.sanitize(h, { ADD_ATTR: ['style', 'aria-label', 'id', 'type', 'placeholder', 'autocomplete', 'autocorrect', 'autocapitalize', 'spellcheck', 'value', 'data-models-overview-chip', 'data-models-scroll-target'] });
  var addBtn = document.getElementById('models-add-provider-btn');
  if (addBtn) addBtn.addEventListener('click', function() { showAddProviderDialog(); });
  el.querySelectorAll('[data-models-scroll-target]').forEach(function(btn) {
    btn.addEventListener('click', function() { _modelsScrollToSection(btn.dataset.modelsScrollTarget); });
  });
}

function _routingWorkflowApi(path, options) {
  return fetch(_modelsApiUrl(path), options).then(async function(res) {
    var data = await res.json().catch(function() { return {}; });
    if (!res.ok) throw new Error(data.error || ('Request failed: ' + res.status));
    return data;
  });
}

async function _loadRoutingWorkflows() {
  var el = document.getElementById('models-routing-workflows');
  if (el) el.innerHTML = '<div style="padding:14px;color:var(--fg-dim,#565f89);">Loading workflows...</div>';
  try {
    var data = await _routingWorkflowApi('/api/models/workflows');
    _routingWorkflows = data.workflows || [];
    if (_routingWorkflowId && !_routingWorkflows.some(function(w) { return w.id === _routingWorkflowId; })) _routingWorkflowId = '';
    _renderRoutingWorkflows();
  } catch (e) {
    if (el) el.innerHTML = '<div style="border:1px solid rgba(247,118,142,.45);padding:12px;color:#f7768e;border-radius:8px;">' + escHtml(e.message) + '</div>';
  }
}

// The Routing tab's route-groups table — lists each
// vendor/model group with its strategy and per-target weights, and lets the
// user delete a group. Cached on _modelsRouteGroupsCache so the picker label
// helper can reuse the same fetch instead of
// hitting the endpoint again on every render.
var _modelsRouteGroupsCache = null;

// Generated route groups sharing (vendorType, strategy.mode,
// sorted target provider_row_ids) collapse into one family row in the UI —
// the wire (GET /api/models/route-groups, x-portkey-config) still has one
// group per model. Expansion state persists across re-renders (survives
// _loadRouteGroups() refetches) in this module-level Set, keyed by the same
// family key _routeGroupFamilies computes.
var _modelsRouteFamilyOpen = new Set();

function _routeGroupFamilies(groups) {
  var byKey = {};
  var order = [];
  var singles = [];
  (groups || []).forEach(function(group) {
    if (group.source !== 'generated') { singles.push(group); return; }
    var ids = (group.targets || []).map(function(t) { return t.provider_row_id; }).slice().sort();
    var key = String(group.vendorType) + '|' + ((group.strategy && group.strategy.mode) || '') + '|' + JSON.stringify(ids);
    if (!byKey[key]) {
      byKey[key] = { key: key, vendorType: group.vendorType, mode: (group.strategy && group.strategy.mode) || '', targets: group.targets || [], groups: [] };
      order.push(key);
    }
    byKey[key].groups.push(group);
  });
  var families = [];
  order.forEach(function(key) {
    var family = byKey[key];
    if (family.groups.length < 2) { singles.push(family.groups[0]); return; }
    family.groups.sort(function(a, b) { return String(a.modelId).localeCompare(String(b.modelId)); });
    families.push(family);
  });
  families.sort(function(a, b) {
    if (a.vendorType !== b.vendorType) return String(a.vendorType).localeCompare(String(b.vendorType));
    return b.groups.length - a.groups.length;
  });
  // The family key (vendorType|mode|JSON.stringify(ids)) contains '"'
  // and '[' / ']' and is unsafe to splice into a querySelectorAll selector
  // string. A stable numeric index, assigned in render order, is what the
  // toggle/filter/member wiring below uses for selectors instead; the key
  // itself is used only as the identity in _modelsRouteFamilyOpen.
  families.forEach(function(family, i) { family.index = i; });
  singles.sort(function(a, b) {
    if (a.vendorType !== b.vendorType) return String(a.vendorType).localeCompare(String(b.vendorType));
    return String(a.modelId).localeCompare(String(b.modelId));
  });
  return { families: families, singles: singles };
}


