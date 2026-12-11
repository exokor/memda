// @split-classic-member v3 packages/ctm/public/js/app/models-tab.js 7
// @split-classic-source-sha256 6921029f98e5476adfa16ded327fd015b0e4b422a477b1fbffeb6378cd7a59b0
function _modelRoutingEditorApplyDrop(routes, fromIndex, toIndex, position) {
  routes = (routes || []).slice();
  fromIndex = Number(fromIndex);
  toIndex = Number(toIndex);
  position = position === 'after' ? 'after' : 'before';
  if (!Number.isFinite(fromIndex) || !Number.isFinite(toIndex) || fromIndex === toIndex) return null;
  if (fromIndex < 0 || fromIndex >= routes.length || toIndex < 0 || toIndex >= routes.length) return null;
  var targetKey = _modelRoutingRouteKey(routes[toIndex]);
  var moved = routes.splice(fromIndex, 1)[0];
  var insertAt = routes.findIndex(function(route) { return _modelRoutingRouteKey(route) === targetKey; });
  if (insertAt < 0) return null;
  if (position === 'after') insertAt += 1;
  routes.splice(insertAt, 0, moved);
  return routes;
}

function _modelRoutingEditorMoveToDrop(fromIndex, toIndex, position) {
  var routes = _modelRoutingEditorRoutesForPolicy(_modelsLastRoutingPolicy);
  var next = _modelRoutingEditorApplyDrop(routes, fromIndex, toIndex, position);
  if (!next) return;
  _modelsRoutingEditorRoutes = next;
  _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
}

// Which row (and which edge of it) a pointer height means. Every y resolves to the
// NEAREST row, so the 7px gaps, the indicator line and the list padding are all valid
// drop zones; the half of that row decides before/after.
function _modelRoutingEditorTargetAt(list, clientY) {
  var y = Number(clientY);
  if (!list || !Number.isFinite(y)) return null;
  var best = null;
  list.querySelectorAll('[data-model-routing-editor-row]').forEach(function(row) {
    var rect = row.getBoundingClientRect();
    var distance = y < rect.top ? rect.top - y : (y > rect.bottom ? y - rect.bottom : 0);
    if (!best || distance < best.distance) best = { row: row, rect: rect, distance: distance };
  });
  if (!best) return null;
  return {
    index: Number(best.row.getAttribute('data-model-routing-editor-index')),
    position: y > best.rect.top + (best.rect.height / 2) ? 'after' : 'before',
  };
}

function _modelRoutingEditorPreviewRank(fromIndex, toIndex, position) {
  var routes = _modelRoutingEditorRoutesForPolicy(_modelsLastRoutingPolicy);
  var source = routes && routes[Number(fromIndex)];
  if (!source) return null;
  var sourceKey = _modelRoutingRouteKey(source);
  var next = _modelRoutingEditorApplyDrop(routes, fromIndex, toIndex, position);
  if (!next) return null;
  var activeIndex = next.findIndex(function(route) { return _modelRoutingRouteKey(route) === sourceKey; });
  return activeIndex >= 0 ? activeIndex + 2 : null;
}

function _modelRoutingEditorClearDropPreview(root) {
  root = root || document;
  root.querySelectorAll('[data-model-routing-drop-indicator]').forEach(function(marker) { marker.remove(); });
  _modelsRoutingEditorDropTarget = null;
}

function _modelRoutingEditorClearDragVisuals(root) {
  root = root || document;
  root.querySelectorAll('[data-model-routing-editor-row][data-model-routing-dragging="true"]').forEach(function(row) {
    row.removeAttribute('data-model-routing-dragging');
    row.style.opacity = '';
    row.style.outline = '';
    row.style.boxShadow = '';
  });
  root.querySelectorAll('[data-model-routing-drag-index]').forEach(function(handle) {
    handle.style.cursor = 'grab';
  });
}

function _modelRoutingEditorMarkDragSource(root, fromIndex) {
  root = root || document;
  _modelRoutingEditorClearDragVisuals(root);
  var row = root.querySelector('[data-model-routing-editor-row][data-model-routing-editor-index="' + String(fromIndex) + '"]');
  if (!row) return;
  row.setAttribute('data-model-routing-dragging', 'true');
  row.style.opacity = '0.56';
  row.style.outline = '1px dashed rgba(122,162,247,0.72)';
  row.style.boxShadow = '0 0 0 3px rgba(122,162,247,0.10)';
  var handle = row.querySelector('[data-model-routing-drag-index]');
  if (handle) handle.style.cursor = 'grabbing';
}

// The drop indicator is an absolutely positioned line on the target row's top or
// bottom edge. It is never an in-flow element, so painting it cannot shift the rows
// under the pointer (the old 30px in-flow marker did, which flipped the target).
function _modelRoutingEditorPaintDropPreview(root, fromIndex, toIndex, position) {
  root = root || document;
  var routes = _modelRoutingEditorRoutesForPolicy(_modelsLastRoutingPolicy);
  fromIndex = Number(fromIndex);
  toIndex = Number(toIndex);
  position = position === 'after' ? 'after' : 'before';
  if (!Number.isFinite(fromIndex) || !Number.isFinite(toIndex) || fromIndex === toIndex || !routes[fromIndex] || !routes[toIndex]) {
    _modelRoutingEditorClearDropPreview(root);
    return;
  }
  var current = _modelsRoutingEditorDropTarget || {};
  if (current.index === toIndex && current.position === position) return;
  _modelRoutingEditorClearDropPreview(root);
  var list = root.querySelector('[data-model-routing-editor-list]');
  var row = root.querySelector('[data-model-routing-editor-row][data-model-routing-editor-index="' + String(toIndex) + '"]');
  if (!list || !row) return;
  var rank = _modelRoutingEditorPreviewRank(fromIndex, toIndex, position);
  var edge = position === 'after' ? row.offsetTop + row.offsetHeight + 3 : row.offsetTop - 4;
  var line = document.createElement('div');
  line.setAttribute('data-model-routing-drop-indicator', position);
  line.style.cssText = 'position:absolute;left:0;right:0;top:' + (edge - 1) + 'px;height:3px;border-radius:2px;background:#7aa2f7;box-shadow:0 0 0 2px rgba(122,162,247,0.25);pointer-events:none;z-index:2;';
  var pill = document.createElement('span');
  pill.style.cssText = 'position:absolute;right:6px;top:-9px;padding:1px 7px;border-radius:999px;background:#7aa2f7;color:#1a1b26;font-size:10px;font-weight:900;pointer-events:none;';
  pill.textContent = 'Rank ' + (rank || '-');
  line.appendChild(pill);
  list.appendChild(line);
  _modelsRoutingEditorDropTarget = { index: toIndex, position: position };
}

