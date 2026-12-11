'use strict';

// First extraction slice out of server.js's monolithic handleApi. Owns the
// routes that were cleanly
// separable from `sessions`/PTY state: the update-checker API and a subset
// of the worktree-management API (merge/finish/prune/create-pr/recover-
// detached, plus the Memda restart delegate). Handlers below are moved
// VERBATIM from server.js — only the surrounding wiring (imports, deps via
// configure()) changed. The routes that were left
// in server.js's legacy chain because they reach into `sessions`/live PTY
// state (apiListWorktrees, apiCreateWorktree + create-jobs, apiWorktree
// Inventory, apiDeleteBranches, apiCleanupWorktrees, apiAdoptBranch,
// apiRemoveWorktree, apiSyncWorktree, apiSyncAllWorktrees) and apiRestartCtm
// (huge process-shutdown dep surface — never move that route in a partial
// slice).
//
// That deferral above was about NOT having a dispatch-only seam yet --
// sessions.js's group-2 precedent (its header explains the distinction) shows
// dispatch-only extraction never requires moving a handler's body, only the
// routing decision. All eleven worktree-management routes below are still
// dispatch-only: apiListWorktrees/apiCreateWorktree/apiCancelWorktreeCreateJob/
// apiGetWorktreeCreateJob/apiSyncWorktree/apiSyncAllWorktrees/apiWorktree
// Inventory/apiDeleteBranches/apiCleanupWorktrees/apiAdoptBranch/
// apiRemoveWorktree remain top-level `function`/`async function` declarations
// in server.js (each still closes over `sessions`/live PTY state exactly as
// before) and are injected via configure() same as every other name in this
// file. apiRestartCtm is NOT moved here — its process-shutdown dep surface is
// still too large for a partial slice, per the note above.

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { registerApiRoutes } = require('../api-router');
const { guardApiRestart, appendRestartLedgerEntry } = require('../restart-ledger');
// The CTM↔Memda
// pair protocol, read FRESH from disk on every restart request — "what would a Memda spawned now
// require from its CTM?". Never cached: a cached module object would answer for the boot-time tree.
const { readOnDiskPairProtocol } = require('@memda/shared/ctm-memda-pair-protocol');
// The restart-inhibitor
// registry itself -- its SYNCHRONOUS twins (listSync/coveringSync) are the ONE classifier, shared
// verbatim with the CTM door -- plus the refusal-body helpers, so both doors publish one body.
const restartInhibitors = require('../restart-inhibitors');
const { getDataDir } = require('../data-dir');
const {
  inhibitorRefusalBody, inhibitorOverrideAccepted, parseOverrideInhibitors,
} = require('../restart-guard');
// The ONE owner
// record builder, shared with the CTM door so both doors write the SAME `ownerOverride` shape. The
// owner PREDICATE itself is a dep (`restartOwnerPrincipal`): this module owns no CTM ws server, so the
// closure that supplies `S.wss` is injected at boot (server/init/12.js) exactly like every other seam
// here. Absent (a test, or a caller that never wired it) => no request is ever the owner -- fail closed.
const { ownerRestartPrincipal, ownerOverrideRecord } = require('../restart-owner');
// The Memda door admits a
// NON-owner request through the SAME session gate the CTM door reads. The owner predicate is the
// shared `lib/restart-owner.js` one (never a second owner check here), and the guard snapshot is
// injected from server/init/12.js (the frozen part's own exported reader) as `restartGuardSnapshot`.
// `?intent=<id>` (the restart-when-idle helper, tools/fleet-apply.js) is validated against
// the intent store and used ONLY for attribution -- it never waives the session guard.
const { readIntent } = require('../restart-intent');

// The fail-open report fires at most ONCE per process — a broken checkout must be visible
// without a log line per restart press.
let _pairProtocolUnreadableLogged = false;
const {
  clientUpdateTelemetryEvent,
  errorKind: updateTelemetryErrorKind,
  trackUpdateTelemetry,
} = require('../update-telemetry');
const { foldUpdateFailedIntoApplyError } = require('../update-failed-fold');

let _deps = null;

