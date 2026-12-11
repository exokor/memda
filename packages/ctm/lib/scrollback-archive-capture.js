'use strict';

// Hooks xterm.js's private `onTrim` event so rows leaving the live headless
// mirror (lib/headless-term-service.js's `getOrCreate`) are captured losslessly into
// an archive store (lib/scrollback-archive-store.js), keyed by a monotonic
// ABSOLUTE row index per session.
//
// WHY NOT lib/state-sync/frame-emitter.js: that module's `scrollOutMax` elision
// (frame-emitter.js:218-227) deliberately drops rows once more than 400 are pending,
// to bound the size of one CLIENT frame. That is correct for a frame; it is exactly
// the case this archive exists to not lose. Do not capture from there.
//
// THE HOOK (verified empirically): xterm.js's internal
// CircularList backing the buffer's scrollback fires
// `onTrim(count)` with rows still readable at the front of the list (`lines.get(i)`
// for i in [0, count)) at the moment they are about to be dropped. Writing 200 rows
// into a 50-row scrollback fired trim for 141 rows; 141 trimmed + 60 retained >= 200
// -- full coverage, no gap.
//
// THIS IS A PRIVATE API: `term._core._bufferService.buffer.lines` is not part of
// xterm.js's public surface (xterm.js's own SerializeAddon reaches into the same
// internals and marks it "HACK: Internal API access" -- idiomatic for the ecosystem,
// but it can move in any xterm.js release). A missing/changed hook must fail
// LOUDLY (assertTrimHookReachable throws) -- this module must never silently fall
// back to a lossy capture path.
//
// ABSOLUTE ROW INDICES: a brand-new session starts its counter at 0. A session that
// already has archived history (restart/reconnect of the same sessionId) MUST resume
// counting from `archive.bounds(sessionId).lastRow + 1`, never from 0 -- otherwise the
// restored session overwrites its own earlier archived rows with colliding indices.
// Because `archive.bounds()` is async, rows trimmed before that lookup
// resolves are held in a small local `pending` queue (already serialized -- the only
// thing deferred is which absolute index to stamp them with) and are archived with
// the correct base as soon as it is known.
//
// HOT-PATH DISCIPLINE: this runs in the process that multiplexes every session's PTY
// (workers/session-host-pool-process.js). The onTrim handler installed here is fully
// synchronous: it serializes rows (existing lib/state-sync/row-serializer.js, already
// proven to round-trip byte-identically) and calls archive.append() -- an O(1) buffer
// push that never touches disk (see scrollback-archive-store.js's own hot-path
// invariant) -- then returns. It never awaits and never touches the filesystem.

const { serializeRow } = require('./state-sync/row-serializer');
const { attachClearScrollbackLifecycle } = require('./scrollback-clear-lifecycle');

const TRIM_HOOK_ERROR =
  'scrollback-archive-capture: onTrim private API unreachable -- re-derive the trim hook ' +
  '(term._core._bufferService.buffer.lines.onTrim is missing; xterm.js internals likely moved)';

// Reach xterm.js's internal buffer line list. Same private path @xterm/addon-serialize
// uses internally. Returns undefined/null (never throws) so the caller decides how to
// react -- assertTrimHookReachable() below is the one place that turns "unreachable"
// into a loud failure.
function _getBufferLines(term) {
  const core = term && term._core;
  const bufferService = core && core._bufferService;
  const buffer = bufferService && bufferService.buffer;
  return (buffer && buffer.lines) || null;
}

// Throws (does not return a falsy value, does not warn-and-continue) when the
// private hook is unreachable. Callers -- the module-load startup probe in
// lib/headless-term-service.js and attachCapture() below -- must let this propagate
// rather than catching it into a lossy fallback.
function assertTrimHookReachable(term) {
  const lines = _getBufferLines(term);
  if (!lines || typeof lines.onTrim !== 'function') {
    throw new Error(TRIM_HOOK_ERROR);
  }
  return lines;
}