function _modelRoutingEditorBringRouteToTop(key) {
  key = String(key || '');
  if (!key) return;
  var routes = _modelRoutingEditorRoutesForPolicy(_modelsLastRoutingPolicy);
  var available = _modelRoutingEditorAvailableForPolicy(_modelsLastRoutingPolicy);
  var foundIndex = routes.findIndex(function(route) { return _modelRoutingRouteKey(route) === key; });
  var availableIndex = available.findIndex(function(route) { return _modelRoutingRouteKey(route) === key; });
  var route = foundIndex >= 0 ? routes.splice(foundIndex, 1)[0] : (availableIndex >= 0 ? available.splice(availableIndex, 1)[0] : null);
  if (!route) return;
  routes.unshift(route);
  _modelsRoutingEditorRoutes = routes;
  _modelsRoutingEditorAvailable = available;
  _modelsRoutingEditorSearch = '';
  _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
}

function _renderModelRoutingSearchResults(root) {
  root = root || document;
  var input = root.querySelector('[data-model-routing-search-input]');
  var results = root.querySelector('[data-model-routing-search-results]');
  if (!input || !results) return;
  var query = String(input.value || '').trim().toLowerCase();
  _modelsRoutingEditorSearch = input.value || '';
  results.innerHTML = '';
  if (!query) return;
  var routes = _modelRoutingEditorRoutesForPolicy(_modelsLastRoutingPolicy);
  var listedKeys = {};
  routes.forEach(function(route) { listedKeys[_modelRoutingRouteKey(route)] = true; });
  var candidates = _modelRoutingEditorCandidatePool(_modelsLastRoutingPolicy).filter(function(route) {
    return _modelRoutingEditorRouteSearchText(route).includes(query);
  }).slice(0, 8);
  if (!candidates.length) {
    results.innerHTML = '<div style="border:1px dashed rgba(65,72,104,0.7);border-radius:8px;padding:8px 10px;color:var(--fg-dim,#565f89);font-size:12px;background:rgba(26,27,38,0.36);">No matching fallback route. Try provider, model, or route id.</div>';
    return;
  }
  candidates.forEach(function(candidate) {
    var key = _modelRoutingRouteKey(candidate);
    var listed = !!listedKeys[key];
    var button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('data-model-routing-search-action', 'top');
    button.setAttribute('data-model-routing-route-key', key);
    button.style.cssText = 'width:100%;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;align-items:center;text-align:left;margin-top:6px;padding:8px 10px;border-radius:8px;border:1px solid rgba(65,72,104,0.62);background:rgba(26,27,38,0.72);color:var(--fg,#c0caf5);cursor:pointer;';
    var label = candidate.label || candidate.provider_name || candidate.provider_type || 'Provider';
    var model = candidate.model || candidate.model_id || 'provider default model';
    button.innerHTML = '<span style="min-width:0;"><span style="display:block;font-size:12px;font-weight:900;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + escHtml(label) + '</span><span style="display:block;font-size:11px;color:var(--fg-dim,#565f89);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + escHtml(model) + '</span></span><span style="font-size:11px;font-weight:900;color:#7aa2f7;">' + (listed ? 'Move to top' : 'Add to top') + '</span>';
    button.addEventListener('click', function() { _modelRoutingEditorBringRouteToTop(key); });
    results.appendChild(button);
  });
}

function _wireModelRoutingPolicyControls(root) {
  if (!root) return;
  root.querySelectorAll('[data-model-routing-mode]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      _saveModelRoutingPolicyPatch({ mode: btn.getAttribute('data-model-routing-mode') || 'smart' });
    });
  });
  root.querySelectorAll('[data-model-routing-toggle]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      var key = btn.getAttribute('data-model-routing-toggle');
      if (!key) return;
      var settings = (_modelsLastRoutingPolicy && _modelsLastRoutingPolicy.settings) || {};
      var patch = {};
      patch[key] = settings[key] === false;
      _saveModelRoutingPolicyPatch(patch);
    });
  });
  root.querySelectorAll('[data-model-routing-refresh]').forEach(function(btn) {
    btn.addEventListener('click', function() { _refreshModelRoutingPolicy(); });
  });
  root.querySelectorAll('[data-model-routing-edit]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      _modelsRoutingEditorOpen = !_modelsRoutingEditorOpen;
      _modelRoutingEditorResetDraft();
      _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
    });
  });
  root.querySelectorAll('[data-model-routing-editor-action]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      _modelRoutingEditorMutate(btn.getAttribute('data-model-routing-editor-action') || '', btn.getAttribute('data-model-routing-editor-index'));
    });
  });
  var searchInput = root.querySelector('[data-model-routing-search-input]');
  if (searchInput) {
    _renderModelRoutingSearchResults(root);
    searchInput.addEventListener('input', function() { _renderModelRoutingSearchResults(root); });
    searchInput.addEventListener('keydown', function(event) {
      if (event.key === 'Enter') {
        var first = root.querySelector('[data-model-routing-search-results] [data-model-routing-route-key]');
        if (first) {
          event.preventDefault();
          _modelRoutingEditorBringRouteToTop(first.getAttribute('data-model-routing-route-key'));
        }
      } else if (event.key === 'Escape') {
        searchInput.value = '';
        _modelsRoutingEditorSearch = '';
        _renderModelRoutingSearchResults(root);
      }
    });
  }
  root.querySelectorAll('[data-model-routing-drag-index]').forEach(function(handle) {
    handle.addEventListener('dragstart', function(event) {
      _modelsRoutingEditorDragIndex = Number(handle.getAttribute('data-model-routing-drag-index'));
      _modelsRoutingEditorDropTarget = null;
      _modelRoutingEditorMarkDragSource(root, _modelsRoutingEditorDragIndex);
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', String(_modelsRoutingEditorDragIndex));
      }
    });
    handle.addEventListener('dragend', function() {
      _modelsRoutingEditorDragIndex = null;
      _modelsRoutingEditorDropTarget = null;
      _modelRoutingEditorClearDropPreview(root);
      _modelRoutingEditorClearDragVisuals(root);
    });
    handle.addEventListener('keydown', function(event) {
      var index = handle.getAttribute('data-model-routing-drag-index');
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        _modelRoutingEditorMutate('up', index);
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        _modelRoutingEditorMutate('down', index);
      } else if (event.key === 'Home') {
        event.preventDefault();
        _modelRoutingEditorMoveToIndex(Number(index), 0);
      }
    });
  });
  var editorList = root.querySelector('[data-model-routing-editor-list]');
  if (editorList) {
    // The list itself accepts the drag (gaps, indicator, padding), and the drop
    // uses the last painted target. Rows need no handlers of their own: their events
    // bubble here.
    editorList.addEventListener('dragover', function(event) {
      if (_modelsRoutingEditorDragIndex == null) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      var target = _modelRoutingEditorTargetAt(editorList, event.clientY);
      if (target) _modelRoutingEditorPaintDropPreview(root, _modelsRoutingEditorDragIndex, target.index, target.position);
    });
    editorList.addEventListener('drop', function(event) {
      if (_modelsRoutingEditorDragIndex == null) return;
      event.preventDefault();
      // An empty dataTransfer must not read as row 0; the module's drag index is the source of truth.
      var fromIndex = _modelsRoutingEditorDragIndex;
      var target = _modelsRoutingEditorDropTarget || _modelRoutingEditorTargetAt(editorList, event.clientY);
      _modelsRoutingEditorDragIndex = null;
      _modelRoutingEditorClearDropPreview(root);
      _modelRoutingEditorClearDragVisuals(root);
      if (target) _modelRoutingEditorMoveToDrop(fromIndex, target.index, target.position);
    });
    editorList.addEventListener('dragleave', function(event) {
      if (event.relatedTarget && editorList.contains(event.relatedTarget)) return;
      _modelRoutingEditorClearDropPreview(root);
    });
  }
  root.querySelectorAll('[data-model-routing-editor-save]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      _saveModelRoutingPolicyRoutes(_modelRoutingEditorSaveBody(_modelsLastRoutingPolicy));
    });
  });
  root.querySelectorAll('[data-model-routing-editor-reset]').forEach(function(btn) {
    btn.addEventListener('click', function() { _saveModelRoutingPolicyRoutes([], { reset: true }); });
  });
  root.querySelectorAll('[data-model-routing-editor-cancel]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      _modelsRoutingEditorOpen = false;
      _modelRoutingEditorResetDraft();
      _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
    });
  });
}

