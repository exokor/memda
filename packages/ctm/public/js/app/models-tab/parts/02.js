// @split-classic-member v3 packages/ctm/public/js/app/models-tab.js 2
// @split-classic-source-sha256 6921029f98e5476adfa16ded327fd015b0e4b422a477b1fbffeb6378cd7a59b0
function _portkeyDefaultBaseUrl(type) {
  return type === 'anthropic' ? 'https://api.portkey.ai' : 'https://api.portkey.ai/v1';
}

function _providerRoutePolicyLabel(policy) {
  if (policy === 'portkey') return 'Prefer Portkey';
  if (policy === 'direct') return 'Prefer Direct';
  return 'Auto';
}

function _portkeySupportedProviders(portkey) {
  var fallbackTypes = ['anthropic', 'deepseek', 'google', 'moonshot', 'openai', 'zai'];
  if (portkey && Array.isArray(portkey.supported_providers) && portkey.supported_providers.length) {
    var supportedTypes = Array.isArray(portkey.supported_provider_types) ? portkey.supported_provider_types : [];
    return portkey.supported_providers.map(function(provider) {
      var providerType = _modelsProviderType(provider);
      var supported = provider.supported === true || supportedTypes.indexOf(providerType) >= 0;
      return Object.assign({}, provider, {
        type: providerType,
        supported: supported,
        support_status: provider.support_status || (supported ? 'supported' : (provider.configured ? 'unverified' : 'not_configured')),
      });
    });
  }
  var byType = {};
  (portkey && portkey.routes || []).forEach(function(route) { byType[_modelsProviderType(route)] = route; });
  return fallbackTypes.map(function(type) {
    var route = byType[type];
    return {
      type: type,
      name: _providerTypeName(type),
      configured: !!route,
      supported: !!(route && route.model_count > 0),
      support_status: route ? (route.support_status || (route.model_count > 0 ? 'supported' : 'unverified')) : 'not_configured',
      route_id: route ? route.id : null,
      model_count: route ? route.model_count : 0,
      sync_error: route ? route.sync_error : null,
      route_policy: route ? route.route_policy : 'auto',
    };
  });
}

// `gateways` is now an array of per-gateway-credential cards
// (id/base_url/integrations[]), never a single aggregate-by-vendor-type
// object keyed by `type === 'portkey'`. This synthesizes the old aggregate
// shape (routes = every integration across every gateway) purely so the
// unrelated per-provider-type "is Portkey available" helpers below
// (_portkeySupportForType, renderModelsUsageDefaults) keep working without
// their own rewrite — Task 5's scope is the Gateways page render, not those
// call sites.
function _portkeyGateway(gateways) {
  var list = (gateways || []).filter(function(g) { return g && g.id; });
  if (!list.length) return null;
  var routes = [];
  list.forEach(function(gw) {
    (gw.integrations || []).forEach(function(item) {
      routes.push({
        id: item.row_id,
        type: _modelsProviderType(item),
        model_count: item.gateway_model_count || 0,
        supported: (item.gateway_model_count || 0) > 0,
        support_status: (item.gateway_model_count || 0) > 0 ? 'supported' : (item.last_error ? 'error' : 'unverified'),
        sync_error: item.last_error || null,
        route_policy: item.route_policy || 'auto',
      });
    });
  });
  var modelCount = routes.reduce(function(sum, r) { return sum + r.model_count; }, 0);
  // per-gateway `last_error` is now an OBJECT ({plane,status,code,message,at})
  // or null — never the old global string. Flatten it to the same one-line text
  // the card shows, so this legacy aggregate can't leak "[object Object]".
  var lastError = list.map(function(gw) { return _portkeyLastErrorText(gw.last_error); }).filter(Boolean)[0] || '';
  return {
    type: 'portkey',
    configured: true,
    connected: list.some(function(gw) { return gw.connected; }),
    routes: routes,
    route_count: routes.length,
    provider_count: routes.length,
    verified_provider_count: routes.filter(function(r) { return r.supported; }).length,
    model_count: modelCount,
    imported_models_count: modelCount,
    last_error: lastError,
  };
}

function _portkeySupportForType(gateways, type) {
  var portkey = _portkeyGateway(gateways);
  if (!portkey) return { supported: false, configured: false, support_status: 'not_configured', model_count: 0 };
  var providers = _portkeySupportedProviders(portkey);
  var row = providers.find(function(provider) { return _modelsProviderType(provider) === type; });
  if (row) {
    return {
      supported: row.supported === true || (Array.isArray(portkey.supported_provider_types) && portkey.supported_provider_types.indexOf(type) >= 0),
      configured: row.configured !== false,
      support_status: row.support_status || (row.supported ? 'supported' : 'unverified'),
      model_count: row.model_count || 0,
      sync_error: row.sync_error || '',
    };
  }
  return {
    supported: Array.isArray(portkey.supported_provider_types) && portkey.supported_provider_types.indexOf(type) >= 0,
    configured: false,
    support_status: 'not_configured',
    model_count: 0,
  };
}

function _formatModelSyncTime(value) {
  if (!value) return 'Not synced yet';
  var t = Date.parse(value);
  if (!Number.isFinite(t)) return value;
  var seconds = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (seconds < 60) return seconds + 's ago';
  var minutes = Math.round(seconds / 60);
  if (minutes < 60) return minutes + 'm ago';
  var hours = Math.round(minutes / 60);
  if (hours < 48) return hours + 'h ago';
  return new Date(t).toLocaleString();
}

function _modelProviderIsManualDirectConnection(provider) {
  return _providerConnectionKind(provider) !== 'portkey';
}