// Called once at boot (mirrors lib/status-hooks.js's configure() pattern).
// Keep this dep list minimal and explicit — no ambient server.js globals.
function configure({
  updateState,
  getCurrentVersion,
  build,
  // The pair protocol this CTM booted with (server/init/01.js captures it beside
  // _bootBuildSha; server/init/12.js threads it here). 0/undefined = unknown, see apiRestartMemda.
  bootPairProtocol,
  updateStateIsStale,
  refreshUpdateState,
  telemetry,
  memdaSupervisor,
  resolveWorktreeApiCwd,
  worktreeJsonHeaders,
  validGitRef,
  runWorktreeWorkerOp,
  invalidateWorktreeCaches,
  installRoot,
  projectRoot,
  apiListWorktrees,
  apiCreateWorktree,
  apiCancelWorktreeCreateJob,
  apiGetWorktreeCreateJob,
  apiSyncWorktree,
  apiSyncAllWorktrees,
  apiWorktreeInventory,
  apiDeleteBranches,
  apiCleanupWorktrees,
  apiAdoptBranch,
  apiRemoveWorktree,
  // seam: the session-host-survival proof the Memda door consults before honouring a
  // session-tied hold. This module owns no CTM session state, so production passes nothing and the
  // hold is honoured (UNPROVEN is the conservative side); a caller that CAN read the evidence wires
  // it here. Kept on the same dep-not-route seam as the rest of this list.
  inhibitorSurvivalProven,
  // Update-apply process seam: production passes nothing and gets the real child_process
  // spawn; a test passes its own stub so no updater is ever started from a test.
  spawn: spawnImpl,
  // seam: production passes nothing and apiRestartMemda reads
  // packages/shared/ctm-memda-pair-protocol.json fresh from disk on every request; a test passes its own
  // reader to place that version ahead of / behind the boot capture without editing the repo file.
  readPairProtocol: readPairProtocolImpl,
  // seam: the SAME session-guard
  // snapshot the CTM door computes (server/parts/52-restart-guard.js#_restartGuardSnapshot). Production
  // passes it from server/init/12.js; a test passes a fake verdict. Absent, the Memda door keeps its
  // previous behaviour (nothing refused) -- today's contract for a caller that wired no snapshot.
  restartGuardSnapshot: restartGuardSnapshotImpl,
  // The live ws server the owner predicate scans for a server-issued `clientId`
  // (lib/restart-owner.js#findLiveSocket). Production passes S.wss; absent (a unit test), a made-up
  // clientId names no live socket and the request is a non-owner, exactly as the predicate documents.
  wss: wssImpl,
  // seam: production passes nothing and the SHARED real owner-auth decision inside
  // ownerRestartPrincipal is used; a test injects a fake `ownerAuthOf`/`liveSocketByClientId`.
  ownerAuthOf: ownerAuthOfImpl,
  liveSocketByClientId: liveSocketByClientIdImpl,
  // seam: the owner proof for the Memda door. This module owns no CTM ws server, so the
  // closure is injected at boot (server/init/12.js: `(req) => ownerRestartPrincipal(req, { wss: S.wss })`)
  // -- the same dep-not-route seam as `inhibitorSurvivalProven` above. Absent => never the owner.
  restartOwnerPrincipal,
} = {}) {
  _deps = {
    updateState,
    getCurrentVersion,
    build,
    bootPairProtocol,
    readPairProtocol: typeof readPairProtocolImpl === 'function' ? readPairProtocolImpl : readOnDiskPairProtocol,
    spawn: typeof spawnImpl === 'function' ? spawnImpl : spawn,
    // See the seam comments in configure()'s parameter list. Absent a snapshot the door keeps
    // its previous contract (nothing refused) and every row still carries the verdict it computed.
    restartGuardSnapshot: typeof restartGuardSnapshotImpl === 'function' ? restartGuardSnapshotImpl : undefined,
    wss: wssImpl,
    ownerAuthOf: typeof ownerAuthOfImpl === 'function' ? ownerAuthOfImpl : undefined,
    liveSocketByClientId: typeof liveSocketByClientIdImpl === 'function' ? liveSocketByClientIdImpl : undefined,
    updateStateIsStale,
    refreshUpdateState,
    telemetry,
    memdaSupervisor,
    resolveWorktreeApiCwd,
    worktreeJsonHeaders,
    validGitRef,
    runWorktreeWorkerOp,
    invalidateWorktreeCaches,
    installRoot,
    // See the seam's comment in configure()'s parameter list.
    inhibitorSurvivalProven: typeof inhibitorSurvivalProven === 'function' ? inhibitorSurvivalProven : undefined,
    // The owner proof seam. Absent => every request is a non-owner (fail closed).
    restartOwnerPrincipal: typeof restartOwnerPrincipal === 'function' ? restartOwnerPrincipal : undefined,
    // Machine-aware by construction. The route below stays the plain
    // dispatch shape worktree-create-job-log.test.js pins — the remote-machine decision lives in
    // this wrapper, so a request naming a remote box creates the worktree ON the box and every
    // other request (no `machine`, or `machine` = this instance) is the unmodified local handler.
    // The
    // AVAILABILITY PROBE becomes machine-routable — the same wrapper, on the same dep-not-route
    // seam as the create below. A probe that omits `machine` is judged by THIS process's
    // filesystem, so a box-local path typed against a selected box was gated by the hub's view
    // (the incident's precondition). The route string must match a PROXIED_ROUTES entry exactly
    // (`GET /api/worktrees`, lib/remote-machine-proxy.js): a mismatch falls through silently and
    // the hub answers locally again, which is the bug.
    apiListWorktrees: machineRouted('GET /api/worktrees', apiListWorktrees),
    apiCreateWorktree: machineRoutedCreateWorktree(apiCreateWorktree),
    // An async create on a box returns the BOX's job id, so its poll and cancel follow it.
    apiCancelWorktreeCreateJob: machineRouted('POST /api/worktrees/create-jobs/:id/cancel', apiCancelWorktreeCreateJob),
    apiGetWorktreeCreateJob: machineRouted('GET /api/worktrees/create-jobs/:id', apiGetWorktreeCreateJob),
    apiSyncWorktree,
    apiSyncAllWorktrees,
    apiWorktreeInventory,
    apiDeleteBranches,
    apiCleanupWorktrees,
    apiAdoptBranch,
    apiRemoveWorktree,
    projectRoot,
  };
}

async function apiUpdatesCheck(req, res, url) {
  const { updateState, getCurrentVersion, updateStateIsStale, refreshUpdateState, telemetry } = _deps;
  updateState.currentVersion = getCurrentVersion();
  const refresh = url?.searchParams?.get('refresh') === '1';
  if (refresh || updateStateIsStale()) {
    await refreshUpdateState(refresh ? 'api_refresh' : 'api_stale');
  }
  trackUpdateTelemetry(telemetry, 'api_check', {
    source: 'api',
    currentVersion: updateState.currentVersion,
    latestVersion: updateState.latestVersion,
    updateAvailable: updateState.updateAvailable,
    result: updateState.updateAvailable ? 'available' : 'up_to_date',
  });
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(updateState));
}

// ── Update apply ─────────────────────────────────────────
//
// The UI shows the version it last got from /api/updates/check and posts it back here; the installer
// then runs at EXACTLY that version — never a floating npm dist-tag (`latest`), a range (`^1.2.3`)
// or any other moving ref, and never a version this server's own update state did not report.
// Because the value must EQUAL updateState.latestVersion, the optional prerelease suffix is accepted
// only when the version the server displayed carries one.
const EXACT_UPDATE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