function _setTaskRouteStatus(message, type) {
  var status = document.getElementById('models-task-routes-status');
  if (!status) return;
  status.textContent = message || '';
  status.style.color = type === 'error' ? '#f7768e' : (type === 'success' ? '#9ece6a' : 'var(--fg-dim,#565f89)');
}

function _modelsByProviderId(models) {
  var byProvider = new Map();
  (models || []).forEach(function(model) {
    var key = model && model.provider_id;
    if (!key) return;
    if (!byProvider.has(key)) byProvider.set(key, []);
    byProvider.get(key).push(model);
  });
  return byProvider;
}

// The provider area is maker cards (models-makers.js): the server's `makers[]` is the only grouping.
function renderModelProviders(providers, models, healthData, gateways, options) {
  var el = document.getElementById('models-providers-grid');
  if (!providers.length) {
    el.innerHTML = DOMPurify.sanitize('<div style="color:var(--fg-dim,#565f89);padding:16px;text-align:center;">No AI providers configured. Click "+ Add Provider" to get started.</div>');
    return;
  }
  if (!MODELS_MAKERS.list && !MODELS_MAKERS.error && !MODELS_MAKERS.loading) modelsMakersLoad(false);
  el.innerHTML = DOMPurify.sanitize(modelsMakersGridHtml(providers, healthData), MODELS_MAKERS_SANITIZE);

  // Wire up event handlers
  modelsMakersWireGrid(el);
  el.querySelectorAll('[data-edit-provider-type]').forEach(function(btn) {
    btn.addEventListener('click', function() { showModelProviderEditDialog(btn.dataset.editProviderType); });
  });
  el.querySelectorAll('[data-local-runtime]').forEach(function(panel) { wireLocalRuntimePanel(panel); });
  el.querySelectorAll('[data-delete-provider]').forEach(function(btn) {
    btn.addEventListener('click', function() { deleteModelProvider(btn.dataset.deleteProvider); });
  });
  el.querySelectorAll('[data-rescan-provider]').forEach(function(btn) {
    btn.addEventListener('click', async function() {
      btn.textContent = 'Scanning...';
      btn.disabled = true;
      try {
        await fetch('/api/models/auto-setup?token=' + state.token, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: btn.dataset.type }),
        });
        showModelsPanel();
      } catch(e) { btn.textContent = 'Failed'; }
    });
  });
  el.querySelectorAll('[data-test-instance]').forEach(function(btn) {
    btn.addEventListener('click', async function() {
      btn.textContent = 'Testing...';
      btn.disabled = true;
      try {
        var r = await fetch('/api/models/test-connection?token=' + state.token, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: btn.dataset.type, instance_id: btn.dataset.testInstance }),
        });
        var data = await r.json();
        if (data.ok) {
          btn.textContent = '\u2713 OK';
          btn.style.color = '#9ece6a';
        } else {
          btn.textContent = '\u2717 Fail';
          btn.style.color = '#f7768e';
          btn.title = data.error || 'Test failed';
          if (data.tls === true && window.ModelsProviderTls) window.ModelsProviderTls.showTestHint(data.hint, btn);
        }
      } catch(e) { btn.textContent = 'Error'; btn.style.color = '#f7768e'; }
      setTimeout(function() { btn.textContent = 'Test'; btn.style.color = ''; btn.disabled = false; btn.title = ''; }, 3000);
    });
  });
  el.querySelectorAll('[data-add-key-type]').forEach(function(btn) {
    btn.addEventListener('click', function() { showAddProviderDialog(btn.dataset.addKeyType); });
  });

  // Populate engine toggle for Ollama providers (async — shows only if MLX available)
  el.querySelectorAll('[data-engine-toggle-slot]').forEach(function(slot) {
    _populateEngineToggle(slot);
  });
  _filterModelCards();
}

var _localEngine = localStorage.getItem('memda_local_engine') || 'ollama';

