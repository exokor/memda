/* public/js/app/worktree-delete.js — the Delete Worktree submit path, split out of
 * worktrees-panel.js (frozen at its file-size ceiling). Classic script:
 * every function stays a page global (the modal's onclick calls submitDeleteWorktree),
 * and the panel globals it uses (_wtModalState, _wtRenderUnmergedGuard,
 * _wtDeleteConfirmCheck, loadWorktreesPanel) are read at call time. */

// A delete can run for minutes. The request is never aborted — Cancel,
// Esc and overlay close only hide the modal — so progress lives on the button, the Cancel label
// says what it really does, and a result that arrives after the modal closed reaches the owner
// as a toast instead of being written into a hidden dialog.
function _wtDeleteModalDetached() {
  var modal = document.getElementById('wt-delete-modal');
  return !!(modal && modal.classList.contains('hidden'));
}

function _wtDeleteCancelLabel(text) {
  var cancel = document.querySelector('#wt-delete-modal .btn-row .btn:not(#wt-delete-btn)');
  if (cancel) cancel.textContent = text;
}

function _wtDeleteStartProgress(btn) {
  var startedAt = Date.now();
  /* deadline-exempt: UI elapsed-seconds label for the Delete button, cleared in submitDeleteWorktree finally; bounds nothing */
  return setInterval(function () {
    var secs = Math.floor((Date.now() - startedAt) / 1000);
    if (btn && secs >= 3) btn.textContent = 'Deleting… ' + secs + ' s';
  }, 1000);
}

/* ONE DELETE request, shared by the
 * panel's Delete modal and the finish gate's Discard. Never throws on an HTTP status — the caller
 * reads {status, ok, body}; only a network/JSON failure rejects. */
async function _wtDeleteRequest(opts) {
  var o = opts || {};
  var token = (state && state.token) ? state.token : '';
  var url = '/api/worktrees/' + encodeURIComponent(o.name)
    + '?token=' + encodeURIComponent(token)
    + '&delete_branch=' + (o.deleteBranch ? '1' : '0') + (o.path ? '&path=' + encodeURIComponent(o.path) : '');
  if (o.cwd) url += '&cwd=' + encodeURIComponent(o.cwd);
  if (o.force) url += '&force=true';
  var r = await fetch(url, { method: 'DELETE' });
  var d = await r.json();
  return { status: r.status, ok: r.ok, body: d || {} };
}

async function submitDeleteWorktree() {
  var st = _wtModalState;
  var deleteBranch = !!(document.getElementById('wt-delete-branch') || {}).checked;
  var err = document.getElementById('wt-delete-err');
  var btn = document.getElementById('wt-delete-btn');
  // A visible unmerged-commits guard means the delete is implicitly forced.
  var unmergedBlock = document.getElementById('wt-delete-unmerged');
  var force = unmergedBlock && unmergedBlock.style.display !== 'none';
  if (btn) { btn.disabled = true; btn.textContent = 'Deleting…'; }
  _wtDeleteCancelLabel('Close — delete continues');
  var progress = _wtDeleteStartProgress(btn);
  try {
    var res = await _wtDeleteRequest({ name: st.name, path: st.path, cwd: st.cwd, deleteBranch: deleteBranch, force: force });
    var r = { status: res.status, ok: res.ok };
    var d = res.body;
    // Detached = the modal was closed while the request was in flight (Cancel, Esc, overlay).
    // Its visible surface is gone, so every outcome is reported as a toast instead.
    var detached = _wtDeleteModalDetached();
    // Pillar 4: a 409 + {blocked, unmergedCommits, commitList} renders the inline guard.
    if (r.status === 409 && d.blocked) {
      if (detached) {
        toast('Delete not done: ' + st.name + ' has unmerged commits. Open Delete again to confirm.', { type: 'error', key: 'wt-delete-detached' });
        return;
      }
      _wtRenderUnmergedGuard(d);
      if (err) err.textContent = '';
      return;
    }
    if (!r.ok || d.error) {
      var failure = new Error(d.error || (r.status === 409 ? 'Worktree is in use by an active session. Close it first.' : ('HTTP ' + r.status)));
      failure.staleRow = d.code === 'WORKTREE_NOT_FOUND' || d.code === 'WORKTREE_AMBIGUOUS'; // our copy is stale
      throw failure;
    }
    closeModal('wt-delete-modal');
    toast('Deleted worktree: ' + st.name, { type: 'success' });
    await loadWorktreesPanel();
  } catch (e) {
    if (_wtDeleteModalDetached()) { toast('Delete failed: ' + e.message, { type: 'error', key: 'wt-delete-detached' }); return; }
    // A typed missing/ambiguous refusal refreshes the stale list first; the modal, the
    // inline error and the typed confirmation stay put even when that refresh fails.
    if (e.staleRow) { try { await loadWorktreesPanel(); } catch (_) { /* expected: refresh failure preserves the original deletion refusal below */ } }
    if (err) err.textContent = e.message;
  } finally {
    clearInterval(progress);
    _wtDeleteCancelLabel('Cancel');
    if (btn) {
      btn.textContent = 'Delete';
      if (force) _wtDeleteConfirmCheck(); // Re-evaluate: the guard may be visible now.
      else btn.disabled = false;
    }
  }
}

