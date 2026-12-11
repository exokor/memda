'use strict';

// The ONLY place an image paste's physical write can be attested.
//
// `_writeLifecyclePty` returns whether the frame was POSTED — nothing more. HostedPtyAdapter.write
// (lib/session-host-manager.js) only queues the frame on the host channel, and the host's own writer
// (lib/pty-input-writer.js, fs.writeSync) reports the real outcome later as an 'input-ack' frame
// ("written"/"failed") which SessionHostManager funnels to server.js's _onHostInputAck. node-pty's
// in-process write is threadpool-async and returns undefined, so it proves nothing either.
//
// Therefore proof is granted here, and ONLY from a matching 'written' ack, correlated against the
// exact session object, the PTY object/incarnation that posted the frame, the frame's own byte length
// and the attachment + delivery attempt the post belonged to. Every other outcome — unknown seq,
// replaced session object, replaced PTY, length mismatch, failed write, or a store row that no longer
// owns the attempt — grants nothing.
//
// Sequence domains: `inputSeq` is shared with typing, where the keystroke path passes its OWN
// `session._inputEchoSequence` counter (server.js `_writeInputWithEchoTracking`), so the same numeric
// value can legitimately be used by a keystroke and an image paste on the same session. A numeric
// match alone can therefore never identify an image frame, and the host ack carries nothing else.
// server.js therefore allocates image pastes from a disjoint domain (IMAGE_INPUT_SEQ_BASE and above)
// and passes that seq explicitly, leaving keystroke echo identity untouched.
//
// Lifetime: an entry lives with the OWNED delivery attempt that posted it — it is settled by its own
// ack, or released when that attempt ends (completion, purge, retirement, session destroy) or when the
// session object is torn down. There is no TTL: an attempt that is still admitted is never silently
// expired into a denial. The per-session cap exists only as a pathological memory floor, and eviction
// can only ever DENY proof, never grant it.

const { proofGrantingState } = require('./terminal-draft-publication');

const DEFAULT_ACK_WAIT_MS = 30_000;
const DEFAULT_MAX_IN_FLIGHT_PER_SESSION = 8;

function proofKey(sessionId, inputSeq) {
  return `${sessionId}\u0000${inputSeq}`;
}

function sessionIdOf(session) {
  return session && typeof session.id === 'string' ? session.id : '';
}

