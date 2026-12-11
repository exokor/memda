const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const handleMemda = require('./04-handle-memda');
const pdbOwner = require('./05-db-owner');
const runCtm = require('./06-run-ctm');
const broadcastAnalysis = require('./25-broadcast-analysis');
const phandleKill = require('./39-handle-kill');
const heartbeatToken = require('./46-heartbeat-token');
const refreshSession = require('./47-refresh-session');
const computeWorktree = require('./51-compute-worktree');
const fs = require('fs');
const path = require('path');
const { createWorktreeJobWaiters, clampWaitMs } = require('../../lib/worktree-job-waiters'); const _worktreeJobWaiters = createWorktreeJobWaiters(); // The ?waitMs= hold + its wake registry
const { noteCreateIntentIfLocal } = require('../../lib/create-intent-lease'); // A GET arms the create-intent lease only for a same-origin or non-browser caller
const os = require('os');
const crypto = require('crypto');
const { fdaStaleGrantPaths } = require('@memda/shared/macos-fda-target'); // The OLD-home counterpart of each live FDA target
const { getDataDir } = require('../../lib/data-dir');
const { createPermissionsService, _defaultFeatures, createImessageFeatureReader } = require('../../lib/macos-permissions-service'); // CTM's single owner of permission state
const { ledgerPath: permissionsLedgerPath, DECLINED_SETTING_KEY: PERMISSIONS_DECLINED_KEY, declinedRowsFor } = require('@memda/shared/macos-permissions-ledger');
const { getPermission: getPermissionEntry } = require('@memda/shared/macos-permissions');
const CAPABILITIES_CACHE_TTL_MS = 30000;
const VALID_GIT_REF = /^[a-zA-Z0-9][a-zA-Z0-9._\/-]*$/;
const WORKTREE_CREATE_JOB_EVENT_LIMIT = 40;
const AGENT_WORKTREE_RE = /^(.+?)\/\.(?:claude|memda)\/worktrees\/[^/]+\/?$/;



// The old access-denial recorder had no caller anywhere in `packages/` (only its
// export and tests), so the "authoritative probe" gate arm it fed was dead. It is deleted; the
// payload's `accessDenials` key stays (from `_recentAccessDenials`) so an older client keeps its
// shape.
function _recentAccessDenials(now = Date.now()) {
  const out = [];
  for (const [p, d] of S._accessDenials) {
    if (now - d.at > S.ACCESS_DENIAL_TTL_MS) { S._accessDenials.delete(p); continue; }
    out.push(d);
  }
  return out;
}

// The fda card may name up to this many distinct non-local session folders as its evidence.
const NON_LOCAL_EVIDENCE_LIMIT = 3;

/** `p` with the home prefix shown as `~` (owner-facing copy never prints a full /Users/<name> path). */
function _tildePath(p, home) {
  const value = typeof p === 'string' ? p.trim() : '';
  if (!value) return '';
  if (home && (value === home || value.startsWith(home + '/'))) return '~' + value.slice(home.length);
  return value;
}

// The EVIDENCE behind `networkSessions` — how many live sessions work on a non-local
// volume, and up to 3 DISTINCT folders they work in, home-prefixed. Same one scan as before (it is on
// the features/snapshot path), so the count and the paths can never disagree.
function _nonLocalVolumeSessions() {
  try {
    const tasks = S.dbModule.listStartupTasks() || [];
    const home = os.homedir();
    const paths = [];
    let n = 0;
    for (const t of tasks) {
      if (!t || (t.status && t.status === 'exited')) continue;
      const hits = [t.cwd, t.worktree_path]
        .filter((p) => typeof p === 'string' && p && S.macCaps.isPathOnNonLocalVolume(p));
      if (!hits.length) continue;
      n++;
      for (const hit of hits) {
        const shown = _tildePath(hit, home);
        if (shown && !paths.includes(shown)) paths.push(shown);
      }
    }
    return { count: n, paths: paths.slice(0, NON_LOCAL_EVIDENCE_LIMIT) };
  } catch { return { count: 0, paths: [] }; }
}

function _countNonLocalVolumeSessions() {
  return _nonLocalVolumeSessions().count;
}

// The permissions service's identity — the row TCC actually charges — or null when the
// service is absent. Never throws: the capabilities payload must render even when the identity
// cannot be resolved (the caller degrades to the exec-path targets).
function _permissionsIdentity() {
  const svc = S.permissionsService;
  if (!svc || typeof svc.identity !== 'function') return null;
  try {
    return svc.identity() || null;
  } catch {
    return null; /* expected: an unresolvable identity must not break the capabilities payload */
  }
}

// The exec identities an FDA grant can be charged to. On a box whose CTM
// runs under the Memda.app bundle identity (the launcher exports MEMDA_APP_BUNDLE, the permissions
// service resolves it) TCC charges that .app — name it, never the node exec running inside it.
// Otherwise list order: CTM's own process.execPath, then the Memda exec the supervisor resolves
// (the same resolution its spawn uses, so it also answers for an adopted daemon).
// De-duplicated by path (on most hosts both are the same binary); never a client-supplied path.
function _fdaTargetsNow() {
  const identity = _permissionsIdentity();
  if (identity && identity.kind === 'bundle') {
    return [{ kind: 'app', path: identity.path, displayName: 'Memda', exists: true }];
  }
  const targets = [];
  const seen = new Set();
  for (const execPath of [process.execPath, S.memdaSupervisor.memdaExecPath()]) {
    const target = S.fdaTargetForExec(execPath);
    if (!target || seen.has(target.path)) continue;
    seen.add(target.path);
    targets.push(target);
  }
  return targets;
}