// null → the request may proceed; otherwise the refusal to answer with (and NEVER a spawn).
function updateApplyRefusal(requested, latest) {
  const shown = typeof requested === 'string' ? requested : JSON.stringify(requested === undefined ? null : requested);
  if (typeof requested !== 'string' || !EXACT_UPDATE_VERSION.test(requested)) {
    return {
      status: 400,
      code: 'update_version_invalid',
      error: `The update request must name the exact version to install as a strict X.Y.Z version; got ${shown}.`,
    };
  }
  if (typeof latest !== 'string' || requested !== latest) {
    return {
      status: 409,
      code: 'update_version_mismatch',
      error: `The update request named ${shown}, but this server's last update check reported ${JSON.stringify(latest === undefined ? null : latest)}. Re-check for updates and try again.`,
    };
  }
  return null;
}

// Bounded read of the apply request body. A missing, oversized, unreadable or non-JSON body resolves
// to null — no version was confirmed, so updateApplyRefusal refuses it (400) and nothing is spawned.
function readUpdateApplyBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let bytes = 0;
    let settled = false;
    const settle = (value) => { if (!settled) { settled = true; resolve(value); } };
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      bytes += buf.length;
      if (bytes > 4096) {
        try { req.destroy(); } catch { /* expected: the socket is already gone; the refusal is what matters */ }
        settle(null);
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => settle(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => settle(null));
  });
}

function updateApplyVersion(rawBody) {
  if (typeof rawBody !== 'string' || !rawBody.trim()) return null;
  try {
    const parsed = JSON.parse(rawBody);
    return parsed && typeof parsed === 'object' ? parsed.version : null;
  } catch {
    return null; /* expected: a body that is not JSON carries no version to confirm */
  }
}

function apiUpdatesApply(req, res) {
  readUpdateApplyBody(req).then((rawBody) => runUpdateApply(req, res, rawBody));
}

function runUpdateApply(req, res, rawBody) {
  const { updateState, telemetry, installRoot } = _deps;
  const current = updateState.currentVersion;
  const latest = updateState.latestVersion;
  trackUpdateTelemetry(telemetry, 'apply_requested', {
    source: 'api',
    currentVersion: current,
    latestVersion: latest,
    updateAvailable: updateState.updateAvailable,
  });
  if (!updateState.updateAvailable) {
    trackUpdateTelemetry(telemetry, 'apply_ignored', {
      source: 'api',
      currentVersion: current,
      latestVersion: latest,
      updateAvailable: false,
      result: 'ignored',
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'up-to-date', version: current }));
    return;
  }

  // The request must confirm the exact version the UI displayed (which is this server's own
  // latest). Anything else is refused here, before the idempotency check and before any spawn.
  const requested = updateApplyVersion(rawBody);
  const refusal = updateApplyRefusal(requested, latest);
  if (refusal) {
    trackUpdateTelemetry(telemetry, 'apply_ignored', {
      source: 'api',
      currentVersion: current,
      latestVersion: latest,
      updateAvailable: true,
      result: 'error',
    });
    res.writeHead(refusal.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: false,
      error: refusal.error,
      code: refusal.code,
      requested: typeof requested === 'string' ? requested : null,
      latest: typeof latest === 'string' ? latest : null,
    }));
    return;
  }

  // Idempotent: if an apply is already running, don't spawn a second updater.
  if (updateState.applyStatus === 'running') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'updating', from: current, to: latest, alreadyRunning: true }));
    return;
  }

  updateState.applyStatus = 'running';
  updateState.applyError = null;
  updateState.applyStartedAt = new Date().toISOString();

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ status: 'updating', from: current, to: latest }));

  // Mark the background updater as failed so /api/updates/check surfaces it to the UI. On SUCCESS the
  // updater stops/restarts CTM (this process dies, so we never record success) — only the failure
  // path keeps this process alive, which is exactly what we need the UI to see and re-offer.
  const updateInstallRoot = installRoot;
  let applyFailureFinalized = false;
  const markApplyFailed = async (e, errorKind) => {
    if (applyFailureFinalized) return;
    applyFailureFinalized = true;
    const baseError = (e && e.message) ? e.message : String(e || 'updater failed');
    // When the spawned `npx create-memda@<version> update` exited nonzero, it may have left a
    // fresh <installRoot>/update-failed.json behind naming exactly why (step/reason/remediation)
    // — fold that into the surfaced error so the UI shows the real cause, not just "exited 1".
    let applyError = baseError;
    try {
      applyError = await foldUpdateFailedIntoApplyError(updateInstallRoot, baseError);
    } catch { /* expected: best-effort — the fold-in must never mask the original updater error */ }
    updateState.applyStatus = 'failed';
    updateState.applyError = applyError;
    try {
      trackUpdateTelemetry(telemetry, 'apply_spawn_error', {
        source: 'api',
        currentVersion: current,
        latestVersion: latest,
        errorKind: errorKind || updateTelemetryErrorKind(e),
        result: 'error',
      });
    } catch { /* expected: best-effort telemetry must not reject an event-listener promise */ }
  };

  // Run update in background — npx create-memda@<that exact version> update handles stop/update/
  // restart (`latest` is the version the request confirmed, so argv can never widen the
  // install to a moving ref).
  // Capture output to a log so a failed upgrade is diagnosable (instead of silently discarded).
  let stdio = 'ignore';
  let logFd = null;
  try {
    const logPath = path.join(os.tmpdir(), 'ctm-update-apply.log');
    logFd = fs.openSync(logPath, 'a');
    stdio = ['ignore', logFd, logFd];
  } catch { stdio = 'ignore'; }
  try {
    const spawnUpdate = _deps.spawn || spawn; // test seam; production configure() supplies the real spawn
    const child = spawnUpdate('npx', [`create-memda@${latest}`, 'update'], {
      cwd: updateInstallRoot,
      detached: true,
      stdio,
    });
    if (logFd !== null) { try { fs.closeSync(logFd); } catch { /* expected: the parent's copy of the log fd may already be closed; a close failure is harmless and must not throw out of the spawn path */ } }
    trackUpdateTelemetry(telemetry, 'apply_started', {
      source: 'api',
      currentVersion: current,
      latestVersion: latest,
      updateAvailable: true,
      result: 'started',
    });
    try { telemetry.trackFunnelStep?.('upgrade_apply_started', { latest }); } catch { /* expected: funnel telemetry is best-effort and must never break the apply path */ }
    child.on('error', (e) => { void markApplyFailed(e); });
    // A non-zero exit while THIS process is still alive means the updater bailed before
    // restarting CTM — surface it. (code === 0 → updater is proceeding to restart CTM.)
    child.on('exit', (code, signal) => {
      if (code && code !== 0) void markApplyFailed(new Error(`updater exited with code ${code}`), 'nonzero_exit');
      else if (signal) void markApplyFailed(new Error(`updater killed by signal ${signal}`), 'signal');
    });
    child.unref();
  } catch (e) {
    if (logFd !== null) { try { fs.closeSync(logFd); } catch { /* expected: the parent's copy of the log fd may already be closed; a close failure is harmless and must not throw out of the spawn path */ } }
    void markApplyFailed(e);
  }
}

