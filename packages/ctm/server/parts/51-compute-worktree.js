const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const completeRestore = require('./03-complete-restore');
const pdbOwner = require('./05-db-owner');
const runCtm = require('./06-run-ctm');
const markServer = require('./19-mark-server');
const waitState = require('./30-wait-state');
const phandleKill = require('./39-handle-kill');
const heartbeatToken = require('./46-heartbeat-token');
const papiCapabilities = require('./50-api-capabilities');
// The availability probe's 200
// answer renders the SAME non-git sentence the create refusal carries — one copy, in this leaf module.
const { CWD_NOT_A_GIT_WORK_TREE_HINT, expandHomeCwd } = require('../../lib/worktree-cwd');
const path = require('path');
const VALID_GIT_REF = /^[a-zA-Z0-9][a-zA-Z0-9._\/-]*$/;



// A session the owner has
// already closed (×) is CLOSING, not a user of its worktree. `closeSessionByOwner` sets
// `_closing` (39-handle-kill.js:331) and the PTY path sets `_userCloseAccepted` (:361-388); the
// session stays in `S.sessions` until its exit teardown runs `_destroySession`, so the DELETE
// handler must not read either stamp as "in use".
function _isClosingSession(s) {
  return !!(s && (s._closing === true || s._userCloseAccepted === true));
}

/** @param {{path:string}} wt @param {{includeClosing?:boolean}} [opts] includeClosing defaults to true (legacy callers: panel labels / sync gates). */
function _findActiveSessionForWorktree(wt, { includeClosing = true } = {}) {
  if (!wt || !wt.path) return null;
  const targetPath = phandleKill._safePathForCompare(wt.path);
  return [...S.sessions.values()].find(s => {
    if (!includeClosing && _isClosingSession(s)) return false;
    const sessionPath = phandleKill._safePathForCompare(s.worktree_path || s.cwd || '');
    return sessionPath && sessionPath === targetPath;
  }) || null;
}

/** Every session on the path that the owner is closing. */
function _findClosingSessionsForWorktree(wt) {
  if (!wt || !wt.path) return [];
  const targetPath = phandleKill._safePathForCompare(wt.path);
  return [...S.sessions.values()].filter(s => {
    if (!_isClosingSession(s)) return false;
    const sessionPath = phandleKill._safePathForCompare(s.worktree_path || s.cwd || '');
    return sessionPath && sessionPath === targetPath;
  });
}

// How long a DELETE waits for a closing session's process to exit before it answers with
// the typed WORKTREE_SESSION_CLOSING refusal. Mutable only so a test can bound the wait; nothing in
// production writes it.
let WORKTREE_DELETE_CLOSE_WAIT_MS = 20000;

function _setWorktreeDeleteCloseWaitMs(ms) {
  const next = Number(ms);
  WORKTREE_DELETE_CLOSE_WAIT_MS = Number.isFinite(next) && next >= 0 ? next : 20000;
  return WORKTREE_DELETE_CLOSE_WAIT_MS;
}

// Already exited — read off the session record, never waited for: `_exitCode` is stamped ONLY at
// exit (lib/session-create/response.js:854/:974, server/parts/53-restore-task.js:666,
// lib/api/session-attach.js:534/:544) and is never initialised at creation (session literals:
// lib/session-create/provider-process/parts/02-create-provider.js:444, dsh-session.js:461), so on a
// live session it is `undefined`. A session already gone from the map is gone too.
function _sessionProcessAlreadyExited(s) {
  return !s || !s.ptyProcess || s._exitCode !== undefined || s._exited === true || S.sessions.get(s.id) !== s;
}

/** Resolves true once the session's process has exited, false on timeout. Never rejects.
 *  Races the lifecycle exit promise, a `session:exited` listener for this id, and one timer; the
 *  listener and the timer are always released on settle, on every path. */
async function _waitForClosingSessionExit(s, timeoutMs = WORKTREE_DELETE_CLOSE_WAIT_MS) {
  if (_sessionProcessAlreadyExited(s)) return true;
  // Lazy require: 26-record-lifecycle pulls in a large part of the server, and this is the only
  // consumer here (keeps the module's load order unchanged).
  let lifecycleExit = null;
  try { lifecycleExit = require('./26-record-lifecycle')._waitForLifecycleExit; } catch (e) { void e; /* expected: a partially loaded server still deletes once the PTY exit event arrives */ }
  return new Promise(resolve => {
    const events = S.sessionEvents;
    let settled = false;
    let timer = null;
    const onExited = (payload) => { if (payload && payload.id === s.id) finish(true); };
    function finish(exited) {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      if (events && typeof events.removeListener === 'function') events.removeListener('session:exited', onExited);
      resolve(exited);
    }
    if (events && typeof events.on === 'function') events.on('session:exited', onExited);
    if (typeof lifecycleExit === 'function') {
      try { Promise.resolve(lifecycleExit(s)).then(() => finish(true), () => { /* expected: the exit promise only resolves; a rejection is not an exit */ }); } catch (e) { void e; /* expected: a session mid-teardown may throw on the stamp read; the timer still bounds the wait */ }
    }
    timer = setTimeout(() => finish(false), Math.max(0, Number(timeoutMs) || 0));
  });
}


// "Live branch is truth": a worktree directory name (e.g. a reusable slot like
// "coding-2") is just a label — it is NOT expected to equal the branch checked
// out in it. An agent running `git checkout -b foo` inside a worktree, then
// working on `foo`, is a normal, first-class workflow — not drift. So a
// name≠branch mismatch is never flagged as "drift" (it used to flag every
// reusable/numbered worktree, e.g. coding-2 → feat/example-change). The one
// genuinely-bad case, a detached HEAD where commits are at risk, is already
// surfaced separately via wt.state === 'detached'.
function _computeWorktreeDrift(wt) {
  return { drifted: false, expected: '' };
}

function _activeSessionQuiescenceForSync(session) {
  if (!session) return S.activeSessionQuiescence('', {});
  let liveStatus = '';
  try { liveStatus = markServer._standupLiveStatusForSession(session, Date.now()); } catch { /* expected: a session mid-teardown has no verdict; quiescence reads it as unknown */ }
  const approval = S.autoApprovalBuffers.get(session.id);
  return S.activeSessionQuiescence(S.normalizeWorktreeLiveStatus(liveStatus), {
    waitingForInput: completeRestore._isServerWaitingForInput(session.id, session),
    pendingApproval: !!(approval && (approval.reviewing || approval._workerPending)),
  });
}

function _activeSyncReadiness(wt, session, opts = {}) {
  const quiescence = _activeSessionQuiescenceForSync(session);
  return S.activeSyncWorktreePolicy(wt, quiescence, opts);
}

