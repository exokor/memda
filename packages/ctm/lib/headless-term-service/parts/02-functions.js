const S = require('../state');
const functions1 = require('./01-functions');
const CURSOR_NORMALIZATION_DIAGNOSTIC_INTERVAL_MS = 60000;
const MIRROR_EST_BYTES_NOTE = 'model=12B/cell; hermetic estimate: 0.67MB@300 rows, 1.44MB@2000 rows at 203x47';

 // sessionId -> Promise chain for feed/serialize/destroy ordering

function enqueueSessionOp(sessionId, fn, opType) {
  const prev = S.opQueues.get(sessionId) || Promise.resolve();
  S._inFlightOps.noteQueued(sessionId, 1); // Depth behind the running op
  let next;
  next = prev
    .catch(() => {})
    .then(() => {
      const seq = S._inFlightOps.begin(sessionId, opType);
      const packed = functions1._stampOp(sessionId, opType);
      return Promise.resolve().then(fn).finally(() => { functions1._clearOp(packed); S._inFlightOps.end(sessionId, seq); });
    })
    .catch((err) => {
      functions1.postTransport({
        type: 'worker-error',
        sessionId,
        message: err && err.message ? err.message : String(err),
      });
    })
    .finally(() => {
      if (S.opQueues.get(sessionId) === next) S.opQueues.delete(sessionId);
    });
  S.opQueues.set(sessionId, next);
  return next;
}

function projectDrawableCursor({ cursorX, cursorY, baseY, start, rows, cols, visible }) {
  const surfaceRows = Number(rows);
  const surfaceCols = Number(cols);
  if (!Number.isSafeInteger(surfaceRows) || surfaceRows <= 0
      || !Number.isSafeInteger(surfaceCols) || surfaceCols <= 0) {
    throw new RangeError('cursor projection requires a positive integer surface');
  }
  const sourceX = Number(cursorX) || 0;
  const sourceAbsoluteRow = (Number(baseY) || 0) + (Number(cursorY) || 0);
  const sourceRow = (sourceAbsoluteRow - (Number(start) || 0)) + 1;
  const sourceCol = sourceX + 1;
  const projectedRow = Math.min(surfaceRows, Math.max(1, sourceRow));
  const projectedCol = Math.min(surfaceCols, Math.max(1, sourceCol));
  return {
    cursor: { row: projectedRow, col: projectedCol, visible: visible === true },
    normalized: {
      row: projectedRow !== sourceRow,
      col: projectedCol !== sourceCol,
      wrapPending: sourceX === surfaceCols,
      sourceRow,
      sourceCol,
      targetRow: projectedRow,
      targetCol: projectedCol,
    },
  };
}

function _noteCursorNormalization(sessionId, projection, rows, cols) {
  if (!projection || (!projection.row && !projection.col)) return false;
  const at = Date.now();
  let emitted = false;
  const candidates = [];
  if (projection.row) {
    candidates.push({
      axis: 'row',
      reason: 'surface-clamp',
      sourceValue: projection.sourceRow,
      targetValue: projection.targetRow,
    });
  }
  if (projection.col) {
    candidates.push({
      axis: 'col',
      reason: projection.wrapPending ? 'wrap-pending' : 'surface-clamp',
      sourceValue: projection.sourceCol,
      targetValue: projection.targetCol,
    });
  }
  for (const candidate of candidates) {
    const key = `${String(sessionId || '')}\0${candidate.axis}`;
    const priorAt = Number(S._cursorNormalizationDiagnosticAt.get(key) || 0);
    if (priorAt && at - priorAt < CURSOR_NORMALIZATION_DIAGNOSTIC_INTERVAL_MS) continue;
    S._cursorNormalizationDiagnosticAt.delete(key);
    S._cursorNormalizationDiagnosticAt.set(key, at);
    functions1.postTransport({
      type: 'terminal-cursor-normalized',
      sessionId: String(sessionId || ''),
      ...candidate,
      rows: Number(rows || 0),
      cols: Number(cols || 0),
    });
    emitted = true;
  }
  while (S._cursorNormalizationDiagnosticAt.size > 1024) {
    S._cursorNormalizationDiagnosticAt.delete(S._cursorNormalizationDiagnosticAt.keys().next().value);
  }
  return emitted;
}

