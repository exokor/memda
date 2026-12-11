'use strict';

// Every frame-v2 carries a `surfaceDigest` (sha256 over the mirror's full ordered row-digest
// list); the browser digests its OWN terminal once frames go quiet and, on a mismatch, sends
// one keyframe request plus a `surface-digest-mismatch` client-diag naming its own rows
// (public/js/state-sync-client/parts/02-note-episode.js).
//
// That diag answers "what does the browser think?", but it is recorded on whichever machine owns the
// browser — `client-diag` is not in RELAY_TYPES (lib/remote-machine-link.js), so for a session owned
// by a BOX it is recorded on the HUB and the box, which owns the mirror, never sees the row list. The
// open question this module answers is therefore "which side diverged?", and only the box can answer
// it: it diffs the browser's rows against its own mirror's rows and records the row numbers that
// differ.
//
// The browser sends the SAME values as a second, relayable frame (`surface-digest-probe`, same send
// path, one per mismatch that sends a diag — the relay forwards it upstream exactly like keyframe-req).
// This is its box half: validate, rate-limit, ask the mirror for its current row digests, diff, record.
//
// The ask rides the EXISTING `mirror-status` op (opt-in `withRowDigests: true`) rather than a new
// mirror op: lib/headless-term-service.js is at its frozen size ceiling, and `mirror-status` already
// answers from the same `entry`/`extractGrid` the frame path uses.
//
// Rules that keep it off the hot path:
//   * nothing is ever sent back to the client — the probe is one-way telemetry, so a stale/unknown id
//     cannot be answered into a viewer;
//   * a mirror id is NOT a local session (`getSession` misses), so a hub that only holds a mirror
//     relays instead of recording a hub-side duplicate;
//   * the only await is the bounded ask below (AbortSignal deadline, listener removed on every path);
//   * the diff is capped (MAX_DIFF_ROWS) so a fully-diverged 1000-row surface cannot post a 1000-entry
//     row into the diagnostic store, and the rate limiter's map is bounded (MAX_TRACKED_SESSIONS).

const PREFIX_RE = /^[0-9a-f]{12}$/;
// Same ceiling the client's own payload is built under (a frame surface never exceeds this).
const MAX_DIM = 1000;
const MAX_DIFF_ROWS = 64;
const MAX_TRACKED_SESSIONS = 256;
const ASK_TIMEOUT_MS = 2000;
const PROBE_MIN_INTERVAL_MS = 5000;