async function _populateEngineToggle(slot) {
  try {
    var res = await fetch('/api/memda/mlx-status?token=' + state.token);
    var data = await res.json();
    if (!data.installed || !data.models || !data.models.length) return;

    slot.style.display = 'block';
    var active = _localEngine;
    slot.innerHTML = DOMPurify.sanitize(
      '<div style="background:var(--bg,#1a1b26);border-radius:6px;padding:8px 10px;">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;">' +
          '<div>' +
            '<div style="font-size:10px;color:var(--fg-dim,#565f89);text-transform:uppercase;letter-spacing:0.5px;">Inference Engine</div>' +
            '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:2px;">' +
              (active === 'mlx' ? 'Apple MLX (GPU native)' : 'Ollama (llama.cpp)') +
            '</div>' +
          '</div>' +
          '<div data-engine-switch style="display:flex;background:var(--bg-card,#24283b);border-radius:4px;border:1px solid var(--border,#414868);overflow:hidden;cursor:pointer;">' +
            '<span data-engine="ollama" style="padding:3px 10px;font-size:11px;font-weight:500;' +
              (active === 'ollama' ? 'background:var(--accent,#7aa2f7);color:#1a1b26;' : 'color:var(--fg-dim,#565f89);') +
            '">Ollama</span>' +
            '<span data-engine="mlx" style="padding:3px 10px;font-size:11px;font-weight:500;' +
              (active === 'mlx' ? 'background:#bb9af7;color:#1a1b26;' : 'color:var(--fg-dim,#565f89);') +
            '">MLX</span>' +
          '</div>' +
        '</div>' +
      '</div>',
      { ADD_ATTR: ['style', 'data-engine-switch', 'data-engine'] }
    );

    slot.querySelectorAll('[data-engine]').forEach(function(btn) {
      btn.addEventListener('click', function(e) {
        e.stopPropagation();
        var engine = btn.dataset.engine;
        if (engine === _localEngine) return;
        _localEngine = engine;
        localStorage.setItem('memda_local_engine', engine);
        // Notify Memda API of engine change
        fetch('/api/memda/local-engine?token=' + state.token, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ engine: engine }),
        }).catch(function() {});
        // Re-render
        showModelsPanel();
      });
    });
  } catch(e) { /* MLX status endpoint not available */ }
}

function renderModelRegistry(models) {
  var el = document.getElementById('models-registry-table');
  if (!models.length) {
    if (_modelsMergedCatalogHealth().status !== 'ok') {
      el.innerHTML = DOMPurify.sanitize(
        '<div style="border:1px dashed rgba(224,175,104,0.45);border-radius:8px;color:#e0af68;padding:12px;line-height:1.45;">' +
        '<strong>Model Catalog unavailable.</strong> Provider configuration is loaded, but model rows could not be read from Memda right now.' +
        '</div>',
        { ADD_ATTR: ['style'] }
      );
      return;
    }
    el.innerHTML = DOMPurify.sanitize('<div style="color:var(--fg-dim,#565f89);padding:12px;">No models registered yet.</div>');
    return;
  }
  // Group by provider; while a search is active only the matching rows are grouped.
  var needle = (_modelsRegistryFilter || '').toLowerCase();
  var groups = {};
  var groupOrder = [];
  models.forEach(function(m) {
    var key = m.provider_name || m.provider_id || 'Unknown';
    if (needle && ((m.display_name || '') + ' ' + (m.model_id || '') + ' ' + key).toLowerCase().indexOf(needle) < 0) return;
    if (!groups[key]) { groups[key] = []; groupOrder.push(key); }
    groups[key].push(m);
  });

  _modelsCatalogExpanded = true;
  var capped = needle ? modelsCapCatalogGroups(groups, groupOrder, MODELS_CATALOG_SEARCH_CAP) : null;
  var h = '<div class="models-catalog-body" style="display:block;">' +
    (needle && groupOrder.length === 1 ? modelsCatalogAddModelHtml(groups[groupOrder[0]][0].provider_id, groupOrder[0]) : '');

  groupOrder.forEach(function(provName) {
    var pModels = groups[provName];
    // Rows are built only for expanded groups (a search expands every group that has a match, up to the row cap).
    var isExpanded = !!needle || _modelsExpandedProviders.has(provName);
    var provColors = { Anthropic: '#ff9e64', OpenAI: '#9ece6a', 'Google Gemini': '#7aa2f7', 'Ollama (Local)': '#bb9af7', 'MLX (Local)': '#bb9af7', DeepSeek: '#5b8def', 'Moonshot / Kimi': '#a78bfa' };
    var isOllamaGroup = provName === 'Ollama (Local)' || provName.toLowerCase().includes('ollama');
    var accent = provColors[provName] || '#7dcfff';

    h += '<div class="models-provider-group" data-provider="' + escHtml(provName) + '" style="margin-bottom:8px;border:1px solid var(--border,#414868);border-radius:8px;overflow:hidden;">';
    // Collapsible header
    h += '<div data-toggle-provider="' + escHtml(provName) + '" style="display:flex;justify-content:space-between;align-items:center;padding:10px 14px;cursor:pointer;background:var(--bg-card,#24283b);user-select:none;">' +
      '<div style="display:flex;align-items:center;gap:8px;">' +
        '<span style="color:' + accent + ';font-size:11px;transition:transform 0.2s;display:inline-block;' + (isExpanded ? 'transform:rotate(90deg)' : '') + ';">▶</span>' +
        '<span style="font-size:13px;font-weight:600;color:var(--fg,#c0caf5);">' + escHtml(provName) + '</span>' +
        (isOllamaGroup && _localEngine === 'mlx' ? '<span style="font-size:9px;padding:1px 5px;border-radius:3px;background:rgba(187,154,247,0.15);color:#bb9af7;font-weight:600;">MLX</span>' : '') +
        '<span style="font-size:11px;color:var(--fg-dim,#565f89);">(' + pModels.length + ')</span>' +
      '</div>' +
      '<div style="display:flex;gap:6px;">' +
        pModels.slice(0, 3).map(function(m) { return '<span style="font-size:10px;color:var(--fg-dim,#565f89);background:var(--bg,#1a1b26);padding:1px 6px;border-radius:3px;">' + escHtml((m.display_name || '').split(' ').slice(-1)[0] || '') + '</span>'; }).join('') +
        (pModels.length > 3 ? '<span style="font-size:10px;color:var(--fg-dim,#565f89);">+' + (pModels.length - 3) + '</span>' : '') +
      '</div>' +
    '</div>';
    // Collapsible body: empty until the group is expanded
    h += '<div class="models-provider-body" style="display:' + (isExpanded ? 'block' : 'none') + ';">' + (isExpanded ? _modelsCatalogTableHtml(capped ? capped.shown[provName] : pModels) : '') + '</div>';
    h += '</div>';
  });

  if (capped && capped.more > 0) h += '<div class="models-catalog-more" style="color:var(--fg-dim,#565f89);padding:8px 14px;font-size:12px;">' + capped.more + ' more matches. Keep typing to narrow.</div>';
  h += '</div>';

  el.innerHTML = DOMPurify.sanitize(h, MODELS_CATALOG_SANITIZE);
  modelsCatalogWireAddModel(el);
  // Bind toggle
  el.querySelectorAll('[data-toggle-provider]').forEach(function(hdr) {
    hdr.addEventListener('click', function() {
      var key = hdr.dataset.toggleProvider;
      _modelsToggleCatalogGroup(hdr, capped ? capped.shown[key] : groups[key]);
    });
  });
  _filterModelCards();
}