function createTerminalDraftWriteProofTracker(deps = {}) {
  const {
    now = () => Date.now(),
    maxInFlightPerSession = DEFAULT_MAX_IN_FLIGHT_PER_SESSION,
    setTimeoutFn = setTimeout,
    log = () => {},
  } = deps;

  const byKey = new Map(); // key -> entry
  const bySession = new Map(); // sessionId -> Set<key>, insertion-ordered (FIFO for the cap)

  function forget(key, sessionId) {
    const entry = byKey.get(key);
    byKey.delete(key);
    const keys = bySession.get(sessionId);
    if (keys) {
      keys.delete(key);
      if (!keys.size) bySession.delete(sessionId);
    }
    return entry;
  }

  // Pathological memory floor only (see the header): evicting the oldest correlation can only deny a
  // proof that was never acknowledged, and it never runs while the session has a normal in-flight
  // count. No timers, no TTL.
  function prune(sessionId) {
    const keys = bySession.get(sessionId);
    if (!keys) return;
    const remaining = bySession.get(sessionId);
    if (!remaining) return;
    while (remaining.size > maxInFlightPerSession) {
      const evicted = forget(remaining.values().next().value, sessionId);
      if (evicted && evicted.settle) evicted.settle({ ok: false, reason: 'evicted' });
    }
  }

  /**
   * Record that an image paste frame was posted for one attachment attempt. Registered ONLY when the
   * transport actually accepted the frame — a frame that never left this process can never be acked.
   * `bytes` is the frame's own length (lib/pty-input-writer.js reports it back on the ack), used as a
   * second, content-derived correlation guard on top of the disjoint sequence domain.
   */
  function notePosted({ session, inputSeq, bytes, attachmentId, attemptId, grantNonce = '', awaitAck = false }) {
    const sessionId = sessionIdOf(session);
    const seq = Number(inputSeq) || 0;
    if (!sessionId || seq <= 0) return null;
    if (typeof attachmentId !== 'string' || !attachmentId) return null;
    if (typeof attemptId !== 'string' || !attemptId) return null;
    const at = now();
    let settle = null;
    const settled = new Promise((resolve) => { settle = resolve; });
    const entry = {
      sessionId,
      sessionObject: session,
      pty: session.ptyProcess || null,
      inputSeq: seq,
      bytes: Number.isFinite(bytes) ? Number(bytes) : null,
      attachmentId,
      attemptId,
      grantNonce: typeof grantNonce === 'string' ? grantNonce : '',
      postedAt: at,
      // true => this frame's caller is going to await the ack (a state conclusion may only follow the
      // real write), so a resolved entry is RETAINED until that waiter consumes it. false => the ack is
      // consumed exactly once by this handler (no settled correlation is left behind).
      awaitAck: awaitAck === true,
      settled: null,
      settle: (result) => { if (!entry.settled) { entry.settled = result; settle(result); } },
      promise: settled,
    };
    const key = proofKey(sessionId, seq);
    byKey.set(key, entry);
    let keys = bySession.get(sessionId);
    if (!keys) { keys = new Set(); bySession.set(sessionId, keys); }
    keys.add(key);
    prune(sessionId);
    return entry;
  }

  /**
   * Resolve one host 'input-ack' frame into a proof or a classified refusal. A resolved entry is kept
   * until a waiter consumes it (or the owned lifetime releases it), so an ack that RACES the receipt
   * — arriving before the delivery path starts awaiting it — cannot be lost.
   */
  function noteAck({ session, inputSeq, outcome, bytes }) {
    const sessionId = sessionIdOf(session);
    const seq = Number(inputSeq) || 0;
    if (!sessionId || seq <= 0) return { matched: false, reason: 'unknown-seq' };
    const at = now();
    const key = proofKey(sessionId, seq);
    const entry = byKey.get(key);
    if (!entry) return { matched: false, reason: 'unknown-seq' };
    const deny = (reason) => {
      forget(key, sessionId);
      const result = { matched: true, reason };
      if (entry.settle) entry.settle({ ok: false, reason });
      return result;
    };
    if (entry.sessionObject !== session) return deny('session-replaced');
    if (entry.pty && session.ptyProcess !== entry.pty) return deny('pty-incarnation-changed');
    if (entry.bytes != null && Number.isFinite(bytes) && Number(bytes) !== entry.bytes) return deny('length-mismatch');
    const deliveryAck = entry.grantNonce && ['written', 'failed'].includes(outcome) ? {
      sessionId, attachmentId: entry.attachmentId, attemptId: entry.attemptId, grantNonce: entry.grantNonce, outcome,
    } : null;
    if (outcome !== 'written') return { ...deny('failed'), ...(deliveryAck ? { deliveryAck } : {}) };
    const result = {
      ...(deliveryAck ? { deliveryAck } : {}),
      matched: true,
      reason: 'written',
      proof: {
        sessionId,
        inputSeq: seq,
        attachmentId: entry.attachmentId,
        attemptId: entry.attemptId,
        // The captured LIFETIME the frame belonged to: a proof may only be published while this exact
        // session object and PTY incarnation are still the live ones (server.js checks both).
        session: entry.sessionObject,
        pty: entry.pty,
        bytes: entry.bytes,
        postedAt: entry.postedAt,
        ackedAt: at,
      },
    };
    if (entry.settle) entry.settle({ ok: true, reason: 'written' });
    // A token-flow ack is consumed here and now; only a frame whose caller armed a waiter is retained
    // (and that waiter consumes it), so no settled correlation can outlive its attempt.
    if (!entry.awaitAck) forget(key, sessionId);
    return result;
  }

  /**
   * Await one posted frame's ack (used where a state conclusion may only follow the real write, e.g. a
   * hosted path-mode paste committing 'attached'). Bounded by the caller's window; an ack that already
   * arrived resolves immediately, and a timeout/release/eviction resolves `{ok:false}` — never a hang.
   */
  function waitForAck({ session, inputSeq, timeoutMs = DEFAULT_ACK_WAIT_MS }) {
    const sessionId = sessionIdOf(session);
    const seq = Number(inputSeq) || 0;
    const entry = sessionId && seq > 0 ? byKey.get(proofKey(sessionId, seq)) : null;
    if (!entry) return Promise.resolve({ ok: false, reason: 'unknown-seq' });
    if (entry.settled) {
      const settled = entry.settled;
      forget(proofKey(sessionId, seq), sessionId);
      return Promise.resolve(settled);
    }
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeoutFn(() => resolve({ ok: false, reason: 'timeout' }), Math.max(1, Number(timeoutMs) || 1));
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
    return Promise.race([entry.promise, timeout]).then((result) => {
      if (timer) clearTimeout(timer);
      if (entry.grantNonce && result?.reason === 'timeout') {
        // Keep the existing bounded correlation home for a late physical outcome; no new waiter remains.
        entry.awaitAck = false;
      } else {
        forget(proofKey(sessionId, seq), sessionId);
      }
      return result || { ok: false, reason: 'unknown' };
    });
  }

  function release(sessionId, attachmentId) {
    let released = 0;
    for (const [key, entry] of [...byKey]) {
      if (sessionId != null && entry.sessionId !== String(sessionId)) continue;
      if (attachmentId != null && entry.attachmentId !== attachmentId) continue;
      if (attachmentId != null && entry.grantNonce) continue;
      forget(key, entry.sessionId);
      if (entry.settle) entry.settle({ ok: false, reason: 'released' });
      released += 1;
    }
    return released;
  }

  function releaseSession(sessionId) {
    return release(sessionId, null);
  }

  /** Session/PTY teardown: drop every entry posted by this exact session object. */
  function releaseSessionObject(session) {
    let released = 0;
    for (const [key, entry] of [...byKey]) {
      if (entry.sessionObject !== session) continue;
      forget(key, entry.sessionId);
      if (entry.settle) entry.settle({ ok: false, reason: 'released' });
      released += 1;
    }
    if (released) log('write-proof-released', { released });
    return released;
  }

  function inFlightCount(sessionId) {
    if (sessionId == null) return byKey.size;
    const keys = bySession.get(String(sessionId));
    return keys ? keys.size : 0;
  }

  function dispose() {
    for (const entry of byKey.values()) {
      if (entry.settle) entry.settle({ ok: false, reason: 'disposed' });
    }
    byKey.clear();
    bySession.clear();
  }

  return { notePosted, noteAck, waitForAck, release, releaseSession, releaseSessionObject, inFlightCount, dispose };
}

/**
 * Publish guard: a resolved proof may be published ONLY for the store row that still owns the
 * exact attempt, in a state that can still use the proof. Everything else is a classified refusal —
 * never a guess, and never proof attached to a state that already has the committed acknowledgement
 * (attached) or can no longer act on it (ready/failed/orphaned/frozen/submitted).
 */
function imageWriteProofHint(proof, row) {
  if (!proof || !row || typeof row !== 'object') return null;
  if (typeof row.attachmentId !== 'string' || row.attachmentId !== proof.attachmentId) return null;
  if (String(row.sessionId == null ? '' : row.sessionId) !== proof.sessionId) return null;
  if (String(row.deliveryAttemptId == null ? '' : row.deliveryAttemptId) !== proof.attemptId) return null;
  if (!proofGrantingState(row.state)) return null;
  return {
    sessionId: proof.sessionId,
    attachmentId: proof.attachmentId,
    kind: 'hint',
    hint: { providerWriteObserved: true },
  };
}

module.exports = {
  createTerminalDraftWriteProofTracker,
  imageWriteProofHint,
  DEFAULT_ACK_WAIT_MS,
  DEFAULT_MAX_IN_FLIGHT_PER_SESSION,
};
