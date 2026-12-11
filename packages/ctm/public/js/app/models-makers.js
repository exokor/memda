// public/js/app/models-makers.js — model management.
// The provider area of the Models tab is MAKER cards: one per model maker
// (DeepSeek, Anthropic, ...) read from the `makers[]` of GET /api/models/identity?projection=grouped. A hosting type
// (Bedrock, Fireworks, a Portkey integration) is never a card; it is the label on a route ("Portkey · Fireworks").
//   * A card shows the maker, "N models · N routes", a Direct / Portkey / Direct + Portkey badge, the Access Route
//     control (when the maker has a gateway route) and the existing connection controls of its direct provider types.
//   * Expanding a card reads ?maker=<slug> and lists each model with its routes; "Use this route" pins one route for
//     one model (PUT /api/models/identity/:id/route-pref).
//   * Every fetch here checks res.ok and puts the failure on the control that was clicked (no alert, no toast).
// Plain classic script, same global style as the sibling models-*.js files; not strict mode.

var MODELS_MAKERS = { list: null, error: '', loading: false, promise: null, expanded: {}, detail: {}, detailError: {}, detailLoading: {} };

var MODELS_MAKERS_SANITIZE = {
  ADD_TAGS: ['details', 'summary'],
  ADD_ATTR: ['style', 'type', 'title', 'aria-expanded', 'disabled', 'data-type', 'data-enabled', 'data-reachable', 'data-provider-enabled',
    'data-model-provider-card', 'data-maker-card', 'data-provider-type', 'data-maker-type', 'data-maker-expand', 'data-maker-body', 'data-maker-badge',
    'data-maker-policy', 'data-maker-policy-error', 'data-maker-reload', 'data-route-policy-type', 'data-route-policy', 'data-edit-provider-type',
    'data-identity-routes', 'data-route-row', 'data-route-label', 'data-route-preferred', 'data-route-pref-identity', 'data-route-pref-registry', 'data-route-pref-error',
    'data-provider-route-details', 'data-rescan-provider', 'data-delete-provider', 'data-test-instance', 'data-add-key-type',
    'data-local-runtime', 'data-local-runtime-detail', 'data-local-runtime-retry', 'data-local-runtime-toggle', 'data-engine-toggle-slot'],
};

function _modelsMakersJson(path, options) {
  var url = typeof _modelsApiUrl === 'function' ? _modelsApiUrl(path) : path;
  return fetch(url, options || {}).then(function(res) {
    return res.json().catch(function() { /* expected: an empty or non-JSON error body reads as {}; the HTTP status carries the failure */ return {}; }).then(function(data) {
      if (!res.ok || data.error) {
        var err = new Error(String(data.error || ('HTTP ' + res.status)));
        err.status = res.status;
        throw err;
      }
      return data;
    });
  });
}

function _modelsMakersShowError(el, message) {
  if (!el) return;
  el.textContent = message || '';
  el.style.display = message ? 'block' : 'none';
}

// --- data ------------------------------------------------------------------------------------------------------

function modelsMakersRerender() {
  var providers = (typeof _modelsLastProviders !== 'undefined' && _modelsLastProviders) || [];
  var models = (typeof _modelsLastModels !== 'undefined' && _modelsLastModels) || [];
  var gateways = (typeof _modelsLastGateways !== 'undefined' && _modelsLastGateways) || [];
  var health = (typeof _modelsLastHealth !== 'undefined' && _modelsLastHealth) || {};
  if (typeof renderModelProviderAccessHeader === 'function') renderModelProviderAccessHeader(providers, models, health, gateways);
  if (typeof renderModelProviders === 'function') renderModelProviders(providers, models, health, gateways, {});
}