function _rerenderModelProviderSection() {
  renderModelsHeader(_modelsLastProviders || [], _modelsLastModels || [], { catalogLoading: _modelsCatalogLoading });
  renderModelsUsageDefaults(_modelsLastProviders || [], _modelsLastModels || [], _modelsLastGateways || [], _modelsLastTierData || {}, _modelsLastShadowConfig || {}, _modelsLastScorecard || {});
  renderModelsSectionTabs(_modelsLastProviders || [], _modelsLastModels || [], _modelsLastGateways || [], _modelsLastShadowConfig || {}, _modelsLastScorecard || {});
  renderModelProviderAccessHeader(_modelsLastProviders || [], _modelsLastModels || [], _modelsLastHealth || {}, _modelsLastGateways || []);
  renderModelProviders(_modelsLastProviders || [], _modelsLastModels || [], _modelsLastHealth || {}, _modelsLastGateways || [], { catalogLoading: _modelsCatalogLoading });
  if ((_modelsLastModels || []).length) renderModelRegistry(_modelsLastModels || []);
  _filterModelCards();
  _modelsApplySectionTabs();
}

// The catalog table is not rebuilt while another tab is showing; the Catalog tab renders it when shown.
var _modelsCatalogDirty = false;

function _applyModelsSearchFilter() {
  if ((_modelsLastModels || []).length && _modelsSectionTab !== 'catalog') {
    _modelsCatalogDirty = true;
    _filterModelCards();
  } else if ((_modelsLastModels || []).length) renderModelRegistry(_modelsLastModels || []);
  else _filterModelCards();
  _modelsApplySectionTabs();
}

// Typing re-filters the catalog once, 150 ms after the last keystroke.
var _modelsSearchTimer = null;

function _modelsScheduleSearchFilter() {
  clearTimeout(_modelsSearchTimer);
  /* deadline-exempt: search-box debounce (one handle, cleared on the next keystroke); a display refresh, not a recovery/activation deadline */
  _modelsSearchTimer = setTimeout(_applyModelsSearchFilter, 150);
}

function _rerenderModelGatewaysSection() {
  renderModelGateways(_modelsLastGateways || []);
}


// The Ollama card's local-runtime row: what the model is costing in memory, and the lever to stop it.
//
// "Stop" disables the provider AND unloads the resident models. It has to do both: unloading alone
// frees the RAM, but Memda's next local turn prewarms the model straight back in within minutes.
// Disabling makes it stay stopped.
async function wireLocalRuntimePanel(panel) {
  var detail = panel.querySelector('[data-local-runtime-detail]');
  var toggleBtn = panel.querySelector('[data-local-runtime-toggle]');
  var retryBtn = panel.querySelector('[data-local-runtime-retry]');
  if (!detail || !toggleBtn || !retryBtn) return;
  var togglePending = false;

  function paintToggle(enabled, reachable) {
    panel.dataset.providerEnabled = enabled ? '1' : '0';
    toggleBtn.dataset.enabled = enabled ? '1' : '0';
    toggleBtn.dataset.reachable = reachable ? '1' : '0';
    if (togglePending) return;
    toggleBtn.style.display = '';
    toggleBtn.disabled = false;
    toggleBtn.textContent = enabled ? (reachable ? 'Stop' : 'Disable') : 'Enable';
    toggleBtn.style.color = enabled ? '#f7768e' : '#9ece6a';
    toggleBtn.style.borderColor = enabled ? 'rgba(247,118,142,0.45)' : 'rgba(158,206,106,0.45)';
  }

  function paint(st) {
    st = st || {};
    var resident = Number(st.residentBytes) || 0;
    var enabled = !!st.enabled;
    var reachable = st.available !== false;
    if (!enabled) {
      detail.textContent = 'Disabled';
      detail.style.color = 'var(--fg-dim,#565f89)';
    } else if (!reachable) {
      detail.textContent = 'Enabled, but Ollama server is not reachable — start ollama serve';
      detail.style.color = '#e0af68';
    } else if (resident > 0) {
      var names = (st.loaded || []).map(function(m) { return m.name; }).filter(Boolean).join(', ');
      // Wired memory is the whole point of surfacing this: it cannot be swapped or compressed.
      detail.textContent = _fmtGB(resident) + ' resident (wired) · ' + (names || 'loaded');
      detail.style.color = '#e0af68';
    } else {
      detail.textContent = 'Enabled · no model loaded';
      detail.style.color = '#9ece6a';
    }
    paintToggle(enabled, reachable);
    retryBtn.style.display = 'none';
  }

  async function refresh() {
    detail.textContent = 'Checking…';
    retryBtn.style.display = 'none';
    retryBtn.disabled = true;
    var controller = new AbortController();
    var timer = setTimeout(function() { controller.abort(); }, 4000);
    try {
      var r = await fetch('/api/models/local-runtime?token=' + state.token, { signal: controller.signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      paint(await r.json());
    } catch (e) {
      detail.textContent = 'Status unavailable';
      detail.style.color = '#e0af68';
      paintToggle(panel.dataset.providerEnabled === '1', false);
      retryBtn.style.display = '';
      retryBtn.disabled = false;
    } finally {
      clearTimeout(timer);
    }
  }

  retryBtn.addEventListener('click', refresh);

  toggleBtn.addEventListener('click', async function() {
    if (togglePending) return;
    togglePending = true;
    var turningOff = toggleBtn.dataset.enabled === '1';
    var reachable = toggleBtn.dataset.reachable === '1';
    toggleBtn.disabled = true;
    toggleBtn.textContent = turningOff ? (reachable ? 'Stopping…' : 'Disabling…') : 'Enabling…';
    try {
      var r = await fetch('/api/models/local-runtime/toggle?token=' + state.token, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !turningOff }),
      });
      var out = await r.json();
      if (!r.ok) throw new Error(out.error || 'Request failed');
      if (turningOff && out.freedBytes > 0) showToast('Freed ' + _fmtGB(out.freedBytes) + ' — Ollama stopped', 'green');
      else if (turningOff) showToast(!reachable ? 'Ollama disabled' : 'Ollama stopped', 'green');
      else showToast('Ollama enabled', 'green');

      // The card's Active/Inactive badge is driven by the SAME `enabled` flag this toggle writes, so
      // the card has to re-render or it contradicts itself — reading "Active" right next to
      // "Stopped". showModelsPanel is the canonical re-render (deleteModelProvider uses it after
      // mutating provider state) and force:true refetches the provider list rather than reusing the
      // cached one.
      showModelsPanel({ force: true });
    } catch (e) {
      showToast('Failed: ' + e.message, 'error');
      togglePending = false;
      await refresh();
    }
  });

  await refresh();
}

