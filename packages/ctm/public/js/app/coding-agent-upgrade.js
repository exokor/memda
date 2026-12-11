// Coding-agent upgrade dialogs (manual-update guidance and the single-agent plan dialog).
// Plain globals resolved at call time; models-tab.js loads first and calls into these.

// An update exists but CTM cannot apply it (root-owned or system-managed install).
// An update exists but CTM cannot apply it (root-owned or system-managed install).
function _modelsCodingAgentNeedsManual(info) {
  return !!(info && info.available && info.hasUpdate && info.manual);
}

function _codingAgentManualBlockHtml(manual) {
  if (!manual) return '';
  var commands = Array.isArray(manual.commands) ? manual.commands : [];
  return '<p style="margin:10px 0 0;color:var(--fg,#c0caf5);font-size:13px;line-height:1.45;">' + escHtml(manual.reason || '') + '</p>' +
    commands.map(function(item, idx) {
      return '<div style="border:1px solid var(--border,#414868);border-radius:8px;background:var(--bg,#1a1b26);padding:10px 12px;margin-top:10px;">' +
        (item.label ? '<div style="font-size:10px;color:var(--fg-dim,#565f89);text-transform:uppercase;letter-spacing:0.35px;margin-bottom:4px;">' + escHtml(item.label) + '</div>' : '') +
        '<div style="display:flex;gap:8px;align-items:flex-start;">' +
          '<code style="flex:1;min-width:0;font-size:12px;color:var(--fg,#c0caf5);word-break:break-all;">' + escHtml(item.command || '') + '</code>' +
          '<button type="button" class="btn" data-copy-manual-command="' + idx + '">Copy</button>' +
        '</div>' +
      '</div>';
    }).join('');
}

function _codingAgentManualBindCopy(overlay, manual) {
  var commands = manual && Array.isArray(manual.commands) ? manual.commands : [];
  overlay.querySelectorAll('[data-copy-manual-command]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      var item = commands[Number(btn.getAttribute('data-copy-manual-command'))];
      if (!item) return;
      var write = navigator.clipboard && navigator.clipboard.writeText
        ? navigator.clipboard.writeText(item.command || '')
        : Promise.reject(new Error('Clipboard unavailable'));
      write.then(function() {
        if (typeof toast === 'function') toast('Command copied', { type: 'success', duration: 2500 });
      }).catch(function() {
        if (typeof toast === 'function') toast('Could not copy the command', { type: 'error', duration: 4000, key: 'coding-agent-manual-copy-failed' });
      });
    });
  });
}

function showCodingAgentManualUpdateDialog(agentId, manualOverride) {
  var info = _modelsCodingAgentVersionFor(_modelsCodingAgentPresetById(agentId)) || {};
  var manual = manualOverride || info.manual;
  if (!manual) return;
  _codingAgentUpgradeDialogOpen = true;
  _codingAgentUpgradeDialogMode = 'manual';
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
  overlay.innerHTML = DOMPurify.sanitize(
    '<div class="modal" style="width:min(720px,calc(100vw - 32px));max-height:calc(100vh - 36px);overflow:auto;">' +
      '<h3 id="coding-agent-upgrade-title" style="margin:0 0 8px;font-size:18px;color:var(--fg,#c0caf5);">Update ' + escHtml(_codingAgentUpgradeAgentName(agentId)) + ' manually</h3>' +
      _codingAgentManualBlockHtml(manual) +
      '<div class="btn-row"><button type="button" class="btn" id="coding-agent-upgrade-cancel">Close</button></div>' +
    '</div>',
    { ADD_TAGS: ['code'], ADD_ATTR: ['style', 'id', 'type', 'role', 'aria-modal', 'data-copy-manual-command'] },
  );
  var closeBtn = document.getElementById('coding-agent-upgrade-cancel');
  if (closeBtn) closeBtn.addEventListener('click', closeCodingAgentUpgradeDialog);
  overlay.onclick = function(ev) {
    if (ev.target === overlay) closeCodingAgentUpgradeDialog();
  };
  _codingAgentManualBindCopy(overlay, manual);
}

