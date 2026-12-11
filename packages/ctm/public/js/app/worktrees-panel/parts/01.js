// @split-classic-member v3 packages/ctm/public/js/app/worktrees-panel.js 1
// @split-classic-source-sha256 d0a91e459162ec5069af1d42ad21ffdf4a0608f83cf2bef0a6fc1d1d356e30b8
// public/js/app/worktrees-panel.js.
// The Worktrees panel (_wt* state + render/sync/merge/delete/create/finish-gate modals, moveToWorktree).
// Plain classic script, same globals, loads before the inline blob (every top-level statement here is a function
// declaration or a literal `var`). Deliberately NOT strict mode — the sloppy-mode blob it came from must keep its semantics.
var _wtCache = { repoRoot: '', items: [], counts: {}, namespace: 'claude' };
var _wtModalState = { branch: '', name: '', mode: null, cwd: '', namespace: 'claude' };
var _wtCurrentFilter = 'all';
var _wtLoadSeq = 0;
// Inventory (orphan/branch classification) loads asynchronously AFTER the main
// worktree list paints, so it never blocks the tab. Null until the first fetch.
var _wtInventory = null;       // { worktrees, branches, counts, mainBranch }
var _wtInventorySeq = 0;
var _wtRefreshSeq = 0;
var _wtLastActionNotice = null;
var _wtLastCwdWarning = null;
var _wtShowInternalBranches = false;
var _wtSanitize = function(s) {
  return String(s || '').trim().replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
};

// Color tokens per state — used by status dot, pill, and (subtle) card border.
var _WT_STATE = {
  ghost:    { color: '#f7768e', bg: 'rgba(247,118,142,0.14)', label: '☠ ghost' },
  detached: { color: '#f7768e', bg: 'rgba(247,118,142,0.12)', label: '⚠ detached' },
  diverged: { color: '#e0af68', bg: 'rgba(224,175,104,0.12)', label: '↕ diverged' },
  ahead:    { color: '#7aa2f7', bg: 'rgba(122,162,247,0.14)', label: '⚡ ready to merge' },
  behind:   { color: '#e0af68', bg: 'rgba(224,175,104,0.10)', label: '↓ sync needed' },
  dirty:    { color: '#ff9e64', bg: 'rgba(255,158,100,0.10)', label: '● uncommitted' },
  clean:    { color: '#9ece6a', bg: 'rgba(158,206,106,0.10)', label: '✓ in sync' },
  primary:  { color: '#7aa2f7', bg: 'rgba(122,162,247,0.10)', label: '★ primary' },
};

function _wtIsStale(wt) {
  if (!wt.lastActivity) return false;
  var ageMs = Date.now() - Date.parse(wt.lastActivity);
  return ageMs > 14 * 86400 * 1000;
}

function _wtMatchesFilter(wt, filter) {
  if (filter === 'all') return true;
  if (filter === 'needsAction') {
    return !!wt.sessionId
      || ['ghost','ahead','behind','diverged','dirty','detached'].indexOf(wt.state) !== -1
      || (wt.isMain && wt.mainRemote && ['ahead','behind','diverged'].indexOf(wt.mainRemote.state) !== -1);
  }
  if (filter === 'stale') return _wtIsStale(wt) && wt.state !== 'primary';
  if (filter === 'safeCleanup') return !!wt.safeCleanup;
  if (filter === 'mainIssue') return wt.isMain && wt.mainRemote && ['ahead','behind','diverged'].indexOf(wt.mainRemote.state) !== -1;
  if (filter === 'nonCanonical') return !wt.isMain && !wt.isCanonical && wt.state !== 'ghost';
  if (filter === 'orphaned') return !!wt.orphan;
  if (filter === 'drifted') return !!wt.drifted;
  if (filter === 'orphanSafe') return !!wt.orphanSafe;
  return wt.state === filter;
}

function _wtClearChildren(el) {
  while (el && el.firstChild) el.removeChild(el.firstChild);
}

// An unmeasured ahead/behind is null, so the line
// renders no number — never `+undefined` — and falls back to the server's own summary.
function _wtCounted(value) {
  return Number.isInteger(value) && value >= 0;
}

function _wtMainRemoteText(remote) {
  if (!remote || !remote.remote) return 'main upstream unknown';
  if (remote.state === 'synced') return 'main synced with ' + remote.remote;
  if (remote.state === 'ahead') return _wtCounted(remote.ahead) ? 'main +' + remote.ahead + ' unpushed' : (remote.summary || 'main upstream unknown');
  if (remote.state === 'behind') return _wtCounted(remote.behind) ? 'main -' + remote.behind + ' behind ' + remote.remote : (remote.summary || 'main upstream unknown');
  if (remote.state === 'diverged') {
    return _wtCounted(remote.ahead) && _wtCounted(remote.behind)
      ? 'main diverged from ' + remote.remote + ' (+' + remote.ahead + ' / -' + remote.behind + ')'
      : (remote.summary || 'main upstream unknown');
  }
  return remote.summary || 'main upstream unknown';
}

// The "vs main" metric shows a number only for a count the payload actually carries; an
// unmeasured side reads '?' and both-unknown reads 'unknown' — never a fabricated 0.
function _wtVsMainText(wt) {
  var ahead = _wtCounted(wt.ahead) ? wt.ahead : null;
  var behind = _wtCounted(wt.behind) ? wt.behind : null;
  if (ahead === null && behind === null) return 'unknown';
  return '+' + (ahead === null ? '?' : ahead) + ' / -' + (behind === null ? '?' : behind);
}

function _wtVsMainTone(wt) {
  return (_wtCounted(wt.ahead) && wt.ahead > 0) || (_wtCounted(wt.behind) && wt.behind > 0) ? 'warn' : 'good';
}

