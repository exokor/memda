// @split-classic-member v3 packages/ctm/public/js/app/worktrees-panel.js 3
// @split-classic-source-sha256 d0a91e459162ec5069af1d42ad21ffdf4a0608f83cf2bef0a6fc1d1d356e30b8
async function _wtCreateWithProgress(body, options) { var _wtStartedAt = Date.now; // The click this job was launched by; the succeed line below hands this wait to PendingCreate.noteWorktree.
  options = options || {};
  var requestId = options.requestId || _wtCreateRequestId();
  var createBody = Object.assign({}, body, { request_id: requestId });
  var requestTimeoutMs = Math.max(1, Number(options.requestTimeoutMs) || 10000);
  var retryDelayMs = Math.max(0, Number(options.retryDelayMs) || 500);
  var maxCreateAttempts = Math.max(1, Number(options.maxCreateAttempts) || 3);
  var first = null;
  var lastCreateError = null;
  for (var createAttempt = 1; createAttempt <= maxCreateAttempts; createAttempt++) {
    try {
      var createResponse = await _wtFetchJsonWithTimeout(_wtProgressApi('/api/worktrees/create?async=1', options.machine), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(createBody),
      }, requestTimeoutMs);
      first = createResponse.data;
      if (!createResponse.response.ok && !first.jobId) {
        var responseError = new Error(first.error || ('HTTP ' + createResponse.response.status));
        // The box names the refusal class itself (`cwd_not_a_git_work_tree`); keep it and the hint
        // so a caller can act on the real reason. `httpRefusal` (below) is what marks a definite,
        // never-retried refusal — `code` can no longer serve as that marker.
        responseError.code = first.code || 'WORKTREE_CREATE_HTTP_ERROR';
        responseError.hint = first.hint;
        responseError.status = createResponse.response.status; responseError.box_updating = first.box_updating; // Names a box mid-update
        responseError.httpRefusal = true;
        throw responseError;
      }
      break;
    } catch (e) {
      lastCreateError = e;
      if (e && e.httpRefusal) throw e; // a definite refusal is never retried
      if (createAttempt >= maxCreateAttempts) break;
      await _wtDelay(retryDelayMs);
    }
  }
  if (!first) {
    var unavailable = new Error('Could not confirm worktree creation after ' + maxCreateAttempts + ' attempts. ' + (lastCreateError && lastCreateError.message || 'CTM did not respond.'));
    unavailable.code = 'WORKTREE_CREATE_TRANSPORT_FAILED';
    unavailable.cause = lastCreateError;
    throw unavailable;
  }
  if (!first.jobId) {
    if (first.error) {
      var refusal = new Error(first.error);
      refusal.code = first.code || 'WORKTREE_CREATE_HTTP_ERROR'; // the box's own class travels with it
      refusal.hint = first.hint;
      refusal.box_updating = first.box_updating;
      refusal.httpRefusal = true;
      throw refusal;
    }
    // A 2xx with neither `jobId` nor `error` is a phantom success — no job was ever
    // started, so it is a FAILURE, never a success. Typed so a caller can tell it apart from an
    // HTTP refusal (which carries the box's own code).
    var unconfirmed = new Error('Worktree creation was not confirmed: the server returned no job and no error.');
    unconfirmed.code = 'WORKTREE_CREATE_UNCONFIRMED';
    unconfirmed.httpRefusal = true;
    throw unconfirmed;
  }

  var st = {
    jobId: first.jobId,
    machine: options.machine || '',
    branch: options.branch || body.name || first.name || '',
    title: options.title || 'Creating worktree',
    subtitle: options.subtitle || '',
    visible: false,
    userHidden: false,
    done: false,
    cancelRequested: false,
    lastJob: first,
    pollErrors: 0,
    pollTimer: null,
    showTimer: null,
  };
  _wtCreateProgressState = st;
  st.showTimer = setTimeout(function() {
    if (_wtCreateProgressState === st && !st.done && !st.userHidden) _wtShowWorktreeProgress(st.lastJob);
  }, options.showAfterMs || 1400);

  return await new Promise(function(resolve, reject) {
    async function poll() {
      if (st.done) return;
      try {
        var pollResponse = await _wtFetchJsonWithTimeout(
          _wtProgressApi('/api/worktrees/create-jobs/' + encodeURIComponent(st.jobId) + '?waitMs=1000', st.machine),
          {},
          Math.max(1, Number(options.pollTimeoutMs) || 10000),
        );
        var job = pollResponse.data;
        if (!pollResponse.response.ok || job.error && !job.status) throw new Error(job.error || ('HTTP ' + pollResponse.response.status));
        st.pollErrors = 0;
        st.lastJob = job;
        if (_wtCreateProgressState === st) _wtRenderWorktreeProgress(job);
        if (_wtProgressTerminalStatus(job.status)) {
          st.done = true;
          if (st.showTimer) clearTimeout(st.showTimer);
          if (st.pollTimer) clearTimeout(st.pollTimer);
          if (_wtCreateProgressState === st) closeModal('wt-progress-modal');
          if (job.status === 'succeeded') { if (typeof PendingCreate !== 'undefined' && PendingCreate && PendingCreate.noteWorktree) PendingCreate.noteWorktree({ startedAt: _wtStartedAt, observedAt: Date.now(), jobMs: job.progress && job.progress.elapsedMs, machine: st.machine || '' }); resolve(job.result || {}); }
          else reject(_wtWorktreeProgressError(job));
          return;
        }
        if (job.waited === true) { poll(); } else { st.pollTimer = setTimeout(poll, options.pollMs || 850); } // The server holds `?waitMs=1000`, so a (stage,status) transition -- completion included -- is answered inside one round trip and re-polled at once; an older box (no `waited`) keeps today's 850 ms cadence
      } catch (e) {
        st.pollErrors++;
        var maxPollErrors = Math.max(1, Number(options.maxPollErrors) || 5);
        if (st.pollErrors < maxPollErrors) {
          st.lastJob = Object.assign({}, st.lastJob || {}, {
            jobId: st.jobId,
            progress: Object.assign({}, st.lastJob && st.lastJob.progress || {}, {
              message: 'Connection interrupted. Reconnecting to worktree job...',
            }),
          });
          if (_wtCreateProgressState === st) _wtRenderWorktreeProgress(st.lastJob);
          st.pollTimer = setTimeout(poll, options.retryDelayMs || 1000);
          return;
        }
        st.done = true;
        if (st.showTimer) clearTimeout(st.showTimer);
        if (st.pollTimer) clearTimeout(st.pollTimer);
        if (_wtCreateProgressState === st) closeModal('wt-progress-modal');
        reject(e);
      }
    }
    poll();
  }).finally(function() {
    if (_wtCreateProgressState === st) {
      if (st.showTimer) clearTimeout(st.showTimer);
      if (st.pollTimer) clearTimeout(st.pollTimer);
      _wtCreateProgressState = null;
    }
  });
}