function apiUpdatesTelemetry(req, res) {
  const { telemetry } = _deps;
  const chunks = [];
  let bytes = 0;
  req.on('data', (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    bytes += buf.length;
    if (bytes > 4096) { req.destroy(); return; }
    chunks.push(buf);
  });
  req.on('end', () => {
    try {
      const body = Buffer.concat(chunks).toString('utf8');
      const parsed = body ? JSON.parse(body) : {};
      const item = clientUpdateTelemetryEvent(parsed);
      if (item) {
        trackUpdateTelemetry(telemetry, item.event, item.details);
        try {
          // Each upgrade step is keyed by the version it offers, so a later upgrade counts again.
          const funnelOpts = { latest: item.details?.latest_version || '' };
          if (item.event === 'ui_prompt_shown') telemetry.trackFunnelStep?.('upgrade_prompt_shown', funnelOpts);
          if (item.event === 'ui_action') {
            if (item.details?.action === 'later' || item.details?.action === 'skip') {
              telemetry.trackFunnelStep?.('upgrade_prompt_dismissed', funnelOpts);
            }
            if (item.details?.action === 'apply') telemetry.trackFunnelStep?.('upgrade_apply_clicked', funnelOpts);
            if (item.details?.action === 'apply_started') telemetry.trackFunnelStep?.('upgrade_apply_started', funnelOpts);
          }
        } catch { /* expected: funnel telemetry is best-effort and must never fail the telemetry handler */ }
      }
      res.writeHead(item ? 200 : 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(item ? { ok: true } : { ok: false, error: 'invalid telemetry event' }));
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'invalid JSON' }));
    }
  });
}

// The CTM boot pair protocol, or null when this process has no usable value —
// unconfigured (a caller that does not thread the dep) or 0 (the JSON was unreadable at boot, see
// server/init/01.js). Both are "unknown", and the check fails OPEN on an unknown: refusing every Memda
// restart on a broken checkout would be a self-inflicted outage of the same shape this refusal
// exists to prevent. Only a KNOWN, positive boot value can be compared.
function _knownBootPairProtocol() {
  const boot = _deps.bootPairProtocol;
  return Number.isSafeInteger(boot) && boot > 0 ? boot : null;
}

// ── Memda restart door ─────────────────
// The Memda door's restart-inhibitor admission. The registry read itself is synchronous
// (lib/restart-inhibitors.js#listSync, the sync twin of #list), so the OVERWHELMINGLY common case --
// no live hold at all -- keeps this handler's synchronous contract: the supervisor is asked to restart
// in the same tick (tests/api-restart-memda-pair-protocol.test.js reads the response straight after the
// call). Only a live `build`-scoped hold needs the one async fact (the daemon's boot-vs-disk
// comparison), and it is resolved then.

/** The registry dir this instance reads. `CTM_RESTART_INHIBITOR_DIR` wins (tests pin it). */
function _inhibitorRegistryDir() {
  return restartInhibitors.registryDir({ env: process.env, dataDir: getDataDir() });
}

/**
 * The synchronous first pass: every LIVE registry entry, plus the invalid rows the door reports. A
 * caller with no live entry can be answered without any further read (nothing can cover).
 */
function _memdaInhibitorCandidates(dir) {
  const rows = restartInhibitors.listSync({ dir, now: Date.now() });
  return {
    invalid: rows.filter((row) => row.state === 'invalid').map((row) => ({ file: row.file, error: row.error })),
    live: rows.filter((row) => row.state === 'live' && Array.isArray(row.scopes)),
  };
}

/**
 * Memda door: "would a Memda spawned now load a different tree than the running daemon?" --
 * exactly the comparison lib/memda-supervisor.js#resolveBootAdoption (:2908-2925) decides on, read
 * through the supervisor's EXISTING status accessor rather than re-hashing the tree on the request
 * path. `code.stale` is the daemon's own `buildHash !== diskBuildHash` verdict
 * (packages/agent/lib/build-identity.js); both hashes are compared too for an older daemon reporting only one.
 * Anything unreadable is `buildChange = true`, which PROTECTS a declared reader rather than skipping
 * its hold.
 */
async function _memdaBuildChange() {
  try {
    const supervisor = _deps.memdaSupervisor;
    if (!supervisor || typeof supervisor.getStatusSnapshot !== 'function') return true;
    const status = await supervisor.getStatusSnapshot();
    const code = status && status.mcpMonitor && status.mcpMonitor.code;
    if (!code) return true;
    if (code.buildHash && code.diskBuildHash) return code.buildHash !== code.diskBuildHash;
    return code.stale === true;
  } catch (error) {
    /* expected: an unreadable supervisor status is buildChange=true -- protect the declared reader */
    void error;
    return true;
  }
}

/**
 * A session-tied hold yields to PROVEN host survival. This module owns no CTM session state, so
 * the evidence reader is a dep seam; absent, survival is UNPROVEN and the hold is honoured (the
 * conservative side -- a hold is never released on a reader this door cannot consult).
 */
