// @split-classic-member v3 packages/ctm/public/js/app/models-tab.js 6
// @split-classic-source-sha256 6921029f98e5476adfa16ded327fd015b0e4b422a477b1fbffeb6378cd7a59b0
function renderModelsCodingAgentRoutes(providers, models) {
  var el = document.getElementById('models-coding-agents-section');
  if (!el) return;
  _ensureModelsAgentStatus(false);
  _ensureDelegatedWorkerStatus(false);
  if (_isModelsRouteActive() && _modelsSectionTab === 'agents') _ensureCodingAgentUpgradeJobs(false);
  var summary = _modelsCodingAgentSummary();
  var presets = _modelsCodingAgentPresets();
  var missingLivePresets = _modelsCodingAgentMissingLiveStatusPresets({ includeDismissed: false });
  var outdatedLivePresets = _modelsCodingAgentLiveStatusPresets('outdated', { includeDismissed: false });
  var updateRows = _modelsCodingAgentUpdateRows();
  var upgradableUpdateRows = _modelsCodingAgentUpgradableRows();
  var updateSignature = _modelsCodingAgentUpdateSignature(updateRows);
  var showUpdateBanner = updateRows.length && !_modelsCodingAgentUpdatesDismissed(updateSignature);
  var upgradeJobs = _codingAgentUpgradeVisibleJobs();
  var runningUpgradeJobs = upgradeJobs.filter(_codingAgentUpgradeIsRunning);
  var upgradeProgressTitle = upgradeJobs.length === 1
    ? (upgradeJobs[0].name || 'Coding agent') + ' upgrade ' + (_codingAgentUpgradeIsRunning(upgradeJobs[0]) ? 'running' : 'needs attention')
    : upgradeJobs.length + ' coding agent upgrades ' + (runningUpgradeJobs.length ? 'running' : 'need attention');
  var upgradeProgressDetail = upgradeJobs.length === 1
    ? _codingAgentUpgradePhaseText(upgradeJobs[0])
    : (runningUpgradeJobs.length + ' running · ' + (upgradeJobs.length - runningUpgradeJobs.length) + ' need attention');
  var h = '<section style="border-top:1px solid var(--border,#414868);padding-top:12px;">' +
    '<div style="display:flex;justify-content:space-between;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:10px;">' +
      '<div style="display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;min-width:0;">' +
        '<h2 style="margin:0;font-size:1em;color:var(--fg,#c0caf5);">Coding Agents</h2>' +
        '<span style="font-size:11px;color:var(--fg-dim,#565f89);">Session runtimes, CLI detection, and CTM live status</span>' +
      '</div>' +
      '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">' +
        '<span style="font-size:11px;color:' + summary.accent + ';">' + escHtml(summary.value + ' · ' + summary.detail) + '</span>' +
        _modelsCodingAgentAutoUpdateToggleHtml() +
        (upgradableUpdateRows.length
          ? '<button type="button" data-upgrade-all-agents style="padding:5px 10px;border-radius:5px;border:1px solid rgba(224,175,104,0.55);background:rgba(224,175,104,0.14);color:#e0af68;cursor:pointer;font-size:11px;font-weight:700;">Update all</button>'
          : '') +
        '<button type="button" data-refresh-agent-status style="padding:5px 10px;border-radius:5px;border:1px solid var(--border,#414868);background:transparent;color:var(--fg,#c0caf5);cursor:pointer;font-size:11px;">Refresh</button>' +
      '</div>' +
    '</div>' +
    (upgradeJobs.length
      ? '<div data-agent-upgrade-progress-banner style="border:1px solid rgba(122,162,247,0.45);background:rgba(122,162,247,0.08);border-radius:8px;padding:10px 12px;margin-bottom:10px;display:grid;grid-template-columns:1fr auto;gap:12px;align-items:center;">' +
          '<div style="min-width:0;">' +
            '<div style="font-size:13px;font-weight:700;color:var(--fg,#c0caf5);">' + escHtml(upgradeProgressTitle) + '</div>' +
            '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:2px;">' + escHtml(upgradeProgressDetail) + '</div>' +
            '<div class="agent-upgrade-meter' + (!runningUpgradeJobs.length ? ' failed' : '') + '" style="margin-top:7px;max-width:360px;"><span></span></div>' +
          '</div>' +
          (upgradeJobs.length === 1
            ? '<button type="button" data-view-upgrade-job="' + escHtml(upgradeJobs[0].id) + '" style="padding:6px 12px;border-radius:6px;border:1px solid rgba(122,162,247,0.55);background:rgba(122,162,247,0.12);color:var(--fg,#c0caf5);cursor:pointer;font-size:12px;font-weight:700;">View progress</button>'
            : '<button type="button" data-view-upgrade-batch style="padding:6px 12px;border-radius:6px;border:1px solid rgba(122,162,247,0.55);background:rgba(122,162,247,0.12);color:var(--fg,#c0caf5);cursor:pointer;font-size:12px;font-weight:700;">View progress</button>') +
        '</div>'
      : '') +
    (showUpdateBanner
      ? '<div data-agent-update-banner style="border:1px solid rgba(224,175,104,0.45);background:rgba(224,175,104,0.08);border-radius:8px;padding:10px 12px;margin-bottom:10px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">' +
          '<div style="min-width:0;">' +
            '<div style="font-size:13px;font-weight:700;color:var(--fg,#c0caf5);">' + updateRows.length + ' coding agent update' + (updateRows.length === 1 ? '' : 's') + ' available</div>' +
            '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:2px;">' + escHtml(updateRows.map(function(info) { return info.name + ' ' + (info.installedVersion || '?') + ' -> ' + (info.latestVersion || '?'); }).join(', ')) + '</div>' +
          '</div>' +
          '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">' +
            (upgradableUpdateRows.length
              ? '<button type="button" data-upgrade-all-agents style="padding:6px 12px;border-radius:6px;border:1px solid rgba(224,175,104,0.55);background:rgba(224,175,104,0.14);color:#e0af68;cursor:pointer;font-size:12px;font-weight:700;">Update all</button>'
              : '') +
            '<button type="button" data-review-agent-updates style="padding:6px 12px;border-radius:6px;border:1px solid rgba(224,175,104,0.55);background:rgba(224,175,104,0.14);color:#e0af68;cursor:pointer;font-size:12px;font-weight:700;">Review</button>' +
            '<button type="button" data-dismiss-agent-updates="' + escHtml(updateSignature) + '" style="padding:6px 10px;border-radius:6px;border:1px solid var(--border,#414868);background:transparent;color:var(--fg-dim,#565f89);cursor:pointer;font-size:12px;">Dismiss</button>' +
          '</div>' +
        '</div>'
      : '') +
    (outdatedLivePresets.length
      ? '<div data-live-status-update-banner style="border:1px solid rgba(224,175,104,0.45);background:rgba(224,175,104,0.08);border-radius:8px;padding:10px 12px;margin-bottom:10px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">' +
          '<div style="min-width:0;">' +
            '<div style="font-size:13px;font-weight:700;color:var(--fg,#c0caf5);">Live status needs an update</div>' +
            '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:2px;">' + escHtml(outdatedLivePresets.map(function(p) { return p.name; }).join(', ')) + '</div>' +
          '</div>' +
          '<button type="button" data-install-outdated-agent-hooks style="padding:6px 12px;border-radius:6px;border:1px solid rgba(224,175,104,0.55);background:rgba(224,175,104,0.14);color:#e0af68;cursor:pointer;font-size:12px;font-weight:700;">Update</button>' +
        '</div>'
      : '') +
    (missingLivePresets.length
      ? '<div data-live-status-missing-banner style="border:1px solid rgba(224,175,104,0.45);background:rgba(224,175,104,0.08);border-radius:8px;padding:10px 12px;margin-bottom:10px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">' +
          '<div style="min-width:0;">' +
            '<div style="font-size:13px;font-weight:700;color:var(--fg,#c0caf5);">Enable live status for detected agents</div>' +
            '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:2px;">' + escHtml(missingLivePresets.map(function(p) { return p.name; }).join(', ')) + '</div>' +
          '</div>' +
          '<button type="button" data-install-missing-agent-hooks style="padding:6px 12px;border-radius:6px;border:1px solid rgba(224,175,104,0.55);background:rgba(224,175,104,0.14);color:#e0af68;cursor:pointer;font-size:12px;font-weight:700;">Enable live status</button>' +
        '</div>'
      : '') +
    '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:10px;">';
  presets.forEach(function(preset) {
    var status = _modelsCodingAgentStatusFor(preset, _modelsCodingAgentAccountFor(preset));
    var versionInfo = _modelsCodingAgentVersionFor(preset);
    var upgradeJob = _codingAgentUpgradeJobFor(preset.id);
    var upgradeRunning = _codingAgentUpgradeIsRunning(upgradeJob);
    var hookLabel = (status.hooksSupported === false)
      ? 'Managed terminal'
      : (status.hookReady ? 'Installed' : (status.hookOutdated ? 'Needs update' : (status.hookError ? 'Config attention' : 'Not enabled')));
    var cliLabel = status.cliReady ? ('Detected' + (status.path ? ' · ' + status.path : '')) : (status.stale ? 'Cached path stale' : 'Not detected on PATH');
    h += '<article data-coding-agent-card="' + escHtml(preset.id) + '" data-agent-state="' + escHtml(status.state) + '" data-agent-update="' + (versionInfo && versionInfo.hasUpdate ? 'true' : 'false') + '" data-agent-upgrade-job="' + (upgradeJob ? escHtml(upgradeJob.id) : '') + '" style="border:1px solid ' + (upgradeRunning ? 'rgba(122,162,247,0.62)' : (versionInfo && versionInfo.hasUpdate ? 'rgba(224,175,104,0.62)' : (status.state === 'ready' ? 'rgba(158,206,106,0.45)' : 'var(--border,#414868)'))) + ';border-radius:8px;background:var(--bg-card,#24283b);padding:12px;min-width:0;">' +
      '<div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start;margin-bottom:10px;">' +
        '<div style="display:flex;gap:9px;align-items:center;min-width:0;">' +
          '<span style="color:' + (preset.iconColor || preset.accent) + ';display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;">' + providerIconSvg(preset.agentIcon, 18) + '</span>' +
          '<div style="min-width:0;">' +
            '<div style="font-size:14px;font-weight:700;color:var(--fg,#c0caf5);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + escHtml(preset.name) + '</div>' +
            '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:2px;">Launch command: <code style="font-size:10px;background:var(--bg,#1a1b26);padding:1px 5px;border-radius:4px;">' + escHtml(preset.command) + '</code></div>' +
          '</div>' +
        '</div>' +
        '<div style="display:flex;gap:6px;align-items:center;justify-content:flex-end;flex-wrap:wrap;">' +
          (upgradeRunning ? '<span style="font-size:10px;padding:3px 8px;border-radius:999px;background:rgba(122,162,247,0.14);border:1px solid rgba(122,162,247,0.55);color:#7aa2f7;font-weight:700;white-space:nowrap;">Upgrading...</span>' : '') +
          _modelsCodingAgentVersionBadge(versionInfo) +
          _modelsCodingAgentStatusPill(status) +
        '</div>' +
      '</div>' +
      '<div style="display:grid;grid-template-columns:1fr;gap:9px;background:var(--bg,#1a1b26);border-radius:7px;padding:10px;">' +
        _modelsCodingAgentMeta('CLI', cliLabel, status.cliReady ? '#9ece6a' : '#e0af68') +
        _modelsCodingAgentOtherInstallsHtml(versionInfo) +
        _modelsCodingAgentMeta('Version', upgradeRunning ? _codingAgentUpgradePhaseText(upgradeJob) : _modelsCodingAgentVersionText(versionInfo), upgradeRunning ? '#7aa2f7' : ((versionInfo && versionInfo.hasUpdate) ? '#e0af68' : 'var(--fg,#c0caf5)'), upgradeRunning ? null : { title: _modelsCodingAgentVersionTitle(versionInfo), dim: _modelsCodingAgentVersionDim(versionInfo) }) +
        (_modelsProviderIdForPreset(preset) ? _modelsCodingAgentMeta('Account', _modelsCodingAgentAccountText(preset), _modelsCodingAgentAccountColor(preset), { title: _modelsCodingAgentAccountTitle(preset) }) : '') +
        // The usage-limit panel, directly under this card's Account row and ONLY while
        // this provider has an episode open on this box — '' for every unaffected card.
        _modelsUsageLimitPanelHtml(preset) +
        _modelsCodingAgentMeta('CTM Status', hookLabel, (status.hooksSupported === false) ? (status.cliReady ? '#9ece6a' : 'var(--fg-dim,#565f89)') : (status.hookReady ? '#9ece6a' : '#e0af68')) +
        ((preset.id === 'codex' || preset.id === 'claude-code') && status.hooksSupported !== false ? _modelsCodingAgentMeta('OTLP telemetry', _modelsOtelReceiptText((((_modelsAgentStatus || {}).hooks || {}).agents || {})[preset.id]), 'var(--fg-dim,#565f89)') : '') +
        _modelsCodingAgentMeta('Model Source', preset.modelSource) +
        _modelsCodingAgentMeta('Config', preset.configPath) +
        _modelsCodingAgentMeta('Provider Link', _modelsCodingAgentProviderHint(providers, preset), 'var(--fg-dim,#565f89)') +
        _modelsCodingAgentMeta('Worker route', _delegatedWorkerDefaultRouteLabel(providers, models, _delegatedWorkerStatus && _delegatedWorkerStatus.prefs, preset.cli), 'var(--fg-dim,#565f89)') +
      '</div>' +
      '<div style="font-size:11px;color:var(--fg-dim,#565f89);line-height:1.4;margin-top:9px;">' + escHtml(status.detail) + '</div>' +
      _modelsCodingAgentAutoAttemptHtml(preset.id) +
      '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-top:10px;">' +
        ((status.hooksSupported === false)
          ? ''
          : '<button type="button" data-install-agent-hooks="' + escHtml(preset.id) + '" style="padding:5px 10px;border-radius:5px;border:1px solid var(--border,#414868);background:transparent;color:var(--fg,#c0caf5);cursor:pointer;font-size:11px;">' + (status.hookReady ? 'Refresh live status' : (status.hookOutdated ? 'Update live status' : 'Enable live status')) + '</button>') +
        (upgradeJob
          ? '<button type="button" data-view-upgrade-job="' + escHtml(upgradeJob.id) + '" style="padding:5px 10px;border-radius:5px;border:1px solid rgba(122,162,247,0.55);background:rgba(122,162,247,0.12);color:var(--fg,#c0caf5);cursor:pointer;font-size:11px;font-weight:700;">' + (upgradeRunning ? 'View progress' : 'View output') + '</button>'
          : '') +
        (upgradeRunning ? '' : _codingAgentUpgradeButtonHtml(preset.id, versionInfo)) +
        (!upgradeRunning && _modelsCodingAgentNeedsManual(versionInfo)
          ? '<button type="button" data-manual-update-agent="' + escHtml(preset.id) + '" style="padding:5px 10px;border-radius:5px;border:1px solid rgba(224,175,104,0.55);background:rgba(224,175,104,0.12);color:#e0af68;cursor:pointer;font-size:11px;font-weight:700;">How to update</button>'
          : '') +
        '<button type="button" data-refresh-agent-status="' + escHtml(preset.id) + '" title="Refresh CLI detection and CTM live-status wiring" style="padding:5px 10px;border-radius:5px;border:1px solid rgba(122,162,247,0.45);background:rgba(122,162,247,0.10);color:var(--fg,#c0caf5);cursor:pointer;font-size:11px;font-weight:700;">Check</button>' +
        _modelsProviderLoginActionsHtml(preset) +
      '</div>' +
    '</article>';
  });
  h += '</div>' +
    '<div style="margin-top:12px;border:1px solid var(--border,#414868);border-radius:8px;background:var(--bg-card,#24283b);padding:10px 12px;">' +
      '<div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start;flex-wrap:wrap;">' +
        '<div>' +
          '<div style="font-size:13px;font-weight:700;color:var(--fg,#c0caf5);">Upcoming runtimes</div>' +
          '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:3px;">Add a project <code style="font-size:10px;background:var(--bg,#1a1b26);padding:1px 5px;border-radius:4px;">.ctm.json</code> to launch any other CLI today; first-class setup arrives when a runtime needs CTM hooks.</div>' +
        '</div>' +
        '<div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;max-width:720px;">' +
          ['OpenCode', 'Aider', 'Cline', 'GitHub Copilot', 'Amazon Q', 'Kimi CLI', 'Shell'].map(function(name) {
            return '<span style="font-size:10px;color:var(--fg-dim,#565f89);background:var(--bg,#1a1b26);border:1px solid var(--border,#414868);border-radius:999px;padding:3px 8px;">' + escHtml(name) + '</span>';
          }).join('') +
        '</div>' +
      '</div>' +
    '</div>' +
    _delegatedWorkersGroupMarkup(providers, models, _delegatedWorkerStatus) +
  '</section>';
  // Whatever the user had typed into a sign-in code box survives this
  // rebuild — captured here, put back once the new markup is bound below.
  var signInDrafts = _modelsCodingAgentCaptureSignInDrafts(el);
  el.innerHTML = DOMPurify.sanitize(h, {
    ADD_TAGS: ['article', 'code', 'select', 'option'],
    ADD_ATTR: ['style', 'data-coding-agent-card', 'data-agent-state', 'data-agent-update', 'data-agent-update-banner', 'data-agent-upgrade-job', 'data-install-agent-hooks', 'data-install-missing-agent-hooks', 'data-install-outdated-agent-hooks', 'data-live-status-update-banner', 'data-live-status-missing-banner', 'data-refresh-agent-status', 'data-upgrade-agent', 'data-agent-auto-update-toggle', 'data-agent-other-installs', 'data-agent-auto-attempt', 'checked', 'data-upgrade-all-agents', 'data-view-upgrade-job', 'data-view-upgrade-batch', 'data-review-agent-updates', 'data-dismiss-agent-updates', 'data-delegated-worker-route', 'data-delegated-worker-route-filter', 'data-delegated-worker-effective', 'data-delegate-lead-row', 'data-delegate-lead-picker', 'placeholder', 'aria-label', 'autocomplete', 'data-delegated-workers-group', 'data-ctm-skill-row', 'type', 'disabled', 'title', 'id', 'for', 'value', 'selected', 'data-sign-in-agent', 'data-show-sign-in-tab', 'data-open-sign-in-page', 'data-sign-in-hint', 'data-sign-in-failed', 'data-sign-in-user-code', 'data-sign-in-copy-code', 'data-sign-in-code', 'data-sign-in-code-submit', 'data-sign-in-error', 'inputmode', 'spellcheck', 'href', 'target', 'rel', 'data-usage-limit-panel', 'data-usage-limit-episode', 'data-usage-limit-label-input', 'data-usage-limit-label-save', 'data-usage-limit-switch', 'maxlength'],
  });
  // The shared route select writes the two native workers; a routed-only lead's own picker
  // writes that ONE scope and carries no filter of its own.
  el.querySelectorAll('[data-delegated-worker-route], [data-delegate-lead-picker]').forEach(function(select) {
    var leadAgent = String(select.getAttribute('data-delegate-lead-picker') || '');
    var filter = select.parentNode.querySelector('[data-delegated-worker-route-filter]');
    if (filter) {
      modelsBindCappedFilter(filter, select, function() {
        return _delegatedWorkerRouteOptionList(_modelsLastProviders || [], _modelsLastModels || [], _delegatedWorkerParseRouteValue(select.value).modelRegistryId);
      });
    }
    select.addEventListener('change', async function() {
      var parsed = _delegatedWorkerParseRouteValue(select.value);
      select.disabled = true;
      try {
        var modelRow = parsed.modelRegistryId ? (_modelsFindModelById(_modelsLastModels, parsed.modelRegistryId) || null) : null;
        var providerRow = modelRow ? ((_modelsLastProviders || []).find(function(p) { return p && String(p.id) === String(modelRow.provider_id); }) || null) : null;
        await _saveDelegateDefaults(modelRow, providerRow, leadAgent ? [leadAgent] : null);
        var nextPrefs = await _fetchDelegatePrefs(_DELEGATE_LEAD_AGENTS);
        _delegatedWorkerStatus = Object.assign({}, _delegatedWorkerStatus || {}, { prefs: nextPrefs });
        if (typeof toast === 'function') toast('Delegated worker route saved', { type: 'success', duration: 1800 });
      } catch (e) {
        if (typeof toast === 'function') toast('Failed to save delegated worker route: ' + (e && e.message ? e.message : e), { type: 'error', duration: 4000, key: 'delegated-worker-route-save-failed' });
      } finally {
        renderModelsCodingAgentRoutes(_modelsLastProviders || [], _modelsLastModels || []);
      }
    });
  });
  el.querySelectorAll('[data-view-upgrade-job]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      showCodingAgentUpgradeJob(btn.dataset.viewUpgradeJob);
    });
  });
  el.querySelectorAll('[data-view-upgrade-batch]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      showCodingAgentUpgradeBatchProgress();
    });
  });
  el.querySelectorAll('[data-upgrade-all-agents]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      showCodingAgentUpgradeAllDialog();
    });
  });
  el.querySelectorAll('[data-review-agent-updates]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      _modelsCodingAgentDismissUpdates(updateSignature);
      var first = el.querySelector('[data-agent-update="true"]');
      if (first) first.scrollIntoView({ behavior: 'smooth', block: 'center' });
      _modelsRefreshAgentStatusUi();
    });
  });
  el.querySelectorAll('[data-dismiss-agent-updates]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      _modelsCodingAgentDismissUpdates(btn.dataset.dismissAgentUpdates || updateSignature);
      _modelsRefreshAgentStatusUi();
    });
  });
  el.querySelectorAll('[data-install-missing-agent-hooks]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      var ids = _modelsCodingAgentMissingLiveStatusPresets({ includeDismissed: false }).map(function(preset) { return preset.id; });
      showCodingAgentHookSetupDialog(ids);
    });
  });
  el.querySelectorAll('[data-install-outdated-agent-hooks]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      var ids = _modelsCodingAgentLiveStatusPresets('outdated', { includeDismissed: false }).map(function(preset) { return preset.id; });
      showCodingAgentHookSetupDialog(ids);
    });
  });
  el.querySelectorAll('[data-refresh-agent-status]').forEach(function(btn) {
    btn.addEventListener('click', async function() {
      var prior = btn.textContent;
      var card = btn.closest('[data-coding-agent-card]');
      var preset = card ? _modelsCodingAgentPresetById(card.dataset.codingAgentCard) : null;
      btn.disabled = true;
      btn.textContent = 'Checking...';
      try {
        await _ensureModelsAgentStatus(true);
        if (typeof toast === 'function') toast((preset ? preset.name : 'Coding agent') + ' status checked', { type: 'success', duration: 2000 });
      } catch (e) {
        if (typeof toast === 'function') toast('Live status check failed: ' + (e && e.message ? e.message : e), { type: 'error', duration: 5000 });
      } finally {
        setTimeout(function() {
          btn.disabled = false;
          btn.textContent = prior || 'Check';
        }, 1200);
      }
    });
  });
  el.querySelectorAll('[data-install-agent-hooks]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      var agentId = btn.dataset.installAgentHooks;
      var preset = _modelsCodingAgentPresetById(agentId);
      var status = preset ? _modelsCodingAgentStatusFor(preset) : null;
      if (status && !status.hookReady) showCodingAgentHookSetupDialog(agentId);
      else installCodingAgentHooks(agentId, btn, { refresh: true });
    });
  });
  el.querySelectorAll('[data-manual-update-agent]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      showCodingAgentManualUpdateDialog(btn.dataset.manualUpdateAgent);
    });
  });
  _codingAgentBindAutoUpdateToggle(el);
  el.querySelectorAll('[data-upgrade-agent]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      showCodingAgentUpgradeDialog(btn.dataset.upgradeAgent);
    });
  });
  el.querySelectorAll('[data-sign-in-agent]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      var preset = _modelsCodingAgentPresetById(btn.dataset.signInAgent);
      if (preset) _modelsProviderLoginStart(preset, btn);
    });
  });
  // The limits panel's two actions. "Save label" PUTs the display label (the identity
  // ref is resolved from the normalized episode in JS — it is never written into the DOM), and
  // "Switch account on this box" is ONLY a shortcut to the SAME login control the card already has:
  // it starts the provider's own login flow, reads no credential and logs nobody out.
  el.querySelectorAll('[data-usage-limit-label-save]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      var key = String(btn.dataset.usageLimitLabelSave || '');
      var episode = _modelsUsageLimitEpisodeByKey(key);
      if (!episode) return;
      var input = el.querySelector('[data-usage-limit-label-input="' + key + '"]');
      _modelsUsageLimitSaveLabel(episode, input ? input.value : '', btn);
    });
  });
  el.querySelectorAll('[data-usage-limit-switch]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      var preset = _modelsCodingAgentPresetById(btn.dataset.usageLimitSwitch);
      if (preset) _modelsProviderLoginStart(preset, btn);
    });
  });
  el.querySelectorAll('[data-show-sign-in-tab]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      var sessionId = btn.dataset.showSignInTab;
      if (!sessionId || typeof activateTab !== 'function') return;
      try { activateTab(sessionId); } catch (e) { /* expected: an already-closed tab cannot be activated */ }
    });
  });
  // The code entry: the submit button and Enter in the box both POST the
  // pasted value to the flow's provider, resolved from the card the markup sits in.
  el.querySelectorAll('[data-sign-in-code-submit], [data-sign-in-code]').forEach(function(node) {
    var submit = function() {
      var card = node.closest('[data-coding-agent-card]');
      var preset = card ? _modelsCodingAgentPresetById(card.dataset.codingAgentCard) : null;
      var providerId = preset ? _modelsProviderIdForPreset(preset) : '';
      var submitBtn = node.hasAttribute('data-sign-in-code-submit')
        ? node
        : node.parentNode.querySelector('[data-sign-in-code-submit]');
      _modelsProviderLoginSubmitCode(
        providerId,
        node.hasAttribute('data-sign-in-code') ? node : node.parentNode.querySelector('[data-sign-in-code]'),
        node.parentNode.querySelector('[data-sign-in-error]'),
        submitBtn,
      );
    };
    if (node.hasAttribute('data-sign-in-code-submit')) {
      node.addEventListener('click', submit);
      return;
    }
    node.addEventListener('keydown', function(ev) {
      if (ev.key !== 'Enter') return;
      ev.preventDefault();
      submit();
    });
  });
  el.querySelectorAll('[data-sign-in-copy-code]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      var codeEl = btn.parentNode.querySelector('[data-sign-in-user-code]');
      if (codeEl) _modelsProviderLoginCopyCode(codeEl.textContent, btn);
    });
  });
  // The bindings are attached — a draft the user was typing survives the
  // rebuild above, focus and caret included.
  _modelsCodingAgentRestoreSignInDrafts(el, signInDrafts);
  // Resumes the 2 s poll after a re-render while a flow is still open.
  _modelsProviderLoginEnsurePoll();
  if (!_codingAgentUpgradeHasRunningJob()) _maybePromptCodingAgentHookSetupFromAgentsTab();
}