function _wtActionStyle(tone) {
  if (tone === 'danger') return 'background:rgba(247,118,142,0.12);color:#f7768e;border:1px solid rgba(247,118,142,0.45);';
  if (tone === 'warning') return 'background:rgba(224,175,104,0.12);color:#e0af68;border:1px solid rgba(224,175,104,0.45);';
  if (tone === 'success') return 'background:rgba(74,222,128,0.14);color:#4ade80;border:1px solid rgba(74,222,128,0.45);';
  if (tone === 'info') return 'background:rgba(122,162,247,0.14);color:#7aa2f7;border:1px solid rgba(122,162,247,0.45);';
  return 'background:rgba(255,255,255,0.04);color:var(--fg,#c0caf5);border:1px solid var(--border);';
}

function _wtOpenSessionFor(wt) {
  if (wt.sessionId) {
    try { activateTab(wt.sessionId); } catch(e){}
    return;
  }
  try {
    showNewSessionModal();
    var cwdInput = document.getElementById('ns-cwd');
    if (cwdInput) cwdInput.value = wt.path;
    var labelInput = document.getElementById('ns-label');
    if (labelInput && !labelInput.value) labelInput.value = wt.branch || wt.worktreeName || '';
    _maybeRecommendWorktreeForNewSession(true);
  } catch (e) {
    toast('Open New Session manually with cwd: ' + wt.path, { type: 'info' });
  }
}

function _wtRunRecommendedAction(wt) {
  var action = wt.recommendedAction || {};
  if (action.kind === 'open_session' || action.kind === 'review_dirty') return _wtOpenSessionFor(wt);
  if (action.kind === 'prune') return submitPruneGhosts();
  if (action.kind === 'recover_branch') return submitRecoverDetached(wt);
  if (action.kind === 'sync_branch' || action.kind === 'sync_active_idle') return _wtOpenSyncOrExplain(wt);
  if (action.kind === 'finish_work') return _wtOpenMergeOrExplain(wt);
  if (action.kind === 'cleanup') return openDeleteModal(wt);
  if (action.kind === 'update_main' || action.kind === 'push_main' || action.kind === 'reconcile_main') {
    toast(action.reason || 'Review local main in a terminal before worktree operations.', { type: 'warning', title: 'Main needs attention' });
  }
}

function _wtRecommendedButton(wt) {
  var action = wt.recommendedAction || {};
  if (!action.label || action.kind === 'primary') return null;
  var btn = document.createElement('button');
  btn.className = 'btn';
  btn.style.cssText = 'font-size:11px;padding:4px 10px;font-weight:600;' + _wtActionStyle(action.tone);
  btn.textContent = action.label;
  btn.title = action.reason || '';
  btn.onclick = function() { _wtRunRecommendedAction(wt); };
  return btn;
}

function _wtTrackedDirty(wt) {
  if (!wt) return 0;
  if (wt.trackedDirtyFiles != null) return Number(wt.trackedDirtyFiles || 0);
  return Math.max(0, Number(wt.dirtyFiles || 0) - Number(wt.untrackedFiles || 0));
}

function _wtUntrackedOnly(wt) {
  return !!wt && Number(wt.dirtyFiles || 0) > 0 && _wtTrackedDirty(wt) === 0;
}

function _wtSyncBlockReason(wt) {
  if (!wt || wt.isMain) return '';
  if (wt.sessionId && !wt.activeSyncEligible) {
    return wt.activeSyncBlockReason || 'Close the active session before syncing from main.';
  }
  if (_wtTrackedDirty(wt) > 0) return 'Commit or stash tracked dirty files before syncing from main.';
  if (!wt.branch || wt.branch === 'HEAD' || wt.state === 'detached') return 'Recover this worktree onto a branch before syncing from main.';
  if (wt.isGhost || wt.state === 'ghost') return 'Prune or recover this ghost worktree before syncing from main.';
  return '';
}

function _wtOpenSyncOrExplain(wt) {
  var reason = _wtSyncBlockReason(wt);
  if (reason) {
    toast(reason, { type: 'warning', title: 'Sync unavailable', duration: 7000 });
    return;
  }
  openSyncModal(wt);
}

function _wtMetric(label, value, tone) {
  var chip = document.createElement('span');
  var color = tone === 'good' ? '#9ece6a' : tone === 'warn' ? '#e0af68' : tone === 'bad' ? '#f7768e' : 'var(--fg-dim,#a9b1d6)';
  chip.style.cssText = 'display:inline-flex;gap:5px;align-items:center;border:1px solid var(--border);border-radius:6px;padding:2px 7px;background:rgba(255,255,255,0.025);';
  var labelEl = document.createElement('span');
  labelEl.style.cssText = 'color:var(--fg-dim,#565f89);';
  labelEl.textContent = label;
  var valueEl = document.createElement('span');
  valueEl.style.cssText = 'color:' + color + ';font-weight:600;';
  valueEl.textContent = value;
  chip.append(labelEl, valueEl);
  return chip;
}

function _wtSyncAllEligible(wts) {
  return (wts || []).filter(function(wt) {
    var inactiveEligible = !wt.sessionId;
    var activeIdleEligible = !!(wt.sessionId && wt.activeSyncEligible);
    return !wt.isMain
      && wt.branch
      && wt.branch !== 'HEAD'
      && ['behind', 'diverged'].indexOf(wt.state) !== -1
      && !wt.isGhost
      && (inactiveEligible || activeIdleEligible)
      && _wtTrackedDirty(wt) === 0
      && (wt.behind || 0) > 0;
  });
}

function _wtWorktreesListUrl(token) {
  var params = new URLSearchParams();
  params.set('token', token || '');
  var cwd = _wtCwdForRequest();
  if (cwd) params.set('cwd', cwd);
  params.set('_wt_refresh', String(Date.now()) + '-' + (++_wtRefreshSeq));
  return '/api/worktrees?' + params.toString();
}