function _codingAgentUpgradeJobExplanationHtml(job) {
  if (!job) return '';
  var text = '';
  if (job.error === 'upgrade_stalled_waiting_for_input') {
    text = 'The updater stopped producing output and was stopped. It was probably waiting for an answer CTM cannot give.';
  } else if (job.phase === 'version_unchanged') {
    text = 'The updater finished but the version CTM uses did not change' + (job.beforeVersion ? ' (still ' + job.beforeVersion + ')' : '') + '. It likely updated a different install.';
  } else {
    return '';
  }
  return '<div style="font-size:12px;color:var(--yellow,#e0af68);margin-top:8px;">' + escHtml(text) + '</div>' + _codingAgentManualBlockHtml(job.manual);
}

// An install mode whose upgrade replaces files a running session executes from, with
// sessions of that agent live right now. Only then does the dialog name sessions and gate the button.
function _codingAgentUpgradePlanNeedsLiveConfirm(plan) {
  return !!(plan && plan.liveSensitive && Array.isArray(plan.liveSessions) && plan.liveSessions.length > 0);
}

function _codingAgentUpgradeLiveSessionTitle(session) {
  return String((session && (session.title || session.id)) || '').trim();
}

// The confirm block: names every live session (title, id as the fallback) and carries the checkbox
// that unblocks the Upgrade button. Returns '' for an empty list, so the dialog stays byte-identical.
function _codingAgentUpgradeLiveSessionBlockHtml(name, liveSessions) {
  var sessions = Array.isArray(liveSessions) ? liveSessions : [];
  var lines = sessions.map(function(session) {
    var title = _codingAgentUpgradeLiveSessionTitle(session);
    return title ? '<li style="margin:2px 0;">' + escHtml(title) + '</li>' : '';
  }).join('');
  if (!lines) return '';
  return '<div id="coding-agent-upgrade-live-confirm" style="border:1px solid rgba(224,175,104,0.55);border-radius:8px;background:rgba(224,175,104,0.08);padding:10px 12px;margin-top:10px;">' +
    '<div style="font-size:12px;color:var(--fg,#c0caf5);line-height:1.45;">Live ' + escHtml(name) + ' sessions that will lose their command helper until relaunched:</div>' +
    '<ul style="margin:8px 0 0 18px;padding:0;color:var(--fg-dim,#565f89);font-size:12px;line-height:1.5;">' + lines + '</ul>' +
    '<label style="display:flex;gap:6px;align-items:center;margin-top:10px;font-size:12px;color:var(--fg,#c0caf5);cursor:pointer;">' +
      '<input type="checkbox" id="coding-agent-upgrade-confirm-live">Upgrade anyway</label>' +
    '<div id="coding-agent-upgrade-live-error" style="display:none;font-size:12px;color:var(--red,#f7768e);line-height:1.45;margin-top:8px;"></div>' +
  '</div>';
}

var _CODING_AGENT_UPGRADE_SANITIZE_ATTRS = ['style', 'id', 'type', 'role', 'aria-modal'];

// The checkbox is the only thing that unblocks Upgrade, so it is wired wherever the block appears.
function _codingAgentUpgradeBindLiveConfirm(overlay, runBtn) {
  var box = document.getElementById('coding-agent-upgrade-confirm-live');
  if (!box) return;
  box.addEventListener('change', function() { if (runBtn) runBtn.disabled = !box.checked; });
  if (runBtn) runBtn.disabled = !box.checked;
}

