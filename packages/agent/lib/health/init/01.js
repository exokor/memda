'use strict';
const S = require('../state');
const pproviderStatus = require('../parts/01-provider-status');
const pbrainQuery = require('../parts/02-brain-query');
const SCHEDULER_RECENT_TICK_MAX_AGE_MS = 30_000;
const CODE_VERSION_CACHE_TTL_MS = 60_000;



// Memda's ONE health/readiness surface.
//
// Folds the four former modules into one file, verbatim except for name collisions:
//   lib/service-health.js     → dependency status  (provider/skill/integration alerts → level/title)
//   lib/service-readiness.js  → readiness          (event-loop / runtime / brain-writer / alerts → ok|degraded|blocked)
//   lib/runtime-health.js     → liveness ledger    (in-memory operation timings, /healthz-adjacent diagnostics)
//   lib/healthz-readiness.js  → deps manifest      (deps-doctor report, cached, never-throw, async fs)
//   (new)                     → composeHealthz()   (the pure /healthz answer — key order is the wire contract)
// The four legacy paths remain as thin re-exports so no requirer moves; brain.js and
// lib/scheduler.js are among them, which is why composeHealthz() is PURE: this module must never require
// scheduler / process-liveness / the governor (scheduler.js → runtime-health → health.js →
// scheduler.js would be a cycle). server.js gathers the in-memory inputs and passes them in.
//
// Renames (legacy name → here): service-readiness DEFAULTS → READINESS_DEFAULTS;
// runtime-health snapshot → runtimeSnapshot, _resetForTests → _resetRuntimeForTests,
// module state → runtimeState. Behavior is unchanged — tests/service-health.test.js,
// tests/service-readiness.test.js, tests/runtime-health.test.js and
// tests-integration/healthz-readiness.test.js run against the re-exports, and
// tests-integration/healthz-shape-characterization.test.js pins the /healthz bytes.




{ const __split_t = require('../../../llm/provider-health-state'); S.providerStatusIssueId = __split_t.providerStatusIssueId; }
{ const __split_t = require('../../diagnostics-flags'); S.runtimeDiagnosticsEnabled = __split_t.runtimeDiagnosticsEnabled; } S.buildIdentity = require('../../build-identity'); // Eager load starts the one-shot build hash

// ---------------------------------------------------------------------------
// Dependency status — provider / skill / integration alert summary
// ---------------------------------------------------------------------------
S.TRANSIENT_PROVIDER_ISSUE_MAX_AGE_MS = 6 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Readiness — event-loop / runtime / brain-writer / alert reasons
// ---------------------------------------------------------------------------
S.READINESS_DEFAULTS = {
  eventLoopWarnMs: 200,
  eventLoopBlockedMs: 1000,
  eventLoopWarningFreshMs: 60 * 1000,
  eventLoopIncidentWarnFreshMs: 5 * 60 * 1000,
  eventLoopIncidentSevereFreshMs: 15 * 60 * 1000,
  runtimeActiveWarnMs: 30 * 1000,
  runtimeActiveBlockedMs: 2 * 60 * 1000,
  brainQueueWarnRatio: 0.8,
  transitionQuietMs: 30 * 1000,
};

S.ServiceReadinessTracker = class ServiceReadinessTracker {
  constructor(options = {}) {
    this.options = { ...S.READINESS_DEFAULTS, ...(options || {}) };
    this.lastSignature = '';
    this.lastTransitionAtMs = 0;
    this.sequence = 0;
  }

  snapshot(inputs = {}, options = {}) {
    const opts = { ...this.options, ...(options || {}) };
    const nowMs = pbrainQuery._number(opts.nowMs, Date.now());
    const readiness = pbrainQuery.buildServiceReadiness(inputs, { ...opts, nowMs });
    const signature = pbrainQuery._signature(readiness);
    const changed = signature !== this.lastSignature;
    if (changed) {
      this.lastSignature = signature;
      this.lastTransitionAtMs = nowMs;
      this.sequence += 1;
    }
    const stableForMs = this.lastTransitionAtMs ? Math.max(0, nowMs - this.lastTransitionAtMs) : 0;
    return {
      ...readiness,
      transition: {
        sequence: this.sequence,
        changed,
        stable_for_ms: stableForMs,
        quiet_ms: opts.transitionQuietMs,
        notify: changed || stableForMs >= opts.transitionQuietMs,
      },
    };
  }
};

S.defaultTracker = new S.ServiceReadinessTracker();

// ---------------------------------------------------------------------------
// Liveness ledger — in-memory operation timings (formerly runtime-health)
// ---------------------------------------------------------------------------


S.MAX_ACTIVE_AGE_MS = 60 * 60 * 1000;

S.runtimeState = {
  startedAt: Date.now(),
  sequence: 0,
  active: new Map(),
  byName: new Map(),
  recent: [],
};