function _wtCwdForRequest() {
  var cwd = '';
  try {
    if (currentProjectFilter) cwd = currentProjectFilter;
  } catch (_) {}
  if (!cwd) {
    try { cwd = getLastSessionCwd(); } catch (_) {}
  }
  if (!cwd && _wtCache && _wtCache.repoRoot) cwd = _wtCache.repoRoot;
  if (cwd) {
    try { cwd = _stripWorktreePath(cwd); } catch (_) {}
  }
  return cwd || '';
}

function _wtSkippedReasonSummary(skippedBranches) {
  var counts = {};
  var rows = Array.isArray(skippedBranches) ? skippedBranches : [];
  rows.forEach(function(row) {
    var reason = row && row.reason ? String(row.reason) : 'skipped';
    counts[reason] = (counts[reason] || 0) + 1;
  });
  return Object.keys(counts).map(function(reason) {
    return counts[reason] + ' ' + reason;
  }).join(', ');
}

function _wtBuildSyncAllNotice(d) {
  var failed = d.failed || 0;
  var skipped = d.skipped || 0;
  var synced = d.synced || 0;
  var msg = 'Sync all finished: ' + synced + ' synced';
  if (failed) msg += ', ' + failed + ' failed';
  if (skipped) {
    var reasons = _wtSkippedReasonSummary(d.skippedBranches || []);
    msg += ', ' + skipped + ' skipped';
    if (reasons) msg += ' (' + reasons + ')';
    msg += '. Skipped worktrees can still show behind until active sessions are closed and dirty files are committed or stashed';
  }
  return {
    tone: failed ? 'warning' : (skipped ? 'warning' : 'success'),
    title: 'Worktrees refreshed',
    message: msg + '.',
  };
}

async function loadWorktreesPanel(opts) {
  opts = opts || {};
  var body = document.getElementById('worktrees-body');
  if (!body) return;
  var requestId = ++_wtLoadSeq;
  if (!opts.silent) body.textContent = 'Loading…';
  try {
    var token = (state && state.token) ? state.token : '';
    var r = await fetch(_wtWorktreesListUrl(token), { cache: 'no-store' });
    if (!r.ok) {
      var errorDetail = '';
      try {
        var errData = await r.json();
        if (errData && errData.error) errorDetail = ': ' + errData.error;
      } catch (_) {}
      throw new Error('HTTP ' + r.status + errorDetail);
    }
    var d = await r.json();
    if (requestId !== _wtLoadSeq) return;
    var wts = d.worktrees || [];
    _wtCache = { repoRoot: d.cwd || '', items: wts, counts: d.counts || {}, mainRemote: d.mainRemote || null, namespace: 'claude' };
    _wtLastCwdWarning = d.cwdWarning || null;

    var pruneBtn = document.getElementById('wt-prune-all-btn');
    if (pruneBtn) pruneBtn.style.display = (d.counts && d.counts.ghost > 0) ? '' : 'none';
    var syncAllBtn = document.getElementById('wt-sync-all-btn');
    var syncTargets = _wtSyncAllEligible(wts);
    if (syncAllBtn) {
      syncAllBtn.style.display = syncTargets.length > 0 ? '' : 'none';
      syncAllBtn.textContent = '↓ Sync all' + (syncTargets.length > 0 ? ' (' + syncTargets.length + ')' : '');
      syncAllBtn.disabled = false;
      syncAllBtn.title = syncTargets.length > 0
        ? 'Sync ' + syncTargets.length + ' tracked-clean inactive or idle active branch(es) that are behind main'
        : 'No tracked-clean inactive or idle active branches are behind main';
    }

    _wtRenderFilterChips(d.counts || {}, wts);
    _wtRenderBody(body, wts);
    _wtUpdateNavBadge(d.counts || {});
    // Progressive enhancement: fetch the orphan/branch inventory and decorate.
    _wtLoadInventory();
  } catch (e) {
    if (requestId !== _wtLoadSeq) return;
    body.textContent = 'Failed to load worktrees: ' + e.message;
  }
}

// Fetch the orphan/branch inventory AFTER the main list is on screen, merge the
// orphan/safe flags onto the cached worktree items, and re-render so badges, the
// "branches without worktrees" section, and the cleanup affordances fill in.
// Never blocks initial paint; a stale response (older seq) is discarded.
async function _wtLoadInventory() {
  var seq = ++_wtInventorySeq;
  try {
    var token = (state && state.token) ? state.token : '';
    var params = new URLSearchParams();
    if (token) params.set('token', token);
    if (_wtCache.repoRoot) params.set('cwd', _wtCache.repoRoot);
    var r = await fetch('/api/worktrees/inventory?' + params.toString(), { cache: 'no-store' });
    if (!r.ok) return;
    var inv = await r.json();
    if (seq !== _wtInventorySeq) return;
    _wtInventory = inv;
    // Merge worktree-level orphan flags onto the cached items (matched by path).
    var byPath = {};
    (inv.worktrees || []).forEach(function(w) { if (w.path) byPath[w.path] = w; });
    (_wtCache.items || []).forEach(function(it) {
      var m = byPath[it.path];
      if (!m) return;
      it.orphan = m.orphan;
      it.orphanSafe = m.safeToClean;
      it.orphanMerged = m.orphanMerged;
      it.linked = m.linked;
      it.hasLiveSession = m.hasLiveSession;
      it.orphanSessionLabel = m.orphanSessionLabel || '';
    });
    var body = document.getElementById('worktrees-body');
    if (body) {
      _wtRenderFilterChips(_wtCache.counts || {}, _wtCache.items || []);
      _wtRenderBody(body, _wtCache.items || []);
    }
    _wtUpdateCleanButton();
  } catch (_) { /* inventory is best-effort; main list already rendered */ }
}

// Count of items the "Clean safe orphans" action would remove right now.
function _wtSafeOrphanCount() {
  if (!_wtInventory || !_wtInventory.counts) return 0;
  return Number(_wtInventory.counts.safeTotal || 0);
}