// A 409 arrives when a session went live between the plan and the POST: show the refusal in the
// dialog (naming what the server saw) instead of retrying. No retry loop, by design.
function _codingAgentUpgradeShowLiveRefusal(overlay, name, data, runBtn) {
  if (!overlay) return;
  var sessions = data && Array.isArray(data.liveSessions) ? data.liveSessions : [];
  var text = 'Sessions went live while this plan was loading: ' +
    (sessions.map(_codingAgentUpgradeLiveSessionTitle).filter(Boolean).join(', ') || 'see the sessions list') +
    '. Tick "Upgrade anyway" and press Upgrade again.';
  if (!document.getElementById('coding-agent-upgrade-live-confirm')) {
    var modal = overlay.querySelector('.modal');
    var btnRow = modal && modal.querySelector('.btn-row');
    if (!modal || !btnRow) return;
    var holder = document.createElement('div');
    holder.innerHTML = DOMPurify.sanitize(_codingAgentUpgradeLiveSessionBlockHtml(name, sessions), { ADD_TAGS: ['code'], ADD_ATTR: _CODING_AGENT_UPGRADE_SANITIZE_ATTRS });
    var block = holder.firstChild;
    if (!block) return;
    modal.insertBefore(block, btnRow);
  }
  var errorEl = document.getElementById('coding-agent-upgrade-live-error');
  if (errorEl) {
    errorEl.textContent = text;
    errorEl.style.display = 'block';
  }
  _codingAgentUpgradeBindLiveConfirm(overlay, runBtn);
}

// A live-confirm entry is `{ id, liveSessions }` (or a bare id); the batch list keys rows by id.
function _codingAgentUpgradeLiveConfirmEntryId(entry) {
  return typeof entry === 'string' ? entry : String((entry && entry.id) || '');
}

// The batch dialog's "Review and upgrade" row for one 409'd agent — never upgraded silently.
function _codingAgentUpgradeLiveConfirmRowHtml(entry) {
  var id = _codingAgentUpgradeLiveConfirmEntryId(entry);
  if (!id) return '';
  var sessions = entry && Array.isArray(entry.liveSessions) ? entry.liveSessions : [];
  var titles = sessions.map(_codingAgentUpgradeLiveSessionTitle).filter(Boolean);
  var subtitle = 'Live sessions will lose their command helper until relaunched' + (titles.length ? ': ' + titles.join(', ') : '');
  return '<div class="agent-upgrade-row" data-agent-upgrade-row="' + escHtml(id) + '">' +
    '<div class="agent-upgrade-row-head">' +
      '<div style="min-width:0;">' +
        '<div class="agent-upgrade-row-title">' + escHtml(_codingAgentUpgradeAgentName(id)) + '</div>' +
        '<div class="agent-upgrade-row-subtitle">' + escHtml(subtitle) + '</div>' +
      '</div>' +
      '<button type="button" class="btn" data-confirm-live-agent="' + escHtml(id) + '">Review and upgrade</button>' +
    '</div>' +
  '</div>';
}