// The Gateways section (cards, dialog wiring and gateway fetch helpers) moved to
// public/js/app/models-gateways.js when the models tab grew its own gateways section.

function renderModelsHeader(providers, models, options) {
  options = options || {};
  var el = document.getElementById('models-header');
  var catalogHealth = _modelsMergedCatalogHealth();
  var catalogDegraded = catalogHealth.status !== 'ok';
  var catalogDetail = catalogDegraded ? _modelsCatalogWarningsText(catalogHealth.warnings) : '';
  var h = '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;gap:12px;flex-wrap:wrap;">' +
    '<h2 style="margin:0;font-size:1.25em;color:var(--fg,#c0caf5);">AI Providers</h2>' +
  '</div>' +
  (_modelsOverviewState && _modelsOverviewState.stale
    ? '<div style="margin:-2px 0 12px;border:1px solid rgba(122,162,247,0.35);background:rgba(122,162,247,0.08);border-radius:8px;padding:10px 12px;color:#7aa2f7;font-size:12px;line-height:1.45;">' +
      '<strong>Showing last known AI provider catalog.</strong> CTM is refreshing Memda in the background' +
      ((_modelsOverviewState.memda && _modelsOverviewState.memda.error) ? '; latest attempt: ' + escHtml(_modelsOverviewState.memda.error) : '.') +
      '</div>'
    : '') +
  (catalogDegraded
    ? '<div style="margin:-2px 0 12px;border:1px solid rgba(224,175,104,0.45);background:rgba(224,175,104,0.08);border-radius:8px;padding:10px 12px;color:#e0af68;font-size:12px;line-height:1.45;">' +
      '<strong>AI model registry degraded.</strong> Provider settings are still available; CTM is showing the readable part of the AI model catalog. ' +
      catalogDetail +
      '</div>'
    : '');
  el.innerHTML = DOMPurify.sanitize(h, { ADD_ATTR: ['style', 'class', 'title', 'type', 'placeholder', 'aria-label', 'autocomplete', 'autocorrect', 'autocapitalize', 'spellcheck'] });
}

