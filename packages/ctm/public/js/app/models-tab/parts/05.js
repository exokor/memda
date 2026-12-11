// @split-classic-member v3 packages/ctm/public/js/app/models-tab.js 5
// @split-classic-source-sha256 6921029f98e5476adfa16ded327fd015b0e4b422a477b1fbffeb6378cd7a59b0
function _delegatedWorkersGroupMarkup(providers, models, delegatedStatus) {
  var prefs = delegatedStatus && delegatedStatus.prefs;
  var resolved = _delegatedWorkerResolvedRoute(prefs, models);
  var routeOptionsHtml = _delegatedWorkerRouteOptionsHtml(providers, models, resolved.modelRegistryId);
  var proxyStatus = delegatedStatus && delegatedStatus.proxy;
  var skillsStatus = delegatedStatus && delegatedStatus.skills;
  var checkedCaption = delegatedStatus && delegatedStatus.loadedAt
    ? ('checked ' + _timeAgo(new Date(delegatedStatus.loadedAt).toISOString()))
    : 'checking...';
  var launchSummary = _modelsCodingAgentPresets().map(function(preset) {
    return _modelsCodingAgentMeta(preset.name, _delegatedWorkerDefaultRouteLabel(providers, models, prefs, preset.cli));
  }).join('');
  return '<div data-delegated-workers-group style="margin-top:12px;border:1px solid var(--border,#414868);border-radius:8px;background:var(--bg-card,#24283b);padding:12px;">' +
    '<div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start;flex-wrap:wrap;margin-bottom:10px;">' +
      '<div style="min-width:0;">' +
        '<h2 style="margin:0;font-size:1em;color:var(--fg,#c0caf5);">Delegated Workers</h2>' +
        '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:2px;">Where a session sends implementation and testing when it delegates</div>' +
      '</div>' +
      '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">' +
        _delegatedWorkerProxyPillMarkup(proxyStatus) +
        '<span style="font-size:10px;color:var(--fg-dim,#565f89);">' + escHtml(checkedCaption) + '</span>' +
      '</div>' +
    '</div>' +
    '<div style="display:grid;grid-template-columns:1fr;gap:6px;max-width:420px;margin-bottom:12px;">' +
      '<label for="models-delegated-worker-route" style="font-size:10px;color:var(--fg-dim,#565f89);text-transform:uppercase;letter-spacing:0.4px;">Default worker route</label>' +
      '<input type="search" data-delegated-worker-route-filter placeholder="Type to narrow" aria-label="Filter worker routes" autocomplete="off" style="padding:7px 9px;border-radius:6px;border:1px solid var(--border,#414868);background:var(--bg,#1a1b26);color:var(--fg,#c0caf5);font-size:12px;">' +
      '<select data-delegated-worker-route id="models-delegated-worker-route" style="padding:7px 9px;border-radius:6px;border:1px solid var(--border,#414868);background:var(--bg,#1a1b26);color:var(--fg,#c0caf5);font-size:12px;">' +
        routeOptionsHtml +
      '</select>' +
      _delegatedWorkerEffectiveLinesMarkup(providers, prefs, models) +
    '</div>' +
    '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:9px;background:var(--bg,#1a1b26);border-radius:7px;padding:10px;margin-bottom:10px;">' +
      launchSummary +
    '</div>' +
    '<div style="font-size:11px;color:var(--fg-dim,#565f89);line-height:1.4;margin-bottom:10px;">Held by CTM. Workers receive a per-launch token that expires with the session.</div>' +
    '<div style="border-top:1px solid var(--border,#414868);padding-top:10px;">' +
      _ctmSkillsCardMarkup(skillsStatus) +
    '</div>' +
  '</div>' + (typeof LeadDefaultModelUi !== 'undefined' ? LeadDefaultModelUi.groupMarkup() : '');
}

// Each lead agent's effective delegate model: GET /api/models/delegate-prefs?agent=<agent>. A
// failed read is null for that agent (the group renders "unavailable"), never a guess. `agents`
// defaults to the two native workers (the shared select's contract); the group passes every row it
// renders, so a routed-only lead's picker reflects its stored routed pick too.
function _fetchDelegatePrefs(agents) {
  var list = Array.isArray(agents) && agents.length ? agents : _DELEGATE_WORKER_AGENTS;
  return Promise.all(list.map(function(agent) {
    return fetch(_modelsApiUrl('/api/models/delegate-prefs?agent=' + encodeURIComponent(agent)))
      .then(function(r) { return r.ok ? r.json() : null; })
      .then(function(body) { return body && body.effective ? body.effective : null; })
      .catch(function() { return null; });
  })).then(function(picks) {
    var prefs = {};
    list.forEach(function(agent, i) { prefs[agent] = picks[i]; });
    return prefs;
  });
}

// Applies _delegatedWorkerDefaultWrites() and fails loudly on the first refused request.
async function _saveDelegateDefaults(modelRow, provider, agents) {
  var writes = _delegatedWorkerDefaultWrites(modelRow, provider, agents);
  for (var i = 0; i < writes.length; i += 1) {
    var write = writes[i];
    var res = write.method === 'PUT'
      ? await fetch(_modelsApiUrl('/api/models/delegate-prefs'), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(write.body) })
      : await fetch(_modelsApiUrl('/api/models/delegate-prefs/' + encodeURIComponent(write.scope_key)), { method: 'DELETE' });
    if (!res.ok) {
      var detail = await res.json().catch(function() { return {}; });
      throw new Error(detail.message || detail.error || ('HTTP ' + res.status));
    }
  }
}