function renderModelProviderAccessHeader(providers, models, healthData, gateways) {
  var el = document.getElementById('models-provider-access-header');
  if (!el) return;
  var unhealthy = 0;
  var healthProviders = (healthData && healthData.providers) || {};
  Object.keys(healthProviders).forEach(function(type) {
    if (healthProviders[type] && healthProviders[type].healthy === false) unhealthy++;
  });
  var ctmDefault = _modelsSetupDefaultSelection(providers);
  var defaultSummary = _modelsDefaultSummaryText(ctmDefault);
  var h = '<section style="margin:4px 0 10px;border-top:1px solid var(--border,#414868);padding-top:12px;">' +
    '<div style="display:flex;justify-content:space-between;gap:10px;align-items:center;flex-wrap:wrap;">' +
      '<div style="display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;min-width:0;">' +
        '<h2 style="margin:0;font-size:1em;color:var(--fg,#c0caf5);">Providers</h2>' +
        '<span style="font-size:11px;color:#ffd166;white-space:nowrap;">\u2605 ' + escHtml(defaultSummary) + '</span>' +
      '</div>' +
      '<span style="font-size:11px;color:var(--fg-dim,#565f89);white-space:nowrap;">' + escHtml(modelsMakersHeaderText(providers)) + (unhealthy ? ' · ' + unhealthy + ' unhealthy' : '') + '</span>' +
    '</div>' +
  '</section>';
  el.innerHTML = DOMPurify.sanitize(h, { ADD_ATTR: ['style'] });
  modelsDefaultsMount(el);
}