async function _withWorktreeSyncLock(key, fn) {
  const lockKey = String(key || 'unknown');
  if (S._worktreeSyncLocks.has(lockKey)) {
    const err = new Error('This worktree is already syncing.');
    err.statusCode = 409;
    err.code = 'WORKTREE_SYNC_LOCKED';
    throw err;
  }
  S._worktreeSyncLocks.add(lockKey);
  try {
    return await fn();
  } finally {
    S._worktreeSyncLocks.delete(lockKey);
  }
}

function _broadcastActiveWorktreeSync(session, wt, result) {
  if (!session || !wt || !result || !result.merged) return;
  const payload = {
    type: 'worktree-active-sync',
    sessionId: session.id,
    branch: wt.branch || '',
    worktreeName: wt.worktreeName || '',
    worktreePath: wt.path || '',
    beforeHead: result.beforeHead || wt.head || '',
    afterHead: result.afterHead || '',
    checkpointRef: result.checkpointRef || '',
    message: `Synced ${wt.branch || wt.worktreeName || 'worktree'} from main while its session was idle.`,
  };
  wsOutbound.recordSessionDiagnostic(session.id, 'worktree-active-sync', payload);
  try { waitState.broadcastToAll(payload); } catch {}
}

async function apiListWorktrees(req, res) {
  const params = new URL(req.url, 'http://localhost').searchParams;
  const reqCwd = params.get('cwd');
  const cwdResult = await papiCapabilities._resolveWorktreeApiCwdResult(res, reqCwd || S._projectRoot, S.WORKTREE_JSON_HEADERS, {
    fallbackToProjectRoot: !!reqCwd,
  });
  if (!cwdResult) return;
  const cwd = cwdResult.cwd;
  // TWO callers share this route and only one of them wants the listing. The worktree
  // PANEL wants it; the New Session "Use Worktree" gate wants the VERDICT only. The verdict
  // (`gitTracked` / `code` / `hint`) is a filesystem fact already resolved above — no Git process,
  // no worker — while the fan-out below is the panel's payload. A gate probe asks about a folder
  // the user just typed, and on a non-git folder the listing below describes a DIFFERENT folder
  // (the fallback project root — a deliberate divergence, which this does not change), so
  // making that probe wait on it is pure starvation: on a checkout holding many worktrees the cold
  // fan-out costs tens of seconds and the client's "the folder is not a repo" answer is already
  // known. `?verdict=1` says "I want the verdict"; ONLY the non-git branch short-circuits, so a
  // folder that IS a work tree still carries the `worktrees` its recommendation reads and
  // every other caller of this route is byte-for-byte unchanged (the 200 shape is preserved,
  // plus the route's own `worktrees: []`).
  if (params.get('verdict') === '1' && cwdResult.fallbackUsed) {
    res.writeHead(200, S.WORKTREE_JSON_HEADERS);
    res.end(JSON.stringify({
      ok: true,
      worktrees: [],
      cwd,
      gitTracked: false,
      code: 'cwd_not_a_git_work_tree',
      fallbackCwd: cwd,
      hint: CWD_NOT_A_GIT_WORK_TREE_HINT,
      cwdWarning: {
        requestedCwd: String(reqCwd || ''),
        fallbackCwd: cwd,
        reason: cwdResult.fallbackReason || 'Invalid worktree cwd',
      },
    }));
    return;
  }
  // Off-main + coalesced/cached: the worktree panel's GET used to run listRichWorktrees(cwd)
  // — a ~150 git fork/exec fan-out — directly ON THE MAIN LOOP. On cold cloud-synced .git dirs each
  // call was a multi-second freeze of EVERY session. Route it through the same read-pool offload + TTL
  // cache the inventory endpoint already uses; on a wedged/slow pool it serves the last good list
  // (or empty) rather than dragging the spawn storm back onto the loop.
  phandleKill._cachedRichWorktrees(cwd).then(worktrees => {
    // Match worktree paths to active sessions
    for (const wt of worktrees) {
      const drift = _computeWorktreeDrift(wt);
      wt.drifted = drift.drifted;
      wt.liveBranch = wt.branch || '';
      wt.expectedBranch = drift.expected;
      const matched = _findActiveSessionForWorktree(wt);
      if (matched) {
        const activeSync = _activeSyncReadiness(wt, matched, { strategy: 'merge' });
        wt.sessionId = matched.id;
        wt.sessionLabel = matched.label;
        wt.sessionStatus = activeSync.status || '';
        wt.activeSyncEligible = !!activeSync.ok;
        wt.activeSyncBlockReason = activeSync.ok ? '' : activeSync.reason;
        wt.safeCleanup = false;
        wt.recommendedAction = activeSync.ok
          ? {
              kind: 'sync_active_idle',
              label: 'Sync while idle',
              tone: 'warning',
              reason: activeSync.reason,
            }
          : {
              kind: 'open_session',
              label: 'Open session',
              tone: 'info',
              reason: `Active session is using this worktree: ${matched.label}`,
            };
      }
    }
    const mainRemote = worktrees.find(w => w.isMain)?.mainRemote || {
      branch: 'main', remote: null, ahead: 0, behind: 0, state: 'unknown',
      summary: 'No upstream configured for main',
    };
    // Counts for nav-pill badge + filter chips
    const counts = {
      total: worktrees.length,
      ghost: worktrees.filter(w => w.state === 'ghost').length,
      ahead: worktrees.filter(w => w.state === 'ahead').length,
      behind: worktrees.filter(w => w.state === 'behind').length,
      diverged: worktrees.filter(w => w.state === 'diverged').length,
      dirty: worktrees.filter(w => w.state === 'dirty').length,
      clean: worktrees.filter(w => w.state === 'clean').length,
      detached: worktrees.filter(w => w.state === 'detached').length,
      drifted: worktrees.filter(w => w.drifted).length,
      active: worktrees.filter(w => !!w.sessionId).length,
      readyToFinish: worktrees.filter(w => w.recommendedAction?.kind === 'finish_work').length,
      safeCleanup: worktrees.filter(w => w.safeCleanup).length,
      nonCanonical: worktrees.filter(w => !w.isMain && !w.isCanonical && w.state !== 'ghost').length,
      mainIssue: mainRemote.state && !['synced', 'unknown'].includes(mainRemote.state) ? 1 : 0,
      needsAction: worktrees.filter(w =>
        !!w.sessionId || ['ghost','ahead','behind','diverged','dirty','detached'].includes(w.state)
      ).length + (mainRemote.state && !['synced', 'unknown'].includes(mainRemote.state) ? 1 : 0),
    };
    res.writeHead(200, S.WORKTREE_JSON_HEADERS);
    const payload = { worktrees, cwd, counts, mainRemote };
    // The folder the client ASKED about, as THIS server resolved
    // it. The READ path expands a leading `~` against the owning machine's HOME and realpaths the
    // result (lib/worktree-cwd.js expandHomeCwd + resolveWorktreeRepoRoot), so this is the ONE value
    // the client can compare with `cwd` (the repository root) to answer "is the folder you typed the
    // primary checkout itself?" — the typed field may be `~/…`-spelled, and no client knows the owning
    // machine's HOME (it may be a box). Absent on the read-only fallback, where the requested folder
    // is not the repository the payload describes (`cwdWarning.requestedCwd` carries the raw input there).
    if (!cwdResult.fallbackUsed) payload.requestedCwdResolved = cwdResult.requestedCwd || cwd;
    // Whether the *requested* cwd is itself a usable Git work tree. A fallback to
    // the project root only happens when the requested cwd couldn't be resolved as
    // one (not a repo, missing, etc.), so a clean primary resolution == git-tracked.
    // The client uses this to gate the "Use Worktree" option (no repo → no worktree).
    payload.gitTracked = !cwdResult.fallbackUsed;
    if (cwdResult.fallbackUsed) {
      payload.cwdWarning = {
        requestedCwd: String(reqCwd || ''),
        fallbackCwd: cwd,
        reason: cwdResult.fallbackReason || 'Invalid worktree cwd',
      };
      // The non-git answer is TYPED. The status stays 200 — "not a repo" is a
      // fact about the folder, and this route already answered it with gitTracked:false; what was
      // missing is the machine-readable class and the sentence a client renders. The route
      // DELIBERATELY falls back to the server's project root (read-only hints still resolve),
      // while the create route does not (apiCreateWorktree:562-564) — the divergence is kept.
      payload.code = 'cwd_not_a_git_work_tree';
      payload.fallbackCwd = cwd;
      payload.hint = CWD_NOT_A_GIT_WORK_TREE_HINT;
    }
    res.end(JSON.stringify(payload));
  }).catch(e => {
    res.writeHead(500, S.WORKTREE_JSON_HEADERS);
    res.end(JSON.stringify({ error: e.message }));
  });
}