// Extract the live viewport + a bounded recent-scrollback window as a row-serialized grid for
// state-sync (Option B). Each row is SELF-CONTAINED ANSI — SerializeAddon's per-row `range` resets its
// own SGR — so the cell-diff can rewrite any single row independently. Absolute buffer indexing keyed
// off buf.baseY (the LIVE viewport top; NOT viewportY — client-side scroll is local and must not move
// the synced region). Returns { cols, rows, rowAnsi: string[], baseRow }.
//
// baseRow = start + rawTrimTotal (mirror-lifetime-absolute) -- start alone
// stalls once scrollback fills; see lib/state-sync/mirror-raw-trim-tracker.js.
function extractGridFromTerm(term, opts) {
  const options = opts || {};
  const entry = options.entry || {};
  const sessionId = String(options.sessionId || '');
  if (!term) return {
    cols: 0, rows: 0, rowAnsi: [], rowDigests: [], rowWrapped: [], digestAlgorithm: S.ROW_DIGEST_ALGORITHM,
    baseRow: 0, bufferType: 'normal',
    // All THREE return paths carry the mouse mode. An early return with the
    // fields missing would silently mean "no mouse" to the emitter's `||` defaults on exactly the
    // frames a resuming session emits first.
    mouseTracking: 'none', mouseEncoding: 'x10',
  };
  const buf = term.buffer.active;
  const bufferType = String(buf && buf.type || (buf === term.buffer.alternate ? 'alternate' : 'normal'));
  const mouseTracking = S.mouseTrackingOfTerm(term);
  const mouseEncoding = S.mouseEncodingOfTerm(term);
  const length = Number(buf.length || 0);
  const viewportRows = Number(term.rows || 0);
  if (!length || !viewportRows) return {
    cols: Number(term.cols || 0), rows: 0, rowAnsi: [], rowDigests: [], rowWrapped: [],
    digestAlgorithm: S.ROW_DIGEST_ALGORITHM, baseRow: 0, bufferType,
    mouseTracking, mouseEncoding,
  };
  const scrollbackRows = Math.max(0, Number(options.scrollbackRows) || 0);
  const baseY = Math.max(0, Number(buf.baseY || 0));
  // Bottom-anchor clamp: while a primary rows-only SHRINK resize is HELD (StreamResizePolicy flap-hold),
  // the PTY/mirror stays TALLER than the already-shrunk client. A top-aligned full-height frame would push
  // the agent's bottom-pinned composer past the client's last row, where every CUP write clamps onto it and
  // the composer renders blank. Emit only the BOTTOM `emitClampRows` viewport rows so the composer is always
  // inside the frame and the (matching-height) client paints it 1:1. Sacrifices the top (held-delta) viewport
  // rows for the turn; the held resize reconciles them on apply (keyframe). 0 / >= viewportRows ⇒ no clamp.
  // Only narrows the LIVE viewport window (scrollbackRows === 0) — snapshot/scrollback extraction is untouched.
  const clampRows = Math.max(0, Number(entry.emitClampRows || 0));
  const topTrim = (scrollbackRows === 0 && clampRows > 0 && clampRows < viewportRows) ? (viewportRows - clampRows) : 0;
  const end = Math.min(length - 1, baseY + viewportRows - 1);
  let start = Math.max(0, baseY + topTrim - scrollbackRows);
  if (start > end) start = Math.max(0, baseY - scrollbackRows); // defensive: never invert the range
  const rowAnsi = [];
  const rowDigests = [];
  const rowWrapped = [];
  // Digesting every cell of every viewport row costs several milliseconds on a
  // wide terminal even when only one row changed.  xterm's public IBufferLine
  // view exposes the pinned BufferLine through `_line`; its packed Uint32Array
  // plus combined/extended maps are the complete source from which the public
  // cell getters derive.  Cache the canonical result against an exact copy of
  // that source.  If xterm ever changes this representation we fail safely to
  // the public serializer, never to a guessed equality.
  const cacheKey = `${Number(term.cols || 0)}:${end - start + 1}:${bufferType}`;
  if (!entry.stateSyncRowCache || entry.stateSyncRowCache.key !== cacheKey) {
    entry.stateSyncRowCache = { key: cacheKey, rows: [] };
  }
  if (scrollbackRows === 0 && entry.painted) functions1._observePainted(sessionId, entry, false, 'frame'); // the frame carries this screen whatever the sync mode
  const priorRows = entry.stateSyncRowCache.rows;
  const nextRows = new Array(end - start + 1);
  for (let r = start; r <= end; r++) {
    const relative = r - start;
    const line = buf.getLine(r);
    const prior = priorRows[relative];
    const row = functions1._stateSyncCachedRow(line, term.cols, prior);
    // Wrapped rows (frame-v2 wrapped-row fidelity): the prefix depends on the predecessor and the
    // window position, so it is added here, fresh, and never enters the body cache. Never on the
    // window's first row (CUU there would clamp and corrupt it).
    const wrapped = r > start && !!line && line.isWrapped === true;
    rowAnsi.push(wrapped ? S.wrapRowAnsi(buf.getLine(r - 1), term.cols, row.ansi) : row.ansi);
    rowWrapped.push(wrapped);
    rowDigests.push(row.digest);
    nextRows[relative] = row.cache;
  }
  entry.stateSyncRowCache.rows = nextRows;
  // Cursor position relative to the grid (1-based), so the client can place the TUI composer cursor.
  // xterm 6 exposes CoreService as `_core.coreService`; older supported builds
  // used `_core._coreService`.  Cursor visibility is part of the authoritative
  // surface, so an unknown/private-layout miss must not silently read the wrong
  // known field. Prefer the pinned layout and retain the compatibility fallback.
  const coreService = term?._core?.coreService || term?._core?._coreService;
  const cursorHidden = coreService?.isCursorHidden === true;
  const projectedCursor = projectDrawableCursor({
    cursorX: buf.cursorX,
    cursorY: buf.cursorY,
    baseY,
    start,
    rows: rowAnsi.length,
    cols: Number(term.cols || 0),
    visible: !cursorHidden,
  });
  if (sessionId) {
    _noteCursorNormalization(
      sessionId,
      projectedCursor.normalized,
      rowAnsi.length,
      Number(term.cols || 0),
    );
  }
  return {
    cols: Number(term.cols || 0), rows: rowAnsi.length, rowAnsi, rowDigests, rowWrapped,
    digestAlgorithm: S.ROW_DIGEST_ALGORITHM, baseRow: start + S._mirrorRawTrim.mirrorRawTrimTotal(entry), bufferType,
    mouseTracking, mouseEncoding,
    cursor: projectedCursor.cursor,
    cursorProjection: projectedCursor.normalized,
    painted: (bufferType === 'alternate' && entry.painted) ? entry.painted.state() : null, // painted-row recorder position (alternate screen only: a normal surface never carries it)
  };
}