function _memdaSurvivalProven(sessionId) {
  const reader = _deps.inhibitorSurvivalProven;
  if (typeof reader !== 'function') return false;
  try {
    return reader(String(sessionId)) === true;
  } catch (error) {
    /* expected: an unreadable survival probe is UNPROVEN -- never release a hold on a read failure */
    void error;
    return false;
  }
}

/**
 * Is this Memda restart request the owner's? The boot-injected closure wins when present (it
 * supplies `S.wss`); otherwise the shared predicate resolves the process ws server through
 * lib/restart-owner.js's own boot binding (bound by server/parts/52-restart-guard.js). Either way the
 * predicate never throws and fails closed, so a caller that never wired the seam is simply a
 * non-owner and the hold is honoured exactly as before.
 */
function _memdaOwnerPrincipal(req) {
  if (typeof _deps.restartOwnerPrincipal === 'function') {
    try {
      return _deps.restartOwnerPrincipal(req);
    } catch (error) {
      /* expected: a throwing owner seam fails closed -- the request is not the owner */
      void error;
      return null;
    }
  }
  return ownerRestartPrincipal(req, {
    wss: _deps.wss,
    ownerAuthOf: _deps.ownerAuthOf,
    liveSocketByClientId: _deps.liveSocketByClientId,
  });
}

/**
 * The async tail: only reached when at least one LIVE entry exists, because only then can anything
 * cover. Returns `{ covering, invalid, buildChange, recordedIds }` -- `recordedIds` is the waived id
 * list when a complete override was named, otherwise `null` (the caller refuses). Returns `null` when
 * nothing covers at all.
 */
async function _memdaInhibitorAdmission(candidates, overrideInhibitors, owner = null) {
  const buildChange = await _memdaBuildChange();
  if (candidates.invalid.length) {
    // An unreadable entry is reported ONCE per attempt and never holds on its own.
    console.error(`[restart] inhibitor registry entry invalid: ${candidates.invalid.map((row) => `${row.file}: ${row.error}`).join('; ')}`);
  }
  const covering = restartInhibitors.coveringSync({ kind: 'memda', buildChange }, {
    dir: _inhibitorRegistryDir(), now: Date.now(), survivalProven: _memdaSurvivalProven,
  });
  if (covering.length === 0) return null;
  // An OWNER press overrides every covering hold -- recorded, never refused. The
  // caller tells this admission whether the request is the owner's (from the server-owned predicate).
  if (owner) {
    return { covering, invalid: candidates.invalid, buildChange, recordedIds: covering.map((entry) => entry.id) };
  }
  return {
    covering,
    invalid: candidates.invalid,
    buildChange,
    recordedIds: inhibitorOverrideAccepted(covering, overrideInhibitors),
  };
}

// The session verdict for a
// non-owner Memda restart, computed with the SAME snapshot seam the CTM door uses (`_restartGuardSnapshot`,
// called the way apiRestartCtm calls it: `{ force }` from `?force=true`) -- but for the Memda door's OWN
// purpose (`purpose: 'memda'`). A Memda-only restart stops and respawns no CTM session process, so it must
// not inherit the CTM door's reasons: an approval/choice prompt, a revive, a pending create, a boot restore,
// or a CTM host whose survival is unproven do NOT block it. Only a session with a turn running right now
// (which may be mid a Memda tool call) does. The dispatcher (server/parts/52-restart-guard.js) turns
// `purpose: 'memda'` into `summarizeMemdaRestartGuard`; a caller/test that supplies a plain verdict
// function simply ignores the extra option and keeps its own contract. `blocked` is the RAW verdict
// (`blockingCount > 0`); `?force=true` is applied at the decision site (see apiRestartMemda), so every
// ledger row can record the real verdict AND the force that waived it. Fail OPEN on a missing or
// throwing snapshot: this door then behaves exactly as it did before -- it must not refuse a
// restart on a seam it could not read.
function _memdaSessionGuard(force) {
  const snapshot = _deps.restartGuardSnapshot;
  if (typeof snapshot !== 'function') return { blocked: false, blockers: [] };
  let verdict;
  try {
    verdict = snapshot({ force, purpose: 'memda' });
  } catch (error) {
    /* expected: an unreadable snapshot must never block a restart the door cannot prove is unsafe */
    void error;
    return { blocked: false, blockers: [] };
  }
  const blockers = Array.isArray(verdict?.blockers) ? verdict.blockers : [];
  return { blocked: Number(verdict?.blockingCount) > 0, blockers };
}

// The `?intent=<id>` attribution, validated against the intent store (lib/restart-intent.js).
// `readIntent` never throws (a missing/corrupt file reads as null), and only an id that names the LIVE
// intent is recorded -- a made-up value is dropped rather than written to the ledger. The id NEVER
// waives the session guard; it is attribution only.
function _memdaIntentId(reqUrl) {
  const raw = String(reqUrl.searchParams.get('intent') || '').trim();
  if (!raw) return null;
  let intent = null;
  try {
    intent = readIntent();
  } catch (error) {
    /* expected: a read fault is "no intent to attribute" -- never a reason to refuse the restart */
    void error;
    intent = null;
  }
  return intent && intent.id === raw ? raw : null;
}