function renderModelOperationsHeader(shadowData, tierData, scoreData) {
  var el = document.getElementById('models-operations-header');
  if (!el) return;
  var shadow = (shadowData && shadowData.shadow) || {};
  var scoreRows = Array.isArray(scoreData && scoreData.scorecard) ? scoreData.scorecard.length : 0;
  // Quiet status (not a debug dump). Model count only once the scorecard has loaded
  // (it's lazy now, so it's 0 until then).
  var statusBits = [shadow.enabled ? 'Shadow on' : 'Shadow off'];
  if (scoreRows) statusBits.push(scoreRows.toLocaleString() + ' model' + (scoreRows === 1 ? '' : 's') + ' scored');
  var h = '<section style="margin-bottom:10px;border-top:1px solid var(--border,#414868);padding-top:12px;">' +
    '<div style="display:flex;justify-content:space-between;gap:10px;align-items:center;flex-wrap:wrap;">' +
      '<div style="display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;min-width:0;">' +
        '<h2 style="margin:0;font-size:1em;color:var(--fg,#c0caf5);">Model Operations</h2>' +
      '</div>' +
      '<span style="font-size:11px;color:var(--fg-dim,#565f89);white-space:nowrap;">' + escHtml(statusBits.join(' · ')) + '</span>' +
    '</div>' +
  '</section>';
  el.innerHTML = DOMPurify.sanitize(h, { ADD_ATTR: ['style'] });
}