function _wtBareBranchStats(branches) {
  var bare = (branches || []).filter(function(b) { return !b.hasWorktree && !b.isMain; });
  var orphan = bare.filter(function(b) { return b.isOrphan; });
  var safe = orphan.filter(function(b) { return b.safeToClean; });
  var internal = orphan.filter(function(b) { return b.internal; });
  var review = orphan.filter(function(b) { return !b.safeToClean && !b.internal; });
  var linked = bare.filter(function(b) { return !b.isOrphan; });
  return { bare: bare, orphan: orphan, safe: safe, internal: internal, review: review, linked: linked };
}

function _wtUpdateCleanButton() {
  var btn = document.getElementById('wt-clean-orphans-btn');
  if (!btn) return;
  var n = _wtSafeOrphanCount();
  btn.style.display = n > 0 ? '' : 'none';
  btn.textContent = 'Clean safe orphans (' + n + ')';
  btn.title = 'Delete only merged, session-less, non-internal branch(es)/worktree(s). Internal snapshots and unmerged branches are intentionally skipped.';
}

function _wtRenderActionNotice(frag) {
  var notice = _wtLastActionNotice;
  if (!notice || !notice.message) return;
  var color = notice.tone === 'success' ? '#9ece6a' : notice.tone === 'warning' ? '#e0af68' : '#7aa2f7';
  var bg = notice.tone === 'success' ? 'rgba(158,206,106,0.08)' : notice.tone === 'warning' ? 'rgba(224,175,104,0.08)' : 'rgba(122,162,247,0.08)';
  var wrap = document.createElement('div');
  wrap.style.cssText = 'border:1px solid var(--border);border-left:3px solid ' + color + ';border-radius:8px;background:' + bg + ';padding:10px 12px;margin-bottom:12px;font-size:12px;color:var(--fg,#c0caf5);line-height:1.45;';
  var title = document.createElement('div');
  title.style.cssText = 'font-weight:600;margin-bottom:2px;color:' + color + ';';
  title.textContent = notice.title || 'Worktree action';
  var msg = document.createElement('div');
  msg.style.cssText = 'color:var(--fg-dim,#a9b1d6);';
  msg.textContent = notice.message;
  wrap.append(title, msg);
  frag.appendChild(wrap);
}

function _wtRenderCwdWarning(frag) {
  var warning = _wtLastCwdWarning;
  if (!warning || !warning.reason) return;
  var shortPath = function(p) { return String(p || '').replace(/^\/Users\/[^/]+/, '~'); };
  var wrap = document.createElement('div');
  wrap.style.cssText = 'border:1px solid rgba(224,175,104,0.32);border-left:3px solid #e0af68;border-radius:8px;background:rgba(224,175,104,0.08);padding:10px 12px;margin-bottom:12px;font-size:12px;color:var(--fg,#c0caf5);line-height:1.45;';
  var title = document.createElement('div');
  title.style.cssText = 'font-weight:600;margin-bottom:2px;color:#e0af68;';
  title.textContent = 'Showing default worktrees';
  var msg = document.createElement('div');
  msg.style.cssText = 'color:var(--fg-dim,#a9b1d6);';
  msg.textContent = 'The remembered project "' + shortPath(warning.requestedCwd) + '" cannot list Git worktrees (' + warning.reason + '), so CTM is showing "' + shortPath(warning.fallbackCwd) + '".';
  wrap.append(title, msg);
  frag.appendChild(wrap);
}

function _wtRenderBody(body, wts) {
  if (wts.length === 0) {
    _wtClearChildren(body);
    var empty = document.createElement('div');
    empty.style.cssText = 'text-align:center;color:var(--fg-dim);padding:40px 20px;font-size:13px;';
    empty.textContent = 'No worktrees yet. Click "+ New Worktree" to create one and work on a branch in parallel.';
    body.appendChild(empty);
    return;
  }
  var frag = document.createDocumentFragment();
  _wtRenderCwdWarning(frag);
  _wtRenderActionNotice(frag);
  _wtRenderSummary(frag, wts, _wtCache.counts || {});
  var visible = 0;
  for (var wt of wts) {
    if (!_wtMatchesFilter(wt, _wtCurrentFilter)) continue;
    _wtRenderCard(frag, wt);
    visible++;
  }
  if (visible === 0) {
    var none = document.createElement('div');
    none.style.cssText = 'text-align:center;color:var(--fg-dim);padding:30px 20px;font-size:13px;';
    none.textContent = 'No worktrees match this filter.';
    frag.appendChild(none);
  }
  if (['all', 'orphaned', 'orphanSafe'].indexOf(_wtCurrentFilter) !== -1) {
    _wtRenderBranchesSection(frag);
  }
  _wtRenderLandingSection(frag, wts);
  body.replaceChildren(frag);
}

// The "Landing
// queue" section. It is appended to the paint IMMEDIATELY and filled by an async probe, so a slow or
// dead landing endpoint never blocks the worktree list; when nothing answers, the section removes
// itself and the panel is exactly as it was (a failed fetch hides the section).
var _wtLandingSeq = 0;

// The distinct repositories already on screen. The list endpoint answers for ONE repo (`d.cwd`) and
// its items are that repo's worktrees, so the main worktree's `path` IS the repository root; a
// server that ever adds a per-item `repo` is honoured first because `?repo=` accepts either name.
function _wtLandingRepos(wts) {
  var seen = {};
  var repos = [];
  (wts || []).forEach(function(wt) {
    var repo = wt && (wt.repo || wt.repoRoot || (wt.isMain ? wt.path : ''));
    if (!repo || seen[repo]) return;
    seen[repo] = true;
    repos.push(repo);
  });
  if (!repos.length && _wtCache && _wtCache.repoRoot) repos.push(_wtCache.repoRoot);
  return repos;
}