async function apiRestartMemda(req, res) {
  const reqUrl = new URL(req.url, 'http://localhost');
  const force = reqUrl.searchParams.get('force') === 'true';
  // The session verdict and the owner predicate are computed ONCE, before any
  // row is written, so EVERY ledger row this handler appends carries the verdict that was actually
  // computed (the earlier rows hard-coded `{blocked:false}`). The block/kill DECISION still happens
  // after guardApiRestart accepts and after the pair-protocol and inhibitor checks below.
  const guard = _memdaSessionGuard(force);
  const intentId = _memdaIntentId(reqUrl);
  // The SHARED owner predicate (lib/restart-owner.js) -- never a second owner check here. It
  // fails closed (a throwing dep is never the owner), so a caller that cannot be proven is guarded.
  // One owner proof for the whole handler, through its
  // boot-injected seam (or the shared predicate with this module's test seams).
  const principal = _memdaOwnerPrincipal(req) || { owner: false, reason: 'no_owner_proof' };
  let acceptedRequester = null;
  // Same requester enforcement as apiRestartCtm; memdaSupervisor.apiRestart
  // itself writes no restart-ledger entry today (only a lifecycle 'kill' event),
  // so the accepted-path ledger entry is appended here, in the thin handler.
  if (guardApiRestart(req, res, reqUrl, {
    build: _deps.build, // threaded from server.js's _bootBuildSha via configure()
    onAccept: (requester) => {
      acceptedRequester = requester;
      appendRestartLedgerEntry({
        method: 'api',
        requester,
        reason: 'memda_restart',
        force,
        guardVerdict: { blocked: guard.blocked, blockers: guard.blockers },
        build: _deps.build,
        // An intent-attributed restart names the intent; attribution only.
        ...(intentId ? { request: { intentId } } : {}),
      });
    },
  })) return;
  // The Memda/CTM skew guard: a Memda-only restart puts Memda
  // ahead of its running CTM, whose proxy predated the internal-caller proof, so every box memory
  // read 403'd. A CTM boot re-spawns Memda by build hash, so the remedy for a skew is a CTM
  // restart: refuse here, kill nothing.
  const disk = _deps.readPairProtocol();
  const boot = _knownBootPairProtocol();
  if (!disk.ok) {
    // Fail OPEN: the file is checked-in; its absence is a broken checkout, and refusing every
    // Memda restart on a packaging bug would be worse than the skew it cannot prove. Reported once
    // per process, and by tests/ctm-memda-pair-protocol.test.js's snapshot on the real tree.
    if (!_pairProtocolUnreadableLogged) {
      _pairProtocolUnreadableLogged = true;
      console.error('[memda] pair protocol unreadable (reason=pair_protocol_unreadable)');
    }
  } else if (boot !== null && disk.version > boot) {
    // The accepted-path row above already ran (guardApiRestart's onAccept); append the refusal so
    // the ledger tells the truth about what this request did.
    appendRestartLedgerEntry({
      method: 'api',
      requester: acceptedRequester,
      reason: 'memda_restart_refused_pair_protocol',
      force,
      guardVerdict: { blocked: guard.blocked, blockers: guard.blockers },
      build: _deps.build,
      ...(intentId ? { request: { intentId } } : {}),
    });
    res.writeHead(409, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      ok: false,
      code: 'ctm_restart_required',
      ctm_pair_protocol: boot,
      memda_pair_protocol: disk.version,
      next: 'bash packages/ctm/bin/restart-ctm.sh (a CTM boot replaces Memda)',
    }));
  }
  // The owner proof, from the same server-owned predicate the CTM door uses. The dep
  // supplies `S.wss`; absent (a caller/test that never wired it) => never the owner (fail closed).
  const owner = principal && principal.owner === true && principal.via ? { via: principal.via } : null;
  // The inhibitor admission. Nothing can cover unless a LIVE entry exists, so the
  // common case (no hold) runs SYNCHRONOUSLY through to the supervisor below, unchanged.
  const candidates = _memdaInhibitorCandidates(_inhibitorRegistryDir());
  if (candidates.live.length > 0) {
    const admission = await _memdaInhibitorAdmission(candidates, parseOverrideInhibitors(reqUrl.searchParams), owner);
    if (admission) {
      if (owner) {
        // The owner's press overrides every covering hold -- recorded (the override row, with
        // the owner licence) and never refused. Same row reason as the explicit-override path, so a
        // reader sees "the hold was overridden" either way; `ownerOverride` says it was the owner.
        appendRestartLedgerEntry({
          method: 'api',
          requester: acceptedRequester,
          reason: 'memda_restart_inhibitor_overridden',
          force,
          guardVerdict: { blocked: guard.blocked, blockers: guard.blockers },
          build: _deps.build,
          request: { inhibitorsOverridden: admission.recordedIds },
          ownerOverride: ownerOverrideRecord({ via: owner.via, inhibitors: admission.recordedIds }),
        });
      } else if (admission.recordedIds) {
        // The override is ledgered with the requester -- an excepted restart is never silent.
        appendRestartLedgerEntry({
          method: 'api',
          requester: acceptedRequester,
          reason: 'memda_restart_inhibitor_overridden',
          force,
          guardVerdict: { blocked: guard.blocked, blockers: guard.blockers },
          build: _deps.build,
          request: { ...(intentId ? { intentId } : {}), inhibitorsOverridden: admission.recordedIds },
        });
      } else {
        appendRestartLedgerEntry({
          method: 'api',
          requester: acceptedRequester,
          reason: 'memda_restart_refused_inhibited',
          force,
          guardVerdict: { blocked: guard.blocked, blockers: guard.blockers },
          build: _deps.build,
          request: { ...(intentId ? { intentId } : {}), inhibitorIds: admission.covering.map((entry) => entry.id) },
        });
        res.writeHead(409, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(inhibitorRefusalBody({
          covering: admission.covering,
          invalid: admission.invalid,
          buildChange: admission.buildChange,
          restartId: null,
        })));
      }
    }
  }
  // The NON-owner session guard. An OWNER request always runs, whole (a restart a user
  // asked for is never blocked) -- but its ledger row above
  // already records the real verdict, so a warning about the interrupted sessions is visible. A
  // non-owner request is refused when the gate is blocked and `?force=true` was not passed; the
  // refusal kills nothing and is ledgered with the real verdict. `?intent=<id>` is likewise a
  // non-owner request (the helper only calls once the gate is idle) and does not waive the guard.
  if (!principal.owner && guard.blocked && !force) {
    appendRestartLedgerEntry({
      method: 'api',
      requester: acceptedRequester,
      reason: 'memda_restart_refused_sessions',
      force,
      guardVerdict: { blocked: true, blockers: guard.blockers },
      build: _deps.build,
      ...(intentId ? { request: { intentId } } : {}),
    });
    // The field names are the CTM door's own 409 (`blocking_sessions`, `blockers`), so a caller that
    // already understands the CTM refusal understands this one.
    res.writeHead(409, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      ok: false,
      code: 'active_sessions_would_be_interrupted',
      blockers: guard.blockers.slice(0, 10),
      blocking_sessions: guard.blockers.slice(0, 10),
    }));
  }
  return _deps.memdaSupervisor.apiRestart(req, res);
}

