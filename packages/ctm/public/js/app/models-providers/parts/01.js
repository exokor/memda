// @split-classic-member v3 packages/ctm/public/js/app/models-providers.js 1
// @split-classic-source-sha256 0ba574e4c663b2540f1238c9b23fd851054f11a0d24e191aa4dfedc4ee4b54fb
// public/js/app/models-providers.js — the Models tab's AI-provider dialogs.
// MOVED verbatim out of index.html's inline <script>: the Models tab's AI-provider dialogs (provider model combobox helpers, provider edit/add dialogs, Ollama manage-models, key scan, gateway auto-setup, saveNewProvider).
// Plain classic script, same globals, loads before the inline blob (every top-level statement here is a function
// declaration or a literal `var`). Deliberately NOT strict mode — the sloppy-mode blob it came from must keep its semantics.
// saveModelDefault accepts an explicit (modelRegistryId, strategy) pair so callers that already
// know the value (the Delegated Workers group's single combined select) don't
// need paired `model-default-<taskType>` / `model-strategy-<taskType>` DOM
// elements. With no extra args it keeps its original behaviour: read those two
// elements and no-op on an empty model id (unchanged for existing callers).
async function saveModelDefault(taskType, modelRegistryId, strategy) {
  var explicit = arguments.length > 1;
  if (!explicit) {
    var modelEl = document.getElementById('model-default-' + taskType);
    modelRegistryId = modelEl ? modelEl.value : '';
    var strategyEl = document.getElementById('model-strategy-' + taskType);
    strategy = strategyEl ? strategyEl.value : 'single';
    if (!modelRegistryId) return;
  }
  strategy = strategy || 'single';
  await fetch('/api/models/defaults?token=' + state.token, {
    method: 'PUT', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({ taskType: taskType, modelRegistryId: modelRegistryId || null, strategy: strategy, quorumSize: strategy === 'quorum' ? 3 : 1 })
  });
}

function _modelsProviderEditStatus(message, kind) {
  var status = document.getElementById('edit-provider-status');
  if (!status) return;
  status.textContent = message || '';
  status.style.color = kind === 'error' ? '#f7768e' : (kind === 'success' ? '#9ece6a' : 'var(--fg-dim,#565f89)');
}

function _modelsSetupProviderForType(type) {
  type = String(type || '').toLowerCase();
  return _modelsSetupProviderRows().find(function(provider) {
    return provider && String(provider.type || '').toLowerCase() === type;
  }) || null;
}

function _modelsDirectProviderForType(type, instances) {
  type = String(type || '').toLowerCase();
  return (instances || _modelsLastProviders || []).find(function(provider) {
    return _modelsProviderType(provider) === type && _modelProviderIsManualDirectConnection(provider);
  }) || null;
}

function _modelsProviderEditHints(type) {
  type = String(type || '').toLowerCase();
  var hints = {
    keyLabel: 'API key',
    keyPlaceholder: 'API key',
    keyHelp: 'Leave blank to keep the stored credential.',
    baseUrlLabel: 'Base URL',
    baseUrlPlaceholder: '',
    baseUrlHelp: 'Leave blank to use the provider default endpoint.',
    showKey: type !== 'ollama',
    showBaseUrl: true,
  };
  if (type === 'anthropic') {
    hints.keyPlaceholder = 'Anthropic API key';
    hints.baseUrlPlaceholder = 'https://api.anthropic.com';
  } else if (type === 'openai') {
    hints.keyPlaceholder = 'OpenAI API key';
    hints.baseUrlPlaceholder = 'https://api.openai.com/v1';
  } else if (type === 'google') {
    hints.keyPlaceholder = 'Google AI Studio API key';
    hints.baseUrlPlaceholder = 'https://generativelanguage.googleapis.com';
  } else if (type === 'deepseek') {
    hints.keyPlaceholder = 'DeepSeek API key';
    hints.baseUrlPlaceholder = 'https://api.deepseek.com';
  } else if (type === 'moonshot') {
    hints.keyPlaceholder = 'Moonshot API key';
    hints.baseUrlPlaceholder = 'https://api.moonshot.ai/v1';
  } else if (type === 'zai') {
    hints.keyPlaceholder = 'Z.AI API key';
    hints.baseUrlPlaceholder = 'https://api.z.ai/api/paas/v4/';
  } else if (type === 'ollama') {
    hints.showKey = false;
    hints.baseUrlPlaceholder = 'http://localhost:11434';
    hints.baseUrlHelp = 'Use the Ollama server URL. Leave blank for localhost:11434.';
  }
  return hints;
}

// Plugin-contributed auth methods (api.auth.registerMethod) via the setup client's cache; null until then.
function _pluginAuthLabel(id) { return typeof _pluginAuthMethodLabel === 'function' ? _pluginAuthMethodLabel(id) : null; }
function _modelsProviderAuthOptions(type, currentMethod, baseUrl) {
  type = String(type || '').toLowerCase();
  currentMethod = String(currentMethod || 'api_key');
  baseUrl = String(baseUrl || '');
  var options = [{
    value: 'api_key',
    label: type === 'ollama' ? 'Local server' : 'API key',
    detail: type === 'ollama' ? 'No cloud credential required.' : 'Use a provider-issued API key.',
    badge: type === 'ollama' ? 'local' : '',
  }];
  if (type === 'anthropic') {
    options.push({ value: 'claude_cli', label: 'Claude Code CLI', detail: 'Use your Claude Code subscription route.', badge: 'subscription' });
    options.push({ value: 'oauth_proxy', label: 'OAuth proxy', detail: 'Use the local Claude OAuth proxy on localhost.', badge: 'localhost' });
    (typeof _pluginAuthMethods === 'function' ? _pluginAuthMethods() : []).filter(function(m) { return m && (!m.providers || m.providers.indexOf(type) >= 0); }).forEach(function(m) { options.push({ value: m.id, label: m.label || m.id, detail: m.description || '', badge: m.keyless === false ? '' : 'keyless' }); });
  } else if (type === 'openai') {
    options.push({ value: 'codex_cli', label: 'Codex CLI', detail: 'Use your Codex CLI subscription route.', badge: 'subscription' });
  } else if (type === 'google') {
    options.push({ value: 'gemini_cli', label: 'Gemini CLI', detail: 'Auto-detect a Gemini CLI credential and create/use an API key.', badge: 'auto-detect' });
  }
  if (!options.some(function(option) { return option.value === currentMethod; })) {
    options.push({ value: currentMethod, label: currentMethod.replace(/_/g, ' '), detail: 'Stored auth method from existing provider configuration.', badge: 'stored' });
  }
  return options;
}