function _modelsFindModelById(models, id) {
  if (!id) return null;
  return (models || []).find(function(model) { return model && model.id === id; }) || null;
}

function _modelRoutingHealthColor(status) {
  status = String(status || 'unknown').toLowerCase();
  if (status === 'healthy' || status === 'ok') return '#9ece6a';
  if (status === 'degraded' || status === 'warning') return '#e0af68';
  if (status === 'down' || status === 'error') return '#f7768e';
  return '#8b93b9';
}

function _modelRoutingHealthLabel(status) {
  status = String(status || 'unknown').toLowerCase();
  if (status === 'unknown') return 'not checked';
  if (status === 'ok') return 'healthy';
  if (status === 'down') return 'unhealthy';
  return status;
}

function _modelRoutingFailureRateLabel(health, fallbackStatus) {
  health = health || {};
  var circuit = health.circuit_breaker || null;
  var source = circuit || health.circuit_stats || health;
  var total = Number(source.total || 0);
  var failures = source.failures == null ? null : Number(source.failures);
  var pct = source.failure_rate_pct == null
    ? (source.failure_rate == null ? null : Math.round(Number(source.failure_rate || 0) * 100))
    : Number(source.failure_rate_pct);
  if (Number.isFinite(pct) && total > 0) {
    var details = [];
    if (Number.isFinite(failures)) details.push(failures + '/' + total);
    else details.push(total + ' calls');
    var windowMs = source.window_ms || health.failure_rate_window_ms || 0;
    if (health.failure_rate_source === 'last_check') details.push('last check');
    else if (windowMs) details.push(_modelRoutingCircuitDuration(windowMs));
    if ((source.low_sample === true || health.low_sample === true) && !circuit) details.push('low sample');
    var sample = ' (' + details.join(', ') + ')';
    return pct + '% errors' + sample;
  }
  var status = String((health && health.status) || fallbackStatus || 'unknown').toLowerCase();
  if (status === 'unknown') return 'not checked';
  if (status === 'healthy' || status === 'ok') return '0% errors';
  return _modelRoutingHealthLabel(status);
}

function _modelRoutingHealthPill(health, fallbackStatus) {
  health = health || {};
  var circuit = health.circuit_breaker || null;
  var status = (health && health.status) || fallbackStatus || 'unknown';
  var color = circuit ? '#e0af68' : _modelRoutingHealthColor(status);
  var label = _modelRoutingFailureRateLabel(health, fallbackStatus);
  var titleParts = [];
  if (health.failure_rate_source) titleParts.push('source: ' + health.failure_rate_source);
  if (health.last_error) titleParts.push('last error: ' + health.last_error);
  if (circuit) titleParts.push('auto-fallback active');
  return _modelRoutingPill(label, color, titleParts.join(' · '));
}

function _modelRoutingPolicyModeButton(policy, mode, label) {
  var settings = (policy && policy.settings) || {};
  var active = (settings.mode || 'smart') === mode;
  return '<button type="button" data-model-routing-mode="' + escHtml(mode) + '" style="padding:6px 10px;border-radius:999px;border:1px solid ' + (active ? 'var(--accent,#7aa2f7)' : 'var(--border,#414868)') + ';background:' + (active ? 'var(--accent,#7aa2f7)' : 'transparent') + ';color:' + (active ? '#1a1b26' : 'var(--fg,#c0caf5)') + ';cursor:pointer;font-size:11px;font-weight:700;">' + escHtml(label) + '</button>';
}

function _modelRoutingPolicyToggle(policy, key, label) {
  var settings = (policy && policy.settings) || {};
  var enabled = settings[key] !== false;
  return '<button type="button" data-model-routing-toggle="' + escHtml(key) + '" style="padding:6px 10px;border-radius:999px;border:1px solid ' + (enabled ? 'rgba(158,206,106,0.55)' : 'var(--border,#414868)') + ';background:' + (enabled ? 'rgba(158,206,106,0.12)' : 'transparent') + ';color:' + (enabled ? '#9ece6a' : 'var(--fg-dim,#565f89)') + ';cursor:pointer;font-size:11px;font-weight:700;">' + escHtml(label) + ': ' + (enabled ? 'On' : 'Off') + '</button>';
}

function _modelRoutingPill(label, color, title) {
  color = color || '#7aa2f7';
  return '<span' + (title ? ' title="' + escHtml(title) + '"' : '') + ' style="display:inline-flex;align-items:center;gap:5px;font-size:10px;color:' + color + ';background:' + color + '18;border:1px solid ' + color + '66;border-radius:999px;padding:3px 8px;font-weight:800;white-space:nowrap;">' + escHtml(label) + '</span>';
}

