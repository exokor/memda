'use strict';

// Split out of
// terminal-history-viewport.js because that file sits at its 1500-line ceiling; these
// helpers operate on a Controller instance (public/js/terminal-history-viewport.js) --
// there is no independent state here, just logic that would not otherwise fit.
//
//  * trackLiveTrim -- subscribes ONCE per terminal to xterm's own circular-buffer trim
//    counter so the client identity anchor (session._archiveRow0) advances as
//    the live mirror trims rows, instead of drifting stale and opening a HOLE at the seam.
//  * clampedArchiveLastRow / archiveSeamPageIndex / isArchiveSeamReady / prefetchNewestPage
//    -- the SAME seam-clamp formula `_enterInner` applies (min(bounds.lastRow,
//    archiveRow0 - 1) reused by the no-wait prefetch and the refuse-until-ready
//    crossing gate, so all three call sites can never disagree about which row
//    is actually the seam.
//  * locateSeamByContent / invalidateSeamExact. The
//    lead measured, on the real PTY path, that `s._archiveRow0` (seed + xterm trim counting)
//    is only a SEARCH ESTIMATE: lib/state-sync/frame-emitter.js elides scrolled-out rows past
//    `scrollOutMax` into a single "N rows elided" marker row, and a trimmed marker advances
//    the counted identity by 1 instead of by N -- trim counting can never be exact under
//    elision, which is normal under any fast output. The rule is "seam by identity,
//    never depth subtraction", so the true seam row is now LOCATED by matching buffer
//    content against archive row content (locateSeamByContent), and the estimate is used only
//    to center that search. The result is cached as `controller._seamExactRow0` (Controller
//    state, never a session field) and invalidated (invalidateSeamExact) everywhere the
//    estimate itself changes -- a live trim, a destructive-write wipe, or a fresh seed --
//    since a stale exact value would point the seam-clamp math at the WRONG identity.
(function initHistoryIdentity(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.TerminalHistoryIdentity = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildHistoryIdentity() {
  function terminalHistoryViewport() {
    return (typeof globalThis !== 'undefined' && globalThis.TerminalHistoryViewport)
      || (typeof require === 'function' ? require('../terminal-history-viewport') : null);
  }

  // Strips ANSI so an archive row's raw text turns into the same plain text
  // xterm's own translateToString(true) already returns for a live buffer line, so the two
  // can be compared for an exact content match. Inlined this after the shared module it used
  // to reuse moved to lib/terminal-final-text.js with the deleted client panel; that lib
  // module has since been deleted entirely (nothing replaces the server pipeline it fed).
  function _stripAnsiCodes(text) {
    return String(text || '')
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
  }

  // StateSyncClient.SCROLL_ELISION_MARKER (shared, not duplicated) is the exact
  // marker substring the cell-diff/frame-emitter writes into the live buffer in place of
  // elided rows -- reused here, never re-typed, to recognize and parse a marker line.
  function stateSyncClient() {
    return (typeof globalThis !== 'undefined' && globalThis.StateSyncClient)
      || (typeof require === 'function' ? require('../state-sync-client') : null);
  }

  function stateSyncCellCodec() {
    return (typeof globalThis !== 'undefined' && globalThis.StateSyncCellCodec)
      || (typeof require === 'function' ? require('../state-sync-cell-codec') : null);
  }

  function validRow(v) { return v != null && v !== '' && Number.isFinite(Number(v)); }

  // The refusal reason literals live in ONE frozen place
  // (terminal-history-viewport.js's CORE.REFUSAL_REASONS). Resolved at CALL time, like every
  // other cross-module reference in this file, and falling back to the literals only if that
  // module is somehow absent -- this file must never be the second place they are spelled.
  // These two literals are PINNED to the canonical frozen set by
  // tests/history-identity-locate.test.js ("the refusal-reason fallback matches the canonical
  // frozen vocabulary"), so renaming a reason in the viewport module fails loudly here.
  const REFUSAL_REASON_FALLBACK = Object.freeze({
    ARCHIVE_SEAM_UNLOCATED: 'archive-seam-unlocated',
    ARCHIVE_IDENTITY_UNKNOWN: 'archive-identity-unknown',
  });
  function refusalReasons() {
    const tv = terminalHistoryViewport();
    return (tv && tv.REFUSAL_REASONS) || REFUSAL_REASON_FALLBACK;
  }

  function _escapeRegExp(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  /** The elision-marker regex, built from the shared marker string -- or null when the
   * StateSyncClient module is unavailable (never guesses a marker pattern of its own). */
  function _elisionMarkerRegex() {
    const ssc = stateSyncClient();
    const marker = ssc && ssc.SCROLL_ELISION_MARKER;
    return marker ? new RegExp('(\\d+)\\s+' + _escapeRegExp(marker)) : null;
  }

  /** How many archive rows a buffer line represents if it is an elision marker, else null. */
  function _elisionMarkerCount(text) {
    const re = _elisionMarkerRegex();
    if (!re) return null;
    const m = re.exec(String(text == null ? '' : text));
    return m ? Number(m[1]) : null;
  }

  function _stripAnsi(text) {
    return _stripAnsiCodes(text == null ? '' : text);
  }

  function _trimTrailingWs(s) { return String(s == null ? '' : s).replace(/\s+$/, ''); }

  function _validProofDigest(value) { return /^[0-9a-f]{64}$/.test(String(value || '')); }

  async function _sha256Text(value) {
    const text = String(value == null ? '' : value);
    if (typeof require === 'function') {
      try { return require('node:crypto').createHash('sha256').update(text).digest('hex'); } catch { /* expected: browser has no CommonJS crypto */ }
    }
    const subtle = typeof globalThis !== 'undefined' && globalThis.crypto?.subtle;
    if (!subtle || typeof TextEncoder !== 'function') return null;
    const bytes = new TextEncoder().encode(text);
    const digest = new Uint8Array(await subtle.digest('SHA-256', bytes));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  // Accept a server row ID only after three live canonical-row digests and the persisted
  // archive overlap both prove it. Async hashing rechecks every mutable identity input.
  async function verifySeamProof(controller, proof, rows) {
    try {
      if (!proof || typeof proof.row0 !== 'number' || !Number.isSafeInteger(proof.row0) || proof.row0 < 0
          || proof.algorithm !== 'sha256-cell-v1' || !Array.isArray(proof.digests) || proof.digests.length !== 3
          || !proof.digests.every(_validProofDigest) || !_validProofDigest(proof.archiveAnsiDigest)) return null;
      const live = controller?.getLive?.();
      const term = live?.term;
      const normal = term?.buffer?.normal;
      const session = live?.session;
      const cols = proof.cols;
      if (!term || term.buffer?.active?.type !== 'normal' || !normal || Number(normal.baseY) < 3
          || typeof cols !== 'number' || !Number.isSafeInteger(cols) || cols < 1 || cols > 1000 || Number(term.cols) !== cols
          || !Number.isSafeInteger(proof.rows) || proof.rows < 1 || Number(term.rows) !== proof.rows
          || !Number.isSafeInteger(proof.normalBufferLength) || proof.normalBufferLength !== Number(term.rows) + Number(normal.baseY)) return null;
      const bounds = controller?.bounds;
      if (!Number.isFinite(Number(bounds?.firstRow)) || !Number.isFinite(Number(bounds?.lastRow))
          || Number(proof.row0) < Number(bounds.firstRow) || Number(proof.row0) > Number(bounds.lastRow)) return null;
      const codec = stateSyncCellCodec();
      if (!codec || codec.ROW_DIGEST_ALGORITHM !== proof.algorithm || typeof codec.digestCanonicalRows !== 'function') return null;
      const generation = controller._generation;
      const estimate = session?._archiveRow0;
      const baseY = Number(normal.baseY);
      const cells = [];
      for (let row = 0; row < 3; row += 1) {
        const line = normal.getLine(row);
        if (!line || typeof line.getCell !== 'function') return null;
        const rowCells = [];
        for (let column = 0; column < cols; column += 1) rowCells.push(codec.canonicalCellFromXterm(line.getCell(column)));
        cells.push(rowCells);
      }
      const encodedRows = cells.map((row) => codec.encodeCanonicalRow(row));
      const stableLiveRows = () => {
        const current = controller?.getLive?.();
        if (controller._generation !== generation || current?.term !== term || current?.session !== session
            || term.buffer?.normal !== normal || term.buffer?.active?.type !== 'normal'
            || Number(normal.baseY) !== baseY || Number(term.cols) !== cols || Number(term.rows) !== proof.rows
            || current.session?._archiveRow0 !== estimate) return false;
        for (let row = 0; row < 3; row += 1) {
          const line = normal.getLine(row);
          if (!line || typeof line.getCell !== 'function') return false;
          const cellsNow = [];
          for (let column = 0; column < cols; column += 1) cellsNow.push(codec.canonicalCellFromXterm(line.getCell(column)));
          const encodedNow = codec.encodeCanonicalRow(cellsNow);
          if (encodedNow.length !== encodedRows[row].length || encodedNow.some((byte, index) => byte !== encodedRows[row][index])) return false;
        }
        return true;
      };
      const digests = await codec.digestCanonicalRows(cells);
      if (!stableLiveRows()) return null;
      if (digests.some((digest, index) => digest !== proof.digests[index])) return null;
      const archive = rows instanceof Map ? rows : new Map(Array.isArray(rows) ? rows.map((row) => [Number(row?.r), row]) : []);
      const row = archive.get(Number(proof.row0));
      if (!row || Number(row.c) !== cols) return null;
      const archiveDigest = await _sha256Text(row.a);
      if (!stableLiveRows() || archiveDigest !== proof.archiveAnsiDigest) return null;
      return { exactRow0: Number(proof.row0), matchedAt: Number(proof.row0),
        offsetFromEstimate: Number.isFinite(estimate) ? Number(proof.row0) - estimate : null, proofAnchored: true };
    } catch {
      /* expected: a torn-down terminal or unavailable browser crypto cannot prove identity */
      return null;
    }
  }

  /**
   * Read the live buffer's first `k` NON-marker lines (skipping any leading elision-marker
   * rows, summing the archive-row count each one stands for) as plain text, the same shape
   * `locateSeamByContent` needs to anchor a content match. Returns null when the buffer is
   * unusable (torn down, no rows at all) rather than an empty/misleading context.
   * @param {object} term the LIVE xterm Terminal.
   * @param {number} k how many non-marker context lines to read (locateSeamByContent uses 3).
   */
  function _readBufferContext(term, k) {
    try {
      const buf = term && term.buffer && term.buffer.normal;
      if (!buf || typeof buf.getLine !== 'function') return null;
      let leadingMarkerRows = 0;
      let i = 0;
      const maxScan = Math.max(1, Math.floor(Number(k) || 1)) + 8; // bounded: never spin forever
      while (i < maxScan) {
        const line = buf.getLine(i);
        if (!line) return null;
        const count = _elisionMarkerCount(_stripAnsi(line.translateToString(true)));
        if (count === null) break;
        leadingMarkerRows += count;
        i += 1;
      }
      const lines = [];
      for (let j = 0; j < Math.max(1, Math.floor(Number(k) || 1)); j += 1) {
        const line = buf.getLine(i + j);
        if (!line) break;
        lines.push(_trimTrailingWs(_stripAnsi(line.translateToString(true))));
      }
      if (lines.length === 0) return null;
      return { leadingMarkerRows, lines };
    } catch {
      return null; // expected: a torn-down/mocked terminal has no stable buffer yet
    }
  }

  /** Normalize the `rows` argument (a Map<absRow, {r,a}> or an array of {r,a}) into a lookup
   * function `(absRow) => plainText|null` plus the sorted candidate anchor rows. */
  function _archiveTextLookup(rows) {
    const byRow = rows instanceof Map ? rows
      : (Array.isArray(rows) ? new Map(rows.map((row) => [Number(row && row.r), row])) : new Map());
    const candidates = Array.from(byRow.keys()).filter((r) => Number.isFinite(r)).sort((a, b) => a - b);
    const textAt = (r) => {
      const row = byRow.get(r);
      if (!row) return null;
      return _trimTrailingWs(_stripAnsi(row.a == null ? '' : String(row.a)));
    };
    return { candidates, textAt };
  }

  /**
   * Locate the seam by CONTENT IDENTITY, not by the seed+trims estimate
   * (which elision makes only ever too LOW -- see the module header). Compares the live
   * buffer's first non-marker lines against every fetched archive row's text (ascending),
   * requiring a 3-line match so a single repeated blank line cannot false-positive.
   * @param {object} controller a Controller instance (`getLive()` -> {term, session}).
   * @param {Map<number,object>|Array<object>} rows archive rows already fetched (the page(s)
   *   around the seed+trims estimate), each `{r, a}`.
   * @returns {{exactRow0:number, matchedAt:number, offsetFromEstimate:number|null}|null}
   *   null when the buffer has no readable context, or no UNIQUE 3-line match exists.
   */
  function locateSeamByContent(controller, rows) {
    try {
      const live = controller && controller.getLive && controller.getLive();
      const term = live && live.term;
      if (!term) return null;
      const ctx = _readBufferContext(term, 3);
      if (!ctx) return null;
      const { candidates, textAt } = _archiveTextLookup(rows);
      let matchedAt = null;
      for (const r of candidates) {
        let ok = true;
        for (let j = 0; j < ctx.lines.length; j += 1) {
          const t = textAt(r + j);
          if (t === null || t !== ctx.lines[j]) { ok = false; break; }
        }
        if (!ok) continue;
        if (matchedAt !== null) return null; // ambiguous: two distinct matches -- refuse, never guess
        matchedAt = r;
      }
      const session = live && live.session;
      const estimate = session && Number.isFinite(session._archiveRow0) ? session._archiveRow0 : null;
      if (matchedAt === null) return _locateAtArchiveTail(controller, ctx, textAt, estimate);
      const exactRow0 = matchedAt - ctx.leadingMarkerRows;
      return { exactRow0, matchedAt, offsetFromEstimate: estimate === null ? null : exactRow0 - estimate };
    } catch {
      return null; // expected: a torn-down controller/terminal mid-transition
    }
  }

  /**
   * A reload regression: a COLD seed's row 0 is the mirror's
   * own row 0, so the archive overlaps the buffer by at most the ONE row it captured at the
   * last trim boundary -- the 3-line scan above can never match, and the crossing was refused
   * forever ("archive-seam-unlocated") even though the worker's anchor was exact. Anchor at the
   * archive TAIL instead, still by evidence: `overlap = lastRow - estimate + 1` rows of the
   * archive are copies of buffer rows 0.. -- every one of them must match (content proof); an
   * archive that ends exactly at `estimate - 1` (no overlap) is adjacent by construction; an
   * archive that ends earlier is a HOLE and is refused. Only reachable when the 3-line window
   * did not fit, i.e. overlap < 3 -- a larger overlap is the scan's job and its failure stays
   * a refusal.
   */
  function _locateAtArchiveTail(controller, ctx, textAt, estimate) {
    if (estimate === null) return null;
    const rawLastRow = controller && controller.bounds && controller.bounds.lastRow;
    if (!validRow(rawLastRow)) return null;
    const lastRow = Number(rawLastRow);
    const overlap = lastRow - estimate + 1;
    if (overlap < 0 || overlap >= ctx.lines.length) return null; // a hole, or the scan's own window
    const first = estimate + ctx.leadingMarkerRows;
    for (let j = 0; j < overlap - ctx.leadingMarkerRows && j < ctx.lines.length; j += 1) {
      const t = textAt(first + j);
      if (t === null || t !== ctx.lines[j]) return null;
    }
    return { exactRow0: estimate, matchedAt: overlap > 0 ? first : null, offsetFromEstimate: 0, tailAnchored: true };
  }

  /** Clear a session's cached exact seam: call whenever `_archiveRow0` itself
   * changes (a live trim, a destructive-write wipe, or a fresh seed) -- the exact value was
   * located against the OLD estimate/buffer and has no meaning once either moves. Best-effort:
   * a controller may not exist yet for this session (no history overlay ever opened). */
  function invalidateSeamExact(sessionId) {
    try {
      const tv = terminalHistoryViewport();
      const c = tv && typeof tv.get === 'function' ? tv.get(sessionId) : null;
      if (c) { c._seamExactRow0 = null; c._seamLocated = null; c._seamUncoveredReason = null; }
      return !!c;
    } catch {
      return false; // expected: no controller mounted for this session yet
    }
  }

  /**
   * Subscribe to xterm's core buffer-trim event exposed by the vendored xterm 6 build
   * (`term._core.buffers.normal.lines.onTrim`). Returns a disposable (`{dispose()}`), or
   * null when the event is unavailable (older/mocked terminal -- caller simply has no
   * live-tracking, not a crash).
   * @param {object} term the LIVE xterm Terminal (never the history window terminal)
   * @param {() => (object|null|undefined)} getSession resolves to the current session
   *   record each time a trim fires, since the record the terminal was attached under can
   *   be replaced across the terminal's own lifetime.
   */
  function trackLiveTrim(term, getSession, controller) {
    try {
      const lines = term && term._core && term._core.buffers
        && term._core.buffers.normal && term._core.buffers.normal.lines;
      if (!lines || typeof lines.onTrim !== 'function') return null;
      return lines.onTrim(function (count) {
        const n = Number(count);
        if (!Number.isFinite(n) || n <= 0) return;
        const s = getSession && getSession();
        if (s && Number.isFinite(s._archiveRow0)) {
          s._archiveRow0 += n;
          // The estimate just moved -- any cached exact seam was located
          // against the OLD estimate/buffer and no longer means anything.
          if (controller) { controller._seamExactRow0 = null; controller._seamLocated = null; controller._seamUncoveredReason = null; }
        }
      });
    } catch {
      return null; // expected: a disposed/mocked terminal's _core may not expose buffers
    }
  }

  /**
   * `term.reset()` (RIS `\x1bc`, and
   * the full-reset restore preamble) replaces xterm's `Buffer`/`CircularList` object
   * wholesale (`BufferSet.reset()` -> `new Buffer(...)`; `Buffer.clear()` -> `new
   * CircularList(...)`), which silently kills the `trackLiveTrim` subscription attached to
   * the OLD list -- every later trim then goes uncounted and the identity drifts stale,
   * opening a hole at the seam. Self-healing: compares the terminal's CURRENT
   * `_core.buffers.normal.lines` against the one last subscribed (tracked on the
   * controller as `_trimLines`) and only re-subscribes -- disposing the dead old
   * subscription first -- when they differ. Idempotent and cheap by design: every call
   * site below calls this unconditionally rather than trying to know in advance whether a
   * reset happened.
   * @param {object} controller a `TerminalHistoryViewport` `Controller` instance (has
   *   `getLive()`, and gains `_trimDispose`/`_trimLines` here).
   */
  function ensureLiveTrim(controller) {
    try {
      const live = controller && controller.getLive && controller.getLive();
      const term = live && live.term;
      const lines = term && term._core && term._core.buffers
        && term._core.buffers.normal && term._core.buffers.normal.lines;
      if (!lines) return false;
      if (controller._trimLines === lines) return false; // still the subscribed list
      if (controller._trimDispose && typeof controller._trimDispose.dispose === 'function') {
        controller._trimDispose.dispose();
      }
      controller._trimDispose = trackLiveTrim(term, function () {
        const l = controller.getLive && controller.getLive();
        return l && l.session;
      }, controller);
      controller._trimLines = lines;
      return true;
    } catch {
      return false; // expected: mid-teardown controller/terminal has no stable _core yet
    }
  }

  /**
   * The row immediately above the live buffer's identity anchor, clamped to the archive's
   * own raw bounds -- the archive keeps growing after the mirror stops, so its raw lastRow
   * can be a whole buffer-depth (multiple pages) newer than the true seam. Returns null
   * when either input is unusable; the caller must then refuse/skip the archive route
   * rather than guess.
   */
  function clampedArchiveLastRow(rawLastRow, archiveRow0) {
    if (!validRow(rawLastRow) || !validRow(archiveRow0)) return null;
    return Math.min(Number(rawLastRow), Number(archiveRow0) - 1);
  }

  /**
   * Decide the archive-side seam bound
   * `_enterInner` feeds to `computeSeam`, refusing rather than guessing when the identity is
   * unknown. Keyed off the LOCATED `controller._seamExactRow0` -- never the raw
   * seed+trims estimate (`session._archiveRow0`), which elision can only ever make too low
   * (module header). Returns `{ refuse: true }` when the archive route must not mount (no
   * exact seam located yet, and `allowUnknown` was not passed), or `{ archiveLastRow }`
   * otherwise: seam-clamped (`min(rawLastRow, exactRow0 - 1)`) when it IS known, else the raw
   * bound -- only reachable via `allowUnknown`, switchToRecording()'s sole, explicit exception
   * (v2 was active there, so the seam was never tracked to begin with; the user asked for it).
   */
  function resolveArchiveSeamBound(controller, bounds, allowUnknown) {
    const exactRow0 = controller && Number.isFinite(controller._seamExactRow0) ? controller._seamExactRow0 : null;
    const rawLastRow = bounds && bounds.lastRow;
    if (exactRow0 === null) {
      if (!allowUnknown) return { refuse: true };
      return { archiveLastRow: rawLastRow };
    }
    return { archiveLastRow: clampedArchiveLastRow(rawLastRow, exactRow0) ?? rawLastRow };
  }

  /** Which page (pageRows-sized, anchored at firstRow) holds the true seam row, or null. */
  function archiveSeamPageIndex({ firstRow, rawLastRow, archiveRow0, pageRows }) {
    if (!validRow(firstRow)) return null;
    const lastRow = clampedArchiveLastRow(rawLastRow, archiveRow0);
    if (lastRow === null) return null;
    const p = Math.max(1, Math.floor(Number(pageRows) || 1));
    return Math.floor((lastRow - Math.floor(Number(firstRow))) / p);
  }

  /** True only when the controller can paint the archive seam SYNCHRONOUSLY from its own
   * page cache -- i.e. the crossing gesture would not have to wait on the network. Keyed
   * off the LOCATED `controller._seamExactRow0`, not the raw estimate -- "ready"
   * must mean the page containing the TRUE seam (exactRow0 - 1) is resident, not merely the
   * page the (possibly-low) estimate happens to guess. */
  function isArchiveSeamReady(controller) {
    const exactRow0 = controller && Number.isFinite(controller._seamExactRow0) ? controller._seamExactRow0 : null;
    if (exactRow0 === null) return false;
    const pageIdx = archiveSeamPageIndex({
      firstRow: controller.bounds && controller.bounds.firstRow,
      rawLastRow: controller.bounds && controller.bounds.lastRow,
      archiveRow0: exactRow0, pageRows: controller.cfg.pageRows,
    });
    return pageIdx !== null && controller.pages.has(pageIdx);
  }

  /** All rows currently cached across the given page indexes, merged ascending by `r`. */
  function _rowsFromPages(controller, pageIndexes) {
    const merged = new Map();
    for (const idx of pageIndexes) {
      const page = controller.pages.get(idx);
      if (page && page.rows) for (const [r, row] of page.rows) merged.set(r, row);
    }
    return merged;
  }

  /**
   * Locate the true seam by content after warming the estimate-centered page.
   * Estimates can be low after elision or high after bootstrap reconciliation.
   * Search the estimate page and at most one newer and one older neighbor.
   * Accept a unique content match, warm the page containing exactRow0 - 1,
   * and cache controller._seamExactRow0.
   */
  function _locateByContent(controller, tv, pageIdx, gesture) {
    const located = locateSeamByContent(controller, _rowsFromPages(controller, [pageIdx]));
    if (located) return _cacheLocated(controller, tv, located, pageIdx);
    const nextIdx = pageIdx + 1;
    return Promise.resolve(controller.loadPage(nextIdx)).then(function () {
      const retried = locateSeamByContent(controller, _rowsFromPages(controller, [pageIdx, nextIdx]));
      if (retried) return _cacheLocated(controller, tv, retried, pageIdx);
      const prevIdx = pageIdx - 1;
      if (prevIdx < 0) return _refuseSeamUnlocated(controller, gesture);
      return Promise.resolve(controller.loadPage(prevIdx)).then(function () {
        const older = locateSeamByContent(controller, _rowsFromPages(controller, [prevIdx, pageIdx, nextIdx]));
        return older ? _cacheLocated(controller, tv, older, pageIdx) : _refuseSeamUnlocated(controller, gesture);
      });
    });
  }

  function _locateAndCache(controller, proofPageIdx, estimatePageIdx, gesture) {
    const tv = terminalHistoryViewport();
    return verifySeamProof(controller, controller.seamProof, _rowsFromPages(controller, [proofPageIdx])).then(function (proofLocated) {
      if (proofLocated) return _cacheLocated(controller, tv, proofLocated, proofPageIdx);
      if (proofPageIdx !== estimatePageIdx) {
        return Promise.resolve(controller.loadPage(estimatePageIdx)).then(function () {
          return _locateByContent(controller, tv, estimatePageIdx, gesture);
        });
      }
      return _locateByContent(controller, tv, estimatePageIdx, gesture);
    });
  }

  /**
   * The seam is not locatable in the rows the archive actually served.
   * This used to be a bare `lastError = 'archive-seam-unlocated'`, which is precisely how the
   * session refused every wheel-up forever with no chip, no toast and no beacon.
   * Now: record the tri-state (so `decideHistorySource`/`enter` stop treating those rows as
   * coverage), and -- when a real crossing GESTURE is waiting on this locate (`force`, and not
   * the locate `enter()` itself awaits, which reports through its own coverage gate) -- beacon
   * the refusal and hand the entry to the transcript source. The toast is deferred until that
   * fallback has also refused, so a successful transcript mount is not accompanied by a
   * "history is not available" message. The archive is NEVER painted by guess.
   */
  /** Record the "this archive does not cover" tri-state. `_seamLocated === false` is the
   * EVIDENCE `decideHistorySource`/`enter`'s coverage gate read -- it is what stops
   * those rows counting as coverage, and what stops the crossing gate refusing forever. No
   * toast, no beacon, no mount: a page warm is not a refusal, and reporting belongs to the
   * entry path that a user gesture actually drives. */
  function _markArchiveUncovered(controller, reason) {
    controller.lastError = reason;
    controller._seamLocated = false;
    // The other terminal outcome of the locate span: see the note in `_cacheLocated`.
    controller._locating = false;
    // The REASON travels with the tri-state. `lastError` is a
    // general-purpose mutable string (every archive page fetch, transcript window and even a
    // clipboard denial writes it), so reading attribution back off it let an unrelated later
    // error rename this refusal. `_seamUncoveredReason` is written here and nowhere else, and
    // is cleared wherever `_seamLocated` is cleared.
    controller._seamUncoveredReason = reason;
    return false;
  }

  function _refuseSeamUnlocated(controller, gesture) {
    _markArchiveUncovered(controller, refusalReasons().ARCHIVE_SEAM_UNLOCATED);
    // The gesture that was waiting on THIS locate now has its answer, and it is final for
    // the archive: the rows exist and cannot be paged. Hand it to `enter()` --
    // the ONE entry authority, via `_enterFromGesture` -- which reports the refusal reason
    // and routes to the transcript source. Doing the fallback here instead would be
    // a second entry path with its own rules, which is exactly what this avoids.
    //
    // Deliberately NOT done for `archive-identity-unknown` below: an absent identity
    // estimate is usually the bootstrap seed not having landed yet, so escalating there
    // would abandon the archive (the primary source) on a timing accident. That state
    // records the tri-state only; the NEXT gesture enters, and the gate no longer refuses.
    if (gesture && typeof controller._enterFromGesture === 'function') controller._enterFromGesture('top-edge');
    return false;
  }

  function _cacheLocated(controller, tv, located, pageIdx) {
    controller._seamExactRow0 = located.exactRow0;
    controller._seamLocated = true;
    if (located.proofAnchored) controller.source = 'archive';
    controller._seamUncoveredReason = null;
    if (tv) {
      const targetIdx = tv.pageIndexFor(located.exactRow0 - 1,
        controller.bounds && controller.bounds.firstRow, controller.cfg.pageRows);
      if (targetIdx !== pageIdx) controller.loadPage(targetIdx); // best-effort; not awaited
      if (typeof controller.evictPages === 'function') controller.evictPages(targetIdx);
    }
    // This is one of the two terminal outcomes of the
    // locate span `_locating` covers (see prefetchNewestPage) -- cleared here, synchronously,
    // rather than via an extra `.then`/`.finally` hop that would shift this chain's settle
    // timing relative to a nested gesture-driven `enter()` sharing the same controller.
    controller._locating = false;
    return true;
  }

  /**
   * Warm the newest (seam-clamped) archive page into the controller's page cache so
   * a later crossing gesture paints from cache instead of the network. `force` bypasses the
   * 5s throttle shared with `_maybeProbeBounds` -- used by the refuse-until-ready crossing
   * gate so a cold top-edge wheel is not stuck behind a still-ticking earlier throttle
   * window. Best-effort/idempotent: never throws, never mounts anything.
   */
  function prefetchNewestPage(controller, force) {
    if (controller.active || (controller.v2 && controller.v2.active)) return false;
    // `force` now also bypasses the `_entering` guard, because `enter()` itself awaits
    // ONE forced locate -- it is the entry, so refusing it as "an entry is in flight"
    // would make the coverage gate unanswerable. A gesture is only considered to be WAITING
    // on this locate (`gesture` below, which drives the refusal report) when the caller
    // is NOT that in-entry await, whose own coverage gate reports instead.
    if (!force && controller._entering) return false;
    const gesture = force === true && controller._entering !== true;
    const now = Date.now();
    if (!force && controller._probedAt && now - controller._probedAt < 5000) return false;
    controller._probing = true;
    controller._probedAt = now;
    // The chain is published so `enter()` can AWAIT the one locate it forces.
    // The return value stays a plain boolean ("a warm was started") for every other caller.
    controller._prefetchPromise = controller.refreshBounds()
      .then(function () {
        controller._probing = false;
        ensureLiveTrim(controller); // Self-heal before trusting _archiveRow0 below
        // `force` must bypass this guard for exactly the reason it
        // bypasses the `_entering` guard above -- `enter()` awaits ONE forced locate,
        // and `refreshBounds()` a few lines up has just re-run `decideHistorySource`, which
        // returns 'transcript' the moment `_seamLocated === false`. Without `!force` here the
        // entry path's single locate attempt is skipped in precisely the state it exists to
        // retry (terminal-history-viewport.js:959: "Try once regardless"), so a
        // transient first miss -- the archive capture still landing while the host is loaded
        // -- froze the seam unlocated FOREVER: `_seamLocated` is only cleared by a live trim
        // or by a locate, and every later forced prefetch returned here. Identity stays
        // content-proven: bypassing this guard only reaches `_locateByContent`, which still
        // demands a unique multi-line match against the archive's own rows. Never painted by guess.
        if (!force && controller.source !== 'archive' && !controller.seamProof) return;
        const live = controller.getLive && controller.getLive();
        const proofRow0 = typeof controller.seamProof?.row0 === 'number' && Number.isSafeInteger(controller.seamProof.row0)
          ? controller.seamProof.row0 : null;
        const archiveRow0 = live && live.session && Number.isFinite(live.session._archiveRow0)
          ? live.session._archiveRow0 : proofRow0;
        // Identity unknown -- skip the page warm (bounds probe only). Guessing the
        // newest page off the archive's own raw (possibly-newer) lastRow would warm the
        // WRONG page and the crossing would still have to wait.
        //
        // But it is not enough to skip silently. With no estimate to centre
        // the search, the content locate can never run, so `_seamLocated` would stay `null`
        // and the crossing gate would refuse 'seam-pending' forever -- a second silent-forever
        // hole as the unlocated case. Record the same "this archive does not cover"
        // tri-state the unlocated case records, under its own reason, so the next gesture
        // ENTERS (and `enter()` reports the reason and picks the transcript source) instead
        // of being refused by a gate that has nothing left to wait for.
        if (archiveRow0 === null) return _markArchiveUncovered(controller, refusalReasons().ARCHIVE_IDENTITY_UNKNOWN);
        const clamped = clampedArchiveLastRow(controller.bounds && controller.bounds.lastRow, archiveRow0);
        if (clamped === null) return;
        const tv = terminalHistoryViewport();
        if (!tv) return;
        // `controller.seam` (Controller.prototype.loadPage's own bounds gate)
        // is normally only set by a real `_enterInner` crossing -- a bare prefetch would
        // otherwise fetch nothing at all (loadPage refuses past `seam.topEndRow`, and an
        // unset `seam` has none). The LOCATE phase must also be able to search PAST the
        // estimate: elision only ever makes it too LOW (module header), so the retry-page
        // fetch below needs headroom up to the archive's own RAW bound, not the
        // estimate-clamped one (that clamp is re-applied, correctly, once `_enterInner`
        // computes its own seam from the LOCATED exact value).
        const searchSeam = tv.computeSeam({
          archiveFirstRow: controller.bounds && controller.bounds.firstRow,
          archiveLastRow: controller.bounds && controller.bounds.lastRow,
          liveScrollbackRows: 0,
          mirrorRows: 0,
        });
        if (!searchSeam || searchSeam.totalRows <= 0) return;
        controller.seam = searchSeam;
        // The seam-locate fix (rationale + the loaded repeat that proved it). `controller.pages`
        // is keyed by page INDEX, but a page's CONTENT is clamped by the seam in force when it was
        // fetched (history-window-core.js derives `from = firstRow + idx*pageRows` and
        // `count = min(pageRows, topEndRow - from + 1)`). The locate is driven as soon as the
        // session exists -- before the archive's own bounds stop growing -- so the newest page
        // is routinely fetched SHORT, before the archive's own bounds have stopped growing.
        // Once the archive catches up the same index must WIDEN; serving the short
        // cached page instead hides exactly the rows the content locate is searching for, so
        // neither the 3-line scan nor `_locateAtArchiveTail` can ever match and the seam stays
        // unlocated for the life of the session (PageUp refuses history; the coverage wait
        // times out). Drop every cached page this seam now reaches past. Only a TRAILING
        // shortfall refetches -- a page that legitimately ends early (an interior hole) or sits
        // outside this seam is left alone -- and the refetched rows still have to satisfy the
        // same content proof, so nothing is ever painted by guess.
        const pageRows = Number(controller.cfg && controller.cfg.pageRows) || 0;
        if (pageRows > 0 && Number.isFinite(searchSeam.firstRow) && Number.isFinite(searchSeam.topEndRow)) {
          for (const [idx, page] of Array.from(controller.pages)) {
            const from = searchSeam.firstRow + idx * pageRows;
            if (from > searchSeam.topEndRow) continue; // outside this seam -- leave the cache alone
            const wantTo = Math.min(from + pageRows - 1, searchSeam.topEndRow);
            let haveTo = null;
            const rows = page && page.rows;
            if (rows && typeof rows.keys === 'function') for (const r of rows.keys()) if (haveTo === null || r > haveTo) haveTo = r;
            if (haveTo !== null && haveTo >= wantTo) continue;
            controller.pages.delete(idx);
            // An in-flight fetch for the evicted index would otherwise be handed straight back by
            // loadArchivePage's cache/in-flight short-circuit, re-publishing the short page.
            const aborter = controller._archiveAborters && controller._archiveAborters.get(idx);
            if (aborter && typeof aborter.abort === 'function') { try { aborter.abort(); } catch { /* expected: an evicted fetch may already have settled */ } }
            if (controller.inflight && typeof controller.inflight.delete === 'function') controller.inflight.delete(idx);
          }
        }
        const estimatePageIdx = tv.pageIndexFor(clamped, searchSeam.firstRow, controller.cfg.pageRows);
        const proofPageIdx = proofRow0 === null ? estimatePageIdx
          : tv.pageIndexFor(proofRow0, searchSeam.firstRow, controller.cfg.pageRows);
        // Warm the estimate-centered page, then LOCATE the true seam by content before
        // trusting anything as "ready". The chip must
        // stay up for this whole crossing, not just the bounds probe above -- `_locating`
        // covers exactly this loadPage+locate span. Cleared inline by `_cacheLocated` /
        // `_markArchiveUncovered` (the locate's two terminal outcomes) rather than a wrapping
        // `.then`/`.finally`, which would add an extra microtask hop and shift this chain's
        // settle timing relative to a nested gesture-driven `enter()` sharing the same
        // controller (its own fallback path). The `.catch` below still clears it for the
        // one case neither terminal outcome runs: `loadPage`/`_locateAndCache` itself rejects.
        controller._locating = true;
        return Promise.resolve(controller.loadPage(proofPageIdx)).then(function () {
          return _locateAndCache(controller, proofPageIdx, estimatePageIdx, gesture);
        });
      })
      .catch(function (err) {
        controller._probing = false;
        controller._locating = false;
        controller.lastError = err && err.message || String(err);
      });
    return true;
  }

  return {
    trackLiveTrim,
    ensureLiveTrim,
    clampedArchiveLastRow,
    resolveArchiveSeamBound,
    archiveSeamPageIndex,
    isArchiveSeamReady,
    prefetchNewestPage,
    locateSeamByContent,
    verifySeamProof,
    invalidateSeamExact,
    // Exported ONLY so tests/history-identity-locate.test.js can pin
    // this second spelling of two reason strings against the canonical frozen vocabulary.
    _refusalReasonFallback: REFUSAL_REASON_FALLBACK,
  };
});