// The install home that holds `data/` and `notarized-node/` — derived from the ONE canonical
// data-dir resolver (`getDataDir()` is `<home>/data`), never a hard-coded '.memda'.
function _memdaHomeDir() {
  return path.dirname(getDataDir());
}

// The migration stamp's `from` (the OLD install home), or '' when the stamp is absent or unreadable.
// Only a string is trusted; every failure degrades to "no migration known", never a throw. Async
// (fs.promises.readFile) because this runs on the /api/capabilities request path — a sync read trips
// main-thread-lint, and the file is on a user home that may be a network/iCloud volume.
async function _readMigratedFrom(home, readFile = fs.promises.readFile) {
  try {
    const parsed = JSON.parse(await readFile(path.join(home, 'migrated-from.json'), 'utf8'));
    if (parsed && typeof parsed.from === 'string' && parsed.from !== '') return parsed.from;
  } catch {
    /* expected: no migration stamp, an unreadable file, or malformed JSON — a missing stamp is not an error */
  }
  return '';
}

// The stale old-home FDA grants, derived purely from the live targets + the stamp.
// Async (its stamp read is) but still always an array; the shared helper owns the "only if the old
// file exists" rule. Injectable so a unit test needs no real migration. Never reads TCC.db, never
// spawns launchd, never a client path.
async function _fdaStaleGrantsNow({ targets = _fdaTargetsNow(), home = _memdaHomeDir(), readFile = fs.promises.readFile, existsSync = fs.existsSync } = {}) {
  return fdaStaleGrantPaths({ targets, home, migratedFrom: await _readMigratedFrom(home, readFile), existsSync });
}

// CTM's single owner of macOS permission state (lib/macos-permissions-service.js). Built once
// per process — the ledger file lives under the canonical data home (`_memdaHomeDir()`), and the
// stale old-home grants come from this module's own `_fdaStaleGrantsNow`. Exposed on `S` so the
// routes below and the boot verification pass share the SAME instance.
//
// The `features` reader tells the shared registry which optional surfaces this Mac actually uses, so a
// row is only "required" when it is (the fda row asks for FDA only for a Mac that reads Messages or
// runs a session on a network/cloud drive — the two uses its own copy names). Screenshot / Calendar /
// Reminders stay false: CTM has no cheap synchronous answer for those (see `_defaultFeatures`), and the
// rule is to assume "not used" rather than nag. `networkSessions` is a cheap DB read + prefix
// match (`_countNonLocalVolumeSessions`); `imessageChannel` is the cached async reader below, because
// Memda's adapter config lives in the sibling package and a sync read here would trip main-thread-lint.
const MEMDA_AGENT_CONFIG_PATH = path.resolve(__dirname, '..', '..', '..', 'agent', 'memda-config.json');
const _imessageAdapterEnabled = createImessageFeatureReader({ configPath: MEMDA_AGENT_CONFIG_PATH });

S.permissionsService = S.permissionsService || createPermissionsService({
  ledgerFile: permissionsLedgerPath(_memdaHomeDir()),
  fdaStaleGrants: () => _fdaStaleGrantsNow(),
  // This Mac's slice of the hub-synced decline register. The owner may have declined
  // a row for THIS machine from the hub (`POST /api/owner-asks/decide`, decision `decline`), which writes
  // `permissions.declined` — swept here by the pool-config registers — with no call to this Mac. Read
  // lazily per snapshot through the db module (a sync `getSetting`; the write side is the owner mutation).
  // The id is the SAME `self().machine` the owner-asks lane keys a box's rows by (lib/api/owner-asks.js =
  // `S.hubBridge.selfIdentity().instanceId`), so the hub writes and this Mac reads one id.
  readSyncedDeclines: () => {
    try {
      return declinedRowsFor(S.dbModule.getSetting(PERMISSIONS_DECLINED_KEY, null), _selfMachineId());
    } catch {
      return {}; /* expected: an unreadable register means "no synced decline", never a broken snapshot */
    }
  },
  // The launcher-switch command targets the port this server is actually serving. Lazy (S.PORT
  // is set by the boot sequence, after this module is required), so it is read at snapshot time.
  port: () => S.PORT,
  features: () => {
    // ONE scan per read, so the boolean, the count and the paths can never disagree.
    const sessions = _nonLocalVolumeSessions();
    return {
      ..._defaultFeatures(),
      networkSessions: sessions.count > 0,
      networkSessionCount: sessions.count,
      networkSessionPaths: sessions.paths,
      imessageChannel: _imessageAdapterEnabled(),
    };
  },
});

// This machine's own instance id, or '' — the SAME id the owner-asks lane stamps a
// box's rows with (`self().machine` in lib/api/owner-asks.js is `hubBridge.selfIdentity().instanceId`),
// so the hub-synced decline register is read back under the id the hub wrote it under. Lazy: the bridge
// is published by the boot, after this module is required.
function _selfMachineId() {
  try {
    return String(S.hubBridge.selfIdentity().instanceId || '');
  } catch {
    return ''; /* expected: an identity read that fails names no machine — then no synced slice is read */
  }
}