async function apiPruneWorktrees(req, res) {
  const { resolveWorktreeApiCwd, worktreeJsonHeaders, runWorktreeWorkerOp, invalidateWorktreeCaches, projectRoot } = _deps;
  const reqUrl = new URL(req.url, 'http://localhost');
  const cwd = await resolveWorktreeApiCwd(res, reqUrl.searchParams.get('cwd') || projectRoot, worktreeJsonHeaders);
  if (!cwd) return;
  runWorktreeWorkerOp('pruneGhosts', { cwd }, { timeoutMs: 120_000 }).then(result => {
      invalidateWorktreeCaches(cwd);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...result }));
  }).catch(e => {
    res.writeHead(e.statusCode || 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  });
}

function apiRecoverDetached(req, res) {
  const { resolveWorktreeApiCwd, worktreeJsonHeaders, runWorktreeWorkerOp, invalidateWorktreeCaches } = _deps;
  const chunks = [];
  let bytes = 0;
  req.on('data', chunk => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    bytes += buf.length;
    if (bytes > 1e6) { req.destroy(); return; }
    chunks.push(buf);
  });
  req.on('end', async () => {
    try {
      const body = Buffer.concat(chunks).toString('utf8');
      const { name, path: reqPath, worktreePath, cwd: reqCwd } = JSON.parse(body);
      const requestedPath = reqPath || worktreePath || '';
      if (!name && !requestedPath) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'worktree name or path required' }));
      }
      if (name && typeof name !== 'string') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid worktree name' }));
      }
      if (name && !requestedPath && !/^[a-zA-Z0-9_-]+$/.test(name)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid worktree name' }));
      }
      if (requestedPath && typeof requestedPath !== 'string') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid worktree path' }));
      }
      const cwd = await resolveWorktreeApiCwd(res, reqCwd, worktreeJsonHeaders);
      if (!cwd) return;
      runWorktreeWorkerOp('recoverWorktree', {
        cwd,
        selector: { name, path: requestedPath },
      }, { timeoutMs: 120_000 }).then(result => {
        invalidateWorktreeCaches(cwd);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      }).catch(e => {
        res.writeHead(e.statusCode || 500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    }
  });
}

function apiCreatePR(req, res) {
  const { resolveWorktreeApiCwd, worktreeJsonHeaders, validGitRef, runWorktreeWorkerOp } = _deps;
  const chunks = [];
  let bytes = 0;
  req.on('data', chunk => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    bytes += buf.length;
    if (bytes > 1e6) { req.destroy(); return; }
    chunks.push(buf);
  });
  req.on('end', async () => {
    try {
      const body = Buffer.concat(chunks).toString('utf8');
      const { name, base, title, body: prBody, cwd: reqCwd } = JSON.parse(body);
      if (!name || !validGitRef.test(name)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid branch name' }));
      }
      if (base && !validGitRef.test(base)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid base branch' }));
      }
      const cwd = await resolveWorktreeApiCwd(res, reqCwd, worktreeJsonHeaders);
      if (!cwd) return;
      runWorktreeWorkerOp('pushAndCreatePR', {
        cwd,
        branch: name,
        options: { base: base || 'main', title, body: prBody },
      }, { timeoutMs: 180_000 }).then(result => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      }).catch(e => {
        const status = e.code === 'NO_REMOTE' ? 412 : (e.statusCode || 500);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message, code: e.code || null }));
      });
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    }
  });
}

function apiMergeWorktree(req, res) {
  const { resolveWorktreeApiCwd, worktreeJsonHeaders, validGitRef, runWorktreeWorkerOp, invalidateWorktreeCaches } = _deps;
  const chunks = [];
  let bytes = 0;
  req.on('data', chunk => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    bytes += buf.length;
    if (bytes > 1e6) { req.destroy(); return; }
    chunks.push(buf);
  });
  req.on('end', async () => {
    try {
      const body = Buffer.concat(chunks).toString('utf8');
      const { name, strategy, cwd: reqCwd } = JSON.parse(body);
      if (!name || !validGitRef.test(name)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid branch name' }));
      }
      if (strategy && !['squash', 'no-ff', 'ff'].includes(strategy)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid merge strategy. Use: squash, no-ff, or ff' }));
      }
      const cwd = await resolveWorktreeApiCwd(res, reqCwd, worktreeJsonHeaders);
      if (!cwd) return;

      runWorktreeWorkerOp('mergeWorktree', {
        cwd,
        branch: name,
        targetBranch: 'main',
        strategy,
      }, { timeoutMs: 180_000 }).then(result => {
        if (result.conflicts) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Merge would have conflicts. Resolve manually.' }));
          return;
        }
        if (result && result.merged !== undefined) {
          invalidateWorktreeCaches(cwd);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ...result }));
        }
      }).catch(e => {
        res.writeHead(e.statusCode || 500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    }
  });
}

function apiFinishWorktree(req, res) {
  const { resolveWorktreeApiCwd, worktreeJsonHeaders, validGitRef, runWorktreeWorkerOp, invalidateWorktreeCaches } = _deps;
  const chunks = [];
  let bytes = 0;
  req.on('data', chunk => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    bytes += buf.length;
    if (bytes > 1e6) { req.destroy(); return; }
    chunks.push(buf);
  });
  req.on('end', async () => {
    try {
      const body = Buffer.concat(chunks).toString('utf8');
      const payload = JSON.parse(body || '{}');
      const name = String(payload.name || '').trim();
      const strategy = payload.strategy ? String(payload.strategy) : undefined;
      const worktreePath = typeof payload.worktreePath === 'string' ? payload.worktreePath : '';
      if (!name || !validGitRef.test(name)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid branch name' }));
      }
      if (strategy && !['squash', 'no-ff', 'ff'].includes(strategy)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid merge strategy. Use: squash, no-ff, or ff' }));
      }
      const cwd = await resolveWorktreeApiCwd(res, payload.cwd, worktreeJsonHeaders);
      if (!cwd) return;
      runWorktreeWorkerOp('finishWorktree', {
        cwd,
        branch: name,
        options: {
          strategy,
          worktreePath,
          commitDirty: payload.commitDirty !== false,
        },
      }, { timeoutMs: 180_000 }).then(result => {
        invalidateWorktreeCaches(cwd);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ...result }));
      }).catch(e => {
        const status = e && e.code === 'MERGE_CONFLICTS' ? 409 : (e.statusCode || 500);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    }
  });
}