// ---------------------------------------------------------------------------
// Deps manifest — deps-doctor's last report for /healthz's readiness.deps
// Mirrors lib/boot-preflight.js's defaultLiveDataDir resolution (that module doesn't
// export it) so the reader and the writer of deps-doctor-memda.json agree on the same
// directory, honoring MEMDA_LIVE_DATA_DIR for tests/dev.
// ---------------------------------------------------------------------------
// Readiness helpers for /healthz's `deps` field. Split out of
// server.js so the file-read + cache logic is unit-testable without booting
// the real HTTP server.
//
// Mirrors lib/boot-preflight.js's defaultLiveDataDir resolution (that module
// doesn't export it) so the reader and the writer of deps-doctor-memda.json
// agree on the same directory, honoring MEMDA_LIVE_DATA_DIR for tests/dev.


S.DEPS_CACHE_TTL_MS = 60 * 1000;


// Cache is keyed by resolved liveDataDir so tests that point
// MEMDA_LIVE_DATA_DIR at different fixture dirs never see a stale cache
// entry from a previous test/process env.
S._depsCache = new Map();

// ---------------------------------------------------------------------------
// The /healthz answer — ONE composition path (server.js gathers, this shapes)
// ---------------------------------------------------------------------------



// Project the governor's active leases onto
// /healthz.governor.active — capped at 20, longest-held first, each carrying ageMs
// so a caller can see WHO is holding heavy/dbHeavy capacity without a second call.


// ---------------------------------------------------------------------------
// Code-version staleness. `stale:true` means the runtime tree
// this process loaded differs from the tree on disk NOW (a restart would load
// different code). The sha pair (bootSha = this process's checkout at module load,
// headSha = the checkout's CURRENT HEAD, re-read at most once every 60s) is still
// read here — no `git` subprocess, plain file reads so /healthz never blocks on a
// spawn — but is reported only as `sha_moved` detail. It pairs with `schema.ahead`
// (this process's OWN db read) to tell an operator "restart" vs "someone else
// migrated the db under you".
// ---------------------------------------------------------------------------


// bootSha: this process's checkout at module load — the code generation actually
// RUNNING. Never re-read; a running process keeps old code even after `git pull`
// (Node module caching).
S.memoryRuntime = require('../../agent-memory-runtime'), S._bootSha = S.memoryRuntime.configureForHealth(pbrainQuery._readShaFromDir(S.__dirname)); // Stage 1 — record this boot identity (the bootstrap freezes the report; see the helper)
S._headShaCache = { sha: S._bootSha, at: Date.now() };
// The head sha the disk hash was last (re)computed for — a moved sha is the commit
// trigger for refreshDiskBuildHash; the MEMDA_CODE_HASH_REFRESH_MS cadence catches uncommitted edits.
S._lastHashedHeadSha = S._bootSha;
// Test seam only (opts.gitDir): a SEPARATE cache keyed by gitDir, so a test can
// point at a temp checkout without disturbing (or being served stale values by)
// this real process's own module-load bootSha/headSha cache above.
S._testGitDirCache = new Map();
S._headShaRefreshTimer = setInterval(() => pbrainQuery._refreshHeadShaCache(), CODE_VERSION_CACHE_TTL_MS);
if (typeof S._headShaRefreshTimer.unref === 'function') S._headShaRefreshTimer.unref();

S.__module.exports = {
  // Dependency status (legacy: lib/service-health.js)
  buildServiceHealth: pproviderStatus.buildServiceHealth,
  isStickyProviderIssue: pproviderStatus.isStickyProviderIssue,
  normalizedProviderIssue: pproviderStatus.normalizedProviderIssue,
  providerStatusMatchesIssue: pproviderStatus.providerStatusMatchesIssue,
  skillNameFromAlert: pproviderStatus.skillNameFromAlert,
  TRANSIENT_PROVIDER_ISSUE_MAX_AGE_MS: S.TRANSIENT_PROVIDER_ISSUE_MAX_AGE_MS,
  // Readiness (legacy: lib/service-readiness.js)
  READINESS_DEFAULTS: S.READINESS_DEFAULTS,
  ServiceReadinessTracker: S.ServiceReadinessTracker,
  buildServiceReadiness: pbrainQuery.buildServiceReadiness,
  getServiceReadiness: pbrainQuery.getServiceReadiness,
  // Liveness ledger (legacy: lib/runtime-health.js)
  beginOperation: pbrainQuery.beginOperation,
  endOperation: pbrainQuery.endOperation,
  recordOperation: pbrainQuery.recordOperation,
  runtimeSnapshot: pbrainQuery.runtimeSnapshot,
  _resetRuntimeForTests: pbrainQuery.resetRuntimeForTests,
  // Deps manifest (legacy: lib/healthz-readiness.js)
  readDepsReadiness: pbrainQuery.readDepsReadiness,
  resolveLiveDataDir: pbrainQuery.resolveLiveDataDir,
  _resetDepsCacheForTests: pbrainQuery._resetDepsCacheForTests,
  // The /healthz answer
  composeHealthz: pbrainQuery.composeHealthz,
  SCHEDULER_RECENT_TICK_MAX_AGE_MS,
  // Code-version staleness
  getCodeVersionStatus: pbrainQuery.getCodeVersionStatus,
  _resetCodeVersionCacheForTests: pbrainQuery._resetCodeVersionCacheForTests,
  _refreshHeadShaCache: pbrainQuery._refreshHeadShaCache, // Test seam — drives the SAME cache the production background timer writes
};