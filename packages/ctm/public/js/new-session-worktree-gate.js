'use strict';
// The New Session
// "Use Worktree" gate. Moved out of public/index.html, which is at its file-size freeze ceiling.
// The page keeps ONE script tag for this file. The four functions keep their
// global names, so every existing caller keeps working unchanged: the page's own
// _nsPathScheduleWorktreeRecommendation / _nsPathChoose / _nsPathHandleBlur / showNewSessionModal /
// _selectAgentCard, and js/app/worktrees-panel/parts/0{1,2,3}.js.
//
// The gate answers one question — is the CHOSEN FOLDER a Git work tree? — and it must ask the folder's
// OWN machine: public/index.html loads this file after js/core/session-commands.js, whose
// machineSelection() (:1136) names the selected card ('' is This Mac), so the /api/worktrees probe
// carries `machine=<id>` for a box and NO machine param for This Mac (the server already
// forwards it — lib/remote-machine-proxy.js:90, lib/api/worktrees.js:121).

// The selected machine id, `''` for This Mac. session-commands.js owns the selection (the #ns-machine
// element); read the element directly only if that module is not on the page.
function _nsWorktreeGateMachine() {
  if (typeof machineSelection === 'function') return String(machineSelection() || '');
  var el = document.getElementById('ns-machine');
  return el ? String(el.value || '') : '';
}

// A session's machine id is `meta.machine` — the field sessionMachineFacts reads
// (public/js/core/session-commands.js:152) and that nsMachineMirrorMetas filters on
// (public/js/core/new-session-machine-folders.js:25). A local session's field is '' / absent.
function _nsSessionMachineId(s) {
  var meta = (s && s.meta) || {};
  return String(meta.machine || '').trim();
}

// "Another active session uses this folder" is only true when that session runs on the
// SELECTED machine — a folder path is machine-local. A session with no machine field is local
// and therefore matches only when the selection is '' (This Mac).
function _nsHasActiveSessionInCwd(cwd) {
  var target = _nsNormalizeCwdForCompare(cwd);
  if (!target) return false;
  var machine = _nsWorktreeGateMachine();
  for (const [, s] of state.sessions) {
    var existing = _nsNormalizeCwdForCompare(s.meta && s.meta.cwd);
    if (existing && existing === target && _nsSessionMachineId(s) === machine) return true;
  }
  return false;
}

// Worktrees require a Git work tree. When the chosen folder isn't tracked by git,
// disable (and clear) the option instead of letting Create fail downstream.
function _nsSetWorktreeAvailable(available, reason) {
  var checkbox = document.getElementById('ns-worktree');
  var row = document.getElementById('ns-worktree-row');
  if (!checkbox || !row) return;
  var disabled = !available;
  _nsWorktreeUnavailable = disabled;
  checkbox.disabled = disabled;
  row.style.opacity = disabled ? '0.5' : '';
  var label = row.querySelector('label');
  if (label) label.style.cursor = disabled ? 'not-allowed' : 'pointer';
  if (disabled) {
    if (checkbox.checked) {
      checkbox.checked = false;
      toggleWorktreeFields({ silent: true });
    }
    _nsSetWorktreeHint(reason || 'This folder isn’t a Git repository — worktrees need version control.', 'neutral');
  }
}

function _nsApplyWorktreeRecommendation(checked, reason) {
  var checkbox = document.getElementById('ns-worktree');
  if (!checkbox || _nsWorktreeUnavailable || _nsWorktreeTouched) return;
  checkbox.checked = checked;
  toggleWorktreeFields({ silent: true });
  _nsSetWorktreeHint(reason || 'Isolated branch & files for parallel work', checked ? 'recommend' : 'neutral');
}

// A probe that produced NO
// verdict — a thrown fetch, a body that will not parse, or a non-OK answer other than the definitive
// 400 — is UNKNOWN, NOT a "no git" verdict. The option stays ENABLED and the failure is LOGGED; if the
// folder really isn't a repo, the create still fails with the server's typed error, so leaving the
// option available loses nothing. The rule that any other non-OK answer is not a verdict
// was already intended; an earlier revision over-applied it by disabling. The "isn't a Git repository"
// copy belongs only to the two definitive "no repo" answers (typed 400 cwd_not_a_git_work_tree / 200
// gitTracked:false), never to an unknown probe.
// A superseded call — a newer probe bumped the seq, or the folder changed under it — returns without
// touching the checkbox; the newer call owns it.
function _nsProbeFailed(seq, cwd, reason) {
  if (seq !== _nsWorktreeRecommendSeq) return;
  if (_nsNormalizeCwdForCompare((document.getElementById('ns-cwd') || {}).value || '') !== cwd) return;
  console.warn('[ns-worktree-gate] probe failed', reason);
  _nsSetWorktreeAvailable(true);
}

