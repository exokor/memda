'use strict';

// Owns a detached child from spawn until its `close` event.  `exit` is not a
// terminal ownership signal: inherited stdio can still be live after it.
const MAX_TIMER_MS = 0x7fffffff;

function assertDuration(name, value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_TIMER_MS) {
    throw new Error(`${name} must be a finite nonnegative integer no greater than ${MAX_TIMER_MS}`);
  }
}

function validateSupervisionOptions({ timeoutMs = 0, cancelGraceMs = 2000, closeGraceMs = 5000, timers, startOf, killTree, killProbe, signals } = {}) {
  assertDuration('timeoutMs', timeoutMs);
  assertDuration('cancelGraceMs', cancelGraceMs);
  assertDuration('closeGraceMs', closeGraceMs);
  if (!timers || typeof timers.setTimeout !== 'function' || typeof timers.clearTimeout !== 'function') throw new Error('invalid supervision timers');
  if (typeof startOf !== 'function' || typeof killTree !== 'function') throw new Error('supervision requires identity and kill functions');
  if (typeof killProbe !== 'function') throw new Error('supervision requires a kill probe');
  if (!Array.isArray(signals) || signals.some(signal => typeof signal !== 'string' || !signal) || new Set(signals).size !== signals.length) throw new Error('invalid supervision signals');
}

