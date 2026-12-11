// @split-classic-member v3 packages/ctm/public/js/app/models-tab.js 1
// @split-classic-source-sha256 6921029f98e5476adfa16ded327fd015b0e4b422a477b1fbffeb6378cd7a59b0
// public/js/app/models-tab.js — the Models tab shell: state, loaders and section switching.
// MOVED verbatim out of index.html's inline <script> (the '=== Models Tab ===' section): plain classic script,
// same globals, same load order (runs before the inline blob; every top-level statement here is a literal `var`).
// Deliberately NOT strict mode — the inline blob it came from is sloppy-mode and the move must not change semantics.
// === Models Tab ===
var _modelsRegistryFilter = '';
var _modelsExpandedProviders = new Set();
var _modelsCatalogExpanded = true;
var _modelsRetryTimer = null;
var _modelsRetryCount = 0;
var _modelsHasRenderedCatalog = false;
var _modelsLoadSeq = 0;
var _modelsCatalogLoading = false;
var _modelsScorecardLoading = false;
var _modelsLastProviders = [];
var _modelsLastModels = [];
var _modelsLastHealth = {};
var _modelsLastGateways = [];
var _modelsLastTaskDefaults = { defaults: [] };
var _modelsLastRoutingPolicy = null;
var _modelsRoutingPolicyError = '';
var _modelsRoutingPolicyRequestSeq = 0;
var _modelsRoutingEditorOpen = false;
var _modelsRoutingEditorRoutes = null;
var _modelsRoutingEditorAvailable = null;
var _modelsRoutingEditorSearch = '';
var _modelsRoutingEditorDragIndex = null;
var _modelsRoutingEditorDropTarget = null;
var _modelsCatalogHealthBySource = { overview: null, registry: null };
var _modelsCatalogProgress = '';
var _modelsLastTierData = null;
var _modelsLastPromotionLog = [];
var _modelsLastTrainingReview = { results: [], total: 0 };
var _modelsLastShadowConfig = { shadow: { enabled: false }, counts: {} };
var _modelsLastScorecard = { scorecard: [], benchmarks: [], benchmarkCoverage: null };
var _modelsOverviewState = { source: 'unknown', stale: false, refreshing: false, memda: null, cache: null };
var _modelsOperationsLoadSeq = 0;
var _modelsOperationsLoadedKey = '';
var _modelsOperationsLoadInFlight = null;
var _modelsRoutingPolicyLoadInFlight = null;
var _scorecardSectionObserver = null; // lazy-loads the heavy scorecard on scroll-into-view
var _modelsRegistryLoadInFlight = null;
var _modelsRegistryLoaded = false;
var _modelsLastSessionCatalog = { models: [], providers: [], counts: {} };
var _modelsSessionCatalogLoadInFlight = null;
var _modelsSessionCatalogLoaded = false;
var _modelsSessionCatalogAttempted = false;
var _modelsLoadInFlight = null;
var _modelsSectionTab = localStorage.getItem('ctm_models_section_tab') || 'providers';
var _modelsAgentStatus = null;
var _modelsAgentStatusLoading = false;
var _modelsAgentStatusPromise = null;
// The
// coding-agent login truth + any open sign-in flow, from GET /api/providers/login-state
// (fetched with the same fan-out as _modelsAgentStatus above). The sign-in POLL is a
// 2 s setTimeout while a flow is open — never an interval, and it stops itself as soon
// as no flow is open, so an idle models page costs nothing.
var _modelsProviderLogin = null;
// The last
// login-state payload read for a REMOTE machine (keyed by instance id) — the Machines page's
// machine-scoped poll keeps its box's truth here, deliberately apart from _modelsProviderLogin so a
// box's sign-in state can never be painted as this machine's own card.
var _modelsProviderLoginMachines = {};
// The last payload fingerprint the card was painted from. The 2 s poll
// re-reads login-state every tick, but the probe only moves `account.checkedAt`
// between ticks — repainting for that alone rebuilt the whole section (and with it
// the code box the user was typing into) every 2 s. See _modelsProviderLoginRenderKey.
var _modelsProviderLoginLastRenderKey = '';
var _modelsProviderLoginPollTimer = null;
var _modelsProviderLoginPolling = false;
var _MODELS_PROVIDER_LOGIN_OPEN_STATUSES = ['starting', 'running', 'awaiting_user'];
var _MODELS_PROVIDER_LOGIN_POLL_MS = 2000;
// The
// "Delegated Workers" group's proxy-health pill + skills-install row status,
// fetched once and cached the same way _modelsAgentStatus is above.
var _delegatedWorkerStatus = null;
var _delegatedWorkerStatusLoading = false;
var _delegatedWorkerStatusPromise = null;
var _codingAgentHookSetupDialogOpen = false;
var _codingAgentHookSetupPendingKey = '';
var _codingAgentHookSetupAutoPromptKey = '';
var _codingAgentHookSetupPresets = [];
var _codingAgentUpgradeDialogOpen = false;
var _codingAgentUpgradeDialogMode = '';
var _codingAgentUpgradeDialogJobId = '';
var _codingAgentUpgradeDialogJobIds = [];
var _codingAgentUpgradeDialogPendingAgentIds = [];
// Agents the batch POSTs refused with a 409 — the dialog offers them the confirm dialog.
var _codingAgentUpgradeDialogLiveConfirmIds = [];
var _codingAgentUpgradeDialogFailures = [];
var _codingAgentUpgradeDialogTotal = 0;
var _codingAgentUpgradeJobs = {};
var _codingAgentUpgradePollTimer = null;
var _codingAgentUpgradeJobsLoadedAt = 0;
var _codingAgentUpgradeJobsPromise = null;
var _modelsSetupProvidersState = { providers: [], default_provider: '', loaded: false, loading: false, error: '' };
var _modelsSetupProvidersLoadInFlight = null;

var _scorecardDays = 7;
var _trainingReviewPage = 1;
var _trainingReviewFilters = { verdict: '', model: '', taskType: '' };
var _routingWorkflows = [];
var _routingWorkflowView = 'library';
var _routingWorkflowId = '';
var _routingWorkflowPill = 'workflows';
var _routingWorkflowInsights = null;
var _routingWorkflowSuggestions = [];
var _routingSuggestionHistory = [];
var _routingBanditHistory = [];
var _routingBanditReadiness = null;
var _routingLaunchState = null;
// The "Helper rules" pill's read model — the Memda cell list and
// the one-line error the panel shows instead of an alert.
var _helperRulesCells = null;
var _helperRulesError = null;