function extractGrid(sessionId, opts) {
  const entry = S.terminals.get(sessionId);
  return extractGridFromTerm(entry?.term, { ...(opts || {}), entry, sessionId });
}

function _writeParsed(term, data) {
  return new Promise((resolve) => term.write(String(data || ''), resolve));
}

async function _extractBootstrapReplayGrid(entry, ansi, replayOptions = {}) {
  const live = entry?.term;
  if (!live) return null;
  // This is a disposable parser probe. It never enters `terminals`, never feeds the
  // state-sync emitter, and therefore cannot mutate the live mirror or PTY route.
  const terminalOptions = {
    ...(live.options || {}),
    cols: Number(live.cols || 0),
    rows: Number(live.rows || 0),
    allowProposedApi: true,
  };
  if (!(terminalOptions.cols > 0 && terminalOptions.rows > 0)) return null;
  let replay;
  try {
    const factory = typeof replayOptions.createTerminal === 'function'
      ? replayOptions.createTerminal
      : terminalOptions => new S.Terminal(terminalOptions);
    replay = factory(terminalOptions);
  } catch {
    return null;
  }
  try {
    await _writeParsed(replay, ansi);
    return extractGridFromTerm(replay, { scrollbackRows: 0 });
  } catch {
    return null;
  } finally {
    try { replay.dispose(); } catch {}
  }
}

