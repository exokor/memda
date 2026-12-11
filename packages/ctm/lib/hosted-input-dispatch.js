'use strict';

// A1 (override-preserving dispatch observation): the ONE leaf every hosted input frame
// travels through when it is put on a wire. These helpers DO perform that existing wire leaf --
// they are the real dispatch, not a bystander -- but they add NO independent or parallel route, no
// override bypass, no no-post witness and no durable/protocol authority. The frozen
// {posted, disposition} result is DATA: an uncertain route is never reported as proof, and a
// caller's legacy Boolean is never upgraded by a guess.
//
// Scope model -- two PRIVATE WeakMaps, read and written only here:
//   _adapterScopes  adapter  -> the collector for ONE observeAdapterWrite invocation
//   _messageScopes  message  -> the collector of the invocation that built that frame
// The message binding is what carries one observation across the EXISTING routing seams -- a
// selected `write` override, a selected `_post` override, the manager's pooled COPY of the
// frame, and a selected `_postToPool` override -- so no parallel dispatch path is added and
// an uninstrumented override still wins (it simply leaves the invocation uncertain).
//
// Requires ONLY the encoder on purpose: the session-host manager requires this module, so
// requiring it back would be a cycle.
const { encodeFrame } = require('./host-control-protocol');

// Fixed vocabulary, ordered by join rank. A later refusal must not erase an endpoint that was
// entered, and a later success must not launder an earlier uncertainty of the SAME invocation;
// a genuinely separate successful dispatch is simply observed as its own asserted result.
const PREFLIGHT_REFUSED = 'preflight-refused';
const DISPATCH_ASSERTED = 'dispatch-asserted';
const DISPATCH_UNCERTAIN = 'dispatch-uncertain';
const JOIN_RANK = new Map([[PREFLIGHT_REFUSED, 1], [DISPATCH_ASSERTED, 2], [DISPATCH_UNCERTAIN, 3]]);

const _adapterScopes = new WeakMap();
const _messageScopes = new WeakMap();

function _observation(posted, disposition) {
  return Object.freeze({ posted: posted === true, disposition });
}

function _createCollector() {
  let disposition = '';
  return {
    record(next) {
      if ((JOIN_RANK.get(next) || 0) > (JOIN_RANK.get(disposition) || 0)) disposition = next;
    },
    disposition() { return disposition; },
  };
}

function _collectorFor(message) {
  return message && typeof message === 'object' ? _messageScopes.get(message) || null : null;
}

// Record one leaf outcome in the exact frame collector, if this frame is inside an observed
// invocation at all. Outside one, this is a no-op: observation never creates state of its own.
function _record(message, disposition) {
  const collector = _collectorFor(message);
  if (collector) collector.record(disposition);
}

// A refusal is a fact about THIS call taking no transport action; it is recorded so a later
// successful dispatch of the same invocation can still be joined above it. `posted` is explicit
// per leaf: only the SELECTED SOCKET inner refusal keeps the legacy `true` (the pre-observation
// owner returned true even when its inner write did nothing); an absent/disconnected IPC child is
// `false`, exactly as the legacy `return false` it replaces.
function _refuse(message, posted) {
  _record(message, PREFLIGHT_REFUSED);
  return _observation(posted, PREFLIGHT_REFUSED);
}

// Note that an EXPLICIT no-transport preflight branch refused to dispatch this frame at all
// (missing/disconnected transport, closed adapter/pool, absent manager). Call it only from such a
// preflighted refusal branch -- never from an arbitrary branch after a dispatch was attempted,
// where the honest record is uncertainty, not a refusal that would understate what happened.
function notePostRefusal(message) {
  _record(message, PREFLIGHT_REFUSED);
}

// The ONE socket leaf. The legacy boundary swallowed an encoding/write failure and reported the
// frame as posted, so that result is preserved -- the failure is recorded as uncertainty instead
// (never a new host-error, never fabricated as asserted). The caller owns the `destroyed`
// preflight it has always owned; a connection that dies between the two checks refuses here.
function postSocketFrameObserved(conn, message) {
  if (!conn || conn.destroyed) return _refuse(message, true);
  let outcome = DISPATCH_ASSERTED;
  try {
    conn.write(encodeFrame(message));
  } catch {
    outcome = DISPATCH_UNCERTAIN; // expected: the connection may already be gone
  }
  _record(message, outcome);
  return _observation(true, outcome);
}

// The ONE IPC leaf. A normal return -- including the false a full send backlog produces -- is a
// completed dispatch of this frame and is asserted; only a thrown send is uncertain, and it is
// recorded BEFORE the original error callback runs, so a throwing callback cannot lose it.
function postIpcFrameObserved(child, message, onError) {
  if (!child || !child.connected) return _refuse(message, false);
  try {
    child.send(message);
  } catch (err) {
    _record(message, DISPATCH_UNCERTAIN);
    if (typeof onError === 'function') onError(err);
    return _observation(false, DISPATCH_UNCERTAIN);
  }
  _record(message, DISPATCH_ASSERTED);
  return _observation(true, DISPATCH_ASSERTED);
}

