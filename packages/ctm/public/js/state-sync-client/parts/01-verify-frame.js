(function (C) {
'use strict';
const S = C.S, P = C.parts;
const PAINTED_BREAKS_MAX = 16;



  // The delta gate reads the ONE committed baseline tuple -- seq alone is not
  // enough to prove a delta's base matches what this browser actually holds (a mismatch
  // on ANY of seq/gridRevision/surfaceEpoch means "missing the base", never a partial apply).
  // `baseline` is `session._stateSyncBaseline` (or null before the first commit).
  function stateSyncFrameAction(baseline, frame) {
    if (!frame || typeof frame.seq !== 'number') return 'ignore';
    // fix a keyframe is never stale -- deleted the seq<=baseline "stale/duplicate"
    // check that sat before this rule; it dropped a post-resize keyframe whose seq was
    // not above the old baseline, and the client narrows cols by adopting that keyframe's grid
    // (column-reflow regression). HEAD applied every keyframe unconditionally with no stale
    // check at all.
    if (frame.baseSeq === 0) return 'apply';                             // full keyframe
    if (baseline
        && frame.baseSeq === baseline.seq
        && frame.baseGridRevision === baseline.gridRevision
        && Number(frame.surface?.epoch || 0) === baseline.surfaceEpoch) return 'apply';
    return 'request-keyframe';                                          // missing the base ⇒ resync
  }

  // The sole baseline writer: issued frames supply the tuple; bootstrap seeds may
  // supply gridRevision/surfaceEpoch through proof instead.
  function commitBaseline(session, frame, proof) {
    if (!session || typeof session !== 'object') return false;
    const p = proof || {};
    const f = frame || {};
    // The frame itself is the primary source for gridRevision/surfaceEpoch -- every real wire
    // frame (v1 or v2) carries them. `proof` is the fallback for the bootstrap seed's
    // synthetic {seq, socketGeneration} "frame", which has neither and instead carries the
    // reservation's values there.
    const gridRevision = f.gridRevision !== undefined ? f.gridRevision : p.gridRevision;
    const surfaceEpoch = (f.surface && f.surface.epoch !== undefined) ? f.surface.epoch : p.surfaceEpoch;
    session._stateSyncBaseline = {
      seq: Number(f.seq || 0),
      gridRevision: Number(gridRevision || 0),
      surfaceEpoch: Number(surfaceEpoch || 0),
      socketGeneration: Number(f.socketGeneration || session._stateSyncSequenceSocketGeneration || 0),
    };
    return true;
  }

  // Best-effort client-diag beacon (existing channel, no new message type) so a reset path is
  // observable without adding a decision input -- diagnostics never decide.
  //
  // The row also says what the
  // reset DESTROYED (`priorSeq`, the baseline seq held before the nulling), whether the caller
  // already knew a keyframe was in hand (`keyframeInHand`), and whether THIS reset asked for a new
  // one (`requested`). Without them a recorded reset cannot be told apart from one that asked and
  // one that left the pane frozen. `extra` defaults to {} so the
  // existing callers keep their exact wire shape.
  function _recordBaselineResetDiagnostic(session, reason, extra) {
    if (typeof window === 'undefined' || typeof window.send !== 'function') return;
    const x = extra && typeof extra === 'object' ? extra : {};
    try {
      window.send({
        type: 'client-diag',
        id: String((session && session._id) || ''),
        event: 'state-sync-baseline-reset',
        // Hub sanitiser: lib/client-diag-handler.js has no dedicated branch for this event, so the
        // generic branch (its number/boolean/string filter) admits all four fields unchanged.
        details: {
          reason: String(reason || 'unspecified'),
          priorSeq: Number(x.priorSeq || 0),
          keyframeInHand: x.keyframeInHand === true,
          requested: x.requested === true,
        },
      });
    } catch (_) { /* expected: diagnostic beacon is best-effort */ }
  }

  function _isContentFrame(frame) {
    // Only negotiated frame-v2 opts into verification; additive metadata on an
    // internal/v1 frame is insufficient.
    return !!frame && frame.type === 'frame-v2';
  }

  function frameContentState(session) {
    if (!session || typeof session !== 'object') return {
      protocol: 2, surfaceEpoch: 0, receivedSeq: 0, parsedSeq: 0,
      verifiedSeq: 0, verifiedGridRevision: 0, pendingFrame: null,
      lastMismatch: null, automaticRecoveryCount: 0, degraded: false,
    };
    if (!session._stateSyncFrameContent) {
      session._stateSyncFrameContent = {
        protocol: 2, surfaceEpoch: 0, receivedSeq: 0, parsedSeq: 0,
        verifiedSeq: 0, verifiedGridRevision: 0, pendingFrame: null,
        lastMismatch: null, automaticRecoveryCount: 0, degraded: false,
      };
    }
    return session._stateSyncFrameContent;
  }

  // The ONLY function that clears the baseline tuple; every reset path calls this
  // (bootstrap seed, socket-generation change, apply-gap reactivation, projection publish,
  // evicted-cache rehydrate). `reason` is recorded as a diagnostic only.
  //
  // This call IS the moment
  // the page learns it lost its base, so it is also the moment it acts on it. One keyframe
  // request through the session's installed sender (`_installBaselineKeyframeHook`,
  // public/js/terminal/runtime-01.js, installed from runtime-16's receipt path), unless
  // `opts.keyframeInHand` says the caller is about to apply a keyframe (baseSeq === 0 -- that frame
  // IS the new base) or this is the bootstrap seed's own base transaction; the withdrawal
  // of this session's local-echo predictions, through the runtime-09 hook. No timer and no
  // polling: the trigger is this call. A reset that leaves the pane with no base and no request is
  // exactly the frozen-idle tail.
  function resetFrameApplyState(session, reason, opts) {
    if (!session || typeof session !== 'object') return false;
    const o = opts && typeof opts === 'object' ? opts : {};
    // Captured BEFORE the nulling: the seq this reset destroys is the row's `priorSeq`.
    const priorSeq = Number((session._stateSyncBaseline && session._stateSyncBaseline.seq) || 0);
    session._stateSyncBaseline = null;
    session._stateSyncFrameApplyPending = false;
    session._stateSyncFrameApplyPendingSeq = 0;
    session._stateSyncFrameApplyStartedAt = 0;
    session._stateSyncFrameContent = null;
    session._contentAppliedSeq = 0;
    // A reset starts a NEW desync
    // episode, so the one-shot request latch must not survive it. Without this, a reset-to-null
    // episode computes haveSeq 0, matches the stale latch value left by an earlier episode, and
    // never sends the keyframe-req the box needs to refill its window.
    session._stateSyncDesyncReqHaveSeq = undefined;
    frameContentState(session);
    // Withdraw the drawn predictions -- a prediction belongs to a screen state the page no
    // longer holds (the withdrawal is triggered by this event, never by a client timer).
    // The hook is installed once per session by runtime-09's local-echo driver glue; a session
    // with no driver has nothing drawn, so the optional call is a no-op.
    session._onBaselineReset?.(reason);
    // Ask for a keyframe NOW, at the moment of loss. `opts.keyframeInHand` is the receipt
    // site's own knowledge, so a reset driven by a keyframe's receipt sends nothing; `bootstrap`
    // keeps its own seed path.
    const keyframeInHand = o.keyframeInHand === true;
    const requested = !keyframeInHand
      && reason !== 'bootstrap'
      && typeof session._requestBaselineKeyframe === 'function'
      && session._requestBaselineKeyframe('baseline-reset:' + String(reason)) === true;
    // The latch is per (session, haveSeq) and this new episode's haveSeq is 0 (02-note-episode's
    // drop path reads the baseline it holds, which is now null): priming it with 0 stops the next
    // base-mismatched delta from sending a duplicate request for the same episode.
    if (requested) session._stateSyncDesyncReqHaveSeq = 0;
    _recordBaselineResetDiagnostic(session, reason, { priorSeq, keyframeInHand, requested });
    return true;
  }

  function _positiveInteger(value, field) {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new TypeError(field + ' must be a positive safe integer');
    return parsed;
  }
  function _normalizePainted(frame, surfaceRows) {
    const p = frame.painted;
    if (p === undefined || p === null) return { painted: null, invalid: false };
    const integer = (n) => Number.isSafeInteger(n);
    const breaks = p && typeof p === 'object' ? (p.breaks === undefined ? [] : p.breaks) : null;
    let ok = typeof p === 'object' && integer(p.epoch) && p.epoch >= 1 && integer(p.top) && integer(p.floor) && p.floor <= p.top
      && integer(p.pinned) && p.pinned >= 0 && p.pinned < surfaceRows && integer(p.revision) && p.revision >= 0
      && Array.isArray(breaks) && breaks.length <= PAINTED_BREAKS_MAX
      && breaks.every((b) => b && typeof b === 'object' && integer(b.at) && typeof b.reason === 'string' && b.reason.length <= 16)
      && (p.revisedFrom === undefined || (integer(p.revisedFrom) && p.revisedFrom <= p.top));
    const withRows = ok && p.rows !== undefined;
    if (withRows) ok = Array.isArray(p.rows) && p.rows.every((row) => typeof row === 'string') && integer(p.from) && p.from >= p.floor && p.rows.length === p.top - p.from;
    if (!ok) return { painted: null, invalid: true };
    const base = { epoch: p.epoch, top: p.top, pinned: p.pinned, floor: p.floor, revision: p.revision, breaks: Object.freeze(breaks.map((b) => Object.freeze({ at: b.at, reason: b.reason }))), below: Number.isSafeInteger(p.below) && p.below > 0 ? p.below : 0 }; // Rows the app holds below its screen; an older host omits it (0), and it is never a rejection reason
    if (p.revisedFrom !== undefined) base.revisedFrom = p.revisedFrom;
    // Clock-free tests: the recorder's observe count and its uncommitted hold pass through (HistoryPaintedRows publishes them)
    // an older host sends neither, and a malformed value is dropped, never a rejection reason.
    if (integer(p.samples) && p.samples >= 0) base.samples = p.samples;
    if (p.hold && typeof p.hold === 'object' && integer(p.hold.rows)) base.hold = Object.freeze({ kind: typeof p.hold.kind === 'string' ? p.hold.kind : null, rows: p.hold.rows, top: integer(p.hold.top) ? p.hold.top : null });
    return { painted: Object.freeze(withRows ? { ...base, from: p.from, rows: Object.freeze(p.rows.slice()) } : base), invalid: false };
  }

  function validateFrameEnvelope(input) {
    if (!_isContentFrame(input)) return input;
    const frame = input && typeof input === 'object' ? input : {};
    if (!['delta', 'keyframe'].includes(frame.kind)) throw new TypeError('kind must be delta or keyframe');
    const seq = _positiveInteger(frame.seq, 'seq');
    const gridRevision = _positiveInteger(frame.gridRevision, 'gridRevision');
    const baseSeq = Number(frame.baseSeq || 0);
    const baseGridRevision = Number(frame.baseGridRevision || 0);
    if (!Number.isSafeInteger(baseSeq) || baseSeq < 0) throw new TypeError('baseSeq must be a non-negative safe integer');
    if (!Number.isSafeInteger(baseGridRevision) || baseGridRevision < 0) {
      throw new TypeError('baseGridRevision must be a non-negative safe integer');
    }
    if (frame.kind === 'delta' && (baseSeq <= 0 || baseGridRevision <= 0 || gridRevision <= baseGridRevision)) {
      throw new TypeError('delta baseSeq/baseGridRevision must be positive and gridRevision must advance');
    }
    if (frame.kind === 'keyframe' && (baseSeq !== 0 || baseGridRevision !== 0)) {
      throw new TypeError('keyframe bases must be zero');
    }
    const sourceSurface = frame.surface;
    if (!sourceSurface || sourceSurface.id !== 'live') throw new TypeError('surface.id must be live');
    const surface = Object.freeze({
      id: 'live',
      epoch: _positiveInteger(sourceSurface.epoch, 'surface.epoch'),
      top: _positiveInteger(sourceSurface.top, 'surface.top'),
      rows: _positiveInteger(sourceSurface.rows, 'surface.rows'),
      cols: _positiveInteger(sourceSurface.cols, 'surface.cols'),
      // The app's mouse-tracking mode rides on EVERY keyframe and delta alongside
      // rows/cols/epoch, so a client holding a current frame holds the current mouse mode without
      // having had to be listening when it changed. Carried through the freeze here (an unvalidated
      // `frame.surface` would drop it) and normalized to null — never a default — when absent or
      // off-vocabulary, so applyFrame below can fail closed on an older server.
      mouse: P.altScreen.surfaceMouseOfFrame(frame),
    });
    if (surface.top !== 1) throw new TypeError('surface.top must be 1 for the live surface');
    if (!Array.isArray(frame.changedRows)) throw new TypeError('changedRows must be an array');
    const changedRows = frame.changedRows.map((row, index) => {
      const parsed = _positiveInteger(row, 'changedRows[' + index + ']');
      if (parsed > surface.rows) throw new TypeError('changedRows exceeds surface.rows');
      return parsed;
    });
    for (let index = 1; index < changedRows.length; index += 1) {
      if (changedRows[index] <= changedRows[index - 1]) throw new TypeError('changedRows must be unique and ascending');
    }
    if (frame.kind === 'keyframe'
        && (changedRows.length !== surface.rows || changedRows.some((row, index) => row !== index + 1))) {
      throw new TypeError('keyframe changedRows must cover the complete surface');
    }
    const sourceDigests = frame.rowDigests;
    if (!sourceDigests || sourceDigests.algorithm !== 'sha256-cell-v1' || !Array.isArray(sourceDigests.values)) {
      throw new TypeError('rowDigests must use sha256-cell-v1');
    }
    if (sourceDigests.values.length !== changedRows.length) {
      throw new TypeError('rowDigests must align with changedRows');
    }
    const values = sourceDigests.values.map((digest) => {
      const value = String(digest || '');
      if (!/^[0-9a-f]{64}$/.test(value)) throw new TypeError('rowDigests must be lowercase SHA-256 hex');
      return value;
    });
    const sourceCursor = frame.cursor;
    if (!sourceCursor || typeof sourceCursor !== 'object') throw new TypeError('cursor is required');
    const cursor = {
      row: _positiveInteger(sourceCursor.row, 'cursor.row'),
      col: _positiveInteger(sourceCursor.col, 'cursor.col'),
      visible: sourceCursor.visible,
    };
    if (cursor.row > surface.rows || cursor.col > surface.cols) throw new TypeError('cursor exceeds surface bounds');
    if (typeof cursor.visible !== 'boolean') throw new TypeError('cursor.visible must be boolean');
    const paintedField = _normalizePainted(frame, surface.rows);
    return Object.freeze({
      ...frame,
      painted: paintedField.painted,
      ...(paintedField.invalid ? { paintedInvalid: true } : {}),
      type: 'frame-v2',
      protocolVersion: 2,
      seq,
      baseSeq,
      gridRevision,
      baseGridRevision,
      ansiPatch: String(frame.ansiPatch || ''),
      surface,
      changedRows: Object.freeze(changedRows),
      rowDigests: Object.freeze({ algorithm: 'sha256-cell-v1', values: Object.freeze(values) }),
      cursor: Object.freeze(cursor),
    });
  }

  function authoritativeFramePayload(frame) {
    return String(frame && frame.ansiPatch || '');
  }

  // main-thread-budget.js is loaded before this file as a <script src> in index.html, so
  // in the browser `ctmYield`/`createSliceBudget` are already plain globals (same pattern
  // index.html's own inline script uses -- see e.g. its `createSliceBudget({ budgetMs: 8 })`
  // call sites). This file is also `require()`d directly by the Node test suite, where no
  // `<script>` tags ran, so the window-global path is unavailable there; fall back to a
  // relative `require` of the same module (it exports the identical API via
  // `module.exports`). If neither resolves (unexpected environment), budgeting is a no-op
  // and the walk runs exactly as it did before this change -- never a correctness hazard, at
  // worst the click-tick relief this change adds doesn't apply.
  function _mainThreadBudgetHelpers() {
    const g = typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null);
    if (g && typeof g.createSliceBudget === 'function' && typeof g.ctmYield === 'function') {
      return { createSliceBudget: g.createSliceBudget, ctmYield: g.ctmYield };
    }
    if (typeof S.__require === 'function') {
      try {
        const mod = S.__require('./main-thread-budget');
        if (mod && typeof mod.createSliceBudget === 'function') return mod;
      } catch (_) {
        /* expected: no CommonJS resolver in this environment (e.g. a browser without the
           window-global path above having run yet) -- caller treats a null return as
           "run the walk unbudgeted", identical to this function's behavior before the walk was batched. */
      }
    }
    return null;
  }

  // options.budget: an injectable slice-budget object (shouldYield()/yield()), used by
  // tests to force >1 batch deterministically without waiting on real timers.
  // options.budgetMs: budget size when this function creates its own budget (default 8
  // matching the slice budget every other activation-path write already uses).
  function _verifyFrameBudget(options) {
    if (options && options.budget) return options.budget;
    if (options && options.noBudget === true) return null;
    const helpers = _mainThreadBudgetHelpers();
    if (!helpers) return null;
    const budgetMs = options && Number.isFinite(Number(options.budgetMs)) ? Number(options.budgetMs) : 8;
    return helpers.createSliceBudget({ budgetMs });
  }

  // Batches the rows×cols cell walk (~10k cells/verify, several per resume) under the
  // same slice budget the rest of the activation/hydration path uses, yielding between
  // batches instead of running the whole walk as one synchronous task. Same rows, same
  // order, same result shape as before this change -- only the yield points are new.
  async function _canonicalRowsFromTerminal(term, frame, codec, budget, mutated) {
    if (!term || !term.buffer || !term.buffer.active) throw new Error('terminal buffer is unavailable');
    if (Number(term.cols || 0) !== Number(frame.surface.cols || 0)
        || Number(term.rows || 0) < Number(frame.surface.top + frame.surface.rows - 1)) {
      return { error: 'dimensions_mismatch' };
    }
    const buffer = term.buffer.active;
    const baseY = Math.max(0, Number(buffer.baseY || 0));
    const rows = [];
    if (budget && typeof budget.start === 'function') budget.start();
    for (const row of frame.changedRows) {
      const absolute = baseY + Number(frame.surface.top || 1) + row - 2;
      const line = typeof buffer.getLine === 'function' ? buffer.getLine(absolute) : null;
      if (!line || typeof line.getCell !== 'function') return { error: 'row_unavailable', row };
      const cells = [];
      for (let column = 0; column < frame.surface.cols; column += 1) {
        cells.push(codec.canonicalCellFromXterm(line.getCell(column)));
      }
      rows.push(cells);
      if (budget && budget.shouldYield()) {
        await budget.yield();
        // Atomicity guard: the synchronous walk this replaced could never observe a
        // mid-walk terminal mutation; with yield points, a newer frame (or local echo)
        // can write between batches, mixing old and new rows. A digest computed over
        // that mix is a FALSE mismatch → _contentNack → repair churn (the exact
        // false-positive ladder class the paint-liveness incident pinned). When
        // the caller-provided staleness probe fires, abandon extraction as
        // inconclusive — verification simply didn't happen this time; the next frame
        // verifies normally.
        if (typeof mutated === 'function' && mutated()) return { mutated: true, rows: null };
      }
    }
    const coreService = term?._core?.coreService || term?._core?._coreService;
    return {
      rows,
      cursor: {
        row: Number(term.buffer.active.cursorY || 0) + 1,
        col: Number(term.buffer.active.cursorX || 0) + 1,
        visible: coreService?.isCursorHidden !== true,
      },
    };
  }

  async function verifyFrameContent(term, frame, options) {
    const codec = options && (options.codec || options.cellCodec)
      || (typeof window !== 'undefined' ? window.StateSyncCellCodec : null);
    if (!codec || typeof codec.digestCanonicalRows !== 'function') {
      return { ok: false, reason: 'codec_unavailable', row: 0 };
    }
    const budget = _verifyFrameBudget(options);
    const extracted = await _canonicalRowsFromTerminal(term, frame, codec, budget,
      options && typeof options.mutated === 'function' ? options.mutated : null);
    if (extracted.mutated) return { ok: true, inconclusive: true, reason: 'mutated-mid-verify' };
    if (extracted.error) return { ok: false, reason: extracted.error, row: extracted.row || 0 };
    const actual = await codec.digestCanonicalRows(extracted.rows);
    if (typeof options?.mutated === 'function' && options.mutated()) {
      return { ok: true, inconclusive: true, reason: 'mutated-mid-verify' };
    }
    for (let index = 0; index < frame.changedRows.length; index += 1) {
      const expected = String(frame.rowDigests.values[index] || '');
      const observed = String(actual[index] || '');
      if (expected !== observed) {
        return {
          ok: false,
          reason: 'content_mismatch',
          row: frame.changedRows[index],
          expectedDigestPrefix: expected.slice(0, 12),
          actualDigestPrefix: observed.slice(0, 12),
        };
      }
    }
    const cursor = frame.cursor;
    if (cursor && cursor.row > 0 && cursor.col > 0) {
      if (extracted.cursor.row !== Number(cursor.row) || extracted.cursor.col !== Number(cursor.col)
          || extracted.cursor.visible !== (cursor.visible !== false)) {
        return { ok: false, reason: 'cursor_mismatch', row: Number(cursor.row) || 0 };
      }
    }
    return { ok: true, gridRevision: Number(frame.gridRevision || 0), surfaceEpoch: frame.surface.epoch };
  }
  // ── Whole-surface convergence ─────────────────────────────────────────────────────────────────
  // ────────────────────────────────────────────────────────────────────────────────────────────
  // The box stamps every frame-v2 with `surfaceDigest`: sha256 hex over the mirror's FULL ordered
  // row-digest list, joined with '\n' (`surfaceDigestOf` in lib/state-sync/frame-protocol.js). The
  // per-changed-row content verify above cannot see a row no delta touched; this one digests the
  // client's OWN rows 1..surface.rows the same way, so a drifted row shows up as a mismatching
  // whole-surface digest. Comparison only: no local xterm write, no reset, no resize. The
  // caller (`_scheduleSurfaceConverge`) owns quiescence, backoff and recovery.
  const SURFACE_MISMATCH_TEXT_MAX = 120;
  const SURFACE_MISMATCH_ROWS_MAX = 3;

  function _surfaceRowNumbers(rows) {
    const numbers = [];
    for (let row = 1; row <= rows; row += 1) numbers.push(row);
    return numbers;
  }

  // `crypto.subtle` exists in every browser and in Node >= 20 (globalThis.crypto); there is no
  // fallback path because a runtime WITHOUT it cannot verify the tail of the wire contract anyway
  // -- the caller treats the rejection as "no verification this time", never as a mismatch.
  function _sha256HexOfText(text) {
    const webCrypto = typeof globalThis !== 'undefined' ? globalThis.crypto : null;
    if (!webCrypto || !webCrypto.subtle || typeof webCrypto.subtle.digest !== 'function') {
      return Promise.reject(new Error('SHA-256 is unavailable in this runtime'));
    }
    const bytes = new TextEncoder().encode(String(text));
    return webCrypto.subtle.digest('SHA-256', bytes).then((buffer) => (
      Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, '0')).join('')
    ));
  }

  function _surfaceRowText(term, frame, row) {
    const buffer = term && term.buffer ? term.buffer.active : null;
    if (!buffer || typeof buffer.getLine !== 'function') return '';
    const baseY = Math.max(0, Number(buffer.baseY || 0));
    const absolute = baseY + Number(frame.surface.top || 1) + Number(row) - 2;
    const line = buffer.getLine(absolute);
    if (!line || typeof line.translateToString !== 'function') return '';
    return String(line.translateToString(true) || '').slice(0, SURFACE_MISMATCH_TEXT_MAX);
  }

  // The client holds no server per-row digests, so "the rows it cannot attribute" collapses
  // to the cursor row plus the first and last non-empty rows -- at most 3 entries, each capped at
  // 120 characters. Observation only: nothing computed here feeds the compare or the request.
  function surfaceMismatchRowsText(term, frame) {
    const rows = Number((frame && frame.surface && frame.surface.rows) || 0);
    if (!(rows > 0)) return [];
    const buffer = term && term.buffer ? term.buffer.active : null;
    const cursorY = buffer ? Number(buffer.cursorY || 0) : 0;
    const baseY = buffer ? Math.max(0, Number(buffer.baseY || 0)) : 0;
    const cursorRow = Math.min(rows, Math.max(1, cursorY - baseY + 1));
    let first = 0;
    let last = 0;
    for (let row = 1; row <= rows; row += 1) {
      if (_surfaceRowText(term, frame, row).trim() === '') continue;
      if (!first) first = row;
      last = row;
    }
    const picked = [];
    for (const row of [cursorRow, first, last]) {
      if (!row || picked.some((entry) => entry.row === row)) continue;
      picked.push({ row, text: _surfaceRowText(term, frame, row) });
      if (picked.length >= SURFACE_MISMATCH_ROWS_MAX) break;
    }
    return picked;
  }

  // -> { ok: true } | { ok: true, inconclusive: true, reason } |
  //    { ok: false, reason: 'surface_mismatch', rowDigestPrefixes, expected, actual, rowsText }
  // The row walk reuses _canonicalRowsFromTerminal over ALL rows (a synthetic changedRows covering
  // the whole surface), so the client's row digests are byte-identical in construction to the
  // frame's own, and `mutated` keeps the mid-walk atomicity guard the per-row verify already has.
  async function verifySurfaceDigest(term, frame, options) {
    const codec = (options && (options.codec || options.cellCodec))
      || (typeof window !== 'undefined' ? window.StateSyncCellCodec : null);
    if (!codec || typeof codec.digestCanonicalRows !== 'function') {
      return { ok: true, inconclusive: true, reason: 'codec_unavailable' };
    }
    const surface = frame && frame.surface;
    const expected = String((frame && frame.surfaceDigest) || '');
    const rows = Number((surface && surface.rows) || 0);
    if (!(rows > 0) || !/^[0-9a-f]{64}$/.test(expected)) {
      return { ok: true, inconclusive: true, reason: 'no_surface_digest' };
    }
    const budget = _verifyFrameBudget(options);
    const extracted = await _canonicalRowsFromTerminal(term, { ...frame, changedRows: _surfaceRowNumbers(rows) }, codec, budget,
      options && typeof options.mutated === 'function' ? options.mutated : null);
    if (extracted.mutated) return { ok: true, inconclusive: true, reason: 'mutated-mid-verify' };
    if (extracted.error) return { ok: true, inconclusive: true, reason: extracted.error };
    const digests = (await codec.digestCanonicalRows(extracted.rows)).map((digest) => String(digest || ''));
    if (typeof options?.mutated === 'function' && options.mutated()) {
      return { ok: true, inconclusive: true, reason: 'mutated-mid-verify' };
    }
    const actual = await _sha256HexOfText(digests.join('\n'));
    if (actual === expected) return { ok: true };
    return {
      ok: false,
      reason: 'surface_mismatch',
      rowDigestPrefixes: digests.map((digest) => digest.slice(0, 12)),
      expected,
      actual,
      rowsText: surfaceMismatchRowsText(term, frame),
    };
  }

  // ── Frame-apply rollup ──────────────────────────────────────────────────────
  // Frame-apply rollup: browser-leg instrumentation ONLY -- it changes no delivery behaviour. One
  // `frame-apply-rollup` client-diag beacon per window, and only when some counter moved (an idle
  // window stays silent). It carries frames applied and ms spent for the VISIBLE pane vs hidden
  // sessions, long-task count/ms, and the live terminal count -- the data needs to correlate
  // hidden-session apply cost against the frame-sent -> socket-received leg.
  //
  // It lives in THIS part, not 02-note-episode (which owns applyFrame), because 02's top-level IIFE
  // was already exactly at its function-size ceiling; 02 calls `P.verifyFrame._noteFrameApplyRollup`
  // from `_writeAndComplete`'s rendered edge and this part exports it below. index.html evaluates
  // parts/01 before parts/02, and 02's call is guarded, so the call always resolves.
  const FRAME_APPLY_ROLLUP_WINDOW_MS = 60000;

  // default-ON rule: off ONLY for an explicit string '0', never a truthiness test. `win` is
  // injectable so a unit test can drive the flag without a DOM.
  function frameApplyRollupEnabled(win) {
    if (!win) return false;
    const flags = win.__CTM_FLAGS;
    return !(flags && String(flags.CTM_CLIENT_FRAME_ROLLUP) === '0');
  }

  // "visible = the session is the active/visible pane". The state-sync client's own visibility rule
  // is `document.visibilityState !== 'hidden'` (02-note-episode.js's _surfaceConvergeVisible), so a
  // hidden document can never be visible; on top of it the session must be the active tab or a pane
  // in the split tree, i.e. the codebase's predicate
  // `state.activeTab === id || isSessionVisibleInSplit(id)` (public/js/core/session-selectors.js:367;
  // the same pair terminal/runtime-06.js's _terminalPaintNudgeVisible uses). Every read is guarded so
  // this part stays node-requirable with no DOM.
  function frameApplySessionVisible(sessionId, win) {
    const doc = (typeof document !== 'undefined' && document) || (win && win.document) || null;
    if (doc && doc.visibilityState === 'hidden') return false;
    const st = (typeof state !== 'undefined' && state) || (win && win._ctmState) || null;
    if (!st) return false;
    const id = String(sessionId || '');
    if (id && String(st.activeTab || '') === id) return true;
    const inSplit = typeof isSessionVisibleInSplit === 'function' ? isSessionVisibleInSplit
      : (win && typeof win.isSessionVisibleInSplit === 'function' ? win.isSessionVisibleInSplit : null);
    if (!inSplit) return false;
    try { return inSplit(id) === true; }
    catch { /* expected: a visibility probe must never break the apply path */ return false; }
  }

  // The rollup itself, as a factory so a unit test can inject the window, the send seam, the
  // timer and the PerformanceObserver. The page installs the singleton on
  // window.__ctmFrameApplyRollup from the apply success path (_noteFrameApplyRollup below).
  function createFrameApplyRollup(options) {
    const o = options || {};
    const win = o.window || (typeof window !== 'undefined' ? window : null);
    const windowMs = Math.max(1, Number(o.windowMs) || FRAME_APPLY_ROLLUP_WINDOW_MS);
    const setIntervalFn = o.setIntervalFn || (typeof setInterval === 'function' ? setInterval : null);
    const clearIntervalFn = o.clearIntervalFn || (typeof clearInterval === 'function' ? clearInterval : null);
    const sendFn = typeof o.send === 'function' ? o.send
      : (win && typeof win.send === 'function' ? (msg) => win.send(msg) : null);
    let visibleFrames = 0, visibleApplyMs = 0, hiddenFrames = 0, hiddenApplyMs = 0;
    let longTasks = 0, longTaskMs = 0;
    const hiddenSessions = new Set();
    let timer = null;
    let observer = null;

    function noteApplied(sessionId, ms, visible) {
      const cost = Math.max(0, Number(ms) || 0);
      if (visible === true) { visibleFrames += 1; visibleApplyMs += cost; return; }
      hiddenFrames += 1; hiddenApplyMs += cost; hiddenSessions.add(String(sessionId || ''));
    }

    function noteLongTask(durationMs) {
      longTasks += 1;
      longTaskMs += Math.max(0, Number(durationMs) || 0);
    }

    function counters() {
      return {
        visibleFrames, visibleApplyMs, hiddenFrames, hiddenApplyMs,
        hiddenSessions: hiddenSessions.size, longTasks, longTaskMs,
      };
    }

    function liveTerminals() {
      try {
        const probe = win && win.__ctmClientMemoryProbe;
        if (typeof probe !== 'function') return 0;
        const sample = probe();
        return Math.max(0, Math.round(Number(sample && sample.liveTerminals) || 0));
      } catch { /* expected: diagnostic beacon is best-effort */ return 0; }
    }

    // One beacon per window, and NONE when every counter is still zero. Counters reset only on a
    // sent beacon, so the window boundary is honest.
    function flush() {
      if (!visibleFrames && !hiddenFrames && !longTasks) return null;
      const details = {
        visibleFrames,
        visibleApplyMs: Math.round(visibleApplyMs),
        hiddenFrames,
        hiddenApplyMs: Math.round(hiddenApplyMs),
        hiddenSessions: hiddenSessions.size,
        longTasks,
        longTaskMs: Math.round(longTaskMs),
        liveTerminals: liveTerminals(),
        windowMs,
      };
      visibleFrames = 0; visibleApplyMs = 0; hiddenFrames = 0; hiddenApplyMs = 0;
      longTasks = 0; longTaskMs = 0; hiddenSessions.clear();
      try {
        if (sendFn) sendFn({
          type: 'client-diag',
          id: String((win && win._ctmState && win._ctmState.activeTab) || ''),
          event: 'frame-apply-rollup',
          details,
        });
      } catch { /* expected: diagnostic beacon is best-effort */ }
      return details;
    }

    function start() {
      if (timer !== null) return;
      if (typeof setIntervalFn === 'function') {
        timer = setIntervalFn(() => { flush(); }, windowMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
      }
      const PO = o.PerformanceObserver || (typeof PerformanceObserver !== 'undefined' ? PerformanceObserver : null);
      if (PO) {
        try {
          observer = new PO((list) => {
            const entries = list && typeof list.getEntries === 'function' ? list.getEntries() : (list || []);
            for (const entry of entries) noteLongTask(entry && entry.duration);
          });
          observer.observe({ type: 'longtask', buffered: false });
        } catch { /* expected: a long-task observer is best-effort */ observer = null; }
      }
    }

    function stop() {
      if (timer !== null && typeof clearIntervalFn === 'function') clearIntervalFn(timer);
      timer = null;
      try { if (observer && typeof observer.disconnect === 'function') observer.disconnect(); }
      catch { /* expected: a long-task observer teardown is best-effort */ }
      observer = null;
    }

    return { noteApplied, noteLongTask, flush, counters, start, stop };
  }

  let _frameApplyRollupSingleton = null;
  function _frameApplyRollupFor(win) {
    if (!win || !frameApplyRollupEnabled(win)) return null;
    const existing = win.__ctmFrameApplyRollup;
    if (existing && typeof existing.noteApplied === 'function') return existing;
    if (!_frameApplyRollupSingleton) {
      _frameApplyRollupSingleton = createFrameApplyRollup({ window: win });
      _frameApplyRollupSingleton.start();
      try { win.__ctmFrameApplyRollup = _frameApplyRollupSingleton; }
      catch { /* expected: diagnostic beacon is best-effort */ }
    }
    return _frameApplyRollupSingleton;
  }

  // Report one applied frame. Best-effort -- a broken beacon must never affect the
  // apply path, so every step is guarded and swallowed. Called from 02-note-episode's
  // _writeAndComplete success edge.
  //
  // This rendered edge is also the production caller of the local-echo key-to-paint
  // sample). Only a frame carrying at least
  // one interaction id is the echo of a keystroke -- a frame with no interactionIds is unrelated
  // output and must NOT produce a sample. The instant is xterm's write callback ("rendered"), one
  // frame earlier than runtime-16.js's double-rAF paint proof (`_notePaintedReceipt`); the
  // typeof guard keeps this part loadable wherever the runtime-07 glue is absent, and the
  // surrounding catch already covers a throwing glue.
  function _noteFrameApplyRollup(session, frame, ms) {
    const win = typeof window !== 'undefined' ? window : null;
    if (!win) return;
    try {
      const rollup = _frameApplyRollupFor(win);
      if (!rollup) return;
      const sessionId = String((frame && frame.id) || (session && session._id) || '');
      rollup.noteApplied(sessionId, ms, frameApplySessionVisible(sessionId, win));
    } catch { /* expected: diagnostic beacon is best-effort */ }
  }

C.parts.verifyFrame = { stateSyncFrameAction, commitBaseline, _recordBaselineResetDiagnostic, _isContentFrame, frameContentState, resetFrameApplyState, _positiveInteger, _normalizePainted, validateFrameEnvelope, authoritativeFramePayload, _mainThreadBudgetHelpers, _verifyFrameBudget, _canonicalRowsFromTerminal, verifyFrameContent, verifySurfaceDigest, surfaceMismatchRowsText, FRAME_APPLY_ROLLUP_WINDOW_MS, frameApplyRollupEnabled, frameApplySessionVisible, createFrameApplyRollup, _noteFrameApplyRollup };
})(globalThis.__StateSyncClientCore);