// Collect every ref/worktree-path linked to a CTM session — DB history
// (startup_tasks, agent_sessions) plus the live in-memory sessions. Live sessions
// are added both as a linked record (so a label is available) and to the live sets
// (so classifyInventory marks them not-orphan + hasLiveSession).
function _gatherLinkedRefs() {
  let linked = { branches: [], worktreePaths: [] };
  try {
    const fromDb = S.dbModule.listSessionLinkedRefs();
    linked = {
      branches: [...(fromDb.branches || [])],
      worktreePaths: [...(fromDb.worktreePaths || [])],
    };
  } catch (e) {
    console.warn('[worktree-inventory] listSessionLinkedRefs failed:', e.message);
  }
  const liveBranches = new Set();
  const liveWorktreePaths = new Set();
  for (const s of S.sessions.values()) {
    const branch = s.branch || '';
    const wp = s.worktree_path || '';
    if (branch) {
      liveBranches.add(branch);
      linked.branches.push({ ref: branch, source: 'live_session', sessionId: s.id, label: s.label || '', status: 'running' });
    }
    if (wp) {
      liveWorktreePaths.add(wp);
      linked.worktreePaths.push({ path: wp, source: 'live_session', sessionId: s.id, label: s.label || '', status: 'running' });
    }
  }
  return { linked, liveBranches, liveWorktreePaths };
}
function _invalidateInventoryCache() { S._inventoryCache = { at: 0, root: '', value: null }; }

async function _computeWorktreeInventory(root, opts = {}) {
  const force = !!opts.force;
  const now = Date.now();
  if (!force && S._inventoryCache.value && S._inventoryCache.root === root
      && (now - S._inventoryCache.at) < S._INVENTORY_TTL_MS) {
    return S._inventoryCache.value;
  }
  const [richWorktrees, facts] = await Promise.all([
    phandleKill._cachedRichWorktrees(root, { force }),
    runCtm._runWorktreeWorkerOp('gatherGitFacts', { cwd: root, mainBranch: 'main' }, { timeoutMs: 30_000 }),
  ]);
  // Decorate worktrees with session + drift info (same shape as apiListWorktrees).
  const decorated = richWorktrees.map(wt => {
    const out = { ...wt };
    const drift = _computeWorktreeDrift(out);
    out.drifted = drift.drifted;
    out.liveBranch = out.branch || '';
    out.expectedBranch = drift.expected;
    const matched = _findActiveSessionForWorktree(out);
    if (matched) { out.sessionId = matched.id; out.sessionLabel = matched.label; }
    return out;
  });
  const { linked, liveBranches, liveWorktreePaths } = _gatherLinkedRefs();
  const classified = S.branchInventory.classifyInventory({
    branches: facts.branches,
    worktrees: decorated,
    mergedSet: facts.mergedSet,
    linked,
    liveBranches,
    liveWorktreePaths,
    now,
  });
  const value = {
    worktrees: classified.worktrees,
    branches: classified.branches,
    counts: classified.counts,
    mainBranch: 'main',
  };
  S._inventoryCache = { at: Date.now(), root, value };
  return value;
}

async function apiWorktreeInventory(req, res) {
  const reqCwd = new URL(req.url, 'http://localhost').searchParams.get('cwd');
  const cwdResult = await papiCapabilities._resolveWorktreeApiCwdResult(res, reqCwd || S._projectRoot, S.WORKTREE_JSON_HEADERS, {
    fallbackToProjectRoot: !!reqCwd,
  });
  if (!cwdResult) return;
  const cwd = cwdResult.cwd;
  _computeWorktreeInventory(cwd).then(inventory => {
    res.writeHead(200, S.WORKTREE_JSON_HEADERS);
    res.end(JSON.stringify({ ...inventory, cwd }));
  }).catch(e => {
    res.writeHead(e.statusCode || 500, S.WORKTREE_JSON_HEADERS);
    res.end(JSON.stringify({ error: e.message }));
  });
}

