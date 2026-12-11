// @split-classic-member v3 packages/ctm/public/js/app/worktrees-panel.js 2
// @split-classic-source-sha256 d0a91e459162ec5069af1d42ad21ffdf4a0608f83cf2bef0a6fc1d1d356e30b8
function _wtRenderCard(frag, wt) {
  var stateInfo = _WT_STATE[wt.state] || _WT_STATE.clean;
  var stale = _wtIsStale(wt);

  var card = document.createElement('div');
  card.style.cssText = 'background:var(--bg-light,#24283b);border:1px solid var(--border);border-left:4px solid ' + stateInfo.color + ';border-radius:8px;padding:12px 16px;margin-bottom:10px;' + (stale && wt.state !== 'primary' ? 'opacity:0.7;' : '');

  var header = document.createElement('div');
  header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;margin-bottom:4px;gap:12px;';

  var nameWrap = document.createElement('div');
  nameWrap.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;';

  var branchEl = document.createElement('span');
  branchEl.style.cssText = 'font-weight:600;font-size:14px;color:var(--fg,#c0caf5);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:280px;';
  var branchInfo = branchDisplayParts(wt.branch || '');
  branchEl.textContent = branchInfo.full ? branchInfo.short : '(detached)';
  if (branchInfo.full) {
    branchEl.title = branchDisplayTitle(branchInfo.full);
    branchEl.dataset.branchFull = branchInfo.full;
  }
  nameWrap.appendChild(branchEl);

  if (branchInfo.compactNamespace) {
    var nsBadge = document.createElement('span');
    nsBadge.style.cssText = 'font-size:10px;background:rgba(125,211,252,0.10);color:#7dd3fc;padding:1px 6px;border-radius:4px;max-width:86px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    nsBadge.textContent = branchInfo.compactNamespace;
    nsBadge.title = branchDisplayTitle(branchInfo.full);
    nameWrap.appendChild(nsBadge);
  }

  var pill = document.createElement('span');
  pill.style.cssText = 'font-size:10px;background:' + stateInfo.bg + ';color:' + stateInfo.color + ';padding:2px 8px;border-radius:10px;font-weight:500;cursor:default;';
  pill.textContent = stateInfo.label;
  if (wt.state === 'ahead') {
    pill.style.cursor = 'pointer';
    pill.title = 'Click to merge into main';
    pill.onclick = function() { _wtOpenMergeOrExplain(wt); };
  } else if (wt.state === 'behind' || wt.state === 'diverged') {
    var pillSyncBlockReason = _wtSyncBlockReason(wt);
    if (pillSyncBlockReason) {
      pill.title = pillSyncBlockReason;
    } else {
      pill.style.cursor = 'pointer';
      pill.title = wt.sessionId ? 'Click to sync from main while the active session is idle' : 'Click to sync from main';
      pill.onclick = function() { openSyncModal(wt); };
    }
  } else if (wt.state === 'ghost') {
    pill.style.cursor = 'pointer';
    pill.title = 'Click to prune all ghosts';
    pill.onclick = function() { submitPruneGhosts(); };
  }
  nameWrap.appendChild(pill);

  if (!wt.isCanonical && !wt.isMain && wt.state !== 'ghost') {
    var nonCanon = document.createElement('span');
    nonCanon.style.cssText = 'font-size:10px;background:rgba(224,175,104,0.12);color:#e0af68;padding:1px 6px;border-radius:4px;';
    nonCanon.textContent = 'non-standard path';
    nonCanon.title = 'Lives outside agent-owned .claude/.memda worktrees — consider git worktree move';
    nameWrap.appendChild(nonCanon);
  }
  if (stale && wt.state !== 'primary') {
    var staleBadge = document.createElement('span');
    staleBadge.style.cssText = 'font-size:10px;background:rgba(86,95,137,0.18);color:#a9b1d6;padding:1px 6px;border-radius:4px;';
    staleBadge.textContent = 'stale ' + (wt.lastActivityRel || '');
    nameWrap.appendChild(staleBadge);
  }
  if (wt.sessionLabel) {
    var sessionBadge = document.createElement('span');
    sessionBadge.style.cssText = 'font-size:10px;background:rgba(74,222,128,0.12);color:#4ade80;padding:1px 6px;border-radius:4px;cursor:pointer;';
    sessionBadge.textContent = '● session active';
    sessionBadge.title = 'Click to open session: ' + wt.sessionLabel;
    sessionBadge.onclick = function() { try { activateTab(wt.sessionId); } catch(e){} };
    nameWrap.appendChild(sessionBadge);
  }
  if (wt.drifted && wt.liveBranch) {
    var driftBadge = document.createElement('span');
    driftBadge.style.cssText = 'font-size:10px;background:rgba(187,154,247,0.14);color:#bb9af7;padding:1px 6px;border-radius:4px;';
    driftBadge.textContent = '⇄ drifted → ' + wt.liveBranch;
    driftBadge.title = 'This worktree (' + (wt.expectedBranch || wt.worktreeName || '') + ') is checked out on "' + wt.liveBranch + '". An agent likely switched branches inside it.';
    nameWrap.appendChild(driftBadge);
  }
  if (wt.orphan) {
    var orphanBadge = document.createElement('span');
    orphanBadge.style.cssText = 'font-size:10px;background:rgba(247,118,142,0.12);color:#f7768e;padding:1px 6px;border-radius:4px;';
    orphanBadge.textContent = wt.orphanSafe ? 'orphaned · safe' : 'orphaned';
    orphanBadge.title = 'No CTM session (live or in history) references this worktree.' + (wt.orphanSafe ? ' Merged into main — safe to clean.' : ' Has unmerged work — review before deleting.');
    nameWrap.appendChild(orphanBadge);
  }
  header.appendChild(nameWrap);

  if (!wt.isMain) {
    var actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:6px;flex-shrink:0;flex-wrap:wrap;justify-content:flex-end;';
    var primaryAction = _wtRecommendedButton(wt);
    if (primaryAction) actions.appendChild(primaryAction);

    if (wt.drifted && wt.sessionId && wt.liveBranch) {
      var adoptBtn = document.createElement('button');
      adoptBtn.className = 'btn';
      adoptBtn.style.cssText = 'font-size:11px;padding:4px 10px;background:rgba(187,154,247,0.12);color:#bb9af7;border:1px solid rgba(187,154,247,0.35);';
      adoptBtn.textContent = 'Adopt ' + wt.liveBranch;
      adoptBtn.title = 'Rebind the session "' + (wt.sessionLabel || wt.sessionId) + '" to the branch it actually switched to (' + wt.liveBranch + ')';
      adoptBtn.onclick = function() { submitAdoptBranch(wt.sessionId, wt.liveBranch); };
      actions.appendChild(adoptBtn);
    }

    if (wt.state === 'ghost') {
      // Primary action handles pruning.
    } else if (wt.state === 'detached') {
      // Primary action handles recovery.
    } else {
      if (wt.sessionId) {
        if (!wt.recommendedAction || wt.recommendedAction.kind !== 'open_session') {
          var openBtn = document.createElement('button');
          openBtn.className = 'btn';
          openBtn.style.cssText = 'font-size:11px;padding:4px 10px;';
          openBtn.textContent = 'Open';
          openBtn.onclick = function() { try { activateTab(wt.sessionId); } catch(e){} };
          actions.appendChild(openBtn);
        }
      } else {
        var startBtn = document.createElement('button');
        startBtn.className = 'btn';
        startBtn.style.cssText = 'font-size:11px;padding:4px 10px;';
        startBtn.textContent = 'Start Session';
        startBtn.onclick = function() {
          try {
            showNewSessionModal();
            var cwdInput = document.getElementById('ns-cwd');
            if (cwdInput) cwdInput.value = wt.path;
            var labelInput = document.getElementById('ns-label');
            if (labelInput && !labelInput.value) labelInput.value = wt.branch || '';
            _maybeRecommendWorktreeForNewSession(true);
          } catch (e) { toast('Open New Session manually with cwd: ' + wt.path, { type: 'info' }); }
        };
        actions.appendChild(startBtn);
      }

      if ((wt.state === 'behind' || wt.state === 'diverged') && (!wt.recommendedAction || (wt.recommendedAction.kind !== 'sync_branch' && wt.recommendedAction.kind !== 'sync_active_idle'))) {
        var syncBlockReason = _wtSyncBlockReason(wt);
        var syncBtn = document.createElement('button');
        syncBtn.className = 'btn';
        syncBtn.style.cssText = 'font-size:11px;padding:4px 10px;background:rgba(224,175,104,0.10);color:#e0af68;border:1px solid rgba(224,175,104,0.3);';
        if (syncBlockReason) {
          syncBtn.textContent = 'Sync blocked';
          syncBtn.setAttribute('aria-disabled', 'true');
          syncBtn.title = syncBlockReason;
          syncBtn.onclick = function() { _wtOpenSyncOrExplain(wt); };
        } else {
          syncBtn.textContent = wt.sessionId ? 'Sync while idle' : '↓ Sync';
          syncBtn.title = wt.sessionId
            ? 'Pull main into this idle active session worktree'
            : 'Pull main into this worktree';
          syncBtn.onclick = function() { openSyncModal(wt); };
        }
        actions.appendChild(syncBtn);
      }

      if (wt.unmergedCommits > 0 && wt.state !== 'dirty') {
        var prBtn = document.createElement('button');
        prBtn.className = 'btn';
        prBtn.style.cssText = 'font-size:11px;padding:4px 10px;background:rgba(122,162,247,0.12);color:#7aa2f7;border:1px solid rgba(122,162,247,0.3);';
        prBtn.textContent = 'PR ▶';
        prBtn.disabled = !!wt.sessionId || _wtTrackedDirty(wt) > 0;
        if (wt.sessionId) prBtn.title = 'Close the active session before pushing';
        else if (_wtTrackedDirty(wt) > 0) prBtn.title = 'Commit or stash tracked dirty files before pushing';
        prBtn.onclick = function() { openCreatePRModal(wt); };
        actions.appendChild(prBtn);
      }

      if (!wt.recommendedAction || wt.recommendedAction.kind !== 'finish_work') {
        var mergeBtn = document.createElement('button');
        mergeBtn.className = 'btn';
        mergeBtn.style.cssText = 'font-size:11px;padding:4px 10px;background:rgba(74,222,128,0.12);color:#4ade80;border:1px solid rgba(74,222,128,0.3);';
        mergeBtn.textContent = 'Merge';
        var mergeBlockReason = _wtMergeBlockReason(wt);
        if (mergeBlockReason) {
          mergeBtn.setAttribute('aria-disabled', 'true');
          mergeBtn.title = mergeBlockReason;
        } else {
          mergeBtn.removeAttribute('aria-disabled');
          mergeBtn.title = 'Merge this branch into main';
        }
        mergeBtn.onclick = function() { _wtOpenMergeOrExplain(wt); };
        actions.appendChild(mergeBtn);
      }

      if (!wt.recommendedAction || wt.recommendedAction.kind !== 'cleanup') {
        var removeBtn = document.createElement('button');
        removeBtn.className = 'btn';
        removeBtn.style.cssText = 'font-size:11px;padding:4px 10px;color:var(--red,#f7768e);border:1px solid var(--border);';
        removeBtn.textContent = 'Delete';
        removeBtn.disabled = !!wt.sessionId;
        if (wt.sessionId) removeBtn.title = 'Close the active session before deleting';
        removeBtn.onclick = function() { openDeleteModal(wt); };
        actions.appendChild(removeBtn);
      }
    }

    header.appendChild(actions);
  }
  card.appendChild(header);

  var summaryEl = document.createElement('div');
  summaryEl.style.cssText = 'font-size:12px;color:' + stateInfo.color + ';margin:2px 0 6px;font-weight:500;';
  var summaryText = wt.summary || '';
  var summarySyncBlockReason = (wt.state === 'behind' || wt.state === 'diverged') ? _wtSyncBlockReason(wt) : '';
  if (summarySyncBlockReason) summaryText += (summaryText ? ' - ' : '') + summarySyncBlockReason;
  summaryEl.textContent = summaryText;
  card.appendChild(summaryEl);

  var metrics = document.createElement('div');
  metrics.style.cssText = 'font-size:11px;color:var(--fg-dim,#565f89);display:flex;flex-wrap:wrap;gap:6px;margin:0 0 8px;';
  if (!wt.isMain && wt.state !== 'ghost') {
    metrics.appendChild(_wtMetric('vs main', _wtVsMainText(wt), _wtVsMainTone(wt)));
    metrics.appendChild(_wtMetric('dirty', String(_wtTrackedDirty(wt)), _wtTrackedDirty(wt) ? 'bad' : 'good'));
    if (_wtCounted(wt.untrackedFiles) && wt.untrackedFiles > 0) metrics.appendChild(_wtMetric('untracked', String(wt.untrackedFiles), 'neutral'));
    metrics.appendChild(_wtMetric('unmerged', _wtCounted(wt.unmergedCommits) ? String(wt.unmergedCommits) : 'unknown', wt.unmergedCommits ? 'warn' : 'good'));
    metrics.appendChild(_wtMetric('cleanup', wt.safeCleanup ? 'safe' : 'blocked', wt.safeCleanup ? 'good' : 'warn'));
  }
  if (wt.mainRemote) {
    metrics.appendChild(_wtMetric('main', _wtMainRemoteText(wt.mainRemote), wt.mainRemote.state === 'synced' ? 'good' : (wt.mainRemote.state === 'unknown' ? 'neutral' : 'warn')));
  }
  if (metrics.childNodes.length) card.appendChild(metrics);

  var details = document.createElement('div');
  details.style.cssText = 'font-size:11px;color:var(--fg-dim,#565f89);line-height:1.6;display:flex;flex-wrap:wrap;gap:14px;';
  var pathEl = document.createElement('span');
  pathEl.textContent = (wt.path || '').replace(/^\/Users\/[^/]+|^\/home\/[^/]+/, '~');
  details.appendChild(pathEl);
  if (wt.head) {
    var commitEl = document.createElement('span');
    commitEl.textContent = 'HEAD ' + wt.head.slice(0, 10);
    details.appendChild(commitEl);
  }
  if (wt.lastActivityRel) {
    var actEl = document.createElement('span');
    actEl.textContent = 'last commit ' + wt.lastActivityRel;
    details.appendChild(actEl);
  }
  if (wt.sessionLabel) {
    var sessEl = document.createElement('span');
    sessEl.style.color = '#4ade80';
    sessEl.textContent = 'session: ' + wt.sessionLabel;
    details.appendChild(sessEl);
  }
  card.appendChild(details);
  frag.appendChild(card);
}