// The mirrors report. Every live session's headless terminal
// mirror is invisible to every existing diagnostics surface — it lives in this Map,
// which (when hosted by the pooled/dedicated PTY host process, see
// workers/session-host-pool-process.js and workers/session-host-process.js) is in a
// SEPARATE OS PROCESS from the main server's heap. `scrollbackRows` is read back from
// the live xterm.js instance's own `options.scrollback`, not merely the constant passed
// at construction, so a future per-session override would still be truthfully reported.
// `estBytes` uses xterm.js's own accounting: CELL_SIZE is 3 Uint32s per cell (fg, bg,
// content) = 12 bytes/cell (BufferLine typed-array backing, @xterm/headless internals).
// The ONE place mirror visibility is decided. getMirrorsReport() and the sizing
// helpers below share it so the census can never disagree with the shrink guard about
// which sessions are visible.
// Two states now -- 'background' is gone.
function _mirrorVisibility(sessionId) {
  return (S._stateSyncViewers.get(sessionId)?.size ?? 0) > 0 ? 'visible' : 'hidden';
}

// Shrink ONE session's mirror to `targetRows` of scrollback.
//
// THE VISIBLE GUARD LIVES HERE, not in the callers. A visible session's mirror is never
// shrunk at any pressure level, under any trigger -- making that a property of the single
// function that can shrink anything is what makes it checkable as a property rather than
// case by case. Callers may not bypass it; there is no "force" parameter on purpose.
//
// ONE synchronous step of a shrink: lowers the mirror's scrollback by at most `stepRows`
// and returns { dropped, done }.
//
// WHY STEPPED. Relocating a row costs a serializeRow plus an archive.append, so draining a full
// 10,000-row mirror in ONE synchronous block is a multi-second freeze of every terminal -- on the
// process that multiplexes EVERY session's PTY, which is precisely the hazard this stepping is
// meant to avoid. Stepping caps each uninterrupted block at roughly `stepRows` rows (a frame's
// worth at the default 250) and lets the caller yield in between; the total work is unchanged,
// but no single turn of the event loop owns more than a frame of it, which is the property the
// caller in the mirror loop relies on.
//
// That larger drain was PRE-FLIP.
// MIRROR_FOREGROUND_ROWS is 2000 today (lib/terminal-snapshot-options.js), so a full drain
// is now far shorter -- the stepping still applies (a burst can still
// overflow mid-parse, see scrollback-archive-capture.js's follow-up), it just never
// again drains a mirror this large.
//
// Yielding BETWEEN steps (never inside one) is what keeps this safe: the capture +
// `options.scrollback` assignment stay atomic with respect to writes, so no write can land
// inside the suppression window. A write that lands between steps is fine -- its rows go
// through the normal onTrim capture path, and the next step re-reads the live buffer.
function _shrinkMirrorStep(sessionId, targetRows, stepRows = S.MIRROR_TRIM_STEP_ROWS) {
  // Kill-switch symmetry: the flag gates EVERY shrink entry point, not just
  // _applyMirrorSizeForVisibility's old top-of-function check -- trimMirrors() and the
  // step/loop functions route through here, so gating it once, HERE, closes all of them at
  // once. Restore (_restoreMirror) is a separate function and is never gated.
  if (!S.MIRROR_RIGHTSIZE_ENABLED) return { dropped: 0, done: true, refused: 'rightsize-off' };
  const entry = S.terminals.get(sessionId);
  const term = entry?.term;
  if (!term) return { dropped: 0, done: true };
  // The invariant, stated once, in the one function that can shrink anything.
  if (_mirrorVisibility(sessionId) === 'visible') return { dropped: 0, done: true };
  const target = Math.max(0, Math.floor(Number(targetRows) || 0));
  const current = Number(term.options?.scrollback ?? S.MIRROR_FOREGROUND_ROWS);
  if (target >= current) return { dropped: 0, done: true };
  entry.painted?.setMaxRows(target); // depth is a memory bound: with the painted store the rows beyond it stay on disk and in the document; a visible mirror never gets here
  // With no working archive, ANY drop this step makes
  // would destroy rows with nothing to relocate them to. Refuse before computing dropCount
  // -- the entry-level flag (stamped once at session create, see attachCapture's call
  // site) is what stays truthful without re-reading CTM_SCROLLBACK_ARCHIVE per step.
  // Checked AFTER the at-or-below-target no-op above: a session with nothing to drop is a
  // no-op, not a refusal -- otherwise every idle session inflates archiveOff every sweep.
  if (!entry.captureHandle || entry.captureDisabled) return { dropped: 0, done: true, refused: 'archive-off' };

  const step = Math.max(1, Math.floor(Number(stepRows) || S.MIRROR_TRIM_STEP_ROWS));
  const next = Math.max(target, current - step);

  // Rows this step will actually evict. xterm keeps the viewport (`term.rows`) plus
  // `scrollback` rows, so anything above next+rows goes. Computed BEFORE the assignment,
  // while those rows are still readable.
  //
  // `buffer.normal`, never `buffer.active`: under a full-screen TUI `active` aliases the
  // alternate buffer, which xterm constructs with no scrollback at all -- reading it here
  // would compute dropCount=0 for a session with thousands of real scrollback rows, so
  // nothing gets archived below while the scrollback assignment still trims them. See the
  // same reasoning in scrollback-archive-capture.js's noteWriteComplete().
  const bufferLength = Number(term.buffer?.normal?.length) || 0;
  const dropCount = Math.max(0, bufferLength - (next + (Number(term.rows) || 0)));

  // Relocate, don't destroy: archive the doomed rows FIRST -- the
  // captureBulkTrim() call must stay before the scrollback assignment (the atomic step
  // shape tests/mirror-pressure-trim.test.js pins) -- then check what actually made it in.
  // If the archive accepted fewer rows than this step wants to drop, the destructive
  // `options.scrollback` assignment below MUST NOT RUN: refuse the whole step rather than
  // discard the shortfall. Only once the archive has proven it took every row this step
  // is about to evict does xterm's own (too-late, see captureBulkTrim's comment) onTrim
  // get suppressed for the assignment itself.
  const wasSuppressed = entry.captureSuppressed === true;
  const wasBenignSuppressed = entry.captureBenignSuppression === true;
  const archived = dropCount > 0 ? (entry.captureHandle?.captureBulkTrim(dropCount) ?? 0) : 0;
  if (dropCount > 0 && archived < dropCount) {
    return { dropped: 0, done: true, refused: 'archive-refused', wanted: dropCount, archived };
  }
  entry.captureSuppressed = true;
  entry.captureBenignSuppression = true;
  try {
    term.options.scrollback = next;
  } finally {
    entry.captureSuppressed = wasSuppressed;
    entry.captureBenignSuppression = wasBenignSuppressed;
  }
  return { dropped: dropCount, done: next <= target };
}