// Delete bare local branches (no worktree). Guards: never main/master, never a
// branch that still has a worktree (remove the worktree first), never a branch a
// live session is on. Unmerged branches require force=true (UI typed-confirm).
function apiDeleteBranches(req, res) {
  papiCapabilities._worktreeReadJsonBody(req, res, async (payload) => {
    const cwd = await papiCapabilities._resolveWorktreeApiCwd(res, payload.cwd || S._projectRoot, S.WORKTREE_JSON_HEADERS);
    if (!cwd) return;
    const branches = Array.isArray(payload.branches) ? payload.branches : [];
    const force = payload.force === true;
    if (branches.length === 0) {
      res.writeHead(400, S.WORKTREE_JSON_HEADERS);
      return res.end(JSON.stringify({ error: 'branches[] required' }));
    }
    (async () => {
      const listed = await runCtm._runWorktreeWorkerOp('listWorktrees', { cwd });
      const worktrees = listed?.worktrees || [];
      const wtBranches = new Set(worktrees.map(w => w.branch).filter(Boolean));
      const liveBranches = new Set([...S.sessions.values()].map(s => s.branch).filter(Boolean));
      const deleted = [];
      const failed = [];
      for (const raw of branches) {
        const branch = S.branchInventory.normalizeBranch(raw);
        if (!branch || branch === 'main' || branch === 'master') {
          failed.push({ branch, reason: 'protected_branch' }); continue;
        }
        if (!VALID_GIT_REF.test(branch)) {
          failed.push({ branch, reason: 'invalid_ref' }); continue;
        }
        if (wtBranches.has(branch)) {
          failed.push({ branch, reason: 'has_worktree' }); continue;
        }
        if (liveBranches.has(branch)) {
          failed.push({ branch, reason: 'live_session' }); continue;
        }
        try {
          await runCtm._runWorktreeWorkerOp('deleteBranch', { cwd, branch, force });
          deleted.push(branch);
        } catch (e) {
          failed.push({ branch, reason: 'git_error', message: e.message });
        }
      }
      phandleKill._invalidateWorktreeCaches(cwd);
      res.writeHead(200, S.WORKTREE_JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, deleted, failed }));
    })().catch(e => {
      res.writeHead(e.statusCode || 500, S.WORKTREE_JSON_HEADERS);
      res.end(JSON.stringify({ error: e.message }));
    });
  });
}

// Bulk cleanup of orphaned items. scope:'safe' auto-selects merged + orphaned +
// (worktrees) clean items computed server-side; scope:'selected' takes an explicit
// items list of {type:'worktree'|'branch', name}. Worktrees go through removeWorktree
// (deletes branch too); bare branches through deleteBranch. Reuses the same guards.
function apiCleanupWorktrees(req, res) {
  papiCapabilities._worktreeReadJsonBody(req, res, async (payload) => {
    const cwd = await papiCapabilities._resolveWorktreeApiCwd(res, payload.cwd || S._projectRoot, S.WORKTREE_JSON_HEADERS);
    if (!cwd) return;
    const scope = payload.scope === 'selected' ? 'selected' : 'safe';
    const force = payload.force === true;
    (async () => {
      const inventory = await _computeWorktreeInventory(cwd, { force: true });
      let wtTargets = [];
      let branchTargets = [];
      if (scope === 'safe') {
        wtTargets = inventory.worktrees.filter(w => w.safeToClean);
        branchTargets = inventory.branches.filter(b => b.safeToClean);
      } else {
        const wantWt = new Set();
        const wantBranch = new Set();
        for (const it of (Array.isArray(payload.items) ? payload.items : [])) {
          if (it && it.type === 'worktree' && it.name) wantWt.add(String(it.name));
          else if (it && it.type === 'branch' && it.name) wantBranch.add(S.branchInventory.normalizeBranch(it.name));
        }
        wtTargets = inventory.worktrees.filter(w => wantWt.has(w.worktreeName) || wantWt.has(w.path));
        branchTargets = inventory.branches.filter(b => wantBranch.has(b.ref) && !b.hasWorktree);
      }
      const removed = [];
      const failed = [];
      const liveBranches = new Set([...S.sessions.values()].map(s => s.branch).filter(Boolean));
      // Worktrees first (also deletes their branch), then bare branches.
      for (const wt of wtTargets) {
        if (wt.isMain || wt.hasLiveSession) { failed.push({ type: 'worktree', name: wt.worktreeName, reason: 'in_use_or_main' }); continue; }
        try {
          await runCtm._runWorktreeWorkerOp('removeWorktree', {
            cwd,
            worktreePath: wt.path,
            deleteBranch: true,
          }, { timeoutMs: 120_000 });
          removed.push({ type: 'worktree', name: wt.worktreeName, branch: wt.branch || '' });
        } catch (e) {
          failed.push({ type: 'worktree', name: wt.worktreeName, reason: 'git_error', message: e.message });
        }
      }
      for (const b of branchTargets) {
        if (b.isMain || liveBranches.has(b.ref)) { failed.push({ type: 'branch', name: b.ref, reason: 'protected_or_live' }); continue; }
        try {
          await runCtm._runWorktreeWorkerOp('deleteBranch', { cwd, branch: b.ref, force: force || b.merged });
          removed.push({ type: 'branch', name: b.ref });
        } catch (e) {
          failed.push({ type: 'branch', name: b.ref, reason: 'git_error', message: e.message });
        }
      }
      phandleKill._invalidateWorktreeCaches(cwd);
      res.writeHead(200, S.WORKTREE_JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, removed, failed }));
    })().catch(e => {
      res.writeHead(e.statusCode || 500, S.WORKTREE_JSON_HEADERS);
      res.end(JSON.stringify({ error: e.message }));
    });
  });
}

// Adopt an agent-created (drifted) branch into a session: rebind the session's
// recorded branch + worktree_path to the branch the agent is actually on. If the
// branch has no worktree yet, attach one (createWorktree reuses existing branches).
async function _applyWorktreeAdoption(session, adoption, dependencies = {}) {
  const { sessionId, branch, worktreePath } = adoption;
  const persist = typeof dependencies.persist === 'function' ? dependencies.persist : async () => {};
  const report = typeof dependencies.report === 'function' ? dependencies.report : () => {};
  const invalidate = typeof dependencies.invalidate === 'function' ? dependencies.invalidate : () => {};
  const broadcast = typeof dependencies.broadcast === 'function' ? dependencies.broadcast : () => {};
  let persisted = true;
  try {
    await persist();
  } catch (error) {
    persisted = false;
    try { report('worktree-adopt:persist', error, { sessionId }); } catch {}
  }
  session.branch = branch;
  session.worktree_path = worktreePath;
  invalidate();
  try { broadcast(); }
  catch (error) { try { report('broadcast:session-list', error, { sessionId }); } catch {} }
  return { persisted };
}

