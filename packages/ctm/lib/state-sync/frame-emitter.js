'use strict';
// State-sync frame emitter — REPLACED IN PLACE: the 33-gate/5-latch emitter is gone. This is release 0.9.33's emitter
// shape, keyed PER CLIENT (a "delivery" = sessionId + clientId + socketGeneration) instead of
// per-session, because CTM (unlike 0.9.33) fans one session out to more than one viewer.
//
// The single in-flight slot is replaced IN PLACE by a BOUNDED WINDOW of unacked frames per delivery
// (Mosh's rule: diff each frame against the last state SENT, and let an ack advance only what is
// assumed received). No flag: the window is the only code path.
//
// The whole state machine, per delivery:
//   mirror updated  -> window full (≥8 frames or ≥256 KiB)?  dirty=true, refuse('window-full')
//                   -> else rate gate                         refuse('rate')
//                   -> owedKeyframe/dims changed -> keyframe   (else diff vs sentGrid)
//                   -> nothing changed (rows+cursor) -> nothing
//   ack(seq)        -> an entry SEQUENCE === seq is in the window -> retire every entry with
//                      seq ≤ seq in order (advance ackedSeq/ackedGridRevision/ackedGrid to that
//                      entry, retire its scroll-out counts, sample RTT from THAT entry only,
//                      never a resent one), then flush one dirty catch-up (bypass rate).
//                      Any other seq -> ignore. NO proofs, NO dispositions, NO suppression.
//   keyframe req    -> ALWAYS served for a known delivery (reset base, clear window, force) UNLESS
//                      a KEYFRAME already in the window is newer than the client's haveSeq (if so,
//                      that keyframe IS the answer). Unknown delivery -> attach, then serve.
//                      Never refused.
//   undeliverable   -> the named seq is in the window: drop every entry with seq ≥ it, keep the
//                      rest (they still reach the client, in order), owe ONE keyframe whose
//                      scroll-out base is the newest kept grid (rows the client already has are not
//                      re-donated). A seq not in the window is a no-op. Do not emit here.
//   sweep           -> the OLDEST entry past stallMs -> clear the window, force a keyframe. Nothing else.
//   attach/detach   -> create/delete the delivery. Nothing else remembers a client.
//
// No suppression latch, no no-audience stand-down, no nack-episode/content-fence bookkeeping, no
// client-fault squelch, no interactive-supersession lane, no revision-store eviction/fencing. A
// delivery has a bounded window of unacked frames; a keyframe either fixes it or the sweep does.

const { computeAnsiPatch } = require('./cell-diff'); const { stripWrapPrefix } = require('./row-serializer');const { paintedFrameField } = require('./painted-frame-field');
const { frameDue, noteEmit, createWindowRefusalRollup } = require('./frame-rate'); const { createDeliverySilence } = require('./delivery-silence'); // the refusal rollup lives in frame-rate.js (no extra pool-host module)
const { ROW_DIGEST_ALGORITHM } = require('../../public/js/state-sync-cell-codec');
const { normalizeMouseTracking, normalizeMouseEncoding } = require('./surface-mouse');
const { surfaceDigestOf } = require('./frame-protocol');

const EMPTY_GRID = { cols: 0, rows: 0, rowAnsi: [] };
const DEFAULT_SCROLL_OUT_MAX = 400;
const DEFAULT_MAX_ACTIVE_CLIENTS = 32;
// The per-delivery unacked window. Module constants, never env flags -- the
// rollback is branch isolation + git revert. Frames are a few KB, so 8 frames stay well under the
// 256 KiB window and the 1 MiB stream high-water; at the 16 ms frame floor 8 frames = 128 ms ahead
// of the oldest ack. Overridable ONLY by the test injection (deps.windowFrames / deps.windowBytes).
const STATE_SYNC_WINDOW_FRAMES = 8;
const STATE_SYNC_WINDOW_BYTES = 262144;

function parseScrollOutMax(value) {
  if (value === null || value === undefined || value === '') return DEFAULT_SCROLL_OUT_MAX;
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return DEFAULT_SCROLL_OUT_MAX;
  return Math.max(0, n);
}

function enabledUnlessZero(value) {
  return String(value == null ? '1' : value) !== '0';
}

function gridsEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  const ra = a.rowAnsi || []; const rb = b.rowAnsi || [];
  if (ra.length !== rb.length) return false;
  const da = Array.isArray(a.rowDigests) ? a.rowDigests : []; const db = Array.isArray(b.rowDigests) ? b.rowDigests : [];
  const digestComparable = da.length === ra.length && db.length === rb.length;
  const wrapComparable = Array.isArray(a.rowWrapped) && Array.isArray(b.rowWrapped); // soft-wrap flag is not in the cell digest
  for (let i = 0; i < ra.length; i++) {
    if (digestComparable ? da[i] !== db[i] : ra[i] !== rb[i]) return false;
    if (wrapComparable && !!a.rowWrapped[i] !== !!b.rowWrapped[i]) return false;
  }
  return true;
}

function revisionGridsEqual(a, b) {
  return gridsEqual(a, b)
    && Number(a?.cols || 0) === Number(b?.cols || 0)
    && Number(a?.rows || 0) === Number(b?.rows || 0)
    && Number(a?.baseRow || 0) === Number(b?.baseRow || 0)
    && cursorsEqual(a?.cursor, b?.cursor);
}

// A keystroke can move the cursor without changing any rendered cell (typing a space onto an already-blank
// composer cell). gridsEqual would then report "unchanged" and the emitter would send nothing, so the space
// stays invisible until a non-blank char finally differs a cell. Treat a cursor move as a real change so a
// (possibly row-empty) frame still carries the advanced cursor to the client.
function cursorsEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return Number(a.row) === Number(b.row) && Number(a.col) === Number(b.col) && !!a.visible === !!b.visible;
}