// Drain one mirror down to `targetRows`, yielding the event loop between steps.
// Returns { dropped, refused }: `dropped` is however many rows were relocated from RAM to
// the archive before stopping; `refused` is set to the step's refusal reason
// ('rightsize-off' | 'archive-off' | 'archive-refused') when a step refused rather than
// shrank -- the loop stops immediately on refusal rather than spinning on a session that
// cannot make progress this sweep.
async function _shrinkMirror(sessionId, targetRows, { stepRows, maxRows } = {}) {
  let total = 0;
  // `maxRows` is this session's slice of the sweep-wide row budget (see trimMirrors). Stopping
  // early leaves the mirror above target, which is correct and self-correcting: it stays a
  // candidate and the next sweep resumes where this one stopped.
  const cap = Number(maxRows) > 0 ? Number(maxRows) : Infinity;
  for (;;) {
    const step = Number.isFinite(cap)
      ? Math.max(1, Math.min(Number(stepRows) || S.MIRROR_TRIM_STEP_ROWS, cap - total))
      : stepRows;
    const { dropped, done, refused } = _shrinkMirrorStep(sessionId, targetRows, step);
    total += dropped;
    if (refused) return { dropped: total, refused };
    if (done || total >= cap) return { dropped: total };
    // eslint-disable-next-line no-await-in-loop -- the yield IS the point; see _shrinkMirrorStep
    await S._yieldToLoop();
  }
}

// Restore a mirror to the full foreground depth. This only raises the CAP --
// it never touches the viewport or the retained rows, so the frame emitted right after a
// re-foreground is drawn from the same live buffer as before and cannot be blank. Rows the
// shrink relocated stay in the archive and are reached through the history viewport.
function _restoreMirror(sessionId) {
  const entry = S.terminals.get(sessionId); const term = entry?.term;
  if (!term) return false;
  entry.painted?.setMaxRows(S.MIRROR_FOREGROUND_ROWS); // the recorder's depth follows the mirror's, also when already at depth
  if (Number(term.options?.scrollback ?? 0) >= S.MIRROR_FOREGROUND_ROWS) return false;
  term.options.scrollback = S.MIRROR_FOREGROUND_ROWS;
  return true;
}