function _modelsScrollToSection(id) {
  _modelsSetSectionTab(_modelsSectionTabForTarget(id), false);
  var node = document.getElementById(id);
  if (!node) return;
  node.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function _modelsFindDefaultProvider(providers) {
  providers = providers || [];
  return providers.find(function(p) { return p.is_default_instance && _modelsProviderEnabled(p); })
    || providers.find(function(p) { return _modelsProviderEnabled(p) && _providerConnectionKind(p) !== 'portkey'; })
    || providers.find(_modelsProviderEnabled)
    || providers[0]
    || null;
}

function _modelsSetupProviderRows() {
  return Array.isArray(_modelsSetupProvidersState && _modelsSetupProvidersState.providers)
    ? _modelsSetupProvidersState.providers
    : [];
}

function _modelsProviderSupportsCtmDefault(type) {
  return ['anthropic', 'openai', 'google', 'ollama', 'deepseek', 'moonshot', 'zai'].indexOf(String(type || '').toLowerCase()) >= 0;
}

function _modelsSetupDefaultSelection(providers) {
  var state = _modelsSetupProvidersState || {};
  var rows = _modelsSetupProviderRows();
  var defaultType = String(state.default_provider || '').toLowerCase();
  var row = rows.find(function(provider) { return provider && provider.is_default; }) ||
    rows.find(function(provider) { return String(provider && provider.type || '').toLowerCase() === defaultType; }) ||
    null;
  var fallback = _modelsFindDefaultProvider(providers || _modelsLastProviders || []);
  var type = row ? String(row.type || '').toLowerCase() : defaultType;
  if (!type && fallback) type = _modelsProviderType(fallback);
  return {
    type: type || '',
    providerName: type ? _providerTypeName(type) : 'No default provider',
    model: row && row.model ? String(row.model) : '',
    loaded: !!state.loaded,
    loading: !!state.loading,
    error: state.error || '',
  };
}

function _modelsDefaultModelText(selection) {
  selection = selection || _modelsSetupDefaultSelection();
  if (selection.loading && !selection.loaded) return 'loading default model';
  return selection.model || 'provider default model';
}

function _modelsDefaultSummaryText(selection) {
  selection = selection || _modelsSetupDefaultSelection();
  if (selection.loading && !selection.loaded) return 'Loading default...';
  if (!selection.type) return 'No CTM default';
  return selection.providerName + ' · ' + _modelsDefaultModelText(selection);
}

function _modelsDefaultRouteSourceText(selection) {
  selection = selection || _modelsSetupDefaultSelection();
  if (selection.loading && !selection.loaded) return 'Loading the Chat default from setup...';
  if (!selection.type) return 'No Chat default is set yet. Pick one in Defaults.';
  return 'Set in Defaults (Chat).';
}

function _modelsPatchSetupDefaultState(type, model) {
  type = String(type || '').toLowerCase();
  model = String(model || '').trim();
  if (!type) return;
  var rows = _modelsSetupProviderRows();
  var hasRow = false;
  rows = rows.map(function(row) {
    if (!row || String(row.type || '').toLowerCase() !== type) {
      return Object.assign({}, row || {}, { is_default: false });
    }
    hasRow = true;
    return Object.assign({}, row, { is_default: true, model: model || null });
  });
  if (!hasRow) {
    rows.push({ type: type, name: _providerTypeName(type), enabled: true, is_default: true, model: model || null });
  }
  _modelsSetupProvidersState = {
    providers: rows,
    default_provider: type,
    loaded: true,
    loading: false,
    error: '',
  };
}

function _modelsRefreshSetupProvidersState(force) {
  if (_modelsSetupProvidersLoadInFlight && !force) return _modelsSetupProvidersLoadInFlight;
  if (_modelsSetupProvidersState.loaded && !force) return Promise.resolve(_modelsSetupProvidersState);
  _modelsSetupProvidersState = Object.assign({}, _modelsSetupProvidersState, { loading: true, error: '' });
  if (_isModelsRouteActive()) _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
  _modelsSetupProvidersLoadInFlight = _fetchModelsJson('/api/setup/providers', { timeoutMs: 5000 }).then(function(payload) {
    _modelsSetupProvidersState = {
      providers: Array.isArray(payload.providers) ? payload.providers : [],
      default_provider: payload.default_provider || '',
      loaded: true,
      loading: false,
      error: payload.error || '',
    };
    if (_isModelsRouteActive()) _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
    return _modelsSetupProvidersState;
  }).catch(function(e) {
    _modelsSetupProvidersState = Object.assign({}, _modelsSetupProvidersState, {
      loaded: true,
      loading: false,
      error: e && e.message ? e.message : 'Unable to load CTM default provider.',
    });
    if (_isModelsRouteActive()) _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
    return _modelsSetupProvidersState;
  }).finally(function() {
    _modelsSetupProvidersLoadInFlight = null;
  });
  return _modelsSetupProvidersLoadInFlight;
}

function _modelsTierPreview(tierData, tier) {
  if (!tierData) return '';
  var envOverrides = tierData.envOverrides || {};
  if (envOverrides[tier]) return envOverrides[tier] + ' (env override)';
  var tiers = tierData.tiers || {};
  var providerTypes = Object.keys(tiers);
  for (var i = 0; i < providerTypes.length; i++) {
    var providerTier = tiers[providerTypes[i]] || {};
    if (providerTier[tier]) return providerTier[tier];
  }
  return '';
}

function _modelsSummaryMetric(label, value, detail, accent) {
  return '<div style="background:var(--bg,#1a1b26);border:1px solid var(--border,#414868);border-radius:8px;padding:10px;min-width:0;">' +
    '<div style="font-size:10px;color:var(--fg-dim,#565f89);text-transform:uppercase;letter-spacing:0.5px;">' + escHtml(label) + '</div>' +
    '<div style="font-size:13px;color:' + (accent || 'var(--fg,#c0caf5)') + ';font-weight:600;margin-top:4px;word-break:break-word;">' + escHtml(value || 'Auto') + '</div>' +
    (detail ? '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:3px;line-height:1.35;">' + escHtml(detail) + '</div>' : '') +
  '</div>';
}

function _modelsOverviewChip(label, value, detail, target, accent) {
  return '<button data-models-overview-chip data-models-scroll-target="' + escHtml(target) + '" style="display:flex;align-items:center;gap:8px;flex:1 1 210px;min-height:36px;padding:6px 10px;border-radius:7px;border:1px solid var(--border,#414868);background:var(--bg-card,#24283b);color:var(--fg,#c0caf5);cursor:pointer;min-width:0;text-align:left;">' +
    '<span style="width:7px;height:7px;border-radius:50%;background:' + (accent || '#7aa2f7') + ';flex:0 0 auto;"></span>' +
    '<span style="min-width:0;display:flex;align-items:baseline;gap:6px;flex-wrap:wrap;">' +
      '<span style="font-size:11px;color:var(--fg-dim,#565f89);text-transform:uppercase;letter-spacing:0.35px;">' + escHtml(label) + '</span>' +
      '<span style="font-size:12px;color:var(--fg,#c0caf5);font-weight:600;">' + escHtml(value || 'Auto') + '</span>' +
      (detail ? '<span style="font-size:11px;color:var(--fg-dim,#565f89);">' + escHtml(detail) + '</span>' : '') +
    '</span>' +
  '</button>';
}

function _modelsCodingAgentPresets() {
  return [
    {
      id: 'claude-code',
      cli: 'claude',
      agentIcon: 'claude',
      name: 'Claude Code',
      command: 'claude',
      accent: '#ff9e64',
      configPath: '~/.claude/settings.json',
      hooks: 'Session, prompt, stop, notification, and tool hooks',
      modelSource: 'Claude Code settings and transcript metadata',
      defaultProviderType: 'anthropic',
    },
    {
      id: 'codex',
      cli: 'codex',
      agentIcon: 'codex',
      name: 'Codex',
      command: 'codex',
      accent: '#9ece6a',
      configPath: '~/.codex/config.toml',
      hooks: 'Notify hook plus OTEL log export',
      modelSource: 'Codex thread state and launch model',
      defaultProviderType: 'openai',
    },
    {
      id: 'gemini-cli',
      cli: 'gemini',
      agentIcon: 'gemini',
      name: 'Gemini CLI',
      command: 'gemini',
      accent: '#7aa2f7',
      configPath: '~/.gemini/settings.json',
      hooks: 'BeforeAgent, AfterAgent, SessionEnd, and tool hooks',
      modelSource: 'Gemini launch args and settings',
      defaultProviderType: 'google',
    },
    {
      id: 'opencode',
      cli: 'opencode',
      agentIcon: 'opencode',
      name: 'OpenCode',
      command: 'opencode',
      accent: '#e0af68',
      configPath: '~/.config/opencode/plugins/ctm-status.js',
      hooks: 'CTM plugin: session, permission, and tool events',
      liveStatusMode: 'hooks',
      modelSource: 'OpenCode launch arg or config model',
      defaultProviderType: 'zai',
    },
    {
      id: 'cursor',
      cli: 'cursor-agent',
      agentIcon: 'cursor',
      name: 'Cursor',
      command: 'cursor-agent',
      accent: '#111827',
      // Cursor's near-black brand accent is invisible on the dark card; render
      // the monochrome cube in the theme foreground so it stays legible (the
      // New Session tile forces white on its near-black square separately).
      iconColor: 'var(--fg,#c0caf5)',
      configPath: '~/.cursor/hooks.json',
      hooks: 'CTM hooks: session start/end, prompt, stop, and tool events',
      liveStatusMode: 'hooks',
      modelSource: 'cursor-agent selected model (cli-config.json)',
      defaultProviderType: 'cursor',
    },
  ];
}

function _modelsCodingAgentPresetById(agentId) {
  return _modelsCodingAgentPresets().find(function(preset) { return preset.id === agentId; }) || null;
}

function _modelsCodingAgentNormalizeIds(agentIds) {
  var raw = Array.isArray(agentIds) ? agentIds : [agentIds];
  var seen = {};
  return raw.map(function(id) { return String(id || '').trim(); }).filter(function(id) {
    if (!id || seen[id] || !_modelsCodingAgentPresetById(id)) return false;
    seen[id] = true;
    return true;
  });
}

// The dismissal lives on the server (setting ui_live_status_prompt_dismissed) and arrives
// with the otel status response. Automatic surfaces skip a dismissed agent; the card button
// never checks it.
function _modelsCodingAgentDismissedIds() {
  var hooks = _modelsAgentStatus && _modelsAgentStatus.hooks;
  return hooks && Array.isArray(hooks.dismissed) ? hooks.dismissed : [];
}

function _modelsCodingAgentPromptSuppressed(preset) {
  return !!preset && _modelsCodingAgentDismissedIds().indexOf(preset.id) !== -1;
}

// Merge ids into the cached dismissal so the next render sees them before the POST returns.
function _modelsCodingAgentRememberDismissed(hooks, ids) {
  if (!hooks || typeof hooks !== 'object') return;
  var list = Array.isArray(hooks.dismissed) ? hooks.dismissed.slice() : [];
  ids.forEach(function(id) { if (list.indexOf(id) === -1) list.push(id); });
  hooks.dismissed = list;
}

function _modelsCodingAgentPostDismissal(ids) {
  return fetch(_modelsApiUrl('/api/otel/prompt-dismiss'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agents: ids, dismissed: true }),
  }).then(function(res) {
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json().catch(function() { return {}; });
  });
}