async function showCodingAgentUpgradeDialog(agentId) {
  var preset = _modelsCodingAgentPresetById(agentId);
  if (!preset || _codingAgentUpgradeDialogOpen) return;
  var existingJob = _codingAgentUpgradeJobFor(agentId);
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
  if (_codingAgentUpgradeIsRunning(existingJob)) {
    _codingAgentUpgradeRenderJobDialog(existingJob);
    return;
  }
  overlay.innerHTML = DOMPurify.sanitize(
    '<div class="modal" style="width:min(620px,calc(100vw - 32px));max-height:calc(100vh - 36px);overflow:auto;">' +
      '<h3 id="coding-agent-upgrade-title" style="margin:0 0 8px;font-size:18px;color:var(--fg,#c0caf5);">Upgrade ' + escHtml(preset.name) + '</h3>' +
      '<div style="margin-top:12px;color:var(--fg-dim,#565f89);font-size:12px;">Loading upgrade plan...</div>' +
      '<div class="btn-row">' +
        '<button type="button" class="btn" id="coding-agent-upgrade-cancel">Cancel</button>' +
        '<button type="button" class="btn primary" id="coding-agent-upgrade-run" disabled>Upgrade</button>' +
      '</div>' +
    '</div>',
    { ADD_TAGS: ['code'], ADD_ATTR: ['style', 'id', 'type', 'role', 'aria-modal', 'disabled'] },
  );
  var cancelBtn = document.getElementById('coding-agent-upgrade-cancel');
  if (cancelBtn) cancelBtn.addEventListener('click', closeCodingAgentUpgradeDialog);
  overlay.onclick = function(ev) {
    if (ev.target === overlay) closeCodingAgentUpgradeDialog();
  };
  try {
    var res = await fetch(_modelsApiUrl('/api/models/agent-versions/plan?agent=' + encodeURIComponent(agentId)));
    var data = await res.json().catch(function() { return {}; });
    if (data.error === 'upgrade_requires_manual_step' && data.manual) {
      showCodingAgentManualUpdateDialog(agentId, data.manual);
      return;
    }
    if (!res.ok || data.ok === false || !data.plan) throw new Error(data.error || 'Unable to load upgrade plan');
    var plan = data.plan;
    var changes = Array.isArray(plan.changes) ? plan.changes : [];
    var changeHtml = changes.length
      ? changes.map(function(change) { return '<li style="margin:4px 0;">' + escHtml(change.description || '') + '</li>'; }).join('')
      : '<li style="margin:4px 0;">Run the supported updater for this agent.</li>';
    var commandText = _codingAgentUpgradeCommandText(plan);
    var needsLiveConfirm = _codingAgentUpgradePlanNeedsLiveConfirm(plan);
    var agentName = plan.name || preset.name;
    var h =
      '<div class="modal" style="width:min(620px,calc(100vw - 32px));max-height:calc(100vh - 36px);overflow:auto;">' +
        '<h3 id="coding-agent-upgrade-title" style="margin:0 0 8px;font-size:18px;color:var(--fg,#c0caf5);">Upgrade ' + escHtml(agentName) + '</h3>' +
        '<p style="margin:0;color:var(--fg-dim,#565f89);font-size:13px;line-height:1.45;">CTM will run this agent updater locally, then refresh version status.</p>' +
        '<div style="border:1px solid var(--border,#414868);border-radius:8px;background:var(--bg,#1a1b26);padding:10px 12px;margin-top:10px;">' +
          '<div style="font-size:10px;color:var(--fg-dim,#565f89);text-transform:uppercase;letter-spacing:0.35px;margin-bottom:4px;">Command</div>' +
          '<code style="font-size:12px;color:var(--fg,#c0caf5);word-break:break-all;">' + escHtml(commandText) + '</code>' +
          '<ul style="margin:9px 0 0 18px;padding:0;color:var(--fg-dim,#565f89);font-size:12px;line-height:1.45;">' + changeHtml + '</ul>' +
        '</div>' +
        (needsLiveConfirm ? _codingAgentUpgradeLiveSessionBlockHtml(agentName, plan.liveSessions) : '') +
        '<div class="btn-row">' +
          '<button type="button" class="btn" id="coding-agent-upgrade-cancel">Cancel</button>' +
          '<button type="button" class="btn primary" id="coding-agent-upgrade-run"' + (needsLiveConfirm ? ' disabled' : '') + '>Upgrade</button>' +
        '</div>' +
      '</div>';
    overlay.innerHTML = DOMPurify.sanitize(h, { ADD_TAGS: ['code'], ADD_ATTR: ['style', 'id', 'type', 'role', 'aria-modal', 'disabled'] });
    cancelBtn = document.getElementById('coding-agent-upgrade-cancel');
    var runBtn = document.getElementById('coding-agent-upgrade-run');
    var liveBox = document.getElementById('coding-agent-upgrade-confirm-live');
    if (cancelBtn) cancelBtn.addEventListener('click', closeCodingAgentUpgradeDialog);
    if (liveBox) _codingAgentUpgradeBindLiveConfirm(overlay, runBtn);
    if (runBtn) runBtn.addEventListener('click', async function() {
      var prior = runBtn.textContent;
      runBtn.disabled = true;
      runBtn.textContent = 'Upgrading...';
      try {
        var upgradeRes = await fetch(_modelsApiUrl('/api/models/agent-versions/upgrade'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(needsLiveConfirm ? { agent: agentId, confirmLive: true } : { agent: agentId }),
        });
        var upgradeData = await upgradeRes.json().catch(function() { return {}; });
        // A session went live between the plan and the POST. Show it in the dialog with
        // the checkbox and stop — never loop.
        if (upgradeRes.status === 409 && upgradeData && upgradeData.error === 'upgrade_live_sessions') {
          runBtn.textContent = prior || 'Upgrade';
          _codingAgentUpgradeShowLiveRefusal(overlay, agentName, upgradeData, runBtn);
          return;
        }
        if (!upgradeRes.ok || upgradeData.ok === false) throw new Error(upgradeData.error || 'Upgrade failed');
        var job = upgradeData.job;
        if (!job) throw new Error('Upgrade job did not start');
        _codingAgentUpgradeStoreJob(job);
        _codingAgentUpgradeDialogJobId = job.id;
        _codingAgentUpgradeRenderJobDialog(job);
        _codingAgentUpgradeSchedulePoll(700);
      } catch (e) {
        runBtn.disabled = false;
        runBtn.textContent = prior || 'Upgrade';
        if (typeof toast === 'function') toast('Upgrade failed: ' + (e && e.message ? e.message : e), { type: 'error', duration: 8000, key: 'coding-agent-upgrade-failed' });
      }
    });
  } catch (e) {
    closeCodingAgentUpgradeDialog();
    if (typeof toast === 'function') toast('Upgrade plan failed: ' + (e && e.message ? e.message : e), { type: 'error', duration: 8000, key: 'coding-agent-upgrade-plan-failed' });
  }
}