// Strip ANSI control sequences (CSI/SGR + OSC) so we can tell whether a serialized row has any
// visible glyph. Rows come from SerializeAddon `range`, so a blank row is empty or SGR-only.
const _ANSI_CSI = /\x1b\[[0-9;:?]*[ -/]*[@-~]/g;
const _ANSI_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g;
function _rowHasVisibleContent(rowAnsi) {
  if (!rowAnsi) return false;
  const row = stripWrapPrefix(rowAnsi).replace(_ANSI_OSC, ''); // a wrap prefix reprints the predecessor's glyph, not this row's content
  const text = row.replace(_ANSI_CSI, '');
  if (/\S/.test(text)) return true;
  // Styled blank cells are visible terminal state (background, foreground, or
  // attributes) even though their glyphs are spaces. A reset-only serializer
  // row remains the transient blank sentinel; any other SGR is authoritative.
  const sgr = row.match(/\x1b\[[0-9;]*m/g) || [];
  return sgr.some((sequence) => !/^\x1b\[(?:0*)m$/.test(sequence));
}

// True when the mirror looks like a CLEARED-but-not-yet-redrawn screen: every row is blank AND the
// cursor is parked at home (row <= 1). This is the transient an agent (Claude) shows between its
// resume clear (ESC[2J/home) and its multi-second redraw. Shipping a keyframe in this state paints a
// blank screen with the caret at row 1; we defer it instead (see onKeyframeReq/onRestoreApplied).
function gridIsBlankAtHome(grid) {
  if (!grid) return true;
  const cur = grid.cursor || {};
  if (Number(cur.row || 0) > 1) return false; // cursor already placed by the redraw ⇒ not the blank transient
  const rows = grid.rowAnsi || [];
  for (let i = 0; i < rows.length; i++) if (_rowHasVisibleContent(rows[i])) return false;
  return true;
}

// Mouse mode is carried on the surface payload (every keyframe and every delta) but is NOT part of
// surface IDENTITY: it is not geometry, it invalidates no rendered row, and forcing a keyframe on
// every mode toggle would manufacture a keyframe storm. Identity is dims + bufferType + a shrinking
// baseRow (a resumed session's PTY snapping to a smaller scrollback window).
function surfaceIdentityChanged(state, grid) {
  if (!state.surfaceIdentity) return true;
  const previous = state.surfaceIdentity;
  return Number(previous.rows) !== Number(grid?.rows || 0)
    || Number(previous.cols) !== Number(grid?.cols || 0)
    || String(previous.bufferType || 'normal') !== String(grid?.bufferType || 'normal')
    || Number(grid?.baseRow || 0) < Number(previous.baseRow || 0);
}

function commitSurfaceIdentity(state, grid, changed) {
  if (changed) state.surfaceEpoch = Math.max(0, Number(state.surfaceEpoch || 0)) + 1;
  state.surfaceIdentity = {
    rows: Number(grid?.rows || 0),
    cols: Number(grid?.cols || 0),
    baseRow: Number(grid?.baseRow || 0),
    bufferType: String(grid?.bufferType || 'normal'),
  };
  return Math.max(1, Number(state.surfaceEpoch || 0));
}

function frameAuthority(state, grid, patch, keyframe, surfaceChanged) {
  const rows = Number(grid?.rows || 0);
  const changedRows = keyframe
    ? Array.from({ length: rows }, (_, index) => index + 1)
    : (Array.isArray(patch?.changedRows) ? patch.changedRows.slice() : []);
  const digests = Array.isArray(grid?.rowDigests) ? grid.rowDigests : [];
  const epoch = commitSurfaceIdentity(state, grid, surfaceChanged);
  // Whole-surface digest; omitted, never null, when incomplete.
  const surfaceDigest = surfaceDigestOf(grid);
  return {
    protocolVersion: 2,
    kind: keyframe ? 'keyframe' : 'delta',
    surface: {
      id: 'live', epoch, top: 1, rows, cols: Number(grid?.cols || 0),
      mouse: {
        tracking: normalizeMouseTracking(grid?.mouseTracking),
        encoding: normalizeMouseEncoding(grid?.mouseEncoding),
      },
    },
    changedRows,
    changedRowCount: changedRows.length,
    rowDigests: {
      algorithm: String(grid?.digestAlgorithm || ROW_DIGEST_ALGORITHM),
      values: changedRows.map((row) => String(digests[row - 1] || '')),
    },
    ...(surfaceDigest !== undefined ? { surfaceDigest } : {}),
  };
}

function newSessionState() {
  return {
    nextSeq: 0,          // one monotonic allocator per session, shared by every delivery (never reused)
    clients: new Map(),  // deliveryKey -> { clientId, socketGeneration, state }
    bootstrapReservations: new Map(),
    restoreClients: new Map(), // deliveryKey -> { seq } -- dedupes onRestoreApplied by clientRestoreSeq
    flooding: false,
    clientOverCapacity: 0, // Diagnostic only -- attach is never refused
    ignoredAckNoDelivery: 0, // Acks naming a clientId/socketGeneration with no delivery
    pendingRestoreKeyframe: false, // clientId-less restore-hold (v0933 shape: session-scoped)
    latestEchoedThroughSeq: 0,     // highest echoedThroughSeq seen, for a keyframe-req that names no ctx
  };
}

function newDeliveryState() {
  return {
    ackedGrid: EMPTY_GRID,
    ackedSeq: 0,
    ackedGridRevision: 0,
    // The unacked window, ordered oldest→newest, and the last state SENT (the
    // assumed receiver state a fresh delta diffs against). inFlightSeq/inFlightKind/inFlightAt are
    // DERIVED from the OLDEST entry by syncOldest() and kept for readers/tests.
    inFlight: [],
    inFlightBytes: 0,
    inFlightSeq: 0,
    inFlightAt: 0,
    inFlightKind: '', // report-only, for onRefused's gate name
    sentGrid: EMPTY_GRID,
    sentSeq: 0,
    sentGridRevision: 0,
    resetBaseGrid: null, // The scroll-out base for the keyframe after a mid-window drop
    dirty: false,
    owedKeyframe: false,
    fr: { lastEmitAt: 0 },
    flooding: false,
    firstActivityAt: 0,
    lastAckAt: 0,
    lastAckClientId: '',
    pendingScrollbackRows: [],
    pendingScrollbackElidedCount: 0,
    pendingClearScrollback: false,    // a clearScrollback request coalesced behind a full window
    surfaceEpoch: 0,
    surfaceIdentity: null,
    sweepResends: 0, // how many times sweepStalledInFlight has re-emitted into this delivery since its last ack
    // Acks this delivery's client sent that named a seq no longer in the window
    // (swept, retired by a cumulative ack, or never minted), and the last such seq. Reported on the
    // ack-stall row; nothing gates on them.
    ignoredAcks: 0,
    lastIgnoredAckSeq: 0,
    // A bootstrap-gate release -- the client
    // refused frames up to lastSupersededSeq, so the window was emptied early instead of waiting
    // out the 3 s stall sweep. Reported on the ack-stall row beside the ignored-ack counters.
    supersededReleases: 0,
    lastSupersededSeq: 0,
    // This delivery's
    // own measured ack RTT, so the lost-ack watchdog is sized from the
    // real round trip instead of one global 3 s constant. Per DELIVERY, so a slow viewer's history
    // never inflates a fast viewer's stall.
    srttMs: 0,
    rttvarMs: 0,
    rttSamples: 0,
  };
}

function deliveryKey(clientId, socketGeneration) {
  return JSON.stringify([String(clientId || ''), Number(socketGeneration || 0)]);
}

// The ONE place the derived oldest-entry fields are maintained. Called after
// every window change (push, retire, clear) so inFlightSeq/inFlightKind/inFlightAt always name the
// OLDEST unacked entry (0/''/0 when the window is empty), which is what the sweep and the
// diagnostics read.
function syncOldest(s) {
  const oldest = s.inFlight[0];
  s.inFlightSeq = oldest ? oldest.seq : 0;
  s.inFlightKind = oldest ? oldest.kind : '';
  s.inFlightAt = oldest ? oldest.at : 0;
}

// Hand one lost-ack recovery to the caller's report-only hook. The recovery has
// ALREADY happened by the time this runs, so a throwing hook is swallowed rather than allowed to
// abort the sweep mid-loop.
function _noteRecovered(opts, id, info) {
  try {
    if (opts && typeof opts.onRecovered === 'function') opts.onRecovered(id, info);
  } catch {
    // expected: diagnostics hook fault never breaks recovery
  }
}

// Hand ONE matched ack's round trip to the caller's report-only hook, while both legs are
// still knowable — the host leg is measured here (send -> ack), the main leg is passed through from
// the worker (`ctx.mainRttMs`, the ledger's own sentAt delta). Diagnostics only: the ack has already
// been applied by the time this runs, so a throwing hook is swallowed rather than allowed to abort
// the delivery's ack path.
function _noteAcked(deps, id, info) {
  try {
    if (deps && typeof deps.onAcked === 'function') deps.onAcked(id, info);
  } catch {
    /* expected: report-only diagnostics hook must never break the ack path */
  }
}

// Fold one measured ack RTT into the delivery's SRTT/RTTVAR. The first sample seeds SRTT = R and
// RTTVAR = R/2; every later sample uses  RTTVAR = 3/4·RTTVAR + 1/4·|SRTT − R|  then
// SRTT = 7/8·SRTT + 1/8·R. A non-finite or negative sample (clock skew, a stale inFlightAt) is
// dropped rather than allowed to poison the estimate.
function noteAckRtt(state, sampleMs) {
  if (!state) return;
  const r = Number(sampleMs);
  if (!Number.isFinite(r) || r < 0) return;
  if (!Number(state.rttSamples)) {
    state.srttMs = r;
    state.rttvarMs = r / 2;
  } else {
    const srtt = Number(state.srttMs) || 0;
    state.rttvarMs = 0.75 * (Number(state.rttvarMs) || 0) + 0.25 * Math.abs(srtt - r);
    state.srttMs = 0.875 * srtt + 0.125 * r;
  }
  state.rttSamples = Number(state.rttSamples || 0) + 1;
}

// A delivery with no ack sample yet keeps the caller's CEILING (today's fixed 3 s), so the very
// first attach can never be spuriously recovered. Once sampled, the stall is clamp(SRTT + 4·RTTVAR)
// bounded below by the private-path floor (mosh's MIN_RTO intuition) and above by the same
// ceiling (the CTM_STATE_SYNC_INFLIGHT_STALL_MS override).
function stallMsFor(state, opts) {
  const ceilingMs = Number(opts && opts.ceilingMs);
  const ceiling = Number.isFinite(ceilingMs) ? ceilingMs : 0;
  const rawFloor = Number(opts && opts.floorMs);
  const floor = Number.isFinite(rawFloor) ? rawFloor : 250;
  if (!state || !Number(state.rttSamples)) return ceiling;
  const rto = (Number(state.srttMs) || 0) + 4 * (Number(state.rttvarMs) || 0);
  return Math.min(ceiling, Math.max(floor, rto));
}

// The client
// REFUSED every state-sync frame that reached it before its bootstrap base (terminal-bootstrap-client.js
// validateDelta -> gate-base) and reports the highest seq it threw away. Until this input existed the
// emitter never learned the frame was discarded, so it stayed in the window and wedged later deltas
// (the keystroke echo) behind a window-full refusal until sweepStalledInFlight force-resent after 3 s.
//
// RELEASE-ONLY -- nothing was applied, so the window empties and the diff base rewinds to the last
// ACKED state, which is what the client really holds (the bootstrap base IS the recoverer). No keyframe
// is owed, onKeyframeReq is not called, owedKeyframe is left alone, and ackedSeq/ackedGrid never move.
// Kept outside createFrameEmitter so that closure stays inside its function-size budget.
function releaseSupersededDelivery(session, ctx) {
  const delivery = ctx.clientId ? session.clients.get(deliveryKey(ctx.clientId, ctx.socketGeneration)) : null;
  if (!delivery) return false;
  const s = delivery.state;
  const n = Number(ctx.seq || 0);
  // Only a seq this window actually carries releases anything: a seq already acked/swept names a
  // frame the client is not holding, so there is nothing to release.
  if (!s.inFlight.some((e) => e.seq <= n)) return false;
  s.inFlight = [];
  s.inFlightBytes = 0;
  s.sentSeq = s.ackedSeq;
  s.sentGrid = s.ackedGrid;
  s.sentGridRevision = s.ackedGridRevision;
  s.dirty = true;
  s.supersededReleases = Number(s.supersededReleases || 0) + 1;
  s.lastSupersededSeq = n;
  syncOldest(s);
  return true;
}

function createFrameEmitter(deps) {
  deps = deps || {};
  const send = deps.send || (() => {});
  // Report-only hook so a caller can attribute a refused emit to its exact
  // gate. The enum is reduced to the two gates that still exist: window-full | rate (see
  // lib/typing-interaction-trace.js GATES; the old in-flight-* names are kept there so older
  // rows still parse).
  const onRefused = deps.onRefused || (() => {});
  const log = deps.log || (() => {});
  const extractGrid = deps.extractGrid || (() => EMPTY_GRID);
  const now = deps.now || (() => Date.now());
  const frameOpts = deps.frameOpts || {};
  // The window bounds are module constants, overridable ONLY by the test injection --
  // never an env flag.
  const windowFrames = Math.max(1, Number(deps.windowFrames) || STATE_SYNC_WINDOW_FRAMES);
  const windowBytes = Math.max(1, Number(deps.windowBytes) || STATE_SYNC_WINDOW_BYTES);
  const scrollOutMax = parseScrollOutMax(
    deps.scrollOutMax ?? frameOpts.scrollOutMax ?? process.env.CTM_STATE_SYNC_SCROLL_OUT_MAX
  );
  const burstScrollOutEnabled = deps.burstScrollOutEnabled ?? frameOpts.burstScrollOutEnabled
    ?? enabledUnlessZero(process.env.CTM_STATE_SYNC_BURST_SCROLLOUT);
  const getOutputProvenance = deps.getOutputProvenance || (() => null);
  // The per-DELIVERY
  // viewing test. A delivery is identified by (clientId, socketGeneration) -- the same pair
  // deliveryKey() already keys on -- so this dep is asked about THAT delivery, never about the
  // session as a whole (the session-level test is opts.hasViewers, kept for the sweep's own
  // session-hidden rule). Absent => every delivery counts as viewing, which is today's behaviour
  // byte-for-byte (frames to every attached delivery), so an unwired caller keeps the old wire.
  const isDeliveryViewing = deps.isDeliveryViewing || (() => true);
  const deliveryIsViewing = (id, delivery) => !!isDeliveryViewing(id, delivery.clientId, delivery.socketGeneration);
  const sessions = new Map(); const silence = createDeliverySilence({ now }); const refusalRollup = createWindowRefusalRollup({ now, isRelayed: deps.isRelayedDelivery, onRollup: deps.onWindowRefusalRollup }); // per-minute window-full count, relayed vs local
  // The active-client-capacity cap no longer refuses an attach -- it is a diagnostic count only
  // (session.clientOverCapacity), read by getSessionMemoryStats-style reporting. Every client
  // that declares itself a viewer gets a delivery.
  const maxActiveClients = Math.max(1, Number(deps.maxActiveClients) || DEFAULT_MAX_ACTIVE_CLIENTS);

  function st(id) {
    let s = sessions.get(id);
    if (!s) {
      s = newSessionState(); s.sessionId = id;
      sessions.set(id, s);
    }
    return s;
  }

  function forEachDelivery(id, fn) {
    for (const delivery of st(id).clients.values()) fn(delivery);
  }

  // The scroll-out reconciliation helper (see cell-diff): on a partial scroll, fetch the FINAL
  // content of the rows about to scroll off the client's viewport so rows overwritten-then-scrolled
  // within this frame window land in the client's scrollback with their final content.
  function scrollOutRecovery(id, ackedGrid, grid) {
    const baseRows = Number(ackedGrid?.rowAnsi?.length || 0);
    if (baseRows === 0) return { rows: null, elided: 0, delta: 0 };
    const prevBase = Number(ackedGrid.baseRow) || 0;
    const nextBase = Number(grid.baseRow) || 0;
    const delta = Math.max(0, nextBase - prevBase);
    if (delta === 0 || typeof deps.extractScrolledOutRows !== 'function') return { rows: null, elided: 0, delta };
    const nextRows = (grid.rowAnsi || []).length;
    const prevRows = (ackedGrid.rowAnsi || []).length;
    const partialScroll = delta < nextRows && prevRows === nextRows;
    const mustProtectBurst = burstScrollOutEnabled && (delta >= nextRows || prevRows !== nextRows || delta > scrollOutMax);
    const fetchCount = (partialScroll || mustProtectBurst) ? Math.min(delta, scrollOutMax) : 0;
    if (fetchCount === 0) return { rows: mustProtectBurst ? [] : null, elided: mustProtectBurst ? delta : 0, delta };
    const fetchStart = delta > fetchCount ? nextBase - fetchCount : prevBase;
    try {
      const rows = deps.extractScrolledOutRows(id, fetchStart, fetchCount);
      if (Array.isArray(rows)) return { rows, elided: delta - rows.length, delta };
      return { rows: mustProtectBurst ? [] : null, elided: mustProtectBurst ? delta : 0, delta };
    } catch {
      return { rows: mustProtectBurst ? [] : null, elided: mustProtectBurst ? delta : 0, delta };
    }
  }

  // `recoveredRows`/`elidedCount` come straight from scrollOutRecovery -- both null/0 means no
  // recovery was attempted at all (no extractScrolledOutRows dep, or the burst kill switch), which
  // must NOT be padded into a synthetic elision marker (that would defeat the kill switch). The one
  // reconstruction this still does for free: a small delta the OLD acked grid's own rows already
  // cover (no dep needed for that -- it's just the acked content shifting into scrollback).
  function scrollbackBatch(ackedGrid, delta, recoveredRows, elidedCount) {
    const count = Math.max(0, Number(delta || 0));
    let rows = Array.isArray(recoveredRows) ? recoveredRows.map((row) => String(row == null ? '' : row)) : [];
    const elided = Math.max(0, Number(elidedCount || 0));
    if (!rows.length && !elided && count > 0 && count < Number(ackedGrid?.rowAnsi?.length || 0)) {
      rows = ackedGrid.rowAnsi.slice(0, count).map((row) => String(row == null ? '' : row));
    }
    return { rows, elided };
  }

  // The one send path. Gate 2 budget: ≤72 lines / 8 ifs / 6 returns.
  function emit(id, delivery, opts = {}) {
    const session = st(id);
    const s = delivery.state;
    const t = now();
    const grid = extractGrid(id) || EMPTY_GRID;
    const identityChanged = surfaceIdentityChanged(s, grid);
    // A delta diffs against the last state SENT (the assumed receiver state), not the last
    // acked one -- with a window, several frames can be unacked and each must build on its
    // predecessor. The first frame of a delivery (or after any reset) is still a keyframe: the
    // keyframe rule keys on sentSeq === 0, never ackedSeq (which stays 0 until the first ack, so
    // every emit before it would otherwise be a keyframe).
    const keyframeFrame = !!opts.force || !!s.owedKeyframe || identityChanged || Number(s.sentSeq || 0) === 0;
    // After a mid-window drop the next keyframe re-donates scroll-out rows against the
    // newest KEPT entry's grid (the client already has those rows), then the override is consumed.
    const baseGrid = keyframeFrame
      ? (s.resetBaseGrid || s.ackedGrid || EMPTY_GRID)
      : (s.sentGrid || EMPTY_GRID);
    if (keyframeFrame) s.resetBaseGrid = null;
    const cursorMoved = !cursorsEqual(grid.cursor, baseGrid.cursor);
    // No pending-scrollback term: a refused update leaves nothing owed, because the next emit
    // recomputes its scroll-out rows against sentGrid (and a drop forces a keyframe).
    if (!keyframeFrame && !cursorMoved && !opts.clearScrollback && gridsEqual(grid, baseGrid)) {
      return false;
    }
    // Each frame carries exactly the scroll-out rows between ITS base and its grid. For a delta that
    // is the predecessor frame's grid; for a keyframe it is the delivery's own last-known grid (a
    // WIRE reset declares baseSeq 0, but the internal diff base is only discarded by
    // resetDeliveryBaseline -- a snapshot/restore reset, where ackedGrid is already EMPTY_GRID here
    // and scrollOutRecovery is naturally a no-op) or the kept base a drop left behind.
    const recovery = scrollOutRecovery(id, baseGrid, grid);
    const batch = recovery.delta > 0 ? scrollbackBatch(baseGrid, recovery.delta, recovery.rows, recovery.elided) : { rows: [], elided: 0 };
    // The frame's (and its window entry's) scroll-out counts are THIS frame's batch only -- a later
    // frame must never re-advertise rows/elision an earlier unacked frame carried (the client draws
    // one elision marker per frame that reports scrollbackElidedCount > 0). pendingScrollback* is
    // the queue of rows carried by the unacked frames; onAck retires each entry's share in order.
    if (keyframeFrame || opts.clearScrollback) { s.pendingScrollbackRows = []; s.pendingScrollbackElidedCount = 0; }
    s.pendingScrollbackRows = s.pendingScrollbackRows.concat(batch.rows);
    s.pendingScrollbackElidedCount += batch.elided;
    const pendingRowCount = batch.rows.length;
    const pendingElidedCount = batch.elided;
    const scrollbackDelta = recovery.delta;
    let patch = computeAnsiPatch(baseGrid, grid, {
      scrolledOutRows: batch.rows, scrolledOutElidedCount: batch.elided,
      clearScrollback: opts.clearScrollback, keyframe: keyframeFrame,
    });
    if (!patch.ansi && !keyframeFrame && !cursorMoved && !opts.clearScrollback) return false;
    session.nextSeq += 1;
    const seq = session.nextSeq;
    if (!s.firstActivityAt) s.firstActivityAt = t;
    noteEmit(s.fr, t);
    s.dirty = false;
    s.owedKeyframe = false; silence.noteSent(session, s, seq, t);
    const provenance = getOutputProvenance(id) || {};
    // A cursor-only move (no cell changed) still owes a digest for the cursor's OWN row -- the
    // client verifies the presentation row it just repositioned onto, not just changed cells.
    if (cursorMoved && !keyframeFrame) {
      const cursorRows = new Set(Array.isArray(patch.changedRows) ? patch.changedRows : []);
      const gridRows = Number(grid.rows) || 0;
      for (const row of [Number(baseGrid.cursor?.row || 0), Number(grid.cursor?.row || 0)]) {
        if (row > 0 && row <= gridRows) cursorRows.add(row);
      }
      patch = { ...patch, changedRows: Array.from(cursorRows).sort((a, b) => a - b) };
      patch.changedRowCount = patch.changedRows.length;
    }
    const authority = frameAuthority(s, grid, patch, keyframeFrame, identityChanged);
    const frame = {
      type: 'frame', id, seq, gridRevision: seq, baseGridRevision: keyframeFrame ? 0 : Number(s.sentGridRevision || 0),
      ...authority,
      keyframe: keyframeFrame, displayStable: keyframeFrame,
      ...paintedFrameField(deps, id, keyframeFrame, baseGrid, grid), // The reader's painted-row position (and the rows this viewer lacks)
      scrollbackDelta,
      ...(pendingRowCount > 0 ? { scrollbackRowCount: pendingRowCount } : {}),
      ...(pendingElidedCount > 0 ? { scrollbackElidedCount: pendingElidedCount } : {}),
      baseSeq: keyframeFrame ? 0 : Number(s.sentSeq || 0),
      ansiPatch: patch.ansi,
      cursor: grid.cursor || null,
      rows: Number(grid.rows) || 0,
      cols: Number(grid.cols) || 0,
      echoedThroughSeq: Number(opts.echoedThroughSeq || 0),
      clearScrollback: !!opts.clearScrollback,
      liveOutputSeq: Math.max(0, Number(opts.liveOutputSeq ?? provenance.liveOutputSeq ?? 0) || 0),
      outputEpoch: String(opts.outputEpoch ?? provenance.outputEpoch ?? ''),
      targetClientId: String(delivery.clientId || ''),
      targetSocketGeneration: Number(delivery.socketGeneration || 0),
      ...(opts.requestToken ? { requestToken: String(opts.requestToken) } : {}),
    };
    send(id, frame);
    // The entry is the retire-on-ack record -- its byte cost bounds the window, and its
    // scroll-out counts are retired when (and only when) this seq is acked.
    const bytes = Buffer.byteLength(String(patch.ansi || ''), 'utf8');
    s.inFlight.push({
      seq, at: t, kind: keyframeFrame ? 'keyframe' : 'delta', grid, bytes,
      scrollbackRowCount: pendingRowCount,
      scrollbackElidedCount: pendingElidedCount,
    });
    s.inFlightBytes += bytes;
    s.sentGrid = grid;
    s.sentSeq = seq;
    s.sentGridRevision = seq;
    syncOldest(s);
    return true;
  }

  // A snapshot/restore reset: the client's baseline is now a byte shape this module never saw, so
  // the OLD acked grid can no longer be trusted even as a scroll-out diff base (matching
  // suppressScrollOutRecovery below).
  function resetDeliveryBaseline(state) {
    clearInFlightOnly(state);
    state.pendingScrollbackRows = [];
    state.pendingScrollbackElidedCount = 0;
    state.ackedGrid = EMPTY_GRID;
    state.ackedSeq = 0;
    state.ackedGridRevision = 0;
    // The SENT baseline is gone too -- the next emit is a keyframe (sentSeq 0 still fails
    // the keyframe rule) and must not diff against a state the client never had.
    state.sentGrid = EMPTY_GRID;
    state.sentSeq = 0;
    state.sentGridRevision = 0;
    state.resetBaseGrid = null;
  }

  // A keyframe-req / lost-ack recovery is a WIRE reset (frame.baseSeq/baseGridRevision go to 0 --
  // the client repaints everything) but internally keeps the delivery's own last-known grid as the
  // scroll-out diff base, exactly like the sweep's lost-ack recovery always has -- otherwise a
  // desync resync would silently drop whatever scrolled out of view since the last ack. "Clear in flight"
  // now means EMPTY THE WHOLE WINDOW.
  function clearInFlightOnly(state) {
    state.inFlight = [];
    state.inFlightBytes = 0;
    state.pendingClearScrollback = false;
    state.dirty = false;
    syncOldest(state);
  }

  // The clientId-less keyframe entry point (resize / set-visibility / restore-hold release / a
  // clientId-less restore-applied): there is no shared baseline to rewind, so force one keyframe
  // from EVERY live delivery. `ctx.deferIfBlank` preserves the restore-hold: a blank cleared mirror
  // latches session.pendingRestoreKeyframe instead of shipping a blank keyframe with the caret at
  // row 1; onMirrorUpdated's own deferred drain releases it once real content lands.
  function keyframeAllDeliveries(id, ctx) {
    const session = st(id);
    if (ctx && ctx.deferIfBlank && gridIsBlankAtHome(extractGrid(id) || EMPTY_GRID)) {
      session.pendingRestoreKeyframe = true;
      return false;
    }
    session.pendingRestoreKeyframe = false;
    let sent = false;
    forEachDelivery(id, (delivery) => {
      clearInFlightOnly(delivery.state);
      sent = emit(id, delivery, {
        force: true, requestToken: ctx && ctx.requestToken,
        echoedThroughSeq: Number(session.latestEchoedThroughSeq || 0),
      }) || sent;
    });
    return sent;
  }

  const emitter = {
    // ctx.echoedThroughSeq/bypassRate are pass-through; the rate floor is skipped when bypassRate is
    // set (the worker's own trailing debounce already paced this emit) OR a keyframe is forced.
    onMirrorUpdated(id, ctx) {
      ctx = ctx || {};
      const session = st(id);
      session.latestEchoedThroughSeq = Math.max(Number(session.latestEchoedThroughSeq || 0), Number(ctx.echoedThroughSeq || 0));
      if (session.clients.size === 0 && session.bootstrapReservations.size > 0) { silence.latchSessionEmpty(session, now()); return false; }
      if (session.pendingRestoreKeyframe) {
        if (gridIsBlankAtHome(extractGrid(id) || EMPTY_GRID)) return false;
        session.pendingRestoreKeyframe = false;
        let sent = false;
        forEachDelivery(id, (delivery) => {
          // The deferred-drain path is the same rule as the ordinary one -- a
          // delivery that no longer views this session is owed a keyframe, not sent one.
          if (!deliveryIsViewing(id, delivery)) { delivery.state.owedKeyframe = true; silence.latch(delivery.state, 'not-viewing', now()); return; }
          sent = emit(id, delivery, {
            force: true, echoedThroughSeq: ctx.echoedThroughSeq, clearScrollback: ctx.clearScrollback,
            liveOutputSeq: ctx.liveOutputSeq, outputEpoch: ctx.outputEpoch,
          }) || sent;
        });
        return sent;
      }
      let sent = false;
      forEachDelivery(id, (delivery) => {
        const s = delivery.state;
        // A delivery whose client no longer views this session gets NO frame.
        // It owes a keyframe instead, so regaining the view (set-viewing -> onKeyframeReq, which is
        // an explicit path and always served) resynchronises it. Deliberately NOT a refusal: there
        // is no gate to attribute, so onRefused stays silent.
        if (!deliveryIsViewing(id, delivery)) { s.owedKeyframe = true; silence.latch(s, 'not-viewing', now()); return; }
        // Refuse ONLY when the window is full -- one frame in flight no longer holds a
        // newer echo back. The bound is frames OR bytes; nothing else refuses.
        if (s.inFlight.length >= windowFrames || s.inFlightBytes >= windowBytes) {
          s.dirty = true; refusalRollup.note(delivery);
          if (ctx.clearScrollback) s.pendingClearScrollback = true;
          onRefused(id, 'window-full', {
            inFlightCount: s.inFlight.length, inFlightBytes: s.inFlightBytes,
            oldestSeq: s.inFlightSeq, oldestKind: s.inFlightKind,
            oldestAgeMs: Math.max(0, now() - Number(s.inFlightAt || now())),
          });
          return;
        }
        const t = now();
        // "the first frame of this delivery" is sentSeq === 0, not ackedSeq === 0 -- with a
        // window, every emit before the first ack would otherwise be a forced keyframe.
        const forced = !!s.owedKeyframe || Number(s.sentSeq || 0) === 0;
        if (!forced && !ctx.bypassRate && !frameDue(s.fr, t, { ...frameOpts, flooding: s.flooding })) {
          onRefused(id, 'rate', {});
          return;
        }
        sent = emit(id, delivery, {
          bypassRate: ctx.bypassRate,
          echoedThroughSeq: ctx.echoedThroughSeq,
          clearScrollback: ctx.clearScrollback,
          liveOutputSeq: ctx.liveOutputSeq,
          outputEpoch: ctx.outputEpoch,
        }) || sent;
      });
      return sent;
    },

    // A CUMULATIVE ack -- retire every in-flight entry with seq ≤ n in order, advance the
    // committed base to entry n, flush one dirty catch-up. A seq with no matching entry is ignored:
    // no proofs, no dispositions, no suppression. Gate 2 budget: ≤32 lines / 3 ifs / 3 returns.
    onAck(id, seq, ctx) {
      const session = st(id);
      const n = Number(seq || 0);
      const clientKey = deliveryKey(ctx && ctx.clientId, ctx && ctx.socketGeneration);
      const delivery = ctx && ctx.clientId ? session.clients.get(clientKey) : null;
      // An ack naming no delivery at all has no delivery state to count on, so it
      // lands on the session. A zero seq names nothing either, and is not counted as a miss.
      if (!n || !delivery) {
        if (n && !delivery) session.ignoredAckNoDelivery = Number(session.ignoredAckNoDelivery || 0) + 1;
        return false;
      }
      const s = delivery.state;
      const entry = s.inFlight.find((e) => e.seq === n);
      // A seq no longer in the window (swept, retired by a cumulative ack, or
      // never minted) was silent before this; count it and remember the last one, so a client still
      // acking seqs the sweep already cleared is visible in the ack-stall row.
      if (!entry) { s.ignoredAcks = Number(s.ignoredAcks || 0) + 1; s.lastIgnoredAckSeq = n; return false; }
      // Report this ack's two round-trip legs BEFORE the window is retired --
      // `entry.at` names the send time of the seq just matched.
      _noteAcked(deps, id, {
        seq: n,
        clientId: String((ctx && ctx.clientId) || ''),
        socketGeneration: Number((ctx && ctx.socketGeneration) || 0),
        hostRttMs: Math.max(0, now() - Number(entry.at || now())),
        mainRttMs: (ctx && ctx.mainRttMs) ?? -1,
        windowFrames: STATE_SYNC_WINDOW_FRAMES,
      });
      // Sample the RTT of EXACTLY the entry named (Karn's algorithm). A sweep re-emit mints a NEW
      // seq, so its ack is unambiguous and samples; a late ack for a swept seq matches no entry.
      noteAckRtt(s, now() - Number(entry.at || now()));
      // Retire every entry at or below n, in order: exactly the scroll-out rows/elision each of
      // those frames carried are now represented in the client's own scrollback -- never more.
      for (const retired of s.inFlight) {
        if (retired.seq > n) break;
        if (retired.scrollbackRowCount > 0) s.pendingScrollbackRows.splice(0, retired.scrollbackRowCount);
        if (retired.scrollbackElidedCount > 0) {
          s.pendingScrollbackElidedCount = Math.max(0, s.pendingScrollbackElidedCount - retired.scrollbackElidedCount);
        }
        s.inFlightBytes = Math.max(0, s.inFlightBytes - Number(retired.bytes || 0));
      }
      s.inFlight = s.inFlight.filter((e) => e.seq > n);
      s.ackedSeq = n;
      s.ackedGridRevision = n; // this module's own convention: gridRevision === the seq that minted it
      s.ackedGrid = entry.grid || s.ackedGrid || EMPTY_GRID;
      s.sweepResends = 0;
      s.lastAckAt = now();
      s.lastAckClientId = String(ctx.clientId || '');
      syncOldest(s);
      // holdCatchUp is pacing, not refusal: the caller is mid synchronized-output block and its
      // own held-emit retry calls onMirrorUpdated when the block closes; dirty stays set.
      if (!s.dirty || ctx.holdCatchUp) return false;
      if (s.inFlight.length >= windowFrames || s.inFlightBytes >= windowBytes) return false;
      s.dirty = false;
      const clearScrollback = s.pendingClearScrollback;
      s.pendingClearScrollback = false;
      return emit(id, delivery, { bypassRate: true, clearScrollback, echoedThroughSeq: Number(session.latestEchoedThroughSeq || 0) });
    },

    // Release-only bootstrap-gate input -- see releaseSupersededDelivery above.
    onSupersededByBootstrap(id, ctx) { return releaseSupersededDelivery(st(id), ctx || {}); },

    // ALWAYS served for a known delivery. An unknown delivery is attached (subject to the same
    // capacity cap any other attach honors), then served -- never refused. A request
    // naming the client's own baseline seq is a NO-OP when this delivery already has a KEYFRAME in
    // flight whose seq is ABOVE that baseline -- that keyframe IS the answer, so forcing another
    // would double-send. Any other shape (no haveSeq, a delta in flight, an older-or-equal
    // baseline, an unknown delivery) is served exactly as before. Gate 2 budget: ≤20 lines /
    // 3 ifs / 3 returns.
    onKeyframeReq(id, ctx) {
      ctx = ctx || {};
      if (!ctx.clientId) return keyframeAllDeliveries(id, ctx);
      const session = st(id);
      const clientKey = deliveryKey(ctx.clientId, ctx.socketGeneration);
      let delivery = session.clients.get(clientKey);
      if (!delivery) {
        if (!emitter.noteClientAttached(id, ctx.clientId, { socketGeneration: ctx.socketGeneration })) return false;
        delivery = session.clients.get(clientKey);
        // Attaching itself already shipped a fresh (non-blank) baseline for this brand-new
        // delivery -- that IS the keyframe this request wanted, so serving a second one would
        // double-send. A blank cold attach ships nothing, so fall through and force one below.
        // A worker bootstrap reservation for this client (reserveBootstrap) attaches without a
        // delivery -- the bootstrap's base IS its first keyframe; nothing to force here.
        if (!delivery || delivery.state.inFlight.length > 0) return true;
      }
      // A KEYFRAME anywhere in the window whose seq is above the client's baseline already
      // answers this request (the client will apply it and move its baseline), so re-serving would
      // double-send. Any other shape (no haveSeq, deltas only, an older-or-equal baseline) is served.
      if (Number.isSafeInteger(ctx.haveSeq) && ctx.haveSeq >= 0
          && delivery.state.inFlight.some((e) => e.kind === 'keyframe' && Number(e.seq) > ctx.haveSeq)) return true;
      clearInFlightOnly(delivery.state);
      return emit(id, delivery, {
        force: true, requestToken: ctx.requestToken,
        echoedThroughSeq: Number(session.latestEchoedThroughSeq || 0),
      });
    },

    forceKeyframeAll(id, ctx) {
      return keyframeAllDeliveries(id, ctx);
    },

    // Client confirmed a full snapshot/reset was actually applied. Resets that one delivery's
    // baseline and ships a forced keyframe. A clientId-less call resets every live delivery (a
    // worker-internal restore-hold-release trigger).
    onRestoreApplied(id, ctx) {
      ctx = ctx || {};
      const session = st(id);
      const restoreSeq = Number(ctx.clientRestoreSeq || 0);
      const clientId = String(ctx.clientId || '');
      if (!clientId) return keyframeAllDeliveries(id, { deferIfBlank: ctx.deferIfBlank !== false, requestToken: ctx.requestToken });
      const socketGeneration = Number(ctx.socketGeneration || 0);
      const clientKey = deliveryKey(clientId, socketGeneration);
      const previous = session.restoreClients.get(clientKey) || { seq: 0 };
      if (restoreSeq && restoreSeq <= Number(previous.seq || 0)) return false;
      session.restoreClients.set(clientKey, { seq: restoreSeq });
      if (session.restoreClients.size > 64) session.restoreClients.delete(session.restoreClients.keys().next().value);
      const delivery = session.clients.get(clientKey);
      if (!delivery) return false;
      resetDeliveryBaseline(delivery.state);
      if (ctx.deferIfBlank && gridIsBlankAtHome(extractGrid(id) || EMPTY_GRID)) return false;
      return emit(id, delivery, { force: true, echoedThroughSeq: Number(session.latestEchoedThroughSeq || 0) });
    },

    // Lost-ack watchdog: the OLDEST unacked entry past its stall is treated as lost.
    // Clear the WHOLE window (does NOT advance ackedGrid -- no apply was ever confirmed) and force a
    // fresh keyframe of the LATEST grid under a NEW seq (Karn: no seq is ever re-sent). A
    // session with no viewers (opts.hasViewers false) is not a lost frame: nothing is re-sent to it
    // (a hidden tab would otherwise be re-sent to forever); the window is cleared with a keyframe owed,
    // and regaining a viewer forces it. Gate 2 budget: ≤24 lines / 4 ifs / 2 returns.
    // every recovery is reported to `opts.onRecovered(id, {inFlightKind, inFlightAgeMs, stallMs,
    // hidden})` — diagnostics only, read BEFORE the in-flight slot is cleared.
    // the stall is now PER DELIVERY (`stallMsFor`, sized from that delivery's
    // own measured ack RTT); `opts.stallMs` is the ceiling and `opts.floorMs` the floor (default
    // 250 ms when absent). The reported `stallMs` is the per-delivery value actually used.
    // (RFC 6298 timer backoff): a resend mints a NEW seq, so the late ack for the
    // old seq misses the guard and samples nothing (Karn) — the estimate cannot grow on its own, and
    // a large keyframe on a slow relay would otherwise be re-emitted on the floor's cadence forever.
    // Back the timer off ×2 per consecutive unacked resend (`sweepResends`, incremented below and
    // reset to 0 by onAck), capped at the ceiling. An unsampled delivery is already at the ceiling,
    // so the backoff only binds once sampled.
    sweepStalledInFlight(nowTs, opts) {
      const t = Number(nowTs);
      const stallMs = Number(opts && opts.stallMs);
      if (!Number.isFinite(t) || !Number.isFinite(stallMs) || stallMs <= 0) return 0;
      const rawFloor = Number(opts && opts.floorMs);
      const floorMs = Number.isFinite(rawFloor) ? rawFloor : 250;
      let recovered = 0;
      for (const [id, session] of sessions) {
        if (session.clients.size === 0) continue;
        const hidden = !!(opts && opts.hasViewers) && !opts.hasViewers(id);
        for (const delivery of session.clients.values()) {
          const s = delivery.state;
          // `hidden` is now PER DELIVERY -- a session with viewers can
          // still have a delivery whose page stopped viewing it, and that delivery must not be
          // re-sent (its window is cleared and a keyframe owed, exactly like the session-hidden path).
          const deliveryHidden = hidden || !deliveryIsViewing(id, delivery);
          const deliveryStallMs = Math.min(
            stallMs,
            stallMsFor(s, { floorMs, ceilingMs: stallMs }) * 2 ** Math.min(Number(s.sweepResends || 0), 6)
          );
          if (!s.inFlight.length || t - Number(s.inFlightAt || 0) <= deliveryStallMs) continue;
          const inFlightKind = s.inFlightKind;
          const inFlightAgeMs = t - Number(s.inFlightAt || 0);
          s.inFlight = [];
          s.inFlightBytes = 0;
          s.dirty = false;
          s.owedKeyframe = s.owedKeyframe || deliveryHidden;
          syncOldest(s);
          const reEmitted = !deliveryHidden && emit(id, delivery, {
            force: true, echoedThroughSeq: Number(session.latestEchoedThroughSeq || 0),
          });
          if (reEmitted) {
            s.sweepResends = Number(s.sweepResends || 0) + 1;
            recovered += 1;
          }
          if (deliveryHidden || reEmitted) _noteRecovered(opts, id, { inFlightKind, inFlightAgeMs, stallMs: deliveryStallMs, hidden: deliveryHidden });
        }
      }
      return recovered;
    },

    // Read-only diagnostic (ack-stall visibility): the reduced row KEEP list --
    // no nack/suppression/client-fault evidence left to report.
    listStalledSessions(nowTs, opts) {
      const t = Number(nowTs);
      const stallMs = Number(opts && opts.stallMs);
      if (!Number.isFinite(t) || !Number.isFinite(stallMs) || stallMs <= 0) return [];
      const staleAfterMs = stallMs * 3;
      const out = [];
      for (const [id, session] of sessions) {
        if (session.clients.size === 0) continue;
        for (const delivery of session.clients.values()) {
          const s = delivery.state;
          if (!s.inFlightSeq) continue;
          const inFlightAgeMs = t - Number(s.inFlightAt || t);
          const lastAckAgeMs = t - Number(s.lastAckAt || s.firstActivityAt || t);
          if (inFlightAgeMs > staleAfterMs || lastAckAgeMs > staleAfterMs) {
            out.push({
              sessionId: id,
              clientId: delivery.clientId || '',
              socketGeneration: Number(delivery.socketGeneration || 0),
              inFlightSeq: s.inFlightSeq,
              inFlightKind: s.inFlightKind,
              inFlightCount: s.inFlight.length,
              ackedSeq: s.ackedSeq,
              lastAckAgeMs,
              lastAckClientId: s.lastAckClientId || '',
              sweepResends: Number(s.sweepResends || 0),
              // The silent ack misses, plus whether THIS delivery still
              // views the session (its own predicate, so the row can tell the two stall shapes
              // apart: a viewing delivery that cannot ack vs a non-viewing one that never gets a
              // frame to ack).
              ignoredAcks: Number(s.ignoredAcks || 0),
              lastIgnoredAckSeq: Number(s.lastIgnoredAckSeq || 0),
              // How many times this delivery freed its window early because the client
              // refused frames for its bootstrap gate (onSupersededByBootstrap), and the last such
              // seq. Same report-only family as the ignored-ack pair above.
              supersededReleases: Number(s.supersededReleases || 0),
              lastSupersededSeq: Number(s.lastSupersededSeq || 0),
              viewing: deliveryIsViewing(id, delivery),
            });
          }
        }
      }
      return out;
    }, ...silence.emitterApi(sessions, deliveryIsViewing), ...refusalRollup.emitterApi(), // getWindowRefusalRollup()

    // Read-only window telemetry for one delivery (null when unknown). oldestAgeMs is 0 for an
    // empty window.
    getWindowStats(id, clientId, socketGeneration) {
      const session = sessions.get(id);
      if (!session) return null;
      const delivery = session.clients.get(deliveryKey(clientId, socketGeneration));
      if (!delivery) return null;
      const s = delivery.state;
      return {
        inFlightCount: s.inFlight.length,
        inFlightBytes: Number(s.inFlightBytes || 0),
        oldestAgeMs: s.inFlight.length ? Math.max(0, now() - Number(s.inFlightAt || now())) : 0,
        windowFrames: windowFrames,
        windowBytes: windowBytes,
      };
    },

    // The fan-out reported this exact frame never left the wire (backpressure skip /
    // restore hold). Drop every entry with seq ≥ the named one and keep the rest -- those still
    // reach the client, in order -- then owe ONE keyframe whose scroll-out base is the newest kept
    // grid (so rows the client already has are not re-donated). A seq not in the window touches
    // nothing: the frame it names already left, or was itself cleared by a later event.
    noteUndeliverable(id, ctx) {
      ctx = ctx || {};
      const session = st(id);
      const clientKey = deliveryKey(ctx.clientId, ctx.socketGeneration);
      const delivery = ctx.clientId ? session.clients.get(clientKey) : null;
      if (!delivery) return false;
      const s = delivery.state;
      const noticeSeq = Number(ctx.seq || 0);
      if (!s.inFlight.some((e) => e.seq === noticeSeq)) return false;
      const kept = s.inFlight.filter((e) => e.seq < noticeSeq);
      s.inFlight = kept;
      s.inFlightBytes = kept.reduce((sum, e) => sum + Number(e.bytes || 0), 0);
      s.resetBaseGrid = kept.length ? kept[kept.length - 1].grid : (s.ackedGrid || EMPTY_GRID);
      s.owedKeyframe = true;
      s.dirty = true;
      syncOldest(s);
      return true;
    },

    noteClientDetached(id, clientId, opts) {
      const session = st(id);
      const key = deliveryKey(clientId, opts && opts.socketGeneration);
      if (!clientId) return false;
      silence.deleteDelivery(session, key, { clientId, opts });
      session.restoreClients.delete(key);
      return true;
    },

    noteClientAttached(id, clientId, opts) {
      const session = st(id);
      const attachedClientId = String(clientId || '');
      if (!attachedClientId) return false;
      const socketGeneration = Number(opts && opts.socketGeneration || 0);
      const clientKey = deliveryKey(attachedClientId, socketGeneration); silence.noteRecent(session, clientId, opts);
      for (const [existingKey, existing] of session.clients) {
        if (existing.clientId !== attachedClientId || existingKey === clientKey) continue;
        silence.deleteDelivery(session, existingKey, { clientId: attachedClientId, opts, source: 'generation-sweep' });
      }
      if (session.bootstrapReservations.has(clientKey)) {
        session.clients.delete(clientKey);
        return true;
      }
      if (!session.clients.has(clientKey) && session.clients.size >= maxActiveClients) {
        session.clientOverCapacity = Math.max(0, Number(session.clientOverCapacity || 0)) + 1;
      }
      let delivery = session.clients.get(clientKey);
      if (!delivery) {
        delivery = { clientId: attachedClientId, socketGeneration, state: newDeliveryState() };
        session.clients.set(clientKey, delivery);
      }
      if (delivery.state.inFlightSeq === 0 && delivery.state.ackedSeq === 0) {
        const grid = extractGrid(id) || EMPTY_GRID;
        if (gridIsBlankAtHome(grid)) delivery.state.dirty = true;
        else emit(id, delivery, { force: true });
      }
      return true;
    },

    // The reservation draws its baseSeq from the session's one seq allocator (never assigns a
    // delivery-owned counter).
    reserveBootstrap(id, ctx) {
      const session = st(id);
      const clientId = String(ctx?.clientId || '');
      const socketGeneration = Number(ctx?.socketGeneration || 0);
      const baseSeq = Math.max(0, Number(session.nextSeq || 0) || 0);
      if (!clientId) return null;
      const key = deliveryKey(clientId, socketGeneration);
      // Retire any old delivery for this key BEFORE the degenerate-grid early return --
      // a reservation that cannot be made still releases the delivery it would have replaced (and
      // deliberately does NOT populate bootstrapReservations in that case).
      session.clients.delete(key);
      const grid = ctx?.gridOverride || extractGrid(id) || EMPTY_GRID;
      if (!(Number(grid.cols) > 0 && Number(grid.rows) > 0)) return null;
      session.bootstrapReservations.set(key, { baseSeq, grid, gridRevision: baseSeq, surfaceEpoch: 1 });
      while (session.bootstrapReservations.size > 64) {
        session.bootstrapReservations.delete(session.bootstrapReservations.keys().next().value);
      }
      return { baseSeq, gridRevision: baseSeq, surfaceEpoch: 1 };
    },

    bootstrapCursor(id) {
      return Math.max(0, Number(st(id).nextSeq || 0) || 0);
    },

    activateBootstrap(id, ctx) {
      const session = st(id);
      const clientId = String(ctx?.clientId || '');
      const socketGeneration = Number(ctx?.socketGeneration || 0);
      const key = deliveryKey(clientId, socketGeneration);
      const reservation = session.bootstrapReservations.get(key);
      if (!reservation || Number(reservation.baseSeq) !== Number(ctx?.baseSeq || 0)) return false;
      session.bootstrapReservations.delete(key);
      const delivery = { clientId, socketGeneration, state: newDeliveryState() };
      session.clients.set(key, delivery);
      const state = delivery.state;
      state.ackedGrid = reservation.grid;
      state.ackedGridRevision = reservation.gridRevision;
      state.ackedSeq = reservation.baseSeq;
      // The keyframe rule keys on sentSeq, not ackedSeq. A reservation IS a known
      // receiver state (the client holds the bootstrap snapshot at this base), so the exit state
      // must seed the SENT base too -- otherwise the first post-activation frame would be a
      // spurious full keyframe instead of the delta on the reservation base.
      state.sentGrid = reservation.grid;
      state.sentGridRevision = reservation.gridRevision;
      state.sentSeq = reservation.baseSeq;
      state.surfaceEpoch = reservation.surfaceEpoch;
      state.surfaceIdentity = {
        rows: Number(reservation.grid.rows || 0), cols: Number(reservation.grid.cols || 0),
        baseRow: Number(reservation.grid.baseRow || 0), bufferType: String(reservation.grid.bufferType || 'normal'),
      };
      return true;
    },

    flushBootstrap(id, ctx) {
      const session = sessions.get(id);
      const key = deliveryKey(ctx?.clientId, ctx?.socketGeneration);
      const delivery = session?.clients.get(key);
      if (!delivery) return { accepted: false, throughSeq: 0 };
      const current = extractGrid(id) || EMPTY_GRID;
      if (!revisionGridsEqual(current, delivery.state.ackedGrid)) emit(id, delivery, { bypassRate: true });
      return { accepted: true, throughSeq: Math.max(0, delivery.state.ackedSeq, delivery.state.inFlightSeq) };
    },

    cancelBootstrap(id, ctx) {
      const session = sessions.get(id);
      if (!session) return false;
      const key = deliveryKey(ctx?.clientId, ctx?.socketGeneration);
      const removedReservation = session.bootstrapReservations.delete(key);
      const removedDelivery = session.clients.delete(key);
      return removedReservation || removedDelivery;
    },

    setFlooding(id, flooding) {
      const s = st(id);
      s.flooding = !!flooding;
      for (const delivery of s.clients.values()) delivery.state.flooding = !!flooding;
    },

    reset(id) {
      sessions.delete(id);
    },

    clear() {
      sessions.clear();
    },

    sessionCount() { return sessions.size; },

    // A lightweight, delivery-owned estimate. There is no shared
    // revision store left to size; recentFrames (a per-ack replay cache) is gone entirely.
    getSessionMemoryStats(id) {
      const session = sessions.get(id);
      if (!session) return { revisionStoreBytes: 0, recentFramesBytes: 0 };
      let bytes = 0;
      for (const delivery of session.clients.values()) {
        for (const row of delivery.state.ackedGrid?.rowAnsi || []) bytes += String(row).length * 2;
      }
      return { revisionStoreBytes: bytes, recentFramesBytes: 0 };
    },

    _stateForTest(id) { return sessions.get(id); },
  };
  return emitter;
}

module.exports = {
  createFrameEmitter, EMPTY_GRID, gridsEqual, gridIsBlankAtHome, noteAckRtt, stallMsFor,
  STATE_SYNC_WINDOW_FRAMES, STATE_SYNC_WINDOW_BYTES,
};