function _modelsProviderAuthOptionsHtml(options, currentMethod) {
  return (options || []).map(function(option) {
    var selected = option.value === currentMethod ? ' selected' : '';
    return '<option value="' + escHtml(option.value) + '"' + selected + '>' + escHtml(option.label) + '</option>';
  }).join('');
}

function _modelsProviderAuthRowsHtml(options, currentMethod, type) {
  return (options || []).map(function(option) {
    var checked = option.value === currentMethod ? ' checked' : '';
    var isActive = option.value === currentMethod;
    return '<label data-edit-auth-method="' + escHtml(option.value) + '" role="radio" aria-checked="' + (isActive ? 'true' : 'false') + '" style="display:flex;align-items:center;gap:8px;padding:8px 10px;border:1px solid ' + (isActive ? '#7aa2f7' : '#414868') + ';border-radius:6px;background:' + (isActive ? '#7aa2f71a' : '#24283b') + ';cursor:pointer;min-height:36px;">' +
      '<input type="radio" name="edit-auth-' + escHtml(type) + '" value="' + escHtml(option.value) + '"' + checked + ' style="accent-color:#7aa2f7;">' +
      '<span style="font-size:12px;font-weight:700;color:#c0caf5;">' + escHtml(option.label) + '</span>' +
      (option.detail ? '<span style="font-size:10px;color:#565f89;line-height:1.25;flex:1;min-width:140px;">' + escHtml(option.detail) + '</span>' : '<span style="flex:1;"></span>') +
      (option.badge ? '<span style="font-size:10px;color:#7dcfff;border:1px solid rgba(125,207,255,0.35);border-radius:999px;padding:2px 6px;white-space:nowrap;">' + escHtml(option.badge) + '</span>' : '') +
    '</label>';
  }).join('');
}

function _modelsProviderEndpointSource(type, baseUrl, authMethod) {
  type = String(type || '').toLowerCase();
  baseUrl = String(baseUrl || '').trim();
  authMethod = String(authMethod || '').toLowerCase();
  if (!baseUrl) return 'Provider default endpoint';
  if (type === 'anthropic' && (_pluginAuthLabel(authMethod) || baseUrl.indexOf('api.anthropic.com') < 0)) return 'Stored endpoint from local gateway detection';
  if (authMethod === 'oauth_proxy') return 'Stored endpoint for local OAuth proxy route';
  return 'Stored endpoint from this provider route';
}

function _modelsProviderCredentialHelp(type, authMethod, hasStoredCredential) {
  type = String(type || '').toLowerCase();
  authMethod = String(authMethod || 'api_key');
  if (type === 'ollama') return 'Ollama runs locally and does not need an API key.';
  if (authMethod === 'claude_cli') return 'Claude Code CLI does not need an API key here.';
  if (authMethod === 'oauth_proxy') return 'The OAuth proxy uses your local Claude Code OAuth credential.';
  if (authMethod === 'codex_cli') return 'Codex CLI does not need an OpenAI API key here.';
  if (authMethod === 'gemini_cli') return 'Gemini CLI can auto-detect a usable API key when you save or test.';
  if (_pluginAuthLabel(authMethod)) return 'This method uses detected local auth headers; paste a key only if overriding.';
  return hasStoredCredential ? 'Stored credential is hidden. Leave blank to keep it, or paste a replacement to rotate.' : 'Paste a key to enable direct API access.';
}

function _modelsPatchSetupProviderState(type, patch) {
  type = String(type || '').toLowerCase();
  if (!type) return;
  patch = patch || {};
  var rows = _modelsSetupProviderRows();
  var hasRow = false;
  rows = rows.map(function(row) {
    if (!row || String(row.type || '').toLowerCase() !== type) {
      return patch.is_default ? Object.assign({}, row || {}, { is_default: false }) : row;
    }
    hasRow = true;
    return Object.assign({}, row, patch, { type: type, name: row.name || _providerTypeName(type) });
  });
  if (!hasRow) {
    rows.push(Object.assign({ type: type, name: _providerTypeName(type), enabled: true }, patch));
  }
  _modelsSetupProvidersState = {
    providers: rows,
    default_provider: patch.is_default ? type : (_modelsSetupProvidersState.default_provider || ''),
    loaded: true,
    loading: false,
    error: '',
  };
}

function _modelsProviderEditPayload(type) {
  var apiKeyInput = document.getElementById('edit-provider-api-key');
  var baseUrlInput = document.getElementById('edit-provider-base-url');
  var caCertInput = document.getElementById('edit-provider-ca-cert');
  var authSelect = document.getElementById('edit-provider-auth-method');
  var apiKey = apiKeyInput ? apiKeyInput.value.trim() : '';
  var baseUrl = baseUrlInput ? baseUrlInput.value.trim() : '';
  var caCert = caCertInput ? caCertInput.value.trim() : '';
  var body = {
    type: type,
    enabled: true,
    auth_method: authSelect ? authSelect.value : 'api_key',
  };
  if (apiKey) body.api_key = apiKey;
  if (baseUrlInput) body.base_url = baseUrl;
  // Blank keeps the stored certificate (save-provider treats an
  // absent/blank caCert as "no change").
  if (caCert) body.caCert = caCert;
  return body;
}