function _modelsCodingAgentDismissPrompt(presets) {
  var ids = (Array.isArray(presets) ? presets : [presets]).filter(Boolean).map(function(p) { return p.id; });
  if (!ids.length) return Promise.resolve();
  if (_modelsAgentStatus) _modelsCodingAgentRememberDismissed(_modelsAgentStatus.hooks, ids);
  return _modelsCodingAgentPostDismissal(ids).catch(function(e) {
    if (typeof toast === 'function') toast('Could not save "do not ask again": ' + (e && e.message ? e.message : e), { type: 'error', duration: 6000, key: 'live-status-dismiss-save-failed' });
  });
}

// One-time migration of the old per-browser dismissal (ctm:otelSetupPrompt:dismissed:<cli>) to
// the server. The key is removed only after the server accepted it; a failed POST retries on
// the next load. The in-memory list is updated first so no prompt opens while the POST is out.
var _modelsCodingAgentDismissMigrationBusy = false;
function _modelsCodingAgentMigrateLocalDismissals(hooks) {
  if (_modelsCodingAgentDismissMigrationBusy || !hooks || typeof hooks !== 'object' || hooks.error) return;
  var keys = [];
  var ids = [];
  _modelsCodingAgentPresets().forEach(function(preset) {
    var key = 'ctm:otelSetupPrompt:dismissed:' + preset.cli;
    var found = false;
    try { found = localStorage.getItem(key) === '1'; }
    catch (e) { /* expected: storage unavailable */ }
    if (found) { keys.push(key); ids.push(preset.id); }
  });
  if (!ids.length) return;
  _modelsCodingAgentDismissMigrationBusy = true;
  _modelsCodingAgentRememberDismissed(hooks, ids);
  _modelsCodingAgentPostDismissal(ids).then(function() {
    keys.forEach(function(key) {
      try { localStorage.removeItem(key); }
      catch (e) { /* expected: storage unavailable */ }
    });
  }).catch(function(e) {
    console.warn('[live-status] dismissal migration failed; will retry on next load:', e && e.message ? e.message : e);
  }).finally(function() { _modelsCodingAgentDismissMigrationBusy = false; });
}

function _modelsCodingAgentVersionFor(preset) {
  var versions = _modelsAgentStatus && _modelsAgentStatus.versions && _modelsAgentStatus.versions.agents;
  return (versions && preset && versions[preset.id]) || null;
}

function _modelsCodingAgentUpdateRows() {
  var versions = _modelsAgentStatus && _modelsAgentStatus.versions && _modelsAgentStatus.versions.agents;
  if (!versions) return [];
  return _modelsCodingAgentPresets().map(function(preset) {
    return versions[preset.id] || null;
  }).filter(function(info) {
    return info && info.hasUpdate;
  });
}

function _modelsCodingAgentUpdateSignature(rows) {
  rows = rows || _modelsCodingAgentUpdateRows();
  return rows.map(function(info) {
    return [info.id, info.installedVersion || '?', info.latestVersion || '?'].join(':');
  }).sort().join('|');
}

function _modelsCodingAgentUpdatesDismissed(signature) {
  if (!signature) return false;
  try { return sessionStorage.getItem('ctm:agentUpdates:dismissedSignature') === signature; }
  catch { return false; }
}

function _modelsCodingAgentDismissUpdates(signature) {
  if (!signature) return;
  try { sessionStorage.setItem('ctm:agentUpdates:dismissedSignature', signature); } catch {}
}