// Fetches proxy health (oauth-proxy-supervisor's /_health, surfaced loopback-only,
// via the existing GET /api/setup/oauth-proxy/status endpoint) plus the
// CTM skills-plugin status, once, cached like _ensureModelsAgentStatus above.
function _ensureDelegatedWorkerStatus(force) {
  if (_delegatedWorkerStatusLoading && _delegatedWorkerStatusPromise) return _delegatedWorkerStatusPromise;
  if (_delegatedWorkerStatus && !force) return Promise.resolve(_delegatedWorkerStatus);
  if (force) _delegatedWorkerStatus = null;
  _delegatedWorkerStatusLoading = true;
  _delegatedWorkerStatusPromise = Promise.all([
    fetch(_modelsApiUrl('/api/setup/oauth-proxy/status')).then(function(r) { return r.ok ? r.json() : null; }).catch(function() { return null; }),
    fetch(_modelsApiUrl('/api/skills/ctm-plugin/status')).then(function(r) { return r.ok ? r.json() : null; }).catch(function() { return null; }),
    _fetchDelegatePrefs(_DELEGATE_LEAD_AGENTS),
  ]).then(function(results) {
    _delegatedWorkerStatus = { proxy: results[0] || null, skills: results[1] || null, prefs: results[2], loadedAt: Date.now() };
    return _delegatedWorkerStatus;
  }).finally(function() {
    _delegatedWorkerStatusLoading = false;
    _delegatedWorkerStatusPromise = null;
    if (_isModelsRouteActive() && _modelsSectionTab === 'agents') {
      renderModelsCodingAgentRoutes(_modelsLastProviders || [], _modelsLastModels || []);
    }
  });
  return _delegatedWorkerStatusPromise;
}

// A boot-time managed-skill update broadcasts data-changed/managed-skills:
// refetch the skills status only when the Agents tab is showing it.
function modelsOnManagedSkillsChanged() {
  if (!_delegatedWorkerStatus) return;            // never fetched -> nothing to refresh
  if (!(_isModelsRouteActive() && _modelsSectionTab === 'agents')) { _delegatedWorkerStatus = null; return; }  // stale; refetch on next open
  _ensureDelegatedWorkerStatus(true);
}

async function installCodingAgentHooks(agentIds, button, opts) {
  opts = opts || {};
  var ids = _modelsCodingAgentNormalizeIds(agentIds);
  if (!ids.length) return false;
  var isRefresh = !!opts.refresh;
  var prior = button ? button.textContent : '';
  if (button) {
    button.disabled = true;
    button.textContent = isRefresh ? (ids.length > 1 ? 'Refreshing all...' : 'Refreshing...') : (ids.length > 1 ? 'Enabling all...' : 'Enabling...');
  }
  try {
    var failures = [];
    var verifyFailures = [];
    var installedCount = 0;
    for (var i = 0; i < ids.length; i++) {
      var agentId = ids[i];
      var preset = _modelsCodingAgentPresetById(agentId);
      var res = await fetch(_modelsApiUrl('/api/otel/install?agent=' + encodeURIComponent(agentId)), { method: 'POST' });
      var data = await res.json().catch(function() { return {}; });
      if (!res.ok || data.ok === false) {
        if (data.status && data.status.state !== 'installed') {
          // The write succeeded but the server re-read the file and it does not verify.
          verifyFailures.push({ name: preset ? preset.name : agentId, missing: Array.isArray(data.status.missing) ? data.status.missing : [] });
          failures.push((preset ? preset.name : agentId) + ': Config was written but does not verify');
        } else {
          failures.push((preset ? preset.name : agentId) + ': ' + (data.error || 'Hook install failed'));
        }
      } else {
        installedCount++;
      }
    }
    if (verifyFailures.length) {
      if (typeof opts.onVerifyFailure === 'function') opts.onVerifyFailure(verifyFailures);
      await _ensureModelsAgentStatus(true);
    }
    if (failures.length) throw new Error(failures.join('; '));
    if (button) {
      button.textContent = isRefresh ? 'Refreshed' : (ids.length > 1 ? 'Enabled' : 'Installed');
      button.style.color = '#9ece6a';
    }
    if (typeof toast === 'function') {
      toast(isRefresh ? 'Live status refreshed' : 'Live status enabled', { type: 'success', duration: 2500 });
    }
    if (installedCount) {
      await _ensureModelsAgentStatus(true);
    }
    return true;
  } catch (e) {
    if (button) {
      button.textContent = isRefresh ? 'Refresh failed' : 'Failed';
      button.style.color = '#f7768e';
      button.title = e.message;
    }
    if (typeof toast === 'function') {
      toast('Hook setup failed: ' + e.message, { type: 'error', duration: 8000 });
    }
    return false;
  } finally {
    if (button) {
      setTimeout(function() {
        button.disabled = false;
        button.textContent = prior || (ids.length > 1 ? 'Enable live status' : 'Enable live status');
        button.style.color = '';
        button.title = '';
      }, 2500);
    }
  }
}

function closeCodingAgentHookSetupDialog() {
  _codingAgentHookSetupDialogOpen = false;
  _codingAgentHookSetupPendingKey = '';
  document.removeEventListener('keydown', _codingAgentHookSetupEscape, true);
  var overlay = document.getElementById('coding-agent-hooks-modal');
  if (overlay) overlay.classList.add('hidden');
}

// The one close path: Not now, Enable (after a successful install), overlay click and Escape
// all end here, and a checked "Do not ask again" is saved here and nowhere else.
function closeWithDismissal() {
  var box = document.getElementById('coding-agent-hooks-dismiss');
  var presets = _codingAgentHookSetupPresets;
  closeCodingAgentHookSetupDialog();
  if (box && box.checked && presets.length) _modelsCodingAgentDismissPrompt(presets);
}

// The generic Escape handler hides every open .modal-overlay directly, which would skip
// closeWithDismissal. This capture listener runs first while the dialog is open.
function _codingAgentHookSetupEscape(ev) {
  if (ev.key !== 'Escape' || !_codingAgentHookSetupDialogOpen) return;
  closeWithDismissal();
}

// "event (matcher) -> route" lines for the entries the server could not find after the write.
function _codingAgentHookMissingLines(missing) {
  return (missing || []).map(function(m) {
    return String(m.kind || '') + (m.matcher ? ' (' + m.matcher + ')' : '') + ' -> ' + String(m.route || '');
  });
}

function _codingAgentHookShowVerifyFailure(failures) {
  var el = document.getElementById('coding-agent-hooks-verify');
  if (!el) return;
  var html = '<div style="font-size:12px;color:#f7768e;font-weight:700;">Config was written but does not verify</div>';
  failures.forEach(function(f) {
    var lines = _codingAgentHookMissingLines(f.missing);
    html += '<div style="font-size:12px;color:var(--fg,#c0caf5);font-weight:700;margin-top:6px;">' + escHtml(f.name) + '</div>' +
      (lines.length
        ? '<ul style="margin:4px 0 0 18px;padding:0;color:var(--fg-dim,#565f89);font-size:12px;line-height:1.45;">' +
            lines.map(function(line) { return '<li data-verify-missing>' + escHtml(line) + '</li>'; }).join('') +
          '</ul>'
        : '');
  });
  el.innerHTML = DOMPurify.sanitize(html, { ADD_ATTR: ['style', 'data-verify-missing'] });
  el.style.display = 'block';
}