// AI Providers → Usage tab: token/cost consumption for the default model, split by
// process (Memda chat vs CTM) and kept separate from the coding-agent model.
var _modelsUsageSummary = null;        // last /api/models/usage-summary payload
var _modelsUsageWindow = localStorage.getItem('ctm_models_usage_window') || '30d';
var _modelsUsageLoading = false;
var _modelsUsageError = '';
var _modelsUsageLoadInFlight = null;
var _modelsUsageLoadedWindow = '';
var _modelsUsageAutoRefreshTimer = null;
var _MODELS_USAGE_WINDOWS = [
  { id: 'today', label: 'Today' },
  { id: '7d', label: '7d' },
  { id: '30d', label: '30d' },
  { id: 'all', label: 'All' },
];

function _scorecardDaysParam() {
  return _scorecardDays === 'all' ? 'all' : String(parseInt(_scorecardDays, 10) || 7);
}

function _scorecardRangeLabel(value) {
  return value === 'all' ? 'All' : String(parseInt(value, 10) || 7) + 'd';
}

function _setScorecardRange(value) {
  _scorecardDays = value === 'all' ? 'all' : (parseInt(value, 10) || 7);
  _modelsOperationsLoadedKey = '';
  showModelsPanel();
}

function _modelsApiUrl(pathname) {
  return pathname + (pathname.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(state.token || '');
}

function _clearModelsRetry() {
  if (_modelsRetryTimer) {
    clearTimeout(_modelsRetryTimer);
    _modelsRetryTimer = null;
  }
}

function _isModelsRouteActive() {
  return location.hash === '#models' || location.hash === '#/models';
}

function _modelsLoadIsCurrent(seq) {
  return seq === _modelsLoadSeq && _isModelsRouteActive();
}

function _modelsValidSectionTab(tab) {
  return ['providers', 'usage', 'gateways', 'agents', 'routing', 'operations', 'catalog'].indexOf(tab) >= 0 ? tab : 'providers';
}

function _modelsSectionTabForTarget(id) {
  if (id === 'models-usage-section') return 'usage';
  if (id === 'models-gateways-section' || id === 'models-gateway-card') return 'gateways';
  if (id === 'models-coding-agents-section') return 'agents';
  if (id === 'models-routing-section' || id === 'models-routing-workflows' || id === 'models-route-groups' || id === 'models-task-routes') return 'routing';
  if (id === 'models-operations-section' || id === 'models-operations-header' || id === 'models-shadow-config' || id === 'models-tier-matrix' || id === 'models-scorecard-dashboard' || id === 'models-promotion-log' || id === 'models-training-review') return 'operations';
  if (id === 'models-registry-table') return 'catalog';
  return 'providers';
}

function _modelsSectionNodesForTab(tab) {
  var idsByTab = {
    gateways: ['models-gateways-section'],
    providers: ['models-usage-defaults-section', 'models-provider-access-header', 'models-providers-grid'],
    usage: ['models-usage-section'],
    agents: ['models-coding-agents-section'],
    routing: ['models-routing-section'],
    operations: ['models-operations-section', 'models-training-review'],
    catalog: ['models-registry-table'],
  };
  return (idsByTab[tab] || []).map(function(id) { return document.getElementById(id); }).filter(Boolean);
}

function _modelsApplySectionTabs() {
  _modelsSectionTab = _modelsValidSectionTab(_modelsSectionTab);
  ['gateways', 'providers', 'usage', 'agents', 'routing', 'operations', 'catalog'].forEach(function(tab) {
    _modelsSectionNodesForTab(tab).forEach(function(node) {
      node.style.display = tab === _modelsSectionTab ? '' : 'none';
    });
  });
  document.querySelectorAll('[data-models-search-bar]').forEach(function(bar) {
    bar.style.display = ['providers', 'catalog'].indexOf(_modelsSectionTab) >= 0 ? 'flex' : 'none';
  });
  var tabs = document.querySelectorAll('[data-models-section-tab]');
  tabs.forEach(function(btn) {
    var active = btn.dataset.modelsSectionTab === _modelsSectionTab;
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
    btn.style.background = active ? 'var(--accent,#7aa2f7)' : 'transparent';
    btn.style.color = active ? '#1a1b26' : 'var(--fg-dim,#565f89)';
    btn.style.borderColor = active ? 'var(--accent,#7aa2f7)' : 'transparent';
  });
}

function _modelsSetSectionTab(tab, shouldScroll) {
  _modelsSectionTab = _modelsValidSectionTab(tab);
  localStorage.setItem('ctm_models_section_tab', _modelsSectionTab);
  _modelsApplySectionTabs();
  if (_modelsSectionTab === 'catalog' && _modelsCatalogDirty && (_modelsLastModels || []).length) {
    _modelsCatalogDirty = false;
    renderModelRegistry(_modelsLastModels || []);
  }
  if (['catalog', 'operations', 'routing', 'agents'].indexOf(_modelsSectionTab) >= 0) {
    _ensureModelsRegistryLoaded(_modelsLoadSeq);
  }
  if (_modelsSectionTab === 'operations') {
    _ensureModelsOperationsLoaded(_modelsLoadSeq);
  }
  if (_modelsSectionTab === 'routing') { _loadRoutingWorkflows(); _loadRouteGroups(); }
  if (_modelsSectionTab === 'usage') {
    _ensureModelsUsageLoaded(_modelsLoadSeq, false);
    _modelsUsageStartAutoRefresh();
  } else {
    _modelsUsageStopAutoRefresh();
  }
  if (!shouldScroll) return;
  var firstNode = _modelsSectionNodesForTab(_modelsSectionTab)[0];
  if (firstNode) firstNode.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function _modelsPayloadList(payload, key) {
  if (Array.isArray(payload)) return payload;
  var candidates = [payload, payload && payload.data, payload && payload.json];
  for (var i = 0; i < candidates.length; i++) {
    var candidate = candidates[i];
    if (!candidate || typeof candidate !== 'object') continue;
    if (Object.prototype.hasOwnProperty.call(candidate, key)) {
      return Array.isArray(candidate[key]) ? candidate[key] : null;
    }
  }
  return null;
}

async function _fetchModelsJson(pathname, options) {
  options = options || {};
  var timeoutMs = Number(options.timeoutMs);
  if (!Number.isFinite(timeoutMs) && typeof window !== 'undefined') {
    timeoutMs = Number(window.__CTM_MODELS_FETCH_TIMEOUT_MS);
  }
  if (!Number.isFinite(timeoutMs)) timeoutMs = 15000;
  var controller = null;
  var timeoutId = null;
  var fetchOptions = {};
  if (timeoutMs > 0 && typeof AbortController !== 'undefined') {
    controller = new AbortController();
    fetchOptions.signal = controller.signal;
    timeoutId = setTimeout(function() {
      try { controller.abort(); } catch (_) {}
    }, timeoutMs);
  }
  var response = null;
  var text = '';
  var payload = null;
  try {
    response = await fetch(_modelsApiUrl(pathname), fetchOptions);
    text = await response.text();
  } catch (e) {
    if (timeoutId) clearTimeout(timeoutId);
    var requestError = new Error(e && e.name === 'AbortError'
      ? 'Model API request timed out while loading ' + pathname
      : 'Model API request failed while loading ' + pathname + ': ' + ((e && e.message) || e || 'unknown error'));
    requestError.cause = e;
    requestError.status = 0;
    requestError.retryable = true;
    throw requestError;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
  try {
    payload = text ? JSON.parse(text) : {};
  } catch (e) {
    var parseError = new Error('Model API returned invalid JSON');
    parseError.cause = e;
    parseError.status = response.status;
    parseError.retryable = response.status >= 500 || response.status === 0;
    throw parseError;
  }
  if (!response.ok) {
    var message = (payload && payload.error) ? payload.error : ('Model API returned HTTP ' + response.status);
    var error = new Error(message);
    error.status = response.status;
    error.payload = payload;
    error.retryable = response.status === 0 || response.status === 408 || response.status === 429 || response.status >= 500;
    throw error;
  }
  if (options.listKey) {
    var list = _modelsPayloadList(payload, options.listKey);
    if (!list) {
      var shapeError = new Error('Model API response is missing ' + options.listKey);
      shapeError.status = response.status;
      shapeError.payload = payload;
      shapeError.retryable = true;
      throw shapeError;
    }
  }
  return payload || {};
}

function _modelCatalogHealthFromPayloads(payloads) {
  var warnings = [];
  (payloads || []).forEach(function(payload) {
    if (!payload || typeof payload !== 'object') return;
    var list = payload.catalog_warnings || (payload.data && payload.data.catalog_warnings) || [];
    var payloadWarnings = [];
    if (Array.isArray(list)) {
      list.forEach(function(warning) {
        if (warning && warnings.length + payloadWarnings.length < 8) payloadWarnings.push(warning);
      });
    }
    var degraded = payload.catalog_status && payload.catalog_status !== 'ok';
    if (!payloadWarnings.length && degraded) payloadWarnings.push({ message: 'Model registry returned a degraded catalog response.' });
    payloadWarnings.forEach(function(warning) { warnings.push(warning); });
  });
  return warnings.length
    ? { status: 'partial', warnings: warnings }
    : { status: 'ok', warnings: [] };
}

// Each source (overview, registry) keeps its own catalog health; the banner shows the merge of them.
function _modelsCatalogWarningsText(warnings) {
  var messages = warnings.map(function(warning) { return warning.message || 'Model registry is partially unavailable.'; });
  var text = messages.slice(0, 3).map(escHtml).join(' ');
  return messages.length > 3 ? text + ' +' + (messages.length - 3) + ' more' : text;
}

function _modelsSetCatalogHealth(source, payloads) {
  _modelsCatalogHealthBySource[source] = payloads ? _modelCatalogHealthFromPayloads(payloads) : null;
}

function _modelsMergedCatalogHealth() {
  var warnings = [];
  var seen = {};
  Object.keys(_modelsCatalogHealthBySource).forEach(function(source) {
    var health = _modelsCatalogHealthBySource[source];
    if (!health) return;
    (health.warnings || []).forEach(function(warning) {
      var key = String(warning.code) + '|' + String(warning.message);
      if (seen[key]) return;
      seen[key] = true;
      warnings.push(warning);
    });
  });
  return { status: warnings.length ? 'partial' : 'ok', warnings: warnings };
}

function _modelsApplyOverviewPayload(payload) {
  payload = payload || {};
  var providers = _modelsPayloadList(payload, 'providers') || [];
  var modelListOmitted = !!(payload.cache && payload.cache.model_list_omitted);
  var models = modelListOmitted ? (_modelsLastModels || []) : (_modelsPayloadList(payload, 'models') || []);
  var gateways = _modelsPayloadList(payload, 'gateways') || [];
  _modelsLastProviders = providers;
  if (!modelListOmitted) {
    _modelsLastModels = models;
    _modelsRegistryLoaded = models.length > 0;
    _modelsLastSessionCatalog = { models: [], providers: [], counts: {} };
    _modelsSessionCatalogLoaded = false;
    _modelsSessionCatalogAttempted = false;
  }
  _modelsLastGateways = gateways;
  _modelsLastHealth = payload.health || {};
  _modelsLastTierData = payload.tier_defaults || payload.tierDefaults || {};
  _modelsLastTaskDefaults = payload.defaults || { defaults: [] };
  var routingPolicy = payload.routing_policy || payload.routingPolicy || null;
  if (routingPolicy) {
    _modelsLastRoutingPolicy = routingPolicy;
    _modelsRoutingPolicyError = '';
  }
  _modelsLastShadowConfig = payload.shadow_config || payload.shadowConfig || { shadow: { enabled: false }, counts: {} };
  _modelsOverviewState = {
    source: payload.source || 'live',
    stale: !!payload.stale,
    refreshing: !!payload.refreshing,
    memda: payload.memda || payload.memda || null,
    cache: payload.cache || null,
  };
  _modelsSetCatalogHealth('overview', [payload]);
  return { providers: providers, models: models, gateways: gateways };
}

function _modelsCanUseLiveMemda() {
  return !_modelsOverviewState.memda || _modelsOverviewState.memda.reachable === true;
}

function _modelsRenderFromCurrentState(options) {
  options = options || {};
  var catalogLoading = !!options.catalogLoading;
  renderModelsHeader(_modelsLastProviders || [], _modelsLastModels || [], { catalogLoading: catalogLoading });
  renderModelsUsageDefaults(_modelsLastProviders || [], _modelsLastModels || [], _modelsLastGateways || [], _modelsLastTierData || {}, _modelsLastShadowConfig || {}, _modelsLastScorecard || {});
  renderModelsCodingAgentRoutes(_modelsLastProviders || [], _modelsLastModels || []);
  renderModelsSectionTabs(_modelsLastProviders || [], _modelsLastModels || [], _modelsLastGateways || [], _modelsLastShadowConfig || {}, _modelsLastScorecard || {});
  renderModelGateways(_modelsLastGateways || []);
  renderModelProviderAccessHeader(_modelsLastProviders || [], _modelsLastModels || [], _modelsLastHealth || {}, _modelsLastGateways || []);
  renderModelProviders(_modelsLastProviders || [], _modelsLastModels || [], _modelsLastHealth || {}, _modelsLastGateways || [], { catalogLoading: catalogLoading });
  renderModelOperationsHeader(_modelsLastShadowConfig || {}, _modelsLastTierData || {}, _modelsLastScorecard || {});
  renderTaskRouteOverrides(_modelsLastProviders || [], _modelsLastRoutingPolicy || null);
  renderPromotionLog(_modelsLastPromotionLog || []);
  renderTrainingReview(_modelsLastTrainingReview || { results: [], total: 0 });
  renderShadowConfig(_modelsLastShadowConfig || { shadow: { enabled: false }, counts: {} }, _modelsLastModels || []);
  if ((_modelsLastModels || []).length) renderModelRegistry(_modelsLastModels || []);
  else if (catalogLoading) renderModelsSectionLoading('models-registry-table', 'Model Catalog', _modelsCatalogLoadingText());
  else renderModelRegistry([]);
  renderModelsUsage();
  if (_modelsOperationsLoadedKey) {
    renderScorecardDashboard(_modelsLastScorecard.scorecard || [], _modelsLastModels || [], _modelsLastScorecard.benchmarks || [], _modelsLastScorecard.benchmarkCoverage || null);
  } else if (_modelsScorecardLoading) {
    renderModelsSectionLoading('models-scorecard-dashboard', 'Scorecard', 'Loading benchmark and routing results...');
  } else if (_modelsSectionTab === 'operations') {
    renderModelsSectionLoading('models-scorecard-dashboard', 'Scorecard', 'Loads automatically when this section scrolls into view.');
  } else {
    renderModelsSectionLoading('models-scorecard-dashboard', 'Scorecard', 'Open Model Operations to load benchmark and routing results.');
  }
  _modelsApplySectionTabs();
}

function _modelsOverviewUrl(options) {
  options = options || {};
  return (options.force || options.live)
    ? '/api/models/overview?refresh=1'
    : '/api/models/overview?summary=1';
}

function _modelsRefreshOverviewInBackground(loadSeq) {
  _fetchModelsJson('/api/models/overview?live=1&summary=1').then(function(liveOverview) {
    if (!_modelsLoadIsCurrent(loadSeq)) return;
    _modelsApplyOverviewPayload(liveOverview);
    _modelsCatalogLoading = !(_modelsLastModels || []).length;
    _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
  }).catch(function(e) {
    // A failed live refresh keeps the cached view on screen; the next panel load asks again.
    console.warn('[models] live overview refresh failed; keeping the cached view:', e && e.message ? e.message : e);
  });
  // Prefetch the usage summary so the Usage overview chip shows a real total even
  // before the tab is opened. Best-effort; failures are swallowed by the loader.
  _ensureModelsUsageLoaded(loadSeq, false);
}

// The last "N of M" survives an unrelated re-render until the load ends.
function _modelsCatalogLoadingText() {
  return _modelsCatalogProgress ? 'Loading model catalog\u2026 ' + _modelsCatalogProgress : 'Loading model catalog...';
}

function _ensureModelsRegistryLoaded(loadSeq) {
  if (_modelsRegistryLoaded) return Promise.resolve(_modelsLastModels || []);
  if (_modelsRegistryLoadInFlight) return _modelsRegistryLoadInFlight;
  _modelsCatalogLoading = true;
  _modelsCatalogProgress = '';
  renderModelsSectionLoading('models-registry-table', 'Model Catalog', _modelsCatalogLoadingText());
  var seq = loadSeq || _modelsLoadSeq;
  var request = fetchAllModelPages('/api/models/registry', { onProgress: function(loaded, total) {
    if (_modelsRegistryLoadInFlight !== request || !_modelsLoadIsCurrent(seq)) return;
    _modelsCatalogProgress = loaded + ' of ' + total;
    renderModelsSectionLoading('models-registry-table', 'Model Catalog', _modelsCatalogLoadingText());
  } }).then(function(res) {
    // Superseded means a forced refresh replaced this request, not that the page-load sequence moved on.
    if (_modelsRegistryLoadInFlight !== request) return [];
    var models = res.items.slice().sort(function(a, b) {
      return String(a.provider_name || '').localeCompare(String(b.provider_name || '')) || String(a.display_name || '').localeCompare(String(b.display_name || ''));
    });
    _modelsLastModels = models;
    _modelsRegistryLoaded = true;
    _modelsCatalogLoading = false;
    _modelsSetCatalogHealth('registry', [{ catalog_status: res.catalog_status, catalog_warnings: res.catalog_warnings }]);
    _modelsCatalogProgress = '';
    if (_isModelsRouteActive()) _modelsRenderFromCurrentState({ catalogLoading: false });
    return models;
  }).catch(function(e) {
    if (_modelsRegistryLoadInFlight !== request) return [];
    _modelsCatalogLoading = false;
    _modelsCatalogProgress = '';
    _modelsSetCatalogHealth('registry', [{ catalog_warnings: [{ message: (e && e.message) || 'Model catalog failed to load.' }] }]);
    if (_isModelsRouteActive()) _modelsRenderFromCurrentState({ catalogLoading: false });
    return [];
  }).finally(function() {
    if (_modelsRegistryLoadInFlight === request) {
      _modelsRegistryLoadInFlight = null;
      _modelsCatalogProgress = '';
    }
  });
  _modelsRegistryLoadInFlight = request;
  return request;
}

function _applyModelsSessionCatalogPayload(res) {
  // res is fetchAllModelPages' result: every page's models, plus the first page's whole-catalog fields.
  var first = (res && res.first) || {};
  _modelsLastSessionCatalog = {
    source: first.source || 'catalog',
    generated_at: first.generated_at || first.generatedAt || '',
    models: (res && res.items) || [],
    providers: _modelsPayloadList(first, 'providers') || [],
    counts: first.counts || {},
  };
  _modelsSessionCatalogLoaded = true;
  _modelsSessionCatalogAttempted = true;
  return _modelsLastSessionCatalog;
}

function _ensureModelsSessionCatalogLoaded(loadSeq, options) {
  options = options || {};
  var force = !!options.force;
  if (_modelsSessionCatalogLoaded && !force) return Promise.resolve(_modelsLastSessionCatalog || { models: [] });
  if (_modelsSessionCatalogAttempted && !force) return Promise.resolve(_modelsLastSessionCatalog || { models: [] });
  if (_modelsSessionCatalogLoadInFlight && !force) return _modelsSessionCatalogLoadInFlight;
  _modelsSessionCatalogAttempted = true;
  _modelsSessionCatalogLoadInFlight = fetchAllModelPages('/api/models/coding-catalog', { restartOnInvalidToken: true }).then(function(catalogRes) {
    if (!_modelsLoadIsCurrent(loadSeq || _modelsLoadSeq)) return _modelsLastSessionCatalog || { models: [] };
    return _applyModelsSessionCatalogPayload(catalogRes);
  }).catch(function() {
    if (!_modelsLoadIsCurrent(loadSeq || _modelsLoadSeq)) return _modelsLastSessionCatalog || { models: [] };
    _modelsSessionCatalogLoaded = false;
    return _modelsLastSessionCatalog || { models: [] };
  }).finally(function() {
    _modelsSessionCatalogLoadInFlight = null;
  });
  return _modelsSessionCatalogLoadInFlight;
}

function _modelsOperationsKey() {
  return String(_scorecardDaysParam()) + ':' + String(_trainingReviewPage) + ':' +
    String(_trainingReviewFilters.verdict || '') + ':' +
    String(_trainingReviewFilters.model || '') + ':' +
    String(_trainingReviewFilters.taskType || '');
}

function _ensureModelsRoutingPolicyLoaded(loadSeq, options) {
  options = options || {};
  if (_modelsRoutingPolicyLoadInFlight && !options.force) return _modelsRoutingPolicyLoadInFlight;
  var requestSeq = ++_modelsRoutingPolicyRequestSeq;
  var requestPromise = _fetchModelsJson('/api/models/routing-policy').then(function(policyRes) {
    if (requestSeq !== _modelsRoutingPolicyRequestSeq || !_modelsLoadIsCurrent(loadSeq || _modelsLoadSeq)) return _modelsLastRoutingPolicy || null;
    _modelsLastRoutingPolicy = policyRes || null;
    _modelsRoutingPolicyError = '';
    return _modelsLastRoutingPolicy;
  }).catch(function(e) {
    if (requestSeq === _modelsRoutingPolicyRequestSeq && _modelsLoadIsCurrent(loadSeq || _modelsLoadSeq)) {
      _modelsRoutingPolicyError = (e && e.message) || 'Fallback policy failed to load.';
    }
    return _modelsLastRoutingPolicy || null;
  });
  var finalPromise = requestPromise.finally(function() {
    if (_modelsRoutingPolicyLoadInFlight === finalPromise) _modelsRoutingPolicyLoadInFlight = null;
  });
  _modelsRoutingPolicyLoadInFlight = finalPromise;
  return finalPromise;
}

// Opening Model Operations paints Routing & Fallback + Task Overrides immediately
// (they render off already-loaded routing-policy/defaults via
// _modelsRenderFromCurrentState — no longer gated behind the heavy scorecard).
// The 5k-row Scorecard is deferred until its section scrolls into view.
function _ensureModelsOperationsLoaded(loadSeq) {
  _ensureModelsRoutingPolicyLoaded(loadSeq).then(function() {
    if (_modelsLoadIsCurrent(loadSeq || _modelsLoadSeq)) {
      _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
    }
  });
  _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
  _observeScorecardSection(loadSeq);
  return Promise.resolve();
}

function _observeScorecardSection(loadSeq) {
  if (_modelsOperationsLoadedKey === _modelsOperationsKey()) return; // already loaded
  var el = document.getElementById('models-scorecard-dashboard');
  if (!el) return;
  if (typeof IntersectionObserver === 'undefined') { _ensureScorecardLoaded(loadSeq); return; }
  if (_scorecardSectionObserver) { try { _scorecardSectionObserver.disconnect(); } catch (_) {} }
  _scorecardSectionObserver = new IntersectionObserver(function(entries) {
    if (!entries.some(function(e) { return e.isIntersecting; })) return;
    try { _scorecardSectionObserver.disconnect(); } catch (_) {}
    _scorecardSectionObserver = null;
    _ensureScorecardLoaded(loadSeq);
  }, { rootMargin: '300px' });
  _scorecardSectionObserver.observe(el);
}

// Lazily load the heavy scorecard (+ promotion log + training reviews). The
// backend now answers the scorecard with a single GROUP BY, and routing/fallback
// never wait on it.
function _ensureScorecardLoaded(loadSeq) {
  var key = _modelsOperationsKey();
  if (_modelsOperationsLoadedKey === key) return Promise.resolve();
  if (_modelsOperationsLoadInFlight) return _modelsOperationsLoadInFlight;
  var operationsSeq = ++_modelsOperationsLoadSeq;
  _modelsScorecardLoading = true;
  renderModelsSectionLoading('models-scorecard-dashboard', 'Scorecard', 'Loading benchmark and routing results...');
  _modelsOperationsLoadInFlight = Promise.all([
    _fetchModelsJson('/api/models/scorecard?days=' + encodeURIComponent(_scorecardDaysParam())).catch(function() {
      return { scorecard: [], benchmarks: [], benchmarkCoverage: null };
    }),
    _fetchModelsJson('/api/models/promotion-log?limit=10').catch(function() {
      return { log: [] };
    }),
    _fetchModelsJson('/api/models/training-reviews?page=' + _trainingReviewPage).catch(function() {
      return { results: [], total: 0 };
    }),
  ]).then(function(results) {
    if (operationsSeq !== _modelsOperationsLoadSeq || !_modelsLoadIsCurrent(loadSeq || _modelsLoadSeq)) return;
    _modelsScorecardLoading = false;
    _modelsLastScorecard = results[0] || { scorecard: [], benchmarks: [], benchmarkCoverage: null };
    _modelsLastPromotionLog = (results[1] && results[1].log) || [];
    _modelsLastTrainingReview = results[2] || { results: [], total: 0 };
    _modelsOperationsLoadedKey = key;
    // Re-render from state: scorecard dashboard now paints (key is set) and the
    // header/tabs pick up the populated scoreData. Routing/fallback are unaffected.
    _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
  }).finally(function() {
    if (operationsSeq === _modelsOperationsLoadSeq) _modelsOperationsLoadInFlight = null;
  });
  return _modelsOperationsLoadInFlight;
}

function _modelsRetryDelayMs() {
  return Math.min(10000, 1500 * Math.pow(2, Math.min(_modelsRetryCount, 3)));
}

function _scheduleModelsRetry(delayMs) {
  _clearModelsRetry();
  if (!delayMs) return;
  _modelsRetryTimer = setTimeout(function() {
    _modelsRetryTimer = null;
    if (!_isModelsRouteActive()) return;
    showModelsPanel({ retry: true });
  }, delayMs);
}

function renderModelsLoadState(kind, message, detail, retryDelayMs) {
  var header = document.getElementById('models-header');
  var gateways = document.getElementById('models-gateways-section');
  var usageDefaults = document.getElementById('models-usage-defaults-section');
  var codingAgents = document.getElementById('models-coding-agents-section');
  var sectionTabs = document.getElementById('models-section-tabs');
  var providerAccessHeader = document.getElementById('models-provider-access-header');
  var operationsHeader = document.getElementById('models-operations-header');
  var grid = document.getElementById('models-providers-grid');
  if (!header || !grid) return;
  var isError = kind === 'error';
  var subtitle = isError ? 'AI provider catalog temporarily unavailable' : 'Loading AI providers...';
  var h = '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:20px;">' +
    '<div>' +
      '<h2 style="margin:0 0 4px;font-size:1.3em;color:var(--fg,#c0caf5);">AI Providers</h2>' +
      '<span style="color:var(--fg-dim,#565f89);font-size:12px;">' + escHtml(subtitle) + '</span>' +
    '</div>' +
    '<div style="display:flex;gap:8px;align-items:center;">' +
      '<button id="models-add-provider-btn" style="padding:6px 14px;border-radius:6px;background:var(--accent,#7aa2f7);color:#1a1b26;border:none;cursor:pointer;font-weight:600;font-size:13px;white-space:nowrap;">+ Add Provider</button>' +
    '</div>' +
  '</div>';
  var retryText = retryDelayMs ? 'Retrying in ' + Math.ceil(retryDelayMs / 1000) + 's.' : '';
  var body = '<div style="border:1px solid var(--border,#414868);background:var(--bg-card,#24283b);border-radius:8px;padding:16px;color:var(--fg,#c0caf5);">' +
    '<div style="font-weight:600;margin-bottom:6px;">' + escHtml(message || subtitle) + '</div>' +
    (detail ? '<div style="font-size:12px;color:var(--fg-dim,#565f89);line-height:1.45;margin-bottom:10px;">' + escHtml(detail) + '</div>' : '') +
    (retryText ? '<div style="font-size:12px;color:#e0af68;margin-bottom:10px;">' + escHtml(retryText) + '</div>' : '') +
    '<button id="models-retry-btn" style="padding:6px 12px;border-radius:6px;border:1px solid var(--border,#414868);background:transparent;color:var(--fg,#c0caf5);cursor:pointer;font-size:12px;">Retry now</button>' +
  '</div>';
  header.innerHTML = DOMPurify.sanitize(h, { ADD_ATTR: ['style'] });
  if (gateways) gateways.innerHTML = '';
  if (usageDefaults) usageDefaults.innerHTML = '';
  if (codingAgents) codingAgents.innerHTML = '';
  if (sectionTabs) sectionTabs.innerHTML = '';
  if (providerAccessHeader) providerAccessHeader.innerHTML = '';
  if (operationsHeader) operationsHeader.innerHTML = '';
  ['models-task-routes', 'models-shadow-config', 'models-tier-matrix', 'models-scorecard-dashboard', 'models-promotion-log', 'models-registry-table', 'models-training-review'].forEach(function(id) {
    var node = document.getElementById(id);
    if (node) node.innerHTML = '';
  });
  grid.innerHTML = DOMPurify.sanitize(body, { ADD_ATTR: ['style'] });
  var addBtn = document.getElementById('models-add-provider-btn');
  if (addBtn) addBtn.addEventListener('click', function() { showAddProviderDialog(); });
  var retryBtn = document.getElementById('models-retry-btn');
  if (retryBtn) retryBtn.addEventListener('click', function() {
    _modelsRetryCount = 0;
    showModelsPanel();
  });
}

function renderModelsSectionLoading(id, title, message) {
  var el = document.getElementById(id);
  if (!el) return;
  var h = '<div style="border:1px solid var(--border,#414868);background:var(--bg-card,#24283b);border-radius:8px;padding:12px 14px;">' +
    '<div style="font-size:13px;font-weight:600;color:var(--fg,#c0caf5);margin-bottom:4px;">' + escHtml(title || 'Loading') + '</div>' +
    '<div style="font-size:12px;color:var(--fg-dim,#565f89);">' + escHtml(message || 'Loading...') + '</div>' +
  '</div>';
  el.innerHTML = DOMPurify.sanitize(h, { ADD_ATTR: ['style'] });
}

function showModelsPanel(options) {
  options = options || {};
  activateTab('models');
  if (_modelsLoadInFlight && !options.force && !options.retry) {
    return _modelsLoadInFlight;
  }
  const loadPromise = _loadModelsPanel(options);
  _modelsLoadInFlight = loadPromise;
  loadPromise.finally(function() {
    if (_modelsLoadInFlight === loadPromise) _modelsLoadInFlight = null;
  });
  return loadPromise;
}

async function _loadModelsPanel(options) {
  options = options || {};
  _clearModelsRetry();
  var loadSeq = ++_modelsLoadSeq;
  if (!options.retry) _modelsRetryCount = 0;
  if (!_modelsHasRenderedCatalog) {
    renderModelsLoadState('loading', 'Loading AI providers...', 'CTM is reading the last known provider catalog and refreshing Memda in the background.', 0);
  }
  try {
    const overviewRes = await _fetchModelsJson(_modelsOverviewUrl(options), { listKey: 'providers' });
    if (!_modelsLoadIsCurrent(loadSeq)) return;
    var overview = _modelsApplyOverviewPayload(overviewRes);
    _modelsRetryCount = 0;
    _modelsHasRenderedCatalog = true;
    _modelsCatalogLoading = false;
    _modelsScorecardLoading = false;
    _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
    _modelsRefreshSetupProvidersState(false);
    var canUseLiveMemda = _modelsCanUseLiveMemda();
    _ensureModelsUsageLoaded(loadSeq, false);
    if (_modelsSectionTab === 'usage') _modelsUsageStartAutoRefresh();
    else _modelsUsageStopAutoRefresh();
    // A cached answer says reachable: null while the server refreshes it; only a known-down Memda skips the live ask.
    var memdaKnownDown = !!(_modelsOverviewState.memda && _modelsOverviewState.memda.reachable === false);
    if ((_modelsOverviewState.stale || _modelsOverviewState.refreshing) && !memdaKnownDown) {
      _modelsRefreshOverviewInBackground(loadSeq);
    }

    // The overview no longer carries the model list: a forced refresh drops the loaded list, and only
    // the tabs that read it (their pickers use _modelsLastModels) ask for it again.
    if (options.force || options.live) {
      _modelsRegistryLoaded = false;
      _modelsRegistryLoadInFlight = null;
      _modelsSetCatalogHealth('registry', null);
    }
    if (['catalog', 'operations', 'routing', 'agents'].indexOf(_modelsSectionTab) >= 0) {
      _ensureModelsRegistryLoaded(loadSeq);
    }
    if (_modelsSectionTab === 'routing') { _loadRoutingWorkflows(); _loadRouteGroups(); }

    if (canUseLiveMemda) {
      _fetchModelsJson('/api/models/gateways', { listKey: 'gateways' }).then(function(gatewayRes) {
        if (!_modelsLoadIsCurrent(loadSeq)) return;
        var gateways = _modelsPayloadList(gatewayRes, 'gateways') || [];
        _modelsLastGateways = gateways;
        _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
      }).catch(function() {
        if (!_modelsLoadIsCurrent(loadSeq)) return;
        if (!(_modelsLastGateways || []).length) _modelsLastGateways = [];
        _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
      });

      _fetchModelsJson('/api/models/health').then(function(healthRes) {
        if (!_modelsLoadIsCurrent(loadSeq)) return;
        _modelsLastHealth = healthRes || {};
        _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
      }).catch(function() {});

      _fetchModelsJson('/api/models/tier-defaults').then(function(tierRes) {
        if (!_modelsLoadIsCurrent(loadSeq)) return;
        _modelsLastTierData = tierRes || {};
        _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
      }).catch(function() {});

      _fetchModelsJson('/api/models/defaults').then(function(defaultsRes) {
        if (!_modelsLoadIsCurrent(loadSeq)) return;
        _modelsLastTaskDefaults = defaultsRes || { defaults: [] };
        _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
      }).catch(function() {});

      _ensureModelsRoutingPolicyLoaded(loadSeq).then(function() {
        if (!_modelsLoadIsCurrent(loadSeq)) return;
        _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
      });

      _fetchModelsJson('/api/models/shadow-config').then(function(shadowRes) {
        if (!_modelsLoadIsCurrent(loadSeq)) return;
        _modelsLastShadowConfig = shadowRes || { shadow: { enabled: false }, counts: {} };
        _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
      });
    }

    if (_modelsSectionTab === 'operations') _ensureModelsOperationsLoaded(loadSeq);
  } catch (e) {
    console.error('Failed to load models:', e);
    var retryDelay = e && e.retryable === false ? 0 : _modelsRetryDelayMs();
    _modelsRetryCount += 1;
    renderModelsLoadState(
      'error',
      'Memda model catalog is not reachable yet.',
      (e && e.message) ? e.message : 'The AI providers endpoint did not return a usable catalog.',
      retryDelay
    );
    _scheduleModelsRetry(retryDelay);
  }
}

function _costTier(c) { return !c ? '-' : c < 0.5 ? '$' : c < 5 ? '$$' : c < 20 ? '$$$' : '$$$$'; }
function _costExact(c) { return c ? '$' + c.toFixed(2) : '-'; }
function _speedBar(t) { var n = t || 3; var full = Math.min(n, 5); return '<span style="color:#9ece6a;letter-spacing:1px;">' + '\u2588'.repeat(full) + '</span><span style="color:#292e42;letter-spacing:1px;">' + '\u2591'.repeat(5 - full) + '</span>'; }
function _capBadge(c) { var colors = { code: '#7dcfff', vision: '#bb9af7', reasoning: '#ff9e64', tools: '#9ece6a', chat: '#565f89' }; return '<span style="display:inline-block;padding:1px 6px;margin:1px;border-radius:3px;background:#292e42;color:' + (colors[c] || '#7dcfff') + ';font-size:0.7em;font-weight:500;">' + escHtml(String(c)) + '</span>'; }

function _providerTypeName(type) {
  var typeNameMap = { anthropic: 'Anthropic', openai: 'OpenAI', google: 'Google Gemini', ollama: 'Ollama', mlx: 'MLX', deepseek: 'DeepSeek', moonshot: 'Moonshot / Kimi', zai: 'Z.AI', zhipu: 'Z.AI' };
  if (typeNameMap[type]) return typeNameMap[type];
  if (/^openai-compatible(?:-|$)/.test(String(type || ''))) {
    var customLabel = String(type || '').replace(/^openai-compatible-?/, '');
    if (!customLabel) return 'OpenAI-compatible';
    return 'OpenAI-compatible ' + customLabel
      .split(/[-_]+/)
      .filter(Boolean)
      .map(function(part) { return part.length <= 3 ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1); })
      .join(' ');
  }
  return String(type || 'Provider')
    .split(/[-_]+/)
    .filter(Boolean)
    .map(function(part) { return part.length <= 3 ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1); })
    .join(' ') || 'Provider';
}

function _modelsProviderType(provider) {
  provider = provider || {};
  var rawType = provider.type || provider.provider_type || provider.providerType;
  if (rawType) {
    var normalizedType = String(rawType).toLowerCase().replace(/[_\s]+/g, '-');
    if (normalizedType === 'z-ai' || normalizedType === 'zhipu' || normalizedType === 'zhipu-ai') return 'zai';
    if (normalizedType === 'gemini') return 'google';
    if (normalizedType === 'kimi' || normalizedType === 'moonshot-ai') return 'moonshot';
    return normalizedType;
  }
  var id = String(provider.id || provider.provider_id || provider.name || '').toLowerCase();
  var known = ['anthropic', 'openai', 'google', 'deepseek', 'moonshot', 'ollama', 'mlx', 'zai'];
  for (var i = 0; i < known.length; i++) {
    if (id === known[i] || id.indexOf(known[i] + '-') === 0 || id.indexOf(known[i] + '_') === 0) return known[i];
  }
  if (id.indexOf('gemini') >= 0) return 'google';
  if (id.indexOf('zhipu') >= 0 || id.indexOf('z-ai') >= 0) return 'zai';
  return id || 'provider';
}

function _modelsProviderEnabled(provider) {
  provider = provider || {};
  if (provider.enabled === false || provider.enabled === 0 || provider.disabled === true) return false;
  if (String(provider.status || '').toLowerCase() === 'inactive') return false;
  return true;
}

// The server stamps every provider row with connection_kind (direct | portkey | an auth method such as
// claude_cli); the client never infers it from a URL or a header.
function _providerConnectionKind(provider) {
  return (provider && (provider.connection_kind || provider.connectionKind)) || 'direct';
}

// Plugin-contributed auth method label (see models-providers.js), null for core-only methods.
function _providerPluginAuthLabel(kind) { return typeof _pluginAuthLabel === 'function' ? _pluginAuthLabel(kind) : null; }

function _providerConnectionLabel(provider) {
  var kind = typeof provider === 'string' ? provider : _providerConnectionKind(provider);
  var labels = {
    direct: 'Direct',
    portkey: 'Portkey',
    claude_cli: 'Claude CLI',
    codex_cli: 'Codex CLI',
    oauth_proxy: 'OAuth proxy',
    gemini_cli: 'Gemini CLI',
  };
  return labels[kind] || _providerPluginAuthLabel(kind) || 'Direct';
}

function _providerConnectionChip(provider) {
  var kind = _providerConnectionKind(provider);
  var colors = {
    direct: ['#565f89', '#565f8922'],
    portkey: ['#7dcfff', '#7dcfff22'],
    claude_cli: ['#ff9e64', '#ff9e6422'],
    codex_cli: ['#9ece6a', '#9ece6a22'],
    oauth_proxy: ['#bb9af7', '#bb9af722'],
    gemini_cli: ['#7aa2f7', '#7aa2f722'],
  };
  var pair = colors[kind] || colors.direct;
  return '<span title="' + escHtml(_providerConnectionLabel(provider) + ' connection') + '" style="font-size:9px;padding:1px 6px;border-radius:3px;background:' + pair[1] + ';color:' + pair[0] + ';font-weight:600;white-space:nowrap;">' + escHtml(_providerConnectionLabel(provider)) + '</span>';
}

function _providerConnectionDetail(provider) {
  var kind = _providerConnectionKind(provider);
  if (kind === 'portkey') return 'gateway route';
  if (kind !== 'direct') return _providerConnectionLabel(kind);
  var baseUrl = provider.base_url || provider.baseUrl || '';
  return baseUrl ? String(baseUrl).replace(/^https?:\/\//, '') : 'provider API';
}

function _modelsProviderCredentialState(provider, fallbackType) {
  provider = provider || {};
  var type = String(fallbackType || _modelsProviderType(provider) || '').toLowerCase();
  var kind = _providerConnectionKind(provider);
  var source = String(provider.credential_source || provider.credentialSource || '').trim().toLowerCase();
  var hasStoredCredential = !!(provider.has_stored_key || provider.hasStoredKey);
  var hasCredential = !!(
    provider.has_key ||
    provider.hasKey ||
    provider.has_api_key ||
    provider.hasApiKey ||
    provider.has_runtime_access ||
    provider.hasRuntimeAccess ||
    provider.credential_set ||
    provider.credentialSet ||
    hasStoredCredential
  );
  if (type === 'ollama' || type === 'mlx' || type === 'local') {
    hasCredential = true;
    if (!source) source = 'local';
  }
  if (kind === 'portkey') {
    hasCredential = true;
    if (!source) source = 'gateway';
  }
  if (kind !== 'direct' && kind !== 'portkey') {
    hasCredential = true;
    if (!source) source = kind;
  }
  if (!source && hasStoredCredential) source = 'stored';
  if (!source && hasCredential) source = 'runtime';

  var labels = {
    stored: 'Stored credential',
    environment: 'Environment credential',
    gateway: 'Gateway credential',
    portkey: 'Gateway credential',
    local: 'Local runtime',
    claude_cli: 'Claude CLI auth',
    codex_cli: 'Codex CLI auth',
    oauth_proxy: 'OAuth proxy auth',
    gemini_cli: 'Gemini CLI auth',
    runtime: 'Runtime credential',
  };
  var details = {
    stored: 'Stored credential is hidden. Paste a replacement key to rotate it.',
    environment: 'Loaded from the CTM process environment. Paste a key to store or rotate it.',
    gateway: 'Credential is managed by the gateway route.',
    portkey: 'Credential is managed by the Portkey gateway route.',
    local: 'Local runtime does not need a cloud API key.',
    claude_cli: 'Uses Claude Code CLI authentication.',
    codex_cli: 'Uses Codex CLI authentication.',
    oauth_proxy: 'Uses local OAuth proxy authentication.',
    gemini_cli: 'Uses Gemini CLI authentication.',
    runtime: 'Runtime credential is available but not displayed.',
  };
  var label = hasCredential ? (labels[source] || _providerPluginAuthLabel(source) || 'Credential available') : 'No credential';
  var detail = hasCredential ? (details[source] || (_providerPluginAuthLabel(source) ? 'Uses plugin-registered authentication.' : details.runtime)) : 'Paste a provider API key to enable direct access.';
  var placeholder = hasStoredCredential
    ? 'Stored key hidden - paste replacement to rotate'
    : (hasCredential && source === 'environment'
      ? 'Environment key active - paste replacement to store'
      : '');
  return {
    hasCredential: hasCredential,
    hasStoredCredential: hasStoredCredential,
    source: source,
    label: label,
    detail: detail,
    placeholder: placeholder,
  };
}

function _modelsProviderCredentialStateForType(type, instances, setupRow, directProvider) {
  type = String(type || '').toLowerCase();
  var merged = {};
  (instances || []).forEach(function(instance) {
    if (!_modelProviderIsManualDirectConnection(instance)) return;
    merged = Object.assign(merged, instance || {});
  });
  if (directProvider) merged = Object.assign(merged, directProvider);
  if (setupRow) merged = Object.assign(merged, setupRow);
  merged.type = type || merged.type;
  return _modelsProviderCredentialState(merged, type);
}