function _modelsCodingAgentVersionText(info) {
  if (!info) return 'Checking version';
  var current = info.installedVersion || 'unknown';
  if (info.status === 'missing') return 'Not installed';
  if (info.hasUpdate && info.latestVersion) return current + ' -> ' + info.latestVersion;
  if (info.latestVersion && info.status === 'current') return current + ' current';
  if (info.latestVersion && info.status === 'ahead') return current + ' newer than registry';
  if (info.status === 'latest_unknown') return current;
  if (info.latestError) return current + ' (latest unavailable)';
  if (info.latestVersion) return current + ' / latest ' + info.latestVersion;
  return current;
}

function _modelsCodingAgentVersionBadge(info) {
  if (!info || !info.hasUpdate) return '';
  return '<span title="Installed version is older than the latest verified source" style="font-size:10px;padding:3px 8px;border-radius:999px;background:rgba(224,175,104,0.14);border:1px solid rgba(224,175,104,0.55);color:#e0af68;font-weight:700;white-space:nowrap;">Update available</span>';
}

function _modelsCodingAgentCanUpgrade(info) {
  return !!(info && info.available && info.canUpgrade && info.hasUpdate);
}

function _modelsCodingAgentUpgradableRows() {
  var versions = _modelsAgentStatus && _modelsAgentStatus.versions && _modelsAgentStatus.versions.agents;
  if (!versions) return [];
  return _modelsCodingAgentPresets().map(function(preset) {
    return versions[preset.id] || null;
  }).filter(_modelsCodingAgentCanUpgrade);
}

function _modelsCodingAgentPresetFromBin(bin) {
  var normalized = String(bin || '').trim().toLowerCase();
  if (!normalized) return null;
  return _modelsCodingAgentPresets().find(function(preset) {
    return preset.cli === normalized || preset.command === normalized || preset.id === normalized;
  }) || null;
}

// Agents whose live status is in `state` ('needs-hooks' or 'outdated'). The banner and both
// automatic prompts skip a dismissed agent; the card button never asks.
function _modelsCodingAgentLiveStatusPresets(state, opts) {
  opts = opts || {};
  var includeDismissed = opts.includeDismissed !== false;
  return _modelsCodingAgentPresets().filter(function(preset) {
    if (_modelsCodingAgentStatusFor(preset).state !== state) return false;
    if (!includeDismissed && _modelsCodingAgentPromptSuppressed(preset)) return false;
    return true;
  });
}

function _modelsCodingAgentMissingLiveStatusPresets(opts) {
  return _modelsCodingAgentLiveStatusPresets('needs-hooks', opts);
}

function _modelsCodingAgentSetupIdsForPrompt(preferredAgentId) {
  var preferred = _modelsCodingAgentPresetById(preferredAgentId);
  var presets = _modelsCodingAgentMissingLiveStatusPresets({ includeDismissed: false });
  if (preferred && !_modelsAgentStatus) presets = [preferred];
  if (preferred && presets.length && !presets.some(function(p) { return p.id === preferred.id; })) {
    var preferredStatus = _modelsCodingAgentStatusFor(preferred);
    if (preferredStatus.state === 'needs-hooks' && !_modelsCodingAgentPromptSuppressed(preferred)) {
      presets.unshift(preferred);
    }
  }
  if (!presets.length && preferred && !_modelsCodingAgentPromptSuppressed(preferred)
      && _modelsCodingAgentStatusFor(preferred).state !== 'outdated') presets = [preferred];
  return presets.map(function(p) { return p.id; });
}

function _maybePromptCodingAgentHookSetupFromAgentsTab() {
  if (!_isModelsRouteActive() || _modelsSectionTab !== 'agents') return;
  if (!_modelsAgentStatus || _modelsAgentStatusLoading || _codingAgentHookSetupDialogOpen) return;
  var ids = _modelsCodingAgentMissingLiveStatusPresets({ includeDismissed: false }).map(function(preset) { return preset.id; });
  if (!ids.length) return;
  var key = ids.join(',');
  if (_codingAgentHookSetupAutoPromptKey === key) return;
  _codingAgentHookSetupAutoPromptKey = key;
  setTimeout(function() {
    if (!_isModelsRouteActive() || _modelsSectionTab !== 'agents' || _codingAgentHookSetupDialogOpen) return;
    showCodingAgentHookSetupDialog(ids, { source: 'agents-tab' });
  }, 0);
}

