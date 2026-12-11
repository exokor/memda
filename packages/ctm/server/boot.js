'use strict';

// Strangler-fig
// extraction of three self-contained boot/background jobs that used to live inline in
// server.js — the npm-registry update checker, the auto-title background generator, and
// the (now-deprecated) startup_tasks session-ID healer. Behavior unchanged; only the
// ownership of the code moved. This module is require()-able standalone — see
// tests/boot-jobs.test.js, which requires it with stubbed deps and calls one exported
// function without touching a live DB or network.
//
// TDZ hazard (server.js:62848-class comment): every deps.* function below is a hoisted
// `function` declaration in server.js at the time createBootJobs() is actually called
// (near the former call site, after all of those declarations have run), so passing them
// as plain references here is safe — nothing here is read at server.js's own require-time.

const fs = require('node:fs');
const path = require('node:path');
const { createReadPoolBreaker } = require('../lib/readpool-breaker');
const { offthreadFallback } = require('../lib/resume-admission');
// The one
// predicate, the one prompt and the one pass live in lib/session-title/generator.js. Both names are
// re-exported below unchanged, because existing callers/tests import them from this module.
const { runTitlePass, TITLE_PAUSE_MS, isHumanPromptCandidate, cleanFirstMessage } = require('../lib/session-title/generator');

function readPackageVersion(pkgPath) {
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return pkg.version;
  } catch { return null; }
}