function apiAdoptBranch(req, res) {
  papiCapabilities._worktreeReadJsonBody(req, res, async (payload) => {
    const cwd = await papiCapabilities._resolveWorktreeApiCwd(res, payload.cwd || S._projectRoot, S.WORKTREE_JSON_HEADERS);
    if (!cwd) return;
    const sessionId = String(payload.sessionId || '');
    const branch = S.branchInventory.normalizeBranch(payload.branch || '');
    const session = S.sessions.get(sessionId);
    if (!session) {
      res.writeHead(404, S.WORKTREE_JSON_HEADERS);
      return res.end(JSON.stringify({ error: 'Session not found' }));
    }
    if (!branch || !VALID_GIT_REF.test(branch) || branch === 'main' || branch === 'master') {
      res.writeHead(400, S.WORKTREE_JSON_HEADERS);
      return res.end(JSON.stringify({ error: 'Invalid or non-adoptable branch' }));
    }
    (async () => {
      const worktrees = await phandleKill._cachedRichWorktrees(cwd, { force: true });
      let wt = worktrees.find(w => w.branch === branch && !w.isMain);
      let created = false;
      if (!wt) {
        // Bare branch the agent created — attach a tracked worktree to it.
        const result = await runCtm._runWorktreeWorkerOp('createWorktree', {
          cwd,
          name: branch,
        }, { timeoutMs: 180_000 });
        created = true;
        wt = { path: result.path, branch: result.branch || branch, worktreeName: path.basename(result.path) };
      }
      const worktreePath = wt.path;
      const adoption = await _applyWorktreeAdoption(session, {
        sessionId,
        branch,
        worktreePath,
      }, {
        persist: () => pdbOwner._detachOwnerMutation(
          'adopt-worktree-branch',
          () => S.dbModule.updateStartupTaskBranch(sessionId, branch, worktreePath),
        ),
        report: S.errorSink.report,
        invalidate: () => {
          S._sessionWorkspaceBindingCache.delete(sessionId);
          phandleKill._invalidateWorktreeCaches(cwd);
        },
        broadcast: () => heartbeatToken.broadcastSessionList(true, { reason: 'worktree-branch-adopt' }),
      });
      res.writeHead(200, S.WORKTREE_JSON_HEADERS);
      res.end(JSON.stringify({
        ok: true,
        persisted: adoption.persisted,
        sessionId,
        branch,
        worktreePath,
        created,
      }));
    })().catch(e => {
      res.writeHead(e.statusCode || 500, S.WORKTREE_JSON_HEADERS);
      res.end(JSON.stringify({ error: e.message }));
    });
  });
}

// A dispatch refused before a job exists never reaches _recordWorktreeCreateJobProgress,
// so it logs its own one-liner with the same [worktree-job] prefix: a red browser artifact
// can then tell "CTM refused the dispatch" apart from "the job started and never advanced".
function _logWorktreeCreateJobRejected(code, message) {
  console.warn(`[worktree-job] rejected code=${code} error=${JSON.stringify(String(message || ''))}`);
}

function apiCreateWorktree(req, res) {
  // Note the intent at the TOP of the local handler -- `machineRoutedCreateWorktree`
  // (lib/api/worktrees.js) proxies a request naming a remote box BEFORE this function runs, so a
  // forwarded create is noted by the box that executes it and never by the hub that relayed it.
  S.noteCreateIntent('POST /api/worktrees/create', req);
  papiCapabilities._worktreeReadJsonBody(req, res, async (payload) => {
    const reqUrl = new URL(req.url, 'http://localhost');
    const { name, base_branch, cwd: reqCwd, namespace, agentType } = payload;
    if (!name || !/^[a-zA-Z0-9_-]+$/.test(name)) {
      _logWorktreeCreateJobRejected('invalid_name', 'Invalid worktree name. Use alphanumeric, hyphens, underscores only.');
      res.writeHead(400, S.WORKTREE_JSON_HEADERS);
      return res.end(JSON.stringify({ error: 'Invalid worktree name. Use alphanumeric, hyphens, underscores only.' }));
    }
    if (base_branch && !VALID_GIT_REF.test(base_branch)) {
      _logWorktreeCreateJobRejected('invalid_base_branch', 'Invalid base branch name');
      res.writeHead(400, S.WORKTREE_JSON_HEADERS);
      return res.end(JSON.stringify({ error: 'Invalid base branch name' }));
    }
    // Deliberately NO `fallbackToProjectRoot` here (apiListWorktrees:160-162/:324 have one): a
    // CREATE must not silently re-root onto the server's project — the caller gets the refusal code.
    //
    // A leading `~` is expanded
    // against the OWNING machine's HOME before validation, with the same rule the probe and the session
    // launch cwd already use (lib/worktree-cwd.js expandHomeCwd, lib/session-create/prepared.js:253).
    // The client posts the field verbatim, so a hand-typed `~/repo` arrived here as a literal tilde and
    // was refused `cwd_not_absolute` — a dead end once the probe above accepts the same folder. The
    // ghost-worktree concern was a directory literally named `~`; expansion removes that literal.
    // Owning side: a forwarded create is proxied body-verbatim to the box (lib/remote-machine-proxy.js),
    // which runs THIS handler with ITS OWN serverConfig.HOME — never the hub's. `resolveWorktreeRepoRoot`'s
    // literal-tilde refusal stays as the backstop for any caller that does not expand.
    const cwd = await papiCapabilities._resolveWorktreeApiCwd(res, expandHomeCwd(reqCwd, S.serverConfig.HOME), S.WORKTREE_JSON_HEADERS);
    if (!cwd) return;
    const worktreeNamespace = papiCapabilities._normalizeWorktreeNamespace(namespace || agentType);
    const asyncMode = payload.async === true || reqUrl.searchParams.get('async') === '1';
    if (asyncMode) {
      const rawRequestId = payload.request_id || payload.requestId || '';
      const requestId = S.normalizeWorktreeCreateRequestId(rawRequestId);
      if (rawRequestId && !requestId) {
        _logWorktreeCreateJobRejected('invalid_request_id', 'Invalid worktree create request id.');
        res.writeHead(400, S.WORKTREE_JSON_HEADERS);
        return res.end(JSON.stringify({ error: 'Invalid worktree create request id.' }));
      }
      const createParams = {
        cwd,
        name,
        baseBranch: base_branch,
        namespace: worktreeNamespace,
        requestId,
      };
      let job;
      try {
        job = S.findReusableWorktreeCreateJob(S._worktreeCreateJobs, createParams)
          || papiCapabilities._startWorktreeCreateJob(createParams);
      } catch (e) {
        _logWorktreeCreateJobRejected(e.code || 'WORKTREE_CREATE_FAILED', e.message);
        res.writeHead(e.statusCode || 500, S.WORKTREE_JSON_HEADERS);
        return res.end(JSON.stringify({ error: e.message, code: e.code || 'WORKTREE_CREATE_FAILED' }));
      }
      res.writeHead(202, S.WORKTREE_JSON_HEADERS);
      return res.end(JSON.stringify(S._publicWorktreeCreateJob(job)));
    }

    runCtm._runWorktreeWorkerOp('createWorktree', {
      cwd,
      name,
      baseBranch: base_branch,
      options: { namespace: worktreeNamespace },
    }, { timeoutMs: 180_000 }).then(result => {
      phandleKill._invalidateWorktreeCaches(cwd);
      res.writeHead(200, S.WORKTREE_JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, ...result }));
    }).catch(e => {
      const statusCode = e.statusCode || (e.code === 'WORKTREE_CREATE_TIMEOUT' ? 504 : 500);
      const responsePayload = papiCapabilities._worktreeErrorPayload(e, name);
      console.warn('[worktree:create] failed', {
        cwd,
        name,
        baseBranch: base_branch || 'HEAD',
        namespace: worktreeNamespace,
        code: responsePayload.code,
        stage: responsePayload.stage,
        timeoutMs: responsePayload.timeoutMs,
        cleanup: responsePayload.cleanup,
        error: e.message,
      });
      try {
        S.telemetry.track('worktree_create_failed', {
          code: responsePayload.code,
          stage: responsePayload.stage,
          timeout_ms: responsePayload.timeoutMs || 0,
          namespace: worktreeNamespace,
        });
      } catch {}
      res.writeHead(statusCode, S.WORKTREE_JSON_HEADERS);
      res.end(JSON.stringify(responsePayload));
    });
  });
}