// Expanding builds the group's rows, collapsing removes them; during a search a click leaves the saved set alone.
function _modelsToggleCatalogGroup(hdr, pModels) {
  var name = hdr.dataset.toggleProvider;
  var body = hdr.nextElementSibling;
  var arrow = hdr.querySelector('span');
  var opening = body.style.display === 'none';
  body.style.display = opening ? 'block' : 'none';
  body.innerHTML = opening ? DOMPurify.sanitize(_modelsCatalogTableHtml(pModels), MODELS_CATALOG_SANITIZE) : '';
  if (arrow) arrow.style.transform = opening ? 'rotate(90deg)' : '';
  if (_modelsRegistryFilter) return;
  if (opening) _modelsExpandedProviders.add(name);
  else _modelsExpandedProviders.delete(name);
}

// "Show all" on a gateway integration opens the Model Catalog tab filtered to it (the same search box).
function modelsShowIntegrationInCatalog(name) {
  _modelsRegistryFilter = String(name || '');
  _modelsSetSectionTab('catalog', true);
  var box = document.getElementById('models-search');
  if (box) box.value = _modelsRegistryFilter;
  _modelsCatalogDirty = false;
  _applyModelsSearchFilter();
}

function _filterModelCards() {
  var q = (_modelsRegistryFilter || '').toLowerCase();
  document.querySelectorAll('[data-model-provider-card]').forEach(function(card) {
    var haystack = ((card.getAttribute('data-provider-type') || '') + ' ' + (card.textContent || '')).toLowerCase();
    card.style.display = !q || haystack.indexOf(q) >= 0 ? '' : 'none';
  });
  var catalogBody = document.querySelector('#models-registry-table .models-catalog-body');
  if (catalogBody && q) {
    catalogBody.style.display = 'block';
    _modelsCatalogExpanded = true;
  }
}

function renderShadowConfig(data, models) {
  var el = document.getElementById('models-shadow-config');
  var shadow = (data && data.shadow) || { enabled: false };
  var counts = (data && data.counts) || { total: 0, evaluated: 0, pending: 0 };
  var isEnabled = !!shadow.enabled;
  var shadowModels = shadow.models || [];

  // Fetch full shadow stats from Memda API for richer display
  fetch('/api/memda/shadow/stats').then(function(r) { return r.json(); }).then(function(statsResp) {
    var stats = statsResp.data || {};
    _renderShadowConfigPanel(el, shadow, stats, isEnabled);
  }).catch(function() {
    _renderShadowConfigPanel(el, shadow, { totalResults: counts.total, evaluatedResults: counts.evaluated, avgScore: null, byTaskType: [], harvestProgress: null }, isEnabled);
  });
}