function _codingAgentHookPlanHtml(plan) {
  var changes = Array.isArray(plan && plan.changes) ? plan.changes : [];
  var changeHtml = changes.length
    ? changes.map(function(change) {
        return '<li style="margin:4px 0;">' + escHtml(change.description || '') + '</li>';
      }).join('')
    : '<li style="margin:4px 0;">Refresh CTM-owned hook entries.</li>';
  return '' +
    '<div style="border:1px solid var(--border,#414868);border-radius:8px;background:var(--bg,#1a1b26);padding:10px 12px;margin-top:10px;">' +
      '<div style="font-size:10px;color:var(--fg-dim,#565f89);text-transform:uppercase;letter-spacing:0.35px;margin-bottom:4px;">Config file</div>' +
      '<code style="font-size:12px;color:var(--fg,#c0caf5);word-break:break-all;">' + escHtml(plan && plan.filePath ? plan.filePath : 'agent config') + '</code>' +
      '<ul style="margin:9px 0 0 18px;padding:0;color:var(--fg-dim,#565f89);font-size:12px;line-height:1.45;">' + changeHtml + '</ul>' +
    '</div>';
}

async function showCodingAgentHookSetupDialog(agentIds, opts) {
  opts = opts || {};
  var ids = _modelsCodingAgentNormalizeIds(agentIds);
  if (!ids.length || _codingAgentHookSetupDialogOpen) return;
  var presets = ids.map(_modelsCodingAgentPresetById).filter(Boolean);
  if (!presets.length) return;
  var pendingKey = ids.join(',');
  var isBatch = presets.length > 1;
  var title = isBatch ? 'Enable CTM live status' : ('Enable CTM live status for ' + presets[0].name);
  _codingAgentHookSetupDialogOpen = true;
  _codingAgentHookSetupPendingKey = pendingKey;
  _codingAgentHookSetupAutoPromptKey = pendingKey;
  _codingAgentHookSetupPresets = presets;
  document.addEventListener('keydown', _codingAgentHookSetupEscape, true);

  var overlay = document.getElementById('coding-agent-hooks-modal');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'coding-agent-hooks-modal';
    overlay.className = 'modal-overlay hidden';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'coding-agent-hooks-title');
    document.body.appendChild(overlay);
  }

  overlay.classList.remove('hidden');
  overlay.innerHTML = DOMPurify.sanitize(
    '<div class="modal" style="width:min(620px,calc(100vw - 32px));max-height:calc(100vh - 36px);overflow:auto;">' +
      '<h3 id="coding-agent-hooks-title" style="margin:0 0 8px;font-size:18px;color:var(--fg,#c0caf5);">' + escHtml(title) + '</h3>' +
      '<p style="margin:0;color:var(--fg-dim,#565f89);font-size:13px;line-height:1.45;">CTM can wire detected coding agents into live session state. This updates only CTM-owned entries in local agent config files, after this approval.</p>' +
      '<div style="margin-top:12px;color:var(--fg-dim,#565f89);font-size:12px;">Loading install preview...</div>' +
      '<div class="btn-row">' +
        '<button type="button" class="btn" id="coding-agent-hooks-cancel">Not now</button>' +
        '<button type="button" class="btn primary" id="coding-agent-hooks-enable" disabled>Enable live status</button>' +
      '</div>' +
    '</div>',
    { ADD_TAGS: ['code'], ADD_ATTR: ['style', 'id', 'type', 'role', 'aria-modal', 'disabled'] },
  );
  // DOM focus is the
  // ONE source of truth for "who owns keys" -- move it into the modal now, not just after the
  // async plan preview replaces this markup below, so Escape pressed during the "Loading
  // install preview..." state also lands on the modal instead of a still-focused terminal.
  _focusModalPanel(overlay.querySelector('.modal'));

  var cancelBtn = document.getElementById('coding-agent-hooks-cancel');
  var enableBtn = document.getElementById('coding-agent-hooks-enable');
  if (cancelBtn) cancelBtn.addEventListener('click', closeWithDismissal);
  overlay.onclick = function(ev) {
    if (ev.target === overlay) closeWithDismissal();
  };

  try {
    var planResults = await Promise.all(ids.map(async function(agentId) {
      var preset = _modelsCodingAgentPresetById(agentId);
      try {
        var res = await fetch(_modelsApiUrl('/api/otel/plan-install?agent=' + encodeURIComponent(agentId)));
        var data = await res.json().catch(function() { return {}; });
        if (!res.ok || data.ok === false) throw new Error(data.error || 'Unable to preview hook install');
        return { agentId: agentId, preset: preset, plan: data.plan || null, error: '' };
      } catch (e) {
        return { agentId: agentId, preset: preset, plan: null, error: e.message || 'Unable to preview hook install' };
      }
    }));
    if (_codingAgentHookSetupPendingKey !== pendingKey) return;
    var installableIds = planResults.filter(function(item) { return item.plan && !item.error; }).map(function(item) { return item.agentId; });
    if (!installableIds.length) {
      throw new Error(planResults.map(function(item) {
        return (item.preset ? item.preset.name : item.agentId) + ': ' + item.error;
      }).join('; '));
    }
    var planHtml = planResults.map(function(item) {
      if (item.error) {
        return '<div style="border:1px solid rgba(247,118,142,0.45);border-radius:8px;background:rgba(247,118,142,0.08);padding:10px 12px;margin-top:10px;">' +
          '<div style="font-size:12px;color:var(--fg,#c0caf5);font-weight:700;margin-bottom:4px;">' + escHtml(item.preset ? item.preset.name : item.agentId) + '</div>' +
          '<div style="font-size:12px;color:#f7768e;line-height:1.45;">' + escHtml(item.error) + '</div>' +
        '</div>';
      }
      return '<div style="margin-top:10px;">' +
        '<div style="font-size:12px;color:var(--fg,#c0caf5);font-weight:700;margin-bottom:6px;">' + escHtml(item.preset ? item.preset.name : item.agentId) + '</div>' +
        _codingAgentHookPlanHtml(item.plan) +
      '</div>';
    }).join('');
    var h =
      '<div class="modal" style="width:min(620px,calc(100vw - 32px));max-height:calc(100vh - 36px);overflow:auto;">' +
        '<h3 id="coding-agent-hooks-title" style="margin:0 0 8px;font-size:18px;color:var(--fg,#c0caf5);">' + escHtml(title) + '</h3>' +
        '<p style="margin:0;color:var(--fg-dim,#565f89);font-size:13px;line-height:1.45;">CTM will update local coding-agent configs so these runtimes report start, stop, waiting, and tool-use state back to this CTM instance. Sessions still run without hooks; this makes status reliable.</p>' +
        planHtml +
        '<label style="display:flex;gap:8px;align-items:center;margin-top:12px;color:var(--fg-dim,#565f89);font-size:12px;">' +
          '<input type="checkbox" id="coding-agent-hooks-dismiss" style="width:auto;margin:0;"> Do not ask again for ' + escHtml(isBatch ? 'these agents' : presets[0].name) +
        '</label>' +
        '<div id="coding-agent-hooks-verify" role="alert" style="display:none;border:1px solid rgba(247,118,142,0.45);border-radius:8px;background:rgba(247,118,142,0.08);padding:10px 12px;margin-top:10px;"></div>' +
        '<div class="btn-row">' +
          '<button type="button" class="btn" id="coding-agent-hooks-cancel">Not now</button>' +
          '<button type="button" class="btn primary" id="coding-agent-hooks-enable">Enable live status' + (installableIds.length > 1 ? ' for ' + installableIds.length + ' agents' : '') + '</button>' +
        '</div>' +
      '</div>';
    overlay.innerHTML = DOMPurify.sanitize(h, { ADD_TAGS: ['code'], ADD_ATTR: ['style', 'id', 'type', 'role', 'aria-modal'] });
    // The plan preview swap above replaces the loading-state markup wholesale, which drops
    // whatever had DOM focus (the "Not now" button focused above no longer exists) -- reclaim
    // focus into the re-rendered panel for the same reason.
    _focusModalPanel(overlay.querySelector('.modal'));
    cancelBtn = document.getElementById('coding-agent-hooks-cancel');
    enableBtn = document.getElementById('coding-agent-hooks-enable');
    if (cancelBtn) cancelBtn.addEventListener('click', closeWithDismissal);
    if (enableBtn) enableBtn.addEventListener('click', async function() {
      var ok = await installCodingAgentHooks(installableIds, enableBtn, { onVerifyFailure: _codingAgentHookShowVerifyFailure });
      if (ok) closeWithDismissal();
    });
  } catch (e) {
    closeCodingAgentHookSetupDialog();
    if (typeof toast === 'function') {
      toast((opts.sessionLabel ? opts.sessionLabel + ': ' : '') + 'Hook setup preview failed: ' + e.message, {
        type: 'error',
        duration: 8000,
      });
    }
  }
}