function openSyncModal(wt) {
  var syncBlockReason = _wtSyncBlockReason(wt);
  if (syncBlockReason) {
    toast(syncBlockReason, { type: 'warning', title: 'Sync unavailable', duration: 7000 });
    return;
  }
  var activeSync = !!(wt.sessionId && wt.activeSyncEligible);
  _wtModalState = {
    branch: wt.branch,
    name: wt.branch,
    mode: 'sync',
    cwd: _wtCache.repoRoot || '',
    allowActive: activeSync,
    expectedSessionId: activeSync ? wt.sessionId : '',
    expectedHead: activeSync ? (wt.head || '') : '',
  };
  var sum = document.getElementById('wt-sync-summary');
  if (sum) {
    var untrackedNote = (wt.untrackedFiles || 0) > 0 && _wtTrackedDirty(wt) === 0
      ? ' Untracked files will be kept local; CTM will stop if main would overwrite one.'
      : '';
    sum.textContent = (activeSync
      ? 'Pull main into idle active session "' + (wt.sessionLabel || wt.branch) + '" (' + wt.behind + ' commits behind).'
      : 'Pull main into "' + wt.branch + '" (' + wt.behind + ' commits behind).') + untrackedNote;
  }
  var strategy = document.getElementById('wt-sync-strategy');
  if (strategy) {
    strategy.value = 'merge';
    strategy.disabled = activeSync;
    strategy.title = activeSync ? 'Active sessions use merge only; rebase is blocked for safety.' : '';
  }
  var activeWarn = document.getElementById('wt-sync-active-warning');
  if (activeWarn) {
    activeWarn.style.display = activeSync ? 'block' : 'none';
    activeWarn.textContent = activeSync
      ? 'This session is still open. CTM will re-check that it is idle, verify HEAD did not move, create a pre-sync checkpoint, then merge main. Ask the session to re-read changed files before continuing.'
      : '';
  }
  var err = document.getElementById('wt-sync-err');
  if (err) err.textContent = '';
  var submitBtn = document.getElementById('wt-sync-btn');
  if (submitBtn) submitBtn.textContent = activeSync ? 'Sync while idle' : 'Sync';
  document.getElementById('wt-sync-modal').classList.remove('hidden');
}

