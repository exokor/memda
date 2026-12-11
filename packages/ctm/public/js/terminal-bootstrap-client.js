(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.TerminalBootstrapClient = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Retry is a budget with backoff, not a one-shot. Full jitter (not exponential-with-
  // jitter) keeps a thundering herd of tabs from a shared fence retrying in lockstep -- each
  // delay is drawn uniformly from [0, cap) rather than clustering near the exponential curve.
  function terminalBootstrapRetryDelayMs(attempt) {
    const n = Math.max(0, Number(attempt) || 0);
    const capMs = Math.min(30_000, 1_000 * (2 ** n));
    return Math.random() * capMs;
  }

  // A saved-screen serve (a parked placeholder's `-deferred-cache` screen, or the `-started-cache` screen replayed to carried-over clients after the revive) is painted as-is but proves no route.
  function snapshotProvesRoute(msg) {
    if (!msg || msg.error === true || msg.ptyAlive === false) return false;
    return !/-(?:deferred|started)-cache$/.test(String(msg.restoreSource || ''));
  }

  // The hub's latest
  // machine fact per session id, recorded by session-commands.js's refreshSessionMachineChips as it
  // walks the `sessions` frame (the SAME rows the machine chip renders from) and read back by the
  // terminal sync chip. The store lives here rather than beside sessionMachineFacts because
  // session-commands.js is size-frozen -- the per-session store must cost it no line. A local row
  // (no machine) is ignored, and an unknown/empty id reads back null.
  const machineHealthBySessionId = new Map();

  function noteMachineHealth(sessionId, facts) {
    const id = String(sessionId || '');
    const fact = facts || {};
    const machine = String(fact.machine || '').trim();
    if (!id || !machine) return false;
    machineHealthBySessionId.set(id, {
      name: String(fact.name || '').trim() || (typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel.nameOf({ instanceId: machine }, CTMMachineLabel.ANOTHER) : 'a machine'),
      health: String(fact.health || '').trim(),
    });
    return true;
  }

  function machineHealthOf(sessionId) {
    const record = machineHealthBySessionId.get(String(sessionId || ''));
    return record ? { name: record.name, health: record.health } : null;
  }

  // Tests only: the store outlives a single case (it is module state), so a test file that records
  // several frames between cases resets it here. No production caller.
  function _resetMachineHealth() {
    machineHealthBySessionId.clear();
  }

  // The chip's "give up" text only shows once the retry budget is exhausted --
  // while a bounded retry (or the visual base install itself) is still in flight, narrate
  // progress instead of a false "unavailable" that would outlive itself for up to `budget`
  // more attempts. Pure so runtime-20.js's render path and this module's own tests can both
  // exercise the exact predicate without duplicating it. A missing/invalid budget (e.g.
  // window.TERMINAL_BOOTSTRAP_RETRY_BUDGET not yet set) falls back to 5, never 0/NaN --
  // falling back to 0 would report every single retryable failure as already exhausted.
  // Follow-up (deferred wake that FAILED): a deferred revival answers `restore-starting` and
  // the client arms a bounded 60 s wait (`_terminalBootstrapAwaitingLive`, public/index.html) for the
  // `session-wake-ready` liveness signal that wait is named for. When the wake FAILS the server
  // reverts the placeholder -- 54-start-deferred.js sets `_lifecycleState` back to 'deferred'/'parked'
  // AND `recordLifecycle._noteWakeRevert` stamps `session._wakeFailure = {epoch, reason, at}` (reason
  // one of capacity | gate_busy | not_started | restore_error; the row payload exposes it as
  // `wakeFailure`, 44-session-payload.js) -- and no session-wake-ready ever comes, so the wait's own
  // reason is gone and it can never resolve itself. A genuine revival flips the client to
  // 'waking'/'live' (public/index.html `session-waking`/`session-wake-ready`) and CLEARS `_wakeFailure`,
  // so 'waking'/'live', a cleared verdict, and an unknown/empty lifecycle all keep today's narration.
  // `wakeFailure` is the server's own verdict -- the SAME one the sidebar chip reads
  // (SessionActivityUtils.deferredWakeChip), so the two chips can never disagree. Pure, so the
  // resolving state (runtime-23.js) and this module's own tests share one predicate.
  const TERMINAL_BOOTSTRAP_WAKE_REVERTED_LIFECYCLES = new Set(['deferred', 'parked', 'degraded']);

  function terminalBootstrapWakeReverted(meta) {
    if (!meta || typeof meta !== 'object') return false;
    const failure = meta.wakeFailure || meta.wake_failure;
    if (failure && typeof failure === 'object' && !Array.isArray(failure)) return true;
    const life = String(meta.lifecycleState || meta.lifecycle_state || '').toLowerCase();
    return TERMINAL_BOOTSTRAP_WAKE_REVERTED_LIFECYCLES.has(life);
  }

  function terminalBootstrapChipState(input) {
    const row = input || {};
    const parsedBudget = Number(row.budget);
    const budget = Number.isFinite(parsedBudget) && parsedBudget > 0 ? parsedBudget : 5;
    const retryCount = Math.max(0, Number(row.retryCount) || 0);
    const exhausted = row.retryable === true && retryCount >= budget;
    // The hub already knows a box that announced a planned restart (`machineHealth:
    // 'restarting'`), so name the box instead of narrating a generic
    // sync -- nothing is wrong with the attempt, the box is coming back. An EXHAUSTED budget keeps
    // its own text: that is a different fact, and the Retry it renders is the only manual action
    // the user has left. Explicit `machineName`/`machineHealth` win; otherwise the recorded fact
    // for `sessionId` is read (runtime-20.js passes only the id).
    const recorded = machineHealthOf(row.sessionId);
    const machineName = String((row.machineName !== undefined ? row.machineName : recorded && recorded.name) || '').trim();
    const machineHealth = String((row.machineHealth !== undefined ? row.machineHealth : recorded && recorded.health) || '').trim();
    const restarting = !exhausted && machineHealth === 'restarting';
    const label = machineName || 'The box';
    return {
      exhausted,
      budget,
      restarting,
      text: exhausted
        ? 'Terminal sync unavailable - Retry'
        : restarting ? `${label} is restarting — reconnecting…` : 'Synchronizing terminal…',
      // The flyout's own sentence for the same fact, so the chip's detail expansion and the
      // chip text can never disagree about which box is restarting.
      detail: restarting ? `${label} is restarting for an update. The terminal reconnects when it is back.` : null,
    };
  }

  // The ORIGINAL terminal
  // synchronization stall's cause is still unknown, and the pre-clear beacon only recorded the
  // session's own counters -- so the client state that would explain it (which phase the attempt
  // died in, at which baseSeq, whether it was actually pending, and how long an armed
  // awaiting-live wait had been running) was destroyed by the very clear that reported it. This
  // records those existing facts BEFORE the clear, and nothing else: no recovery, retry, timer
  // or gating decision reads it. Pure and deterministic -- the caller supplies `now`, so a test
  // drives it with no clock and no sleep -- and FLAT, because client-diag-handler.js's generic
  // filter keeps bounded scalars and drops nested objects/null values.
  //
  // Validation is raw (Number.isFinite / Number.isSafeInteger on the value itself): a numeric
  // STRING or null is unknown, never coerced into a fact. A known-but-zero baseSeq/generation/age
  // stays a real 0 -- "missing is not 0" -- and every fact degrades to null independently, so a
  // malformed wait cannot erase a known phase (or manufacture a NaN identity).
  function terminalBootstrapAttemptDetails(input) {
    const row = input || {};
    const snapshot = row.snapshot && typeof row.snapshot === 'object' ? row.snapshot : null;
    const wait = row.awaitingLive && typeof row.awaitingLive === 'object' ? row.awaitingLive : null;
    const phase = snapshot ? snapshot.phase : null;
    const baseSeq = snapshot ? snapshot.baseSeq : null;
    const since = wait ? wait.since : null;
    const socketGeneration = wait ? wait.socketGeneration : null;
    const ageKnown = Number.isFinite(row.now) && Number.isFinite(since) && since >= 0;
    return {
      phase: typeof phase === 'string' && phase ? phase.slice(0, 40) : null,
      baseSeq: Number.isSafeInteger(baseSeq) && baseSeq >= 0 ? baseSeq : null,
      pending: row.pending === true,
      awaitingLiveAgeMs: ageKnown ? Math.max(0, row.now - since) : null,
      awaitingLiveSocketGeneration: Number.isSafeInteger(socketGeneration) && socketGeneration >= 0 ? socketGeneration : null,
    };
  }

  function _sequence(value, field) {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new TypeError(field + ' must be a non-negative safe integer');
    return parsed;
  }

  function _id(value) {
    if (typeof value !== 'string' || !value) throw new TypeError('id must be a non-empty string');
    return value;
  }

  function _onlyKeys(value, allowed) {
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) throw new TypeError('unexpected ' + key);
    }
  }

  function _gridResult(result) {
    if (!result || result.type !== 'terminal-bootstrap-result'
        || (result.mode !== 'base' && result.mode !== 'keyframe')) {
      throw new TypeError('expected base or keyframe bootstrap result');
    }
    if (!Number.isSafeInteger(Number(result.cols)) || Number(result.cols) <= 0) throw new TypeError('cols must be a positive integer');
    if (!Number.isSafeInteger(Number(result.rows)) || Number(result.rows) <= 0) throw new TypeError('rows must be a positive integer');
    if (typeof result.ansi !== 'string') throw new TypeError('ansi must be a string');
    // archiveRow0 rides ONLY a 'base' result -- a keyframe leaves
    // the client's already-populated buffer (and identity) untouched, so it never carries
    // one. `null` means the worker itself reports the identity unknown.
    if (result.mode === 'base' && result.archiveRow0 !== undefined
        && result.archiveRow0 !== null
        && (!Number.isSafeInteger(Number(result.archiveRow0)) || Number(result.archiveRow0) < 0)) {
      throw new TypeError('archiveRow0 must be a non-negative safe integer or null');
    }
  }

  // gridRevision/surfaceEpoch ride every mode now (the reservation's own
  // values) so the browser can commit a real baseline tuple from the bootstrap seed. A strict
  // allowlist means an OLD result -- missing these keys -- fails `_sequence` below,
  // not that an old CLIENT talking to a new server would see them rejected; the skew direction
  // this guards is a stale/cached client bundle receiving a shape it doesn't expect, which is
  // exactly the existing client-build-skew reload nudge's job (no new fallback path).
  function _result(result) {
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new TypeError('bootstrap result must be an object');
    if (result.type !== 'terminal-bootstrap-result') throw new TypeError('expected terminal-bootstrap-result');
    if (result.mode === 'unchanged') {
      _onlyKeys(result, new Set(['type', 'id', 'mode', 'baseSeq', 'gridRevision', 'surfaceEpoch', 'mouse']));
      _sequence(result.gridRevision, 'gridRevision');
      _sequence(result.surfaceEpoch, 'surfaceEpoch');
      return 'unchanged';
    }
    if (result.mode !== 'base' && result.mode !== 'keyframe') throw new TypeError('mode must be unchanged, base, or keyframe');
    _onlyKeys(result, result.mode === 'base'
      ? new Set(['type', 'id', 'mode', 'baseSeq', 'cols', 'rows', 'ansi', 'archiveRow0', 'gridRevision', 'surfaceEpoch', 'mouse'])
      : new Set(['type', 'id', 'mode', 'baseSeq', 'cols', 'rows', 'ansi', 'gridRevision', 'surfaceEpoch', 'mouse']));
    _gridResult(result);
    _sequence(result.gridRevision, 'gridRevision');
    _sequence(result.surfaceEpoch, 'surfaceEpoch');
    return result.mode;
  }

  function createTerminalBootstrapClient() {
    const states = new Map();

    function request(id, lastAppliedSeq, knownProcessGeneration, options) {
      id = _id(id);
      const state = {
        phase: 'await-result',
        baseSeq: _sequence(lastAppliedSeq, 'lastAppliedSeq'),
        knownProcessGeneration: _sequence(knownProcessGeneration, 'knownProcessGeneration'),
      };
      states.set(id, state);
      const wire = { type: 'terminal-bootstrap', id, lastAppliedSeq: state.baseSeq, knownProcessGeneration: state.knownProcessGeneration };
      // In-band focus hint for the server's deferred-revive gate (lib/terminal-bootstrap.js
      // parseTerminalBootstrapRequest). Only ever `true`; absent otherwise so the wire shape
      // of a background request is unchanged.
      if (options && options.focused === true) wire.focused = true;
      // The client's own xterm normal-buffer row count. Only carried when > 0
      // (same absent-otherwise pattern as `focused`) so a cold client's wire shape is unchanged;
      // it tells the server whether a RIS-based base would destroy already-populated scrollback.
      const clientBufferLength = Number(options && options.clientBufferLength);
      if (Number.isSafeInteger(clientBufferLength) && clientBufferLength > 0) wire.clientBufferLength = clientBufferLength;
      return wire;
    }

    // Reserves the cold surface's base transaction synchronously, at
    // activation, BEFORE _declareView('activate') runs -- so the keyframes the declaration
    // triggers one worker round-trip later are gated (validateDelta -> 'gate-base') instead of
    // being applied as 'unmanaged'. No wire message; this is purely a client-side gate. The rAF
    // bootstrap decision either promotes this reservation via request() (which proceeds from any
    // prior phase, including 'reserved') or releases it.
    function reserve(id) {
      id = _id(id);
      if (states.has(id)) return false;
      states.set(id, { phase: 'reserved', baseSeq: 0, knownProcessGeneration: 0 });
      return true;
    }

    // Releases a reservation that turned out not to need a bootstrap request -- e.g. the rAF
    // decision found the surface no longer cold. Never cancels an in-flight request: only a
    // state still in phase 'reserved' is cleared.
    function release(id) {
      id = _id(id);
      const state = states.get(id);
      if (!state || state.phase !== 'reserved') return false;
      states.delete(id);
      return true;
    }

    function acceptResult(result) {
      const mode = _result(result);
      const id = _id(result.id);
      const state = states.get(id);
      if (!state || state.phase !== 'await-result') return 'ignore';
      const baseSeq = _sequence(result.baseSeq, 'baseSeq');
      if (mode === 'unchanged') {
        if (baseSeq !== state.baseSeq) return 'stale-result';
        state.baseSeq = baseSeq;
        state.phase = 'await-ack';
        return 'unchanged';
      }
      state.baseSeq = baseSeq;
      state.phase = 'await-ack';
      return mode === 'keyframe' ? 'apply-keyframe' : 'apply-base';
    }

    function ackBase(id, baseSeq) {
      id = _id(id);
      const state = states.get(id);
      const parsedBaseSeq = _sequence(baseSeq, 'baseSeq');
      if (!state || state.phase !== 'await-ack' || state.baseSeq !== parsedBaseSeq) return null;
      state.phase = 'await-ready';
      return { type: 'terminal-bootstrap-ack', id, baseSeq: parsedBaseSeq };
    }

    function confirmReady(id, baseSeq) {
      id = _id(id);
      const state = states.get(id);
      const parsedBaseSeq = _sequence(baseSeq, 'baseSeq');
      if (!state || state.phase !== 'await-ready' || state.baseSeq !== parsedBaseSeq) return false;
      // Bootstrap owns only the base transaction. From ready onward the normal
      // StateSync client is the sole sequence/keyframe/supersession authority.
      states.delete(id);
      return true;
    }

    function validateDelta(id, delta) {
      id = _id(id);
      const state = states.get(id);
      if (!state) return 'unmanaged';
      if (state.phase === 'reserved') return 'gate-base';
      if (state.phase === 'await-result') return 'gate-base';
      if (state.phase === 'await-ack') return 'gate-ack';
      if (state.phase === 'await-ready') return 'gate-ready';
      return 'unmanaged';
    }

    function cancel(id) {
      id = _id(id);
      return states.delete(id);
    }

    function snapshot(id) {
      id = _id(id);
      const state = states.get(id);
      return state ? { phase: state.phase, baseSeq: state.baseSeq } : null;
    }

    return { request, acceptResult, ackBase, confirmReady, validateDelta, cancel, snapshot, reserve, release };
  }

  return {
    createTerminalBootstrapClient, terminalBootstrapRetryDelayMs, terminalBootstrapChipState,
    terminalBootstrapAttemptDetails, terminalBootstrapWakeReverted, snapshotProvesRoute,
    noteMachineHealth, machineHealthOf, _resetMachineHealth,
  };
}));