// Reads the maker list once; a failure is kept (MODELS_MAKERS.error) and rendered with a Retry, never retried by itself.
function modelsMakersLoad(force) {
  if (MODELS_MAKERS.loading) return MODELS_MAKERS.promise;
  if (MODELS_MAKERS.list && !force) return Promise.resolve(MODELS_MAKERS.list);
  MODELS_MAKERS.loading = true;
  MODELS_MAKERS.error = '';
  MODELS_MAKERS.promise = _modelsMakersJson('/api/models/identity?projection=grouped').then(function(data) {
    MODELS_MAKERS.list = Array.isArray(data.makers) ? data.makers : [];
  }).catch(function(err) {
    MODELS_MAKERS.error = err && err.message ? err.message : 'request failed';
  }).then(function() {
    MODELS_MAKERS.loading = false;
    modelsMakersRerender();
    return MODELS_MAKERS.list;
  });
  return MODELS_MAKERS.promise;
}

function modelsMakerForType(type) {
  var list = MODELS_MAKERS.list || [];
  return list.find(function(m) { return m.maker === type; })
    || list.find(function(m) { return (m.direct_provider_types || []).indexOf(type) >= 0; })
    || null;
}

// "N models · N makers · N connections · N gateways": models and makers from the server's maker list, connections
// and gateways counted by the server's connection_kind on each provider row.
function modelsMakersHeaderText(providers) {
  function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }
  var rows = providers || [];
  var gateways = rows.filter(function(p) { return _providerConnectionKind(p) === 'portkey'; }).length;
  var tail = plural(rows.length - gateways, 'connection') + ' · ' + plural(gateways, 'gateway');
  if (!MODELS_MAKERS.list) return (MODELS_MAKERS.error ? 'model counts unavailable' : 'loading models...') + ' · ' + tail;
  var models = MODELS_MAKERS.list.reduce(function(sum, m) { return sum + (Number(m.identity_count) || 0); }, 0);
  return plural(models, 'model') + ' · ' + plural(MODELS_MAKERS.list.length, 'maker') + ' · ' + tail;
}

function modelsMakersBadge(maker) {
  if (maker.has_direct && maker.has_gateway) return 'Direct + Portkey';
  if (maker.has_gateway) return 'Portkey';
  return maker.has_direct ? 'Direct' : '';
}

function modelsMakersRouteLabel(route) {
  return route.connection_kind === 'portkey' ? 'Portkey · ' + (route.provider_name || 'gateway') : 'Direct';
}

// --- routes of one model ---------------------------------------------------------------------------------------

function modelsMakersRoutesHtml(identity) {
  var routes = (identity && identity.routes) || [];
  return routes.map(function(route) {
    var open = route.circuit && route.circuit !== 'closed';
    return '<div data-route-row="' + escHtml(route.registry_id) + '" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:2px 0;font-size:11px;">' +
      '<span data-route-label style="color:var(--fg,#c0caf5);">' + escHtml(modelsMakersRouteLabel(route)) + '</span>' +
      (open ? '<span style="color:#e0af68;font-size:10px;">' + escHtml(route.circuit) + '</span>' : '') +
      (route.preferred
        ? '<span data-route-preferred style="font-size:10px;padding:1px 6px;border-radius:999px;border:1px solid rgba(158,206,106,0.45);color:#9ece6a;">Preferred</span>'
        : '<button type="button" data-route-pref-identity="' + escHtml(identity.identity_id) + '" data-route-pref-registry="' + escHtml(route.registry_id) + '" style="padding:2px 8px;border-radius:5px;border:1px solid var(--border,#414868);background:transparent;color:#7aa2f7;cursor:pointer;font-size:10px;">Use this route</button>') +
      '<span data-route-pref-error style="display:none;color:#f7768e;font-size:10px;"></span>' +
    '</div>';
  }).join('');
}

function modelsMakersFetchIdentity(identityId) {
  return _modelsMakersJson('/api/models/identity?projection=grouped&identity_id=' + encodeURIComponent(identityId)).then(function(data) {
    var identity = (data.identities || [])[0];
    if (!identity) throw new Error('model not found');
    return identity;
  });
}