// The WHOLE selected-socket boundary, extracted rather than re-implemented. The caller keeps its
// own selection check exactly where it was (that `destroyed` read is lookup #1); the connection
// thunk is evaluated INSIDE this try, so lookup #2 happens in the leaf. This catch is for failures
// that ESCAPE the inner helper -- the connection lookup/preflight itself -- which become one
// uncertainty record on the exact frame, the original error callback, and the legacy `false`
// only if that callback returns. An encoding or write exception is NOT an outer failure: the
// inner helper swallows it and returns `true`/`dispatch-uncertain` with no host-error, so this
// boundary never converts it into a `false`. A throwing callback propagates; it is never swallowed.
// The `true` return is the legacy result of a selected socket dispatch that completed, or of a leaf
// refusal that never touched the wire.
function postSelectedSocket(getConnection, message, onError) {
  try {
    postSocketFrameObserved(getConnection(), message);
    return true;
  } catch (error) {
    _record(message, DISPATCH_UNCERTAIN);
    if (typeof onError === 'function') onError(error);
    return false;
  }
}

// Run the ACTUAL selected `_post` for a frame built by the selected `write`, associating the
// frame with this invocation's collector while it runs. The raw callback result is returned
// unchanged so the legacy `=== true` Boolean keeps its exact meaning.
function withAdapterPostObservation(adapter, message, invoke) {
  const collector = _adapterScopes.get(adapter);
  if (!collector || !message || typeof message !== 'object') return invoke();
  const previous = _messageScopes.get(message);
  _messageScopes.set(message, collector);
  try {
    return invoke();
  } finally {
    if (previous === undefined) _messageScopes.delete(message);
    else _messageScopes.set(message, previous);
  }
}

// Carry the source frame's collector onto the COPY the selected `_post` hands to `_postToPool`,
// for the synchronous actual `_postToPool` callback only. The previous binding is restored even
// when that callback throws, so a nested forwarded scope cannot leak into a later dispatch.
function forwardPostObservation(sourceMessage, forwardedMessage, invoke) {
  const collector = _collectorFor(sourceMessage);
  if (!collector || !forwardedMessage || typeof forwardedMessage !== 'object') return invoke();
  const previous = _messageScopes.get(forwardedMessage);
  _messageScopes.set(forwardedMessage, collector);
  try {
    return invoke();
  } finally {
    if (previous === undefined) _messageScopes.delete(forwardedMessage);
    else _messageScopes.set(forwardedMessage, previous);
  }
}

// Observe ONE actual dispatch through the ACTUAL selected writer -- `write` here is whatever the
// caller selected, never a prototype bypass. Nested/reentrant calls see their own scope restored
// on the way out, and a throw from the selected writer propagates with every binding cleaned.
function observeAdapterWrite(adapter, invoke) {
  const previous = _adapterScopes.get(adapter);
  const collector = _createCollector();
  _adapterScopes.set(adapter, collector);
  try {
    const result = invoke();
    return _observation(result !== false, collector.disposition() || DISPATCH_UNCERTAIN);
  } finally {
    if (previous === undefined) _adapterScopes.delete(adapter);
    else _adapterScopes.set(adapter, previous);
  }
}

// Observe a write to a PTY-like object. An instrumented handle reports its own real route; a
// malformed report is NEVER retried and never trusted -- it is frozen false/uncertain, because
// this leaf has no transport of its own to check. An opaque handle keeps its exact legacy result
// (`!== false`) and is ALWAYS uncertain: a normal return proves only that write() returned. An
// invalid/unavailable opaque writer is NOT swallowed into a fabricated refusal -- the original
// TypeError propagates, because the caller already owns its own missing-PTY preflight.
function observePtyWrite(pty, data, meta) {
  if (typeof pty?.writeObserved === 'function') {
    const observed = pty.writeObserved(data, meta);
    if (observed && typeof observed.posted === 'boolean' && JOIN_RANK.has(observed.disposition)) {
      return _observation(observed.posted, observed.disposition);
    }
    return _observation(false, DISPATCH_UNCERTAIN);
  }
  return _observation(pty.write(data, meta) !== false, DISPATCH_UNCERTAIN);
}

module.exports = {
  postSocketFrameObserved,
  postIpcFrameObserved,
  postSelectedSocket,
  notePostRefusal,
  withAdapterPostObservation,
  forwardPostObservation,
  observeAdapterWrite,
  observePtyWrite,
};