async function submitSyncWorktree() {
  var st = _wtModalState;
  var strategy = (document.getElementById('wt-sync-strategy') || {}).value || 'merge';
  var err = document.getElementById('wt-sync-err');
  var btn = document.getElementById('wt-sync-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Syncing…'; }
  try {
    var body = { name: st.name, strategy: strategy };
    if (st.cwd) body.cwd = st.cwd;
    if (st.allowActive) {
      body.strategy = 'merge';
      body.allow_active = true;
      body.expected_session_id = st.expectedSessionId;
      body.expected_head = st.expectedHead;
    }
    var token = (state && state.token) ? state.token : '';
    var r = await fetch('/api/worktrees/sync?token=' + encodeURIComponent(token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    var d = await r.json();
    if (r.status === 409 || d.conflicts) {
      throw new Error(d.message || 'Sync would conflict — resolve in a terminal first.');
    }
    if (!r.ok || d.error) throw new Error(d.error || ('HTTP ' + r.status));
    closeModal('wt-sync-modal');
    var noticeMsg = st.allowActive
      ? 'Synced ' + st.branch + ' from main while its session was idle. Ask the session to re-read changed files before continuing.'
      : 'Synced ' + st.branch + ' from main.';
    _wtLastActionNotice = { tone: st.allowActive ? 'warning' : 'success', title: 'Worktrees refreshed', message: noticeMsg };
    toast(st.allowActive ? noticeMsg : ('Synced ' + st.branch + ' from main'), { type: st.allowActive ? 'warning' : 'success', duration: st.allowActive ? 10000 : 5000 });
    await loadWorktreesPanel();
  } catch (e) {
    if (err) err.textContent = e.message;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = st && st.allowActive ? 'Sync while idle' : 'Sync'; }
  }
}

async function submitSyncAllWorktrees() {
  var targets = _wtSyncAllEligible((_wtCache && _wtCache.items) || []);
  if (targets.length === 0) {
    toast('No tracked-clean inactive or idle active branches are behind main', { type: 'info' });
    return;
  }
  var activeIdleCount = targets.filter(function(wt) { return !!wt.sessionId; }).length;
  var confirmMsg = 'Sync ' + targets.length + ' tracked-clean branch(es) from main? Tracked-dirty, running/waiting active-session, detached, and ghost worktrees will be skipped.';
  if (activeIdleCount) confirmMsg += ' ' + activeIdleCount + ' idle active session(s) will use merge with a pre-sync checkpoint.';
  if (!confirm(confirmMsg)) return;
  var btn = document.getElementById('wt-sync-all-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Syncing all…'; }
  try {
    var body = { strategy: 'merge' };
    if (_wtCache.repoRoot) body.cwd = _wtCache.repoRoot;
    var token = (state && state.token) ? state.token : '';
    var r = await fetch('/api/worktrees/sync-all?token=' + encodeURIComponent(token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    var d = await r.json();
    if (!r.ok || d.error) throw new Error(d.error || ('HTTP ' + r.status));
    var failed = d.failed || 0;
    var synced = d.synced || 0;
    var skipped = d.skipped || 0;
    var msg = 'Synced ' + synced + ' branch(es)';
    if (failed) msg += ', ' + failed + ' failed';
    if (skipped) msg += ', ' + skipped + ' skipped';
    if (skipped && d.skippedBranches) {
      var reasons = _wtSkippedReasonSummary(d.skippedBranches);
      if (reasons) msg += ' (' + reasons + ')';
    }
    _wtLastActionNotice = _wtBuildSyncAllNotice(d);
    toast(msg, { type: failed ? 'warning' : 'success', duration: failed ? 10000 : 5000 });
    await loadWorktreesPanel();
  } catch (e) {
    toast('Sync all failed: ' + e.message, { type: 'error', duration: 10000 });
    if (btn) { btn.disabled = false; btn.textContent = '↓ Sync all'; }
  }
}

async function submitPruneGhosts() {
  if (!confirm('Remove all ghost worktrees? This cleans up corrupt or missing worktree entries from git.')) return;
  try {
    var token = (state && state.token) ? state.token : '';
    var params = new URLSearchParams();
    params.set('token', token);
    if (_wtCache.repoRoot) params.set('cwd', _wtCache.repoRoot);
    var r = await fetch('/api/worktrees/prune?' + params.toString(), { method: 'POST' });
    var d = await r.json();
    if (!r.ok || d.error) throw new Error(d.error || ('HTTP ' + r.status));
    var n = (d.prunedPaths || []).length;
    toast('Pruned ' + n + ' ghost worktree(s)', { type: 'success' });
    await loadWorktreesPanel();
  } catch (e) {
    toast('Failed to prune: ' + e.message, { type: 'error' });
  }
}

// Bulk-delete all merged + session-less orphans (scope:'safe'). One confirm.
async function submitCleanOrphans() {
  var n = _wtSafeOrphanCount();
  if (n === 0) { toast('Nothing safe to clean.', { type: 'info' }); return; }
  if (!confirm('Delete ' + n + ' safe orphan item(s)? Only merged, session-less, non-internal refs are included. Internal snapshots and review-needed branches are skipped. This cannot be undone.')) return;
  try {
    var token = (state && state.token) ? state.token : '';
    var r = await fetch('/api/worktrees/cleanup?token=' + encodeURIComponent(token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'safe', cwd: _wtCache.repoRoot || '' }),
    });
    var d = await r.json();
    if (!r.ok || d.error) throw new Error(d.error || ('HTTP ' + r.status));
    var removed = (d.removed || []).length;
    var failed = (d.failed || []).length;
    toast('Cleaned ' + removed + ' orphan(s)' + (failed ? ', ' + failed + ' skipped' : ''), { type: failed ? 'warning' : 'success' });
    await loadWorktreesPanel();
  } catch (e) {
    toast('Cleanup failed: ' + e.message, { type: 'error' });
  }
}

// Delete a single bare orphan branch. Merged branches go straight through; an
// unmerged branch requires an explicit force confirm (git refuses -d otherwise).
async function submitDeleteBranch(b) {
  var force = false;
  if (!b.merged) {
    if (!confirm('Branch "' + b.ref + '" has commits NOT on main. Force-delete and lose that work permanently?')) return;
    force = true;
  } else if (!confirm('Delete merged branch "' + b.ref + '"?')) {
    return;
  }
  try {
    var token = (state && state.token) ? state.token : '';
    var r = await fetch('/api/worktrees/branches/delete?token=' + encodeURIComponent(token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ branches: [b.ref], force: force, cwd: _wtCache.repoRoot || '' }),
    });
    var d = await r.json();
    if (!r.ok || d.error) throw new Error(d.error || ('HTTP ' + r.status));
    if ((d.deleted || []).length) { toast('Deleted branch ' + b.ref, { type: 'success' }); }
    else { var f = (d.failed || [])[0]; toast('Could not delete ' + b.ref + (f ? ' (' + f.reason + ')' : ''), { type: 'warning' }); }
    await loadWorktreesPanel();
  } catch (e) {
    toast('Delete failed: ' + e.message, { type: 'error' });
  }
}