// `container` holds one model's routes ([data-identity-routes]); it is rebuilt from `identity` and wired again.
function modelsMakersMountRoutes(container, identity) {
  container.innerHTML = DOMPurify.sanitize(modelsMakersRoutesHtml(identity), MODELS_MAKERS_SANITIZE);
  container.querySelectorAll('[data-route-pref-registry]').forEach(function(btn) {
    btn.addEventListener('click', function() { modelsMakersUseRoute(btn, container); });
  });
}

// "Use this route": one PUT, then that one model is re-read and its routes re-rendered. A failure shows on the clicked row.
function modelsMakersUseRoute(btn, container) {
  var identityId = btn.getAttribute('data-route-pref-identity');
  var errEl = btn.parentElement && btn.parentElement.querySelector('[data-route-pref-error]');
  _modelsMakersShowError(errEl, '');
  btn.disabled = true;
  return _modelsMakersJson('/api/models/identity/' + encodeURIComponent(identityId) + '/route-pref', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ registry_id: btn.getAttribute('data-route-pref-registry') }),
  }).then(function() {
    return modelsMakersFetchIdentity(identityId);
  }).then(function(identity) {
    Object.keys(MODELS_MAKERS.detail).forEach(function(slug) {
      MODELS_MAKERS.detail[slug] = MODELS_MAKERS.detail[slug].map(function(item) { return item.identity_id === identityId ? identity : item; });
    });
    modelsMakersMountRoutes(container, identity);
  }).catch(function(err) {
    btn.disabled = false;
    _modelsMakersShowError(errEl, 'Could not use this route: ' + (err && err.message ? err.message : err));
  });
}

// --- the Access Route control ----------------------------------------------------------------------------------

function modelsMakersSetPolicy(slug, policy, btn) {
  var holder = btn.closest ? btn.closest('[data-maker-policy]') : null;
  var errEl = holder && holder.querySelector('[data-maker-policy-error]');
  _modelsMakersShowError(errEl, '');
  btn.disabled = true;
  return _modelsMakersJson('/api/models/provider-route-policy', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: slug, policy: policy }),
  }).then(function() {
    var maker = (MODELS_MAKERS.list || []).find(function(m) { return m.maker === slug; });
    if (maker) maker.route_policy = policy;
    _modelsSessionCatalogLoaded = false;
    _modelsSessionCatalogAttempted = false;
    modelsMakersRerender();
    if (typeof toast === 'function') toast(_providerTypeName(slug) + ' route set to ' + _providerRoutePolicyLabel(policy), { type: 'success', duration: 1800 });
  }).catch(function(err) {
    btn.disabled = false;
    _modelsMakersShowError(errEl, err && err.message ? err.message : String(err));
  });
}

function modelsMakersPolicyControlHtml(maker) {
  var policy = maker.route_policy || 'auto';
  function btn(value, label, color) {
    var on = policy === value;
    return '<button data-route-policy-type="' + escHtml(maker.maker) + '" data-route-policy="' + value + '" style="padding:4px 8px;border-radius:4px;border:1px solid ' + (on ? color : 'var(--border,#414868)') + ';background:' + (on ? color + '22' : 'transparent') + ';color:' + color + ';cursor:pointer;font-size:10px;">' + label + '</button>';
  }
  return '<div data-maker-policy style="margin-top:8px;background:var(--bg,#1a1b26);border-radius:6px;padding:8px 9px;">' +
    '<div style="display:flex;justify-content:space-between;gap:8px;align-items:center;flex-wrap:wrap;">' +
      '<div>' +
        '<div style="font-size:10px;color:var(--fg-dim,#565f89);text-transform:uppercase;letter-spacing:0.5px;">Access Route</div>' +
        '<div style="font-size:12px;color:var(--fg,#c0caf5);margin-top:2px;">' + escHtml(_providerRoutePolicyLabel(policy)) + '</div>' +
      '</div>' +
      '<div style="display:flex;gap:5px;flex-wrap:wrap;justify-content:flex-end;">' +
        btn('portkey', 'Use Portkey', '#7dcfff') +
        (maker.has_direct ? btn('direct', 'Prefer Direct', '#9ece6a') + btn('auto', 'Auto', '#7aa2f7') : '') +
      '</div>' +
    '</div>' +
    '<div data-maker-policy-error style="display:none;color:#f7768e;font-size:10px;margin-top:5px;"></div>' +
  '</div>';
}