async function submitCreateWorktree() {
  var raw = (document.getElementById('wt-create-name') || {}).value || '';
  var name = _wtSanitize(raw);
  var err = document.getElementById('wt-create-err');
  if (!name) { if (err) err.textContent = 'Branch name is required.'; return; }
  var base = ((document.getElementById('wt-create-base') || {}).value || '').trim();
  var openSession = !!(document.getElementById('wt-create-open-session') || {}).checked;
  var btn = document.getElementById('wt-create-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Creating…'; }
  try {
    var body = { name: name };
    if (base) body.base_branch = base;
    if (_wtCache.repoRoot) body.cwd = _wtCache.repoRoot;
    if (_wtModalState.namespace) body.namespace = _wtModalState.namespace;
    var d = await _wtCreateWithProgress(body, {
      title: 'Creating worktree',
      branch: name,
      subtitle: 'Git is preparing an isolated checkout for this branch.',
    });
    closeModal('wt-create-modal');
    toast('Worktree created: ' + (d.branch || name), { type: 'success' });
    await loadWorktreesPanel();
    if (openSession && d.path) {
      try {
        showNewSessionModal();
        var cwdInput = document.getElementById('ns-cwd');
        if (cwdInput) cwdInput.value = d.path;
        var labelInput = document.getElementById('ns-label');
        if (labelInput && !labelInput.value) labelInput.value = name;
        _maybeRecommendWorktreeForNewSession(true);
      } catch (e) { /* if modal isn't available, user can open manually */ }
    }
  } catch (e) {
    if (err) err.textContent = e.message;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Create'; }
  }
}

// ── Merge modal ─────────────────────────────────────────────────────
function _wtMergeBlockReason(wt) {
  wt = wt || {};
  if (!wt.branch || wt.branch === 'HEAD') return 'Recover this worktree onto a branch before merging.';
  if (wt.sessionId) return 'Close the active session before merging: ' + (wt.sessionLabel || wt.branch) + '.';
  if (_wtTrackedDirty(wt) > 0) return 'Commit or stash tracked dirty files before merging.';
  if ((wt.behind || 0) > 0) return 'Sync from main before merging.';
  if ((wt.unmergedCommits || 0) === 0 && (wt.ahead || 0) === 0) return 'Nothing to merge — this branch is already integrated with main.';
  return '';
}

function _wtOpenMergeOrExplain(wt) {
  var reason = _wtMergeBlockReason(wt);
  if (reason) {
    toast(reason, { type: 'warning', title: 'Merge unavailable', duration: 7000 });
    return;
  }
  openMergeModal(wt);
}

function openMergeModal(wt) {
  var blockReason = _wtMergeBlockReason(wt);
  if (blockReason) {
    toast(blockReason, { type: 'warning', title: 'Merge unavailable', duration: 7000 });
    return;
  }
  _wtModalState = { branch: wt.branch, name: wt.branch, worktreeName: wt.worktreeName || '', mode: 'merge', cwd: _wtCache.repoRoot || '' };
  var sum = document.getElementById('wt-merge-summary');
  if (sum) sum.textContent = 'Merge "' + wt.branch + '" into main.';
  var strategy = document.getElementById('wt-merge-strategy');
  if (strategy) strategy.value = 'squash';
  var err = document.getElementById('wt-merge-err');
  if (err) err.textContent = '';
  document.getElementById('wt-merge-modal').classList.remove('hidden');
}