function _codingAgentUpgradeIsRunning(job) {
  return !!(job && job.status === 'running');
}

function _codingAgentUpgradeIsTerminal(job) {
  return !!(job && (job.status === 'succeeded' || job.status === 'failed'));
}

function _codingAgentUpgradePhaseText(job) {
  if (!job) return 'Waiting';
  if (job.status === 'succeeded') return _codingAgentUpgradeSucceededText(job);
  if (job.status === 'failed') return 'Upgrade failed';
  if (job.phase === 'refreshing') return 'Refreshing version status';
  return 'Running updater';
}

function _codingAgentUpgradeJobFor(agentId) {
  var jobs = Object.values(_codingAgentUpgradeJobs || {}).filter(function(job) {
    return job && job.agent === agentId;
  }).sort(function(a, b) {
    return Number(b.updatedAt || b.startedAt || 0) - Number(a.updatedAt || a.startedAt || 0);
  });
  return jobs[0] || null;
}

function _codingAgentUpgradeJobsForIds(ids) {
  return (ids || []).map(function(id) {
    return _codingAgentUpgradeJobs[String(id || '')] || null;
  }).filter(Boolean);
}

function _codingAgentUpgradeAgentName(agentId) {
  var preset = _modelsCodingAgentPresetById(agentId);
  if (preset && preset.name) return preset.name;
  var info = _modelsAgentStatus && _modelsAgentStatus.versions && _modelsAgentStatus.versions.agents
    ? _modelsAgentStatus.versions.agents[agentId]
    : null;
  return (info && info.name) || String(agentId || 'Coding agent');
}

function _codingAgentUpgradeStatusClass(job) {
  if (!job) return '';
  if (job.status === 'succeeded') return ' done';
  if (job.status === 'failed') return ' failed';
  return '';
}

function _codingAgentUpgradeVisibleJobs() {
  return Object.values(_codingAgentUpgradeJobs || {}).filter(function(job) {
    return job && (job.status === 'running' || job.status === 'failed');
  }).sort(function(a, b) {
    return Number(b.updatedAt || b.startedAt || 0) - Number(a.updatedAt || a.startedAt || 0);
  });
}

function _codingAgentUpgradeHasRunningJob() {
  return Object.values(_codingAgentUpgradeJobs || {}).some(_codingAgentUpgradeIsRunning);
}

function _codingAgentUpgradeOutputHtml(job) {
  var entries = Array.isArray(job && job.output) ? job.output : [];
  if (!entries.length) return '<span class="system">Waiting for updater output...</span>';
  return entries.map(function(entry) {
    var cls = entry.stream === 'stderr' ? 'stderr' : (entry.stream === 'system' ? 'system' : 'stdout');
    return '<span class="' + cls + '">' + escHtml(entry.text || '') + '</span>';
  }).join('');
}

function _codingAgentUpgradeSyncJobs(payload, opts) {
  opts = opts || {};
  var prior = _codingAgentUpgradeJobs || {};
  var next = {};
  (payload && Array.isArray(payload.jobs) ? payload.jobs : []).forEach(function(job) {
    if (!job || !job.id) return;
    var old = prior[job.id] || {};
    job._notified = !!old._notified;
    job._versionRefreshed = !!old._versionRefreshed;
    next[job.id] = job;
  });
  _codingAgentUpgradeJobs = next;

  Object.values(_codingAgentUpgradeJobs).forEach(function(job) {
    var old = prior[job.id] || {};
    if (opts.notify && old.status === 'running' && _codingAgentUpgradeIsTerminal(job) && !job._notified) {
      job._notified = true;
      _codingAgentUpgradeEndToast(job);
      // Every job end refetches status: a failed or no-op job can still change what the card shows.
      if (!job._versionRefreshed) {
        job._versionRefreshed = true;
        _ensureModelsAgentStatus(true).catch(function(e) {
          console.warn('[agent-upgrade] version refresh failed after upgrade:', e && e.message ? e.message : e);
        });
      }
    }
  });
  if (_codingAgentUpgradeHasRunningJob()) _codingAgentUpgradeSchedulePoll(1200);
}