// Ollama-only "Manage models" dialog: browse the ollama.com library, download
// (pull) models with live progress, and uninstall local models from disk. All
// requests go through CTM's /api/models/* proxy to Memda (which owns the model
// registry and the Ollama client). On any install/remove, the parent Edit
// dialog's DEFAULT MODEL dropdown is refreshed via the registry.
function showOllamaManageModelsDialog(providerType, baseUrl) {
  providerType = String(providerType || 'ollama').trim().toLowerCase();
  var existing = document.getElementById('ollama-manage-dialog');
  if (existing) existing.remove();

  var SANITIZE_OPTS = { ADD_ATTR: ['style', 'id', 'type', 'placeholder', 'value', 'title', 'data-action', 'data-model'] };
  function fmtSize(b) {
    b = Number(b) || 0;
    if (!b) return '';
    var u = ['B', 'KB', 'MB', 'GB', 'TB'], i = 0;
    while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
    return (b >= 10 || i === 0 ? Math.round(b) : b.toFixed(1)) + ' ' + u[i];
  }

  var dialog = document.createElement('div');
  dialog.id = 'ollama-manage-dialog';
  // See `ctm-esc-overlay` note in showQpImage() — same marker so this
  // class-less full-screen dialog keeps Escape from leaking into the terminal.
  dialog.className = 'ctm-esc-overlay';
  dialog.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.62);display:flex;align-items:center;justify-content:center;z-index:10000;padding:18px;';
  var inner = document.createElement('div');
  inner.style.cssText = 'background:#24283b;border:1px solid #414868;border-radius:10px;width:640px;max-width:96vw;max-height:88vh;overflow:auto;box-shadow:0 24px 80px rgba(0,0,0,0.35);padding:20px;';
  inner.innerHTML = DOMPurify.sanitize(
    '<div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:6px;">' +
      '<div><div style="font-size:17px;font-weight:700;color:#c0caf5;">Manage Ollama models</div>' +
      '<div style="font-size:12px;color:#565f89;margin-top:2px;">Download models from the Ollama library or uninstall local ones.</div></div>' +
      '<button type="button" id="btn-close-ollama-manage" style="padding:5px 10px;border-radius:6px;border:1px solid #414868;background:#1a1b26;color:#c0caf5;cursor:pointer;">✕</button>' +
    '</div>' +
    '<input id="ollama-manage-filter" type="search" placeholder="Filter models..." autocomplete="off" spellcheck="false" style="width:100%;box-sizing:border-box;margin:8px 0;background:#1a1b26;color:#c0caf5;border:1px solid #414868;border-radius:6px;padding:7px 9px;font-size:12px;">' +
    '<div id="ollama-manage-status" style="min-height:16px;font-size:12px;color:#565f89;margin-bottom:6px;"></div>' +
    '<div id="ollama-manage-body"><div style="color:#565f89;font-size:12px;padding:10px 0;">Loading…</div></div>' +
    '<div style="border-top:1px solid #2a2e44;margin-top:12px;padding-top:12px;">' +
      '<div style="font-size:11px;color:#565f89;text-transform:uppercase;letter-spacing:0.4px;margin-bottom:5px;">Pull by name</div>' +
      '<div style="display:flex;gap:8px;">' +
        '<input id="ollama-pull-name" type="text" placeholder="e.g. llama3.2:3b" autocomplete="off" spellcheck="false" style="flex:1;box-sizing:border-box;background:#1a1b26;color:#c0caf5;border:1px solid #414868;border-radius:6px;padding:7px 9px;font-size:12px;">' +
        '<button type="button" id="ollama-pull-name-btn" style="padding:7px 14px;border-radius:6px;background:#7aa2f7;color:#1a1b26;border:none;cursor:pointer;font-weight:700;">Pull</button>' +
      '</div>' +
    '</div>',
    SANITIZE_OPTS
  );
  dialog.appendChild(inner);
  document.body.appendChild(dialog);

  var bodyEl = inner.querySelector('#ollama-manage-body');
  var statusEl = inner.querySelector('#ollama-manage-status');
  var filterEl = inner.querySelector('#ollama-manage-filter');
  var dirty = false;     // set when something was installed/removed → refresh registry on close
  var pullCount = 0;     // in-flight downloads; auto-reload only when idle
  var lastInstalled = [];
  var lastLibrary = { models: [], degraded: false };

  function setStatus(msg, kind) {
    statusEl.textContent = msg || '';
    statusEl.style.color = kind === 'error' ? '#f7768e' : (kind === 'success' ? '#9ece6a' : '#565f89');
  }

  function close() {
    dialog.remove();
    if (dirty) {
      // Refresh the registry so the parent Edit dialog's model dropdown updates.
      _modelsRegistryLoaded = false;
      _ensureModelsRegistryLoaded(_modelsLoadSeq).then(function() {
        if (document.getElementById('edit-provider-dialog')) showModelProviderEditDialog(providerType);
      });
    }
  }

  function familyInstalled(family, installedIds) {
    var f = String(family).toLowerCase();
    return installedIds.some(function(id) {
      id = String(id).toLowerCase();
      return id === f || id.indexOf(f + ':') === 0;
    });
  }

  function render() {
    var q = String(filterEl.value || '').trim().toLowerCase();
    var installed = lastInstalled || [];
    var installedIds = installed.map(function(m) { return m.id || m.name; });
    var available = (lastLibrary.models || []).filter(function(m) { return !familyInstalled(m.name, installedIds); });
    var instShown = installed.filter(function(m) { return !q || String(m.id || m.name).toLowerCase().indexOf(q) >= 0; });
    var availShown = available.filter(function(m) {
      return !q || String(m.name).toLowerCase().indexOf(q) >= 0 || String(m.description || '').toLowerCase().indexOf(q) >= 0;
    });

    var h = '';
    h += '<div style="font-size:11px;color:#565f89;text-transform:uppercase;letter-spacing:0.4px;margin:4px 0 6px;">Installed (' + installed.length + ')</div>';
    if (!instShown.length) {
      h += '<div style="color:#565f89;font-size:12px;padding:2px 0 8px;">' + (installed.length ? 'No matches.' : 'No models installed locally.') + '</div>';
    } else {
      instShown.forEach(function(m) {
        var id = m.id || m.name;
        h += '<div class="ollama-row" style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:7px 0;border-bottom:1px solid #2a2e44;">' +
          '<div style="min-width:0;"><span style="color:#c0caf5;font-size:13px;">' + escHtml(id) + '</span>' +
          (m.size ? ' <span style="color:#565f89;font-size:11px;">' + escHtml(fmtSize(m.size)) + '</span>' : '') + '</div>' +
          '<div class="ollama-row-action" style="flex:none;">' +
            '<button type="button" data-action="remove" data-model="' + escHtml(id) + '" style="padding:4px 10px;border-radius:5px;border:1px solid #f7768e;background:transparent;color:#f7768e;cursor:pointer;font-size:11px;">Remove</button>' +
          '</div></div>';
      });
    }

    h += '<div style="font-size:11px;color:#565f89;text-transform:uppercase;letter-spacing:0.4px;margin:14px 0 6px;">Available to download</div>';
    if (lastLibrary.degraded) {
      h += '<div style="color:#e0af68;font-size:12px;padding:2px 0 8px;">Catalog unavailable right now — use “Pull by name” below to download a specific tag.</div>';
    }
    if (!availShown.length && !lastLibrary.degraded) {
      h += '<div style="color:#565f89;font-size:12px;padding:2px 0 8px;">' + ((lastLibrary.models || []).length ? 'No matches.' : 'No catalog models available.') + '</div>';
    } else {
      availShown.slice(0, 200).forEach(function(m) {
        var sizes = Array.isArray(m.sizes) ? m.sizes : [];
        var chips = sizes.length
          ? sizes.map(function(s) {
              var tag = m.name + ':' + s;
              return '<button type="button" data-action="pull" data-model="' + escHtml(tag) + '" style="padding:3px 9px;border-radius:5px;border:1px solid #414868;background:#1a1b26;color:#7aa2f7;cursor:pointer;font-size:11px;">' + escHtml(s) + ' ↓</button>';
            }).join(' ')
          : '<button type="button" data-action="pull" data-model="' + escHtml(m.name) + '" style="padding:4px 10px;border-radius:5px;border:1px solid #7aa2f7;background:transparent;color:#7aa2f7;cursor:pointer;font-size:11px;">Download</button>';
        h += '<div class="ollama-row" style="padding:8px 0;border-bottom:1px solid #2a2e44;">' +
          '<div style="display:flex;align-items:baseline;justify-content:space-between;gap:10px;">' +
            '<span style="color:#c0caf5;font-size:13px;font-weight:600;">' + escHtml(m.name) + '</span>' +
            '<span style="color:#565f89;font-size:11px;flex:none;">' + escHtml(m.pulls ? m.pulls + ' pulls' : '') + '</span>' +
          '</div>' +
          (m.description ? '<div style="color:#787c99;font-size:11px;margin:3px 0 6px;">' + escHtml(m.description) + '</div>' : '') +
          '<div class="ollama-row-action" style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">' + chips + '</div>' +
        '</div>';
      });
      if (availShown.length > 200) {
        h += '<div style="color:#565f89;font-size:11px;padding:6px 0;">Showing first 200 of ' + availShown.length + ' — filter to narrow.</div>';
      }
    }
    bodyEl.innerHTML = DOMPurify.sanitize(h, SANITIZE_OPTS);
  }

  function reload(force) {
    var instUrl = _modelsApiUrl('/api/models/ollama/models');
    var libUrl = _modelsApiUrl('/api/models/ollama/library' + (force ? '?force=1' : ''));
    return Promise.all([
      fetch(instUrl).then(function(r) { return r.json(); }).catch(function() { return { models: [] }; }),
      fetch(libUrl).then(function(r) { return r.json(); }).catch(function() { return { models: [], degraded: true }; }),
    ]).then(function(res) {
      lastInstalled = (res[0] && res[0].models) || [];
      lastLibrary = res[1] || { models: [], degraded: true };
      render();
    });
  }

  function pull(model, actionCell) {
    model = String(model || '').trim();
    if (!model) return;
    var report = function(txt) { if (actionCell) actionCell.textContent = txt; else setStatus(txt, 'info'); };
    pullCount++;
    report('Starting…');
    fetch(_modelsApiUrl('/api/models/ollama/pull'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: model, baseUrl: baseUrl || undefined }),
    }).then(function(resp) {
      if (!resp.ok || !resp.body) throw new Error('Download failed (' + resp.status + ')');
      var reader = resp.body.getReader();
      var dec = new TextDecoder();
      var buf = '';
      var lastErr = null;
      function pump() {
        return reader.read().then(function(r) {
          if (r.done) return;
          buf += dec.decode(r.value, { stream: true });
          var lines = buf.split('\n');
          buf = lines.pop();
          lines.forEach(function(ln) {
            ln = ln.trim();
            if (!ln) return;
            var j; try { j = JSON.parse(ln); } catch (e) { return; }
            if (j.status === 'error' || j.error) { lastErr = j.error || j.message || 'Download error'; }
            else if (typeof j.progress === 'number') { report('Downloading ' + j.progress + '%'); }
            else if (j.message) { report(j.message); }
          });
          return pump();
        });
      }
      return pump().then(function() { if (lastErr) throw new Error(lastErr); });
    }).then(function() {
      dirty = true;
      report('Installed ✓');
      setStatus(model + ' downloaded.', 'success');
    }).catch(function(e) {
      setStatus(e && e.message ? e.message : 'Download failed', 'error');
      if (actionCell) actionCell.textContent = 'Failed';
    }).then(function() {
      pullCount--;
      if (pullCount === 0) reload(false);
    });
  }

  function remove(model) {
    model = String(model || '').trim();
    if (!model) return;
    if (!window.confirm('Uninstall ' + model + ' from disk? This frees space and removes it from CTM.')) return;
    setStatus('Removing ' + model + '…', 'info');
    fetch(_modelsApiUrl('/api/models/ollama/delete'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: model, baseUrl: baseUrl || undefined }),
    }).then(function(resp) {
      return resp.json().catch(function() { return {}; }).then(function(d) {
        if (!resp.ok || d.error) throw new Error(d.error || 'Remove failed (' + resp.status + ')');
        return d;
      });
    }).then(function() {
      dirty = true;
      setStatus(model + ' removed.', 'success');
      return reload(false);
    }).catch(function(e) {
      setStatus(e && e.message ? e.message : 'Remove failed', 'error');
    });
  }

  bodyEl.addEventListener('click', function(e) {
    var btn = e.target.closest('button[data-action]');
    if (!btn) return;
    var action = btn.getAttribute('data-action');
    var model = btn.getAttribute('data-model');
    if (action === 'pull') {
      var cell = btn.closest('.ollama-row') ? btn.closest('.ollama-row').querySelector('.ollama-row-action') : null;
      pull(model, cell);
    } else if (action === 'remove') {
      remove(model);
    }
  });
  filterEl.addEventListener('input', render);
  inner.querySelector('#ollama-pull-name-btn').addEventListener('click', function() {
    var nameInput = inner.querySelector('#ollama-pull-name');
    var val = String(nameInput.value || '').trim();
    if (val) { pull(val, null); nameInput.value = ''; }
  });
  inner.querySelector('#ollama-pull-name').addEventListener('keydown', function(e) {
    if (e.key === 'Enter') { e.preventDefault(); inner.querySelector('#ollama-pull-name-btn').click(); }
  });
  inner.querySelector('#btn-close-ollama-manage').addEventListener('click', close);
  dialog.addEventListener('click', function(e) { if (e.target === dialog) close(); });

  reload(false);
}