// `account` is the coding-agent login probe from GET /api/providers/login-state
// (lib/coding-agent-auth: { signedIn: true|false|null, email, plan, reason, detail }).
// It is passed only for the providers that sign in through their own CLI (claude-code,
// codex); every other preset keeps exactly today's behaviour.
function _modelsCodingAgentStatusFor(preset, account) {
  var status = _modelsAgentStatus || {};
  var available = (status.available && status.available.agents && status.available.agents[preset.cli]) || null;
  var hooks = (status.hooks && status.hooks.agents && status.hooks.agents[preset.id]) || null;
  var liveStatusMode = preset.liveStatusMode || 'hooks';
  var hooksSupported = liveStatusMode === 'hooks';
  var cliReady = !!(available && available.available && !available.stale);
  var hookReady = !!(hooks && hooks.installed);
  var hookOutdated = !!(hooks && hooks.state === 'outdated' && !hookReady);
  var signedIn = (account && typeof account.signedIn === 'boolean') ? account.signedIn : null;
  var state = 'missing';
  var label = 'Not found';
  var color = '#e0af68';
  var detail = 'Install or expose the CLI on PATH.';
  if (!_modelsAgentStatus && _modelsAgentStatusLoading) {
    state = 'checking';
    label = 'Checking';
    color = '#7aa2f7';
    detail = 'Reading CLI and hook status.';
  } else if (cliReady && !hooksSupported) {
    state = 'ready';
    label = 'Ready';
    color = '#9ece6a';
    detail = 'CLI detected; CTM tracks this runtime through the managed terminal lifecycle.';
  } else if (cliReady && hookReady) {
    state = 'ready';
    label = 'Ready';
    color = '#9ece6a';
    detail = 'CLI detected and CTM hooks installed.';
  } else if (cliReady && hookOutdated) {
    state = 'outdated';
    label = 'Update live status';
    color = '#e0af68';
    detail = 'CLI detected; the CTM hook entries are out of date. Update them so running, waiting, and done state stay reliable.';
  } else if (cliReady) {
    state = 'needs-hooks';
    label = 'Enable live status';
    color = '#e0af68';
    detail = 'CLI detected; enable CTM hooks for reliable running, waiting, and done state.';
  } else if (available && available.stale) {
    state = 'stale';
    label = 'Path changed';
    color = '#e0af68';
    detail = 'Cached CLI path is stale; refresh detection.';
  } else if (hooksSupported && hooks && hooks.error) {
    state = 'error';
    label = 'Config needs attention';
    color = '#f7768e';
    detail = hooks.error;
  }
  // A CLI that is installed but NOT signed in can never read "Ready" — it sits
  // between "Enable live status" and "Ready". A null probe (unknown, e.g. the probe is
  // limited to the primary instance) is not evidence of a signed-out agent, so it never
  // blocks; the reason travels with the status for the pill's title instead.
  if (signedIn === false && state === 'ready') {
    state = 'signin';
    label = 'Sign in needed';
    color = '#e0af68';
    detail = 'The CLI is installed but not signed in. Use Sign in to open a login tab.';
  }
  return {
    state: state,
    label: label,
    color: color,
    detail: detail,
    cliReady: cliReady,
    hookReady: hooksSupported ? hookReady : cliReady,
    hookOutdated: hookOutdated,
    hooksSupported: hooksSupported,
    liveStatusMode: liveStatusMode,
    path: available && available.path ? available.path : '',
    stale: !!(available && available.stale),
    hookError: hooks && hooks.error ? hooks.error : '',
    signedIn: signedIn,
    accountReason: (account && account.reason) ? account.reason : '',
  };
}

function _modelsCodingAgentSummary() {
  var presets = _modelsCodingAgentPresets();
  if (!_modelsAgentStatus && _modelsAgentStatusLoading) {
    return { value: 'Checking...', detail: 'Claude/Codex/Gemini/OpenCode/Cursor', accent: '#7aa2f7' };
  }
  if (!_modelsAgentStatus) {
    return { value: 'Configure runtimes', detail: 'Claude/Codex/Gemini/OpenCode/Cursor', accent: '#bb9af7' };
  }
  var runningUpgrades = _codingAgentUpgradeVisibleJobs().filter(_codingAgentUpgradeIsRunning).length;
  if (runningUpgrades) {
    return {
      value: runningUpgrades + ' upgrade' + (runningUpgrades === 1 ? '' : 's'),
      detail: 'running for coding agents',
      accent: '#7aa2f7',
    };
  }
  var updates = _modelsCodingAgentUpdateRows().length;
  if (updates) {
    return {
      value: updates + ' update' + (updates === 1 ? '' : 's'),
      detail: 'available for coding agents',
      accent: '#e0af68',
    };
  }
  var ready = presets.filter(function(preset) {
    return _modelsCodingAgentStatusFor(preset, _modelsCodingAgentAccountFor(preset)).state === 'ready';
  }).length;
  var needs = presets.filter(function(preset) {
    var state = _modelsCodingAgentStatusFor(preset).state;
    return state === 'needs-hooks' || state === 'outdated' || state === 'error' || state === 'stale';
  }).length;
  var signin = presets.filter(function(preset) {
    return _modelsCodingAgentStatusFor(preset, _modelsCodingAgentAccountFor(preset)).state === 'signin';
  }).length;
  var missing = presets.filter(function(preset) {
    return _modelsCodingAgentStatusFor(preset).state === 'missing';
  }).length;
  return {
    value: ready + ' ready',
    detail: signin ? (signin + ' need sign-in') : (needs ? (needs + ' need live status') : (missing ? (missing + ' CLI not found') : 'all live status enabled')),
    accent: ready === presets.length ? '#9ece6a' : '#e0af68',
  };
}

function _modelsRefreshAgentStatusUi() {
  if (!_isModelsRouteActive()) return;
  renderModelsUsageDefaults(_modelsLastProviders || [], _modelsLastModels || [], _modelsLastGateways || [], _modelsLastTierData || {}, _modelsLastShadowConfig || {}, _modelsLastScorecard || {});
  renderModelsCodingAgentRoutes(_modelsLastProviders || [], _modelsLastModels || []);
  renderModelsSectionTabs(_modelsLastProviders || [], _modelsLastModels || [], _modelsLastGateways || [], _modelsLastShadowConfig || {}, _modelsLastScorecard || {});
  _modelsApplySectionTabs();
}

function _ensureModelsAgentStatus(force) {
  if (_modelsAgentStatusLoading && _modelsAgentStatusPromise) return _modelsAgentStatusPromise;
  if (_modelsAgentStatus && !force) return Promise.resolve(_modelsAgentStatus);
  if (force) _modelsAgentStatus = null;
  _modelsAgentStatusLoading = true;
  var versionRequest = force
    ? fetch(_modelsApiUrl('/api/models/agent-versions/check'), { method: 'POST' }).then(function(r) { return r.ok ? r.json() : null; }).catch(function(e) { return { error: e.message }; })
    : fetch(_modelsApiUrl('/api/models/agent-versions')).then(function(r) { return r.ok ? r.json() : null; }).catch(function(e) { return { error: e.message }; });
  _modelsAgentStatusPromise = Promise.all([
    fetch(_modelsApiUrl('/api/models/available-agents')).then(function(r) { return r.ok ? r.json() : null; }).catch(function(e) { return { error: e.message }; }),
    fetch(_modelsApiUrl('/api/otel/status')).then(function(r) { return r.ok ? r.json() : null; }).catch(function(e) { return { error: e.message }; }),
    versionRequest,
    _modelsFetchAutoUpdate(),
    // The coding-agent login truth + any open sign-in flow (same fan-out).
    fetch(_modelsApiUrl('/api/providers/login-state'), { cache: 'no-store' }).then(function(r) { return r.ok ? r.json() : null; }).catch(function(e) { return { error: e.message }; }),
  ]).then(function(results) {
    _modelsAutoUpdate = results[3];
    if (results[4] && results[4].providers) _modelsProviderLogin = results[4];
    // This fan-out renders the card itself (below), so remember what it
    // painted — the first poll after a page load must not repaint for nothing.
    _modelsProviderLoginLastRenderKey = _modelsProviderLoginRenderKey(_modelsProviderLogin);
    _modelsCodingAgentMigrateLocalDismissals(results[1]);
    _modelsAgentStatus = {
      available: results[0] || { agents: {} },
      hooks: results[1] || { agents: {} },
      versions: results[2] || { agents: {} },
      loadedAt: Date.now(),
    };
    return _modelsAgentStatus;
  }).finally(function() {
    _modelsAgentStatusLoading = false;
    _modelsAgentStatusPromise = null;
    _modelsRefreshAgentStatusUi();
  });
  _modelsRefreshAgentStatusUi();
  return _modelsAgentStatusPromise;
}