function _modelRoutingCircuitDuration(ms) {
  ms = Number(ms || 0);
  if (!Number.isFinite(ms) || ms <= 0) return 'now';
  var mins = Math.ceil(ms / 60000);
  if (mins < 60) return mins + 'm';
  var hours = Math.ceil(mins / 60);
  if (hours < 24) return hours + 'h';
  return Math.ceil(hours / 24) + 'd';
}

function _modelRoutingCircuitNotice(policy) {
  var circuits = Array.isArray(policy && policy.circuit_breakers)
    ? policy.circuit_breakers.filter(function(circuit) { return circuit && circuit.state === 'open'; })
    : [];
  if (!circuits.length) return '';
  var first = circuits[0] || {};
  var label = [first.provider, first.model].filter(Boolean).join(' / ') || 'provider model';
  var failures = Number(first.failures || 0);
  var total = Number(first.total || 0);
  var rate = first.failure_rate_pct != null
    ? Number(first.failure_rate_pct || 0)
    : Math.round(Number(first.failure_rate || 0) * 100);
  var probe = first.probe_due
    ? 'recovery probe due now'
    : ('next recovery probe in ' + _modelRoutingCircuitDuration(first.next_probe_in_ms));
  var windowLabel = first.window_ms ? _modelRoutingCircuitDuration(first.window_ms) : 'recent window';
  var more = circuits.length > 1 ? ' +' + (circuits.length - 1) + ' more' : '';
  return '<div style="margin:0 0 10px;border:1px solid rgba(224,175,104,0.42);background:rgba(224,175,104,0.08);border-radius:8px;padding:9px 10px;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;align-items:center;">' +
    '<div style="min-width:0;">' +
      '<div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;">' +
        _modelRoutingPill('Auto-fallback active' + more, '#e0af68') +
        '<span style="font-size:12px;font-weight:800;color:var(--fg,#c0caf5);word-break:break-word;">' + escHtml(label) + '</span>' +
      '</div>' +
      '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:3px;line-height:1.4;">' +
        escHtml(total ? (rate + '% errors over ' + windowLabel + ' (' + failures + '/' + total + '). Memda is routing 100% around it until recovery probes succeed.') : 'Memda is routing around this model until recovery probes succeed.') +
      '</div>' +
    '</div>' +
    '<span style="font-size:11px;color:#e0af68;font-weight:800;white-space:nowrap;">' + escHtml(probe) + '</span>' +
  '</div>';
}

function _modelRoutingRouteKey(route) {
  route = route || {};
  return route.route_key || [
    route.provider_id || '',
    route.runtime_type || route.provider_type || '',
    route.provider_type || '',
    route.model || route.model_id || '',
  ].join('|');
}

function _modelRoutingRouteId(route) {
  route = route || {};
  return String(route.id || route.provider_id || route.runtime_type || route.provider_type || '').trim();
}

function _modelRoutingCloneRoute(route) {
  route = route || {};
  return {
    id: _modelRoutingRouteId(route),
    route_key: _modelRoutingRouteKey(route),
    provider_id: route.provider_id || null,
    provider_type: route.provider_type || null,
    runtime_type: route.runtime_type || route.provider_type || null,
    provider_name: route.provider_name || null,
    label: route.label || route.provider_name || route.provider_type || 'Provider',
    model: route.model || route.model_id || '',
    model_id: route.model_id || route.model || '',
    role: 'fallback',
    source: route.source || null,
    connection_kind: route.connection_kind || null,
    route_policy: route.route_policy || null,
    runtime_access: route.runtime_access || null,
    health_status: route.health_status || (route.health && route.health.status) || null,
    health: route.health || (route.health_status ? { status: route.health_status } : null),
    reason: route.reason || '',
  };
}

// The stored list is the only authority: policy.routes (chain is its compat alias).
// routes[0] is the locked primary; the draft below is everything after it.
function _modelRoutingEditorStoredRoutes(policy) {
  if (Array.isArray(policy && policy.routes)) return policy.routes;
  return Array.isArray(policy && policy.chain) ? policy.chain : [];
}

function _modelRoutingEditorInitialRoutes(policy) {
  return _modelRoutingEditorStoredRoutes(policy).slice(1).map(function(route) { return _modelRoutingCloneRoute(route); });
}

function _modelRoutingEditorInitialAvailable(policy) {
  return (Array.isArray(policy && policy.available) ? policy.available : []).map(function(route) { return _modelRoutingCloneRoute(route); });
}

function _modelRoutingEditorRoutesForPolicy(policy) {
  if (!_modelsRoutingEditorRoutes) {
    _modelsRoutingEditorRoutes = _modelRoutingEditorInitialRoutes(policy);
  }
  return _modelsRoutingEditorRoutes;
}

function _modelRoutingEditorAvailableForPolicy(policy) {
  if (!_modelsRoutingEditorAvailable) {
    _modelsRoutingEditorAvailable = _modelRoutingEditorInitialAvailable(policy);
  }
  return _modelsRoutingEditorAvailable;
}

function _modelRoutingEditorResetDraft() {
  _modelsRoutingEditorRoutes = null;
  _modelsRoutingEditorAvailable = null;
  _modelsRoutingEditorSearch = '';
  _modelsRoutingEditorDragIndex = null;
  _modelsRoutingEditorDropTarget = null;
}

function _modelRoutingCandidateMarkup(candidate) {
  candidate = candidate || {};
  var circuit = candidate.health && candidate.health.circuit_breaker;
  var meta = [
    candidate.runtime_access || candidate.connection_kind || '',
    candidate.source || '',
    candidate.route_policy && candidate.route_policy !== 'auto' ? ('route ' + candidate.route_policy) : '',
  ].filter(Boolean).join(' · ');
  var roleColor = candidate.role === 'primary' ? '#ffd166' : '#bb9af7';
  return '<div data-model-routing-candidate-row data-model-routing-candidate-role="' + escHtml(candidate.role || 'fallback') + '" data-model-routing-candidate-provider="' + escHtml(candidate.provider_type || candidate.runtime_type || '') + '" style="display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:10px;align-items:center;padding:9px 10px;border:1px solid rgba(65,72,104,0.55);border-radius:8px;background:rgba(26,27,38,0.46);">' +
    '<span style="width:24px;height:24px;border-radius:999px;display:inline-flex;align-items:center;justify-content:center;border:1px solid ' + roleColor + '66;color:' + roleColor + ';background:' + roleColor + '14;font-size:11px;font-weight:900;">' + escHtml(candidate.order || '-') + '</span>' +
    '<div style="min-width:0;">' +
      '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">' +
        '<span style="font-size:12px;font-weight:800;color:var(--fg,#c0caf5);word-break:break-word;">' + escHtml(candidate.label || candidate.provider_name || candidate.provider_type || 'Provider') + '</span>' +
        _modelRoutingHealthPill(candidate.health, 'unknown') +
        (circuit ? _modelRoutingPill('auto-fallback', '#e0af68') : '') +
        _modelRoutingPill(candidate.role || 'fallback', roleColor) +
      '</div>' +
      '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:3px;word-break:break-word;">' + escHtml(candidate.model || 'provider default model') + (meta ? ' · ' + escHtml(meta) : '') + '</div>' +
    '</div>' +
    '<span style="font-size:10px;color:var(--fg-dim,#565f89);font-family:monospace;">' + escHtml(candidate.runtime_type || candidate.provider_type || '') + '</span>' +
  '</div>';
}

function _modelRoutingEditorRouteSearchText(route) {
  route = route || {};
  return [
    route.label,
    route.provider_name,
    route.provider_type,
    route.runtime_type,
    route.model,
    route.model_id,
    route.route_key,
    route.source,
    route.connection_kind,
    route.runtime_access,
  ].filter(Boolean).join(' ').toLowerCase();
}

function _modelRoutingEditorCandidatePool(policy) {
  return _modelRoutingEditorRoutesForPolicy(policy).concat(_modelRoutingEditorAvailableForPolicy(policy));
}

function _modelRoutingEditorFindCandidate(policy, key) {
  key = String(key || '');
  return _modelRoutingEditorCandidatePool(policy).find(function(route) {
    return _modelRoutingRouteKey(route) === key;
  }) || null;
}