// Visibility drives BYTES, not just frame cadence. Called from the 'set-viewing'
// handler, which is routed per-session through enqueueSessionOp, so this is serialized
// against that session's other headless ops.
// Restoring is a single cheap assignment (it only raises the cap), so it stays synchronous.
// Shrinking is awaited so that "backgrounding shrinks the mirror" is true by the time the
// visibility message has been handled. This runs inside enqueueSessionOp, so the
// wait is scoped to THIS session's op queue -- every other session's PTY keeps flowing
// across the yields.
async function _applyMirrorSizeForVisibility(sessionId, visibility) {
  // Kill-switch symmetry: restore runs UNCONDITIONALLY -- no flag check on this
  // branch. A mirror shrunk before the operator flipped CTM_MIRROR_RIGHTSIZE off must still
  // come back at MIRROR_FOREGROUND_ROWS when it re-foregrounds; gating restore too is the
  // defect (one-way ratchet), not the fix.
  if (visibility === 'visible') return _restoreMirror(sessionId) ? -1 : 0;
  // Only the shrink branch checks the flag -- and _shrinkMirrorStep (via _shrinkMirror)
  // enforces this same gate for every OTHER entry point too (trimMirrors, the IPC op), so
  // this check is a cheap short-circuit, not the only place it happens.
  if (!S.MIRROR_RIGHTSIZE_ENABLED) return { dropped: 0, refused: 'rightsize-off' };
  return _shrinkMirror(sessionId, S.MIRROR_BACKGROUND_ROWS);
}

// The pressure-relief sweep. Shrinks every non-visible mirror and reports how
// many rows it moved to disk, so a `warn` sweep has something truthful to journal.
//
// Async and yielding for the reason spelled out on _shrinkMirrorStep: done in one block
// this sweep froze every session's PTY for 2.5s.
async function trimMirrors({ targetRows = S.MIRROR_BACKGROUND_ROWS, stepRows, maxRows } = {}) {
  let mirrorRowsTrimmed = 0;
  let sessionsTrimmed = 0;
  let sessionsSkippedVisible = 0;
  let sessionsDeferred = 0;
  let refusedRightsizeOff = 0;
  let refusedArchiveOff = 0;
  let refusedArchiveRefused = 0;
  // Relocating rows costs transient archive-write memory (RSS growth for a
  // 58k-row sweep), and this sweep fires precisely when memory is tight. Bound the work per
  // pass; a session still over target simply gets picked up by the next sweep.
  const budget = Math.max(1, Number(maxRows) || S.MIRROR_TRIM_MAX_ROWS_PER_SWEEP);

  // The flag off means every non-visible session refuses at the very first
  // step -- report the sweep honestly rather than silently doing nothing. Sessions are still
  // walked (not just short-circuited to an empty result) so sessionsSkippedVisible/
  // sessionsRefused.rightsizeOff both stay truthful, matching what a per-session loop would
  // report if it ran the flag check inside instead.
  if (!S.MIRROR_RIGHTSIZE_ENABLED) {
    for (const sessionId of Array.from(S.terminals.keys())) {
      if (_mirrorVisibility(sessionId) === 'visible') sessionsSkippedVisible += 1;
      else refusedRightsizeOff += 1;
    }
    return {
      mirrorRowsTrimmed: 0, sessionsTrimmed: 0, sessionsSkippedVisible, sessionsDeferred: 0, targetRows,
      sweepRowBudget: budget,
      sessionsRefused: { rightsizeOff: refusedRightsizeOff, archiveOff: 0, archiveRefused: 0 },
    };
  }

  let remaining = budget;
  for (const sessionId of Array.from(S.terminals.keys())) {
    if (_mirrorVisibility(sessionId) === 'visible') { sessionsSkippedVisible += 1; continue; }
    if (remaining <= 0) { sessionsDeferred += 1; continue; }
    // eslint-disable-next-line no-await-in-loop -- sessions are drained one at a time on purpose:
    // the point is to bound how much uninterrupted work the shared host loop ever does.
    const { dropped, refused } = await _shrinkMirror(sessionId, targetRows, { stepRows, maxRows: remaining });
    if (dropped > 0) { mirrorRowsTrimmed += dropped; sessionsTrimmed += 1; remaining -= dropped; }
    // A session counts once, by its FINAL refusal reason -- _shrinkMirror stops
    // its loop on the first refusal, so there is only ever one reason per session here.
    if (refused === 'archive-off') refusedArchiveOff += 1;
    else if (refused === 'archive-refused') refusedArchiveRefused += 1;
    else if (refused === 'rightsize-off') refusedRightsizeOff += 1;
  }
  return {
    mirrorRowsTrimmed, sessionsTrimmed, sessionsSkippedVisible, sessionsDeferred, targetRows,
    sweepRowBudget: budget,
    sessionsRefused: {
      rightsizeOff: refusedRightsizeOff, archiveOff: refusedArchiveOff, archiveRefused: refusedArchiveRefused,
    },
  };
}
function getFrameEmitterSessionCount() {
  return typeof S._stateSyncEmitter?.sessionCount === 'function' ? S._stateSyncEmitter.sessionCount() : 0;
}