// --- the connection controls of one direct provider type -------------------------------------------------------

function modelsMakersTypeHtml(type, instances, ctx) {
  var isLocal = type === 'ollama' || type === 'mlx' || type === 'local';
  var anyEnabled = instances.some(_modelsProviderEnabled);
  var hp = (ctx.health || {})[type] || {};
  var healthStatus = hp.healthy === true ? 'healthy' : (hp.healthy === false ? 'unhealthy' : 'unknown');
  var healthColor = healthStatus === 'healthy' ? '#9ece6a' : (healthStatus === 'unhealthy' ? '#f7768e' : '#e0af68');
  var canAdd = ['anthropic', 'openai', 'google', 'deepseek', 'moonshot', 'zai', 'ollama', 'mlx'].indexOf(type) >= 0 || /^openai-compatible(?:-|$)/.test(type);
  var isDefault = ctx.defaultType === type;
  var h = '<div data-maker-type="' + escHtml(type) + '" style="margin-top:8px;background:var(--bg,#1a1b26);border-radius:6px;padding:8px 9px;">' +
    '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">' +
      '<div style="display:flex;align-items:center;gap:6px;min-width:0;">' +
        '<span class="health-dot ' + healthStatus + '" title="' + healthStatus + '" style="width:8px;height:8px;border-radius:50%;display:inline-block;background:' + healthColor + ';flex-shrink:0;"></span>' +
        '<span style="font-size:12px;color:var(--fg,#c0caf5);font-weight:600;">' + escHtml(_providerTypeName(type) + (isLocal ? ' (Local)' : '')) + '</span>' +
        (isDefault ? '<span title="CTM / Memda default provider" style="color:#ffd166;font-size:12px;">★</span>' : '') +
        '<span style="font-size:10px;padding:1px 6px;border-radius:999px;background:' + (anyEnabled ? 'rgba(158,206,106,0.15)' : 'rgba(247,118,142,0.15)') + ';color:' + (anyEnabled ? '#9ece6a' : '#f7768e') + ';">' + (anyEnabled ? 'Active' : 'Inactive') + '</span>' +
      '</div>' +
      '<button type="button" data-edit-provider-type="' + escHtml(type) + '" style="padding:4px 9px;border-radius:5px;border:1px solid var(--border,#414868);background:transparent;color:var(--fg,#c0caf5);cursor:pointer;font-size:10px;font-weight:600;">Edit</button>' +
    '</div>' +
    (healthStatus === 'unhealthy' && hp.lastError ? '<div style="font-size:10px;color:#f7768e;margin-top:4px;word-break:break-word;">' + escHtml(String(hp.lastError).slice(0, 80)) + '</div>' : '');
  // A local model is free in dollars but not in memory (it is wired into unified memory on Apple Silicon), so the
  // runtime state and the lever to reclaim it sit on the card.
  if (type === 'ollama') {
    h += '<div data-local-runtime data-provider-enabled="' + (anyEnabled ? '1' : '0') + '" style="margin-top:8px;background:var(--bg-card,#24283b);border-radius:6px;padding:8px 9px;">' +
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">' +
        '<div>' +
          '<div style="font-size:10px;color:var(--fg-dim,#565f89);text-transform:uppercase;letter-spacing:0.5px;">Local runtime</div>' +
          '<div data-local-runtime-detail style="font-size:12px;color:var(--fg,#c0caf5);margin-top:2px;">Checking…</div>' +
        '</div>' +
        '<div style="display:flex;align-items:center;gap:6px;">' +
          '<button type="button" data-local-runtime-retry="1" disabled title="Retry local runtime status" style="display:none;padding:4px 10px;border-radius:5px;border:1px solid rgba(122,162,247,0.45);background:transparent;color:#7aa2f7;cursor:pointer;font-size:10px;font-weight:600;">Retry</button>' +
          '<button type="button" data-local-runtime-toggle="1" data-enabled="' + (anyEnabled ? '1' : '0') + '" data-reachable="0" style="padding:4px 10px;border-radius:5px;border:1px solid ' + (anyEnabled ? 'rgba(247,118,142,0.45)' : 'rgba(158,206,106,0.45)') + ';background:transparent;color:' + (anyEnabled ? '#f7768e' : '#9ece6a') + ';cursor:pointer;font-size:10px;font-weight:600;">' + (anyEnabled ? 'Disable' : 'Enable') + '</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  }
  h += '<details data-provider-route-details style="margin-top:8px;"><summary style="font-size:11px;color:var(--fg-dim,#565f89);cursor:pointer;user-select:none;list-style-position:inside;">Manage connections · ' + instances.length + '</summary><div style="margin-top:7px;">';
  instances.forEach(function(inst) {
    var cred = _modelsProviderCredentialState(inst, type);
    var keyIndicator = cred.hasCredential
      ? '<span style="color:#9ece6a;font-size:10px;white-space:nowrap;" title="' + escHtml(cred.detail) + '">• ' + escHtml(cred.label) + '</span>'
      : '<span style="color:#e0af68;font-size:10px;white-space:nowrap;" title="No credential">• No credential</span>';
    h += '<div style="background:var(--bg-card,#24283b);border-radius:6px;padding:8px 9px;margin-bottom:6px;">' +
      '<div style="font-size:12px;color:var(--fg,#c0caf5);font-weight:500;display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;">' + escHtml(inst.name) + _providerConnectionChip(inst) +
        (inst.is_default_instance ? ' <span style="font-size:9px;padding:1px 5px;border-radius:3px;background:rgba(122,162,247,0.15);color:#7aa2f7;">default</span>' : '') +
      '</div>' +
      '<div style="display:flex;gap:8px;align-items:center;margin-top:4px;flex-wrap:wrap;line-height:1.35;">' + keyIndicator +
        '<span style="font-size:10px;color:var(--fg-dim,#565f89);white-space:nowrap;">' + escHtml(_providerConnectionDetail(inst)) + '</span>' +
      '</div>' +
      '<div style="display:flex;gap:5px;align-items:center;margin-top:8px;flex-wrap:wrap;">' +
        '<button data-test-instance="' + escHtml(inst.id) + '" data-type="' + escHtml(type) + '" style="background:none;border:1px solid var(--border,#414868);color:var(--fg-dim,#565f89);border-radius:4px;padding:4px 8px;cursor:pointer;font-size:10px;">Test</button>' +
        '<button data-rescan-provider="' + escHtml(inst.id) + '" data-type="' + escHtml(type) + '" style="background:none;border:1px solid var(--border,#414868);color:var(--fg-dim,#565f89);border-radius:4px;padding:4px 8px;cursor:pointer;font-size:10px;">Re-scan</button>' +
        ((!inst.is_default_instance || instances.length > 1) ? '<button data-delete-provider="' + escHtml(inst.id) + '" style="background:none;border:none;color:#f7768e;cursor:pointer;font-size:10px;">Remove</button>' : '') +
      '</div>' +
    '</div>';
  });
  h += '</div></details>';
  if (type === 'ollama') h += '<div data-engine-toggle-slot="' + escHtml(instances[0].id) + '" style="margin-top:10px;display:none;"></div>';
  if (canAdd) h += '<div style="margin-top:8px;text-align:center;"><button data-add-key-type="' + escHtml(type) + '" style="background:none;border:1px dashed var(--border,#414868);color:var(--fg-dim,#565f89);border-radius:6px;padding:4px 12px;cursor:pointer;font-size:11px;width:100%;">+ Add Connection</button></div>';
  return h + '</div>';
}

// --- the cards -------------------------------------------------------------------------------------------------

function modelsMakersBodyHtml(slug) {
  if (MODELS_MAKERS.detailLoading[slug]) return '<div style="font-size:11px;color:var(--fg-dim,#565f89);padding:6px 0;">Loading models...</div>';
  if (MODELS_MAKERS.detailError[slug]) return '<div style="font-size:11px;color:#f7768e;padding:6px 0;">Could not read the models: ' + escHtml(MODELS_MAKERS.detailError[slug]) + '</div>';
  var identities = MODELS_MAKERS.detail[slug];
  if (!identities) return '';
  return identities.map(function(identity) {
    return '<div style="padding:5px 0;border-top:1px solid var(--border,#414868);">' +
      '<div style="font-size:12px;color:var(--fg,#c0caf5);font-weight:600;">' + escHtml(identity.display_name || identity.identity_id) + '</div>' +
      '<div data-identity-routes="' + escHtml(identity.identity_id) + '">' + modelsMakersRoutesHtml(identity) + '</div>' +
    '</div>';
  }).join('');
}

function modelsMakersCardHtml(maker, ctx) {
  var slug = maker.maker;
  var open = !!MODELS_MAKERS.expanded[slug];
  var badge = modelsMakersBadge(maker);
  var brand = (typeof brandIconSvg === 'function') ? '<span style="display:inline-flex;align-items:center;flex-shrink:0;">' + brandIconSvg(slug, 18) + '</span>' : '';
  var h = '<div data-model-provider-card data-maker-card="' + escHtml(slug) + '" data-provider-type="' + escHtml(slug) + '" style="background:var(--bg-card,#24283b);border-radius:8px;padding:12px;border:1px solid var(--border,#414868);">' +
    '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">' +
      '<div style="display:flex;align-items:center;gap:8px;min-width:0;">' + brand +
        '<div style="min-width:0;">' +
          '<div style="font-size:15px;font-weight:600;color:var(--fg,#c0caf5);">' + escHtml(maker.display || slug) + '</div>' +
          '<div data-maker-counts style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:2px;">' + (Number(maker.identity_count) || 0) + ' models · ' + (Number(maker.route_count) || 0) + ' routes</div>' +
        '</div>' +
      '</div>' +
      (badge ? '<span data-maker-badge style="font-size:10px;padding:2px 7px;border-radius:999px;border:1px solid var(--border,#414868);color:#7aa2f7;white-space:nowrap;">' + escHtml(badge) + '</span>' : '') +
    '</div>' +
    (maker.has_gateway ? modelsMakersPolicyControlHtml(maker) : '');
  (maker.direct_provider_types || []).forEach(function(type) {
    var instances = (ctx.byType[type] || []).filter(_modelProviderIsManualDirectConnection);
    if (instances.length) { h += modelsMakersTypeHtml(type, instances, ctx); ctx.shown[type] = true; }
  });
  h += '<button type="button" data-maker-expand="' + escHtml(slug) + '" aria-expanded="' + (open ? 'true' : 'false') + '" style="margin-top:10px;width:100%;padding:5px 8px;border-radius:6px;border:1px solid var(--border,#414868);background:transparent;color:var(--fg-dim,#565f89);cursor:pointer;font-size:11px;text-align:left;">' + (open ? '▼' : '▶') + ' Models and routes</button>' +
    '<div data-maker-body="' + escHtml(slug) + '" style="display:' + (open ? 'block' : 'none') + ';margin-top:6px;">' + (open ? modelsMakersBodyHtml(slug) : '') + '</div>' +
  '</div>';
  return h;
}

// Direct connections no maker lists yet (a provider with no model rows, a local runtime before its first scan).
function modelsMakersOtherHtml(ctx) {
  var types = Object.keys(ctx.byType).filter(function(type) { return !ctx.shown[type] && ctx.byType[type].some(_modelProviderIsManualDirectConnection); });
  if (!types.length) return '';
  return '<div data-model-provider-card data-maker-card="other" data-provider-type="other" style="background:var(--bg-card,#24283b);border-radius:8px;padding:12px;border:1px solid var(--border,#414868);">' +
    '<div style="font-size:15px;font-weight:600;color:var(--fg,#c0caf5);">Other connections</div>' +
    '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:2px;">Connections with no model listed yet</div>' +
    types.map(function(type) { return modelsMakersTypeHtml(type, ctx.byType[type].filter(_modelProviderIsManualDirectConnection), ctx); }).join('') +
  '</div>';
}

function modelsMakersGridHtml(providers, healthData) {
  if (!MODELS_MAKERS.list) {
    return MODELS_MAKERS.error
      ? '<div style="font-size:12px;color:#f7768e;padding:12px;">Could not read the model makers: ' + escHtml(MODELS_MAKERS.error) + ' <button type="button" data-maker-reload style="margin-left:6px;padding:3px 8px;border-radius:5px;border:1px solid var(--border,#414868);background:transparent;color:#7aa2f7;cursor:pointer;font-size:11px;">Retry</button></div>'
      : '<div style="font-size:12px;color:var(--fg-dim,#565f89);padding:12px;">Loading models...</div>';
  }
  var ctx = { byType: {}, shown: {}, health: (healthData && healthData.providers) || {}, defaultType: _modelsSetupDefaultSelection(providers).type };
  providers.forEach(function(p) {
    var type = _modelsProviderType(p);
    (ctx.byType[type] = ctx.byType[type] || []).push(p);
  });
  var cards = MODELS_MAKERS.list.map(function(maker) { return modelsMakersCardHtml(maker, ctx); }).join('') + modelsMakersOtherHtml(ctx);
  return '<div data-maker-grid style="display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:10px;margin-bottom:4px;">' + cards + '</div>';
}

// Expanding a card reads that maker's models with their routes (once), then renders the body in place.
function modelsMakersToggle(slug, root) {
  var open = !MODELS_MAKERS.expanded[slug];
  MODELS_MAKERS.expanded[slug] = open;
  var body = root.querySelector('[data-maker-body="' + slug + '"]');
  var btn = root.querySelector('[data-maker-expand="' + slug + '"]');
  if (btn) { btn.setAttribute('aria-expanded', open ? 'true' : 'false'); btn.textContent = (open ? '▼' : '▶') + ' Models and routes'; }
  if (!body) return Promise.resolve();
  body.style.display = open ? 'block' : 'none';
  if (!open || MODELS_MAKERS.detail[slug]) { body.innerHTML = open ? DOMPurify.sanitize(modelsMakersBodyHtml(slug), MODELS_MAKERS_SANITIZE) : ''; return Promise.resolve(); }
  MODELS_MAKERS.detailLoading[slug] = true;
  MODELS_MAKERS.detailError[slug] = '';
  body.innerHTML = DOMPurify.sanitize(modelsMakersBodyHtml(slug), MODELS_MAKERS_SANITIZE);
  return _modelsMakersJson('/api/models/identity?projection=grouped&maker=' + encodeURIComponent(slug)).then(function(data) {
    MODELS_MAKERS.detail[slug] = data.identities || [];
  }).catch(function(err) {
    MODELS_MAKERS.detailError[slug] = err && err.message ? err.message : 'request failed';
  }).then(function() {
    MODELS_MAKERS.detailLoading[slug] = false;
    var current = root.querySelector('[data-maker-body="' + slug + '"]');
    if (current) modelsMakersFillBody(current, slug);
  });
}

function modelsMakersFillBody(body, slug) {
  body.innerHTML = DOMPurify.sanitize(modelsMakersBodyHtml(slug), MODELS_MAKERS_SANITIZE);
  var byId = {};
  (MODELS_MAKERS.detail[slug] || []).forEach(function(identity) { byId[identity.identity_id] = identity; });
  body.querySelectorAll('[data-identity-routes]').forEach(function(container) {
    var identity = byId[container.getAttribute('data-identity-routes')];
    if (identity) modelsMakersMountRoutes(container, identity);
  });
}

// Wires the cards just written into `root` (the expand toggles, the Access Route buttons, Retry) and re-opens expanded cards.
function modelsMakersWireGrid(root) {
  root.querySelectorAll('[data-maker-expand]').forEach(function(btn) {
    btn.addEventListener('click', function() { modelsMakersToggle(btn.getAttribute('data-maker-expand'), root); });
  });
  root.querySelectorAll('[data-route-policy-type]').forEach(function(btn) {
    btn.addEventListener('click', function() { modelsMakersSetPolicy(btn.getAttribute('data-route-policy-type'), btn.getAttribute('data-route-policy') || 'auto', btn); });
  });
  root.querySelectorAll('[data-maker-body]').forEach(function(body) {
    var slug = body.getAttribute('data-maker-body');
    if (MODELS_MAKERS.expanded[slug] && MODELS_MAKERS.detail[slug]) modelsMakersFillBody(body, slug);
  });
  var retry = root.querySelector('[data-maker-reload]');
  if (retry) retry.addEventListener('click', function() { modelsMakersLoad(true); });
}

// --- Model Catalog: "Add model" ------------------------------------------------------------------------------------
// Shown when the catalog search leaves ONE integration, so a key that cannot list its models can still be given one:
// One POST to the registry route with source 'manual' (a manual row survives the next gateway sync).
function modelsCatalogAddModelHtml(providerId, providerName) {
  return '<form data-add-model data-provider-id="' + escHtml(providerId) + '" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px;">' +
    '<span style="font-size:11px;color:var(--fg-dim,#565f89);">Add a model to ' + escHtml(providerName) + '</span>' +
    '<input type="text" data-add-model-id placeholder="Model id" aria-label="Model id" autocomplete="off" spellcheck="false" style="padding:5px 8px;border-radius:5px;border:1px solid var(--border,#414868);background:var(--bg,#1a1b26);color:var(--fg,#c0caf5);font-size:12px;min-width:220px;">' +
    '<button type="submit" style="padding:5px 10px;border-radius:5px;border:1px solid var(--border,#414868);background:transparent;color:#7aa2f7;cursor:pointer;font-size:11px;">Add model</button>' +
    '<span data-add-model-error style="display:none;color:#f7768e;font-size:11px;"></span>' +
  '</form>';
}

function modelsCatalogAddModel(form) {
  var input = form.querySelector('[data-add-model-id]');
  var errEl = form.querySelector('[data-add-model-error]');
  var providerId = form.getAttribute('data-provider-id');
  var modelId = String(input && input.value || '').trim();
  _modelsMakersShowError(errEl, '');
  if (!modelId) { _modelsMakersShowError(errEl, 'Enter a model id'); return Promise.resolve(false); }
  return _modelsMakersJson('/api/models/registry', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: providerId + ':' + modelId, providerId: providerId, modelId: modelId, displayName: modelId, capabilities: ['chat'], enabled: true, source: 'manual' }),
  }).then(function() {
    _modelsRegistryLoaded = false;
    _ensureModelsRegistryLoaded(_modelsLoadSeq);
    return true;
  }).catch(function(err) {
    _modelsMakersShowError(errEl, 'Could not add the model: ' + (err && err.message ? err.message : err));
    return false;
  });
}

function modelsCatalogWireAddModel(root) {
  root.querySelectorAll('[data-add-model]').forEach(function(form) {
    form.addEventListener('submit', function(ev) { ev.preventDefault(); modelsCatalogAddModel(form); });
  });
}