function _wtRenderLandingSection(frag, wts) {
  var repos = _wtLandingRepos(wts);
  if (!repos.length) return;
  var section = document.createElement('div');
  section.id = 'wt-landing-section';
  section.style.cssText = 'margin-top:18px;border-top:1px solid var(--border);padding-top:14px;';
  var title = document.createElement('div');
  title.style.cssText = 'font-size:13px;font-weight:600;color:var(--fg,#c0caf5);margin-bottom:10px;';
  title.textContent = 'Landing queue';
  section.appendChild(title);
  var blocks = document.createElement('div');
  section.appendChild(blocks);
  frag.appendChild(section);
  _wtFillLandingSection(section, blocks, repos);
}

async function _wtFillLandingSection(section, blocks, repos) {
  var seq = ++_wtLandingSeq;
  // One probe per repo; a refused/timed-out/failed probe yields null and only loses its own block.
  var results = await Promise.all(repos.map(function(repo) {
    return fetch('/api/landing/status?repo=' + encodeURIComponent(repo), { cache: 'no-store' })
      .then(function(response) { return response.ok ? response.json() : null; })
      .then(function(data) { return data && typeof data === 'object' ? { repo: repo, status: data } : null; })
      .catch(function() { return null; });
  }));
  if (seq !== _wtLandingSeq || !section.isConnected) return;
  var usable = results.filter(Boolean);
  if (!usable.length) { section.remove(); return; }
  usable.forEach(function(entry) { blocks.appendChild(_wtLandingRepoBlock(entry.repo, entry.status)); });
}

function _wtLandingShortPath(value) {
  return String(value || '').replace(/^\/Users\/[^/]+/, '~');
}

// Label/tooltip contract shared by the initial render and the 409 path: a live runner disables the
// button and names its job.
function _wtLandingSetRunnerState(button, runner) {
  if (runner) {
    var jobId = runner.jobId == null || runner.jobId === '' ? 'unknown' : String(runner.jobId);
    button.disabled = true;
    button.textContent = 'Runner live (job ' + jobId + ')';
    button.title = 'A landing runner is already live for this repository (job ' + jobId + ')'
      + (runner.host ? ' on ' + runner.host : '');
    return;
  }
  button.disabled = false;
  button.textContent = 'Run queue';
  button.title = 'Start the landing runner for this repository';
}

function _wtLandingRepoBlock(repo, status) {
  var queue = status.queue && typeof status.queue === 'object' ? status.queue : {};
  var order = Array.isArray(queue.order) ? queue.order : [];
  var depth = Number.isFinite(Number(queue.depth)) ? Number(queue.depth) : order.length;
  var jobs = Array.isArray(status.jobs) ? status.jobs : [];
  var runner = status.runner && typeof status.runner === 'object' ? status.runner : null;

  var block = document.createElement('div');
  block.setAttribute('data-landing-repo', repo);
  block.style.cssText = 'border:1px solid var(--border);border-radius:8px;background:rgba(255,255,255,0.015);padding:10px 12px;margin-bottom:8px;';

  var head = document.createElement('div');
  head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;';
  var summary = document.createElement('div');
  summary.style.cssText = 'font-size:11px;color:var(--fg-dim,#565f89);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
  summary.textContent = _wtLandingShortPath(repo) + ' · ' + depth + ' queued';
  head.appendChild(summary);

  var run = document.createElement('button');
  run.className = 'btn wt-landing-run';
  run.style.cssText = 'font-size:11px;padding:3px 10px;';
  _wtLandingSetRunnerState(run, runner && runner.alive ? runner : null);
  run.onclick = function() { _wtSubmitLandingRun(run, repo); };
  head.appendChild(run);
  block.appendChild(head);

  var list = document.createElement('div');
  list.style.cssText = 'margin-top:8px;display:flex;flex-direction:column;gap:4px;';
  if (order.length === 0) {
    var idle = document.createElement('div');
    idle.style.cssText = 'font-size:11px;color:var(--fg-dim,#565f89);';
    idle.textContent = 'Nothing queued.';
    list.appendChild(idle);
  }
  order.forEach(function(id, index) {
    var job = null;
    for (var i = 0; i < jobs.length; i++) {
      if (jobs[i] && String(jobs[i].id) === String(id)) { job = jobs[i]; break; }
    }
    var row = document.createElement('div');
    row.setAttribute('data-landing-job', String(id));
    row.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:11px;color:var(--fg,#c0caf5);';
    var position = document.createElement('span');
    position.style.cssText = 'color:var(--fg-dim,#565f89);min-width:26px;';
    position.textContent = '#' + (index + 1);
    var label = document.createElement('span');
    label.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    label.textContent = (job && job.branch) ? String(job.branch) : String(id);
    label.title = String(id);
    row.append(position, label);
    // The level rides on the row as a small tag, with the latest reason as its title
    // (textContent/setAttribute only — the reason is user-supplied text). `normal` renders nothing.
    if (job && (job.priority === 'high' || job.priority === 'urgent')) {
      var priorityTag = document.createElement('span');
      var priorityColor = job.priority === 'urgent' ? 'var(--red,#f7768e)' : 'var(--yellow,#e0af68)';
      priorityTag.setAttribute('data-landing-priority', job.priority);
      priorityTag.style.cssText = 'font-size:10px;color:' + priorityColor + ';border:1px solid ' + priorityColor + ';border-radius:3px;padding:0 4px;';
      priorityTag.textContent = job.priority;
      var priorityReason = job.priorityReason == null ? '' : String(job.priorityReason);
      if (priorityReason) priorityTag.title = priorityReason;
      row.appendChild(priorityTag);
    }
    if (job && job.state) {
      var state = document.createElement('span');
      state.style.cssText = 'color:var(--fg-dim,#565f89);';
      state.textContent = String(job.state);
      row.appendChild(state);
    }
    list.appendChild(row);
  });
  block.appendChild(list);
  return block;
}

// POST /api/landing/run { repo }. 202 = a detached runner was started; 409 = another runner holds
// the lease, and the response's own `runner` is what the button must then show.
async function _wtSubmitLandingRun(button, repo) {
  if (button.disabled) return;
  var idleLabel = button.textContent;
  button.disabled = true;
  button.textContent = 'Starting…';
  try {
    var response = await fetch('/api/landing/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo: repo }),
    });
    var data = await response.json().catch(function() { return {}; });
    if (response.status === 409) {
      _wtLandingSetRunnerState(button, (data && data.runner) || {});
      return;
    }
    if (response.ok) {
      button.textContent = 'Runner starting';
      button.title = 'A landing runner was started for this repository'
        + (data && data.pid ? ' (pid ' + data.pid + ')' : '');
      return;
    }
    throw new Error((data && data.error) || ('HTTP ' + response.status));
  } catch (error) {
    // A transport failure or a refusal we do not understand: hand the button back, never a stuck
    // "Starting…" the operator cannot retry.
    button.textContent = idleLabel || 'Run queue';
    _wtLandingSetRunnerState(button, null);
    button.title = 'Could not start the landing runner: ' + (error && error.message ? error.message : error);
  }
}