async function _computeCapabilities() {
  const platform = process.platform;
  const fdaGranted = S.macCaps.fullDiskAccessGranted();       // true | false | null (undeterminable)
  const networkSessionCount = _countNonLocalVolumeSessions();
  const accessDenials = _recentAccessDenials();
  const fdaTargets = _fdaTargetsNow();
  const guidance = S.macCaps.fdaGuidance({ targets: fdaTargets });
  // The TCC identity fingerprint the client keys its per-identity banner dismissal
  // on. null off macOS or when the service is unavailable — the client falls back to its 'none' key.
  const permissionsIdentity = platform === 'darwin' ? _permissionsIdentity() : null;
  // Nag when we are SURE FDA is missing AND there's a concrete reason: a network/cloud session (the
  // cwd heuristic). The dead `accessDenials.length` arm is gone — nothing ever recorded
  // a denial, so that "authoritative probe" gate could never fire.
  const needsAttention = platform === 'darwin' && fdaGranted === false
    && networkSessionCount > 0;
  return {
    platform,
    fdaGranted,
    needsAttention,
    networkSessionCount,
    accessDenials: accessDenials.map((d) => ({ path: d.path, provider: d.provider, code: d.code })),
    fdaTargets: guidance.targets,
    fdaStaleGrants: await _fdaStaleGrantsNow({ targets: fdaTargets }),
    bundlePath: guidance.bundlePath,
    settingsUrl: guidance.settingsUrl,
    hint: guidance.hint,
    identityFingerprint: (permissionsIdentity && permissionsIdentity.fingerprint) || null,
  };
}

async function apiCapabilities(req, res) {
  const now = Date.now();
  if (!S._capabilitiesCache || now - S._capabilitiesCache.ts > CAPABILITIES_CACHE_TTL_MS) {
    S._capabilitiesCache = { ts: now, payload: await _computeCapabilities() };
  }
  return handleMemda.sendJsonResponse(res, 200, S._capabilitiesCache.payload);
}

function apiCapabilitiesOpenFda(req, res) {
  if (process.platform !== 'darwin') {
    return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'macOS only' });
  }
  const targets = _fdaTargetsNow();
  const g = S.macCaps.fdaGuidance({ targets });
  // CTM_FDA_OPEN_STUB lets /ctm-dev point this at /usr/bin/true so tests can exercise the
  // endpoint without actually launching System Settings.
  const opener = process.env.CTM_FDA_OPEN_STUB || 'open';
  try {
    // The settings pane first, then `open -R` for every target that EXISTS — a path we
    // could not confirm is never revealed.
    for (const args of S.macCaps.fdaOpenCommands(g)) S.execFile(opener, args, () => {}); // one execFile per open command
    console.log(`[capabilities] open-fda -> ${opener} ${g.settingsUrl} ; reveal ${targets.filter((t) => t.exists).map((t) => t.path).join(' ') || '(none)'}`);
  } catch (e) {
    return handleMemda.sendJsonResponse(res, 500, { ok: false, error: e.message });
  }
  S._capabilitiesCache = null; // force a fresh probe next poll so the banner clears once granted
  return handleMemda.sendJsonResponse(res, 200, { ok: true, settingsUrl: g.settingsUrl, bundlePath: g.bundlePath, targets, hostname: os.hostname(), hint: g.hint });
}

// The permission snapshot / pane-open / helper-request routes. Same shape as apiCapabilities
// and apiCapabilitiesOpenFda above — macOS-only, a plain JSON body, and no in-handler credential
// check (the unruled loopback-only row is the gate; lib/auth-rules/parts/01-rule.js refuses a
// non-loopback caller, exactly as it does for /api/capabilities).
// `?id=<id>` answers a FRESH single row; the bare form answers the cached snapshot.
async function apiPermissions(req, res) {
  const reqUrl = new URL(req.url, 'http://localhost');
  const id = reqUrl.searchParams.get('id');
  try {
    const snapshot = await S.permissionsService.snapshot(id ? { id, fresh: true } : {});
    return handleMemda.sendJsonResponse(res, 200, snapshot);
  } catch (e) {
    return handleMemda.sendJsonResponse(res, 500, { error: (e && e.message) || 'permissions_snapshot_failed' });
  }
}

// Opens the permission's System Settings pane (and, for FDA, reveals the target). An unknown id is a
// 404 — never a blind `open`.
async function apiPermissionsOpen(req, res, id) {
  if (process.platform !== 'darwin') {
    return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'macOS only' });
  }
  if (!getPermissionEntry(id)) {
    return handleMemda.sendJsonResponse(res, 404, { ok: false, error: 'unknown permission id' });
  }
  try {
    const result = await S.permissionsService.open(id);
    return handleMemda.sendJsonResponse(res, 200, result);
  } catch (e) {
    return handleMemda.sendJsonResponse(res, 500, { ok: false, error: (e && e.message) || 'permissions_open_failed' });
  }
}

// The on-demand Finder reveal. Same macOS gate and unknown-id 404 as apiPermissionsOpen; only
// `fda` has a revealable target, so any other known id still resolves through the service (which
// returns { ok:false, error:'unsupported' }) rather than launching Finder.
async function apiPermissionsReveal(req, res, id) {
  if (process.platform !== 'darwin') {
    return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'macOS only' });
  }
  if (!getPermissionEntry(id)) {
    return handleMemda.sendJsonResponse(res, 404, { ok: false, error: 'unknown permission id' });
  }
  try {
    const result = await S.permissionsService.reveal(id);
    return handleMemda.sendJsonResponse(res, 200, result);
  } catch (e) {
    return handleMemda.sendJsonResponse(res, 500, { ok: false, error: (e && e.message) || 'permissions_reveal_failed' });
  }
}