function _modelRoutingEditorRowMarkup(route, index, total, options) {
  route = route || {};
  options = options || {};
  var available = options.available === true;
  var circuit = route.health && route.health.circuit_breaker;
  var meta = [
    route.runtime_access || route.connection_kind || '',
    route.source || '',
    route.route_policy && route.route_policy !== 'auto' ? ('route ' + route.route_policy) : '',
  ].filter(Boolean).join(' · ');
  var label = route.label || route.provider_name || route.provider_type || 'Provider';
  var accent = available ? '#9ece6a' : '#bb9af7';
  var rowAttrs = available
    ? 'data-model-routing-available-row="' + escHtml(route.route_key || '') + '" data-model-routing-editor-index="' + index + '"'
    : 'data-model-routing-editor-row="' + escHtml(route.route_key || '') + '" data-model-routing-editor-index="' + index + '"';
  return '<div ' + rowAttrs + ' style="display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:10px;align-items:center;padding:9px 10px;border:1px solid rgba(65,72,104,0.62);border-radius:8px;background:rgba(26,27,38,0.56);">' +
    '<span style="width:24px;height:24px;border-radius:999px;display:inline-flex;align-items:center;justify-content:center;border:1px solid ' + accent + '66;color:' + accent + ';background:' + accent + '14;font-size:11px;font-weight:900;">' + escHtml(options.displayOrder || '-') + '</span>' +
    '<div style="min-width:0;">' +
      '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">' +
        '<span style="font-size:12px;font-weight:800;color:var(--fg,#c0caf5);word-break:break-word;">' + escHtml(label) + '</span>' +
        _modelRoutingHealthPill(route.health, route.health_status || 'unknown') +
        (circuit ? _modelRoutingPill('auto-fallback', '#e0af68') : '') +
        _modelRoutingPill(available ? 'available' : 'fallback', accent) +
      '</div>' +
      '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:3px;word-break:break-word;">' + escHtml(route.model || route.model_id || 'provider default model') + (meta ? ' · ' + escHtml(meta) : '') + '</div>' +
    '</div>' +
    '<div style="display:flex;gap:5px;align-items:center;justify-content:flex-end;flex-wrap:wrap;">' +
      (available
        ? '<button type="button" data-model-routing-editor-action="add" data-model-routing-editor-index="' + index + '" aria-label="Add ' + escHtml(label) + ' to fallback order" title="Add to the end of the fallback order" style="min-width:72px;padding:6px 9px;border-radius:7px;border:1px solid rgba(158,206,106,0.45);background:rgba(158,206,106,0.12);color:#9ece6a;cursor:pointer;font-size:11px;font-weight:800;">Add</button>'
        : '<button type="button" data-model-routing-editor-action="remove" data-model-routing-editor-index="' + index + '" aria-label="Remove ' + escHtml(label) + ' from fallback order" title="Remove from the fallback order (it stays under Available)" style="width:28px;height:28px;border-radius:999px;border:1px solid rgba(247,118,142,0.48);background:rgba(247,118,142,0.13);color:#f7768e;cursor:pointer;font-size:18px;font-weight:900;line-height:1;">-</button>' +
          '<button type="button" draggable="true" data-model-routing-drag-index="' + index + '" aria-label="Drag ' + escHtml(label) + ' to reorder fallback routes" title="Drag to reorder. Keyboard: ArrowUp or ArrowDown." style="width:32px;height:32px;border-radius:8px;border:1px solid var(--border,#414868);background:rgba(65,72,104,0.34);color:var(--fg,#c0caf5);cursor:grab;font-size:16px;font-weight:900;letter-spacing:0;">☰</button>') +
    '</div>' +
  '</div>';
}

function _modelRoutingEditorToolbarMarkup(policy) {
  if (!_modelsRoutingEditorOpen || !policy) return '';
  var routes = _modelRoutingEditorRoutesForPolicy(policy);
  var available = _modelRoutingEditorAvailableForPolicy(policy);
  var h = '<div style="border:1px solid rgba(187,154,247,0.35);border-radius:10px;background:rgba(187,154,247,0.06);padding:11px 12px;margin-bottom:8px;">' +
    '<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:9px;">' +
      '<div style="min-width:0;">' +
        '<div style="font-size:12px;font-weight:900;color:var(--fg,#c0caf5);">Editing fallback order</div>' +
        '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:3px;line-height:1.35;">Default route stays first. Drag handles reorder fallbacks; minus moves a route to Available, where Add puts it back at the end.</div>' +
      '</div>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;">' +
        '<button type="button" data-model-routing-editor-save style="padding:6px 10px;border-radius:7px;border:1px solid var(--accent,#7aa2f7);background:var(--accent,#7aa2f7);color:#1a1b26;cursor:pointer;font-size:11px;font-weight:900;">Save order</button>' +
        '<button type="button" data-model-routing-editor-reset style="padding:6px 10px;border-radius:7px;border:1px solid rgba(224,175,104,0.55);background:rgba(224,175,104,0.10);color:#e0af68;cursor:pointer;font-size:11px;font-weight:800;">Reset to suggested</button>' +
        '<button type="button" data-model-routing-editor-cancel style="padding:6px 10px;border-radius:7px;border:1px solid var(--border,#414868);background:var(--bg,#1a1b26);color:var(--fg,#c0caf5);cursor:pointer;font-size:11px;font-weight:800;">Close</button>' +
      '</div>' +
    '</div>';
  h += '<div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin:3px 0 8px;">' +
    _modelRoutingPill((routes.length + 1) + ' in order', '#9ece6a') +
    _modelRoutingPill(available.length + ' available', '#7dcfff') +
  '</div>';
  h += '<div style="position:relative;">' +
    '<input type="search" data-model-routing-search-input placeholder="Search provider, model, or route id..." autocomplete="off" value="' + escHtml(_modelsRoutingEditorSearch || '') + '" style="width:100%;border:1px solid var(--border,#414868);border-radius:8px;background:var(--bg,#1a1b26);color:var(--fg,#c0caf5);padding:8px 10px;font-size:12px;outline:none;">' +
    '<div data-model-routing-search-results aria-live="polite" style="margin-top:7px;"></div>' +
  '</div>';
  h += '</div>';
  return h;
}

function _modelRoutingEditableChainMarkup(policy) {
  var primary = _modelRoutingEditorStoredRoutes(policy)[0] || null;
  var routes = _modelRoutingEditorRoutesForPolicy(policy);
  var available = _modelRoutingEditorAvailableForPolicy(policy);
  var h = _modelRoutingEditorToolbarMarkup(policy);
  // position:relative anchors the absolutely positioned drop indicator.
  h += '<div data-model-routing-editor-list style="position:relative;display:flex;flex-direction:column;gap:7px;">';
  if (primary) h += _modelRoutingCandidateMarkup({ ...primary, order: 1, role: 'primary' });
  if (routes.length) {
    routes.forEach(function(route, index) {
      h += _modelRoutingEditorRowMarkup(route, index, routes.length, { displayOrder: index + 2 });
    });
  } else {
    h += '<div style="border:1px dashed rgba(65,72,104,0.7);border-radius:8px;padding:10px 12px;color:var(--fg-dim,#565f89);font-size:12px;background:rgba(26,27,38,0.36);">No fallback routes. Add one from Available below.</div>';
  }
  h += '</div>';
  if (available.length) {
    h += '<div data-model-routing-editor-available-list style="margin-top:8px;display:flex;flex-direction:column;gap:7px;">' +
      '<div style="display:flex;align-items:center;gap:8px;color:var(--fg-dim,#565f89);font-size:11px;font-weight:900;text-transform:uppercase;letter-spacing:0.06em;padding:2px 4px;">Available <span style="font-size:10px;font-weight:800;">' + available.length + '</span></div>';
    available.forEach(function(route, index) {
      h += _modelRoutingEditorRowMarkup(route, index, available.length, { available: true, displayOrder: '+' });
    });
    h += '</div>';
  }
  return h;
}