// Dim suffix after the installed version when the latest source is unavailable.
function _modelsCodingAgentVersionDim(info) {
  return info && info.status === 'latest_unknown' ? 'latest unknown' : '';
}

function _modelsCodingAgentVersionTitle(info) {
  return info && info.latestChannel ? 'Latest from ' + info.latestChannel : '';
}

// One dim line under the CLI path for installs CTM found but does not use.
function _modelsCodingAgentOtherInstallsHtml(info) {
  var others = info && Array.isArray(info.otherInstalls) ? info.otherInstalls : [];
  if (!others.length) return '';
  var paths = others.map(function(item) { return escHtml((item && (item.path || item.realpath)) || ''); }).filter(Boolean);
  if (!paths.length) return '';
  return '<div data-agent-other-installs style="font-size:11px;color:var(--fg-dim,#565f89);line-height:1.35;word-break:break-all;">Other installs not used by CTM: ' + paths.join(', ') + '</div>';
}

// An automatic upgrade the live-session rule is holding back. On a box that always
// has a live session of this agent the deferral can last indefinitely, so the card states that an
// update is waiting, since when, and why — the "Upgrade" button below stays the manual path.
function _modelsCodingAgentAutoDeferredHtml(agentId) {
  var deferral = _modelsAutoUpdate && _modelsAutoUpdate.deferrals ? _modelsAutoUpdate.deferrals[agentId] : null;
  if (!deferral) return '';
  var count = Number(deferral.liveCount) || 0;
  return '<div data-agent-auto-deferred style="font-size:11px;color:var(--fg-dim,#565f89);line-height:1.4;margin-top:6px;">Auto-update: ' +
    escHtml(deferral.version) + ' deferred since ' + escHtml(deferral.since ? timeAgo(deferral.since) : '') + ' — ' +
    escHtml(count) + ' live session' + (count === 1 ? '' : 's') + ' running. Use Upgrade to update now.</div>';
}