async function apiRemoveWorktree(req, res) {
  const reqUrl = new URL(req.url, 'http://localhost');
  let name = '';
  try {
    name = decodeURIComponent(reqUrl.pathname.replace('/api/worktrees/', ''));
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Invalid worktree name' }));
  }
  // `?cwd=` is the ONLY thing that names the caller's repository, and a blank
  // one names none. `namesRepository` is that fact -- see the refusal below for what the old
  // `|| S._projectRoot` fallback did to a request that named neither a repository nor a path.
  const cwdQuery = reqUrl.searchParams.get('cwd');
  const namesRepository = Boolean(cwdQuery && cwdQuery.trim());
  const reqCwd = cwdQuery || S._projectRoot;
  const hasPathQuery = reqUrl.searchParams.has('path');
  const reqPath = reqUrl.searchParams.get('path') || '';
  const deleteBranchRaw = String(reqUrl.searchParams.get('delete_branch') || 'true').toLowerCase();
  const deleteBranch = !['false', '0', 'no'].includes(deleteBranchRaw);
  const force = reqUrl.searchParams.get('force') === 'true';

  if (!name || !/^[a-zA-Z0-9_-]+$/.test(name)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Invalid worktree name' }));
  }
  // A request naming NEITHER a repository nor a path used to be answered by
  // running the inventory in the SERVER's own project root (`reqCwd` above fell back to
  // `S._projectRoot`), so a delete aimed at one of the caller's worktrees came back
  // `WORKTREE_NOT_FOUND` -- the request was silently re-rooted onto a repository the caller never
  // mentioned, and the refusal named a worktree list the caller never asked about. Refuse instead,
  // with the one fact that fixes the call. The create route refuses a project-root fallback for the
  // same reason (apiCreateWorktree, "Deliberately NO fallbackToProjectRoot here").
  //
  // A request that names EITHER is answered exactly as before. `cwd` resolves through
  // resolveWorktreeRepoRoot (the caller's repository, never the server's). A `path` stays authoritative
  // inside that inventory: lib/worktree-removal-target.js resolves it only against a row of the
  // inventory its caller supplies, and this handler supplies `git worktree list` in `cwd` — so the
  // path-only form keeps its contract, and a path that is not a row of that repository is refused 404
  // rather than deleted. (Deriving the repository FROM a path is possible — lib/worktree-cwd.js
  // resolveWorktreeRepoRoot does it — but that is a change to the path-only contract, not to this one.)
  if (!namesRepository && !hasPathQuery) {
    res.writeHead(400, S.WORKTREE_JSON_HEADERS);
    return res.end(JSON.stringify({
      error: "Missing ?cwd=. Pass the repository's absolute path (the panel sends ?cwd=<repo>); without"
        + ' it this route would read the worktree inventory from the CTM install directory, which does'
        + ' not hold your worktrees.',
      code: 'WORKTREE_CWD_REQUIRED',
      cwd: '',
    }));
  }
  const cwd = await papiCapabilities._resolveWorktreeApiCwd(res, reqCwd, S.WORKTREE_JSON_HEADERS);
  if (!cwd) return;

  // One fresh inventory read decides which REGISTERED worktree
  // this request names - the old guess `<cwd>/.claude/worktrees/<name>` served a
  // directory that was never registered (git: "not a working tree", HTTP 500), and
  // its name/branch first-match could pick an unrelated same-name row. A supplied
  // `path` is authoritative (present-but-empty is a 400, never a silent fall back);
  // an ABSENT `path` keeps the legacy unique-name lookup; and a failed or malformed
  // inventory/unmerged worker response blocks the delete instead of falling through.
  function refuse(statusCode, code, message) { // typed refusal, raised by this handler
    return Object.assign(new Error(message), { statusCode, code });
  }
  return (async () => {
    if (hasPathQuery && !reqPath) {
      throw refuse(400, 'WORKTREE_INVALID_PATH', "The path query parameter is present but empty; pass the worktree's absolute path, or omit it to use the legacy name lookup.");
    }
    // The inventory read and the unmerged check are ONE op,
    // classified interactive in the worker, so a human click waits for at most the in-flight part of
    // a background op instead of the 55 s inventory plus the review registry's backlog. The op
    // resolves the target with the same pure selector this handler used to call, and tags which step
    // threw; the resolver's own typed refusals carry no step and pass through untouched.
    let prepared;
    try {
      prepared = await runCtm._runWorktreeWorkerOp('prepareWorktreeRemoval', {
        cwd, name, worktreePath: reqPath, checkUnmerged: !force,
      });
    } catch (e) {
      if (e.step === 'inventory') {
        throw refuse(502, 'WORKTREE_INVENTORY_FAILED', `Could not read the worktree inventory: ${e.message}`);
      }
      if (e.step === 'unmerged') {
        throw refuse(502, 'WORKTREE_UNMERGED_CHECK_FAILED', `Could not check ${e.branch} for unmerged commits: ${e.message}`);
      }
      throw e;
    }
    const target = prepared && prepared.target;
    if (!target || typeof target.path !== 'string' || !target.path) {
      // Same code and wording the resolver uses for an inventory it cannot read: an op response with
      // no target is never permission to guess a path.
      throw refuse(500, 'WORKTREE_INVENTORY_INVALID', 'The worktree inventory is unavailable; refusing to delete.');
    }
    // Any active session on the resolved registered path (Memda worktrees live
    // under .memda/worktrees) blocks the delete — EXCEPT one the owner is already closing:
    // the finish gate is sent while the PTY is still exiting, so the session that was just closed
    // must not refuse the delete of its own worktree. A closing session's process is waited
    // for (bounded, on its real exit event); a wait that times out is an honest typed refusal.
    const inUse = _findActiveSessionForWorktree(target, { includeClosing: false });
    if (inUse) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: `Worktree in use by session: ${inUse.label}`, code: 'WORKTREE_IN_USE', sessionId: inUse.id }));
    }
    for (const closing of _findClosingSessionsForWorktree(target)) {
      if (await _waitForClosingSessionExit(closing)) continue;
      res.writeHead(409, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        error: `Session ${closing.label} is still shutting down; try Delete again in a few seconds.`,
        code: 'WORKTREE_SESSION_CLOSING',
        sessionId: closing.id,
      }));
    }
    // Block unmerged branches unless ?force=true, so the UI can render its
    // "type the branch name to confirm" guard; a list that cannot be read blocks too. The op already
    // fetched it (checkUnmerged: !force), and answered `commits: null` when ?force=true skipped it.
    if (!force && target.branch) {
      const commits = prepared.commits;
      if (!Array.isArray(commits)) throw refuse(502, 'WORKTREE_UNMERGED_CHECK_FAILED', `Unmerged commit list for ${target.branch} is unavailable.`);
      if (commits.length > 0) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          blocked: true,
          branch: target.branch,
          unmergedCommits: commits.length,
          commitList: commits,
          message: `Branch \`${target.branch}\` has ${commits.length} commit(s) not on main. Merge first, or pass force=true to delete anyway.`,
        }));
      }
    }
    const result = await runCtm._runWorktreeWorkerOp('removeWorktree', { cwd, worktreePath: target.path, deleteBranch }, { timeoutMs: 120_000 });
    phandleKill._invalidateWorktreeCaches(cwd);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, ...result }));
  })().catch(e => {
    // A missing/ambiguous row means the panel's inventory copy is stale.
    if (e.code === 'WORKTREE_NOT_FOUND' || e.code === 'WORKTREE_AMBIGUOUS') phandleKill._invalidateWorktreeCaches(cwd);
    res.writeHead(e.statusCode || 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message, code: e.code || 'WORKTREE_REMOVE_FAILED' }));
  });
}