function _modelRoutingPolicyMarkup(policy) {
  if (!policy) {
    // ERROR — show a friendly message + Retry, never a raw exception. The
    // technical detail is kept small/muted for debugging.
    if (_modelsRoutingPolicyError) {
      var raw = String(_modelsRoutingPolicyError || '');
      return '<div style="margin:12px 0 18px;border:1px solid rgba(224,175,104,0.45);background:linear-gradient(180deg,rgba(224,175,104,0.10),rgba(26,27,38,0.42));border-radius:10px;padding:12px 14px;">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">' +
          '<div style="min-width:0;">' +
            '<div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;">' +
              '<span style="font-size:12px;font-weight:900;color:var(--fg,#c0caf5);">Fallback Policy</span>' +
              _modelRoutingPill('Unavailable', '#e0af68') +
            '</div>' +
            '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:4px;line-height:1.4;">The provider-card default remains active. <span style="opacity:0.7;">(' + escHtml(raw) + ')</span></div>' +
          '</div>' +
          '<button type="button" data-model-routing-refresh style="padding:7px 13px;border-radius:8px;border:1px solid var(--accent,#7aa2f7);background:var(--accent,#7aa2f7);color:#1a1b26;cursor:pointer;font-size:11px;font-weight:800;">Retry</button>' +
        '</div>' +
      '</div>';
    }
    // LOADING — skeleton instead of a perpetual badge.
    var bar = function(w) { return '<div style="height:14px;width:' + w + ';border-radius:6px;background:rgba(122,162,247,0.18);animation:pulse 1.5s ease-in-out infinite;"></div>'; };
    var skelRow = '<div style="display:grid;grid-template-columns:24px minmax(0,1fr);gap:10px;align-items:center;padding:9px 10px;border:1px solid rgba(65,72,104,0.4);border-radius:8px;background:rgba(26,27,38,0.46);">' +
      '<div style="width:24px;height:24px;border-radius:999px;background:rgba(122,162,247,0.18);animation:pulse 1.5s ease-in-out infinite;"></div>' + bar('60%') + '</div>';
    return '<div style="margin:12px 0 18px;border:1px solid rgba(122,162,247,0.28);background:linear-gradient(180deg,rgba(122,162,247,0.06),rgba(26,27,38,0.42));border-radius:10px;padding:12px 14px;">' +
      '<div style="display:flex;align-items:center;gap:7px;margin-bottom:10px;">' +
        '<span style="font-size:12px;font-weight:900;color:var(--fg,#c0caf5);">Fallback Policy</span>' +
        _modelRoutingPill('Fallback loading', '#7aa2f7') +
      '</div>' +
      '<div style="display:flex;flex-direction:column;gap:7px;">' + skelRow + skelRow + '</div>' +
    '</div>';
  }
  var chain = _modelRoutingEditorStoredRoutes(policy);
  var excluded = Array.isArray(policy.excluded) ? policy.excluded : [];
  var settings = policy.settings || {};
  var fallbackCount = Math.max(0, chain.length - 1);
  var modeLabel = settings.mode === 'strict' ? 'Strict default' : 'Smart fallback';
  var availableCount = Array.isArray(policy.available) ? policy.available.length : 0;
  var sourceLabel = policy.persisted
    ? (chain.length + ' route' + (chain.length === 1 ? '' : 's') + ' · ' + availableCount + ' available')
    : 'Computed live';
  var h = '<div style="margin:12px 0 18px;border:1px solid rgba(122,162,247,0.34);background:linear-gradient(180deg,rgba(122,162,247,0.07),rgba(26,27,38,0.38));border-radius:10px;padding:12px 14px;">' +
    '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:10px;">' +
      '<div style="min-width:0;">' +
        '<div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;">' +
          '<span style="font-size:13px;font-weight:900;color:var(--fg,#c0caf5);">Fallback Policy</span>' +
          _modelRoutingPill('Effective Fallback Chain', '#7aa2f7') +
          _modelRoutingPill(modeLabel, settings.mode === 'strict' ? '#e0af68' : '#9ece6a') +
          _modelRoutingPill(fallbackCount + ' fallback' + (fallbackCount === 1 ? '' : 's'), '#bb9af7') +
          _modelRoutingPill(sourceLabel, '#7dcfff') +
        '</div>' +
        '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:4px;">' + escHtml(settings.mode === 'strict' ? 'Only the provider-card default is eligible.' : 'Memda tries the saved routes in order when a retryable provider failure occurs.') + '</div>' +
      '</div>' +
      '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;justify-content:flex-end;">' +
        _modelRoutingPolicyModeButton(policy, 'smart', 'Smart fallback') +
        _modelRoutingPolicyModeButton(policy, 'strict', 'Strict default') +
        _modelRoutingPolicyToggle(policy, 'cli_tail', 'CLI tail') +
        _modelRoutingPolicyToggle(policy, 'finalization_fallback', 'Final answer fallback') +
        '<button type="button" data-model-routing-edit style="padding:6px 10px;border-radius:999px;border:1px solid rgba(187,154,247,0.55);background:' + (_modelsRoutingEditorOpen ? 'rgba(187,154,247,0.20)' : 'rgba(187,154,247,0.08)') + ';color:#bb9af7;cursor:pointer;font-size:11px;font-weight:800;">' + (_modelsRoutingEditorOpen ? 'Editing order' : 'Edit order') + '</button>' +
        '<button type="button" data-model-routing-refresh style="padding:6px 10px;border-radius:999px;border:1px solid var(--border,#414868);background:var(--bg,#1a1b26);color:var(--fg,#c0caf5);cursor:pointer;font-size:11px;font-weight:700;">Refresh policy</button>' +
      '</div>' +
    '</div>';
  h += _modelRoutingCircuitNotice(policy);
  if (chain.length) {
    if (_modelsRoutingEditorOpen) {
      h += _modelRoutingEditableChainMarkup(policy);
    } else {
      h += '<div style="display:flex;flex-direction:column;gap:7px;">';
      chain.slice(0, 6).forEach(function(candidate) { h += _modelRoutingCandidateMarkup(candidate); });
      if (chain.length > 6) {
        h += '<div style="font-size:11px;color:var(--fg-dim,#565f89);padding:2px 4px;">+' + (chain.length - 6) + ' more fallback route' + (chain.length - 7 === 0 ? '' : 's') + '</div>';
      }
      h += '</div>';
    }
  } else {
    h += '<div style="border:1px solid rgba(247,118,142,0.45);background:rgba(247,118,142,0.10);border-radius:8px;padding:10px 12px;font-size:12px;color:#f7768e;">No usable provider is available. Add credentials or enable a local provider.</div>';
  }
  if (excluded.length) {
    h += '<details style="margin-top:8px;">' +
      '<summary style="cursor:pointer;color:var(--fg-dim,#565f89);font-size:11px;">' + excluded.length + ' excluded provider' + (excluded.length === 1 ? '' : 's') + '</summary>' +
      '<div style="margin-top:6px;display:flex;flex-direction:column;gap:5px;">';
    excluded.slice(0, 8).forEach(function(candidate) {
      h += '<div style="font-size:11px;color:var(--fg-dim,#565f89);display:flex;gap:8px;justify-content:space-between;border:1px solid rgba(65,72,104,0.45);border-radius:6px;padding:6px 8px;">' +
        '<span style="color:var(--fg,#c0caf5);">' + escHtml(candidate.label || candidate.provider_type || 'Provider') + '</span>' +
        '<span style="text-align:right;">' + escHtml(candidate.excluded_reason || 'Not included') + '</span>' +
      '</div>';
    });
    if (excluded.length > 8) h += '<div style="font-size:11px;color:var(--fg-dim,#565f89);">+' + (excluded.length - 8) + ' more</div>';
    h += '</div></details>';
  }
  if (settings.last_refreshed_at || settings.last_effective_at) {
    h += '<div style="font-size:10px;color:var(--fg-dim,#565f89);margin-top:8px;">Last generated: ' + escHtml(settings.last_refreshed_at || 'never') + (settings.last_effective_at ? ' · Effective: ' + escHtml(settings.last_effective_at) : '') + '</div>';
  }
  h += '</div>';
  return h;
}