function createSurfaceDigestProbeHandler(deps = {}) {
  const getSession = typeof deps.getSession === 'function' ? deps.getSession : () => null;
  const headlessWorker = deps.headlessWorker || null;
  const recordDiagnostic = typeof deps.recordDiagnostic === 'function' ? deps.recordDiagnostic : () => {};
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const timeoutMs = Math.max(1, Number(deps.timeoutMs) || ASK_TIMEOUT_MS);
  const minIntervalMs = Math.max(0, Number(deps.minIntervalMs) || PROBE_MIN_INTERVAL_MS);
  // Newest-last insertion order (Map), FIFO-evicted at MAX_TRACKED_SESSIONS — the same bound shape
  // lib/client-diag-handler.js uses for its per-mirror holders: a long-lived process must not pin one
  // entry per session id it has ever been probed about.
  const lastProbeAt = new Map();

  // The bounded ask (same shape as lib/api/painted-rows.js createPaintedRowsReader): the mirror host's
  // reply, or { known: false } when it does not answer in time or cannot be posted to. The deadline is an
  // AbortSignal (no timer of ours to clear); the listener is removed on every path; never throws.
  //
  // It rides the EXISTING `mirror-status` op with an opt-in `withRowDigests: true`, which the reply answers
  // with a `rowGrid` built by the same `extractGrid` the frame path uses — so lib/headless-term-service.js
  // needs no new case (it is at its frozen ceiling) and every other mirror-status caller's reply is
  // byte-for-byte unchanged (the field is absent unless asked for). The requestId prefix is deliberately
  // `surface-digest-probe-`, NOT `mirror-status-`: createMirrorStatusReader
  // (lib/session-create/activation-topup.js) listens on the same worker's `message` event with the generic
  // `mirror-status-` prefix, and two concurrent readers must not be able to match each other's reply.
  function readMirrorRowDigests(sessionId) {
    return new Promise((resolve) => {
      if (!headlessWorker || typeof headlessWorker.postMessage !== 'function' || typeof headlessWorker.off !== 'function') {
        resolve({ known: false });
        return;
      }
      const requestId = `surface-digest-probe-${String(sessionId).slice(0, 8)}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const deadline = AbortSignal.timeout(timeoutMs);
      const finish = (value) => { deadline.removeEventListener('abort', onDeadline); headlessWorker.off('message', onMessage); resolve(value); };
      const onDeadline = () => finish({ known: false });
      const onMessage = (response) => {
        if (!response || response.type !== 'mirror-status-result' || response.sessionId !== sessionId || response.requestId !== requestId) return;
        finish(response);
      };
      deadline.addEventListener('abort', onDeadline, { once: true });
      headlessWorker.on('message', onMessage);
      try {
        headlessWorker.postMessage({ type: 'mirror-status', sessionId, requestId, withRowDigests: true });
      } catch {
        finish({ known: false }); // HANDLE: the host cannot be reached; the caller records `unavailable`
      }
    });
  }

  // A malformed probe is ignored, never repaired: every field below is compared against a value the
  // browser itself produced, so a guessed one would silently mis-attribute the divergence.
  function validProbe(msg) {
    if (!msg || typeof msg.id !== 'string' || !msg.id) return false;
    if (!Number.isInteger(msg.rows) || msg.rows < 1 || msg.rows > MAX_DIM) return false;
    if (!Number.isInteger(msg.cols) || msg.cols < 1 || msg.cols > MAX_DIM) return false;
    const prefixes = msg.rowDigestPrefixes;
    if (!Array.isArray(prefixes) || prefixes.length !== msg.rows) return false;
    for (const prefix of prefixes) {
      if (typeof prefix !== 'string' || !PREFIX_RE.test(prefix)) return false;
    }
    return true;
  }

  function recordDigestDiff(msg, reply) {
    // `known: false` (no mirror on this host, a timeout, or an unreachable host) OR a reply that carried
    // no `rowGrid` (an older/other caller's mirror-status result) both mean the same thing here: the box
    // cannot answer. Nothing is diffed against an empty grid.
    const rowGrid = reply && reply.known === true && reply.rowGrid ? reply.rowGrid : null;
    const mirrorDigests = rowGrid && Array.isArray(rowGrid.rowDigests) ? rowGrid.rowDigests : null;
    const base = { seq: Number(msg.seq) || 0, clientRows: msg.rows };
    if (!mirrorDigests) {
      // Record that the probe arrived and that the box could not answer, with NO diff — an empty
      // diffRows would read as "the two grids agree", which is the opposite of what is known here.
      recordDiagnostic(msg.id, 'mirror-surface-digests', {
        ...base, mirrorRows: 0, mirrorCols: 0, diffRows: [], mirrorRowDigestPrefixes: [], unavailable: true,
      });
      return;
    }
    const mirrorRowDigestPrefixes = mirrorDigests.map((digest) => String(digest).slice(0, 12));
    const diffRows = [];
    // Rows PAST the mirror's own last row count as differing: the browser holds a row the box has no
    // counterpart for, which is exactly the kind of divergence this record exists to name.
    for (let row = 1; row <= msg.rows && diffRows.length < MAX_DIFF_ROWS; row += 1) {
      if (mirrorRowDigestPrefixes[row - 1] !== msg.rowDigestPrefixes[row - 1]) diffRows.push(row);
    }
    recordDiagnostic(msg.id, 'mirror-surface-digests', {
      ...base,
      mirrorRows: mirrorRowDigestPrefixes.length,
      mirrorCols: Number(rowGrid.cols) || 0,
      diffRows,
      mirrorRowDigestPrefixes,
      unavailable: false,
    });
  }

  // async only because of the bounded ask: the handler's own work (validate, throttle, record) is
  // synchronous, and nothing here ever writes back to `ws`.
  async function handleSurfaceDigestProbe(ws, msg) {
    if (!validProbe(msg)) return;
    if (!getSession(msg.id)) return; // not a local session: a hub holding only a mirror relaying the frame has nothing to answer with
    const at = now();
    const last = Number(lastProbeAt.get(msg.id)) || 0;
    if (last && at - last < minIntervalMs) return;
    lastProbeAt.delete(msg.id); // re-insert at the tail so eviction stays least-recently-probed
    lastProbeAt.set(msg.id, at);
    while (lastProbeAt.size > MAX_TRACKED_SESSIONS) {
      lastProbeAt.delete(lastProbeAt.keys().next().value);
    }
    recordDigestDiff(msg, await readMirrorRowDigests(msg.id));
  }

  // Test-only probe for the rate-limiter bound. Production callers never read it.
  handleSurfaceDigestProbe._trackedSessionCount = () => lastProbeAt.size;
  return handleSurfaceDigestProbe;
}

module.exports = { createSurfaceDigestProbeHandler, MAX_TRACKED_SESSIONS, MAX_DIFF_ROWS, PROBE_MIN_INTERVAL_MS, ASK_TIMEOUT_MS };