function _modelsCodingAgentAutoAttemptHtml(agentId) {
  var deferred = _modelsCodingAgentAutoDeferredHtml(agentId);
  var attempt = _modelsAutoUpdate && _modelsAutoUpdate.attempts ? _modelsAutoUpdate.attempts[agentId] : null;
  if (!attempt) return deferred;
  var when = attempt.at ? timeAgo(attempt.at) : '';
  return deferred + '<div data-agent-auto-attempt style="font-size:11px;color:var(--fg-dim,#565f89);line-height:1.4;margin-top:6px;">Auto-update: ' +
    escHtml((attempt.outcome || 'unknown') + (attempt.version ? ' for ' + attempt.version : '') + (when ? ', ' + when : '')) + '</div>';
}

// Latest source unavailable: the vendor updater is the only way to find out.
function _modelsCodingAgentCanCheck(info) {
  return !!(info && info.available && info.canUpgrade && !info.hasUpdate && info.status === 'latest_unknown');
}

// Server broadcast (data-changed 'agent-versions'): an upgrade job ended or an automatic attempt
// ran. Refetch only while the coding-agent section is showing; otherwise the next visit loads fresh.
function modelsOnAgentVersionsChanged() {
  if (!_isModelsRouteActive() || _modelsSectionTab !== 'agents') return;
  _ensureModelsAgentStatus(true).catch(function(e) {
    console.warn('[agent-upgrade] refetch after agent-versions change failed:', e && e.message ? e.message : e);
  });
  _ensureCodingAgentUpgradeJobs(true);
}

function _codingAgentBindAutoUpdateToggle(el) {
  el.querySelectorAll('[data-agent-auto-update-toggle]').forEach(function(box) {
    box.addEventListener('change', async function() {
      var wanted = !!box.checked;
      box.disabled = true;
      try {
        var res = await fetch(_modelsApiUrl('/api/models/agent-versions/auto-update'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: wanted }),
        });
        var data = await res.json().catch(function() { return {}; });
        if (!res.ok || data.ok === false) throw new Error(data.error || 'Request failed');
        _modelsAutoUpdate = Object.assign({}, _modelsAutoUpdate || {}, { enabled: typeof data.enabled === 'boolean' ? data.enabled : wanted });
      } catch (e) {
        box.checked = !wanted;
        if (typeof toast === 'function') toast('Could not change automatic updates: ' + (e && e.message ? e.message : e), { type: 'error', duration: 6000, key: 'coding-agent-auto-update-failed' });
      } finally {
        box.disabled = false;
      }
    });
  });
}

function _codingAgentMetaTitleAttr(opts) {
  return opts && opts.title ? ' title="' + escHtml(opts.title) + '"' : '';
}

function _codingAgentMetaDimHtml(opts) {
  return opts && opts.dim ? ' <span style="color:var(--fg-dim,#565f89);">' + escHtml(opts.dim) + '</span>' : '';
}

function _codingAgentUpgradeSucceededText(job) {
  if (job.phase === 'refresh_failed') return 'Upgrade finished; refresh failed';
  if (job.outcome === 'already_current') return 'Already up to date';
  if (job.outcome === 'updated') return 'Updated ' + (job.beforeVersion || '?') + ' \u2192 ' + (job.afterVersion || '?');
  return 'Upgrade complete';
}

function _codingAgentUpgradeEndToast(job) {
  if (typeof toast !== 'function') return;
  if (job.status !== 'succeeded') {
    toast(job.name + ' upgrade failed. View output from the Coding Agents tab.', { type: 'error', duration: 8000, key: 'coding-agent-upgrade-job-failed-' + job.agent });
  } else if (job.outcome === 'already_current') {
    toast(job.name + ' is already up to date', { type: 'success', duration: 3500 });
  } else if (job.outcome === 'updated') {
    toast(job.name + ' updated to ' + (job.afterVersion || 'the latest version'), { type: 'success', duration: 3500 });
  } else {
    toast(job.name + ' upgrade finished', { type: 'success', duration: 3500 });
  }
}