// Simple semver comparison: returns 1 if a > b, -1 if a < b, 0 if equal
function semverCompare(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

// isHumanPromptCandidate and cleanFirstMessage moved to lib/session-title/generator.js
// unchanged (the human-prompt gate moves into the generator module unchanged),
// so the generator, the boot job and the /api/sessions/generate-titles route share one predicate
// instead of two copies. Both are re-exported at the bottom of this file for existing callers.

// The zero-count pass result (lib/session-title/generator.js's shape) this job returns when it
// short-circuits on its own pause window or on a thrown error.
const EMPTY_TITLE_PASS = Object.freeze({ generated: 0, regenerated: 0, kept: 0, failed: 0, refused: 0, applied: [] });

function createBootJobs(deps) {
  const {
    installRoot, // path.join(__dirname, '..') from server.js — package.json lives here
    telemetry,
    trackUpdateTelemetry,
    updateTelemetryErrorKind,
    broadcastToAll,
    dbModule,
    isCtmInternalSession,
    callClaudeAsync,
    detachOwnerMutation, // server.js's _detachOwnerMutation
    inRestoreStorm, // server.js's _inRestoreStorm
    offthreadRead, // server.js's _offthreadRead
    env = process.env,
    logger = console,
  } = deps;

  function getCurrentVersion() {
    return readPackageVersion(path.join(installRoot, 'package.json'));
  }

  // --- Update checker ---
  // applyStatus tracks the background `create-memda update` spawned by /api/updates/apply so the UI
  // can detect a SILENT failure: the apply is fire-and-forget (responds before the updater finishes),
  // and on success the updater restarts CTM (this process dies). 'failed' is the case the UI must
  // catch — otherwise the user sees "restarting…" forever. 'idle' | 'running' | 'failed'.
  const updateState = { latestVersion: null, currentVersion: null, checkedAt: null, updateAvailable: false, error: null, applyStatus: 'idle', applyError: null, applyStartedAt: null };
  const UPDATE_CHECK_TTL_MS = 60 * 60 * 1000;
  let _updateCheckInFlight = null;

  async function checkForUpdates(source = 'scheduled') {
    updateState.currentVersion = getCurrentVersion();
    // CTM_DISABLE_UPDATE_CHECKS=1 (dev.sh, the render harness) disables the check for EVERY caller,
    // including GET /api/updates/check?refresh=1 the page sends after load -- not only server.js's
    // timers -- so an isolated instance never reads the public registry.
    if (env.CTM_DISABLE_UPDATE_CHECKS === '1') return updateState;
    trackUpdateTelemetry(telemetry, 'check_started', {
      source,
      currentVersion: updateState.currentVersion,
    });
    try {
      const resp = await fetch('https://registry.npmjs.org/create-memda/latest', {
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(10000),
      });
      if (!resp.ok) throw new Error(`npm registry returned ${resp.status}`);
      const data = await resp.json();
      updateState.latestVersion = data.version;
      updateState.checkedAt = new Date().toISOString();
      updateState.error = null;

      // Only notify if latest is strictly newer (not just different — avoids dev-build false positives)
      updateState.updateAvailable = !!(
        updateState.latestVersion && updateState.currentVersion &&
        semverCompare(updateState.latestVersion, updateState.currentVersion) > 0
      );
      trackUpdateTelemetry(telemetry, 'check_completed', {
        source,
        currentVersion: updateState.currentVersion,
        latestVersion: updateState.latestVersion,
        updateAvailable: updateState.updateAvailable,
        result: updateState.updateAvailable ? 'available' : 'up_to_date',
      });

      if (updateState.updateAvailable) {
        try { telemetry.trackFunnelStep?.('upgrade_available', { latest: updateState.latestVersion }); } catch {} // Keyed by the offered version
        trackUpdateTelemetry(telemetry, 'update_available', {
          source,
          currentVersion: updateState.currentVersion,
          latestVersion: updateState.latestVersion,
          updateAvailable: true,
        });
        broadcastToAll({
          type: 'update-available',
          currentVersion: updateState.currentVersion,
          latestVersion: updateState.latestVersion,
        });
        logger.log(`  Update available: v${updateState.currentVersion} -> v${updateState.latestVersion}`);
      }
    } catch (e) {
      updateState.error = e.message;
      trackUpdateTelemetry(telemetry, 'check_failed', {
        source,
        currentVersion: updateState.currentVersion,
        errorKind: updateTelemetryErrorKind(e),
        result: 'error',
      });
    }
    return updateState;
  }

  function updateStateIsStale() {
    const checkedAt = Date.parse(updateState.checkedAt || '');
    return !checkedAt || (Date.now() - checkedAt) > UPDATE_CHECK_TTL_MS;
  }

  async function refreshUpdateState(source) {
    if (_updateCheckInFlight) return _updateCheckInFlight;
    _updateCheckInFlight = checkForUpdates(source).finally(() => {
      _updateCheckInFlight = null;
    });
    return _updateCheckInFlight;
  }

  // --- Auto Title Generation ---
  // The pass pauses the WHOLE job for a systemic failure class — a rate limit, an auth
  // failure or an unavailable model would otherwise burn a per-session attempt on every row of the
  // batch. Per-session backoff (title_ai_attempts / title_ai_next_at) is the generator's job; this is
  // only the job-level window, and it replaced the old 1-hour global disable (one bad JSON reply
  // must not starve every other session).
  let _autoTitlePausedUntil = 0;
  let _autoTitlePauseReason = '';

  // The candidate query stays on compact metadata tables. It still runs on the read-pool worker to
  // keep cold-page I/O off the main event loop.
  const _AUTO_TITLE_READPOOL_TIMEOUT_MS = Math.max(2000, Number(env.CTM_AUTO_TITLE_READPOOL_TIMEOUT_MS) || 30000);
  const _autoTitleReadPoolBreaker = createReadPoolBreaker({
    degradeAfter: Math.max(1, Number(env.CTM_AUTO_TITLE_READPOOL_DEGRADE_AFTER) || 2),
    cooldownMs: Math.max(1000, Number(env.CTM_AUTO_TITLE_READPOOL_DEGRADE_COOLDOWN_MS) || 60000),
  });
  async function _titleCandidatesOffThread(payload) {
    return offthreadRead({
      breaker: _autoTitleReadPoolBreaker,
      op: 'titleCandidates',
      payload: { dbPath: dbModule.getDbPath(), ...payload },
      timeoutMs: _AUTO_TITLE_READPOOL_TIMEOUT_MS,
      onSuccess: (res) => (res && Array.isArray(res.rows) ? res.rows : []),
      // Best-effort: during the restore storm, skip the main-thread candidate scan and return
      // none — the auto-title scheduler simply re-runs a later cycle once the storm passes.
      onFail: () => offthreadFallback({
        inStorm: inRestoreStorm(),
        hasCached: false,
        cached: null,
        stormEmpty: [],
        mainCompute: () => [], // never the on-main candidate scan (calm or storm); the scheduler re-runs next cycle
      }),
    });
  }

  // --- one-shot agent-title backfill ---
  // Every row CTM already had a transcript for, but never an agent name for, gets one read of its
  // transcript tail (≤64 KiB, off the main thread, in the read pool) and one apply through
  // lib/agent-title-apply.js on the db-owner. Once per DB: the settings marker is written only
  // after a COMPLETE walk, so a run cut short by an unavailable pool resumes on the next boot
  // (already-named rows have left the candidate set by then, so the retry is cheap, not a redo).
  // Never blocks boot: it runs from the 'auto-title' scheduler job, behind the same
  // _canRunStartupMaintenance admission every other maintenance job uses.
  const AGENT_TITLE_BACKFILL_MARKER = 'agent_title_backfill_v1';
  const AGENT_TITLE_BACKFILL_TIMEOUT_MS = 30000;
  const AGENT_TITLE_BACKFILL_PAGE_ROWS = 20;
  // 40 pages = 800 rows in one boot's walk. Past that the run
  // leaves the marker unset and the remainder waits for the next boot rather than holding the job.
  const AGENT_TITLE_BACKFILL_MAX_PAGES = 40;
  // Deliberately NOT env-tunable (no new flag for a one-shot walk): unlike the auto-title job
  // above, this runs at most once per DB, so a dropped run costs one boot, not a steady state.
  const _agentTitleBackfillBreaker = createReadPoolBreaker({ degradeAfter: 3, cooldownMs: 60000 });

  /**
   * @returns {Promise<{skipped?: string, scanned?: number, applied?: number, pages?: number,
   *   marker?: string, error?: string}>} never throws — the caller is a title-generation job.
   */
  async function runAgentTitleBackfill() {
    // Dependency-injected seams (this module is require()-able standalone — see the header). A
    // harness that stubs dbModule/offthreadRead without the backfill surface simply skips.
    if (typeof offthreadRead !== 'function' || typeof dbModule?.getSetting !== 'function'
      || typeof dbModule?.setSetting !== 'function'
      || typeof dbModule?.applyAgentTitleBackfillRows !== 'function') {
      return { skipped: 'no_seam' };
    }
    try {
      const marker = String(dbModule.getSetting(AGENT_TITLE_BACKFILL_MARKER, '') || '');
      if (marker) return { skipped: 'done', marker };
      const skipIds = [];
      let scanned = 0;
      let applied = 0;
      let pages = 0;
      let complete = false;
      while (pages < AGENT_TITLE_BACKFILL_MAX_PAGES) {
        const page = await offthreadRead({
          breaker: _agentTitleBackfillBreaker,
          op: 'backfillAgentTitles',
          payload: { dbPath: dbModule.getDbPath(), limit: AGENT_TITLE_BACKFILL_PAGE_ROWS, skipIds },
          timeoutMs: AGENT_TITLE_BACKFILL_TIMEOUT_MS,
          onSuccess: (res) => (res && Array.isArray(res.rows) ? {
            rows: res.rows,
            scanned: Number(res.scanned) || res.rows.length,
            scannedIds: Array.isArray(res.scannedIds) ? res.scannedIds : [],
          } : null),
          onFail: () => null,
        });
        if (!page) return { skipped: 'read_pool_unavailable', scanned, applied, pages };
        pages += 1;
        scanned += page.scanned;
        if (page.rows.length) {
          const outcome = await detachOwnerMutation(
            'agent-title-backfill',
            () => dbModule.applyAgentTitleBackfillRows(page.rows),
          );
          applied += Number(outcome?.applied) || 0;
        }
        for (const id of page.scannedIds) skipIds.push(id);
        // A short page is the end of the walk; a page that scanned nothing cannot advance it.
        if (page.scanned < AGENT_TITLE_BACKFILL_PAGE_ROWS) { complete = true; break; }
        if (!page.scannedIds.length) break;
      }
      if (!complete) return { skipped: 'page_cap', scanned, applied, pages };
      // '<ISO time>:<applied>/<scanned>' — the marker's value is also the run's receipt.
      const value = `${new Date().toISOString()}:${applied}/${scanned}`;
      await detachOwnerMutation(
        'agent-title-backfill-marker',
        () => dbModule.setSetting(AGENT_TITLE_BACKFILL_MARKER, value),
      );
      logger.log(`[agent-title-backfill] scanned=${scanned} applied=${applied} pages=${pages}`);
      return { scanned, applied, pages, marker: value };
    } catch (error) {
      // REPORT: the marker stays unset, so the next boot's job run retries the walk.
      logger.warn('[agent-title-backfill] failed:', error.message);
      return { skipped: 'failed', error: error.message };
    }
  }

  // The generator's deps: every write goes through detachOwnerMutation (the same db-owner path this
  // job has always used), and the LLM seam is the injected callClaudeAsync — a thin wrapper over
  // S.callBackgroundLlm that this module's harness can stub (tests/boot-jobs.test.js).
  function _autoTitlePassDeps() {
    return {
      readPool: (op, payload) => _titleCandidatesOffThread(payload),
      dbOwner: {
        // The AI path is never a tier-1 writer: the flag the generator passes is pinned to the
        // literal `false` here (only the rename op and a client-titled create write rank 50).
        setSessionTitleNew: (id, title, _tierFlag, meta) => detachOwnerMutation('auto-generated-session-title', () => dbModule.setSessionTitleNew(id, title, false, meta)),
        setSessionTitleAiState: (id, state) => detachOwnerMutation('auto-title-ai-state', () => dbModule.setSessionTitleAiState(id, state)),
        setSessionTitleStatusNew: (id, status, reason) => detachOwnerMutation('auto-title-status', () => dbModule.setSessionTitleStatusNew(id, status, reason)),
      },
      callBackgroundLlm: callClaudeAsync,
      isCtmInternalSession,
      now: () => Date.now(),
      log: logger,
    };
  }

  async function runAutoTitleGeneration() {
    try {
      if (Date.now() < _autoTitlePausedUntil) return { ...EMPTY_TITLE_PASS, paused: _autoTitlePauseReason };
      // The one-shot agent-title backfill rides this job — it is this module's only
      // scheduler-registered body (lib/session-jobs.js 'auto-title', gated by
      // _canRunStartupMaintenance), so it inherits the existing background/maintenance admission
      // instead of competing with boot or the interactive lane. The settings marker makes every
      // later run a no-op, and a failure here never fails the title generation below.
      await runAgentTitleBackfill();

      // One pass — candidate read, eligibility, one LLM call, rank-gated writes and
      // per-session backoff all live in lib/session-title/generator.js. No CTM-side credential
      // preflight: a credential-less setup surfaces as a classified failure.
      const result = await runTitlePass(_autoTitlePassDeps());
      if (result && result.paused) {
        _autoTitlePauseReason = result.paused;
        _autoTitlePausedUntil = Date.now() + (TITLE_PAUSE_MS[result.paused] || 0);
        logger.warn(`[auto-titles] paused for ${Math.round((TITLE_PAUSE_MS[result.paused] || 0) / 60000)} min:`, result.paused);
      } else {
        _autoTitlePauseReason = '';
        _autoTitlePausedUntil = 0;
      }
      return result;
    } catch (e) {
      // REPORT: the scheduler re-runs next cycle; a throw here must not kill the job loop.
      logger.warn('[auto-titles] pass failed:', String(e && e.message).slice(0, 100));
      return { ...EMPTY_TITLE_PASS };
    }
  }

  // --- Session ID Healer ---
  // Deprecated compatibility hook. Provider identity now belongs to agent_sessions,
  // not startup_tasks; background jobs must not invent mappings from live PTY
  // state or nearby JSONL files.
  async function healStartupTaskSessionIds() {
    try {
      // startup_tasks is CORE — flip-aware handle (post-flip PRAGMA on base sees no such table).
      const db = dbModule.getDomainDb('core');
      const cols = new Set(db.prepare('PRAGMA table_info(startup_tasks)').all().map(c => c.name));
      const hasLegacyIdentity = cols.has('agent_session_id') || cols.has('claude_session_id');
      return { skipped: hasLegacyIdentity ? 'deprecated-startup-identity' : 'no-startup-identity-columns' };
    } catch (e) {
      logger.error('[session-healer] Error:', e.message);
      return { error: e.message };
    }
  }

  return {
    getCurrentVersion,
    readPackageVersion,
    updateState,
    checkForUpdates,
    updateStateIsStale,
    refreshUpdateState,
    runAutoTitleGeneration,
    runAgentTitleBackfill, // Also exposed so a resume/repair path can re-walk on demand
    AGENT_TITLE_BACKFILL_MARKER,
    healStartupTaskSessionIds,
  };
}

module.exports = { createBootJobs, readPackageVersion, semverCompare, isHumanPromptCandidate, cleanFirstMessage };
