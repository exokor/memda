'use strict';

// The bounded wait for the MCP gateway (:3458) and Memda (:3457) to answer
// before codex is spawned. It used to live INSIDE the launch-plan worker with maxWaitMs
// before codex is spawned. It used to live INSIDE the launch-plan worker with maxWaitMs equal
// to the pool's own request timeout (15 s vs 15 s), so a down gateway always produced a pool
// timeout, retired the worker slot, and failed the launch before the fail-open
// ("mcp degraded at launch") could run. The worker now does exactly one probe round
// (lib/launch-plan-worker.js) and reports it as `plan.maintenance.codexHealth.mcpReadinessGate`;
// this module owns the wait, on the main thread (cheap HTTP probes, no pool slot), with its
// own deadline, and is called from server.js between plan-ready and spawn.
//
// Why codex must wait at all: codex connects its MCP servers once at startup and never
// reconnects, so spawning
// into a blackout loses Memda tools for the session's whole life.
//
// Pure DI: production callers pass no probes/now/sleep and get the health module's default
// 300 ms HTTP probes; tests inject fakes and a fake clock so no real timer ever runs.

const codexLaunchHealth = require('./codex-launch-health');

const FIRST_PROGRESS_MS = 2000;

async function _safeProbe(fn) {
  try { return !!(await fn()); } catch { return false; } // expected: a probe that throws is "not ready", never a rejected wait
}

async function _round(probeGateway, probeMemda) {
  const [gatewayOk, memdaOk] = await Promise.all([_safeProbe(probeGateway), _safeProbe(probeMemda)]);
  const failing = [];
  if (!gatewayOk) failing.push('gateway');
  if (!memdaOk) failing.push('memda');
  return failing;
}

// Returns { ready, waitedMs, failing, outcome: 'ready' | 'degraded' | 'skipped' }. Never throws.
// onProgress({ waitedMs, failing }) fires once when waitedMs first reaches 2000 ms and once at
// each later multiple of progressEveryMs (5000, 10000, …) that a round lands on or past —
// never twice for the same threshold, never after the wait returns.
async function awaitCodexMcpReadiness({
  initial,
  maxWaitMs = 15000,
  pollMs = 1000,
  progressEveryMs = 5000,
  onProgress = null,
  probeGateway,
  probeMemda,
  now = Date.now,
  sleep,
  memdaPort,
} = {}) {
  if (initial && initial.ready === true) {
    return { ready: true, waitedMs: 0, failing: [], outcome: 'skipped' };
  }
  const checkGateway = typeof probeGateway === 'function'
    ? probeGateway
    : () => codexLaunchHealth._internals.defaultMcpGatewayProbe();
  const checkMemda = typeof probeMemda === 'function'
    ? probeMemda
    : () => codexLaunchHealth._internals.defaultMemdaReadinessProbe({ memdaPort });
  const wait = typeof sleep === 'function' ? sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const boundedMaxWaitMs = Math.max(0, Number(maxWaitMs) || 0);
  const everyMs = Math.max(1, Number(progressEveryMs) || 5000);
  let firstFired = false;
  let nextMultiple = everyMs;
  const progress = (waitedMs, failing) => {
    if (typeof onProgress !== 'function') return;
    if (!firstFired && waitedMs >= FIRST_PROGRESS_MS) {
      firstFired = true;
      onProgress({ waitedMs, failing });
    }
    while (waitedMs >= nextMultiple) {
      if (nextMultiple !== FIRST_PROGRESS_MS || !firstFired) onProgress({ waitedMs, failing });
      nextMultiple += everyMs;
    }
  };
  const startedAt = now();
  let failing = await _round(checkGateway, checkMemda);
  if (!failing.length) return { ready: true, waitedMs: 0, failing: [], outcome: 'ready' };
  for (;;) {
    const elapsed = Math.max(0, now() - startedAt);
    if (elapsed >= boundedMaxWaitMs) return { ready: false, waitedMs: elapsed, failing, outcome: 'degraded' };
    await wait(Math.max(0, Math.min(Number(pollMs) || 0, boundedMaxWaitMs - elapsed)));
    failing = await _round(checkGateway, checkMemda);
    const waitedMs = Math.max(0, now() - startedAt);
    progress(waitedMs, failing);
    if (!failing.length) return { ready: true, waitedMs, failing: [], outcome: 'ready' };
  }
}

// server.js binding: the per-plan gate. Skipped for non-codex plans and when the worker's single
// probe round was already ready (which is also the hermetic-test path). Records one
// `codex-mcp-wait` diagnostic per real wait and logs the fail-open decision when degraded.
function createAwaitCodexMcpReadinessForPlan({ recordSessionDiagnostic, memdaPort, log = console.log, waitImpl = awaitCodexMcpReadiness }) {
  return async function awaitCodexMcpReadinessForPlan(sessionId, plan, { source, announce } = {}) {
    const initial = plan?.maintenance?.codexHealth?.mcpReadinessGate;
    if (plan?.agentType !== 'codex' || !initial || initial.ready === true) {
      return { ready: true, waitedMs: 0, failing: [], outcome: 'skipped' };
    }
    const wait = await waitImpl({ initial, memdaPort, onProgress: (info) => announce?.(info) });
    recordSessionDiagnostic(sessionId, 'codex-mcp-wait', {
      source: String(source || ''), waitedMs: wait.waitedMs, failing: wait.failing, outcome: wait.outcome,
    });
    if (wait.outcome === 'degraded') {
      log(`[codex-launch] mcp degraded at launch: ${wait.failing.join(',')} (waited ${wait.waitedMs}ms) session=${String(sessionId).slice(0, 8)}`);
    }
    return wait;
  };
}

// Builds the `announce` callback for the deferred-restore path: every progress tick becomes a
// `session-restore-deferred {starting:true, phase:'mcp-wait', waitedMs}` to the session's clients.
function mcpWaitAnnouncer(announceDeferredRestoreRetry, session, { attempt, maxAttempts, source }) {
  return (info) => announceDeferredRestoreRetry(session, {
    attempt, maxAttempts, source, phase: 'mcp-wait', waitedMs: info.waitedMs,
  });
}

module.exports = { awaitCodexMcpReadiness, createAwaitCodexMcpReadinessForPlan, mcpWaitAnnouncer, FIRST_PROGRESS_MS };