function _renderShadowConfigPanel(el, shadow, stats, isEnabled) {
  var total = stats.totalResults || 0;
  var evaluated = stats.evaluatedResults || 0;
  var pending = total - evaluated;
  var byTask = stats.byTaskType || [];
  var hp = stats.harvestProgress;
  var shadowModels = shadow.models || [];
  var sampleRate = shadow.sampleRate != null ? Math.round(shadow.sampleRate * 100) : 30;
  var taskTypes = shadow.taskTypes || ['chat', 'coding', 'qa', 'slack-reply'];
  var evalMethods = shadow.evalMethods || ['heuristic', 'embedding', 'llm-judge'];
  var judgeModel = shadow.judgeModel || 'claude-haiku-4-5';
  var maxJudgesPerDay = shadow.maxJudgesPerDay || 50;

  var container = document.createElement('div');
  container.className = 'shadow-config-panel';

  // Header with toggle
  var hdr = document.createElement('div');
  hdr.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;';
  var hdrLeft = document.createElement('div');
  hdrLeft.style.cssText = 'display:flex;align-items:center;gap:10px;';
  var title = document.createElement('span');
  title.style.cssText = 'font-size:14px;font-weight:600;color:var(--fg,#c0caf5);';
  title.textContent = 'Shadow Training';
  hdrLeft.appendChild(title);
  // Enable/disable toggle
  var toggleLabel = document.createElement('label');
  toggleLabel.style.cssText = 'display:flex;align-items:center;gap:4px;cursor:pointer;font-size:11px;color:' + (isEnabled ? '#9ece6a' : '#565f89') + ';';
  var toggleCb = document.createElement('input');
  toggleCb.type = 'checkbox';
  toggleCb.checked = isEnabled;
  toggleCb.style.cssText = 'accent-color:#9ece6a;';
  toggleLabel.appendChild(toggleCb);
  var toggleText = document.createElement('span');
  toggleText.textContent = isEnabled ? 'Enabled' : 'Disabled';
  toggleLabel.appendChild(toggleText);
  hdrLeft.appendChild(toggleLabel);
  hdr.appendChild(hdrLeft);
  // Save button
  var saveBtn = document.createElement('button');
  saveBtn.textContent = 'Save Config';
  saveBtn.style.cssText = 'padding:5px 14px;border-radius:6px;background:var(--accent,#7aa2f7);color:#1a1b26;border:none;cursor:pointer;font-weight:600;font-size:12px;';
  hdr.appendChild(saveBtn);
  container.appendChild(hdr);

  // Models table
  var modelsSection = document.createElement('div');
  modelsSection.style.cssText = 'margin-bottom:14px;';
  var modelsLabel = document.createElement('div');
  modelsLabel.style.cssText = 'font-size:12px;font-weight:600;color:var(--fg,#c0caf5);margin-bottom:6px;';
  modelsLabel.textContent = 'Models';
  modelsSection.appendChild(modelsLabel);

  if (shadowModels.length) {
    var table = document.createElement('table');
    table.className = 'shadow-config-models-table';
    var thead = document.createElement('thead');
    thead.innerHTML = '<tr><th>Model</th><th>Provider</th><th>Weight</th><th>Status</th><th>Actions</th></tr>';
    table.appendChild(thead);
    var tbody = document.createElement('tbody');
    shadowModels.forEach(function(sm, idx) {
      var tr = document.createElement('tr');
      // Model name
      var tdModel = document.createElement('td');
      tdModel.style.fontWeight = '500';
      tdModel.textContent = sm.model || 'unknown';
      tr.appendChild(tdModel);
      // Provider
      var tdProv = document.createElement('td');
      tdProv.style.cssText = 'color:var(--fg-dim,#565f89);';
      tdProv.textContent = sm.provider || 'Ollama';
      tr.appendChild(tdProv);
      // Weight bar
      var tdWeight = document.createElement('td');
      var weightPct = Math.round((sm.weight || 0) * 100);
      var weightBar = document.createElement('div');
      weightBar.style.cssText = 'display:flex;align-items:center;gap:6px;';
      var bar = document.createElement('div');
      bar.className = 'shadow-weight-bar';
      bar.style.width = '80px';
      var fill = document.createElement('div');
      fill.className = 'shadow-weight-fill';
      fill.style.width = weightPct + '%';
      bar.appendChild(fill);
      weightBar.appendChild(bar);
      var weightTxt = document.createElement('span');
      weightTxt.style.cssText = 'font-size:11px;color:var(--fg-dim,#565f89);min-width:30px;';
      weightTxt.textContent = weightPct + '%';
      weightBar.appendChild(weightTxt);
      tdWeight.appendChild(weightBar);
      tr.appendChild(tdWeight);
      // Status
      var tdStatus = document.createElement('td');
      var isPaused = sm.paused || false;
      var statusDot = document.createElement('span');
      statusDot.style.cssText = 'display:inline-flex;align-items:center;gap:4px;font-size:11px;color:' + (isPaused ? '#e0af68' : '#9ece6a') + ';';
      statusDot.textContent = isPaused ? '\u25CB Paused' : '\u25CF Active';
      tdStatus.appendChild(statusDot);
      tr.appendChild(tdStatus);
      // Actions
      var tdActions = document.createElement('td');
      tdActions.style.cssText = 'display:flex;gap:4px;';
      var pauseBtn = document.createElement('button');
      pauseBtn.textContent = isPaused ? 'Resume' : 'Pause';
      pauseBtn.style.cssText = 'font-size:10px;padding:2px 8px;border-radius:3px;border:1px solid var(--border,#414868);color:var(--fg,#c0caf5);background:transparent;cursor:pointer;';
      pauseBtn.addEventListener('click', function() {
        shadowModels[idx].paused = !shadowModels[idx].paused;
        _renderShadowConfigPanel(el, shadow, stats, isEnabled);
      });
      tdActions.appendChild(pauseBtn);
      var removeBtn = document.createElement('button');
      removeBtn.textContent = '\u00D7';
      removeBtn.style.cssText = 'font-size:12px;padding:2px 6px;border-radius:3px;border:1px solid #f7768e33;color:#f7768e;background:transparent;cursor:pointer;';
      removeBtn.addEventListener('click', function() {
        shadowModels.splice(idx, 1);
        shadow.models = shadowModels;
        _renderShadowConfigPanel(el, shadow, stats, isEnabled);
      });
      tdActions.appendChild(removeBtn);
      tr.appendChild(tdActions);
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    modelsSection.appendChild(table);
  } else {
    var noModels = document.createElement('div');
    noModels.style.cssText = 'font-size:12px;color:var(--fg-dim,#565f89);padding:8px 0;';
    noModels.textContent = 'No shadow models configured.';
    modelsSection.appendChild(noModels);
  }

  // Add model button
  var addModelBtn = document.createElement('button');
  addModelBtn.textContent = '+ Add Model';
  addModelBtn.style.cssText = 'font-size:11px;padding:4px 12px;border-radius:4px;border:1px dashed var(--border,#414868);color:var(--accent,#7aa2f7);background:transparent;cursor:pointer;';
  addModelBtn.addEventListener('click', function() { showAddShadowModelDialog(shadow, stats, isEnabled, el); });
  modelsSection.appendChild(addModelBtn);
  container.appendChild(modelsSection);

  // Global settings
  var globalSection = document.createElement('div');
  globalSection.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:14px;';

  // Sample rate
  var rateDiv = document.createElement('div');
  var rateLabel = document.createElement('div');
  rateLabel.style.cssText = 'font-size:11px;color:var(--fg-dim,#565f89);margin-bottom:4px;';
  rateLabel.textContent = 'Sample Rate: ' + sampleRate + '%';
  rateDiv.appendChild(rateLabel);
  var rateInput = document.createElement('input');
  rateInput.type = 'range';
  rateInput.min = '0'; rateInput.max = '100'; rateInput.value = String(sampleRate);
  rateInput.style.cssText = 'width:100%;accent-color:var(--accent,#7aa2f7);';
  rateInput.id = 'shadow-sample-rate';
  rateInput.addEventListener('input', function() {
    rateLabel.textContent = 'Sample Rate: ' + rateInput.value + '%';
  });
  rateDiv.appendChild(rateInput);
  globalSection.appendChild(rateDiv);

  // Task types
  var taskDiv = document.createElement('div');
  var taskLabel = document.createElement('div');
  taskLabel.style.cssText = 'font-size:11px;color:var(--fg-dim,#565f89);margin-bottom:4px;';
  taskLabel.textContent = 'Task Types';
  taskDiv.appendChild(taskLabel);
  var allTaskTypes = ['chat', 'coding', 'qa', 'slack-reply', 'extraction'];
  var taskCheckboxes = document.createElement('div');
  taskCheckboxes.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;';
  allTaskTypes.forEach(function(tt) {
    var lbl = document.createElement('label');
    lbl.style.cssText = 'display:flex;align-items:center;gap:3px;font-size:11px;color:var(--fg,#c0caf5);cursor:pointer;';
    var cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = taskTypes.indexOf(tt) >= 0;
    cb.dataset.taskType = tt;
    cb.style.cssText = 'accent-color:var(--accent,#7aa2f7);';
    lbl.appendChild(cb);
    var txt = document.createElement('span');
    txt.textContent = tt;
    lbl.appendChild(txt);
    taskCheckboxes.appendChild(lbl);
  });
  taskDiv.appendChild(taskCheckboxes);
  globalSection.appendChild(taskDiv);
  container.appendChild(globalSection);

  // Evaluation settings
  var evalSection = document.createElement('div');
  evalSection.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:14px;';

  // Eval methods
  var methodDiv = document.createElement('div');
  var methodLabel = document.createElement('div');
  methodLabel.style.cssText = 'font-size:11px;color:var(--fg-dim,#565f89);margin-bottom:4px;';
  methodLabel.textContent = 'Evaluation Methods';
  methodDiv.appendChild(methodLabel);
  var allMethods = [{ id: 'heuristic', label: 'Heuristic (free)' }, { id: 'embedding', label: 'Embedding similarity' }, { id: 'llm-judge', label: 'LLM Judge' }];
  var methodCheckboxes = document.createElement('div');
  methodCheckboxes.style.cssText = 'display:flex;flex-direction:column;gap:4px;';
  allMethods.forEach(function(m) {
    var lbl = document.createElement('label');
    lbl.style.cssText = 'display:flex;align-items:center;gap:4px;font-size:11px;color:var(--fg,#c0caf5);cursor:pointer;';
    var cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = evalMethods.indexOf(m.id) >= 0;
    cb.dataset.evalMethod = m.id;
    cb.style.cssText = 'accent-color:var(--accent,#7aa2f7);';
    lbl.appendChild(cb);
    var txt = document.createElement('span');
    txt.textContent = m.label;
    lbl.appendChild(txt);
    methodCheckboxes.appendChild(lbl);
  });
  methodDiv.appendChild(methodCheckboxes);
  evalSection.appendChild(methodDiv);

  // Judge settings
  var judgeDiv = document.createElement('div');
  var judgeLabel = document.createElement('div');
  judgeLabel.style.cssText = 'font-size:11px;color:var(--fg-dim,#565f89);margin-bottom:4px;';
  judgeLabel.textContent = 'Judge Settings';
  judgeDiv.appendChild(judgeLabel);
  // Judge model select
  var judgeSelect = document.createElement('select');
  judgeSelect.id = 'shadow-judge-model';
  judgeSelect.style.cssText = 'width:100%;background:var(--bg,#1a1b26);color:var(--fg,#c0caf5);border:1px solid var(--border,#414868);border-radius:4px;padding:4px 8px;font-size:11px;margin-bottom:6px;';
  ['claude-haiku-4-5-20251001', 'claude-sonnet-4-6', 'gpt-5.4-mini'].forEach(function(jm) {
    var opt = document.createElement('option');
    opt.value = jm; opt.textContent = jm;
    if (jm === judgeModel) opt.selected = true;
    judgeSelect.appendChild(opt);
  });
  judgeDiv.appendChild(judgeSelect);
  // Max judges per day
  var maxLabel = document.createElement('div');
  maxLabel.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:11px;color:var(--fg,#c0caf5);';
  var maxTxt = document.createElement('span');
  maxTxt.textContent = 'Max judges/day:';
  maxLabel.appendChild(maxTxt);
  var maxInput = document.createElement('input');
  maxInput.type = 'number';
  maxInput.id = 'shadow-max-judges';
  maxInput.value = String(maxJudgesPerDay);
  maxInput.min = '0'; maxInput.max = '500';
  maxInput.style.cssText = 'width:60px;background:var(--bg,#1a1b26);color:var(--fg,#c0caf5);border:1px solid var(--border,#414868);border-radius:4px;padding:3px 6px;font-size:11px;';
  maxLabel.appendChild(maxInput);
  judgeDiv.appendChild(maxLabel);
  evalSection.appendChild(judgeDiv);
  container.appendChild(evalSection);

  // Stats line
  var statsLine = document.createElement('div');
  statsLine.style.cssText = 'font-size:11px;color:var(--fg-dim,#565f89);margin-bottom:10px;';
  statsLine.textContent = total + ' results \u00B7 ' + evaluated + ' evaluated \u00B7 ' + pending + ' pending';
  container.appendChild(statsLine);

  // Task type scoreboard (compact)
  if (byTask.length > 0) {
    var board = document.createElement('div');
    board.style.cssText = 'margin-bottom:10px;';
    byTask.forEach(function(t) {
      var pctVal = t.avg_score != null ? (t.avg_score * 100).toFixed(1) : '--';
      var barW = t.avg_score != null ? Math.round(t.avg_score * 100) : 0;
      var barColor = t.avg_score >= 0.75 ? '#9ece6a' : t.avg_score >= 0.5 ? '#e0af68' : '#f7768e';
      var row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:12px;margin-bottom:3px;';
      var lbl = document.createElement('span');
      lbl.style.cssText = 'min-width:70px;color:var(--fg,#c0caf5);';
      lbl.textContent = t.task_type;
      row.appendChild(lbl);
      var barBg = document.createElement('div');
      barBg.style.cssText = 'flex:1;height:5px;background:var(--border,#414868);border-radius:3px;overflow:hidden;';
      var barFill = document.createElement('div');
      barFill.style.cssText = 'height:100%;width:' + barW + '%;background:' + barColor + ';border-radius:3px;';
      barBg.appendChild(barFill);
      row.appendChild(barBg);
      var pctSpan = document.createElement('span');
      pctSpan.style.cssText = 'min-width:40px;text-align:right;color:' + barColor + ';font-weight:600;font-size:11px;';
      pctSpan.textContent = pctVal + '%';
      row.appendChild(pctSpan);
      board.appendChild(row);
    });
    container.appendChild(board);
  }

  // Harvest progress
  if (hp && hp.totalPairs > 0) {
    var pctVal2 = Math.min(100, Math.round(hp.totalReplayed / hp.totalPairs * 100));
    var prog = document.createElement('div');
    prog.style.cssText = 'margin-bottom:10px;';
    var progHdr = document.createElement('div');
    progHdr.style.cssText = 'display:flex;justify-content:space-between;font-size:11px;color:var(--fg-dim,#565f89);margin-bottom:3px;';
    var progLabel = document.createElement('span');
    progLabel.textContent = 'Replay progress';
    progHdr.appendChild(progLabel);
    var progCount = document.createElement('span');
    progCount.textContent = hp.totalReplayed + ' / ' + hp.totalPairs + ' (' + pctVal2 + '%)';
    progHdr.appendChild(progCount);
    prog.appendChild(progHdr);
    var barOuter = document.createElement('div');
    barOuter.style.cssText = 'height:4px;background:var(--border,#414868);border-radius:2px;overflow:hidden;';
    var barInner = document.createElement('div');
    barInner.style.cssText = 'height:100%;width:' + pctVal2 + '%;background:var(--accent,#7aa2f7);border-radius:2px;';
    barOuter.appendChild(barInner);
    prog.appendChild(barOuter);
    container.appendChild(prog);
  }

  // Save handler
  saveBtn.addEventListener('click', function() {
    var newTaskTypes = [];
    taskCheckboxes.querySelectorAll('input[data-task-type]').forEach(function(cb) {
      if (cb.checked) newTaskTypes.push(cb.dataset.taskType);
    });
    var newEvalMethods = [];
    methodCheckboxes.querySelectorAll('input[data-eval-method]').forEach(function(cb) {
      if (cb.checked) newEvalMethods.push(cb.dataset.evalMethod);
    });
    var payload = {
      enabled: toggleCb.checked,
      sampleRate: parseInt(document.getElementById('shadow-sample-rate').value) / 100,
      taskTypes: newTaskTypes,
      models: shadowModels,
      evalMethods: newEvalMethods,
      judgeModel: document.getElementById('shadow-judge-model').value,
      maxJudgesPerDay: parseInt(document.getElementById('shadow-max-judges').value) || 50,
    };
    fetch('/api/models/shadow-config?token=' + state.token, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function(r) { return r.json(); }).then(function(res) {
      if (res.ok) {
        saveBtn.textContent = 'Saved!';
        saveBtn.style.background = '#9ece6a';
        setTimeout(function() { saveBtn.textContent = 'Save Config'; saveBtn.style.background = 'var(--accent,#7aa2f7)'; }, 1500);
      }
    });
  });

  // Toggle handler
  toggleCb.addEventListener('change', function() {
    toggleText.textContent = toggleCb.checked ? 'Enabled' : 'Disabled';
    toggleLabel.style.color = toggleCb.checked ? '#9ece6a' : '#565f89';
  });

  el.replaceChildren(container);
}

function showAddShadowModelDialog(shadow, stats, isEnabled, parentEl) {
  var existing = document.getElementById('add-shadow-model-dialog');
  if (existing) existing.remove();

  var overlay = document.createElement('div');
  overlay.id = 'add-shadow-model-dialog';
  overlay.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center;z-index:9999;';

  var modal = document.createElement('div');
  modal.style.cssText = 'background:#24283b;border-radius:12px;padding:24px;width:400px;max-width:90%;border:1px solid #414868;';

  var title = document.createElement('h3');
  title.style.cssText = 'margin:0 0 16px;color:#c0caf5;font-size:14px;';
  title.textContent = 'Add Shadow Model';
  modal.appendChild(title);

  var listDiv = document.createElement('div');
  listDiv.style.cssText = 'color:#565f89;font-size:12px;padding:12px 0;';
  listDiv.textContent = 'Loading Ollama models...';
  modal.appendChild(listDiv);

  var btnRow = document.createElement('div');
  btnRow.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;margin-top:16px;';
  var cancelBtn = document.createElement('button');
  cancelBtn.textContent = 'Cancel';
  cancelBtn.style.cssText = 'padding:6px 14px;border-radius:6px;border:1px solid #414868;background:transparent;color:#c0caf5;cursor:pointer;font-size:12px;';
  cancelBtn.addEventListener('click', function() { overlay.remove(); });
  btnRow.appendChild(cancelBtn);
  modal.appendChild(btnRow);

  overlay.appendChild(modal);
  overlay.addEventListener('click', function(e) { if (e.target === overlay) overlay.remove(); });
  document.body.appendChild(overlay);

  // Fetch available Ollama models
  fetch('/api/models/ollama/models?token=' + state.token).then(function(r) { return r.json(); }).then(function(res) {
    var available = (res.models || []).filter(function(m) {
      return !(shadow.models || []).some(function(sm) { return sm.model === m.id; });
    });
    if (!available.length) {
      listDiv.textContent = res.available === false ? 'Ollama is not running.' : 'No additional models available.';
      return;
    }
    listDiv.textContent = '';
    available.forEach(function(m) {
      var row = document.createElement('div');
      row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;padding:8px;border-radius:6px;margin-bottom:4px;cursor:pointer;border:1px solid #414868;';
      row.addEventListener('mouseenter', function() { row.style.borderColor = '#7aa2f7'; });
      row.addEventListener('mouseleave', function() { row.style.borderColor = '#414868'; });
      var nameSpan = document.createElement('span');
      nameSpan.style.cssText = 'color:#c0caf5;font-size:12px;font-weight:500;';
      nameSpan.textContent = m.id;
      row.appendChild(nameSpan);
      var sizeSpan = document.createElement('span');
      sizeSpan.style.cssText = 'color:#565f89;font-size:10px;';
      sizeSpan.textContent = m.size ? (m.size / 1e9).toFixed(1) + 'GB' : '';
      row.appendChild(sizeSpan);
      row.addEventListener('click', function() {
        // Add with default 10% weight, then normalize
        shadow.models = shadow.models || [];
        shadow.models.push({ model: m.id, provider: 'ollama', weight: 0.1, paused: false });
        // Normalize weights to sum to 1
        var totalW = shadow.models.reduce(function(s, sm) { return s + (sm.weight || 0); }, 0);
        if (totalW > 0) shadow.models.forEach(function(sm) { sm.weight = sm.weight / totalW; });
        overlay.remove();
        _renderShadowConfigPanel(parentEl, shadow, stats, isEnabled);
      });
      listDiv.appendChild(row);
    });
  }).catch(function() {
    listDiv.textContent = 'Failed to load Ollama models.';
  });
}

function _qualityZoneColor(q) {
  if (q >= 0.8) return '#9ece6a';
  if (q >= 0.65) return '#e0af68';
  if (q >= 0.5) return '#ff9e64';
  return '#f7768e';
}
function _qualityZoneClass(q) {
  if (q >= 0.8) return 'promote';
  if (q >= 0.65) return 'stable';
  if (q >= 0.5) return 'warning';
  return 'demote';
}