function _ensureCodingAgentUpgradeJobs(force) {
  var now = Date.now();
  if (!force && _codingAgentUpgradeJobsLoadedAt && now - _codingAgentUpgradeJobsLoadedAt < 2500) {
    return Promise.resolve(_codingAgentUpgradeJobs);
  }
  if (_codingAgentUpgradeJobsPromise) return _codingAgentUpgradeJobsPromise;
  _codingAgentUpgradeJobsPromise = fetch(_modelsApiUrl('/api/models/agent-versions/upgrade-jobs'))
    .then(function(r) { return r.ok ? r.json() : null; })
    .then(function(data) {
      _codingAgentUpgradeJobsLoadedAt = Date.now();
      _codingAgentUpgradeSyncJobs(data || { jobs: [] }, { notify: false });
      if (_isModelsRouteActive() && _modelsSectionTab === 'agents') _modelsRefreshAgentStatusUi();
      return _codingAgentUpgradeJobs;
    })
    .catch(function(e) {
      console.warn('[agent-upgrade] initial job status failed:', e && e.message ? e.message : e);
      return _codingAgentUpgradeJobs;
    })
    .finally(function() {
      _codingAgentUpgradeJobsPromise = null;
    });
  return _codingAgentUpgradeJobsPromise;
}

function _codingAgentUpgradeSchedulePoll(delayMs) {
  if (_codingAgentUpgradePollTimer) clearTimeout(_codingAgentUpgradePollTimer);
  if (!_codingAgentUpgradeHasRunningJob()) {
    _codingAgentUpgradePollTimer = null;
    return;
  }
  _codingAgentUpgradePollTimer = setTimeout(_codingAgentUpgradePoll, Math.max(500, Number(delayMs) || 1200));
}

async function _codingAgentUpgradePoll() {
  _codingAgentUpgradePollTimer = null;
  try {
    var res = await fetch(_modelsApiUrl('/api/models/agent-versions/upgrade-jobs'));
    var data = await res.json().catch(function() { return {}; });
    if (res.ok && data && data.ok !== false) {
      _codingAgentUpgradeSyncJobs(data, { notify: true });
      if (_codingAgentUpgradeDialogOpen && _codingAgentUpgradeDialogMode === 'batch') {
        _codingAgentUpgradeRenderBatchDialog();
      } else if (_codingAgentUpgradeDialogOpen && _codingAgentUpgradeDialogJobId) {
        var job = _codingAgentUpgradeJobs[_codingAgentUpgradeDialogJobId];
        if (job) _codingAgentUpgradeRenderJobDialog(job);
      }
      _modelsRefreshAgentStatusUi();
    }
  } catch (e) {
    console.warn('[agent-upgrade] poll failed:', e && e.message ? e.message : e);
  }
  if (_codingAgentUpgradeHasRunningJob()) _codingAgentUpgradeSchedulePoll(1200);
}

function _codingAgentUpgradeStoreJob(job) {
  if (!job || !job.id) return;
  _codingAgentUpgradeJobsLoadedAt = Date.now();
  _codingAgentUpgradeSyncJobs({ jobs: Object.values(_codingAgentUpgradeJobs || {}).concat([job]) }, { notify: false });
  _modelsRefreshAgentStatusUi();
}

function _codingAgentUpgradeHideRunning(job) {
  var mode = _codingAgentUpgradeDialogMode;
  var batchJobs = mode === 'batch' ? _codingAgentUpgradeJobsForIds(_codingAgentUpgradeDialogJobIds) : [];
  var pendingCount = mode === 'batch' ? (_codingAgentUpgradeDialogPendingAgentIds || []).length : 0;
  var runningCount = mode === 'batch'
    ? (batchJobs.filter(_codingAgentUpgradeIsRunning).length + pendingCount)
    : (_codingAgentUpgradeIsRunning(job) ? 1 : 0);
  var batchTotal = mode === 'batch' ? (_codingAgentUpgradeDialogTotal || (batchJobs.length + pendingCount)) : 0;
  closeCodingAgentUpgradeDialog({ silent: true });
  if (mode === 'batch' && runningCount && typeof toast === 'function') {
    toast(runningCount + ' of ' + batchTotal + ' coding agent update' + (batchTotal === 1 ? '' : 's') + ' still running. Use View progress on the Coding Agents tab.', { type: 'info', duration: 5000 });
  } else if (_codingAgentUpgradeIsRunning(job) && typeof toast === 'function') {
    toast(job.name + ' upgrade is still running. Use View progress on the Coding Agents tab.', { type: 'info', duration: 5000 });
  }
}

function showCodingAgentUpgradeJob(jobId) {
  var job = _codingAgentUpgradeJobs[String(jobId || '')];
  if (!job) return;
  _codingAgentUpgradeDialogOpen = true;
  _codingAgentUpgradeDialogMode = 'single';
  var overlay = document.getElementById('coding-agent-upgrade-modal');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'coding-agent-upgrade-modal';
    overlay.className = 'modal-overlay hidden';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'coding-agent-upgrade-title');
    document.body.appendChild(overlay);
  }
  overlay.classList.remove('hidden');
  _codingAgentUpgradeRenderJobDialog(job);
}

function showCodingAgentUpgradeBatchProgress(jobIds) {
  var ids = (jobIds || _codingAgentUpgradeVisibleJobs().map(function(job) { return job.id; }))
    .map(function(id) { return String(id || ''); })
    .filter(Boolean);
  if (!ids.length) return;
  _codingAgentUpgradeDialogOpen = true;
  _codingAgentUpgradeDialogMode = 'batch';
  _codingAgentUpgradeDialogJobId = '';
  _codingAgentUpgradeDialogJobIds = Array.from(new Set(ids));
  _codingAgentUpgradeDialogPendingAgentIds = [];
  _codingAgentUpgradeDialogLiveConfirmIds = [];
  _codingAgentUpgradeDialogFailures = [];
  _codingAgentUpgradeDialogTotal = _codingAgentUpgradeDialogJobIds.length;
  var overlay = document.getElementById('coding-agent-upgrade-modal');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'coding-agent-upgrade-modal';
    overlay.className = 'modal-overlay hidden';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'coding-agent-upgrade-title');
    document.body.appendChild(overlay);
  }
  overlay.classList.remove('hidden');
  _codingAgentUpgradeRenderBatchDialog();
  if (_codingAgentUpgradeJobsForIds(_codingAgentUpgradeDialogJobIds).some(_codingAgentUpgradeIsRunning)) {
    _codingAgentUpgradeSchedulePoll(700);
  }
}