// ── Coding agents: sign in ────────────────────────────
// A provider signs in through its own CLI in a REAL CTM terminal tab: POST
// /api/providers/:id/login opens it, the tab's `claude auth login` /
// `codex login --device-auth` writes the flow record, and the CLI's own
// `claude auth status` / `codex login status` answer is the login truth — the same
// rule the status pill and the Account row use. Everything below is DOM-free except
// the *_Html builders, so the states are unit-testable without a browser.
function _modelsProviderIdForPreset(preset) {
  if (!preset) return '';
  if (preset.id === 'claude-code') return 'claude';
  if (preset.id === 'codex') return 'codex';
  return '';
}

function _modelsProviderLoginEntry(preset) {
  var providerId = _modelsProviderIdForPreset(preset);
  if (!providerId) return null;
  var providers = (_modelsProviderLogin && _modelsProviderLogin.providers) || {};
  return providers[providerId] || null;
}

function _modelsCodingAgentAccountFor(preset) {
  var entry = _modelsProviderLoginEntry(preset);
  return (entry && entry.account) || null;
}

function _modelsProviderLoginFlowFor(preset) {
  var entry = _modelsProviderLoginEntry(preset);
  return (entry && entry.flow) || null;
}

function _modelsProviderLoginFlowIsOpen(flow) {
  return !!flow && _MODELS_PROVIDER_LOGIN_OPEN_STATUSES.indexOf(String(flow.status || '')) >= 0;
}

// The Account row: signed-in email + plan, "Not signed in", or -- when the
// probe could not answer (signedIn === null: non-primary instance, hermetic env,
// timeout, CLI missing) -- plain "Unknown". The probe's machine reason
// ('probe_unavailable', 'cli_missing', ...) is a diagnostic, never user copy: it
// rides in the value's title via _modelsCodingAgentAccountTitle below, exactly
// like the status pill's own title.
function _modelsCodingAgentAccountText(preset) {
  var entry = _modelsProviderLoginEntry(preset);
  var account = (entry && entry.account) || null;
  if (account && account.signedIn === true) {
    var who = account.email ? String(account.email) : 'signed in';
    return account.plan ? (who + ' · ' + account.plan) : who;
  }
  if (account && account.signedIn === false) return 'Not signed in';
  return 'Unknown';
}

// The diagnostic behind an "Unknown" account: which machine reason kept the probe
// from answering, plus the probe's own detail when it has one. Empty when the row
// has nothing to explain (a probe that answered, signed in or not).
function _modelsCodingAgentAccountTitle(preset) {
  var entry = _modelsProviderLoginEntry(preset);
  if (!entry) return 'Login probe: unavailable';
  var account = entry.account || null;
  if (!account) return 'Login probe: no probe';
  if (typeof account.signedIn === 'boolean') return '';
  var reason = account.reason ? String(account.reason) : 'unknown';
  return 'Login probe: ' + reason + (account.detail ? ' — ' + String(account.detail) : '');
}

function _modelsCodingAgentAccountColor(preset) {
  var account = _modelsCodingAgentAccountFor(preset);
  if (account && account.signedIn === true) return '#9ece6a';
  if (account && account.signedIn === false) return '#e0af68';
  return 'var(--fg-dim,#565f89)';
}

// The CLI also opens an automatic
// browser on ITS own machine, so a loopback URL is that machine's link, never one a
// remote (hub / phone) viewer of this card can follow. Both halves of the URL are
// checked — the link host and, when present, the OAuth redirect_uri it carries.
//
// true when `value` parses to a loopback host. A value that is not a URL at all is
// not loopback: it just cannot promote an href (the caller drops it for its scheme).
function _modelsProviderLoginLoopbackHost(value) {
  var hosts = ['localhost', '127.0.0.1', '::1', '[::1]'];
  var host = '';
  try {
    host = new URL(String(value || '')).hostname;
  } catch (e) {
    return false;
  }
  return hosts.indexOf(String(host).toLowerCase()) >= 0;
}

// Only a URL the browser parses as https — and whose host, and redirect_uri host,
// are not loopback — may become an href. The CLI prints this string; the card must
// never turn it into a link of another scheme, nor hand out its own machine's link.
function _modelsProviderLoginUrl(value) {
  try {
    var parsed = new URL(String(value || ''));
    if (parsed.protocol !== 'https:') return '';
    if (_modelsProviderLoginLoopbackHost(parsed.href)) return '';
    var redirect = parsed.searchParams.get('redirect_uri');
    if (redirect && _modelsProviderLoginLoopbackHost(redirect)) return '';
    return parsed.href;
  } catch (e) {
    return '';
  }
}

function _modelsProviderLoginHintStyle() {
  return 'font-size:11px;color:var(--fg-dim,#565f89);';
}