// --- Sync, prune, create-pr ---

function apiSyncWorktree(req, res) {
  let body = '';
  req.on('data', chunk => { body += chunk; if (body.length > 1e6) req.destroy(); });
  req.on('end', async () => {
    try {
      const data = body ? JSON.parse(body) : {};
      const { name, strategy, cwd: reqCwd } = data;
      if (!name || !VALID_GIT_REF.test(name)) {
        res.writeHead(400, S.WORKTREE_JSON_HEADERS);
        return res.end(JSON.stringify({ error: 'Invalid branch name' }));
      }
      if (strategy && !['merge', 'rebase'].includes(strategy)) {
        res.writeHead(400, S.WORKTREE_JSON_HEADERS);
        return res.end(JSON.stringify({ error: 'Invalid sync strategy. Use: merge or rebase' }));
      }
      const cwd = await papiCapabilities._resolveWorktreeApiCwd(res, reqCwd, S.WORKTREE_JSON_HEADERS);
      if (!cwd) return;
      (async () => {
        const selectedStrategy = strategy || 'merge';
        const allowActive = !!(data.allow_active || data.allowActive);
        const expectedSessionId = String(data.expected_session_id || data.expectedSessionId || '');
        const expectedHead = String(data.expected_head || data.expectedHead || '');
        const lockKey = `${phandleKill._safePathForCompare(cwd)}:${name}`;
        return _withWorktreeSyncLock(lockKey, async () => {
          const target = await runCtm._runWorktreeWorkerOp('resolveSyncTarget', { cwd, branch: name });
          const wt = target?.worktree || null;
          if (!wt) {
            const err = new Error(`Worktree not found for branch: ${name}`);
            err.statusCode = 404;
            err.code = 'WORKTREE_NOT_FOUND';
            throw err;
          }
          const activeSession = _findActiveSessionForWorktree(wt);
          if (!activeSession) {
            const result = await runCtm._runWorktreeWorkerOp('syncWorktree', {
              cwd,
              branch: name,
              strategy: selectedStrategy,
              options: { expectedHead: wt.head || '', worktreeSnapshot: wt, repoRoot: target.repoRoot || cwd },
            }, { timeoutMs: 120_000 });
            phandleKill._invalidateWorktreeCaches(cwd);
            return result;
          }

          const rejectActive = (statusCode, message, extra = {}) => {
            const err = new Error(message);
            err.statusCode = statusCode;
            err.code = extra.code || 'ACTIVE_SESSION';
            err.payload = {
              error: message,
              message,
              code: err.code,
              sessionId: activeSession.id,
              sessionLabel: activeSession.label || '',
              ...extra,
            };
            throw err;
          };

          if (!allowActive) {
            return rejectActive(409, 'Close the active session before syncing from main.', { code: 'ACTIVE_SESSION' });
          }
          if (!expectedSessionId) {
            return rejectActive(400, 'Active-session sync requires expected_session_id.', { code: 'EXPECTED_SESSION_REQUIRED' });
          }
          if (expectedSessionId !== activeSession.id) {
            return rejectActive(409, 'Active session changed before sync could start.', {
              code: 'ACTIVE_SESSION_CHANGED',
              expectedSessionId,
              actualSessionId: activeSession.id,
            });
          }
          if (!expectedHead) {
            return rejectActive(400, 'Active-session sync requires expected_head.', { code: 'EXPECTED_HEAD_REQUIRED' });
          }
          if (wt.head && expectedHead !== wt.head) {
            return rejectActive(409, 'Worktree HEAD changed before sync could start.', {
              code: 'WORKTREE_HEAD_CHANGED',
              expectedHead,
              actualHead: wt.head,
            });
          }

          const activeSync = _activeSyncReadiness(wt, activeSession, { strategy: selectedStrategy });
          if (!activeSync.ok) {
            return rejectActive(409, activeSync.reason, {
              code: 'ACTIVE_SESSION_NOT_IDLE',
              sessionStatus: activeSync.status || 'unknown',
            });
          }

          const currentSession = _findActiveSessionForWorktree(wt);
          if (!currentSession || currentSession.id !== expectedSessionId) {
            return rejectActive(409, 'Active session changed before sync could start.', {
              code: 'ACTIVE_SESSION_CHANGED',
              expectedSessionId,
              actualSessionId: currentSession?.id || '',
            });
          }
          const result = await runCtm._runWorktreeWorkerOp('syncWorktree', {
            cwd,
            branch: name,
            strategy: 'merge',
            options: { createCheckpoint: true, expectedHead, worktreeSnapshot: wt, repoRoot: target.repoRoot || cwd },
          }, { timeoutMs: 120_000 });
          phandleKill._invalidateWorktreeCaches(cwd);
          _broadcastActiveWorktreeSync(activeSession, wt, result);
          return {
            ...result,
            activeSession: {
              id: activeSession.id,
              label: activeSession.label || '',
              status: activeSync.status || 'idle',
            },
          };
        });
      })().then(result => {
        if (result.stale) {
          res.writeHead(409, S.WORKTREE_JSON_HEADERS);
          return res.end(JSON.stringify(result));
        }
        if (result.conflicts) {
          res.writeHead(409, S.WORKTREE_JSON_HEADERS);
          return res.end(JSON.stringify(result));
        }
        if (result.blocked) {
          res.writeHead(409, S.WORKTREE_JSON_HEADERS);
          return res.end(JSON.stringify(result));
        }
        res.writeHead(result.merged ? 200 : 500, S.WORKTREE_JSON_HEADERS);
        res.end(JSON.stringify(result));
      }).catch(e => {
        res.writeHead(e.statusCode || 500, S.WORKTREE_JSON_HEADERS);
        res.end(JSON.stringify(e.payload || { error: e.message, code: e.code || undefined }));
      });
    } catch (e) {
      res.writeHead(400, S.WORKTREE_JSON_HEADERS);
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    }
  });
}