// The [worktree-job] log lines moved back to their single state chokepoint
// (server.js _recordWorktreeCreateJobProgress):
// this file's response-body observer only saw the two dispatch routes, so the GET poll route
// and every transition it did not happen to answer went unlogged. Dispatch-only again.

// Remote-machine routing for
// POST /api/worktrees/create. The decision is made BEFORE the local handler, so a request naming a
// remote box has its worktree created ON the box (the returned path is box-local, which is exactly
// what the caller then passes as the session cwd) — and a request with no `machine`, or one naming
// THIS instance, falls through to the injected apiCreateWorktree unchanged.
//
// It wraps the DEP rather than the route on purpose: worktree-create-job-log.test.js pins the
// dispatch shape (`handler: (req, res) => _deps.apiCreateWorktree(req, res),`) and asserts no
// response-observer came back to this file — so the routing belongs on the handler it dispatches
// to, not on the registration line.
//
// This is the only one of the four routes this file owns; the other three are answered by
// the lead's one-line hook in server.js's apiGetProjects/apiPathStatus/apiPathSuggest (same module,
// same contract) — so this file proves the wiring, and the integration test drives the other three
// through lib/remote-machine-proxy.js directly.
function machineRouted(route, localHandler) {
  return function apiWorktreeMachineRouted(req, res) {
    const remoteMachineProxy = require('../remote-machine-proxy');
    if (!remoteMachineProxy.isMachineRouted(req, null)) return localHandler(req, res);
    return remoteMachineProxy.maybeProxyMachineRequest(req, res, null, { route })
      .then((handled) => (handled ? undefined : localHandler(req, res)));
  };
}

function machineRoutedCreateWorktree(localHandler) {
  return machineRouted('POST /api/worktrees/create', localHandler);
}

function register() {
  registerApiRoutes('worktrees', [
    { method: 'GET', path: '/api/updates/check', handler: apiUpdatesCheck },
    { method: 'POST', path: '/api/updates/apply', handler: apiUpdatesApply },
    { method: 'POST', path: '/api/updates/telemetry', handler: apiUpdatesTelemetry },
    { method: 'POST', path: '/api/restart/memda', handler: apiRestartMemda },
    { method: 'POST', path: '/api/worktrees/merge', handler: apiMergeWorktree },
    { method: 'POST', path: '/api/worktrees/finish', handler: apiFinishWorktree },
    { method: 'POST', path: '/api/worktrees/prune', handler: apiPruneWorktrees },
    { method: 'POST', path: '/api/worktrees/create-pr', handler: apiCreatePR },
    { method: 'POST', path: '/api/worktrees/recover-detached', handler: apiRecoverDetached },
    { method: 'GET', path: '/api/worktrees', handler: (req, res) => _deps.apiListWorktrees(req, res) },
    {
      method: 'POST',
      path: '/api/worktrees/create',
      handler: (req, res) => _deps.apiCreateWorktree(req, res),
    },
    {
      method: 'POST',
      regex: /^\/api\/worktrees\/create-jobs\/([^/]+)\/cancel$/,
      handler: (req, res) => _deps.apiCancelWorktreeCreateJob(req, res),
    },
    {
      method: 'GET',
      prefix: '/api/worktrees/create-jobs/',
      handler: (req, res) => _deps.apiGetWorktreeCreateJob(req, res),
    },
    { method: 'POST', path: '/api/worktrees/sync', handler: (req, res) => _deps.apiSyncWorktree(req, res) },
    { method: 'POST', path: '/api/worktrees/sync-all', handler: (req, res) => _deps.apiSyncAllWorktrees(req, res) },
    { method: 'GET', path: '/api/worktrees/inventory', handler: (req, res) => _deps.apiWorktreeInventory(req, res) },
    { method: 'POST', path: '/api/worktrees/branches/delete', handler: (req, res) => _deps.apiDeleteBranches(req, res) },
    { method: 'POST', path: '/api/worktrees/cleanup', handler: (req, res) => _deps.apiCleanupWorktrees(req, res) },
    { method: 'POST', path: '/api/worktrees/adopt', handler: (req, res) => _deps.apiAdoptBranch(req, res) },
    {
      // Generic catch-all: DELETE /api/worktrees/:name — must stay a prefix
      // scan (not exact) since it takes any worktree name; exact routes
      // above (e.g. '/api/worktrees/create') are checked first by the
      // router's Map lookup regardless of insertion order, so no method
      // collision is possible with the specific POST/GET routes above.
      method: 'DELETE',
      prefix: '/api/worktrees/',
      handler: (req, res) => _deps.apiRemoveWorktree(req, res),
    },
  ]);
}

// The Memda door's session guard and owner-socket source, wired after configure() from
// server/init/14.js (init/12.js is at the 1,500-line cap). Sets only these two seams; called before
// configure() it is a no-op, so a test that passes them to configure() directly is unaffected.
function configureRestartDoor({ restartGuardSnapshot, wss } = {}) {
  if (!_deps) return;
  _deps.restartGuardSnapshot = typeof restartGuardSnapshot === 'function' ? restartGuardSnapshot : undefined;
  _deps.wss = wss;
}

module.exports = { configure, configureRestartDoor, register, apiRestartMemda, apiUpdatesApply };