function renderTaskRouteOverrides(providers, routingPolicy) {
  var el = document.getElementById('models-task-routes');
  if (!el) return;
  var ctmDefault = _modelsSetupDefaultSelection(providers);
  var routingDefault = routingPolicy && routingPolicy.default ? routingPolicy.default : null;
  var routingSettings = routingPolicy && routingPolicy.settings ? routingPolicy.settings : {};
  var routingChain = routingPolicy && Array.isArray(routingPolicy.chain) ? routingPolicy.chain : [];
  var defaultSummary = routingDefault && routingDefault.provider_name
    ? (routingDefault.provider_name + (routingDefault.model ? ' · ' + routingDefault.model : ''))
    : _modelsDefaultSummaryText(ctmDefault);
  var defaultSource = routingDefault && routingDefault.reason
    ? routingDefault.reason
    : _modelsDefaultRouteSourceText(ctmDefault);
  var fallbackSummary = !routingPolicy
    ? (_modelsRoutingPolicyError ? 'Fallback unavailable' : 'Fallback loading')
    : routingSettings.mode === 'strict'
    ? 'Strict default only'
    : ('Smart fallback · ' + Math.max(0, routingChain.length - 1) + ' fallback' + (Math.max(0, routingChain.length - 1) === 1 ? '' : 's'));
  var h = '<section class="shadow-config-panel model-routing-panel">' +
    '<div style="display:flex;justify-content:space-between;gap:12px;align-items:flex-start;flex-wrap:wrap;margin-bottom:12px;">' +
      '<div>' +
        '<div style="font-size:14px;font-weight:700;color:var(--fg,#c0caf5);">AI Routing</div>' +
        '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:3px;">The Defaults panel on the Providers tab sets the model for each role. This panel controls the fallback policy.</div>' +
      '</div>' +
      '<span id="models-task-routes-status" style="font-size:11px;color:var(--fg-dim,#565f89);min-height:16px;"></span>' +
    '</div>' +
    '<div style="display:grid;grid-template-columns:minmax(0,1fr) auto;gap:12px;align-items:center;border:1px solid rgba(122,162,247,0.30);background:linear-gradient(180deg,rgba(122,162,247,0.08),rgba(26,27,38,0.42));border-radius:10px;padding:12px 14px;margin-bottom:12px;">' +
      '<div style="min-width:0;">' +
        '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
          _modelRoutingPill('Default Route', '#ffd166') +
          _modelRoutingPill(fallbackSummary, routingPolicy ? '#bb9af7' : (_modelsRoutingPolicyError ? '#e0af68' : '#7aa2f7')) +
          '<span style="font-size:13px;color:var(--fg,#c0caf5);font-weight:700;word-break:break-word;">' + escHtml(defaultSummary) + '</span>' +
        '</div>' +
        '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:5px;line-height:1.4;">' + escHtml(defaultSource) + '</div>' +
      '</div>' +
      '<div style="display:flex;gap:7px;flex-wrap:wrap;justify-content:flex-end;align-items:center;">' +
        '<button type="button" data-models-edit-default-route="' + escHtml(ctmDefault.type || '') + '"' + (ctmDefault.type ? '' : ' disabled') + ' style="padding:6px 10px;border-radius:6px;border:1px solid rgba(255,209,102,0.55);background:rgba(255,209,102,0.12);color:#ffd166;cursor:' + (ctmDefault.type ? 'pointer' : 'not-allowed') + ';font-size:11px;font-weight:700;">Edit Provider Card</button>' +
        '<button type="button" data-models-change-default-route style="padding:6px 10px;border-radius:6px;border:1px solid var(--border,#414868);background:var(--bg,#1a1b26);color:var(--fg,#c0caf5);cursor:pointer;font-size:11px;">Change Default</button>' +
      '</div>' +
    '</div>' +
    _modelRoutingPolicyMarkup(routingPolicy);
  h += '</section>';
  el.innerHTML = DOMPurify.sanitize(h, {
    ADD_ATTR: ['style', 'id', 'class', 'type', 'title', 'role', 'placeholder', 'autocomplete', 'draggable', 'tabindex', 'data-models-edit-default-route', 'data-models-change-default-route', 'data-model-routing-mode', 'data-model-routing-toggle', 'data-model-routing-refresh', 'data-model-routing-edit', 'data-model-routing-candidate-row', 'data-model-routing-candidate-role', 'data-model-routing-candidate-provider', 'data-model-routing-editor-list', 'data-model-routing-editor-available-list', 'data-model-routing-available-row', 'data-model-routing-editor-row', 'data-model-routing-editor-action', 'data-model-routing-editor-index', 'data-model-routing-drag-index', 'data-model-routing-search-input', 'data-model-routing-search-results', 'data-model-routing-search-action', 'data-model-routing-route-key', 'data-model-routing-editor-save', 'data-model-routing-editor-reset', 'data-model-routing-editor-cancel', 'data-task-route-row', 'data-task-route-provider', 'data-task-route-model', 'aria-label', 'aria-live', 'value', 'selected', 'disabled'],
  });
  var editDefault = el.querySelector('[data-models-edit-default-route]');
  if (editDefault) editDefault.addEventListener('click', function() {
    var type = editDefault.getAttribute('data-models-edit-default-route') || '';
    if (!type) return;
    showModelProviderEditDialog(type);
  });
  var changeDefault = el.querySelector('[data-models-change-default-route]');
  if (changeDefault) changeDefault.addEventListener('click', function() {
    _modelsSetSectionTab('providers', true);
    setTimeout(function() { _modelsScrollToSection('models-provider-access-header'); }, 0);
    if (typeof toast === 'function') toast('Pick the Chat model in Defaults.', { type: 'info', duration: 3200 });
  });
  _wireModelRoutingPolicyControls(el);
}

async function _saveModelRoutingPolicyPatch(patch) {
  _setTaskRouteStatus('Saving routing policy...', 'info');
  try {
    var response = await fetch(_modelsApiUrl('/api/models/routing-policy'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch || {}),
    });
    var payload = await response.json().catch(function() { return {}; });
    if (!response.ok || payload.error) throw new Error(payload.error || 'Failed to save routing policy');
    _modelsLastRoutingPolicy = payload.policy || _modelsLastRoutingPolicy;
    _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
    _setTaskRouteStatus('Routing policy saved', 'success');
    if (typeof toast === 'function') toast('Routing policy saved', { type: 'success', duration: 1800 });
  } catch (err) {
    _setTaskRouteStatus(err && err.message ? err.message : 'Failed to save routing policy', 'error');
    if (typeof toast === 'function') toast('Routing policy save failed: ' + (err && err.message ? err.message : err), { type: 'error', duration: 4000 });
  }
}

async function _refreshModelRoutingPolicy() {
  _setTaskRouteStatus('Refreshing fallback policy...', 'info');
  try {
    var response = await fetch(_modelsApiUrl('/api/models/routing-policy/refresh'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    var payload = await response.json().catch(function() { return {}; });
    if (!response.ok || payload.error) throw new Error(payload.error || 'Failed to refresh routing policy');
    _modelsLastRoutingPolicy = payload.policy || payload;
    _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
    _setTaskRouteStatus('Fallback policy refreshed', 'success');
    if (typeof toast === 'function') toast('Fallback policy refreshed', { type: 'success', duration: 1800 });
  } catch (err) {
    _setTaskRouteStatus(err && err.message ? err.message : 'Failed to refresh routing policy', 'error');
    if (typeof toast === 'function') toast('Fallback refresh failed: ' + (err && err.message ? err.message : err), { type: 'error', duration: 4000 });
  }
}

async function _saveModelRoutingPolicyRoutes(routes, options) {
  options = options || {};
  _setTaskRouteStatus(options.reset ? 'Resetting fallback order...' : 'Saving fallback order...', 'info');
  try {
    var response = await fetch(_modelsApiUrl('/api/models/routing-policy/routes'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(options.reset ? { reset: true } : { routes: routes || [] }),
    });
    var payload = await response.json().catch(function() { return {}; });
    if (!response.ok || payload.error) {
      var failure = new Error(payload.error || 'Failed to save fallback routes');
      failure.code = payload.error || '';
      failure.routeId = payload.id || '';
      throw failure;
    }
    _modelsLastRoutingPolicy = payload.policy || _modelsLastRoutingPolicy;
    _modelRoutingEditorResetDraft();
    _modelsRoutingEditorOpen = false;
    _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
    _setTaskRouteStatus(options.reset ? 'Fallback order reset' : 'Fallback order saved', 'success');
    if (typeof toast === 'function') toast(options.reset ? 'Fallback order reset' : 'Fallback order saved', { type: 'success', duration: 1800 });
  } catch (err) {
    var message = err && err.code === 'unknown_route'
      ? 'Route "' + err.routeId + '" is no longer available. Remove it and save again.'
      : (err && err.message ? err.message : 'Failed to save fallback routes');
    _setTaskRouteStatus(message, 'error');
    if (typeof toast === 'function') toast('Fallback route save failed: ' + message, { type: 'error', duration: 5000 });
  }
}

// Save posts identities only; the server resolves everything else.
function _modelRoutingEditorSaveBody(policy) {
  var primary = _modelRoutingEditorStoredRoutes(policy)[0];
  return [primary].concat(_modelRoutingEditorRoutesForPolicy(policy)).filter(Boolean).map(function(route) {
    var identity = { id: _modelRoutingRouteId(route) };
    if (route.model_id) identity.model_id = route.model_id;
    return identity;
  });
}

function _modelRoutingEditorMutate(action, index) {
  var policy = _modelsLastRoutingPolicy;
  var routes = _modelRoutingEditorRoutesForPolicy(policy);
  var available = _modelRoutingEditorAvailableForPolicy(policy);
  index = Number(index);
  if (!Number.isFinite(index) || index < 0) return;
  if (action === 'add') {
    if (index >= available.length) return;
    routes.push(available.splice(index, 1)[0]);
  } else if (index >= routes.length) {
    return;
  } else if (action === 'up' && index > 0) {
    var above = routes[index - 1];
    routes[index - 1] = routes[index];
    routes[index] = above;
  } else if (action === 'down' && index < routes.length - 1) {
    var below = routes[index + 1];
    routes[index + 1] = routes[index];
    routes[index] = below;
  } else if (action === 'remove') {
    available.push(routes.splice(index, 1)[0]);
  }
  _modelsRoutingEditorRoutes = routes;
  _modelsRoutingEditorAvailable = available;
  _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
}

function _modelRoutingEditorMoveToIndex(fromIndex, toIndex) {
  var routes = _modelRoutingEditorRoutesForPolicy(_modelsLastRoutingPolicy);
  fromIndex = Number(fromIndex);
  toIndex = Number(toIndex);
  if (!Number.isFinite(fromIndex) || !Number.isFinite(toIndex) || fromIndex === toIndex) return;
  if (fromIndex < 0 || fromIndex >= routes.length || toIndex < 0 || toIndex >= routes.length) return;
  var moved = routes.splice(fromIndex, 1)[0];
  routes.splice(toIndex, 0, moved);
  _modelsRoutingEditorRoutes = routes;
  _modelsRenderFromCurrentState({ catalogLoading: _modelsCatalogLoading });
}