async function showCodingAgentUpgradeAllDialog() {
  var rows = _modelsCodingAgentUpgradableRows();
  var agentIds = Array.from(new Set(rows.map(function(info) { return info && info.id; }).filter(Boolean)));
  if (!agentIds.length) {
    if (typeof toast === 'function') toast('No coding-agent updates are ready to install', { type: 'info', duration: 3000 });
    return;
  }
  var existingRunningJobs = agentIds.map(_codingAgentUpgradeJobFor).filter(_codingAgentUpgradeIsRunning);
  var existingRunningAgents = new Set(existingRunningJobs.map(function(job) { return job.agent; }));
  var startIds = agentIds.filter(function(agentId) { return !existingRunningAgents.has(agentId); });
  _codingAgentUpgradeDialogOpen = true;
  _codingAgentUpgradeDialogMode = 'batch';
  _codingAgentUpgradeDialogJobId = '';
  _codingAgentUpgradeDialogJobIds = existingRunningJobs.map(function(job) { return job.id; });
  _codingAgentUpgradeDialogPendingAgentIds = startIds.slice();
  _codingAgentUpgradeDialogLiveConfirmIds = [];
  _codingAgentUpgradeDialogFailures = [];
  _codingAgentUpgradeDialogTotal = agentIds.length;
  var overlay = document.getElementById('coding-agent-upgrade-modal');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'coding-agent-upgrade-modal';
    overlay.className = 'modal-overlay hidden';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'coding-agent-upgrade-title');
    document.body.appendChild(overlay);
  }
  overlay.classList.remove('hidden');
  _codingAgentUpgradeRenderBatchDialog();
  if (!startIds.length) {
    _codingAgentUpgradeSchedulePoll(700);
    return;
  }
  var results = await Promise.all(startIds.map(async function(agentId) {
    try {
      var upgradeRes = await fetch(_modelsApiUrl('/api/models/agent-versions/upgrade'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent: agentId }),
      });
      var upgradeData = await upgradeRes.json().catch(function() { return {}; });
      // The server's 409 means "needs confirm", not failure — offer the confirm row, never retry.
      if (upgradeRes.status === 409 && upgradeData && upgradeData.error === 'upgrade_live_sessions') {
        return { agentId: agentId, liveConfirm: { id: agentId, liveSessions: upgradeData.liveSessions || [] } };
      }
      if (!upgradeRes.ok || upgradeData.ok === false) throw new Error(upgradeData.error || 'Upgrade failed');
      if (!upgradeData.job) throw new Error('Upgrade job did not start');
      return { agentId: agentId, job: upgradeData.job };
    } catch (e) {
      return {
        agentId: agentId,
        failure: {
          agent: agentId,
          name: _codingAgentUpgradeAgentName(agentId),
          error: e && e.message ? e.message : String(e),
        },
      };
    }
  }));
  var dialogStillBatch = _codingAgentUpgradeDialogOpen && _codingAgentUpgradeDialogMode === 'batch';
  results.forEach(function(result) {
    if (result.job) {
      _codingAgentUpgradeStoreJob(result.job);
      if (dialogStillBatch && _codingAgentUpgradeDialogJobIds.indexOf(result.job.id) < 0) _codingAgentUpgradeDialogJobIds.push(result.job.id);
    }
    if (dialogStillBatch && result.liveConfirm) _codingAgentUpgradeDialogLiveConfirmIds.push(result.liveConfirm);
    if (dialogStillBatch && result.failure) _codingAgentUpgradeDialogFailures.push(result.failure);
  });
  if (dialogStillBatch) _codingAgentUpgradeDialogPendingAgentIds = [];
  if (dialogStillBatch) {
    _codingAgentUpgradeRenderBatchDialog();
  }
  var startedJobIds = results.map(function(result) { return result.job && result.job.id; }).filter(Boolean);
  var pollJobIds = dialogStillBatch ? _codingAgentUpgradeDialogJobIds : startedJobIds;
  if (_codingAgentUpgradeJobsForIds(pollJobIds).some(_codingAgentUpgradeIsRunning)) {
    _codingAgentUpgradeSchedulePoll(700);
  }
  var failedStarts = results.filter(function(result) { return !!result.failure; }).length;
  if (failedStarts && typeof toast === 'function') {
    toast(failedStarts + ' coding-agent update' + (failedStarts === 1 ? '' : 's') + ' failed to start', { type: 'error', duration: 7000 });
  }
}

function closeCodingAgentUpgradeDialog(opts) {
  opts = opts || {};
  _codingAgentUpgradeDialogOpen = false;
  _codingAgentUpgradeDialogMode = '';
  _codingAgentUpgradeDialogJobId = '';
  _codingAgentUpgradeDialogJobIds = [];
  _codingAgentUpgradeDialogPendingAgentIds = [];
  _codingAgentUpgradeDialogLiveConfirmIds = [];
  _codingAgentUpgradeDialogFailures = [];
  _codingAgentUpgradeDialogTotal = 0;
  var overlay = document.getElementById('coding-agent-upgrade-modal');
  if (overlay) overlay.classList.add('hidden');
}

function _codingAgentUpgradeCommandText(plan) {
  if (!plan) return '';
  var parts = [plan.command || plan.commandLabel || ''];
  (plan.args || []).forEach(function(arg) { parts.push(arg); });
  return parts.filter(Boolean).join(' ');
}