/* ── The finish gate's Discard IS the confirmation ─────────────────────────────────────
 * The finish gate already showed the unmerged / dirty counts, so Discard deletes
 * directly — worktree AND branch, forced — and never opens the second Delete Worktree
 * modal. Progress lives on the button; a failure (or a result that arrives after the
 * modal was hidden) reaches the owner as a toast. The gate globals (_wtFinishGateState,
 * _wtResolveWorktreeForGate) live in worktrees-panel.js and are read at call time. */

var WT_FINISH_DISCARD_LABEL = 'Discard worktree & branch';
var WT_FINISH_BUTTON_IDS = ['wt-finish-keep-btn', 'wt-finish-delete-btn', 'wt-finish-pr-btn', 'wt-finish-merge-btn'];

function _wtFinishEl(id) { return document.getElementById(id); }

function _wtFinishDetached() {
  var modal = _wtFinishEl('wt-finish-modal');
  return !!(modal && modal.classList.contains('hidden'));
}

/* A result whose visible surface is gone is reported under the detached key; an attached
 * failure keeps its own key so the two can never collapse into one stack. */
function _wtFinishReportFailure(message) {
  var key = _wtFinishDetached() ? 'wt-finish-detached' : 'wt-finish-discard';
  toast('Delete failed: ' + message, { type: 'error', key: key });
}

/* The button state the delete interrupted, so a failure restores the gate exactly as it was. */
function _wtFinishSetBusy(busy) {
  var saved = {};
  for (var i = 0; i < WT_FINISH_BUTTON_IDS.length; i++) {
    var btn = _wtFinishEl(WT_FINISH_BUTTON_IDS[i]);
    if (!btn) continue;
    if (busy) saved[WT_FINISH_BUTTON_IDS[i]] = !!btn.disabled;
    btn.disabled = !!busy;
  }
  return saved;
}

async function wtFinishDiscard() {
  var st = _wtFinishGateState || {};
  var msg = st.msg || {};
  var wt = st.wt || null;
  var resolved = (wt && wt.path) ? wt : await _wtResolveWorktreeForGate(msg);
  if (!resolved) {
    // No worktree to act on: keep the pre-existing behaviour (point the owner at the panel). The
    // stable key is what makes a repeated gate a refresher instead of a stack of warnings.
    closeModal('wt-finish-modal');
    try { _wtCurrentFilter = 'needsAction'; navTo('worktrees'); } catch (_) { /* expected: nav helpers may be absent in a bare page */ }
    toast('Open Worktrees to finish this branch', { type: 'warning', key: 'wt-finish-no-worktree' });
    return;
  }
  var name = resolved.worktreeName || resolved.branch || (globalThis.CtmFsPath?.baseName((resolved.path || ''), globalThis.CtmFsPath?.flavorForPath((resolved.path || ''))) ?? (resolved.path || '')) || '';
  var btn = _wtFinishEl('wt-finish-delete-btn');
  var saved = _wtFinishSetBusy(true);
  if (btn) btn.textContent = 'Deleting…';
  var progress = _wtDeleteStartProgress(btn);
  try {
    var res = await _wtDeleteRequest({
      name: name,
      path: resolved.path,
      cwd: (_wtCache && _wtCache.repoRoot) ? _wtCache.repoRoot : '',
      deleteBranch: true,
      force: true,
    });
    var d = res.body;
    if (!res.ok || d.error) {
      _wtFinishReportFailure(d.error || (res.status === 409 ? 'Worktree is in use by an active session. Close it first.' : ('HTTP ' + res.status)));
      return;
    }
    closeModal('wt-finish-modal');
    toast('Deleted worktree: ' + name, { type: 'success' });
    await loadWorktreesPanel();
  } catch (e) {
    _wtFinishReportFailure(e.message);
  } finally {
    clearInterval(progress);
    if (btn) btn.textContent = WT_FINISH_DISCARD_LABEL;
    for (var i = 0; i < WT_FINISH_BUTTON_IDS.length; i++) {
      var id = WT_FINISH_BUTTON_IDS[i];
      var el = _wtFinishEl(id);
      if (el) el.disabled = !!saved[id];
    }
  }
}