// Asks the helper to request the permission when macOS has an "Allow" button for it (canRequest).
async function apiPermissionsRequest(req, res, id) {
  if (process.platform !== 'darwin') {
    return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'macOS only' });
  }
  if (!getPermissionEntry(id)) {
    return handleMemda.sendJsonResponse(res, 404, { ok: false, error: 'unknown permission id' });
  }
  try {
    const result = await S.permissionsService.request(id);
    return handleMemda.sendJsonResponse(res, 200, result);
  } catch (e) {
    return handleMemda.sendJsonResponse(res, 500, { ok: false, error: (e && e.message) || 'permissions_request_failed' });
  }
}

function _worktreePositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function _normalizeWorktreeNamespace(value) {
  const normalized = String(value || '').toLowerCase();
  return normalized === 'memda' || normalized === 'memda' ? 'memda' : 'claude';
}

function _isAgentWorktreePath(p) {
  return /\/\.(?:claude|memda)\/worktrees\//.test(String(p || ''));
}

function _startupWorktreePathForCwd(cwd) {
  const value = String(cwd || '').trim();
  return _isAgentWorktreePath(value) ? value : null;
}

function _stripAgentWorktreePath(p) {
  const value = String(p || '');
  const match = value.match(AGENT_WORKTREE_RE);
  return match ? match[1] : p;
}

async function _resolveWorktreeApiCwdResult(res, reqCwd, headers, options = {}) {
  const requested = reqCwd || S._projectRoot;
  const result = options.fallbackToProjectRoot
    ? await S.resolveWorktreeRepoRootWithFallback(requested, S._projectRoot)
    : await S.resolveWorktreeRepoRoot(requested);
  if (result.ok) return result;
  // The status and the human `error` string are unchanged compat surfaces; the
  // body gain is additive -- the machine-readable `code`, the path as the client gave it, and a
  // `hint` for the one class that is a capability fact rather than an input error.
  res.writeHead(result.status || 400, headers || S.WORKTREE_JSON_HEADERS);
  res.end(JSON.stringify({
    error: result.error,
    code: result.code,
    cwd: result.cwd,
    ...(result.hint ? { hint: result.hint } : {}),
  }));
  return null;
}

async function _resolveWorktreeApiCwd(res, reqCwd, headers, options = {}) {
  const result = await _resolveWorktreeApiCwdResult(res, reqCwd, headers, options);
  return result && result.cwd ? result.cwd : result;
}

function _worktreeReadJsonBody(req, res, callback) {
  let body = '';
  req.on('data', chunk => {
    body += chunk;
    if (body.length > 1e6) req.destroy();
  });
  req.on('end', () => {
    try {
      Promise.resolve(callback(JSON.parse(body || '{}'))).catch((error) => {
        if (res.headersSent) return;
        res.writeHead(error?.statusCode || 500, S.WORKTREE_JSON_HEADERS);
        res.end(JSON.stringify({ error: error?.message || 'Worktree request failed' }));
      });
    } catch (_) {
      res.writeHead(400, S.WORKTREE_JSON_HEADERS);
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    }
  });
}

function _worktreeJobIdFromPath(pathname, suffix) {
  const prefix = '/api/worktrees/create-jobs/';
  if (!pathname.startsWith(prefix)) return '';
  let id = pathname.slice(prefix.length);
  if (suffix && id.endsWith(suffix)) id = id.slice(0, -suffix.length);
  return /^[a-zA-Z0-9_-]+(?:-[a-zA-Z0-9_-]+)*$/.test(id) ? id : '';
}