function apiSyncAllWorktrees(req, res) {
  let body = '';
  req.on('data', chunk => { body += chunk; if (body.length > 1e6) req.destroy(); });
  req.on('end', async () => {
    try {
      const data = body ? JSON.parse(body) : {};
      const { strategy, cwd: reqCwd } = data;
      if (strategy && !['merge', 'rebase'].includes(strategy)) {
        res.writeHead(400, S.WORKTREE_JSON_HEADERS);
        return res.end(JSON.stringify({ error: 'Invalid sync strategy. Use: merge or rebase' }));
      }
      const cwd = await papiCapabilities._resolveWorktreeApiCwd(res, reqCwd, S.WORKTREE_JSON_HEADERS);
      if (!cwd) return;
      (async () => {
        const selectedStrategy = strategy || 'merge';
        const inventory = await runCtm._runWorktreeWorkerOp('listRichWorktrees', { cwd }, { timeoutMs: 60_000 });
        const worktrees = Object.freeze((inventory?.worktrees || []).map(row => Object.freeze({ ...row })));
        const excludePaths = [];
        const excludePathReasons = {};
        const activeSyncTargets = [];

        for (const wt of worktrees) {
          if (wt.isMain) continue;
          const activeSession = _findActiveSessionForWorktree(wt);
          if (!activeSession) continue;

          const activeSync = _activeSyncReadiness(wt, activeSession, { strategy: selectedStrategy });
          if (!activeSync.ok) {
            if (wt.path) {
              excludePaths.push(wt.path);
              excludePathReasons[wt.path] = activeSync.reason || 'active session is not idle';
            }
            continue;
          }

          activeSyncTargets.push({
            path: wt.path,
            branch: wt.branch,
            expectedHead: wt.head || '',
            sessionId: activeSession.id,
            sessionLabel: activeSession.label || '',
            sessionStatus: activeSync.status || 'idle',
          });
        }

        for (const target of activeSyncTargets) {
          const wt = worktrees.find(row => row.path === target.path);
          const current = wt ? _findActiveSessionForWorktree(wt) : null;
          if (!current || current.id !== target.sessionId) {
            if (target.path) {
              excludePaths.push(target.path);
              excludePathReasons[target.path] = 'active session changed before sync could start';
            }
          }
        }
        const result = await runCtm._runWorktreeWorkerOp('syncAllWorktrees', {
          cwd,
          strategy: selectedStrategy,
          worktrees,
          options: { excludePaths, excludePathReasons, activeSyncTargets },
        }, { timeoutMs: 10 * 60_000 });
        phandleKill._invalidateWorktreeCaches(cwd);
        for (const row of result.results || []) {
          if (!row || !row.merged || !row.activeSession) continue;
          const wt = worktrees.find(w => w.branch === row.branch || w.worktreeName === row.worktreeName);
          const session = row.activeSession.id ? S.sessions.get(row.activeSession.id) : null;
          _broadcastActiveWorktreeSync(session, wt, row);
        }
        return result;
      })().then(result => {
        res.writeHead(result.failed > 0 ? 207 : 200, S.WORKTREE_JSON_HEADERS);
        res.end(JSON.stringify(result));
      }).catch(e => {
        res.writeHead(e.statusCode || 500, S.WORKTREE_JSON_HEADERS);
        res.end(JSON.stringify({ error: e.message, code: e.code || undefined }));
      });
    } catch (e) {
      res.writeHead(400, S.WORKTREE_JSON_HEADERS);
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    }
  });
}
exports._findActiveSessionForWorktree = _findActiveSessionForWorktree;
exports._isClosingSession = _isClosingSession;
exports._findClosingSessionsForWorktree = _findClosingSessionsForWorktree;
exports._waitForClosingSessionExit = _waitForClosingSessionExit;
exports._sessionProcessAlreadyExited = _sessionProcessAlreadyExited;
exports._setWorktreeDeleteCloseWaitMs = _setWorktreeDeleteCloseWaitMs;
exports._computeWorktreeDrift = _computeWorktreeDrift;
exports._activeSessionQuiescenceForSync = _activeSessionQuiescenceForSync;
exports._activeSyncReadiness = _activeSyncReadiness;
exports._withWorktreeSyncLock = _withWorktreeSyncLock;
exports._broadcastActiveWorktreeSync = _broadcastActiveWorktreeSync;
exports.apiListWorktrees = apiListWorktrees;
exports._gatherLinkedRefs = _gatherLinkedRefs;
exports._invalidateInventoryCache = _invalidateInventoryCache;
exports._computeWorktreeInventory = _computeWorktreeInventory;
exports.apiWorktreeInventory = apiWorktreeInventory;
exports.apiDeleteBranches = apiDeleteBranches;
exports.apiCleanupWorktrees = apiCleanupWorktrees;
exports._applyWorktreeAdoption = _applyWorktreeAdoption;
exports.apiAdoptBranch = apiAdoptBranch;
exports._logWorktreeCreateJobRejected = _logWorktreeCreateJobRejected;
exports.apiCreateWorktree = apiCreateWorktree;
exports.apiRemoveWorktree = apiRemoveWorktree;
exports.apiSyncWorktree = apiSyncWorktree;
exports.apiSyncAllWorktrees = apiSyncAllWorktrees;