// Automatic-update state; a failed or unmocked route yields null (toggle renders disabled), never blocks the cards.
function _modelsFetchAutoUpdate() {
  return fetch(_modelsApiUrl('/api/models/agent-versions/auto-update')).then(function(r) { return r.ok ? r.json() : null; }).catch(function(e) {
    console.warn('[agent-upgrade] auto-update state failed:', e && e.message ? e.message : e);
    return null;
  }).then(function(data) {
    if (data && data.ok !== false && typeof data.enabled === 'boolean') return data;
    console.warn('[agent-upgrade] auto-update state unavailable');
    return null;
  });
}

// This hint names the package manager of the SERVER, never
// the browser's. The box's OS is the boot manifest's `executionHost.os` (`/api/instance/manifest`,
// held by index.html's top-level `let _currentInstanceManifest`). Like public/js/core/fs-path.js
// reaching `_nsMachineState`, that is a classic-script global-lexical binding, so it is read by bare
// name under a typeof guard and only at CALL time. An unknown box (no manifest yet, a page without
// one, or a non-win32 OS) keeps the pre-change POSIX wording, so macOS and Linux are byte-identical.
function _codingAgentServerFlavor() {
  var os = '';
  try {
    var manifest = (typeof _currentInstanceManifest !== 'undefined') ? _currentInstanceManifest : null;
    var host = manifest && manifest.executionHost;
    os = String((host && host.os) || '').trim();
  } catch (e) { /* expected: the boot manifest is not on this page, or has not been fetched yet */ }
  var rules = (typeof CtmFsPath !== 'undefined' && CtmFsPath) ? CtmFsPath : null;
  if (rules && typeof rules.pathFlavor === 'function') return rules.pathFlavor(os);
  return /^win/i.test(os) ? 'win32' : 'posix';
}

function _modelsCodingAgentAutoUpdateToggleHtml() {
  var installHint = _codingAgentServerFlavor() === 'win32' ? 'npm or winget install' : 'npm or Homebrew install';
  return '<label title="CTM checks every 6 hours. When on, it upgrades agents automatically; an ' + installHint + ' is not replaced while one of its sessions is running." style="display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--fg,#c0caf5);cursor:pointer;">' +
    '<input type="checkbox" data-agent-auto-update-toggle' + (_modelsAutoUpdate && _modelsAutoUpdate.enabled ? ' checked' : '') + (_modelsAutoUpdate ? '' : ' disabled') + '>Keep coding agents up to date</label>';
}

var _modelsAutoUpdate = null;

// Upgrade only when a verified update exists; "Check for update" when the latest source is unavailable.
function _codingAgentUpgradeButtonHtml(agentId, info) {
  var upgrade = _modelsCodingAgentCanUpgrade(info);
  if (!upgrade && !_modelsCodingAgentCanCheck(info)) return '';
  var style = upgrade
    ? 'border:1px solid rgba(224,175,104,0.55);background:rgba(224,175,104,0.12);color:#e0af68;font-weight:700;'
    : 'border:1px solid var(--border,#414868);background:transparent;color:var(--fg,#c0caf5);';
  return '<button type="button" data-upgrade-agent="' + escHtml(agentId) + '" style="padding:5px 10px;border-radius:5px;' + style + 'cursor:pointer;font-size:11px;">' + (upgrade ? 'Upgrade' : 'Check for update') + '</button>';
}

// OTLP line for the card: what was RECEIVED (last_record_at / records_24h from /api/otel/status),
// never "Ready" from config text alone.
function _modelsOtelReceiptText(hooks) {
  if (!hooks || !hooks.configured) return 'not configured';
  if (!hooks.last_record_at) return 'configured \u00b7 no records received';
  return 'configured \u00b7 ' + Number(hooks.records_24h || 0) + ' records (last ' + hooks.last_record_at + ')';
}