function _worktreeClip(value, max = 2000) {
  const text = String(value || '');
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

function _worktreeErrorPayload(e, fallbackBranch) {
  // The worker-leg classifier already passes an error object's `code`
  // through, so a resolver class (cwd_not_a_git_work_tree, cwd_missing, …) carried on the
  // error keeps the async body shape identical to the sync one -- no change was needed here.
  return {
    error: e?.message || 'Worktree creation failed',
    code: e?.code || 'WORKTREE_CREATE_FAILED',
    stage: e?.stage || 'create_worktree',
    timeoutMs: e?.code === 'WORKTREE_CREATE_TIMEOUT' ? e?.timeoutMs || undefined : undefined,
    branch: e?.branch || fallbackBranch || undefined,
    worktreePath: e?.worktreePath || undefined,
    cleanup: e?.cleanup || undefined,
  };
}

function _sessionWorkspaceHttpError(message, statusCode = 400, code = 'SESSION_WORKSPACE_INVALID') {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

async function _existingWorkspaceDirectory(rawPath, label = 'targetPath') {
  const value = String(rawPath || '').trim();
  if (!value) throw _sessionWorkspaceHttpError(`${label} is required`);
  if (value.includes('~')) throw _sessionWorkspaceHttpError(`${label} must be an absolute path with no literal ~`);
  if (!path.isAbsolute(value)) throw _sessionWorkspaceHttpError(`${label} must be an absolute path`);
  let real;
  try {
    real = await fs.promises.realpath(value);
  } catch (_) {
    throw _sessionWorkspaceHttpError(`${label} does not exist`);
  }
  let stat;
  try {
    stat = await fs.promises.stat(real);
  } catch (_) {
    throw _sessionWorkspaceHttpError(`${label} does not exist`);
  }
  if (!stat.isDirectory()) throw _sessionWorkspaceHttpError(`${label} must be a directory`);
  return real;
}

async function _workspaceGitFacts(cwd, opts = {}) {
  const facts = {
    gitTracked: false,
    repoRoot: '',
    branch: '',
    worktreePath: '',
    worktreeName: '',
    worktrees: [],
  };
  let repoResult = null;
  try {
    repoResult = await S.resolveWorktreeRepoRoot(cwd);
  } catch (_) {
    repoResult = null;
  }
  if (!repoResult || !repoResult.ok) {
    if (opts.requireGit) {
      throw _sessionWorkspaceHttpError(repoResult?.error || 'Directory must be inside a Git work tree');
    }
    return facts;
  }
  facts.gitTracked = true;
  facts.repoRoot = repoResult.cwd || '';
  const requestedCwd = repoResult.requestedCwd || cwd;
  try {
    facts.worktrees = await phandleKill._cachedRichWorktrees(facts.repoRoot || requestedCwd, { force: !!opts.force });
  } catch (_) {
    facts.worktrees = [];
  }
  const matched = S.findWorkspaceWorktreeByPath(facts.worktrees, requestedCwd);
  if (matched) {
    facts.branch = S.normalizeWorkspaceBranch(matched.branch || '');
    facts.worktreeName = matched.worktreeName || path.basename(matched.path || '');
    if (!matched.isMain || _isAgentWorktreePath(matched.path)) facts.worktreePath = matched.path || '';
  }
  if (!facts.branch) {
    try {
      const response = await runCtm._runWorktreeWorkerOp('getBranch', { cwd: requestedCwd }, { timeoutMs: 5000 });
      facts.branch = S.normalizeWorkspaceBranch(response?.branch || '');
    } catch (_) {
      facts.branch = '';
    }
  }
  if (!facts.worktreePath && _isAgentWorktreePath(requestedCwd)) {
    facts.worktreePath = requestedCwd;
    facts.worktreeName = path.basename(requestedCwd);
  }
  return facts;
}

function _defaultWorkspaceNamespace(session, payload = {}) {
  if (payload.namespace || payload.agentType) {
    return S.sessionWorkspaceTransaction.normalizeWorkspaceNamespace(payload.namespace || payload.agentType);
  }
  return S.sessionWorkspaceTransaction.normalizeWorkspaceNamespace(
    session?.type === 'memda' || S.isMemdaOwnedSession(session) ? 'memda' : 'claude',
    'claude',
  );
}

async function _prepareLinkedSessionWorkspace(session, payload, mode) {
  const targetPath = await _existingWorkspaceDirectory(payload.targetPath || payload.cwd, 'targetPath');
  const facts = await _workspaceGitFacts(targetPath, { force: true, requireGit: mode === 'switch_worktree' });
  if (mode === 'switch_worktree' && !facts.worktreePath) {
    throw _sessionWorkspaceHttpError('Selected directory is not a registered agent worktree');
  }
  return {
    mode,
    cwd: targetPath,
    repoRoot: facts.repoRoot,
    branch: facts.branch,
    worktreePath: facts.worktreePath,
    worktreeName: facts.worktreeName,
    gitTracked: facts.gitTracked,
    worktrees: facts.worktrees,
    created: false,
    reused: false,
    attached: false,
    namespace: _defaultWorkspaceNamespace(session, payload),
  };
}

async function _prepareCreatedSessionWorkspace(session, payload) {
  const seedPath = await _existingWorkspaceDirectory(payload.repoRoot || payload.targetPath || payload.cwd || session?.cwd, 'repoRoot');
  const repoResult = await S.resolveWorktreeRepoRoot(seedPath);
  if (!repoResult || !repoResult.ok) {
    throw _sessionWorkspaceHttpError(repoResult?.error || 'Selected directory must be inside a Git work tree to create a worktree');
  }
  const namespace = _defaultWorkspaceNamespace(session, payload);
  const name = S.sessionWorkspaceTransaction.defaultWorktreeName({
    requestedName: payload.worktreeName || payload.name,
    branchName: payload.branchName || payload.branch || payload.baseName,
    title: session?.title || session?.label || '',
    targetPath: seedPath,
    sessionId: session?.id || '',
  });
  if (!S.sessionWorkspaceTransaction.validWorktreeName(name)) {
    throw _sessionWorkspaceHttpError('Invalid worktree name. Use alphanumeric, hyphens, underscores only.');
  }
  const baseRef = String(payload.baseRef || payload.base_branch || payload.baseBranch || 'HEAD').trim() || 'HEAD';
  if (baseRef && !VALID_GIT_REF.test(baseRef)) {
    throw _sessionWorkspaceHttpError('Invalid base branch name');
  }
  const result = await runCtm._runWorktreeWorkerOp('createWorktree', {
    cwd: repoResult.cwd,
    name,
    baseBranch: baseRef,
    options: { namespace },
  }, { timeoutMs: 180_000 });
  phandleKill._invalidateWorktreeCaches(repoResult.cwd);
  const facts = await _workspaceGitFacts(result.path, { force: true, requireGit: true });
  return {
    mode: 'create_worktree',
    cwd: result.path,
    repoRoot: facts.repoRoot || repoResult.cwd,
    branch: S.normalizeWorkspaceBranch(result.branch || facts.branch || name),
    worktreePath: result.path,
    worktreeName: path.basename(result.path || name),
    gitTracked: true,
    worktrees: facts.worktrees,
    created: !(result.reused || result.attached),
    reused: !!result.reused,
    attached: !!result.attached,
    namespace,
    requestedName: result.requestedName || name,
    suffixed: !!result.suffixed,
  };
}

function _applySessionWorkspace(session, workspace, source) {
  const previousCwd = S.normalizeWorkspacePath(session?.cwd || '');
  const cwd = S.normalizeWorkspacePath(workspace.cwd || '');
  phandleKill._recordSessionRuntimeWorkContext(session, {
    cwd,
    worktreePath: workspace.worktreePath || '',
    branch: workspace.branch || '',
    source,
    confidence: workspace.gitTracked ? 'verified' : 'current',
  }, workspace.worktrees || []);
  void pdbOwner._detachOwnerMutation('session-workspace-cwd', () => S.dbModule.updateStartupTaskCwd(session.id, cwd));
  try {
    if (typeof S.dbModule.updateStartupTaskBranch === 'function') {
      void pdbOwner._detachOwnerMutation('session-workspace-branch', () =>
        S.dbModule.updateStartupTaskBranch(session.id, workspace.branch || null, workspace.worktreePath || null));
    }
  } catch (e) {
    console.error('[session-workspace] updateStartupTaskBranch error:', e.message);
  }
  S._sessionWorkspaceBindingCache.delete(session.id);
  S._sessionWorktreeStatusCache.delete(session.id);
  session._workspaceBinding = null;
  try { computeWorktree._invalidateInventoryCache(); } catch {}
  wsOutbound.recordSessionDiagnostic(session.id, 'session-workspace-updated', {
    source,
    mode: workspace.mode,
    cwd,
    repo_root: workspace.repoRoot || '',
    branch: workspace.branch || '',
    worktree_path: workspace.worktreePath || '',
    namespace: workspace.namespace || '',
  });
  refreshSession._scheduleBranchRecheck(session.id, 250);
  return { previousCwd, cwd };
}

function _sessionWorkspaceRuntimePayload(session, previousCwd, cwd) {
  const running = !!(session?.abortController || session?._memdaRuntimeTurnId || session?.process || session?.pty || session?.child);
  return {
    metadataApplied: true,
    appliedToRunningProcess: false,
    appliedToFutureTurns: true,
    restartRequired: running && previousCwd && cwd && previousCwd !== cwd,
    resumeCwdSource: 'ctm_workspace_binding',
  };
}

function _publicSessionWorkspace(session, workspace) {
  const kind = S.sessionWorkspaceTransaction.workspaceKind({
    cwd: workspace.cwd,
    worktreePath: workspace.worktreePath,
    gitTracked: workspace.gitTracked,
  });
  return {
    cwd: workspace.cwd || '',
    repoRoot: workspace.repoRoot || '',
    branch: workspace.branch || '',
    worktreePath: workspace.worktreePath || '',
    worktreeName: workspace.worktreeName || '',
    kind,
    mode: workspace.mode,
    namespace: workspace.namespace || '',
    gitTracked: !!workspace.gitTracked,
    created: !!workspace.created,
    reused: !!workspace.reused,
    attached: !!workspace.attached,
    suffixed: !!workspace.suffixed,
    requestedName: workspace.requestedName || '',
  };
}

function apiSessionWorkspace(req, res, sessionId) {
  _worktreeReadJsonBody(req, res, (payload) => {
    (async () => {
      const session = broadcastAnalysis.findLiveSessionByAnyId(sessionId);
      if (!session) throw _sessionWorkspaceHttpError('Session not found', 404, 'SESSION_NOT_FOUND');
      const mode = S.sessionWorkspaceTransaction.normalizeWorkspaceMode(payload.mode, {
        createWorktree: payload.createWorktree === true || payload.useWorktree === true,
      });
      const restartPolicy = S.sessionWorkspaceTransaction.normalizeRestartPolicy(payload.restartPolicy || payload.restart_policy);
      const workspace = mode === 'create_worktree'
        ? await _prepareCreatedSessionWorkspace(session, payload)
        : await _prepareLinkedSessionWorkspace(session, payload, mode);
      workspace.restartPolicy = restartPolicy;
      const applied = _applySessionWorkspace(session, workspace, `session-workspace:${mode}`);
      heartbeatToken.broadcastSessionList(true, { reason: 'session-workspace' });
      res.writeHead(200, S.WORKTREE_JSON_HEADERS);
      res.end(JSON.stringify({
        ok: true,
        sessionId: session.id,
        requestedSessionId: sessionId,
        workspace: _publicSessionWorkspace(session, workspace),
        runtime: _sessionWorkspaceRuntimePayload(session, applied.previousCwd, applied.cwd),
      }));
    })().catch((e) => {
      const status = e.statusCode || 500;
      res.writeHead(status, S.WORKTREE_JSON_HEADERS);
      res.end(JSON.stringify({ ok: false, error: e.message || 'Workspace update failed', code: e.code || 'SESSION_WORKSPACE_FAILED' }));
    });
  });
}

function _recordWorktreeCreateJobProgress(job, event) {
  if (!job) return;
  const now = Date.now();
  const progress = {
    stage: event?.stage || job.progress?.stage || 'create_worktree',
    status: event?.status || job.status || 'running',
    branch: event?.branch || job.progress?.branch || job.name,
    worktreePath: event?.worktreePath || job.progress?.worktreePath || '',
    message: _worktreeClip(event?.message || event?.lastOutput || job.progress?.message || 'Working...'),
    stream: event?.stream || '',
    lastOutput: _worktreeClip(event?.lastOutput || event?.text || job.progress?.lastOutput || '', 2000),
    elapsedMs: Number.isFinite(event?.elapsedMs) ? Math.max(0, Math.floor(event.elapsedMs)) : now - job.startedAt,
    quietMs: Number.isFinite(event?.quietMs) ? Math.max(0, Math.floor(event.quietMs)) : 0,
    updatedAt: now,
  };
  job.progress = progress;
  job.updatedAt = now;
  // This is the ONE chokepoint every
  // job transition passes through, so the log lines live here instead of in a response
  // observer in lib/api/worktrees.js -- that observer only saw the two dispatch routes,
  // so the GET poll route and 9 of 13 transitions never logged at all. One line per
  // distinct (stage, status); the transition is recorded on the job so a repeated
  // progress event (same stage+status) does not repeat the line.
  if (job._loggedStage !== progress.stage || job._loggedStatus !== progress.status) {
    job._loggedStage = progress.stage;
    job._loggedStatus = progress.status;
    const line = `[worktree-job] id=${job.id} stage=${progress.stage} status=${progress.status} elapsedMs=${progress.elapsedMs}`
      + (progress.stage === 'queued'
        ? ` name=${JSON.stringify(job.name)} namespace=${job.namespace || ''} cwd=${JSON.stringify(job.cwd || '')}`
        : '');
    _worktreeJobWaiters.wake(job.id); if (progress.status === 'failed' || progress.status === 'cancelled') console.warn(line); // Wake held `?waitMs=` GETs on a (stage,status) TRANSITION, not on every output line
    else console.log(line);
  }
  job.events.push({
    at: now,
    stage: progress.stage,
    status: progress.status,
    branch: progress.branch,
    message: progress.message,
    stream: progress.stream,
    lastOutput: progress.lastOutput,
    elapsedMs: progress.elapsedMs,
    quietMs: progress.quietMs,
  });
  if (job.events.length > WORKTREE_CREATE_JOB_EVENT_LIMIT) {
    job.events.splice(0, job.events.length - WORKTREE_CREATE_JOB_EVENT_LIMIT);
  }
}


function _pruneWorktreeCreateJobs() {
  const now = Date.now();
  for (const [id, job] of S._worktreeCreateJobs.entries()) {
    if (['succeeded', 'failed', 'cancelled'].includes(job.status) && now - job.updatedAt > S.WORKTREE_CREATE_JOB_TTL_MS) {
      S._worktreeCreateJobs.delete(id);
    }
  }
}

function _startWorktreeCreateJob(params) {
  _pruneWorktreeCreateJobs();
  const controller = new AbortController();
  const job = {
    id: crypto.randomUUID(),
    status: 'queued',
    name: params.name,
    cwd: params.cwd,
    namespace: params.namespace,
    baseBranch: params.baseBranch || '',
    requestId: params.requestId || '',
    controller,
    cancelRequested: false,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    progress: null,
    events: [],
    result: null,
    error: null,
  };
  S._worktreeCreateJobs.set(job.id, job);
  _recordWorktreeCreateJobProgress(job, {
    stage: 'queued',
    status: 'queued',
    branch: params.name,
    message: 'Queued worktree creation.',
  });

  setImmediate(async () => {
    if (job.cancelRequested || controller.signal.aborted) {
      job.status = 'cancelled';
      _recordWorktreeCreateJobProgress(job, {
        stage: 'cancelled',
        status: 'cancelled',
        branch: params.name,
        message: 'Worktree creation was cancelled before git started.',
      });
      return;
    }
    job.status = 'running';
    _recordWorktreeCreateJobProgress(job, {
      stage: 'starting',
      status: 'running',
      branch: params.name,
      message: 'Starting git worktree checkout.',
    });
    try {
      const result = await runCtm._runWorktreeWorkerOp('createWorktree', {
        cwd: params.cwd,
        name: params.name,
        baseBranch: params.baseBranch,
        options: {
          namespace: params.namespace,
          createTimeoutMs: S.WORKTREE_CREATE_ASYNC_TIMEOUT_MS,
        },
      }, {
        timeoutMs: S.WORKTREE_CREATE_ASYNC_TIMEOUT_MS + 30_000,
        signal: controller.signal,
        onProgress: (event) => _recordWorktreeCreateJobProgress(job, event),
      });
      phandleKill._invalidateWorktreeCaches(params.cwd);
      job.status = 'succeeded';
      job.result = { ok: true, ...result };
      _recordWorktreeCreateJobProgress(job, {
        stage: 'complete',
        status: 'succeeded',
        branch: result.branch || params.name,
        worktreePath: result.path || '',
        message: result.reused
          ? 'Existing worktree reused.'
          : result.attached
          ? 'Existing branch attached to a worktree.'
          : 'Worktree checkout completed.',
      });
      try {
        S.telemetry.track('worktree_create_succeeded', {
          namespace: params.namespace,
          async: true,
          elapsed_ms: Date.now() - job.startedAt,
          reused: !!result.reused,
          attached: !!result.attached,
          suffixed: !!result.suffixed,
        });
      } catch {}
    } catch (e) {
      job.status = e?.code === 'WORKTREE_CREATE_CANCELLED' || e?.cancelled ? 'cancelled' : 'failed';
      job.error = _worktreeErrorPayload(e, params.name);
      _recordWorktreeCreateJobProgress(job, {
        stage: job.error.stage,
        status: job.status,
        branch: job.error.branch || params.name,
        worktreePath: job.error.worktreePath || '',
        message: job.error.error,
      });
      console.warn('[worktree:create-job] failed', {
        jobId: job.id,
        cwd: params.cwd,
        name: params.name,
        baseBranch: params.baseBranch || 'HEAD',
        namespace: params.namespace,
        code: job.error.code,
        stage: job.error.stage,
        timeoutMs: job.error.timeoutMs,
        cleanup: job.error.cleanup,
        error: job.error.error,
      });
      try {
        S.telemetry.track('worktree_create_failed', {
          code: job.error.code,
          stage: job.error.stage,
          timeout_ms: job.error.timeoutMs || 0,
          namespace: params.namespace,
          async: true,
        });
      } catch {}
    }
  });

  return job;
}

async function apiGetWorktreeCreateJob(req, res) {
  // The client polls this endpoint while a worktree create is in flight, so a poll
  // is itself proof that this machine has a create in progress -- note it on the LOCAL path only.
  // A GET may only arm the lease for a provably same-origin or
  // non-browser caller, so a blind cross-site GET cannot postpone a restart; the polling client is
  // this page's own fetch and keeps working.
  noteCreateIntentIfLocal('GET /api/worktrees/create-jobs/:id', req);
  _pruneWorktreeCreateJobs();
  const reqUrl = new URL(req.url, 'http://localhost');
  const jobId = _worktreeJobIdFromPath(reqUrl.pathname);
  const job = jobId && S._worktreeCreateJobs.get(jobId);
  if (!job) {
    res.writeHead(404, S.WORKTREE_JSON_HEADERS);
    return res.end(JSON.stringify({ error: 'Worktree create job not found' }));
  }
  const waitMs = clampWaitMs(reqUrl.searchParams.get('waitMs')); const waitAbort = new AbortController(); req.on('close', () => waitAbort.abort()); const held = waitMs > 0 && !['succeeded', 'failed', 'cancelled'].includes(job.status) && await _worktreeJobWaiters.wait(job.id, waitMs, { signal: waitAbort.signal }) !== 'aborted'; res.writeHead(200, S.WORKTREE_JSON_HEADERS); // ?waitMs=N holds this GET until the job's next (stage,status) transition or N ms; 0/absent/invalid = today's immediate answer
  res.end(JSON.stringify(held ? Object.assign(S._publicWorktreeCreateJob(job), { waited: true }) : S._publicWorktreeCreateJob(job)));
}

function apiCancelWorktreeCreateJob(req, res) {
  _pruneWorktreeCreateJobs();
  const reqUrl = new URL(req.url, 'http://localhost');
  const jobId = _worktreeJobIdFromPath(reqUrl.pathname, '/cancel');
  const job = jobId && S._worktreeCreateJobs.get(jobId);
  if (!job) {
    res.writeHead(404, S.WORKTREE_JSON_HEADERS);
    return res.end(JSON.stringify({ error: 'Worktree create job not found' }));
  }
  if (['succeeded', 'failed', 'cancelled'].includes(job.status)) {
    res.writeHead(200, S.WORKTREE_JSON_HEADERS);
    return res.end(JSON.stringify(S._publicWorktreeCreateJob(job)));
  }
  job.cancelRequested = true;
  job.status = 'cancelling';
  _recordWorktreeCreateJobProgress(job, {
    stage: 'cancelling',
    status: 'cancelling',
    branch: job.name,
    message: 'Cancel requested. CTM is stopping git and cleaning up partial checkout.',
  });
  try { job.controller.abort(); } catch {}
  res.writeHead(202, S.WORKTREE_JSON_HEADERS);
  res.end(JSON.stringify(S._publicWorktreeCreateJob(job)));
}
exports._recentAccessDenials = _recentAccessDenials;
exports._countNonLocalVolumeSessions = _countNonLocalVolumeSessions;
exports._fdaTargetsNow = _fdaTargetsNow;
exports._memdaHomeDir = _memdaHomeDir;
exports._readMigratedFrom = _readMigratedFrom;
exports._fdaStaleGrantsNow = _fdaStaleGrantsNow;
exports._computeCapabilities = _computeCapabilities;
exports.apiCapabilities = apiCapabilities;
exports.apiCapabilitiesOpenFda = apiCapabilitiesOpenFda;
exports.apiPermissions = apiPermissions;
exports.apiPermissionsOpen = apiPermissionsOpen;
exports.apiPermissionsReveal = apiPermissionsReveal;
exports.apiPermissionsRequest = apiPermissionsRequest;
exports._worktreePositiveInt = _worktreePositiveInt;
exports._normalizeWorktreeNamespace = _normalizeWorktreeNamespace;
exports._isAgentWorktreePath = _isAgentWorktreePath;
exports._startupWorktreePathForCwd = _startupWorktreePathForCwd;
exports._stripAgentWorktreePath = _stripAgentWorktreePath;
exports._resolveWorktreeApiCwdResult = _resolveWorktreeApiCwdResult;
exports._resolveWorktreeApiCwd = _resolveWorktreeApiCwd;
exports._worktreeReadJsonBody = _worktreeReadJsonBody;
exports._worktreeJobIdFromPath = _worktreeJobIdFromPath;
exports._worktreeClip = _worktreeClip;
exports._worktreeErrorPayload = _worktreeErrorPayload;
exports._sessionWorkspaceHttpError = _sessionWorkspaceHttpError;
exports._existingWorkspaceDirectory = _existingWorkspaceDirectory;
exports._workspaceGitFacts = _workspaceGitFacts;
exports._defaultWorkspaceNamespace = _defaultWorkspaceNamespace;
exports._prepareLinkedSessionWorkspace = _prepareLinkedSessionWorkspace;
exports._prepareCreatedSessionWorkspace = _prepareCreatedSessionWorkspace;
exports._applySessionWorkspace = _applySessionWorkspace;
exports._sessionWorkspaceRuntimePayload = _sessionWorkspaceRuntimePayload;
exports._publicSessionWorkspace = _publicSessionWorkspace;
exports.apiSessionWorkspace = apiSessionWorkspace;
exports._recordWorktreeCreateJobProgress = _recordWorktreeCreateJobProgress;
exports._pruneWorktreeCreateJobs = _pruneWorktreeCreateJobs;
exports._startWorktreeCreateJob = _startWorktreeCreateJob;
exports.apiGetWorktreeCreateJob = apiGetWorktreeCreateJob;
exports.apiCancelWorktreeCreateJob = apiCancelWorktreeCreateJob;