function _codingAgentUpgradeBatchRowHtml(item) {
  var job = item && item.job;
  var failure = item && item.failure;
  var agentId = (job && job.agent) || (failure && failure.agent) || (item && item.agentId) || '';
  var name = (job && job.name) || (failure && failure.name) || _codingAgentUpgradeAgentName(agentId);
  var statusText = failure ? 'Failed to start' : (job ? _codingAgentUpgradePhaseText(job) : 'Starting update job');
  var statusClass = failure ? ' failed' : (job && job.status === 'succeeded' ? ' done' : (job && job.status === 'failed' ? ' failed' : ''));
  var meterClass = failure ? ' failed' : _codingAgentUpgradeStatusClass(job);
  var commandText = job ? (job.commandLabel || _codingAgentUpgradeCommandText(job.plan)) : '';
  var outputHtml = failure
    ? '<span class="stderr">' + escHtml(failure.error || 'Update job did not start') + '</span>'
    : (job ? _codingAgentUpgradeOutputHtml(job) : '<span class="system">Waiting for updater job...</span>');
  return '<div class="agent-upgrade-row" data-agent-upgrade-row="' + escHtml(agentId) + '">' +
    '<div class="agent-upgrade-row-head">' +
      '<div style="min-width:0;">' +
        '<div class="agent-upgrade-row-title">' + escHtml(name) + '</div>' +
        '<div class="agent-upgrade-row-subtitle">' + escHtml(commandText || agentId || 'coding agent') + '</div>' +
      '</div>' +
      '<span class="agent-upgrade-row-status' + statusClass + '">' + escHtml(statusText) + '</span>' +
    '</div>' +
    '<div class="agent-upgrade-meter' + meterClass + '" aria-hidden="true"><span></span></div>' +
    '<pre class="agent-upgrade-console" aria-live="polite">' + outputHtml + '</pre>' +
  '</div>';
}

function _codingAgentUpgradeRenderBatchDialog() {
  var overlay = document.getElementById('coding-agent-upgrade-modal');
  if (!overlay) return;
  var jobs = _codingAgentUpgradeJobsForIds(_codingAgentUpgradeDialogJobIds);
  var failures = _codingAgentUpgradeDialogFailures || [];
  var jobAgents = new Set(jobs.map(function(job) { return job.agent; }));
  var failedAgents = new Set(failures.map(function(item) { return item.agent; }));
  var pendingIds = (_codingAgentUpgradeDialogPendingAgentIds || []).filter(function(agentId) {
    return !jobAgents.has(agentId) && !failedAgents.has(agentId);
  });
  var total = _codingAgentUpgradeDialogTotal || (jobs.length + failures.length + pendingIds.length);
  var runningCount = jobs.filter(_codingAgentUpgradeIsRunning).length + pendingIds.length;
  var failedCount = jobs.filter(function(job) { return job.status === 'failed'; }).length + failures.length;
  var doneCount = jobs.filter(function(job) { return job.status === 'succeeded'; }).length;
  var title = runningCount
    ? ('Updating ' + total + ' coding agent' + (total === 1 ? '' : 's'))
    : (failedCount ? 'Coding agent updates need attention' : 'Coding agent updates complete');
  var rows = [];
  pendingIds.forEach(function(agentId) { rows.push({ agentId: agentId }); });
  jobs.forEach(function(job) { rows.push({ job: job }); });
  failures.forEach(function(failure) { rows.push({ failure: failure }); });
  var liveConfirmEntries = (_codingAgentUpgradeDialogLiveConfirmIds || []).filter(function(entry) {
    var id = _codingAgentUpgradeLiveConfirmEntryId(entry);
    return !!id && !jobAgents.has(id) && !failedAgents.has(id);
  });
  var h =
    '<div class="modal" style="width:min(820px,calc(100vw - 32px));max-height:calc(100vh - 36px);overflow:auto;">' +
      '<h3 id="coding-agent-upgrade-title" style="margin:0 0 8px;font-size:18px;color:var(--fg,#c0caf5);">' + escHtml(title) + '</h3>' +
      '<div style="display:flex;justify-content:space-between;gap:12px;align-items:center;flex-wrap:wrap;color:var(--fg-dim,#565f89);font-size:12px;">' +
        '<span>' + doneCount + ' complete · ' + runningCount + ' running · ' + failedCount + ' failed</span>' +
        '<span>' + escHtml(runningCount ? 'Running in parallel' : 'Finished') + '</span>' +
      '</div>' +
      '<div class="agent-upgrade-meter' + (!runningCount && failedCount ? ' failed' : (!runningCount ? ' done' : '')) + '" style="margin-top:10px;" aria-hidden="true"><span></span></div>' +
      '<div class="agent-upgrade-batch-list">' + (rows.length ? rows.map(_codingAgentUpgradeBatchRowHtml).join('') : '<div class="agent-upgrade-row"><div class="agent-upgrade-row-title">No update jobs found</div></div>') + '</div>' +
      liveConfirmEntries.map(_codingAgentUpgradeLiveConfirmRowHtml).join('') +
      '<div class="btn-row">' +
        '<button type="button" class="btn" id="coding-agent-upgrade-hide">' + (runningCount ? 'Hide' : 'Close') + '</button>' +
      '</div>' +
    '</div>';
  overlay.innerHTML = DOMPurify.sanitize(h, {
    ADD_TAGS: ['code', 'pre', 'span'],
    ADD_ATTR: ['style', 'id', 'type', 'role', 'aria-modal', 'aria-live', 'aria-hidden', 'class', 'data-agent-upgrade-row', 'data-confirm-live-agent'],
  });
  overlay.querySelectorAll('.agent-upgrade-console').forEach(function(consoleEl) {
    consoleEl.scrollTop = consoleEl.scrollHeight;
  });
  overlay.querySelectorAll('[data-confirm-live-agent]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      var agentId = btn.getAttribute('data-confirm-live-agent');
      if (!agentId) return;
      closeCodingAgentUpgradeDialog();
      showCodingAgentUpgradeDialog(agentId);
    });
  });
  var hideBtn = document.getElementById('coding-agent-upgrade-hide');
  if (hideBtn) hideBtn.addEventListener('click', function() { _codingAgentUpgradeHideRunning(); });
  overlay.onclick = function(ev) {
    if (ev.target === overlay) _codingAgentUpgradeHideRunning();
  };
}