async function submitMergeWorktree() {
  var st = _wtModalState;
  var strategy = ((document.getElementById('wt-merge-strategy') || {}).value || 'squash');
  var err = document.getElementById('wt-merge-err');
  var btn = document.getElementById('wt-merge-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Merging…'; }
  try {
    var body = { name: st.name, strategy: strategy };
    if (st.cwd) body.cwd = st.cwd;
    var token = (state && state.token) ? state.token : '';
    var r = await fetch('/api/worktrees/merge?token=' + encodeURIComponent(token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    var d = await r.json();
    if (!r.ok || d.error) {
      if (r.status === 409) throw new Error('Merge would have conflicts — resolve manually in a terminal first.');
      throw new Error(d.error || ('HTTP ' + r.status));
    }
    closeModal('wt-merge-modal');
    toast('Merged ' + st.branch + ' into main', { type: 'success' });
    await loadWorktreesPanel();
  } catch (e) {
    if (err) err.textContent = e.message;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Merge'; }
  }
}

// ── Delete modal ────────────────────────────────────────────────────
function openDeleteModal(wt) {
  _wtModalState = { branch: wt.branch || wt.worktreeName || '', name: wt.worktreeName || wt.branch || '', worktreeName: wt.worktreeName || '', path: wt.path || '', mode: 'delete', cwd: _wtCache.repoRoot || '' };
  var sum = document.getElementById('wt-delete-summary');
  if (sum) sum.textContent = 'Delete worktree "' + (wt.branch || wt.worktreeName || '') + '"' + (wt.path ? ' at ' + wt.path : '') + '.';
  var del = document.getElementById('wt-delete-branch');
  if (del) del.checked = true;
  var err = document.getElementById('wt-delete-err');
  if (err) err.textContent = '';
  var unmergedBlock = document.getElementById('wt-delete-unmerged'); // Reset the guard; the server tells us if it applies.
  if (unmergedBlock) unmergedBlock.style.display = 'none';
  var confirmInput = document.getElementById('wt-delete-confirm');
  if (confirmInput) confirmInput.value = '';
  var btn = document.getElementById('wt-delete-btn');
  if (btn) { btn.disabled = false; btn.textContent = 'Delete'; }
  document.getElementById('wt-delete-modal').classList.remove('hidden');
}

function _wtRenderUnmergedGuard(d) {
  var block = document.getElementById('wt-delete-unmerged');
  var list = document.getElementById('wt-delete-unmerged-list');
  if (!block || !list) return;
  block.style.display = '';
  _wtClearChildren(list);
  for (var i = 0; i < (d.commitList || []).length && i < 30; i++) {
    var c = d.commitList[i];
    var line = document.createElement('div');
    line.textContent = c.sha + '  ' + c.subject;
    list.appendChild(line);
  }
  if ((d.commitList || []).length > 30) {
    var more = document.createElement('div');
    more.style.cssText = 'color:var(--fg-dim);margin-top:4px;';
    more.textContent = '… +' + ((d.commitList || []).length - 30) + ' more';
    list.appendChild(more);
  }
  // Make Delete button require typed confirmation.
  var btn = document.getElementById('wt-delete-btn');
  if (btn) { btn.textContent = 'Delete anyway'; btn.disabled = true; }
}

// ── Move current session into a new worktree (tab context menu action) ──
async function moveToWorktree(sessionId) {
  try { _hideTabContextMenu(); } catch(e){}
  var sess = state.sessions.get(sessionId);
  if (!sess) return;
  var cwd = (sess.meta && sess.meta.cwd) || '';
  if (!cwd || _nsIsAgentWorktreePath(cwd)) {
    toast('Session is already in a worktree', { type: 'warning' });
    return;
  }
  var sessLabel = (sess.meta && sess.meta.label) || '';
  var defaultName = _wtSanitize(sessLabel.toLowerCase()) || ('wt-' + Date.now().toString(36));
  // Reuse the create modal but with the session's cwd + prefilled name.
  _wtCache = { repoRoot: cwd, items: _wtCache.items, namespace: (sess.meta && sess.meta.type === 'memda') ? 'memda' : 'claude' };
  showCreateWorktreeDialog();
  var nameInput = document.getElementById('wt-create-name');
  if (nameInput) { nameInput.value = defaultName; _wtPreviewPath(); }
  // After create, the session will need to be restarted in the new cwd — we
  // persist the association so resume picks up the new path.
  var origSubmit = submitCreateWorktree;
  submitCreateWorktree = async function() {
    await origSubmit();
    // best-effort cwd rewrite for the original session
    try {
      var created = _wtCache.items.find(function(w) { return !w.isMain && w.branch === (nameInput && nameInput.value); });
      if (created && created.path) send({ type: 'update-session-cwd', id: sessionId, cwd: created.path });
    } catch (e) { /* silent */ }
    submitCreateWorktree = origSubmit;
  };
}