// Bare local branches (no worktree). Defaults to showing orphans (no CTM session
// link); the header toggles to show all bare branches. Each orphan row gets a
// delete button (merged orphans are one-click; unmerged require a confirm).
var _wtShowAllBranches = false;
function _wtRenderBranchesSection(frag) {
  if (!_wtInventory || !Array.isArray(_wtInventory.branches)) return;
  var stats = _wtBareBranchStats(_wtInventory.branches);
  var bare = stats.bare;
  if (bare.length === 0) return;
  if (stats.orphan.length === 0 && !_wtShowAllBranches) return;

  var section = document.createElement('div');
  section.style.cssText = 'margin-top:18px;border-top:1px solid var(--border);padding-top:14px;';

  var head = document.createElement('div');
  head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px;flex-wrap:wrap;';
  var title = document.createElement('div');
  title.style.cssText = 'font-size:13px;font-weight:600;color:var(--fg,#c0caf5);';
  title.textContent = 'Bare branches';
  head.appendChild(title);
  var toggle = document.createElement('button');
  toggle.className = 'btn';
  toggle.style.cssText = 'font-size:11px;padding:3px 10px;';
  toggle.textContent = _wtShowAllBranches ? 'Show orphaned only' : 'Show all bare branches';
  toggle.onclick = function() { _wtShowAllBranches = !_wtShowAllBranches; var b = document.getElementById('worktrees-body'); if (b) _wtRenderBody(b, _wtCache.items || []); };
  head.appendChild(toggle);
  section.appendChild(head);

  var summary = document.createElement('div');
  summary.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;margin:-3px 0 12px;';
  function summaryChip(text, color, bg) {
    var el = document.createElement('span');
    el.style.cssText = 'font-size:11px;color:' + color + ';background:' + bg + ';border:1px solid rgba(255,255,255,0.06);padding:3px 8px;border-radius:6px;';
    el.textContent = text;
    summary.appendChild(el);
  }
  summaryChip(stats.safe.length + ' safe to clean', '#9ece6a', 'rgba(158,206,106,0.10)');
  summaryChip(stats.review.length + ' need review', '#e0af68', 'rgba(224,175,104,0.10)');
  summaryChip(stats.internal.length + ' internal snapshots kept', '#a9b1d6', 'rgba(86,95,137,0.16)');
  summaryChip(stats.linked.length + ' session-linked', '#7aa2f7', 'rgba(122,162,247,0.10)');
  section.appendChild(summary);

  function sortRows(rows) {
    return rows.slice().sort(function(a, b) {
      if (a.safeToClean !== b.safeToClean) return a.safeToClean ? -1 : 1;
      if (a.merged !== b.merged) return a.merged ? -1 : 1;
      return String(a.ref).localeCompare(String(b.ref));
    });
  }

  function chip(text, color, bg, titleText) {
    var c = document.createElement('span');
    c.style.cssText = 'font-size:10px;color:' + color + ';background:' + bg + ';padding:1px 6px;border-radius:4px;';
    c.textContent = text;
    if (titleText) c.title = titleText;
    return c;
  }

  function renderBranchRow(b, groupTone) {
    var row = document.createElement('div');
    var accent = groupTone === 'safe' ? 'rgba(158,206,106,0.26)' : groupTone === 'review' ? 'rgba(224,175,104,0.28)' : groupTone === 'internal' ? 'rgba(86,95,137,0.30)' : 'var(--border)';
    row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:7px 10px;border:1px solid ' + accent + ';border-radius:7px;margin-bottom:6px;background:var(--bg-light,#24283b);flex-wrap:wrap;';
    var name = document.createElement('span');
    name.style.cssText = 'font-size:12px;color:var(--fg,#c0caf5);font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:' + (b.internal ? '560px' : '300px') + ';';
    var info = branchDisplayParts(b.ref);
    name.textContent = b.internal ? b.ref : (info.full ? info.short : b.ref);
    name.title = b.ref;
    row.appendChild(name);

    var chips = document.createElement('span');
    chips.style.cssText = 'display:inline-flex;gap:5px;flex-wrap:wrap;';
    chips.appendChild(b.merged
      ? chip('merged', '#9ece6a', 'rgba(158,206,106,0.12)', 'Fully merged into main')
      : chip('unmerged', '#e0af68', 'rgba(224,175,104,0.12)', 'Has commits not on main'));
    if (b.isOrphan && b.safeToClean) chips.appendChild(chip('safe orphan', '#9ece6a', 'rgba(158,206,106,0.12)', 'Merged, session-less, and not an internal CTM ref'));
    else if (b.isOrphan && b.internal) chips.appendChild(chip('internal snapshot', '#a9b1d6', 'rgba(86,95,137,0.18)', 'CTM bookkeeping ref excluded from bulk cleanup'));
    else if (b.isOrphan) chips.appendChild(chip('needs review', '#e0af68', 'rgba(224,175,104,0.12)', 'Session-less, but not eligible for automatic cleanup'));
    else chips.appendChild(chip('session: ' + (b.sessionLabel || b.linkedSource || 'linked'), '#7aa2f7', 'rgba(122,162,247,0.12)', 'Linked to a CTM session (' + (b.linkedSource || '') + ')'));
    if (b.ageDays != null) chips.appendChild(chip(b.ageDays + 'd', '#565f89', 'rgba(86,95,137,0.18)', 'Last commit ' + b.ageDays + ' day(s) ago'));
    row.appendChild(chips);

    var spacer = document.createElement('span');
    spacer.style.cssText = 'flex:1;';
    row.appendChild(spacer);

    if (b.isOrphan && !b.internal) {
      var del = document.createElement('button');
      del.className = 'btn';
      del.style.cssText = 'font-size:11px;padding:3px 10px;color:' + (b.safeToClean ? '#9ece6a' : 'var(--red,#f7768e)') + ';border:1px solid var(--border);';
      del.textContent = b.merged ? 'Delete' : 'Force delete';
      del.onclick = function() { submitDeleteBranch(b); };
      row.appendChild(del);
    }
    return row;
  }

  function renderGroup(label, subtitle, rows, tone, opts) {
    opts = opts || {};
    if (!rows.length && opts.hideWhenEmpty !== false) return;
    var group = document.createElement('div');
    group.style.cssText = 'border:1px solid var(--border);border-radius:8px;margin-bottom:10px;background:rgba(255,255,255,0.015);overflow:hidden;';
    var groupHead = document.createElement('div');
    var color = tone === 'safe' ? '#9ece6a' : tone === 'review' ? '#e0af68' : tone === 'internal' ? '#a9b1d6' : '#7aa2f7';
    groupHead.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 10px;border-bottom:' + (rows.length && !opts.collapsed ? '1px solid var(--border)' : '0') + ';';
    var copy = document.createElement('div');
    copy.style.cssText = 'min-width:0;';
    var groupTitle = document.createElement('div');
    groupTitle.style.cssText = 'font-size:12px;font-weight:700;color:' + color + ';';
    groupTitle.textContent = label + ' (' + rows.length + ')';
    var groupSub = document.createElement('div');
    groupSub.style.cssText = 'font-size:11px;color:var(--fg-dim,#565f89);margin-top:2px;';
    groupSub.textContent = subtitle;
    copy.append(groupTitle, groupSub);
    groupHead.appendChild(copy);
    if (opts.toggleInternal) {
      var btn = document.createElement('button');
      btn.className = 'btn';
      btn.style.cssText = 'font-size:11px;padding:3px 9px;';
      btn.textContent = _wtShowInternalBranches ? 'Hide' : 'Show';
      btn.onclick = function() {
        _wtShowInternalBranches = !_wtShowInternalBranches;
        var bdy = document.getElementById('worktrees-body');
        if (bdy) _wtRenderBody(bdy, _wtCache.items || []);
      };
      groupHead.appendChild(btn);
    }
    group.appendChild(groupHead);
    if (!opts.collapsed) {
      var rowsWrap = document.createElement('div');
      rowsWrap.style.cssText = 'padding:8px 10px 4px;';
      sortRows(rows).forEach(function(b) { rowsWrap.appendChild(renderBranchRow(b, tone)); });
      group.appendChild(rowsWrap);
    }
    section.appendChild(group);
  }

  renderGroup('Safe to clean', 'Merged, session-less, non-internal branches. These are what the bulk cleanup removes.', stats.safe, 'safe');
  renderGroup('Needs review', 'Session-less branches that are unmerged or otherwise blocked from automatic cleanup.', stats.review, 'review');
  renderGroup('Internal snapshots', 'CTM pre-sync and bookkeeping refs. Kept out of bulk cleanup so recovery checkpoints are not silently removed.', stats.internal, 'internal', { toggleInternal: true, collapsed: !_wtShowInternalBranches });
  if (_wtShowAllBranches) {
    renderGroup('Session-linked', 'Bare branches still referenced by live or historical CTM sessions.', stats.linked, 'linked');
  }
  frag.appendChild(section);
}

function _wtRenderSummary(frag, wts, counts) {
  var main = wts.find(function(w) { return w.isMain; }) || {};
  var mainRemote = _wtCache.mainRemote || main.mainRemote || {};
  var wrap = document.createElement('div');
  wrap.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;margin-bottom:14px;';

  var invCounts = (_wtInventory && _wtInventory.counts) || null;
  var cards = [
    { label: 'Main', value: _wtMainRemoteText(mainRemote), tone: mainRemote.state === 'synced' ? 'good' : (mainRemote.state === 'unknown' ? 'neutral' : 'warn') },
    { label: 'Needs action', value: String(counts.needsAction || 0), tone: (counts.needsAction || 0) ? 'warn' : 'good' },
    { label: 'Drifted', value: String(counts.drifted || wts.filter(function(w){return w.drifted;}).length || 0), tone: (counts.drifted || 0) ? 'warn' : 'neutral' },
  ];
  if (invCounts) {
    var branchStats = _wtBareBranchStats((_wtInventory && _wtInventory.branches) || []);
    cards.push({ label: 'Orphan refs', value: String(invCounts.orphanTotal || 0) + ' total', tone: (invCounts.orphanTotal || 0) ? 'warn' : 'good' });
    cards.push({ label: 'Safe cleanup', value: String(invCounts.safeTotal || 0) + ' safe', tone: (invCounts.safeTotal || 0) ? 'good' : 'neutral' });
    cards.push({ label: 'Internal snapshots', value: String(branchStats.internal.length || 0) + ' kept', tone: (branchStats.internal.length || 0) ? 'neutral' : 'good' });
  } else {
    cards.push({ label: 'Ready to finish', value: String(counts.readyToFinish || 0), tone: (counts.readyToFinish || 0) ? 'good' : 'neutral' });
    cards.push({ label: 'Safe cleanup', value: String(counts.safeCleanup || 0), tone: (counts.safeCleanup || 0) ? 'good' : 'neutral' });
  }

  cards.forEach(function(c) {
    var card = document.createElement('div');
    var color = c.tone === 'good' ? '#9ece6a' : c.tone === 'warn' ? '#e0af68' : 'var(--fg-dim,#a9b1d6)';
    card.style.cssText = 'border:1px solid var(--border);border-left:3px solid ' + color + ';border-radius:8px;background:var(--bg-light,#24283b);padding:10px 12px;min-width:0;';
    var labelEl = document.createElement('div');
    labelEl.style.cssText = 'font-size:10px;text-transform:uppercase;letter-spacing:0;color:var(--fg-dim,#565f89);margin-bottom:4px;';
    labelEl.textContent = c.label;
    var valueEl = document.createElement('div');
    valueEl.style.cssText = 'font-size:13px;color:var(--fg,#c0caf5);font-weight:600;white-space:normal;overflow-wrap:anywhere;';
    valueEl.textContent = c.value;
    card.append(labelEl, valueEl);
    wrap.appendChild(card);
  });
  frag.appendChild(wrap);
}

function _wtRenderFilterChips(counts, wts) {
  var bar = document.getElementById('worktrees-filters');
  if (!bar) return;
  var staleCount = wts.filter(function(w) { return _wtIsStale(w) && w.state !== 'primary'; }).length;
  var defs = [
    { key: 'all', label: 'All', count: counts.total || wts.length },
    { key: 'needsAction', label: 'Needs action', count: counts.needsAction || 0, color: '#e0af68' },
    { key: 'ahead', label: 'Ready to merge', count: counts.ahead || 0, color: '#7aa2f7' },
    { key: 'behind', label: 'Behind main', count: counts.behind || 0, color: '#e0af68' },
    { key: 'dirty', label: 'Dirty', count: counts.dirty || 0, color: '#ff9e64' },
    { key: 'safeCleanup', label: 'Safe cleanup', count: counts.safeCleanup || 0, color: '#9ece6a' },
    { key: 'mainIssue', label: 'Main needs attention', count: counts.mainIssue || 0, color: '#e0af68' },
    { key: 'nonCanonical', label: 'Non-standard path', count: counts.nonCanonical || 0, color: '#e0af68' },
    { key: 'drifted', label: 'Drifted', count: counts.drifted || wts.filter(function(w){return w.drifted;}).length, color: '#bb9af7' },
    { key: 'orphaned', label: 'Orphaned worktrees', count: (_wtInventory && _wtInventory.counts ? _wtInventory.counts.orphanWorktrees : wts.filter(function(w){return w.orphan;}).length) || 0, color: '#f7768e' },
    { key: 'orphanSafe', label: 'Safe worktrees', count: wts.filter(function(w){return w.orphanSafe;}).length, color: '#9ece6a' },
    { key: 'stale', label: 'Stale (14d+)', count: staleCount, color: '#565f89' },
    { key: 'ghost', label: 'Ghosts', count: counts.ghost || 0, color: '#f7768e' },
  ];
  bar.style.display = 'flex';
  _wtClearChildren(bar);
  for (var i = 0; i < defs.length; i++) {
    var d = defs[i];
    if (d.count === 0 && d.key !== 'all' && d.key !== _wtCurrentFilter) continue;
    var chip = document.createElement('button');
    var active = _wtCurrentFilter === d.key;
    var color = d.color || 'var(--fg-dim,#a9b1d6)';
    chip.style.cssText = 'font-size:11px;padding:4px 10px;border-radius:12px;border:1px solid ' + (active ? color : 'var(--border)') + ';background:' + (active ? 'rgba(255,255,255,0.04)' : 'transparent') + ';color:' + (active ? 'var(--fg,#c0caf5)' : 'var(--fg-dim,#a9b1d6)') + ';cursor:pointer;display:inline-flex;align-items:center;gap:6px;';
    chip.textContent = d.label;
    var badge = document.createElement('span');
    badge.style.cssText = 'background:' + color + ';color:var(--bg,#1a1b26);font-weight:600;font-size:10px;padding:0 6px;border-radius:8px;line-height:14px;min-width:14px;text-align:center;';
    badge.textContent = String(d.count);
    chip.appendChild(badge);
    (function(key){ chip.onclick = function() { _wtCurrentFilter = key; loadWorktreesPanel(); }; })(d.key);
    bar.appendChild(chip);
  }
}

function _wtUpdateNavBadge(counts) {
  var pills = document.querySelectorAll('[data-nav="worktrees"]');
  var needs = counts.needsAction || 0;
  var ghost = counts.ghost || 0;
  pills.forEach(function(pill) {
    var existing = pill.querySelector('.wt-nav-badge');
    if (existing) existing.remove();
    if (needs === 0 && ghost === 0) return;
    var badge = document.createElement('span');
    badge.className = 'wt-nav-badge';
    var color = ghost > 0 ? '#f7768e' : '#7aa2f7';
    badge.style.cssText = 'margin-left:6px;background:' + color + ';color:var(--bg,#1a1b26);font-weight:600;font-size:10px;padding:0 6px;border-radius:8px;line-height:14px;min-width:14px;text-align:center;display:inline-block;';
    badge.textContent = String(ghost > 0 ? ghost : needs);
    badge.title = ghost > 0
      ? (ghost + ' ghost worktree(s) need cleanup')
      : (needs + ' worktree issue(s) need attention');
    pill.appendChild(badge);
  });
}