// Rebind a drifted session to the branch its agent actually switched to.
async function submitAdoptBranch(sessionId, branch) {
  if (!sessionId || !branch) return;
  try {
    var token = (state && state.token) ? state.token : '';
    var r = await fetch('/api/worktrees/adopt?token=' + encodeURIComponent(token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: sessionId, branch: branch, cwd: _wtCache.repoRoot || '' }),
    });
    var d = await r.json();
    if (!r.ok || d.error) throw new Error(d.error || ('HTTP ' + r.status));
    toast('Adopted "' + branch + '"' + (d.created ? ' (new worktree)' : ''), { type: 'success' });
    await loadWorktreesPanel();
  } catch (e) {
    toast('Adopt failed: ' + e.message, { type: 'error' });
  }
}

async function submitRecoverDetached(wt) {
  var name = wt.worktreeName || (wt.path || '').split('/').pop();
  if (!name && !wt.path) return;
  try {
    var token = (state && state.token) ? state.token : '';
    var body = { name: name };
    if (wt.path) body.path = wt.path;
    if (_wtCache.repoRoot) body.cwd = _wtCache.repoRoot;
    var r = await fetch('/api/worktrees/recover-detached?token=' + encodeURIComponent(token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    var d = await r.json();
    if (!r.ok || d.error) throw new Error(d.error || ('HTTP ' + r.status));
    toast(d.message || 'Recovery branch created', { type: 'success' });
    await loadWorktreesPanel();
  } catch (e) {
    toast('Failed to recover: ' + e.message, { type: 'error' });
  }
}

function openCreatePRModal(wt) {
  _wtModalState = { branch: wt.branch, name: wt.branch, mode: 'pr', cwd: _wtCache.repoRoot || '' };
  var sum = document.getElementById('wt-pr-summary');
  if (sum) sum.textContent = 'Push "' + wt.branch + '" to origin and open a PR (' + wt.unmergedCommits + ' commit(s) ahead of main).';
  var titleInput = document.getElementById('wt-pr-title');
  if (titleInput) titleInput.value = '';
  var bodyInput = document.getElementById('wt-pr-body');
  if (bodyInput) bodyInput.value = '## Summary\n\n- ';
  var err = document.getElementById('wt-pr-err');
  if (err) err.textContent = '';
  document.getElementById('wt-pr-modal').classList.remove('hidden');
}

async function submitCreatePR() {
  var st = _wtModalState;
  var title = (document.getElementById('wt-pr-title') || {}).value || '';
  var body = (document.getElementById('wt-pr-body') || {}).value || '';
  var err = document.getElementById('wt-pr-err');
  var btn = document.getElementById('wt-pr-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Pushing…'; }
  try {
    var payload = { name: st.name };
    if (title.trim()) payload.title = title.trim();
    if (body.trim()) payload.body = body.trim();
    if (st.cwd) payload.cwd = st.cwd;
    var token = (state && state.token) ? state.token : '';
    var r = await fetch('/api/worktrees/create-pr?token=' + encodeURIComponent(token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    var d = await r.json();
    if (!r.ok || d.error) {
      if (d.code === 'NO_REMOTE') throw new Error('No `origin` remote configured for this repository — set one with `git remote add origin <url>`.');
      throw new Error(d.error || ('HTTP ' + r.status));
    }
    closeModal('wt-pr-modal');
    if (d.url) {
      toast('PR opened: ' + d.url, { type: 'success', duration: 8000 });
    } else {
      toast('PR created', { type: 'success' });
    }
    await loadWorktreesPanel();
  } catch (e) {
    if (err) err.textContent = e.message;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Push & open PR'; }
  }
}

function _wtDeleteConfirmCheck() {
  var input = document.getElementById('wt-delete-confirm');
  var btn = document.getElementById('wt-delete-btn');
  if (!input || !btn) return;
  btn.disabled = (input.value || '').trim() !== _wtModalState.branch;
}

var _wtFinishGateState = null;

function _wtFinishSuppressKey(branch) {
  return 'wt-suppress-finish-gate:' + (branch || '');
}

function _wtLegacySuppressKey(branch) {
  return 'wt-suppress-merge-nudge:' + (branch || '');
}

function _wtIsFinishSuppressed(branch) {
  if (!branch) return false;
  try {
    return localStorage.getItem(_wtFinishSuppressKey(branch)) === '1'
      || localStorage.getItem(_wtLegacySuppressKey(branch)) === '1';
  } catch (_) {
    return false;
  }
}

function _wtSuppressFinishGate(branch) {
  if (!branch) return;
  try {
    localStorage.setItem(_wtFinishSuppressKey(branch), '1');
    localStorage.setItem(_wtLegacySuppressKey(branch), '1');
  } catch (_) { /* localStorage may be unavailable */ }
}

function _wtFindWorktreeForGate(msg) {
  var items = (_wtCache && _wtCache.items) || [];
  var branch = msg && msg.branch;
  var name = msg && msg.worktreeName;
  var path = msg && msg.worktreePath;
  return items.find(function(wt) {
    return (branch && wt.branch === branch)
      || (name && wt.worktreeName === name)
      || (path && wt.path === path);
  }) || null;
}

async function _wtResolveWorktreeForGate(msg) {
  var wt = _wtFindWorktreeForGate(msg);
  if (wt) return wt;
  try {
    await loadWorktreesPanel();
    return _wtFindWorktreeForGate(msg);
  } catch (_) {
    return null;
  }
}

function _wtGateWorktree(msg, wt) {
  if (wt) {
    var merged = Object.assign({}, wt);
    if (msg.state) merged.state = msg.state;
    if (msg.ahead != null) merged.ahead = msg.ahead || 0;
    if (msg.behind != null) merged.behind = msg.behind || 0;
    if (msg.dirtyFiles != null) merged.dirtyFiles = msg.dirtyFiles || 0;
    if (msg.trackedDirtyFiles != null) merged.trackedDirtyFiles = msg.trackedDirtyFiles || 0;
    if (msg.untrackedFiles != null) merged.untrackedFiles = msg.untrackedFiles || 0;
    if (msg.unmergedCommits != null) merged.unmergedCommits = msg.unmergedCommits || 0;
    if (msg.summary) merged.summary = msg.summary;
    if (msg.worktreePath) merged.path = msg.worktreePath;
    if (msg.worktreeName) merged.worktreeName = msg.worktreeName;
    if (msg.branch) merged.branch = msg.branch;
    return merged;
  }
  return {
    branch: msg.branch || msg.worktreeName || '',
    worktreeName: msg.worktreeName || '',
    path: msg.worktreePath || '',
    state: msg.state || 'ahead',
    ahead: msg.ahead || msg.unmergedCommits || 0,
    behind: msg.behind || 0,
    dirtyFiles: msg.dirtyFiles || 0,
    trackedDirtyFiles: msg.trackedDirtyFiles || 0,
    untrackedFiles: msg.untrackedFiles || 0,
    unmergedCommits: msg.unmergedCommits || 0,
    summary: msg.summary || msg.message || '',
  };
}

function _wtGateLabel(wt) {
  return wt.branch || wt.worktreeName || (wt.path || '').split('/').pop() || 'worktree';
}

function _wtGateHint(wt) {
  if (_wtTrackedDirty(wt) > 0) {
    return 'This worktree has tracked dirty files. Commit, stash, or inspect them before merging or opening a PR.';
  }
  if ((wt.behind || 0) > 0 && (wt.ahead || 0) > 0) {
    return 'This branch has work and is behind main. Sync from main first if you want the cleanest finish path.';
  }
  if ((wt.unmergedCommits || 0) > 0 || (wt.ahead || 0) > 0) {
    return 'Committed work is not on main yet. Merge locally or push a PR before deleting the worktree.';
  }
  return 'No committed work was detected, but review before discarding if you expected changes.';
}

function openWorktreeFinishGate(msg, wt) {
  var gateWt = _wtGateWorktree(msg || {}, wt);
  var label = _wtGateLabel(gateWt);
  _wtFinishGateState = { msg: msg || {}, wt: gateWt };

  var summary = document.getElementById('wt-finish-summary');
  if (summary) summary.textContent = (msg && msg.message) || ('Worktree "' + label + '" still needs a finish decision.');

  var metrics = document.getElementById('wt-finish-metrics');
  if (metrics) {
    _wtClearChildren(metrics);
    metrics.appendChild(_wtMetric('state', gateWt.state || 'unknown', 'neutral'));
    metrics.appendChild(_wtMetric('vs main', _wtVsMainText(gateWt), _wtVsMainTone(gateWt)));
    metrics.appendChild(_wtMetric('dirty', String(_wtTrackedDirty(gateWt)), _wtTrackedDirty(gateWt) ? 'bad' : 'good'));
    if (_wtCounted(gateWt.untrackedFiles) && gateWt.untrackedFiles > 0) metrics.appendChild(_wtMetric('untracked', String(gateWt.untrackedFiles), 'neutral'));
    metrics.appendChild(_wtMetric('unmerged', _wtCounted(gateWt.unmergedCommits) ? String(gateWt.unmergedCommits) : 'unknown', gateWt.unmergedCommits ? 'warn' : 'good'));
  }

  var hint = document.getElementById('wt-finish-hint');
  if (hint) hint.textContent = _wtGateHint(gateWt);

  var hasDirty = _wtTrackedDirty(gateWt) > 0;
  var hasCommittedWork = (gateWt.unmergedCommits || 0) > 0 || (gateWt.ahead || 0) > 0;
  var canFinish = !hasDirty && hasCommittedWork && gateWt.branch && gateWt.branch !== 'HEAD';
  var mergeBtn = document.getElementById('wt-finish-merge-btn');
  var prBtn = document.getElementById('wt-finish-pr-btn');
  if (mergeBtn) {
    mergeBtn.disabled = !canFinish;
    mergeBtn.title = canFinish ? 'Merge this branch into main' : (hasDirty ? 'Commit or stash dirty files before merging' : 'No committed work to merge');
  }
  if (prBtn) {
    prBtn.disabled = !canFinish;
    prBtn.title = canFinish ? 'Push this branch and open a PR' : (hasDirty ? 'Commit or stash dirty files before opening a PR' : 'No committed work to push');
  }

  var modal = document.getElementById('wt-finish-modal');
  if (modal) modal.classList.remove('hidden');
}

async function onWorktreeFinishGate(msg) {
  if (!msg || !(msg.branch || msg.worktreeName || msg.worktreePath)) return;
  if (_wtIsFinishSuppressed(msg.branch)) return;
  var wt = await _wtResolveWorktreeForGate(msg);
  openWorktreeFinishGate(msg, wt);
}

function onWorktreeUnmergedWarning(msg) {
  onWorktreeFinishGate(msg);
}

function onWorktreeActiveSync(msg) {
  if (!msg) return;
  var branch = msg.branch || msg.worktreeName || 'worktree';
  _wtLastActionNotice = {
    tone: 'warning',
    title: 'Worktree synced under active session',
    message: 'Synced ' + branch + ' from main while its session was idle. Ask the session to re-read changed files before continuing.',
  };
  try {
    if (_wtCache && Array.isArray(_wtCache.items)) loadWorktreesPanel({ silent: true });
  } catch (_) {}
  toast(_wtLastActionNotice.message, {
    type: 'warning',
    duration: 10000,
    key: 'worktree-sync:' + branch,
  });
}

async function wtFinishAction(action) {
  var st = _wtFinishGateState || {};
  var msg = st.msg || {};
  var wt = st.wt || null;
  if (action === 'keep') {
    _wtSuppressFinishGate(msg.branch || (wt && wt.branch));
    closeModal('wt-finish-modal');
    toast('Kept branch ' + (msg.branch || (wt && wt.branch) || ''), { type: 'info' });
    return;
  }

  var resolved = wt && wt.path ? wt : await _wtResolveWorktreeForGate(msg);
  if (!resolved) {
    closeModal('wt-finish-modal');
    try { _wtCurrentFilter = 'needsAction'; navTo('worktrees'); } catch (_) {}
    toast('Open Worktrees to finish this branch', { type: 'warning' });
    return;
  }

  closeModal('wt-finish-modal');
  if (action === 'merge') return _wtOpenMergeOrExplain(resolved);
  if (action === 'pr') return openCreatePRModal(resolved);
  if (action === 'delete') return openDeleteModal(resolved);
}

// ── Create modal ────────────────────────────────────────────────────
function showCreateWorktreeDialog() {
  _wtModalState = { branch: '', name: '', mode: 'create', cwd: _wtCache.repoRoot || '', namespace: _wtCache.namespace || 'claude' };
  var name = document.getElementById('wt-create-name'); if (name) name.value = '';
  var base = document.getElementById('wt-create-base'); if (base) base.value = '';
  var err = document.getElementById('wt-create-err'); if (err) err.textContent = '';
  var nameErr = document.getElementById('wt-create-name-err'); if (nameErr) nameErr.textContent = '';
  var openSess = document.getElementById('wt-create-open-session'); if (openSess) openSess.checked = true;
  _wtPreviewPath();
  document.getElementById('wt-create-modal').classList.remove('hidden');
  setTimeout(function() { try { document.getElementById('wt-create-name').focus(); } catch(e){} }, 50);
}

function _wtPreviewPath() {
  var raw = (document.getElementById('wt-create-name') || {}).value || '';
  var sanitized = _wtSanitize(raw);
  var preview = document.getElementById('wt-create-path-preview');
  var ns = (_wtModalState.namespace === 'memda') ? '.memda' : '.claude';
  if (preview) preview.textContent = ns + '/worktrees/' + (sanitized || '<name>');
  var nameErr = document.getElementById('wt-create-name-err');
  if (!nameErr) return;
  if (raw && !sanitized) nameErr.textContent = 'Name must contain letters, digits, underscore, or hyphen.';
  else if (raw && sanitized !== raw.trim()) nameErr.textContent = 'Will be saved as: ' + sanitized;
  else nameErr.textContent = '';
}

var _wtCreateProgressState = null;



async function _wtFetchJsonWithTimeout(url, fetchOptions, timeoutMs) {
  var controller = typeof AbortController === 'function' ? new AbortController() : null;
  var timer = null;
  var limit = Math.max(1, Number(timeoutMs) || 10000);
  var options = Object.assign({}, fetchOptions || {});
  if (controller) {
    options.signal = controller.signal;
    timer = setTimeout(function() { controller.abort(); }, limit);
  }
  try {
    var response = await fetch(url, options);
    var data = await response.json().catch(function() { return {}; });
    return { response: response, data: data };
  } catch (error) {
    if (controller && controller.signal.aborted) {
      var timeoutError = new Error('CTM did not answer the worktree request within ' + _wtProgressDuration(limit) + '.');
      timeoutError.code = 'WORKTREE_CREATE_TRANSPORT_TIMEOUT';
      timeoutError.cause = error;
      throw timeoutError;
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function _wtProgressDuration(ms) {
  ms = Math.max(0, Number(ms) || 0);
  if (ms < 1000) return ms + 'ms';
  var sec = Math.floor(ms / 1000);
  if (sec < 60) return sec + 's';
  var min = Math.floor(sec / 60);
  var rem = sec % 60;
  return min + 'm ' + String(rem).padStart(2, '0') + 's';
}

// `machine`: the box owning the job — create, poll and cancel must all name it.
function _wtProgressApi(path, machine) {
  var token = (state && state.token) ? state.token : '';
  return path + (path.indexOf('?') === -1 ? '?' : '&') + 'token=' + encodeURIComponent(token) + (machine ? '&machine=' + encodeURIComponent(machine) : '');
}

function _wtProgressTerminalStatus(status) {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled';
}

function _wtWorktreeProgressError(job) {
  var payload = (job && job.error) || {};
  var message = payload.error || (job && job.status === 'cancelled' ? 'Worktree creation was cancelled.' : 'Worktree creation failed.');
  var err = new Error(message);
  err.payload = payload;
  err.job = job || null;
  return err;
}

function _wtLatestProgressLine(job) {
  var progress = (job && job.progress) || {};
  var events = Array.isArray(job && job.events) ? job.events : [];
  var lines = events.slice(-8).map(function(ev) {
    var label = ev.stage || ev.status || 'worktree';
    var text = ev.lastOutput || ev.message || '';
    return '[' + _wtProgressDuration(ev.elapsedMs || 0) + '] ' + label + ': ' + text;
  }).filter(Boolean);
  if (!lines.length && progress.lastOutput) lines.push(progress.lastOutput);
  return lines.join('\n') || 'Waiting for git output...';
}

function _wtRenderWorktreeProgress(job) {
  var st = _wtCreateProgressState;
  if (!st || st.jobId !== (job && job.jobId)) return;
  st.lastJob = job;
  if (!st.visible) return;
  var progress = job.progress || {};
  var branch = progress.branch || job.name || st.branch || '-';
  var status = job.status || progress.status || 'running';
  var title = document.getElementById('wt-progress-title');
  var subtitle = document.getElementById('wt-progress-subtitle');
  var statusEl = document.getElementById('wt-progress-status');
  var branchEl = document.getElementById('wt-progress-branch');
  var elapsedEl = document.getElementById('wt-progress-elapsed');
  var quietEl = document.getElementById('wt-progress-quiet');
  var msgEl = document.getElementById('wt-progress-message');
  var logEl = document.getElementById('wt-progress-log');
  var killBtn = document.getElementById('wt-progress-kill-btn');
  if (title) title.textContent = st.title || 'Creating worktree';
  if (subtitle) subtitle.textContent = st.subtitle || 'Git is still checking out files. You can wait or stop the checkout safely.';
  if (statusEl) statusEl.textContent = status === 'cancelling' ? 'Stopping' : status === 'queued' ? 'Queued' : 'Running';
  if (branchEl) branchEl.textContent = branch;
  if (elapsedEl) elapsedEl.textContent = _wtProgressDuration(job.elapsedMs || progress.elapsedMs || 0);
  if (quietEl) quietEl.textContent = progress.quietMs ? _wtProgressDuration(progress.quietMs) : 'active';
  if (msgEl) msgEl.textContent = progress.message || 'Git is still running.';
  if (logEl) logEl.textContent = _wtLatestProgressLine(job);
  if (killBtn) {
    killBtn.disabled = status === 'cancelling' || st.cancelRequested;
    killBtn.textContent = status === 'cancelling' || st.cancelRequested ? 'Stopping...' : 'Kill checkout';
  }
}

function _wtShowWorktreeProgress(job) {
  var st = _wtCreateProgressState;
  if (!st || st.done || st.userHidden) return;
  st.visible = true;
  _wtRenderWorktreeProgress(job || st.lastJob || {});
  var modal = document.getElementById('wt-progress-modal');
  if (modal) modal.classList.remove('hidden');
}

function _wtHideWorktreeProgress() {
  var st = _wtCreateProgressState;
  if (!st || st.done) {
    closeModal('wt-progress-modal');
    return;
  }
  st.userHidden = true;
  st.visible = false;
  closeModal('wt-progress-modal');
  toast('Worktree creation is still running in the background.', { type: 'info', duration: 5000 });
}

async function _wtCancelWorktreeProgressJob() {
  var st = _wtCreateProgressState;
  if (!st || !st.jobId || st.done || st.cancelRequested) return;
  st.cancelRequested = true;
  var killBtn = document.getElementById('wt-progress-kill-btn');
  if (killBtn) { killBtn.disabled = true; killBtn.textContent = 'Stopping...'; }
  try {
    var r = await fetch(_wtProgressApi('/api/worktrees/create-jobs/' + encodeURIComponent(st.jobId) + '/cancel', st.machine), { method: 'POST' });
    var d = await r.json().catch(function() { return {}; });
    if (!r.ok || d.error) throw new Error(d.error || ('HTTP ' + r.status));
    _wtRenderWorktreeProgress(d);
  } catch (e) {
    st.cancelRequested = false;
    if (killBtn) { killBtn.disabled = false; killBtn.textContent = 'Kill checkout'; }
    toast('Could not stop worktree checkout: ' + e.message, { type: 'error', duration: 8000 });
  }
}