// Startup ownership: the same supervision lifetime, split into the three
// phases the shared launcher needs.  `superviseChild` below is that lifetime in
// one call; `prepareChildSupervision` lets a caller that must survive its own
// registry/spawn callouts install cancellation ownership FIRST:
//
//   prepare  -- validate, then install the configured process signal handlers.
//               No child, no identity probe, no timer.  A cancellation landing
//               before readiness is retained (first tuple wins) and never
//               signalled -- nothing owned is known yet.
//   attach   -- once: child exit/close listeners first, then the birth probe.
//               Facts observed before activation are retained, not lost.
//   activate -- after the caller's registry marking: publish a retained exit
//               (a cancellation raised inside that replay queues behind the
//               first tuple instead of overtaking it), then a retained close
//               (observed closure beats a queued cancellation, and a closed
//               child arms no timer); otherwise apply the first pending
//               cancellation through the existing guarded escalation, or arm
//               the unchanged deadline.
//   abandon  -- a caller whose registration/spawn threw releases the handlers it
//               owns.  Legal only while no child is attached; never a
//               fabricated close.
function prepareChildSupervision({
  timeoutMs = 0, cancelGraceMs = 2000, closeGraceMs = 5000,
  timers = { setTimeout, clearTimeout }, startOf, killTree, killProbe = process.kill, signals = ['SIGINT', 'SIGTERM', 'SIGHUP'],
  onClose, onExit, onLateClose, onUnproven, onTimedOut,
} = {}) {
  validateSupervisionOptions({ timeoutMs, cancelGraceMs, closeGraceMs, timers, startOf, killTree, killProbe, signals });
  let child = null;
  let pid = null;
  let birth = null;
  let attached = false;
  let active = false;
  let abandoned = false;
  let settled = false;
  let cancellationStarted = false;
  let timedOut = false;
  let terminationReason = null;
  let cleanupError = null;
  let leaderExited = false;
  let pendingCancellation = null;
  let retainedExit = null;
  let retainedClose = null;
  // True only while activate() replays a retained exit through onExit.  A
  // cancellation raised by that callback is queued like one landing before
  // activation, so it cannot overtake an earlier tuple or arm a second timer.
  let replayingExit = false;
  // Set by the FIRST close fact (native, retained or late).  A duplicate close
  // is never a second publication, and a supervisor that already observed its
  // child closed must never signal it again or arm another timer.
  let closeObserved = false;
  const handles = new Set();
  const handlers = {};
  const clearTimers = () => { for (const handle of handles) timers.clearTimeout(handle); handles.clear(); };
  const removeHandlers = () => {
    for (const [signal, handler] of Object.entries(handlers)) process.off(signal, handler);
    for (const signal of Object.keys(handlers)) delete handlers[signal];
  };
  const detach = ({ retainClose = false } = {}) => {
    child?.removeListener?.('exit', exit);
    if (!retainClose) child?.removeListener?.('close', close);
  };
  const cleanup = ({ retainClose = false } = {}) => { clearTimers(); removeHandlers(); detach({ retainClose }); };
  const arm = (fn, ms) => { const handle = timers.setTimeout(() => { handles.delete(handle); fn(); }, ms); handles.add(handle); return handle; };
  const signalOwned = (signal) => {
    if (settled || closeObserved) return false;
    if (!birth || !Number.isInteger(pid) || pid <= 1) return false;
    if (leaderExited) {
      try { killProbe(pid, 0); return false; } catch (error) { if (error?.code !== 'ESRCH') { cleanupError ||= error?.message || String(error); return false; } }
      if (settled || closeObserved) return false;
      try { return killTree(child, signal) !== false; } catch (error) { cleanupError ||= error?.message || String(error); return false; }
    }
    let current;
    try { current = startOf(pid); } catch (error) { cleanupError ||= error?.message || String(error); return false; }
    if (!current || current !== birth) return false;
    if (settled || closeObserved) return false;
    try { return killTree(child, signal) !== false; } catch (error) { cleanupError ||= error?.message || String(error); return false; }
  };
  const settleUnproven = () => {
    if (settled) return;
    settled = true;
    cleanup({ retainClose: true });
    for (const stream of [child.stdin, child.stdout, child.stderr, child]) { try { stream?.unref?.(); } catch {} }
    onUnproven?.({ timedOut, terminationReason, cleanupError });
  };
  const beginCancel = (reason, initialSignal = reason === 'deadline' ? 'SIGTERM' : reason) => {
    if (settled || cancellationStarted || closeObserved) return;
    cancellationStarted = true;
    terminationReason = reason;
    if (reason === 'deadline') { timedOut = true; onTimedOut?.(); }
    if (settled || closeObserved) return;
    signalOwned(initialSignal);
    if (settled || closeObserved) return;
    arm(() => { if (!settled && !closeObserved) { signalOwned('SIGKILL'); if (!settled && !closeObserved) arm(settleUnproven, closeGraceMs); } }, cancelGraceMs);
  };
  const exit = (code, signal) => {
    leaderExited = true;
    if (!active) { retainedExit = { code, signal }; return; }
    onExit?.({ code, signal });
  };
  const close = (code, signal) => {
    if (closeObserved) return;
    closeObserved = true;
    if (settled) { onLateClose?.({ code, signal, lifecycle: 'closed' }); return; }
    if (!active) { retainedClose = { code, signal }; return; }
    settled = true;
    cleanup();
    onClose?.({ code, signal, timedOut, terminationReason, cleanupError, lifecycle: 'closed' });
  };
  const attach = (value) => {
    if (attached || abandoned) return false;
    // A validation failure is terminal: the prepared handlers are already gone,
    // so a later attach/activate must never resurrect this owner.
    if (!value || typeof value.once !== 'function') { abandoned = true; cleanup(); throw new Error('supervision requires a child process'); }
    attached = true;
    child = value;
    pid = Number(child.pid);
    child.once('exit', exit);
    child.once('close', close);
    if (Number.isInteger(pid) && pid > 1) {
      try { birth = startOf(pid) || null; } catch (error) { cleanupError = error?.message || 'birth identity unavailable'; }
    }
    return true;
  };
  const activate = () => {
    if (active || abandoned || !attached) return false;
    active = true;
    if (retainedExit) {
      const fact = retainedExit;
      retainedExit = null;
      replayingExit = true;
      try { onExit?.(fact); } finally { replayingExit = false; }
    }
    if (retainedClose) {
      const fact = retainedClose;
      retainedClose = null;
      settled = true;
      cleanup();
      onClose?.({ code: fact.code, signal: fact.signal, timedOut, terminationReason, cleanupError, lifecycle: 'closed' });
      return true;
    }
    if (settled || closeObserved) return false;
    const pending = pendingCancellation;
    pendingCancellation = null;
    if (pending) beginCancel(pending.reason, pending.initialSignal);
    else if (timeoutMs > 0 && !cancellationStarted) arm(() => beginCancel('deadline'), timeoutMs);
    return true;
  };
  const abandon = () => {
    if (attached) return false;
    abandoned = true;
    cleanup();
    return true;
  };
  const cancel = (reason, initialSignal) => {
    if (settled || cancellationStarted || abandoned || closeObserved) return;
    if (!active || replayingExit) { if (!pendingCancellation) pendingCancellation = { reason, initialSignal }; return; }
    beginCancel(reason, initialSignal);
  };
  for (const signal of signals) {
    handlers[signal] = () => cancel('signal', signal);
    process.on(signal, handlers[signal]);
  }
  return { attach, activate, abandon, cancel, close, get birth() { return birth; } };
}

// Compatibility wrapper: prepare→attach→activate in one call, with the
// established API and result shape retained.
function superviseChild(child, options = {}) {
  if (!child || typeof child.once !== 'function') throw new Error('supervision requires a child process');
  const owner = prepareChildSupervision(options);
  owner.attach(child);
  owner.activate();
  return { cancel: owner.cancel, close: owner.close, birth: owner.birth };
}

module.exports = { MAX_TIMER_MS, assertDuration, validateSupervisionOptions, prepareChildSupervision, superviseChild };