async function _maybeRecommendWorktreeForNewSession(force) {
  var modal = document.getElementById('new-session-modal');
  if (!modal || modal.classList.contains('hidden')) return;
  var seq = ++_nsWorktreeRecommendSeq;
  var cwd = _nsNormalizeCwdForCompare((document.getElementById('ns-cwd') || {}).value || '');
  // The auto-recommendation backs off once the user touches the checkbox, but the
  // git-availability gate must run regardless of touch state.
  var applyRec = !_nsWorktreeTouched || force;
  if (!cwd || _nsIsAgentWorktreePath(cwd) || !_nsAgentUsesCodeWorkspace()) {
    // No server round-trip for these: an agent worktree path is already tracked, and
    // an empty / shell path isn't gated on git here — keep the option enabled.
    _nsSetWorktreeAvailable(true);
    if (applyRec) {
      _nsApplyWorktreeRecommendation(false, cwd && _nsIsAgentWorktreePath(cwd)
        ? 'Already inside a worktree'
        : 'Isolated branch & files for parallel work');
    }
    return;
  }

  var reason = '';
  if (_nsHasActiveSessionInCwd(cwd)) reason = 'Recommended: another active session uses this directory';

  var r;
  try {
    var token = (state && state.token) ? state.token : '';
    var params = new URLSearchParams();
    params.set('token', token);
    params.set('cwd', cwd);
    // The verdict must come from the folder's OWN machine. `''` (This Mac) adds nothing, so
    // a local request carries no `machine` param at all.
    var machine = _nsWorktreeGateMachine();
    if (machine) params.set('machine', machine);
    // The gate asks for the VERDICT, not for a worktree listing. `verdict=1` lets the
    // server answer the two definitive non-git answers (a 200 `gitTracked:false`, a 400
    // `cwd_not_a_git_work_tree`) from the filesystem fact it has ALREADY computed, instead of
    // blocking the answer behind the rich listing of the fallback project root
    // (server/parts/51-compute-worktree.js). On a checkout holding many worktrees that
    // listing is expensive, and a folder that is not a repo never appears in it: this
    // probe read nothing from it. A folder that IS a repo is unchanged — its payload still carries
    // the `worktrees` the recommendation below reads.
    params.set('verdict', '1');
    r = await fetch('/api/worktrees?' + params.toString());
  } catch (error) {
    // A thrown probe is UNKNOWN — the option stays available and the failure is logged
    // — never a "no git" verdict, and never a checkbox write for a call the page has already superseded.
    _nsProbeFailed(seq, cwd, 'network error');
    return;
  }
  var d = null;
  var parsed = true;
  try { d = await r.json(); } catch (_e) { parsed = false; }
  if (seq !== _nsWorktreeRecommendSeq) return;
  var latestCwd = _nsNormalizeCwdForCompare((document.getElementById('ns-cwd') || {}).value || '');
  if (latestCwd !== cwd) {
    _maybeRecommendWorktreeForNewSession(force);
    return;
  }
  if (!parsed || !d || typeof d !== 'object') {
    _nsProbeFailed(seq, cwd, 'unreadable answer');
    return;
  }
  // Only two server answers mean "no repo": a 200 with `gitTracked:false` (its project-root
  // fallback) and the 400 `cwd_not_a_git_work_tree` refusal. Either may carry the server's human
  // `hint`; only when it is absent does _nsSetWorktreeAvailable fall back to its default copy.
  if (!r.ok) {
    if (r.status === 400 && d.code === 'cwd_not_a_git_work_tree') {
      _nsSetWorktreeAvailable(false, d.hint);
      return;
    }
    _nsProbeFailed(seq, cwd, 'HTTP ' + r.status);
    return;
  }
  var verdict = d.gitTracked !== false;
  _nsSetWorktreeAvailable(verdict, verdict ? undefined : d.hint);
  if (!verdict || !applyRec) return;
  var repoRoot = _nsNormalizeCwdForCompare(d.cwd || '');
  var mainWt = (d.worktrees || []).find(function(wt) { return wt.isMain; });
  // "is the folder you typed the primary checkout?" must be
  // asked of the SERVER's view of that folder, not of the typed string. `cwd` here is the field's
  // raw value normalized only for trailing slashes, so a `~/…` spelling could never equal the
  // server's expanded root — the exact folder then got `checked:false` and "Isolated branch & files
  // for parallel work" instead of `checked:true` and "Recommended: code agent in the primary
  // checkout". `requestedCwdResolved` is the same folder as the probe resolved it (it expands `~`
  // against the OWNING machine's HOME); a probe that predates the field falls back to the typed
  // value, which is exactly the previous comparison.
  var requested = _nsNormalizeCwdForCompare(d.requestedCwdResolved || cwd);
  var isPrimaryRepo = repoRoot && requested === repoRoot;
  if (!reason && isPrimaryRepo && mainWt && _wtTrackedDirty(mainWt) > 0) {
    reason = 'Recommended: main has tracked uncommitted files';
  }
  if (!reason && isPrimaryRepo) {
    reason = 'Recommended: code agent in the primary checkout';
  }
  _nsApplyWorktreeRecommendation(!!reason, reason);
}