// `liveEvidenceTerm` (see _ensureLiveEvidenceTerm above) is always constructed with
// `scrollback: 0`, so its retained buffer is exactly its own viewport -- rows * cols * 12,
// same per-cell model as the mirror's own estBytes above. 0 when the session has never
// needed live-evidence capture (the lazy accessor above never allocated it).
function _liveEvidenceBytes(entry) {
  const term = entry?.liveEvidenceTerm;
  if (!term) return 0;
  const rows = Number(term.rows) || 0;
  const cols = Number(term.cols) || 0;
  const scrollbackRows = Number(term.options?.scrollback) || 0;
  return (rows + scrollbackRows) * cols * 12;
}

function getMirrorsReport() {
  const report = [];
  for (const [sessionId, entry] of S.terminals.entries()) {
    const term = entry?.term;
    if (!term) continue;
    const cols = Number(term.cols) || 0;
    const rowsDim = Number(term.rows) || 0;
    const scrollbackRows = Number(term.options?.scrollback ?? S.MAX_SNAPSHOT_SCROLLBACK_ROWS);
    // `buffer.normal`, never `buffer.active` -- see the comment in _shrinkMirrorStep above:
    // under a full-screen TUI `active` aliases the scrollback-less alternate buffer, which
    // would report a length of ~`rows` for a session actually carrying thousands of rows.
    const bufferLength = Number(term.buffer?.normal?.length) || 0;
    const visibility = _mirrorVisibility(sessionId);
    // The majority of the pooled host's footprint that ISN'T mirror buffers --
    // per-session revision-store retention (32 full-screen revisions of rowAnsi/rowDigests
    // strings) and per-client recentFrames bookkeeping, both held by the SAME frame-emitter
    // this mirror feeds (_stateSyncEmitter, module scope above), plus the live-evidence
    // capture terminal (_ensureLiveEvidenceTerm) this session's entry may have allocated.
    const memoryStats = typeof S._stateSyncEmitter?.getSessionMemoryStats === 'function'
      ? S._stateSyncEmitter.getSessionMemoryStats(sessionId)
      : { revisionStoreBytes: 0, recentFramesBytes: 0 };
    report.push({
      sessionId,
      cols,
      rows: rowsDim,
      scrollbackRows,
      bufferLength,
      estBytes: bufferLength * cols * 12,
      visibility,
      revisionStoreBytes: memoryStats.revisionStoreBytes,
      recentFramesBytes: memoryStats.recentFramesBytes,
      liveEvidenceBytes: _liveEvidenceBytes(entry),
      estBytesNote: MIRROR_EST_BYTES_NOTE,
    });
  }
  return report;
}
exports.enqueueSessionOp = enqueueSessionOp;
exports.projectDrawableCursor = projectDrawableCursor;
exports._noteCursorNormalization = _noteCursorNormalization;
exports.extractGridFromTerm = extractGridFromTerm;
exports.extractGrid = extractGrid;
exports._writeParsed = _writeParsed;
exports._extractBootstrapReplayGrid = _extractBootstrapReplayGrid;
exports._mirrorVisibility = _mirrorVisibility;
exports._shrinkMirrorStep = _shrinkMirrorStep;
exports._shrinkMirror = _shrinkMirror;
exports._restoreMirror = _restoreMirror;
exports._applyMirrorSizeForVisibility = _applyMirrorSizeForVisibility;
exports.trimMirrors = trimMirrors;
exports.getFrameEmitterSessionCount = getFrameEmitterSessionCount;
exports._liveEvidenceBytes = _liveEvidenceBytes;
exports.getMirrorsReport = getMirrorsReport;