function _codingAgentUpgradeRenderJobDialog(job) {
  var preset = _modelsCodingAgentPresetById(job && job.agent);
  var overlay = document.getElementById('coding-agent-upgrade-modal');
  if (!overlay || !job) return;
  _codingAgentUpgradeDialogJobId = job.id;
  var running = _codingAgentUpgradeIsRunning(job);
  var meterClass = job.status === 'succeeded' ? ' done' : (job.status === 'failed' ? ' failed' : '');
  var title = (job.status === 'failed' ? 'Upgrade Failed: ' : 'Upgrading ') + escHtml(job.name || (preset && preset.name) || 'Coding Agent');
  var duration = job.durationMs ? Math.max(1, Math.round(job.durationMs / 1000)) + 's' : '';
  var h =
    '<div class="modal" style="width:min(720px,calc(100vw - 32px));max-height:calc(100vh - 36px);overflow:auto;">' +
      '<h3 id="coding-agent-upgrade-title" style="margin:0 0 8px;font-size:18px;color:var(--fg,#c0caf5);">' + title + '</h3>' +
      '<div style="display:flex;justify-content:space-between;gap:12px;align-items:center;flex-wrap:wrap;color:var(--fg-dim,#565f89);font-size:12px;">' +
        '<span>' + escHtml(_codingAgentUpgradePhaseText(job)) + '</span>' +
        '<span>' + escHtml(duration || (running ? 'Running' : '')) + '</span>' +
      '</div>' +
      '<div class="agent-upgrade-meter' + meterClass + '" style="margin-top:10px;" aria-hidden="true"><span></span></div>' +
      '<div style="border:1px solid var(--border,#414868);border-radius:8px;background:var(--bg-card,#24283b);padding:10px 12px;margin-top:10px;">' +
        '<div style="font-size:10px;color:var(--fg-dim,#565f89);text-transform:uppercase;letter-spacing:0.35px;margin-bottom:4px;">Command</div>' +
        '<code style="font-size:12px;color:var(--fg,#c0caf5);word-break:break-all;">' + escHtml(job.commandLabel || _codingAgentUpgradeCommandText(job.plan)) + '</code>' +
      '</div>' +
      '<pre class="agent-upgrade-console" aria-live="polite">' + _codingAgentUpgradeOutputHtml(job) + '</pre>' +
      (job.error ? '<div style="font-size:12px;color:var(--red,#f7768e);margin-top:8px;">' + escHtml(job.error) + '</div>' : '') +
      (job.refreshError ? '<div style="font-size:12px;color:var(--yellow,#e0af68);margin-top:8px;">' + escHtml(job.refreshError) + '</div>' : '') +
      _codingAgentUpgradeJobExplanationHtml(job) +
      '<div class="btn-row">' +
        '<button type="button" class="btn" id="coding-agent-upgrade-hide">' + (running ? 'Hide' : 'Close') + '</button>' +
      '</div>' +
    '</div>';
  overlay.innerHTML = DOMPurify.sanitize(h, {
    ADD_TAGS: ['code', 'pre', 'span'],
    ADD_ATTR: ['style', 'id', 'type', 'role', 'aria-modal', 'aria-live', 'aria-hidden', 'class', 'data-copy-manual-command'],
  });
  _codingAgentManualBindCopy(overlay, job.manual);
  var consoleEl = overlay.querySelector('.agent-upgrade-console');
  if (consoleEl) consoleEl.scrollTop = consoleEl.scrollHeight;
  var hideBtn = document.getElementById('coding-agent-upgrade-hide');
  if (hideBtn) hideBtn.addEventListener('click', function() {
    _codingAgentUpgradeHideRunning(job);
  });
  overlay.onclick = function(ev) {
    if (ev.target === overlay) _codingAgentUpgradeHideRunning(job);
  };
}

// The card is rebuilt with `el.innerHTML = …`, so a legitimate repaint
// (flow moved on, account changed) also throws away whatever the user had typed into
// the sign-in code box, its focus and its caret. Capture the drafts before the swap
// and put them back on the matching card after the bindings are attached. Pure DOM,
// no timers: a card whose new markup has no code box (the flow closed) drops its draft.
function _modelsCodingAgentCaptureSignInDrafts(el) {
  var drafts = [];
  if (!el || typeof el.querySelectorAll !== 'function') return drafts;
  var doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
  el.querySelectorAll('[data-coding-agent-card]').forEach(function(card) {
    var code = typeof card.querySelector === 'function' ? card.querySelector('[data-sign-in-code]') : null;
    if (!code) return;
    var error = typeof card.querySelector === 'function' ? card.querySelector('[data-sign-in-error]') : null;
    drafts.push({
      cardId: (card.dataset && card.dataset.codingAgentCard) || '',
      value: code.value,
      selectionStart: typeof code.selectionStart === 'number' ? code.selectionStart : null,
      selectionEnd: typeof code.selectionEnd === 'number' ? code.selectionEnd : null,
      focused: !!(doc && doc.activeElement && doc.activeElement === code),
      error: error ? error.textContent : null,
    });
  });
  return drafts;
}

function _modelsCodingAgentRestoreSignInDrafts(el, drafts) {
  if (!el || !drafts || !drafts.length) return;
  if (typeof el.querySelectorAll !== 'function') return;
  var byCard = {};
  drafts.forEach(function(draft) { byCard[draft.cardId] = draft; });
  el.querySelectorAll('[data-coding-agent-card]').forEach(function(card) {
    var draft = byCard[(card.dataset && card.dataset.codingAgentCard) || ''];
    if (!draft) return;
    var code = typeof card.querySelector === 'function' ? card.querySelector('[data-sign-in-code]') : null;
    if (!code) return;
    if (typeof draft.value === 'string') code.value = draft.value;
    if (typeof draft.error === 'string') {
      var error = typeof card.querySelector === 'function' ? card.querySelector('[data-sign-in-error]') : null;
      if (error) error.textContent = draft.error;
    }
    if (!draft.focused) return;
    if (typeof code.focus === 'function') code.focus();
    if (typeof code.setSelectionRange === 'function' && draft.selectionStart !== null && draft.selectionEnd !== null) {
      code.setSelectionRange(draft.selectionStart, draft.selectionEnd);
    }
  });
}

// The hub chip raises this when the fleet's episode set MOVED (public/js/app/usage-limit-
// chip.js), never on a tick that changed nothing — so a label being typed is not clobbered every 20 s.
// Off the Models route, or before this page has ever painted, there is nothing to repaint.
function _modelsUsageLimitRefreshCard() {
  if (typeof _isModelsRouteActive !== 'function' || !_isModelsRouteActive()) return;
  renderModelsCodingAgentRoutes(_modelsLastProviders || [], _modelsLastModels || []);
}