function showModelProviderEditDialog(type) {
  type = String(type || '').trim().toLowerCase();
  if (!type) return;
  var existing = document.getElementById('edit-provider-dialog');
  if (existing) existing.remove();
  var instances = (_modelsLastProviders || []).filter(function(provider) { return _modelsProviderType(provider) === type; });
  var typeName = _providerTypeName(type);
  var supportsDefault = _modelsProviderSupportsCtmDefault(type);
  var setupRow = _modelsSetupProviderForType(type);
  var directProvider = _modelsDirectProviderForType(type, instances);
  var hints = _modelsProviderEditHints(type);
  var defaultSelection = _modelsSetupDefaultSelection(_modelsLastProviders || []);
  var isCurrentDefault = defaultSelection.type === type;
  // The Access Route is per MAKER (the server's makers[]): shown when the maker has a gateway route, and it posts the maker slug.
  var maker = modelsMakerForType(type);
  var routePolicy = maker && maker.route_policy ? maker.route_policy : 'auto';
  var hasDirect = instances.some(function(provider) { return _providerConnectionKind(provider) !== 'portkey'; });
  var canUsePortkey = !!(maker && maker.has_gateway);
  var credentialState = _modelsProviderCredentialStateForType(type, instances, setupRow, directProvider);
  var hasStoredCredential = credentialState.hasStoredCredential;
  var hasCredential = credentialState.hasCredential;
  var baseUrl = String((setupRow && setupRow.base_url) || (directProvider && (directProvider.base_url || directProvider.baseUrl)) || '');
  var authMethod = String((setupRow && setupRow.auth_method) || (directProvider && (directProvider.auth_method || directProvider.authMethod)) || 'api_key');
  var authOptions = _modelsProviderAuthOptions(type, authMethod, baseUrl);
  var endpointSource = _modelsProviderEndpointSource(type, baseUrl, authMethod);
  var credentialHelp = credentialState.detail || _modelsProviderCredentialHelp(type, authMethod, hasStoredCredential);
  var canEditDirectSetup = supportsDefault;
  // The CA field only makes sense for a self-hosted TLS
  // endpoint — openai-compatible-* custom rows and Ollama (mirrors the type
  // branching in updateProviderPlaceholders).
  var showCaCertField = type === 'ollama' || type.indexOf('openai-compatible') === 0;
  var caCertPresent = !!(directProvider && directProvider.ca_cert_present);
  var caCertFieldHtml = showCaCertField
    ? '<div style="margin-top:10px;">' +
        '<div style="display:flex;justify-content:space-between;gap:8px;align-items:center;margin-bottom:5px;">' +
          '<label for="edit-provider-ca-cert" style="display:block;color:#565f89;font-size:11px;text-transform:uppercase;letter-spacing:0.45px;">CA certificate (PEM, optional)</label>' +
          (caCertPresent ? '<span style="font-size:10px;color:#9ece6a;">On file — leave blank to keep</span>' : '') +
        '</div>' +
        '<textarea id="edit-provider-ca-cert" rows="4" placeholder="-----BEGIN CERTIFICATE-----" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" style="width:100%;box-sizing:border-box;background:#24283b;color:#c0caf5;border:1px solid #414868;border-radius:6px;padding:8px 9px;font-size:11px;font-family:monospace;resize:vertical;"></textarea>' +
        '<div style="font-size:10px;color:#565f89;margin-top:5px;">For a self-hosted endpoint behind a private/self-signed TLS certificate (e.g. an internal gateway). Blank keeps the stored certificate.</div>' +
      '</div>'
    : '';
  var dialog = document.createElement('div');
  dialog.id = 'edit-provider-dialog';
  dialog.dataset.providerType = type;
  dialog.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.62);display:flex;align-items:center;justify-content:center;z-index:9999;padding:18px;';
  var inner = document.createElement('div');
  inner.style.cssText = 'background:#24283b;border:1px solid #414868;border-radius:10px;width:760px;max-width:96vw;max-height:88vh;overflow:auto;box-shadow:0 24px 80px rgba(0,0,0,0.35);';
  var credentialsHtml = canEditDirectSetup
    ? '<div style="border:1px solid #414868;border-radius:8px;background:#1a1b26;padding:12px;margin-top:12px;">' +
        '<div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start;flex-wrap:wrap;margin-bottom:10px;">' +
          '<div>' +
            '<div style="font-size:12px;font-weight:700;color:#c0caf5;">Direct provider access</div>' +
            '<div style="font-size:11px;color:#565f89;margin-top:3px;">Update credentials and endpoint for the ' + escHtml(typeName) + ' direct route.</div>' +
          '</div>' +
          '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;justify-content:flex-end;">' +
            '<button type="button" id="btn-detect-edit-provider" style="padding:4px 8px;border-radius:5px;border:1px solid #414868;background:transparent;color:#7dcfff;cursor:pointer;font-size:11px;">Detect</button>' +
            '<span title="' + escHtml(credentialState.detail) + '" style="font-size:10px;padding:3px 8px;border-radius:999px;border:1px solid ' + (hasCredential ? 'rgba(158,206,106,0.45)' : 'rgba(224,175,104,0.45)') + ';color:' + (hasCredential ? '#9ece6a' : '#e0af68') + ';">' + escHtml(credentialState.label) + '</span>' +
          '</div>' +
        '</div>' +
        '<input id="edit-provider-auth-method" type="hidden" value="' + escHtml(authMethod) + '">' +
        '<div role="radiogroup" aria-label="' + escHtml(typeName) + ' auth method" style="display:flex;flex-direction:column;gap:6px;margin-bottom:10px;">' + _modelsProviderAuthRowsHtml(authOptions, authMethod, type) + '</div>' +
        '<div style="display:grid;grid-template-columns:minmax(0,1fr);gap:10px;margin-bottom:10px;">' +
          (hints.showKey ? '<div>' +
            '<label for="edit-provider-api-key" style="display:block;color:#565f89;font-size:11px;text-transform:uppercase;letter-spacing:0.45px;margin-bottom:5px;">' + escHtml(hints.keyLabel) + '</label>' +
            '<div id="edit-provider-credential-summary" style="display:flex;align-items:center;gap:8px;justify-content:space-between;border:1px solid rgba(65,72,104,0.85);border-radius:6px;background:#24283b;padding:7px 9px;margin-bottom:7px;">' +
              '<span style="font-size:10px;color:#565f89;text-transform:uppercase;letter-spacing:0.45px;">Current</span>' +
              '<span style="font-size:11px;color:' + (hasCredential ? '#9ece6a' : '#e0af68') + ';font-weight:700;">' + escHtml(credentialState.label) + '</span>' +
              '<span style="font-size:10px;color:#565f89;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + escHtml(credentialState.detail) + '</span>' +
            '</div>' +
            '<div style="display:flex;gap:6px;align-items:center;">' +
              '<input id="edit-provider-api-key" name="provider-token-' + escHtml(type) + '" type="text" placeholder="' + escHtml(credentialState.placeholder || hints.keyPlaceholder) + '" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" inputmode="text" style="width:100%;box-sizing:border-box;background:#24283b;color:#c0caf5;border:1px solid #414868;border-radius:6px;padding:8px 9px;font-size:12px;-webkit-text-security:disc;text-security:disc;">' +
              '<button type="button" id="btn-toggle-edit-provider-key" aria-label="Show typed replacement key" disabled style="padding:7px 9px;border-radius:6px;border:1px solid #414868;background:#24283b;color:#7aa2f7;cursor:not-allowed;opacity:0.55;font-size:11px;white-space:nowrap;">Show typed</button>' +
            '</div>' +
            '<div id="edit-provider-key-help" style="font-size:10px;color:#565f89;margin-top:5px;">' + escHtml(credentialHelp) + '</div>' +
          '</div>' : '<div>' +
            '<div style="color:#565f89;font-size:11px;text-transform:uppercase;letter-spacing:0.45px;margin-bottom:5px;">API key</div>' +
            '<div style="font-size:12px;color:#9ece6a;border:1px solid #414868;border-radius:6px;padding:8px 9px;background:#24283b;">Not required for this provider.</div>' +
          '</div>') +
        '</div>' +
        '<div style="display:flex;justify-content:space-between;gap:8px;align-items:center;margin-bottom:5px;">' +
          '<label for="edit-provider-base-url" style="display:block;color:#565f89;font-size:11px;text-transform:uppercase;letter-spacing:0.45px;">' + escHtml(hints.baseUrlLabel) + '</label>' +
          '<span id="edit-provider-endpoint-source" style="font-size:10px;color:#7dcfff;">' + escHtml(endpointSource) + '</span>' +
        '</div>' +
        '<input id="edit-provider-base-url" type="url" value="' + escHtml(baseUrl) + '" placeholder="' + escHtml(hints.baseUrlPlaceholder) + '" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" inputmode="url" style="width:100%;box-sizing:border-box;background:#24283b;color:#c0caf5;border:1px solid #414868;border-radius:6px;padding:8px 9px;font-size:12px;">' +
        '<div id="edit-provider-detect-status" style="font-size:10px;color:#565f89;margin-top:5px;">' + escHtml(hints.baseUrlHelp) + '</div>' +
        caCertFieldHtml +
      '</div>'
    : '<div style="border:1px dashed rgba(125,207,255,0.35);border-radius:8px;background:#1a1b26;padding:12px;margin-top:12px;color:#7dcfff;font-size:11px;line-height:1.45;">' +
        escHtml(typeName) + ' is a gateway-discovered provider. Manage Portkey credentials in the Gateways tab, or add a manual provider connection before editing direct API credentials.' +
      '</div>';
  var routeControls = '';
  if (canUsePortkey) {
    routeControls =
      '<div data-maker-policy style="border:1px solid #414868;border-radius:8px;background:#1a1b26;padding:12px;margin-top:12px;">' +
        '<div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start;flex-wrap:wrap;">' +
          '<div>' +
            '<div style="font-size:12px;font-weight:700;color:#c0caf5;">Provider access route</div>' +
            '<div style="font-size:11px;color:#565f89;margin-top:3px;">Current policy: ' + escHtml(_providerRoutePolicyLabel(routePolicy)) + '</div>' +
          '</div>' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;">' +
            (canUsePortkey ? '<button type="button" data-edit-route-policy="portkey" style="padding:5px 9px;border-radius:5px;border:1px solid ' + (routePolicy === 'portkey' ? '#7dcfff' : '#414868') + ';background:' + (routePolicy === 'portkey' ? '#7dcfff22' : 'transparent') + ';color:#7dcfff;cursor:pointer;font-size:11px;">Use Portkey</button>' : '') +
            (hasDirect ? '<button type="button" data-edit-route-policy="direct" style="padding:5px 9px;border-radius:5px;border:1px solid ' + (routePolicy === 'direct' ? '#9ece6a' : '#414868') + ';background:' + (routePolicy === 'direct' ? '#9ece6a22' : 'transparent') + ';color:#9ece6a;cursor:pointer;font-size:11px;">Prefer Direct</button>' : '') +
            (hasDirect ? '<button type="button" data-edit-route-policy="auto" style="padding:5px 9px;border-radius:5px;border:1px solid ' + (routePolicy === 'auto' ? '#7aa2f7' : '#414868') + ';background:' + (routePolicy === 'auto' ? '#7aa2f722' : 'transparent') + ';color:#7aa2f7;cursor:pointer;font-size:11px;">Auto</button>' : '') +
          '</div>' +
        '</div>' +
        '<div data-maker-policy-error style="display:none;color:#f7768e;font-size:11px;margin-top:6px;"></div>' +
      '</div>';
  }
  inner.innerHTML = DOMPurify.sanitize(
    '<div style="padding:20px 22px 18px;">' +
      '<div style="display:flex;justify-content:space-between;gap:14px;align-items:flex-start;margin-bottom:14px;">' +
        '<div style="min-width:0;">' +
          '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
            '<h3 style="margin:0;color:#c0caf5;font-size:20px;">Edit ' + escHtml(typeName) + '</h3>' +
            (isCurrentDefault ? '<span style="font-size:11px;padding:3px 8px;border-radius:999px;background:rgba(255,209,102,0.12);border:1px solid rgba(255,209,102,0.45);color:#ffd166;font-weight:700;">\u2605 CTM default</span>' : '') +
          '</div>' +
          '<div style="font-size:12px;color:#565f89;margin-top:5px;">Manage credentials and the access route for this provider.</div>' +
        '</div>' +
        '<button type="button" id="btn-close-edit-provider" aria-label="Close" style="border:1px solid #414868;background:#1a1b26;color:#c0caf5;border-radius:6px;width:30px;height:30px;cursor:pointer;font-size:16px;line-height:1;">x</button>' +
      '</div>' +
      (type === 'ollama' ? '<div style="margin-bottom:12px;"><button type="button" id="btn-manage-ollama-models" style="padding:4px 8px;border-radius:5px;border:1px solid #414868;background:transparent;color:#9ece6a;cursor:pointer;font-size:11px;">Manage models →</button></div>' : '') +
      '<div id="edit-provider-offered-anchor"></div>' +
      credentialsHtml +
      routeControls +
      '<div id="edit-provider-status" style="min-height:18px;margin-top:11px;font-size:12px;color:#565f89;"></div>' +
      '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px;flex-wrap:wrap;">' +
        '<button type="button" id="btn-test-edit-provider" style="padding:7px 13px;border-radius:6px;background:#414868;color:#c0caf5;border:none;cursor:pointer;">Test</button>' +
        '<button type="button" id="btn-add-edit-provider-route" style="padding:7px 13px;border-radius:6px;background:#414868;color:#c0caf5;border:none;cursor:pointer;">Add route</button>' +
        '<button type="button" id="btn-cancel-edit-provider" style="padding:7px 13px;border-radius:6px;background:#414868;color:#c0caf5;border:none;cursor:pointer;">Cancel</button>' +
        '<button type="button" id="btn-save-edit-provider"' + (canEditDirectSetup ? '' : ' disabled') + ' style="padding:7px 15px;border-radius:6px;background:#7aa2f7;color:#1a1b26;border:none;cursor:pointer;font-weight:700;">Save changes</button>' +
      '</div>' +
    '</div>',
    { ADD_TAGS: ['textarea'], ADD_ATTR: ['style', 'id', 'type', 'name', 'role', 'aria-label', 'aria-checked', 'aria-hidden', 'aria-autocomplete', 'aria-expanded', 'aria-controls', 'aria-activedescendant', 'aria-describedby', 'autocomplete', 'autocorrect', 'autocapitalize', 'spellcheck', 'inputmode', 'disabled', 'checked', 'value', 'selected', 'data-edit-route-policy', 'data-edit-auth-method', 'for', 'placeholder', 'rows'] }
  );
  dialog.appendChild(inner);
  document.body.appendChild(dialog);
  var authSelect = document.getElementById('edit-provider-auth-method');
  var keyInput = document.getElementById('edit-provider-api-key');
  var keyHelp = document.getElementById('edit-provider-key-help');
  var baseUrlInput = document.getElementById('edit-provider-base-url');
  var endpointSourceEl = document.getElementById('edit-provider-endpoint-source');
  var detectStatus = document.getElementById('edit-provider-detect-status');
  var syncCredentialVisibility = function() {
    if (!authSelect) return;
    var method = authSelect.value || 'api_key';
    document.querySelectorAll('#edit-provider-dialog [data-edit-auth-method]').forEach(function(row) {
      var active = row.getAttribute('data-edit-auth-method') === method;
      row.setAttribute('aria-checked', active ? 'true' : 'false');
      row.style.borderColor = active ? '#7aa2f7' : '#414868';
      row.style.background = active ? '#7aa2f71a' : '#24283b';
      var input = row.querySelector('input[type="radio"]');
      if (input) input.checked = active;
    });
    if (keyInput) {
      var keyWrap = keyInput.closest('div');
      if (keyWrap) keyWrap.style.opacity = method === 'api_key' ? '1' : '0.55';
      keyInput.disabled = method !== 'api_key';
      if (typeof syncTypedKeyRevealButton === 'function') syncTypedKeyRevealButton();
    }
    if (keyHelp) keyHelp.textContent = _modelsProviderCredentialHelp(type, method, hasStoredCredential);
    if (endpointSourceEl) endpointSourceEl.textContent = _modelsProviderEndpointSource(type, baseUrlInput ? baseUrlInput.value : baseUrl, method);
  };
  document.querySelectorAll('#edit-provider-dialog [data-edit-auth-method]').forEach(function(row) {
    row.addEventListener('click', function() {
      if (!authSelect) return;
      authSelect.value = row.getAttribute('data-edit-auth-method') || 'api_key';
      syncCredentialVisibility();
    });
  });
  if (baseUrlInput && endpointSourceEl) {
    baseUrlInput.addEventListener('input', function() {
      endpointSourceEl.textContent = _modelsProviderEndpointSource(type, baseUrlInput.value, authSelect ? authSelect.value : authMethod);
    });
  }
  var toggleKeyButton = document.getElementById('btn-toggle-edit-provider-key');
  if (toggleKeyButton && keyInput) {
    var syncTypedKeyRevealButton = function() {
      var hasTypedKey = !!keyInput.value.trim();
      var revealed = keyInput.getAttribute('data-revealed') === '1';
      if (!hasTypedKey && revealed) {
        keyInput.setAttribute('data-revealed', '0');
        keyInput.style.webkitTextSecurity = 'disc';
        keyInput.style.textSecurity = 'disc';
        revealed = false;
      }
      toggleKeyButton.disabled = !hasTypedKey || keyInput.disabled;
      toggleKeyButton.textContent = revealed ? 'Hide typed' : 'Show typed';
      toggleKeyButton.setAttribute('aria-label', revealed ? 'Hide typed replacement key' : 'Show typed replacement key');
      toggleKeyButton.title = hasTypedKey ? 'Only shows the replacement text typed in this field. Stored credentials stay hidden.' : 'Stored credentials stay hidden. Type a replacement key to preview it.';
      toggleKeyButton.style.cursor = toggleKeyButton.disabled ? 'not-allowed' : 'pointer';
      toggleKeyButton.style.opacity = toggleKeyButton.disabled ? '0.55' : '1';
    };
    keyInput.addEventListener('input', syncTypedKeyRevealButton);
    toggleKeyButton.addEventListener('click', function() {
      if (toggleKeyButton.disabled) return;
      var revealed = keyInput.getAttribute('data-revealed') === '1';
      keyInput.setAttribute('data-revealed', revealed ? '0' : '1');
      keyInput.style.webkitTextSecurity = revealed ? 'disc' : 'none';
      keyInput.style.textSecurity = revealed ? 'disc' : 'none';
      syncTypedKeyRevealButton();
    });
    syncTypedKeyRevealButton();
  }
  syncCredentialVisibility();
  var closeDialog = function() { dialog.remove(); };
  dialog.addEventListener('click', function(e) { if (e.target === dialog) closeDialog(); });
  document.getElementById('btn-close-edit-provider').addEventListener('click', closeDialog);
  document.getElementById('btn-cancel-edit-provider').addEventListener('click', closeDialog);
  document.getElementById('btn-add-edit-provider-route').addEventListener('click', function() {
    closeDialog();
    showAddProviderDialog(type);
  });
  var manageOllamaBtn = document.getElementById('btn-manage-ollama-models');
  if (manageOllamaBtn) {
    manageOllamaBtn.addEventListener('click', function() {
      showOllamaManageModelsDialog(type, baseUrl);
    });
  }
  var detectButton = document.getElementById('btn-detect-edit-provider');
  var maybeDetectGeminiCli = async function() {
    if (type !== 'google' || !authSelect || authSelect.value !== 'gemini_cli' || (keyInput && keyInput.value.trim())) return null;
    _modelsProviderEditStatus('Detecting Gemini CLI credentials...', 'info');
    var r = await fetch(_modelsApiUrl('/api/setup/detect-gemini-cli'));
    var d = await r.json().catch(function() { return {}; });
    if (!r.ok || !d.found || !d.api_key) throw new Error(d.error || d.hint || 'Gemini CLI credential detection failed');
    if (keyInput) keyInput.value = d.api_key;
    if (detectStatus) detectStatus.textContent = d.source || 'Detected Gemini CLI credentials.';
    return d;
  };
  if (detectButton) {
    detectButton.addEventListener('click', async function() {
      var prior = detectButton.textContent;
      detectButton.disabled = true;
      detectButton.textContent = 'Detecting...';
      _modelsProviderEditStatus('', 'info');
      try {
        var data;
        if (type === 'google' && authSelect && authSelect.value === 'gemini_cli') {
          data = await maybeDetectGeminiCli();
        } else {
          var res = await fetch(_modelsApiUrl('/api/setup/detect-key?provider=' + encodeURIComponent(type)));
          data = await res.json().catch(function() { return {}; });
          if (!res.ok) throw new Error(data.error || 'Credential detection failed');
          if (data.found && data.key && keyInput) keyInput.value = data.key;
          if (data.gateway && data.gateway.base_url && baseUrlInput) {
            baseUrlInput.value = data.gateway.base_url;
            if (authSelect && data.gateway.auth_method) authSelect.value = data.gateway.auth_method;
          }
          if (type === 'openai' && data.codex_available && authSelect && !(data.found && data.key)) {
            authSelect.value = 'codex_cli';
          }
        }
        syncCredentialVisibility();
        var msg = (data && (data.source || data.hint)) || 'Detection finished.';
        if (detectStatus) detectStatus.textContent = msg;
        _modelsProviderEditStatus(msg, data && data.found === false ? 'info' : 'success');
      } catch (e) {
        var errorMsg = e && e.message ? e.message : 'Credential detection failed';
        if (detectStatus) detectStatus.textContent = errorMsg;
        _modelsProviderEditStatus(errorMsg, 'error');
      } finally {
        detectButton.disabled = false;
        detectButton.textContent = prior;
      }
    });
  }
  document.querySelectorAll('#edit-provider-dialog [data-edit-route-policy]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      if (!maker) return;
      modelsMakersSetPolicy(maker.maker, btn.dataset.editRoutePolicy || 'auto', btn).then(function() {
        if (document.getElementById('edit-provider-dialog') && maker.route_policy === (btn.dataset.editRoutePolicy || 'auto')) showModelProviderEditDialog(type);
      });
    });
  });
  document.getElementById('btn-test-edit-provider').addEventListener('click', async function() {
    var btn = this;
    var prior = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Testing...';
    _modelsProviderEditStatus('', 'info');
    try {
      await maybeDetectGeminiCli();
      var body = _modelsProviderEditPayload(type);
      var res = await fetch(_modelsApiUrl('/api/setup/test-provider'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      var data = await res.json().catch(function() { return {}; });
      if (data.tls === true && window.ModelsProviderTls) window.ModelsProviderTls.showTestHint(data.hint, btn);
      if (!res.ok || data.ok === false) throw new Error(data.error || 'Provider test failed');
      _modelsProviderEditStatus('Test passed' + (data.model ? ': ' + data.model : ''), 'success');
    } catch (e) {
      _modelsProviderEditStatus(e && e.message ? e.message : 'Provider test failed', 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = prior;
    }
  });
  document.getElementById('btn-save-edit-provider').addEventListener('click', async function() {
    if (!canEditDirectSetup) return;
    var btn = this;
    var prior = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Saving...';
    _modelsProviderEditStatus('Saving ' + typeName + '...', 'info'); var slowSaveTimer = setTimeout(function() { _modelsProviderEditStatus('Saving ' + typeName + '... Memda is restarting, this can take up to a minute.', 'info'); }, 5000);
    try {
      await maybeDetectGeminiCli();
      var body = _modelsProviderEditPayload(type);
      var res = await fetch(_modelsApiUrl('/api/setup/save-provider'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      var data = await res.json().catch(function() { return {}; }); clearTimeout(slowSaveTimer);
      if (!res.ok || data.error || data.ok === false) throw new Error(data.error || 'Failed to save provider');
      if (window.ModelsProviderTls && data.ca_cert) window.ModelsProviderTls.showCaNotice(data.ca_cert, true);
      _modelsPatchSetupProviderState(type, {
        enabled: true,
        has_key: hasCredential || !!body.api_key || type === 'ollama',
        has_api_key: hasCredential || !!body.api_key || type === 'ollama',
        has_runtime_access: hasCredential || !!body.api_key || type === 'ollama',
        has_stored_key: hasStoredCredential || !!body.api_key,
        credential_set: hasCredential || !!body.api_key || type === 'ollama',
        credential_status: (hasStoredCredential || !!body.api_key) ? 'stored' : (hasCredential ? credentialState.source || 'available' : 'missing'),
        credential_source: (hasStoredCredential || !!body.api_key) ? 'stored' : (credentialState.source || ''),
        base_url: body.base_url || null,
        auth_method: body.auth_method || 'api_key',
      });
      _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
      await _modelsRefreshSetupProvidersState(true);
      await showModelsPanel({ force: true });
      _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
      refreshProviderRoutingNoticeOnce();
      _modelsProviderEditStatus('Saved provider access.', 'success');
      if (typeof toast === 'function') toast(typeName + ' saved', { type: 'success', duration: 1800 });
      setTimeout(function() {
        var current = document.getElementById('edit-provider-dialog');
        if (current && current.dataset.providerType === type) current.remove();
      }, 650);
    } catch (e) {
      clearTimeout(slowSaveTimer); _modelsProviderEditStatus(e && e.message ? e.message : 'Failed to save provider', 'error');
      btn.disabled = false;
      btn.textContent = prior;
    }
  });
}

async function deleteModelProvider(id) {
  if (!confirm('Delete provider instance "' + id + '" and its registered models?')) return;
  try {
    var r = await fetch('/api/models/providers/' + encodeURIComponent(id) + '?token=' + state.token, { method: 'DELETE' });
    var data = await r.json();
    if (!data.ok && data.error) {
      alert(data.error);
      return;
    }
  } catch (e) { alert('Failed to delete: ' + e.message); }
  showModelsPanel({ force: true });
}

// Only what the user actually changed goes on the wire — a blank API
// key means "keep the stored one", never "clear it".
function _portkeyGatewayPatchBody(baseline, current) {
  var base = baseline || {};
  var next = current || {};
  var body = {};
  ['label', 'baseUrl', 'controlPlaneUrl'].forEach(function(field) {
    if (String(next[field] || '') !== String(base[field] || '')) body[field] = String(next[field] || '');
  });
  if (next.apiKey) body.apiKey = next.apiKey;
  return body;
}

// Connecting a Portkey gateway asks for a label, a key and an
// optional URL — that is the whole dialog. The control-plane URL is an
// ADVANCED field of the Edit dialog only (never on create), and Config ID /
// Virtual key left the Portkey path entirely: the markup is gone, so nothing
// invisible can still be sent.
function _portkeyDialogAdvancedHtml(isEdit) {
  if (!isEdit) return '';
  return '<details id="new-provider-advanced" style="margin-bottom:12px;">' +
    '<summary style="color:#565f89;font-size:0.85em;cursor:pointer;">Advanced</summary>' +
    '<div id="new-provider-control-plane-row" style="margin-top:8px;">' +
      '<label style="display:block;color:#565f89;font-size:0.85em;margin-bottom:4px;">Control-plane URL</label>' +
      '<input id="new-provider-control-plane-url" type="text" placeholder="https://api.portkey.ai/v1" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" inputmode="url" style="width:100%;background:#1a1b26;color:#c0caf5;border:1px solid #414868;border-radius:6px;padding:8px;box-sizing:border-box;">' +
    '</div>' +
  '</details>';
}

// Name the stored key by its last four characters (the server only ever
// sends `••••<last4>`) without pretending the field holds a usable value.
function _portkeyKeyKeepPlaceholder(keyMasked) {
  var last4 = String(keyMasked || '').slice(-4);
  if (!last4) return 'Leave blank to keep the stored key';
  return '•••• ' + last4 + ' (leave blank to keep)';
}

