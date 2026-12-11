'use strict';
// Glue module: SessionStateBus + hook-executor + status-hooks-config.
//
// This is the "public API" that server.js imports. The status runtime feeds it one
// call per LEDGER transition (onLedgerTransition), and the hooks module takes care
// of resolving configuration and running the shell commands on each transition.
//
// Per-session context is stored internally so hook-env has the branch/cwd
// at fire time (without touching sessions/db from here).

const { SessionStateBus } = require('./session-state-bus');
const { runHook, buildHookEnv } = require('./hook-executor');
const { resolveHooks, commandForState } = require('./status-hooks-config');
const { runOutsideRequestZone } = require('./main-db-census');

const _sessionMeta = new Map(); // sessionId -> { providerId, cwd, branch, tabTitle }

const bus = new SessionStateBus();

// Ledger verdict status -> bus state. resuming/exited are not hook states (a restore or a close
// never fires onIdle/onBusy); stalled keeps the turn's busy state; unknown reads as the idle baseline.
const BUS_STATE_BY_VERDICT = Object.freeze({
  running: 'busy', stalled: 'busy', needs_you: 'waiting_input', idle: 'idle', unknown: 'idle',
});

let _dbModule = null;
let _getSessionMeta = null; // optional late-resolver for fresh meta

function configure({ dbModule, getSessionMeta } = {}) {
  _dbModule = dbModule || null;
  _getSessionMeta = typeof getSessionMeta === 'function' ? getSessionMeta : null;
}

function registerSession(sessionId, { providerId, cwd, branch, tabTitle } = {}) {
  _sessionMeta.set(sessionId, { providerId: providerId || '', cwd: cwd || '', branch: branch || '', tabTitle: tabTitle || '' });
  bus.register(sessionId, providerId || '');
}

function updateSessionMeta(sessionId, patch) {
  const cur = _sessionMeta.get(sessionId) || {};
  _sessionMeta.set(sessionId, { ...cur, ...patch });
}

function unregisterSession(sessionId) {
  _sessionMeta.delete(sessionId);
  bus.reset(sessionId);
}

// The ONE feed: a ledger verdict transition (record-driven or time-driven).
function onLedgerTransition(sessionId, verdictStatus) {
  // `verdict` is the raw ledger transition (no dedup), for consumers that must see unknown→idle, which the bus treats as no change.
  runOutsideRequestZone(() => bus.emit('verdict', { sessionId, status: verdictStatus }));
  const meta = _sessionMeta.get(sessionId);
  const state = BUS_STATE_BY_VERDICT[verdictStatus];
  if (!meta || !state) return;
  bus.setState(sessionId, state, { providerId: meta.providerId });
}

// Wire bus events → hook-executor.
bus.on('statechange', async (ev) => {
  try {
    let meta = _sessionMeta.get(ev.sessionId);
    if (_getSessionMeta) {
      try { const fresh = _getSessionMeta(ev.sessionId); if (fresh) meta = { ...meta, ...fresh }; } catch {}
    }
    if (!meta) return;
    const cfg = resolveHooks({ cwd: meta.cwd, dbModule: _dbModule });
    if (!cfg) return;
    const cmd = commandForState(cfg, ev.newState);
    if (!cmd) return;
    const env = buildHookEnv({
      oldState: ev.oldState,
      newState: ev.newState,
      sessionId: ev.sessionId,
      providerId: meta.providerId || '',
      worktreePath: meta.cwd || '',
      worktreeBranch: meta.branch || '',
      tabTitle: meta.tabTitle || '',
    });
    const result = await runHook({ command: cmd, env, timeoutMs: cfg.timeoutMs, cwd: meta.cwd });
    if (!result.ok) {
      console.warn(`[status-hook] ${ev.newState} command failed (${result.error || 'unknown'}) in session ${ev.sessionId.slice(0, 8)}`);
    } else {
      console.log(`[status-hook] ${ev.oldState}→${ev.newState} session=${ev.sessionId.slice(0, 8)} duration=${result.durationMs}ms`);
    }
  } catch (e) {
    console.error('[status-hook] executor error:', e.message);
  }
});

module.exports = {
  configure,
  registerSession,
  updateSessionMeta,
  unregisterSession,
  onLedgerTransition,
  BUS_STATE_BY_VERDICT,
  // Introspection / tests
  _bus: bus,
  _sessionMeta,
};