// Attach the capture hook to one session's live mirror.
//
// `term`         -- the @xterm/headless Terminal instance backing this session's mirror.
// `sessionId`    -- used both as the archive key and to look up prior bounds on attach.
// `archive`      -- a lib/scrollback-archive-store.js instance (append/bounds/flush).
// `enabled`      -- when false, NOTHING is attached (not even the reachability assert)
//                   -- CTM_SCROLLBACK_ARCHIVE=0 must cost nothing on the hot path.
// `isSuppressed` -- optional `() => boolean`, polled synchronously inside the trim
//                   handler. Restore SEEDS the mirror by replaying a session's own
//                   already-archived scrollback (lib/headless-term-service.js's
//                   `msg.seed === true` feed path) back into a freshly-created
//                   terminal. Seeding many sessions at once during a restore storm
//                   pushes enough rows to trim continuously, and those rows are NOT
//                   new history -- capturing them would re-append the same content
//                   under brand-new absolute indices, silently duplicating the
//                   session's archived history and inflating the index on every
//                   restore (found via tests/restart-loop-responsive.test.js: capture
//                   ON made a ~40-session restore storm 3x+ slower AND corrupted the
//                   archive). While `isSuppressed()` is true, trimmed rows are dropped
//                   outright: not serialized, not archived, and the absolute row
//                   counter is NOT advanced for them -- they already have identities
//                   in the archive from whenever they were first captured.
//
// Returns `{ dispose(), ready }`. `ready` resolves once the absolute-row base has been
// established from `archive.bounds()` -- production code never awaits it (capture
// starts working immediately via the `pending` queue below), it exists so tests can
// deterministically wait for restore-continuity instead of racing a timer.
function attachCapture(term, sessionId, archive, { enabled = true, isSuppressed, isBenignSuppression, recordDiagnostic } = {}) {
  if (!enabled) {
    return {
      dispose() {}, ready: Promise.resolve(), noteWriteComplete() {}, captureBulkTrim() { return 0; },
      setForwardDriftSeamRow() {}, noteOutputTail() {},
      flushTail() { return { flushed: 0, refused: 'capture-not-attached', nextAbsRow: null }; },
      getArchiveCursor() { // rawTrimTotal 0 always; no rehook() -- caller only calls it when !captureDisabled
        return { absRowBase: null, nextAbsRow: null, everTrimmed: false, suppressedTrims: 0, lossySuppressedTrims: 0, benignSuppressedTrims: 0, rawTrimTotal: 0 };
      },
    };
  }

  let lines = assertTrimHookReachable(term);

  let absRowBase = null; // unknown until archive.bounds() resolves.
  let localCounter = 0; // rows trimmed so far under this attachment, 0-based
  let pending = []; // rows trimmed before absRowBase is known
  let disposed = false;
  let rawTrimTotal = 0; // every trim ever seen, incl. suppressed (mirror-raw-trim-tracker.js)
  // True once
  // setForwardDriftSeamRow() below has overridden absRowBase for a forward-drift-aligned
  // restore. Guards the `ready` promise's own archive.bounds()-derived assignment (which
  // resolves asynchronously and may still be pending, or may resolve AFTER the override)
  // from clobbering the forced value back to the wrong (too-high) bounds()-derived base.
  let forwardDriftBaseForced = false;
  // The activation top-up (getArchiveCursor() below): counts trims dropped by the
  // isSuppressed() restore-replay guard in onTrim/captureBulkTrim -- rows that were NOT
  // re-archived and did NOT advance localCounter (see those functions' own comments on why
  // not: a seeded replay's rows already own absolute indices from when they were first
  // captured). A suppressed trim means SOME of the mirror's current content came from a
  // replay whose overflow (rows the replay fed but the mirror could not hold, e.g. because
  // MIRROR_FOREGROUND_ROWS is now smaller than a prior run's saved scrollback) was silently
  // dropped rather than archived under a fresh index -- so the archive tail and the mirror's
  // current content can be separated by a content hole that plain index contiguity cannot
  // see (archiveNextAbsRow is still contiguous with itself; it just no longer describes what
  // is actually sitting at the mirror's index 0).
  //
  // NOT every suppressed trim is this content hole. `_shrinkMirrorStep`
  // (lib/headless-term-service.js) also suppresses capture, but only across its own
  // deliberate `options.scrollback = next` assignment -- and it calls `captureBulkTrim()`
  // to archive those exact rows FIRST, before suppressing anything. The trim xterm fires
  // synchronously inside that assignment is therefore a trim of rows the archive already
  // has: no content hole, no unknown alignment. `isBenignSuppression()` (set by
  // `entry.captureBenignSuppression`, scoped to that assignment window) distinguishes the
  // two: `lossySuppressedTrims` (restore-overflow -- genuinely unknown alignment; may null
  // `archiveNextAbsRow`) vs `benignSuppressedTrims` (deliberate shrink -- seam identity
  // survives). `suppressedTrims` stays the back-compat sum of both for any reader that has
  // not been updated to the split yet.
  let lossySuppressedTrims = 0;
  let benignSuppressedTrims = 0;
  // A diagnostic ONLY, never a capture-behavior change. Primary,
  // measured against a real Codex cold resume, showed a burst of thousands of archived
  // rows whose serialized text was the empty string, all within 3s of attach, and the
  // emitter (inline redraw vs restore-seed replay vs a mid-clear read) was NOT known. This
  // counts consecutive rows this attachment hands to onTrim/captureBulkTrim whose text is
  // `''`, resetting on the first non-blank row, and fires (at most once per burst) once the
  // streak reaches BLANK_BURST_THRESHOLD -- carrying enough (`trigger`, `lastCsi`,
  // `msSinceAttach`, `blankRows`, `cols`) to name the emitter after one primary restart.
  const BLANK_BURST_THRESHOLD = 200;
  let blankStreak = 0;
  let blankBurstEmitted = false;
  const attachedAtMs = Date.now();
  // Up to the 3 most recent CSI final bytes seen on the raw PTY stream, fed by
  // noteOutputTail() below (called by lib/headless-term-service.js's mirror write path --
  // this module never sees PTY bytes directly). No content buffering: only the single
  // final byte of each recognized CSI sequence is retained.
  const CSI_FINAL_RE = /\x1b\[[0-9;?]*([A-Za-z])/g;
  let lastCsi = [];

  function noteOutputTail(chunk) {
    // `data` is always a string on the mirror write path (lib/headless-term-service.js's
    // enqueueWrite); non-string is defensive, not an expected input.
    const text = typeof chunk === 'string' ? chunk : '';
    if (!text || text.indexOf('\x1b[') < 0) return;
    CSI_FINAL_RE.lastIndex = 0;
    let match;
    while ((match = CSI_FINAL_RE.exec(text)) !== null) {
      lastCsi.push(match[1]);
      if (lastCsi.length > 3) lastCsi.shift();
    }
  }

  // `trigger` -- 'onTrim' | 'captureBulkTrim' | 'seed-replay'. `incrementBy` lets a single
  // call advance the streak by more than one row (the seed-replay callers below advance by
  // the whole suppressed range in one shot); `extraDetails` is merged into the emitted diag
  // (seed-replay adds `sampleBlank`/`assumedBlank`).
  function _noteBurstRow(isBlank, trigger, incrementBy = 1, extraDetails = null) {
    if (!isBlank) { blankStreak = 0; blankBurstEmitted = false; return; }
    blankStreak += incrementBy;
    if (blankBurstEmitted || blankStreak < BLANK_BURST_THRESHOLD) return;
    blankBurstEmitted = true;
    const details = {
      sessionId, rows: blankStreak, blankRows: blankStreak,
      msSinceAttach: Date.now() - attachedAtMs,
      trigger, lastCsi: lastCsi.slice(), cols: Number(term.cols) || 0,
      ...extraDetails,
    };
    // eslint-disable-next-line no-console -- deliberate, loud diagnostic so
    // the burst is visible in ctm.err even when recordDiagnostic is not injected.
    console.warn('[scrollback-archive] blank-burst', JSON.stringify(details));
    if (typeof recordDiagnostic === 'function') {
      try {
        recordDiagnostic('scrollback-archive-blank-burst', details);
      } catch { /* expected: a diagnostic-recording failure must never affect archive capture */ }
    }
  }

  // `isSuppressed()` is true at the call site because a restore-replay's
  // overflow is dropped without being serialized (that is the whole point of the
  // suppression -- see onTrim's own isSuppressed() branch below), so a genuine per-row
  // blank check across the whole suppressed range would cost the exact per-row buffer read
  // the restore-storm path this history already found to be perf-sensitive (see this
  // file's header comment on the 40-session restore storm). Instead this samples exactly 3
  // rows (first, middle, last of the range) with the same `serializeRow` the passive path
  // already uses -- O(1) reads per burst, not O(n) -- and reports how many of those 3 were
  // blank so a caller (and the emitted diag, see `sampleBlank`/`assumedBlank`) never claims
  // an unverified certainty.
  function _sampleBlankCount(indices) {
    const cols = Number(term.cols) || 0;
    let blank = 0;
    for (const i of indices) {
      const line = term.buffer.normal.getLine(i);
      if (line && serializeRow(line, cols) === '') blank += 1;
    }
    return blank;
  }

  // Classifies one suppressed (lossy) trim/drop of `rowCount` rows.
  // blankRows counts rows in suppressed ranges whose 3-row sample was blank -- sampled, not
  // per-row: the streak advances by the WHOLE range only when all 3 samples are blank (a
  // burst is exactly what this instruments, so a mixed sample is treated the same as a
  // genuine non-blank row -- it resets the streak rather than guessing). `firstIndex` is the
  // range's first readable index (0 for onTrim, 1 for captureBulkTrim/_archiveRows1ToN).
  // Rows dropped under suppression since the last sample. A seeded replay fires onTrim once
  // PER ROW (count=1, see onTrim's own comment), so sampling on every call cost three
  // getLine()+serializeRow reads per trimmed row -- on a large restore seed that is tens of
  // thousands of trims x 3 reads and pushed the PTY spawn latency up several-fold
  // (tests-integration/host-large-seed-spawn-latency.test.js). No buffer read happens until a
  // burst-sized run has passed, and none at all once the burst has been reported.
  let suppressedStreak = 0;
  function _noteSuppressedRange(rowCount, trigger, firstIndex) {
    if (rowCount <= 0 || blankBurstEmitted) return;
    suppressedStreak += rowCount;
    if (suppressedStreak < BLANK_BURST_THRESHOLD) return;
    const lastIndex = firstIndex + rowCount - 1;
    const midIndex = firstIndex + Math.floor((rowCount - 1) / 2);
    const sampleBlank = _sampleBlankCount([firstIndex, midIndex, lastIndex]);
    const rows = suppressedStreak;
    suppressedStreak = 0;
    _noteBurstRow(sampleBlank === 3, trigger, rows, { sampleBlank, assumedBlank: true });
  }

  // Once a caller has explicitly flushed this mirror's un-evicted
  // suffix into the archive (flushTail() below), the op's own contract is "legal ONLY
  // immediately before mirror death" -- any further onTrim/captureBulkTrim/
  // noteWriteComplete activity on this attachment would archive rows a second time
  // (flushTail already covered the resident scrollback [1, baseY] once) under
  // overlapping absolute indices. Rather than silently re-deriving a new range (which could also be wrong --
  // the mirror may have been written to between the flush and this later call), the
  // latch below FAILS LOUD: one warning, then `disposed` is forced true so every
  // capture entry point becomes a no-op for the rest of this attachment's life, same
  // as a real dispose(). See _warnPostFlushActivity().
  let tailFlushLatched = false;
  let tailFlushWarned = false;

  function _warnPostFlushActivity(caller) {
    disposed = true;
    if (tailFlushWarned) return;
    tailFlushWarned = true;
    // eslint-disable-next-line no-console -- deliberate, one-shot, loud-failure warning;
    // matches this file's existing "never silently fall back to a lossy capture path"
    // discipline for a second, flush-specific failure mode.
    console.warn(`[scrollback-archive-capture] ${caller} fired for session ${String(sessionId).slice(0, 8)} `
      + 'after its flush-tail latch was set -- disabling further archive capture for this '
      + 'attachment to avoid writing overlapping rows (flush-tail already archived the mirror\'s '
      + 'resident scrollback once; a later trim/write is not expected on a mirror that was '
      + 'told it was about to die)');
  }

  // The session's genuine FIRST line, captured by noteWriteComplete() below.
  //
  // xterm's CircularList.push evicts the oldest entry and THEN fires onTrim, so by the
  // time the trim handler runs, index 0 is already the NEXT victim, not the row just
  // evicted (verified on a 3-row scrollback: at the first callback index 0 holds L1 and
  // L0 is gone). onTrim therefore captures every row exactly once but one trim EARLY,
  // and the session's very first line is never seen by it at all -- 5,000 rows written,
  // 4,999 covered, archived r=0 carrying L1.
  //
  // The fix is not to re-read the buffer on every trim (that is the PTY hot path the
  // whole design protects). Instead the first row is grabbed ONCE, at the single moment
  // it is still reachable: when the buffer first reaches capacity, one write before any
  // eviction can happen. See noteWriteComplete().
  //
  // `firstRowSlotClosed` makes that a one-shot: once the slot is resolved -- filled or
  // deliberately abandoned -- noteWriteComplete() is a single boolean check for the
  // entire remaining life of the session.
  let firstRowSlotClosed = false;
  let firstRowCandidate = null; // {t,c,a} held until absRowBase is known

  // Absolute index for a trimmed row: on a FRESH session (base 0) absolute index 0 is
  // reserved for the first line above, so trimmed rows start at 1. On a RESTORED
  // session (base = prior lastRow + 1) there is no first line to capture -- the mirror
  // is seeded from the archive's own rows -- so no slot is reserved and reserving one
  // would punch a permanent phantom gap at the resume boundary.
  function _rowOffset(base) { return base === 0 ? 1 : 0; }

  function _flushPendingWithBase(base) {
    // The first row must be appended BEFORE the trimmed rows so the archive's own
    // append order matches its index order.
    if (firstRowCandidate && base === 0) {
      const f = firstRowCandidate;
      archive.append(sessionId, [{ r: 0, t: f.t, c: f.c, a: f.a, w: f.w }]);
    }
    firstRowCandidate = null;
    if (pending.length === 0) return;
    const off = _rowOffset(base);
    const rows = pending.map((r) => ({ r: base + off + r.localIndex, t: r.t, c: r.c, a: r.a, w: r.w }));
    pending = [];
    archive.append(sessionId, rows);
  }

  // Called from the mirror's WRITE-COMPLETION path (lib/headless-term-service.js), the
  // only point at which the parser has actually applied the bytes, so the buffer's
  // length is real rather than mid-parse.
  //
  // Steady state is one boolean read and a return -- the slot closes the first time the
  // buffer reaches capacity and never reopens, so for all but the opening moments of a
  // session this costs nothing measurable on the write path.
  //
  // The trigger is `baseY >= 1` -- row 0 has scrolled out of the viewport -- NOT "the
  // buffer is full". Both are measured empirically:
  //
  //  - Too early is wrong: while row 0 is still on screen the application can rewrite it
  //    with cursor addressing (verified: `ESC[H` + text replaces it), so capturing at
  //    "buffer has >=2 lines" archives a line that has not settled yet. Once row 0 has
  //    scrolled into scrollback, cursor addressing is viewport-relative and can no
  //    longer reach it -- verified: the same `ESC[H` clobber leaves it untouched.
  //  - Waiting for capacity is too LATE: the mirror holds ~10,030 lines and CTM feeds
  //    the PTY in large chunks, so one write routinely takes the buffer from
  //    not-full to full-and-already-trimming (a 5,000-row chunked 50k burst does exactly
  //    this). baseY crosses 1 after ~`rows` lines, i.e. inside the first write of any
  //    burst, comfortably before the first eviction.
  //
  // `buffer.normal`, never `buffer.active`: under a full-screen TUI the active buffer is
  // the ALTERNATE one, whose index 0 is unrelated screen content (verified: active
  // reports "" while normal correctly reports the first line). The trim hook is bound to
  // the normal buffer's line list, so the normal buffer is also the right one to count.
  //
  // The slot is CLOSED (not filled) in the two cases where index 0 is not the session's
  // genuine first line, rather than archiving something untrue:
  //  - a seeded (restore-replay) write scrolled the buffer: index 0 is replayed history
  //    that already has an identity in the archive;
  //  - a single write scrolled past a whole mirror's worth of output, so the first line
  //    was already evicted before this ran (onTrim's safety net closes the slot).
  // Closing empty leaves absolute index 0 unwritten, which read() reports as a one-row
  // gap at the leading edge. That is the second choice, and it is honest --
  // silently starting the archive at L1 while claiming complete:true is not.
  function noteWriteComplete() {
    if (firstRowSlotClosed || disposed) return;
    if (tailFlushLatched) { _warnPostFlushActivity('noteWriteComplete'); return; }
    const normal = term.buffer.normal;
    if (!normal || normal.baseY < 1) return; // row 0 still on screen: it can still change
    firstRowSlotClosed = true;
    if (typeof isSuppressed === 'function' && isSuppressed()) return;
    const line = normal.getLine(0);
    if (!line) return;
    const cols = Number(term.cols) || 0;
    firstRowCandidate = { t: Date.now(), c: cols, a: serializeRow(line, cols), w: line.isWrapped === true };
    if (absRowBase !== null) _flushPendingWithBase(absRowBase);
  }

  const ready = Promise.resolve(archive.bounds(sessionId))
    .then((b) => {
      if (disposed) return;
      // If setForwardDriftSeamRow() already forced absRowBase before this
      // resolved, that value wins -- bounds()'s own L+1 would rebase the forward-drift
      // replay's overflow onto the archive's CURRENT last row instead of the snapshot's
      // recorded seam, undoing the override this promise raced against.
      if (!forwardDriftBaseForced) {
        absRowBase = (b && typeof b.lastRow === 'number') ? b.lastRow + 1 : 0;
      }
      _flushPendingWithBase(absRowBase);
    })
    .catch(() => {
      // bounds() is itself defensive (scrollback-archive-store.js swallows read
      // errors and rebuilds from disk) and should not reject in practice. Fail open
      // to a fresh-session base rather than hold captured rows forever if it somehow
      // does -- losing the base entirely would be strictly worse than the rare risk
      // of colliding with a base we could not read.
      if (disposed || absRowBase !== null) return;
      absRowBase = 0;
      _flushPendingWithBase(absRowBase);
    });

  // Called by
  // lib/headless-term-service.js when a 'feed' message carries a forward-drift-aligned
  // seam (server.js's _probeHydrationAlignment decided `mode: 'forward-drift'`) -- rebase
  // absRowBase to `recordedSeamRow + 1` instead of the bounds()-derived `archiveLastRow +
  // 1`. Why this is the correct (and only safe) rebase point: this attachment's steady-
  // state invariant (see noteWriteComplete/onTrim's own comments) is that the row a trim
  // hands the capture hook is the SURVIVING new index-0 row, one write after the row that
  // was actually evicted -- so for an aligned replay whose scrollData row 0 IS archive row
  // `recordedSeamRow`, the FIRST row this attachment ever archives is genuinely
  // `recordedSeamRow + 1` content, not `archiveLastRow + 1`. Leaving the base at the
  // bounds()-derived value here would re-archive already-durable rows in
  // `(recordedSeamRow, archiveLastRow]` under BRAND NEW (too-high) indices -- corrupting,
  // not merely duplicating, the archive (the genuinely-new content that should have
  // landed at those true indices gets overwritten by replayed history instead, per the
  // store's dedup-by-r contract in lib/scrollback-archive-store.js).
  //
  // Guarded to be a no-op once any row has actually been captured under this attachment
  // (`localCounter !== 0`): the override is only ever safe BEFORE the first trim of the
  // replay this seam describes, and every real caller (lib/headless-term-service.js's
  // 'feed' handler) invokes this synchronously, once per replay, before the write that
  // would trim anything -- so localCounter is always still 0 the one time this needs to
  // actually take effect. A stray/duplicate call after capture has started is a safe no-op
  // rather than a corrupting no-op-that-should-have-fired.
  // Returns whether the forward-drift base is IN EFFECT for this attachment: true when
  // this call forced it or an earlier call already did (later chunks of the same replay);
  // false when it cannot take effect -- disposed, non-finite seam, or rows were already
  // captured under the bounds()-derived base (localCounter !== 0). Callers MUST honor a
  // false return by downgrading the replay to the suppressed path (headless-term-service
  // 'feed' handler): proceeding unsuppressed with an un-rebased base would re-archive
  // replayed history under brand-new too-high indices -- corruption, not duplication.
  function setForwardDriftSeamRow(seamRow) {
    if (disposed) return false;
    const n = Number(seamRow);
    if (!Number.isFinite(n)) return false;
    if (forwardDriftBaseForced) return true;
    if (localCounter !== 0) return false;
    forwardDriftBaseForced = true;
    absRowBase = n + 1;
    _flushPendingWithBase(absRowBase);
    return true;
  }

  // The smaller MIRROR_FOREGROUND_ROWS mirror made
  // it routine for a single PTY burst (one 'feed' call, one synchronous xterm parse) to
  // overflow the WHOLE mirror capacity before the write ever completes -- a 5,000-row
  // chunk into a 2,000-row-capacity mirror starts evicting partway through its own
  // parse, so onTrim fires for the very first time BEFORE noteWriteComplete's
  // write-completion checkpoint ever runs. Previously (MIRROR_FOREGROUND_ROWS=10000)
  // a chunk that size never came close to filling the buffer on its own, so
  // noteWriteComplete always won the race and grabbed row 0 while it was still the
  // live viewport's first line -- the race existed the whole time, the old mirror size
  // just made it unreachable in practice.
  //
  // When that race is lost, row 0's identity is not lost YET: xterm's CircularList
  // evicts by recycling the vacated row's backing array slot (advance _startIndex,
  // fire onTrim) and only overwrites that physical slot with new content in the code
  // that runs AFTER onTrim's listeners return -- verified empirically,
  // reading the raw backing array's slot 0 from
  // inside this handler, on the very first-ever trim for a fresh (base===0) session,
  // still shows the session's true first written line, byte for byte. This function
  // reaches into that same private array ONCE, only on that one first-ever trim, to
  // recover it -- the identical "guarded, documented, private-API, fail-open" pattern
  // this file already uses for the onTrim hook itself (assertTrimHookReachable above),
  // not a new kind of risk. If the array shape does not match what was verified (a
  // future xterm.js internals change), recovery is skipped and the file's existing,
  // tested honest-gap fallback applies instead.
  // Never a silent wrong guess.
  function _recoverGenuineFirstRow() {
    try {
      const rawArr = lines && lines._array;
      const rawLine = rawArr && rawArr[0];
      if (!rawLine || typeof rawLine.loadCell !== 'function') return;
      const normal = term.buffer.normal;
      if (!normal || typeof normal.getNullCell !== 'function') return;
      const cols = Number(term.cols) || 0;
      // Minimal shim matching xterm's own internal BufferLineApiView.getCell exactly
      // (verified against the bundled implementation): loadCell(x, cellData) mutates
      // cellData in place and getCell returns it. This is what makes the recovered
      // row style-faithful (color/bold/etc.), not just plain text.
      const wrapped = {
        length: rawLine.length,
        getCell(x, cellData) {
          if (x < 0 || x >= rawLine.length) return undefined;
          const target = cellData || normal.getNullCell();
          rawLine.loadCell(x, target);
          return target;
        },
      };
      const a = serializeRow(wrapped, cols);
      firstRowCandidate = { t: Date.now(), c: cols, a, w: rawLine.isWrapped === true };
      // Mirrors noteWriteComplete()'s own flush call: only when the base is already
      // known -- if it is still resolving, the `ready` callback's own
      // _flushPendingWithBase() picks up firstRowCandidate once it resolves, same as
      // for the noteWriteComplete-populated case.
      if (absRowBase !== null) _flushPendingWithBase(absRowBase);
    } catch {
      /* expected: best-effort recovery of a private xterm internal; on failure the
       first-row slot stays closed-but-unfilled, which is the file's pre-existing,
       tested, HONEST behavior -- never a silent wrong guess. */
    }
  }

  function onTrim(count) {
    if (disposed) return;
    const n = Math.max(0, Math.floor(Number(count) || 0));
    rawTrimTotal += n; // before any suppression below -- the buffer shifted regardless
    if (tailFlushLatched) { _warnPostFlushActivity('onTrim'); return; }
    if (clearLifecycle.consumeTrim(n) || clearLifecycle.isUnavailable()) return;
    // Safety net. A trim means index 0 is no longer the session's genuine first
    // line, so the first-row slot can never be filled truthfully again -- close it
    // here, BEFORE the suppression check, so a seeded restore-replay that trims cannot
    // leave the slot open for a later write to fill with replayed content. In the
    // normal case noteWriteComplete() has already closed it one write ago and this is a
    // no-op; it matters only when a single write outran the capacity check -- in which
    // case this IS that first trim, and the slot is still open: try the recovery above
    // before closing it out from under a session that never got a chance to fill it.
    const recoverFirstRow = !firstRowSlotClosed && !firstRowCandidate;
    firstRowSlotClosed = true;
    // Seeded replay (restore): these rows are already archived under their original
    // absolute indices. Drop them outright -- no serialize, no archive.append(), and
    // crucially no localCounter/absRowBase advance, since that would leave a gap
    // between the real (pre-restart) archive and whatever this attachment captures
    // next for genuinely new output.
    //
    // Check the BENIGN marker before treating this as the lossy case.
    // `_shrinkMirrorStep` calls `captureBulkTrim()` to archive these exact rows and only
    // THEN suppresses capture across its own `options.scrollback` assignment -- the trim
    // xterm fires synchronously inside that assignment is a trim of rows the archive
    // already has, not a content hole. `isBenignSuppression()` is checked first so a
    // shrink that happens to overlap a genuine restore-overflow suppression window still
    // gets classified correctly by whichever marker is actually active.
    if (typeof isSuppressed === 'function' && isSuppressed()) {
      if (typeof isBenignSuppression === 'function' && isBenignSuppression()) benignSuppressedTrims += 1;
      else {
        lossySuppressedTrims += 1;
        // `count` is 1 for every real seeded-replay onTrim in production: a lossy
        // suppression window overlapping a BULK shrink (count>1, only ever produced by
        // options.scrollback trimStart()) is refused before it ever assigns
        // options.scrollback (lib/headless-term-service.js's _shrinkMirrorStep: when
        // captureBulkTrim() itself is suppressed it returns 0, `archived < dropCount`, and
        // the step returns `refused: 'archive-refused'` without touching
        // options.scrollback) -- so onTrim itself never sees a suppressed count>1 in
        // practice. If it ever did, trimStart()'s own "advances past the doomed rows and
        // only THEN fires" semantics (see _archiveRows1ToN's header comment) mean
        // getLine(0..count) would read the RETAINED rows, not the dropped ones -- the same
        // limitation _archiveRows1ToN exists to avoid, just not reachable here.
        _noteSuppressedRange(Math.max(0, Math.floor(Number(count) || 0)), 'seed-replay', 0);
      }
      return;
    }
    if (recoverFirstRow) _recoverGenuineFirstRow();
    if (n === 0) return;
    const cols = Number(term.cols) || 0;
    const t = Date.now();
    const toArchive = [];
    // Constant for the life of the attachment once the base is known (see _rowOffset).
    const off = absRowBase === null ? 0 : _rowOffset(absRowBase);
    for (let i = 0; i < n; i++) {
      // Read through the PUBLIC buffer API (term.buffer.normal.getLine), not the raw
      // internal `lines.get(i)` -- the internal CircularList entry is xterm's private
      // BufferLine class, which does NOT have a `getCell()` method (it exposes
      // getFg/getBg/getCodePoint/etc. instead); `getLine()` wraps the same underlying
      // circular-list slot in the public BufferLineApiView, which does, and is exactly
      // what lib/state-sync/row-serializer.js's serializeRow() expects. Same index
      // addressing either way (verified: content matches for i in [0, count)).
      //
      // `buffer.normal`, never `buffer.active`: this hook is attached to the NORMAL
      // buffer's lines (see _getBufferLines), so the indices in [0, n) are normal-buffer
      // indices. The normal buffer can trim while a full-screen TUI holds the alternate
      // screen -- a resize (the fingerprint probe does resize round-trips) shrinks it
      // unsuppressed -- and `active` would then alias the alt buffer, serializing
      // on-screen TUI content under real archive row indices.
      const line = term.buffer.normal.getLine(i);
      if (!line) { clearLifecycle.markUnavailable(n - i, 'incomplete-capture'); return; }
      const a = serializeRow(line, cols);
      const w = line?.isWrapped === true;
      _noteBurstRow(a === '', 'onTrim');
      const localIndex = localCounter;
      localCounter += 1;
      if (absRowBase === null) {
        pending.push({ localIndex, t, c: cols, a, w });
      } else {
        toArchive.push({ r: absRowBase + off + localIndex, t, c: cols, a, w });
      }
    }
    if (toArchive.length) archive.append(sessionId, toArchive);
  }

  // Archive the rows a DELIBERATE bulk shrink is about to drop, BEFORE it drops them.
  //
  // Why the passive onTrim hook above cannot do this job: lowering `term.options.scrollback`
  // trims through xterm's CircularList.trimStart(), which does
  //   `this._startIndex += e; this._length -= e; this.onTrimEmitter.fire(e)`
  // -- it advances past the doomed rows and only THEN fires. Verified empirically: inside
  // that callback, getLine(0..n) returns the first RETAINED rows, not the dropped ones.
  // Letting a shrink flow through onTrim would archive duplicates of surviving rows under
  // fresh absolute indices AND lose every dropped row. So the caller
  // (lib/headless-term-service.js's _shrinkMirror) calls this FIRST, then suppresses the
  // capture hook across the actual `options.scrollback` assignment.
  //
  // WHICH ROWS: the steady-state invariant of the push path above is "buffer index 0 is
  // already archived" -- at trim event k the handler reads index 0 and archives it as
  // absolute row k, and index 0 does not change again until the next eviction. (Before the
  // first eviction the same invariant is established by noteWriteComplete() archiving
  // index 0 at absolute row 0.) So for a drop of N rows at indices [0, N), index 0 is
  // already covered and the rows still needing an identity are [1, N] -- N rows, ending
  // with the row that BECOMES the new index 0, which re-establishes the invariant for
  // whatever the push path does next. localCounter advances by exactly N, matching the N
  // evictions, so no gap or overlap opens against later passive captures.
  //
  // HOT-PATH: serialize + archive.append() only (an O(1) in-memory push -- see
  // scrollback-archive-store.js). No filesystem, no gzip, no await. This runs in the
  // process that multiplexes every session's PTY.
  // Shared by captureBulkTrim (a real deliberate-shrink trim is about to happen) and
  // flushTail --
  // archives normal-buffer
  // rows [1, n] (index 0 is already archived per the steady-state invariant documented on
  // both callers). Returns `{ archived, incomplete }`. `requireComplete` gives
  // flushTail its all-or-nothing contract: every row is serialized into a staging
  // array before the archive cursor or pending queue is mutated.
  //
  // `buffer.normal`, never `buffer.active`: both callers can fire while the session is in
  // the alternate screen (any full-screen TUI). `active` would then alias the alt buffer --
  // built with no scrollback at all -- and every one of these reads would come back empty,
  // silently losing the rows the caller is about to drop/persist. See the same reasoning in
  // noteWriteComplete() above.
  function _archiveRows1ToN(n, { requireComplete = false, burstTrigger = null } = {}) {
    const cols = Number(term.cols) || 0;
    const t = Date.now();
    const staged = [];
    for (let i = 1; i <= n; i++) {
      const line = term.buffer.normal.getLine(i);
      if (!line) {
        if (requireComplete) return { archived: 0, incomplete: true };
        break; // bulk trim preserves its existing best-effort behavior
      }
      const a = serializeRow(line, cols);
      // The flushTail() call (mirror-death, requireComplete:true) deliberately passes no
      // burstTrigger -- it is not a live-content signal, so skipping this call neither
      // continues NOR resets whatever streak this attachment already has; the streak is
      // simply untouched by a dying mirror's final flush.
      if (burstTrigger) _noteBurstRow(a === '', burstTrigger);
      staged.push({ t, c: cols, a, w: line.isWrapped === true });
    }

    const off = absRowBase === null ? 0 : _rowOffset(absRowBase);
    const toArchive = [];
    for (const row of staged) {
      const localIndex = localCounter;
      localCounter += 1;
      if (absRowBase === null) pending.push({ localIndex, ...row });
      else toArchive.push({ r: absRowBase + off + localIndex, ...row });
    }
    if (toArchive.length) archive.append(sessionId, toArchive);
    // Report what was actually archived, not what was requested (`n`): if the buffer holds
    // fewer readable rows than claimed, the caller still trims/dies by the full amount, but
    // this function must not lie about how much of that it covered.
    return { archived: staged.length, incomplete: false };
  }

  function captureBulkTrim(dropCount) {
    const n = Math.max(0, Math.floor(Number(dropCount) || 0));
    if (disposed || n === 0) return 0;
    if (clearLifecycle.isUnavailable()) return 0;
    if (tailFlushLatched) { _warnPostFlushActivity('captureBulkTrim'); return 0; }
    // A seeded restore-replay is in flight: these rows already own absolute indices in the
    // archive from when they were first captured. Drop them exactly as onTrim would, and do
    // NOT advance localCounter.
    //
    // This call site is `_shrinkMirrorStep` calling BEFORE it sets its own
    // benign-suppression marker (see that function's comment: captureBulkTrim() must run
    // and succeed before the caller suppresses anything for the assignment itself), so
    // `isSuppressed()` being true here can only mean a genuinely overlapping restore-
    // replay suppression -- always the lossy case. Still check the benign marker first,
    // symmetrically with onTrim, so this stays correct even if that ordering ever changes.
    if (typeof isSuppressed === 'function' && isSuppressed()) {
      if (typeof isBenignSuppression === 'function' && isBenignSuppression()) benignSuppressedTrims += 1;
      else {
        lossySuppressedTrims += 1;
        _noteSuppressedRange(n, 'seed-replay', 1); // rows [1, n], matching _archiveRows1ToN
      }
      return 0;
    }
    // Establishes "index 0 is archived" for a mirror that has not evicted anything yet.
    // No-op once the slot has closed, which is the case for any buffer big enough to shrink.
    noteWriteComplete();
    return _archiveRows1ToN(n, { burstTrigger: 'captureBulkTrim' }).archived;
  }

  // Archive the mirror's not-yet-archived SCROLLBACK suffix -- normal-buffer rows
  // [1, baseY], i.e. everything between the steady-state overlap row (index 0, already
  // archived) and the viewport top (index baseY, inclusive) -- before the mirror is
  // destroyed. Unlike captureBulkTrim, nothing is being dropped here -- the mirror dies
  // right after this runs -- so the whole resident scrollback needs an identity, not just
  // the next shrink step's dropCount.
  //
  // WHY [1, baseY] AND NOT THE WHOLE BUFFER: the death-path
  // snapshot that follows a flush is serialized viewport-only (scrollback:0) for exactly
  // the rollout-history sessions this op exists for, so its row 0 IS the viewport-top row
  // (index baseY). THE SEAM CONTRACT (lib/terminal-archive-topup.js header) requires the
  // archive's newest row to BE that snapshot's row 0 -- flushing through baseY lands the
  // cursor there exactly: `nextAbsRow - 1` = identity(viewport top) = snapshot row 0, so
  // the restore-time alignment probe (lib/hydration-alignment.js decideAlignment) passes
  // by genuine index+text identity and the next activation's top-up seam
  // (`nextAbsRow - 2`) prepends contiguously with no duplicate band. Flushing the whole
  // buffer instead would park the cursor at the mirror's LAST row -- a viewport-height of
  // rows would then be both in the archive and in the snapshot, the restored capture's
  // attach base (`bounds().lastRow + 1`) would misdescribe the seeded rows' identities,
  // and every restore-after-clean-shutdown would show ~one viewport of duplicated rows
  // (or, on a blank blob row 0, false-align and re-archive duplicates on disk). The
  // viewport rows below baseY are NOT lost: they live in the snapshot written immediately
  // after this flush, and when they later evict in the restored session they are archived
  // by the normal onTrim path under their true identities. (Under ?1049h the snapshot serializes
  // the ALT buffer instead, which is why seeded writes push their rows out at seed time: lib/seed-push-out.js.)
  // REFUSALS mirror exactly the cases getArchiveCursor() already treats as "top-up not
  // possible" (see its own doc comment): the absolute-row base not yet resolved, and a
  // suppressed (restore-overflow) trim having made the archive tail's alignment with the
  // mirror's current content unknown. A disposed/already-latched attachment also refuses --
  // never a partial guess.
  function flushTail() {
    if (disposed) return { flushed: 0, refused: 'disposed', nextAbsRow: null };
    if (tailFlushLatched) return { flushed: 0, refused: 'already-flushed', nextAbsRow: getArchiveCursor().nextAbsRow };
    if (absRowBase === null) return { flushed: 0, refused: 'bounds-unresolved', nextAbsRow: null };
    if (clearLifecycle.isUnavailable()) return { flushed: 0, refused: 'unavailable-clear-rows', nextAbsRow: null };
    // Merge fix: this guard was written against the
    // pre-split `suppressedTrims` counter, which was split into lossy/benign. Only the
    // LOSSY kind (restore-overflow rows dropped unarchived) makes the tail's alignment
    // unknown; a deliberate background shrink (benign) already archived its rows, so it
    // must not block the tail flush. Bare `suppressedTrims` no longer exists here -- the
    // old name would be a ReferenceError on every park/quiesce flush.
    if (lossySuppressedTrims > 0) return { flushed: 0, refused: 'suppressed-trims', nextAbsRow: null };
    // A seeded restore-replay is still in flight: its rows already own absolute indices
    // from when they were first captured, so archiving the mirror's current content now
    // would duplicate them under fresh indices -- same reasoning as onTrim/captureBulkTrim.
    if (typeof isSuppressed === 'function' && isSuppressed()) {
      return { flushed: 0, refused: 'restore-suppressed', nextAbsRow: null };
    }
    // Establishes "index 0 is archived" for a mirror that has not evicted anything yet
    // (a short-lived session that never filled its scrollback).
    noteWriteComplete();
    const n = Math.max(0, Number(term.buffer?.normal?.baseY) || 0);
    const result = _archiveRows1ToN(n, { requireComplete: true });
    if (result.incomplete) {
      return { flushed: 0, refused: 'incomplete-buffer', nextAbsRow: null };
    }
    tailFlushLatched = true;
    return { flushed: result.archived, refused: null, nextAbsRow: getArchiveCursor().nextAbsRow };
  }

  const clearLifecycle = attachClearScrollbackLifecycle(term, {
    isCaptureActive: () => !disposed && !tailFlushLatched,
    isSuppressed: () => typeof isSuppressed === 'function' && isSuppressed(),
    noteWriteComplete,
    captureRemovedRows: (count) => _archiveRows1ToN(count, { requireComplete: true }),
    // Fires once, on the first ED(3) anomaly (markUnavailable's one-shot guard, scrollback-clear-lifecycle.js).
    onUnavailable: (reason, rows) => { if (typeof recordDiagnostic !== 'function') return; try { recordDiagnostic('scrollback-archive-clear-unavailable', { sessionId, rows, reason, baseY: Number(term.buffer?.normal?.baseY) || 0, pendingRows: pending.length }); } catch { /* expected: a diagnostic-recording failure must never affect archive capture */ } },
    captureFrontierRow(line) {
      const cols = Number(term.cols) || 0;
      const row = { t: Date.now(), c: cols, a: serializeRow(line, cols), w: line.isWrapped === true };
      const localIndex = localCounter;
      localCounter += 1;
      if (absRowBase === null) pending.push({ localIndex, ...row });
      else archive.append(sessionId, [{ r: absRowBase + _rowOffset(absRowBase) + localIndex, ...row }]);
      return true;
    },
  });

  let disposable = lines.onTrim(onTrim);

  // The cursor names the next archive identity. A null nextAbsRow refuses top-up when
  // bounds are unresolved, a replay lost rows, or ED(3)'s retained frontier is unsettled.
  function getArchiveCursorState(nextAbsRow, includeClearState = false) {
    const state = {
      absRowBase, nextAbsRow, everTrimmed: localCounter > 0,
      suppressedTrims: lossySuppressedTrims + benignSuppressedTrims,
      lossySuppressedTrims, benignSuppressedTrims, rawTrimTotal,
    };
    if (includeClearState) state.unavailableClearRows = clearLifecycle.unavailableRows;
    return state;
  }
  function getArchiveCursor() {
    if (absRowBase === null || clearLifecycle.isUnavailable()) return getArchiveCursorState(null, true);
    const off = _rowOffset(absRowBase);
    return getArchiveCursorState(absRowBase + off + localCounter);
  }
  function rehook() {
    if (disposed || tailFlushLatched) return;
    lines = assertTrimHookReachable(term);
    try { disposable?.dispose?.(); } catch { /* expected: replaced lines may already be detached */ }
    disposable = lines.onTrim(onTrim);
    clearLifecycle.rehook();
  }

  return {
    ready,
    noteWriteComplete,
    captureBulkTrim,
    setForwardDriftSeamRow,
    noteOutputTail,
    getArchiveCursor,
    flushTail, rehook,
    dispose() {
      disposed = true;
      // `disposed` is the real safety net (the terminal itself is discarded right
      // after this in every caller) -- detaching the listener is best-effort on top
      // of that, since not every xterm.js version's Emitter#event return value is
      // guaranteed to be an IDisposable across the internal API surface we're on.
      try {
        if (disposable && typeof disposable.dispose === 'function') disposable.dispose();
      } catch { /* expected: the `disposed` guard above is the real safety net; a failed listener detach on a terminal about to be discarded has no observable effect */ }
      clearLifecycle.dispose();
    },
  };
}

module.exports = {
  attachCapture,
  assertTrimHookReachable,
  TRIM_HOOK_ERROR,
};
