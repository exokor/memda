(function (C) {
'use strict';
const S = C.S, P = C.parts;

  function isEnabled() {
    return typeof window !== 'undefined' && window.CTM_STATE_SYNC === true;
  }

  function sanitizeTerminalDraft(value) {
    var data = String(value || '');
    var safe = '';
    for (var i = 0; i < data.length;) {
      var code = data.charCodeAt(i);
      if (code === 0x1b) {
        var next = data[i + 1];
        if (next === '[' && data[i + 2] === 'M') {
          i = Math.min(data.length, i + 6);
          continue;
        }
        if (next === '[') {
          i += 2;
          while (i < data.length) {
            code = data.charCodeAt(i++);
            if (code >= 0x40 && code <= 0x7e) break;
          }
          continue;
        }
        if (next === 'O') {
          i = Math.min(data.length, i + 3);
          continue;
        }
        if (next === ']' || next === 'P' || next === '^' || next === '_') {
          i += 2;
          while (i < data.length) {
            if (data[i] === '\x07') { i += 1; break; }
            if (data[i] === '\x1b' && data[i + 1] === '\\') { i += 2; break; }
            i += 1;
          }
          continue;
        }
        i = Math.min(data.length, i + 2);
        continue;
      }
      if (code === 0x09 || code >= 0x20) safe += data[i];
      i += 1;
    }
    return safe;
  }

  // Decide how the client should treat a state-sync frame whose MIRROR dims (mCols×mRows) differ from the
  // local terminal (tCols×tRows). Pure + node-testable (tests/state-sync-reassert-dims.test.js).
  //   'match'    — dims equal; apply the frame normally.
  //   'tolerate' — SMALL transient divergence: the mirror trails the client by only a few cells (a
  //                streaming-deferred PTY resize that can't apply until the turn quiets, or a server-side
  //                ±1 repaint nudge that resizes the mirror to cols-1 then restores). APPLY the frame so
  //                the live status/spinner renders NOW; the ≤2-col / ≤4-row offset is cosmetic and
  //                self-heals when the resize reconciles. Reasserting here is futile mid-stream (the
  //                corrective resize is deferred) and harmful — it skips every live frame and storms
  //                keyframe-reqs (each resets the diff base), freezing the viewport for the whole turn
  //                (a deferred-spinner regression).
  //   'reassert' — LARGE divergence: a resume-stale mirror (e.g. 65 rows vs a 38-row client) or a real
  //                width change. Skip the frame and drive the PTY+mirror to the local dims, then keyframe.
  // Fail-safe: returns 'reassert' on any non-finite / non-positive input (preserve original behavior).
  function reassertDimsDecision(mCols, mRows, tCols, tRows, opts) {
    const COL_MIN = (opts && opts.colMin) || 3; // > nudge(±1) and fit oscillation(±2)
    const ROW_MIN = (opts && opts.rowMin) || 5; // > micro-rows flap; resume-stale is tens of rows
    const mc = Number(mCols), mr = Number(mRows), tc = Number(tCols), tr = Number(tRows);
    if (!Number.isFinite(mc) || !Number.isFinite(mr) || !Number.isFinite(tc) || !Number.isFinite(tr)) return 'reassert';
    if (mc <= 0 || mr <= 0 || tc <= 0 || tr <= 0) return 'reassert';
    if (mc === tc && mr === tr) return 'match';
    if (Math.abs(mc - tc) < COL_MIN && Math.abs(mr - tr) < ROW_MIN) return 'tolerate';
    return 'reassert';
  }

  // When a divergence is TOLERATED and the local terminal is TALLER than the mirror, the frame only paints
  // the mirror's mRows rows — it carries no data for the client's extra bottom rows. The server can't clear
  // them either: its computeAnsiPatch diffs the mRows-tall mirror against an mRows-tall acked grid, so rows
  // below mRows are never in the diff. Those client rows keep STALE content from when client+mirror were
  // both taller (the "nd / he / est" stranded fragments + a duplicated line on a long deferred-resize turn).
  // The mirror is the source of truth at mRows tall, so every client row below it is an orphan to clear.
  // Returns [from, to] 1-based inclusive, or null when there's nothing to clear (client not taller).
  function orphanRowsToClear(mRows, tRows) {
    const m = Number(mRows), t = Number(tRows);
    if (!Number.isFinite(m) || !Number.isFinite(t) || m <= 0 || t <= 0) return null;
    if (t <= m) return null; // client not taller than mirror ⇒ no orphan rows
    return [m + 1, t];
  }

  // Decide how to handle the client-TALLER side of a tolerated row mismatch: ALWAYS clear the
  // orphan rows below the mirror. The mirror is pinned to the PTY grid — the rows the TUI believes
  // in (server handleReflow/handleReconcile restore it after every foreign-dims serialize) — so the
  // provider NEVER paints below mRows and the extra client rows are pure orphans; the composer just
  // sits a couple of rows above the container bottom until the deferred resize applies. The old
  // 'adopt-mirror-rows' branch (resize the terminal down during provider-owned rendering) was the
  // reflow-storm trigger: term.resize → settle-fit re-proposed the taller rows → full reflow
  // serialize, looping every few seconds for a whole turn. `opts` is
  // kept for API compatibility (providerOwnsViewport no longer changes the decision).
  function toleratedRowsMismatchAction(mCols, mRows, tCols, tRows, opts) { // eslint-disable-line no-unused-vars
    const span = orphanRowsToClear(mRows, tRows);
    if (!span) return { action: 'none' };
    return { action: 'clear-orphans', rows: span };
  }

  // Decide whether a GROW's newly-exposed rows may
  // be cleared at FIT TIME — before any frame arrives to trigger toleratedRowsMismatchAction's
  // frame-time clear above. On an idle/quiet session the shelf unmounts, the terminal grows a
  // few rows, and those rows keep whatever stale content xterm's own reflow put there until the
  // next frame happens to land — which may be minutes away. A destructive clear must be
  // authorised by a MEASURED grid: an unmeasured/default mirror could authorise blanking
  // far more than the shelf's few rows (the "large blank band" candidate). `gridSource` uses the
  // exact vocabulary of lib/terminal-grid-provenance.js's GRID_SOURCES
  // ('measured'|'default'|'inherited'|'restored') — callers must obtain it from that classifier
  // or an equivalent real signal, never invent a literal here.
  // Pure + node-tested (tests/grow-exposed-rows-clear.test.js).
  //   { action: 'clear', rows: [from, to] } — measured grid, client grew past the mirror; span
  //                                           is exactly orphanRowsToClear(mirrorRows, termRows)
  //                                           (never re-derived, so the two call sites can't
  //                                           drift apart).
  //   { action: 'none', reason: 'no-mirror' }    — no usable mirrorRows (non-finite / <= 0).
  //   { action: 'none', reason: 'unmeasured' }   — gridSource isn't 'measured'. Fail-safe: ANY
  //                                                 non-'measured' value (including garbage)
  //                                                 refuses to clear.
  //   { action: 'none', reason: 'not-taller' }   — termRows didn't grow past both the mirror and
  //                                                 its own prior value — nothing exposed.
  function growExposedRowsClear(input) {
    const f = input || {};
    const mirrorRows = Number(f.mirrorRows);
    const termRows = Number(f.termRows);
    const oldTermRows = Number(f.oldTermRows);
    if (!Number.isFinite(mirrorRows) || mirrorRows <= 0) return { action: 'none', reason: 'no-mirror' };
    if (f.gridSource !== 'measured') return { action: 'none', reason: 'unmeasured' };
    if (!Number.isFinite(termRows) || !Number.isFinite(oldTermRows)) return { action: 'none', reason: 'not-taller' };
    if (termRows <= mirrorRows || termRows <= oldTermRows) return { action: 'none', reason: 'not-taller' };
    const span = orphanRowsToClear(mirrorRows, termRows);
    if (!span) return { action: 'none', reason: 'not-taller' };
    return { action: 'clear', rows: span };
  }

  // Decide how to place a frame authored at `frameRows`
  // into a `termRows`-tall grid. Pure + node-testable (tests/frame-skew-placement.test.js).
  //   { action: 'apply', shiftBy: 0 }              — frameRows <= termRows: write verbatim.
  //   { action: 'bottom-anchor', shiftBy: N }       — frameRows > termRows (client shorter than
  //                                                    the frame): N = frameRows - termRows; drop
  //                                                    rows 1..N and re-address row r to (r - N).
  //   { action: 'apply', shiftBy: 0 }               — fail-safe: any non-finite / non-positive
  //                                                    input. Never invent a shift from garbage
  //                                                    metadata.
  // Only called to RECORD the verdict in frame-skew-paint telemetry — that caller does
  // NOT act on it yet (see public/index.html _maybeReassertStateSyncDims). The wiring here
  // turns the 'bottom-anchor' verdict into an actual reanchorRowPatch write.
  function skewPlacement(frameRows, termRows) {
    const fr = Number(frameRows);
    const tr = Number(termRows);
    if (!Number.isFinite(fr) || !Number.isFinite(tr) || fr <= 0 || tr <= 0) return { action: 'apply', shiftBy: 0 };
    if (fr <= tr) return { action: 'apply', shiftBy: 0 };
    return { action: 'bottom-anchor', shiftBy: fr - tr };
  }

  // Re-address a cell-diff patch
  // (lib/state-sync/cell-diff.js output, `frame.ansiPatch`) for a bottom-anchored placement: drop
  // the top `shiftBy` rows (they scrolled off the top of the placeable region) and re-address every
  // remaining row `r` to `r - shiftBy`. Pure + node-tested (tests/frame-skew-placement.test.js,
  // tests/frame-skew-soak.test.js).
  //
  // INPUT SHAPE this function accepts (anything else -> unparsed, never guessed):
  //   - an optional leading `\x1b[?2026h` sync-update open and trailing `\x1b[?2026l` sync-update
  //     close (cell-diff.js always wraps a non-empty patch in these; they pass through unchanged,
  //     they are not row-addressed content) around
  //   - zero or more row segments, each EXACTLY `\x1b[{r};1H\x1b[0m\x1b[2K{text}` (cell-diff.js:118)
  //     — `text` may itself contain SGR sequences, which are never rewritten — followed by
  //   - an optional single trailing cursor CUP `\x1b[{r};{c}H` with c != 1, shifted the same way and
  //     clamped to [1, termRows] (c unchanged).
  // A `\x1b[3J` / raw `\n` (the scroll-prefix artifacts cell-diff.js emits on a baseRow change —
  // see its delta!=0 branches) anywhere in the body, or a CUP this function cannot attribute to
  // either a recognized row-segment header or the single trailing cursor, means the patch is NOT a
  // plain row-segment diff: return the input UNCHANGED with `unparsed: true`. Callers must fall back
  // to 'apply' and report it — never guess a shift for content this function can't parse.
  //
  // This function never emits `\x1b[J` / `\x1b[2J` (ED) — it only ever
  // reconstructs the same CUP+SGR-reset+EL2 segment shape it parsed out (xterm.js#1727: ED deletes
  // buffer contents, the wrong primitive for "make room").
  // Byte-compatible client mirror of lib/state-sync/row-serializer.js stripWrapPrefix (the browser cannot
  // require that Node module; tests/frame-skew-placement.test.js asserts the two never drift). A wrapped
  // row's text starts with `ESC[A ESC[<n>G (SGR)* <glyph> ESC[0m` (CUU+CHA, never CUP) so it parses here;
  // a row re-addressed to row 1 must drop it, because CUU from row 1 clamps and would corrupt the row.
  function stripWrapPrefix(rowAnsi) {
    const row = rowAnsi == null ? '' : String(rowAnsi);
    const m = /^\x1b\[A\x1b\[\d+G(?:\x1b\[[0-9;]*m)*[^\x1b]+\x1b\[0m/.exec(row);
    if (!m) return row;
    const rest = row.slice(m[0].length).replace(/\x1b\[0m\x1b\[A\x1b\[\d+G\x1b\[X$/, '');
    return rest === ' \b\x1b[X' ? '' : rest;
  }

  function reanchorRowPatch(ansiPatch, shiftBy, termRows) {
    const src = String(ansiPatch == null ? '' : ansiPatch);
    const shift = Math.floor(Number(shiftBy) || 0);
    const tr = Math.max(1, Math.floor(Number(termRows) || 1));
    const unparsed = () => ({ patch: src, dropped: 0, unparsed: true });
    if (!src || shift === 0) return { patch: src, dropped: 0, unparsed: false };

    const SYNC_OPEN = '\x1b[?2026h';
    const SYNC_CLOSE = '\x1b[?2026l';
    let body = src;
    let openPrefix = '';
    let closeSuffix = '';
    if (body.startsWith(SYNC_OPEN)) { openPrefix = SYNC_OPEN; body = body.slice(SYNC_OPEN.length); }
    if (body.endsWith(SYNC_CLOSE)) { closeSuffix = SYNC_CLOSE; body = body.slice(0, body.length - SYNC_CLOSE.length); }

    // Scroll-prefix artifacts (cell-diff.js's delta!=0 branches) are not row-addressed cell
    // content — bail rather than silently absorb them into a neighboring row's "text".
    if (body.includes('\x1b[3J') || body.includes('\n')) return unparsed();

    const HEADER_RE = /\x1b\[(\d+);1H\x1b\[0m\x1b\[2K/g;
    const headers = [];
    let hm;
    while ((hm = HEADER_RE.exec(body))) {
      headers.push({ row: Number(hm[1]), start: hm.index, contentStart: hm.index + hm[0].length });
    }
    if (headers.length && headers[0].start !== 0) return unparsed(); // content before the first header

    // Every CUP in the body must be either a recognized segment header (col 1, matched above) or
    // the single trailing cursor placement (col != 1, reaching exactly the end of body). Anything
    // else — a stray CUP embedded in row text, a second cursor-looking CUP, a dangling col-1 CUP
    // not followed by SGR-reset+EL2 — is unattributable.
    const headerStarts = new Set(headers.map((h) => h.start));
    const CUP_RE = /\x1b\[(\d+);(\d+)H/g;
    let cm;
    let tailCursor = null;
    while ((cm = CUP_RE.exec(body))) {
      const col = Number(cm[2]);
      if (col === 1) {
        if (!headerStarts.has(cm.index)) return unparsed();
        continue;
      }
      if (tailCursor || cm.index + cm[0].length !== body.length) return unparsed();
      tailCursor = { row: Number(cm[1]), col, start: cm.index };
    }
    if (!headers.length && !tailCursor && body.length) return unparsed(); // unattributed leftover bytes

    const bodyEnd = tailCursor ? tailCursor.start : body.length;
    let dropped = 0;
    const kept = [];
    for (let i = 0; i < headers.length; i++) {
      const h = headers[i];
      const end = (i + 1 < headers.length) ? headers[i + 1].start : bodyEnd;
      const target = h.row - shift;
      // cell-diff.js's maxRows = Math.max(nextRows, cmp.length) means a legitimate patch can carry
      // erase-only segments addressed ABOVE frame.rows (the mirror just shrank: cmp.length was
      // taller than nextRows). Shifted, those can still land above termRows — the client row they
      // address doesn't exist, so drop rather than clamp: clamping would collide unrelated rows
      // onto termRows and re-trigger the exact wrap/duplicate defect this function exists to stop.
      if (target < 1 || target > tr) { dropped++; continue; }
      const text = body.slice(h.contentStart, end);
      kept.push({ row: target, text: target === 1 ? stripWrapPrefix(text) : text });
    }
    kept.sort((a, b) => a.row - b.row); // ascending target-row order

    let newBody = '';
    for (let i = 0; i < kept.length; i++) {
      newBody += `\x1b[${kept[i].row};1H\x1b[0m\x1b[2K${kept[i].text}`;
    }
    if (tailCursor) {
      const shiftedRow = Math.min(tr, Math.max(1, tailCursor.row - shift));
      newBody += `\x1b[${shiftedRow};${tailCursor.col}H`;
    }
    return { patch: openPrefix + newBody + closeSuffix, dropped, unparsed: false };
  }


  // Blank a set of 1-based rows with per-row CUP + EL(2) — never ED (`\x1b[J`/`\x1b[2J`):
  // xterm.js deletes buffer contents on ED rather than scrolling (xtermjs/xterm.js#1727),
  // so it is the wrong primitive for "make room" here. EL(2) only ever touches the one row
  // it addresses, which is exactly the safety property this recovery needs.

  /**
   * @param {string} ansiPatch                 server keyframe (absolute per-row CUP writes)
   * @param {object} facts
   * @param {number} facts.termRows            live terminal rows, > 0
   * @param {number} [facts.frameRows]         rows the keyframe actually paints (server's
   *                                            mirror-grid row count, `msg.rows`)
   * @returns {{action:'replace'|'reseed', data:string,
   *            liveOriginRow:number, clearRows:number[]}}
   *
   * action === 'reseed'   → termRows falsy. Caller re-activates. (unchanged behaviour)
   * action === 'replace'  → `clearRows` lists EVERY row in frameRows+1..termRows. A
   *                         keyframe replaces the viewport; it has no history seam to preserve.
   * In both non-reseed cases `data` blanks every `clearRows` row first, then applies
   * `ansiPatch` — never an ED-based erase.
   */


  // A completed term.write() callback is evidence the ATTEMPT finished, not that the
  // viewport actually changed. `onRendered` used to reset the liveness-watchdog escalation state
  // (and the absolute frame-drought clock) on every completed write, so a frame that painted
  // nothing — or a degenerate forced-keyframe recovery that wrote bytes but still left the
  // viewport blank — counted as "productive" and disarmed liveness diagnostics.
  // This function derives the truth instead:
  //
  // - Cheap path (every ordinary incremental diff frame — the overwhelming majority): `sampled`
  //   is false/omitted and `data` is the bytes actually handed to `term.write()` for this frame
  //   (empty string when applyFrame wrote nothing at all, e.g. an empty ansiPatch with no cursor
  //   move). Zero bytes written is unambiguous "nothing changed"; non-empty bytes are treated as
  //   changed, which matches today's always-reset behavior for the normal case — this
  //   function can never disarm the watchdog MORE readily than before.
  // - Bounded path (forced full keyframes, or a frame whose source ansiPatch was itself empty):
  //   callers may sample a before/after buffer fingerprint (e.g. the visible rows' text) around
  //   the write and pass `sampled: true` with both fingerprints. This is the only way to catch
  //   "wrote bytes but the result is still blank" — the scenario a degenerate seam-anchor recovery
  //   can produce — but a full-viewport read is not free, so callers must bound sampling to those
  //   two cases and never sample on every incremental frame.
  //
  // Either way, when the evidence is missing or ambiguous this reports UNCHANGED. That is the
  // safe direction: a false "unchanged" only keeps the drought clock running a little longer
  // (harmless — the watchdog was going to re-check anyway); a false "changed" would reintroduce
  // the exact self-disarm bug this function exists to close.
  function frameRenderedProductive(input) {
    const facts = input || {};
    if (facts.visibleActive === true) return facts.appliedSeqAdvancedSinceLastFrame === true;
    if (facts.sampled === true) {
      if (typeof facts.beforeFingerprint !== 'string' || typeof facts.afterFingerprint !== 'string') {
        return false; // fingerprint unavailable — cannot prove change, so report none
      }
      return facts.beforeFingerprint !== facts.afterFingerprint;
    }
    return typeof facts.data === 'string' && facts.data.length > 0;
  }

  function createPaintedReceiptCoalescer(options) {
    const intervalMs = Math.max(1, Number(options && options.intervalMs) || 2000);
    const sentAtBySession = new Map();
    return {
      note(receipt, nowValue) {
        const id = String(receipt && receipt.id || '');
        if (!id) return null;
        const now = Number(nowValue) || Date.now();
        const prior = Number(sentAtBySession.get(id) || 0);
        if (prior && now - prior < intervalMs) return null;
        sentAtBySession.set(id, now);
        return {
          id,
          seq: Math.max(0, Number(receipt && receipt.seq) || 0),
          disposition: 'painted',
        };
      },
      clear(id) { sentAtBySession.delete(String(id || '')); },
    };
  }

  function queuePaintReceiptCandidate(previous, frame, limitValue) {
    const limit = Math.max(1, Number(limitValue) || 16);
    const candidates = Array.isArray(previous) ? previous.slice(-limit) : [];
    if (!frame || !Number(frame.seq || 0)) return candidates;
    const interactionIds = Array.isArray(frame.interactionIds)
      ? [...new Set(frame.interactionIds.map(String).filter(Boolean))].slice(0, 16)
      : [];
    // Paint attribution needs only receipt metadata. Retaining ansiPatch here can pin several
    // multi-megabyte provider frames until the double-rAF paint boundary.
    const candidate = { seq: Number(frame.seq || 0), interactionIds };
    for (const key of ['id', 'baseSeq', 'socketGeneration', 'processGeneration', 'outputEpoch', '_ctmAtomicTransferId', '_ctmSocketReceivedAt', 'renderSerialAtApplyStart', 'projectionGeneration', 'synchronizedFrame', 'presentationAttempts']) {
      if (Object.prototype.hasOwnProperty.call(frame, key)) candidate[key] = frame[key];
    }
    if (interactionIds.length === 0) {
      if (candidates.some(item => Array.isArray(item.interactionIds) && item.interactionIds.length > 0)) {
        return candidates;
      }
      return [candidate];
    }
    const interactionCandidates = candidates.filter(item => (
      Array.isArray(item.interactionIds) && item.interactionIds.length > 0
    ));
    const existing = interactionCandidates.find(item => Number(item.seq || 0) === Number(candidate.seq));
    if (existing) {
      existing.interactionIds = [...new Set([...existing.interactionIds, ...interactionIds])].slice(0, 16);
      return interactionCandidates;
    }
    interactionCandidates.push(candidate);
    return interactionCandidates.slice(-limit);
  }

  function forcedReadyTupleActive(input) {
    const facts = input || {};
    if (facts.tupleMatches !== true) return false;
    const forcedAt = Math.max(0, Number(facts.forcedAt) || 0);
    const now = Number(facts.now) || Date.now();
    const ttlMs = Math.max(1, Number(facts.ttlMs) || 10_000);
    return forcedAt > 0 && now - forcedAt <= ttlMs;
  }

  function frameApplyTimeoutDecision(input) {
    const facts = input || {};
    const startedAt = Number(facts.applyPendingSinceMs) || 0;
    const nowMs = Number(facts.nowMs) || Date.now();
    const deadlineMs = Math.max(1, Number(facts.deadlineMs) || 10000);
    if (!startedAt || nowMs - startedAt < deadlineMs) return 'none';
    if (facts.hidden === true) return 'clear-and-beacon';
    return 'ladder';
  }
  function _hiddenTotalAt(nowMs, episode) {
    // The switch clock ran on
    // while the window was hidden (much of a switch can be hidden time). One page-wide
    // hidden-time accumulator fed by visibilitychange, armed by the first switch. With `episode`: the hidden
    // time inside its ttp window (`hiddenMs`, frozen at noteEpisodeTtp; ttpMs stays raw: ttpMs - hiddenMs).
    let clock = S.hiddenClock;
    if (!clock) {
      clock = S.hiddenClock = { totalMs: 0, since: 0 };
      const note = function (hidden) {
        const t = Date.now();
        if (hidden) { if (!clock.since) clock.since = t; return; }
        if (clock.since) clock.totalMs += Math.max(0, t - clock.since);
        clock.since = 0;
      };
      if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
        note(document.hidden === true);
        document.addEventListener('visibilitychange', function () { note(document.hidden === true); });
      }
    }
    const now = Number(nowMs) || Date.now();
    const total = clock.totalMs + (clock.since ? Math.max(0, now - clock.since) : 0);
    if (!episode) return total;
    if (Number.isFinite(episode.hiddenMs)) return episode.hiddenMs;
    return Number.isFinite(episode.hiddenBaseMs) ? Math.max(0, total - episode.hiddenBaseMs) : 0;
  }
  function beginSwitchEpisode(sessionId, nowMs) {
    const startedAt = Number(nowMs) || Date.now();
    S.switchEpisodeCounter += 1;
    return {
      switchId: `${startedAt.toString(36)}-${S.switchEpisodeCounter.toString(36)}`,
      sessionId: String(sessionId || ''),
      startedAt,
      destructiveWrites: 0,
      sources: [],
      deferredRecovery: [],
      settled: false,
      // Switch-episode-summary counters.
      // Pure counting fields fed by the existing episode call sites below — no new timers,
      // no new rAF, no behavior change to the paint/activation paths that feed them.
      epochs: 0,
      plans: [],
      seedBytes: 0,
      keyframeBytes: 0,
      discardedBytes: 0,
      repaints: {},
      ttpMs: null,
      hotPath: false,
      hiddenBaseMs: _hiddenTotalAt(startedAt),
    };
  }

  // Per-switch-episode counters. Each `note*` is a no-op once the episode has
  // settled (mirrors noteDestructiveWrite's guard) so a late/racy call after settle can never
  // corrupt a summary that has already been read and sent.
  function noteEpisodeEpoch(episode) {
    if (!episode || episode.settled) return episode;
    episode.epochs = Math.max(0, Number(episode.epochs) || 0) + 1;
    return episode;
  }

  function noteEpisodePlan(episode, mode, reason) {
    if (!episode || episode.settled) return episode;
    if (!Array.isArray(episode.plans)) episode.plans = [];
    episode.plans.push({ mode: String(mode || 'unknown').slice(0, 40), reason: String(reason || '').slice(0, 80) });
    return episode;
  }

  function noteEpisodePayloadBytes(episode, kind, bytes) {
    if (!episode || episode.settled) return episode;
    const n = Math.max(0, Number(bytes) || 0);
    if (kind === 'seed') episode.seedBytes = Math.max(0, Number(episode.seedBytes) || 0) + n;
    else if (kind === 'keyframe') episode.keyframeBytes = Math.max(0, Number(episode.keyframeBytes) || 0) + n;
    return episode;
  }

  function noteEpisodeDiscardedBytes(episode, bytes) {
    if (!episode || episode.settled) return episode;
    episode.discardedBytes = Math.max(0, Number(episode.discardedBytes) || 0) + Math.max(0, Number(bytes) || 0);
    return episode;
  }

  function noteEpisodeRepaint(episode, reason) {
    if (!episode || episode.settled) return episode;
    if (!episode.repaints || typeof episode.repaints !== 'object') episode.repaints = {};
    const key = String(reason || 'unknown').slice(0, 80);
    episode.repaints[key] = Math.max(0, Number(episode.repaints[key]) || 0) + 1;
    return episode;
  }

  function noteEpisodeTtp(episode, ms) {
    if (!episode || episode.settled) return episode;
    const n = Number(ms);
    if (Number.isFinite(n)) {
      episode.ttpMs = Math.max(0, n);
      episode.hiddenMs = _hiddenTotalAt(0, episode); // Frozen with the ttp it explains
    }
    return episode;
  }

  function noteEpisodeHotPath(episode, value) {
    if (!episode || episode.settled) return episode;
    episode.hotPath = !!value;
    // A hot/warm paint shows the retained buffer -- a box tab's gets the
    // "as of" marker (runtime-12 _markWarmStalePaint decides: flag, box session, not already in view).
    if (value && typeof window !== 'undefined' && typeof window._markWarmStalePaint === 'function') {
      try { window._markWarmStalePaint(episode.sessionId); } catch (error) {
        if (typeof console !== 'undefined') console.warn('[stale-paint-marker] warm mark failed:', error); // REPORT
      }
    }
    return episode;
  }

  // Build the `switch-episode-summary` row shape from a still-live (or just-settled)
  // episode. Deliberately reads from the episode object rather than settleSwitchEpisode's return
  // value, which stays frozen to its pre-existing shape so `switch-paint-budget` consumers and
  // tests/switch-paint-budget.test.js are unaffected.
  function buildSwitchEpisodeSummary(episode) {
    if (!episode) return null;
    const summary = {
      switchId: episode.switchId,
      sessionId: episode.sessionId,
      epochs: Math.max(0, Number(episode.epochs) || 0),
      plans: Array.isArray(episode.plans) ? episode.plans.slice() : [],
      seedBytes: Math.max(0, Number(episode.seedBytes) || 0),
      keyframeBytes: Math.max(0, Number(episode.keyframeBytes) || 0),
      discardedBytes: Math.max(0, Number(episode.discardedBytes) || 0),
      repaints: { ...(episode.repaints || {}) },
      ttpMs: Number.isFinite(episode.ttpMs) ? episode.ttpMs : null,
      hotPath: !!episode.hotPath,
    };
    // Additive fields, present only when they carry something (no hidden time
    // = no hiddenMs, so the row shape is unchanged for an always-visible switch).
    const hiddenMs = Math.round(_hiddenTotalAt(0, episode));
    if (hiddenMs > 0) summary.hiddenMs = hiddenMs;
    if (episode.l0Why) summary.l0Why = String(episode.l0Why).slice(0, 40); // (runtime-12 _noteEvictedRehydrateWhy)
    return summary;
  }

  function switchEpisodeRecoveryDecision(episode, source, nowMs) {
    if (!episode || episode.settled) return { action: 'act', source: String(source || '') };
    const recoverySource = String(source || 'unknown').slice(0, 80);
    const now = Number(nowMs);
    if (Number.isFinite(now)) {
      const openMs = now - Number(episode.startedAt || now);
      if (openMs >= S.SWITCH_EPISODE_MAX_OPEN_MS) {
        // Never settle here — a direct mutation silences
        // the real settle beacons (switch-paint-budget/episode-summary) for exactly the
        // pathological episodes this bound exposes. Callers route `expired:true` through
        // _settleSwitchPaintEpisode (reason 'episode-open-timeout') so it is REPORTED.
        return { action: 'act', source: recoverySource, expired: true };
      }
    }
    if (!episode.deferredRecovery.includes(recoverySource)) episode.deferredRecovery.push(recoverySource);
    return { action: 'observe', source: recoverySource };
  }

  function noteDestructiveWrite(episode, source, nowMs) {
    if (!episode || episode.settled) return episode;
    episode.destructiveWrites = Math.max(0, Number(episode.destructiveWrites) || 0) + 1;
    episode.sources.push(String(source || 'unknown').slice(0, 80));
    episode.lastWriteAt = Number(nowMs) || Date.now();
    return episode;
  }

  function settleSwitchEpisode(episode, nowMs) {
    if (!episode) return null;
    const settledAt = Number(nowMs) || Date.now();
    episode.settled = true;
    episode.settledAt = settledAt;
    return {
      switchId: episode.switchId,
      sessionId: episode.sessionId,
      destructiveWrites: Math.max(0, Number(episode.destructiveWrites) || 0),
      sources: Array.isArray(episode.sources) ? episode.sources.slice() : [],
      deferredRecovery: Array.isArray(episode.deferredRecovery) ? episode.deferredRecovery.slice() : [],
      budgetExceeded: Number(episode.destructiveWrites || 0) > 1,
      durationMs: Math.max(0, settledAt - Number(episode.startedAt || settledAt)),
    };
  }
  // Rate-limited to one/session/5s (mirrors index.html's _sendTerminalBootstrapAttemptClearedDiag).
  function _reportScrollbackElided(session, deps, frame, count) {
    if (!deps || typeof deps.send !== 'function') return;
    const now = Date.now(); const last = Number(session && session._scrollbackElidedDiagAt) || 0;
    if (last && now - last < 5000) return;
    if (session) session._scrollbackElidedDiagAt = now;
    try { deps.send({ type: 'client-diag', id: String((frame && frame.id) || (session && session._id) || ''), event: 'scrollback-elided', details: { count, seq: Number(frame && frame.seq || 0) || 0 } }); } catch (_) { /* expected: diagnostic beacon is best-effort */ }
  }

  function _frameCols(frame) { return Number((frame.surface && frame.surface.cols) || frame.cols || 0); }
  function _frameRows(frame) { return Number((frame.surface && frame.surface.rows) || frame.rows || 0); }

  // Keep patch, skew correction and cursor placement in one write so xterm cannot
  // interleave their parsing; content-v2 also carries cursor visibility.
  function _buildFramePatch(frame, term, session, deps) {
    let out = P.verifyFrame._isContentFrame(frame) ? P.verifyFrame.authoritativeFramePayload(frame) : String(frame.ansiPatch || '');
    if (frame.kind === 'keyframe' && session && session._switchPaintEpisode) {
      noteEpisodePayloadBytes(session._switchPaintEpisode, 'keyframe', out.length);
      noteEpisodeEpoch(session._switchPaintEpisode);
    }
    const c = frame.cursor;
    const placement = skewPlacement(Number(frame.rows) || 0, Number(term.rows) || 0);
    if (placement.action === 'bottom-anchor') {
      const shiftBy = placement.shiftBy;
      const r = reanchorRowPatch(out, shiftBy, term.rows);
      if (r.unparsed) {
        if (typeof deps.onSkewUnplaced === 'function') {
          deps.onSkewUnplaced({ frameRows: Number(frame.rows) || 0, termRows: Number(term.rows) || 0, shiftBy });
        }
      } else {
        out = r.patch;
      }
      if (c && c.row > 0 && c.col > 0) {
        const cursorRow = r.unparsed ? c.row : Math.min(Number(term.rows) || c.row, Math.max(1, c.row - shiftBy));
        out += '\x1b[' + cursorRow + ';' + c.col + 'H';
      }
    } else if (c && c.row > 0 && c.col > 0) {
      out += '\x1b[' + c.row + ';' + c.col + 'H';
    }
    if (P.verifyFrame._isContentFrame(frame) && c) out += c.visible === false ? '\x1b[?25l' : '\x1b[?25h';
    const elidedCount = Math.max(0, Math.floor(Number(frame.scrollbackElidedCount) || 0));
    if (elidedCount > 0) {
      if (!S._hasScrollElisionMarker(out)) out = S.streamScrollElisionRow(elidedCount, Number(term.rows) || 1) + out;
      _reportScrollbackElided(session, deps, frame, elidedCount);
    }
    return out;
  }

  // Track rendered frames and switch settlement; onRendered owns browser receipts.
  function _settleAppliedFrame(session, frame, out, deps) {
    if (session) {
      session._stateSyncLastRenderedSeq = frame.seq;
      session._terminalFrameAppliedAt = Date.now();
      // A monotonic count of
      // changed rows applied so far, read by the wheel forwarder's injected appliedDelta() to
      // measure whether a paced forwarded batch actually caused a repaint (the frameDelta).
      session._stateSyncChangedRowsTotal = (Number(session._stateSyncChangedRowsTotal) || 0)
        + (Array.isArray(frame.changedRows) ? frame.changedRows.length : 0);
    }
    // The first live frame removes the stale paint's "as of" marker.
    if (session && typeof window !== 'undefined' && typeof window._clearStalePaintMarker === 'function') {
      window._clearStalePaintMarker(session, String((frame && frame.id) || ''));
    }
    const ep = session && session._switchPaintEpisode;
    if (ep && !ep.settled && ep.warmSelect === true && ep.epochs > 0) {
      noteEpisodeTtp(ep, Date.now() - ep.startedAt);
      if (typeof window !== 'undefined' && typeof window._settleSwitchPaintEpisode === 'function') {
        window._settleSwitchPaintEpisode(session, 'warm-frame');
      }
    }
    if (deps && typeof deps.onRendered === 'function') {
      try {
        deps.onRendered(frame, out);
      } catch (error) {
        const reportError = typeof deps.reportError === 'function' ? deps.reportError : function () {};
        reportError('state-sync-rendered', error, { seq: Number(frame && frame.seq || 0) });
      }
    }
  }
  function _reportContentMismatch(frame, result, deps) {
    const now = Date.now();
    if (now - S._contentMismatchReportedAt < 5000 || typeof deps.send !== 'function') return;
    S._contentMismatchReportedAt = now;
    deps.send({ type: 'client-diag', id: String(frame.id || ''), event: 'frame-content-mismatch', details: { seq: Number(frame.seq || 0), reason: String(result.reason || '') } });
  }

  function _verifyContentReportOnly(session, term, frame, deps) {
    if (!P.verifyFrame._isContentFrame(frame)) return;
    // Let a synchronous write callback finish committing the accepted tuple first.
    // Verification observes that tuple; it never delays ACK or creates a new owner.
    void Promise.resolve().then(() => {
      const baseline = session?._stateSyncBaseline || null;
      if (session && (!baseline || Number(baseline.seq) !== Number(frame.seq)
          || Number(baseline.gridRevision) !== Number(frame.gridRevision)
          || Number(baseline.surfaceEpoch) !== Number(frame.surface?.epoch || 0)
          || (Number(frame.socketGeneration || 0) > 0
            && Number(baseline.socketGeneration) !== Number(frame.socketGeneration)))) {
        return { ok: true, inconclusive: true, reason: 'superseded-before-verify' };
      }
      return P.verifyFrame.verifyFrameContent(term, frame, {
        cellCodec: deps.cellCodec,
        mutated: () => !!session && session._stateSyncBaseline !== baseline,
      });
    }).then((result) => {
      if (result.inconclusive) return;
      if (result.ok) { if (typeof deps.onContentVerified === 'function') deps.onContentVerified(frame, result); return; }
      if (!result.inconclusive) _reportContentMismatch(frame, result, deps);
    }).catch((error) => {
      const reportError = typeof deps.reportError === 'function' ? deps.reportError : function () {};
      reportError('state-sync-content-verify', error, { seq: Number(frame.seq || 0) });
    });
  }

  // ── whole-surface convergence (the state-sync-whole-surface-convergence design)
  // ─────────────────────────────────────────────────────────────────────────────
  // The per-changed-row verify above is report-only and blind to a row no delta touched (the live
  // incident: a stale composer for minutes). This is the whole-surface counterpart: once the
  // session is QUIET, digest the client's own rows and compare against the frame's `surfaceDigest`.
  // On a mismatch the ONLY recovery is one keyframe request -- no local xterm write, no RIS,
  // no resize -- plus one client-diag naming the rows, rate-limited per session.
  const SURFACE_CONVERGE_QUIET_MS = 400;
  const SURFACE_CONVERGE_MIN_INTERVAL_MS = 5000;

  // Boot flag `window.CTM_STATE_SYNC_SURFACE_CONVERGE`, default ON. `!== false` (never a
  // truthiness test) so an unset/undefined flag on an older page keeps the check on.
  function _surfaceConvergeEnabled() {
    return typeof window === 'undefined' || window.CTM_STATE_SYNC_SURFACE_CONVERGE !== false;
  }

  // A hidden document is skipped -- the box already treats a hidden client as not-watching,
  // and a background tab's buffer is not what "the latest frame is correct" is measured against.
  function _surfaceConvergeVisible() {
    return typeof document === 'undefined' || document.visibilityState !== 'hidden';
  }

  function _surfaceConvergeState(session) {
    if (!session._surfaceConverge) {
      session._surfaceConverge = {
        timer: null,                 // the pending quiet-window timer for THIS session
        lastRequestAt: -Infinity,    // Date.now() of the last mismatch-triggered keyframe request
        lastMismatchDigest: '',      // the frame surfaceDigest that request was about
        keyframeSinceMismatch: false,// a keyframe (baseSeq === 0) has been applied since then
        unconverged: new Set(),      // digests that stayed mismatched through a keyframe
      };
    }
    return session._surfaceConverge;
  }

  // Every gate that decides whether this frame MAY be checked; called at arm time and again
  // when the timer fires, so a frame that changed visibility or started predicting mid-window is
  // re-judged rather than trusted.
  function _surfaceConvergeDue(session, term, frame) {
    if (!session || typeof session !== 'object') return false;
    if (!_surfaceConvergeEnabled() || !_surfaceConvergeVisible()) return false;
    if (!P.verifyFrame._isContentFrame(frame)) return false;                 // a v1/internal frame never opts in
    if (!/^[0-9a-f]{64}$/.test(String((frame && frame.surfaceDigest) || ''))) return false; // an old box carries none
    const surface = (frame && frame.surface) || {};
    if (Number(term && term.cols) !== Number(surface.cols)) return false;
    if (!(Number(term && term.rows) >= Number(surface.rows))) return false;
    return true;
  }

  function _surfaceConvergeSend(deps, payload) {
    if (!deps || typeof deps.send !== 'function') return;
    try {
      deps.send(payload);
    } catch (error) {
      const reportError = typeof deps.reportError === 'function' ? deps.reportError : function () {};
      reportError('state-sync-surface-converge', error, { event: payload.event });
    }
  }

  function _surfaceMismatchDetails(frame, result) {
    const surface = (frame && frame.surface) || {};
    return {
      seq: Number((frame && frame.seq) || 0),
      rows: Number(surface.rows || 0),
      cols: Number(surface.cols || 0),
      rowDigestPrefixes: Array.isArray(result.rowDigestPrefixes) ? result.rowDigestPrefixes : [],
      rowsText: Array.isArray(result.rowsText) ? result.rowsText : [],
    };
  }

  // One mismatch. The report is sent with each request (one per interval; it rate-limits
  // too); the REQUEST is one per session per SURFACE_CONVERGE_MIN_INTERVAL_MS. A
  // mismatch at the SAME digest after a keyframe was applied means the keyframe did not converge:
  // report that ONCE and never request for that digest again.
  function _noteSurfaceMismatch(session, frame, result, deps, state) {
    const digest = String((frame && frame.surfaceDigest) || '');
    if (state.unconverged.has(digest)) return;
    if (state.lastMismatchDigest === digest && state.keyframeSinceMismatch) {
      state.unconverged.add(digest);
      state.keyframeSinceMismatch = false;
      _surfaceConvergeSend(deps, {
        type: 'client-diag',
        id: String((frame && frame.id) || session._id || ''),
        event: 'surface-digest-unconverged',
        details: { seq: Number((frame && frame.seq) || 0), surfaceDigest: digest },
      });
      return;
    }
    const now = Date.now();
    // The report rides with the request it explains (one per interval), so a persistent mismatch
    // while typing cannot flood client-diag with a ~600 B row list every quiet period.
    if (now - state.lastRequestAt < SURFACE_CONVERGE_MIN_INTERVAL_MS) return;
    state.lastRequestAt = now;
    state.lastMismatchDigest = digest;
    state.keyframeSinceMismatch = false;
    if (typeof deps.requestKeyframe === 'function') {
      deps.requestKeyframe('surface-digest-mismatch', { haveSeq: Number((session._stateSyncBaseline || {}).seq || 0) });
    }
    const id = String((frame && frame.id) || session._id || '');
    const details = _surfaceMismatchDetails(frame, result);
    _surfaceConvergeSend(deps, {
      type: 'client-diag',
      id,
      event: 'surface-digest-mismatch',
      details,
    });
    // The SAME row digests as a relayable frame, sent right after the diag above.
    // `client-diag` is recorded on whichever machine owns the browser and is NOT in RELAY_TYPES, so
    // for a session owned by a BOX the row list never leaves the hub. This frame does: the relay
    // forwards it upstream (lib/remote-machine-link.js) and the box that owns the mirror diffs it
    // against its own grid (lib/surface-digest-probe.js), so the record names which side diverged.
    // One per mismatch that sent a diag (same 5 s guard above), same send path, no reply expected.
    _surfaceConvergeSend(deps, {
      type: 'surface-digest-probe',
      id,
      seq: details.seq,
      rows: details.rows,
      cols: details.cols,
      rowDigestPrefixes: details.rowDigestPrefixes,
    });
  }

  async function _runSurfaceConverge(session, term, frame, deps, state) {
    if (!_surfaceConvergeDue(session, term, frame)) return;
    const baseline = session._stateSyncBaseline || null;
    // The same atomicity guard _verifyContentReportOnly uses: a frame applied while the walk is
    // running (commitBaseline replaces the tuple object) makes the digest a MIX of two states --
    // inconclusive, never a mismatch (a mixed read would request a keyframe off a false positive).
    const result = await P.verifyFrame.verifySurfaceDigest(term, frame, {
      cellCodec: deps && deps.cellCodec,
      mutated: () => session._stateSyncBaseline !== baseline,
    });
    if (!result || result.ok !== false) return; // ok, or inconclusive: nothing to report
    _noteSurfaceMismatch(session, frame, result, deps, state);
  }

  // Called from _writeAndComplete's `rendered()`, i.e. once the frame's write has landed.
  // A newer applied frame CANCELS the pending check and re-arms it, so the digest is only ever
  // taken after SURFACE_CONVERGE_QUIET_MS of no applied frames for this session.
  function _scheduleSurfaceConverge(session, term, frame, deps) {
    if (!session || typeof session !== 'object') return false;
    const state = _surfaceConvergeState(session);
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if (!_surfaceConvergeDue(session, term, frame)) return false;
    // Recorded at APPLY time, so a keyframe that arrives between the mismatch and its
    // recurrence is visible to the digest comparison even if no check runs for it.
    if (Number(frame.baseSeq || 0) === 0) state.keyframeSinceMismatch = true;
    state.timer = setTimeout(() => {
      state.timer = null;
      void _runSurfaceConverge(session, term, frame, deps, state).catch((error) => {
        const reportError = deps && typeof deps.reportError === 'function' ? deps.reportError : function () {};
        reportError('state-sync-surface-converge', error, { seq: Number((frame && frame.seq) || 0) });
      });
    }, SURFACE_CONVERGE_QUIET_MS);
    return true;
  }

  // The ack and baseline commit fire synchronously at write ISSUE, never from the write's
  // callback: the server's one-frame-in-flight pipeline waits only on the ack, so a slow or dead
  // xterm write loop must not stall it. commitBaseline stays the ONE writer of
  // `_stateSyncBaseline`. Rendered bookkeeping (onRendered/verify) runs from the
  // write's own callback; content verification is report-only and never gates the ack.
  // Stage reports are observation only: apply-started → ack-sent → rendered for an async write,
  // apply-started → rendered → ack-sent when the callback fires synchronously (mock, no term, or
  // an empty patch). The ack fires exactly once either way.
  function _stage(deps, name, frame) {
    if (typeof deps.onStage !== 'function') return;
    try { deps.onStage(name, Number(frame && frame.seq || 0), frame); } catch (error) {
      if (typeof deps.reportError === 'function') deps.reportError('state-sync-stage', error, { stage: name });
    }
  }
  function _notePainted(session, deps, frame) {
    const guarded = (hook, ...args) => {
      if (typeof deps[hook] !== 'function') return;
      try { deps[hook](...args); } catch (error) {
        if (typeof deps.reportError === 'function') deps.reportError('state-sync-painted', error, { hook, seq: Number(frame && frame.seq || 0) });
      }
    };
    if (frame && frame.paintedInvalid === true && !(session && typeof session === 'object' && S._paintedInvalidReported.has(session))) {
      if (session && typeof session === 'object') S._paintedInvalidReported.add(session);
      guarded('onPaintedInvalid', frame);
    }
    guarded('onPainted', (frame && frame.painted) || null, frame);
  }

  function _writeAndComplete(session, term, frame, out, deps) {
    const applyStartedAt = Date.now();
    const rendered = () => {
      _settleAppliedFrame(session, frame, out, deps);
      _notePainted(session, deps, frame);
      _stage(deps, 'rendered', frame);
      _verifyContentReportOnly(session, term, frame, deps);
      // The whole-surface counterpart, armed on the same rendered() edge. The
      // report-only per-row verify above is untouched (it stays report-only).
      _scheduleSurfaceConverge(session, term, frame, deps);
      // applyFrame success edge -- the same edge that records the 'applied' stage for typing traces
      // (index.html's _stateSyncFrameOnRendered sends the 'applied' receipt). The rollup itself
      // lives in the 01-verify-frame part (this part's IIFE is at its function-size ceiling, and
      // 01 is evaluated before this one -- index.html loads parts/01 before parts/02); the guard
      // keeps the call safe if 01 were ever absent. Report-only: it sits AFTER the delivery
      // bookkeeping above so it can never gate it.
      if (P.verifyFrame && typeof P.verifyFrame._noteFrameApplyRollup === 'function') {
        P.verifyFrame._noteFrameApplyRollup(session, frame, Date.now() - applyStartedAt);
      }
    };
    _stage(deps, 'apply-started', frame);
    if (term && typeof term.write === 'function' && out) {
      if (typeof deps.writeFrame === 'function') deps.writeFrame(out, rendered);
      else S.terminalProjectionWriter.write(term, out, rendered);
    } else {
      rendered();
    }
    if (session) P.verifyFrame.commitBaseline(session, frame);
    if (deps.sendAck) { deps.sendAck(frame.seq); _stage(deps, 'ack-sent', frame); }
  }

  // applyFrame(session, term, frame, deps) — keyframe or baseSeq === lastSeq → one
  // term.write(patch + cursor [+ visibility]), acking when that write lands. Anything else →
  // requestKeyframe, no other state. Dims mismatch resizes/adopts (deps.setDims decides owner vs
  // non-owner) and is NOT a reason to reject the frame. Returns 'apply' | 'request-keyframe'
  // | 'ignore' (malformed frame -- non-numeric seq -- dropped silently, deps.onSkipped never
  // called; a keyframe is never stale, so 'ignore' no longer covers a seq<=baseline
  // check). deps.onSkipped's own gate vocabulary is closed to {request-keyframe, no-term}.
  function applyFrame(session, term, frame, deps) {
    deps = deps || {};
    frame = P.verifyFrame.validateFrameEnvelope(frame);
    const baseline = (session && session._stateSyncBaseline) || null;
    const action = P.verifyFrame.stateSyncFrameAction(baseline, frame);
    if (action === 'ignore') return action;
    if (action === 'request-keyframe') {
      // ONE desync request per (session, committed baseline seq). A pipelined
      // window can leave several base-mismatched deltas in flight after one desync, and every one
      // of them lands here -- only the first asks, and it tells the server the baseline it holds.
      // No timer and no reset hook: the answering keyframe moves baseline.seq, so the next desync
      // carries a different haveSeq and requests on its own. deps.onSkipped still fires per frame.
      const haveSeq = Number(baseline?.seq || 0);
      let requestSent = false;
      let sendOk = false;
      if (!session || session._stateSyncDesyncReqHaveSeq !== haveSeq) {
        if (session) session._stateSyncDesyncReqHaveSeq = haveSeq;
        if (deps.requestKeyframe) {
          // The page's requestKeyframe returns send()'s verdict: false = the socket refused it.
          sendOk = deps.requestKeyframe('desync:base=' + frame.baseSeq + ',have=' + haveSeq, { haveSeq }) === true;
        }
        requestSent = true;
      }
      if (typeof deps.onSkipped === 'function') {
        // Say whether THIS frame asked for a keyframe, whether the socket took the
        // request, and which baseline tuple the client held, so a silent client is distinguishable
        // from a lost signal.
        deps.onSkipped('request-keyframe', frame, {
          requestSent,
          sendOk,
          latchHaveSeq: Number(session?._stateSyncDesyncReqHaveSeq ?? -1),
          have: baseline ? {
            seq: Number(baseline.seq || 0),
            gridRevision: Number(baseline.gridRevision || 0),
            surfaceEpoch: Number(baseline.surfaceEpoch || 0),
            socketGeneration: Number(baseline.socketGeneration || 0),
          } : null,
        });
      }
      return action;
    }
    if (term && (_frameCols(frame) !== Number(term.cols || 0) || _frameRows(frame) !== Number(term.rows || 0))) {
      // Dims mismatch resizes/adopts, it does not reject the frame outright -- EXCEPT
      // geometry ownership (ligand ownership/claims/leases/reassert-vs-tolerate) is explicitly
      // out of scope for this reset and stays exactly as it was: deps.setDims returning
      // true means that KEPT system judged this specific frame unsafe to paint over the current
      // grid (e.g. a resume-stale mirror mid-reclaim) and is already driving the real resize --
      // skip this one frame, ask for a keyframe so the desync doesn't linger, and let the next
      // (post-resize) frame land normally.
      if (deps.setDims && deps.setDims(_frameCols(frame), _frameRows(frame)) === true) {
        if (deps.requestKeyframe) deps.requestKeyframe('dims-skip:seq=' + frame.seq);
        // A dims-in-flight skip is a request-keyframe gate, not its own label.
        // A dims-skip always requests and never consults the desync latch, so the
        // beacon carries a fixed info (no baseline tuple is involved in this decision).
        if (typeof deps.onSkipped === 'function') deps.onSkipped('request-keyframe', frame, { requestSent: true, sendOk: null, latchHaveSeq: -1, have: null });
        return 'request-keyframe';
      }
    }
    if (P.verifyFrame._isContentFrame(frame) && session) session._mouse = (frame.surface && frame.surface.mouse) || null;
    const out = _buildFramePatch(frame, term, session, deps);
    _writeAndComplete(session, term, frame, out, deps);
    return action;
  }

  // handleFrame(session, term, frame, deps) — the transport-independent part of the frame handler:
  // receipt stamp → applyFrame → kept bookkeeping hooks, all via deps so this stays testable without
  // browser globals (window.send, state.sessions, ClientHealth, ...), which the real caller
  // (public/index.html's onStateSyncFrame) closes over in its deps.
  function handleFrame(session, term, frame, deps) {
    deps = deps || {};
    if (typeof deps.onReceipt === 'function') deps.onReceipt(frame);
    _stage(deps, 'received', frame);
    const action = applyFrame(session, term, frame, deps);
    if (typeof deps.onSettled === 'function') deps.onSettled(action, frame);
    return action;
  }
C.parts.noteEpisode = { isEnabled, sanitizeTerminalDraft, reassertDimsDecision, orphanRowsToClear, toleratedRowsMismatchAction, growExposedRowsClear, skewPlacement, stripWrapPrefix, reanchorRowPatch, frameRenderedProductive, createPaintedReceiptCoalescer, queuePaintReceiptCandidate, forcedReadyTupleActive, frameApplyTimeoutDecision, beginSwitchEpisode, noteEpisodeEpoch, noteEpisodePlan, noteEpisodePayloadBytes, noteEpisodeDiscardedBytes, noteEpisodeRepaint, noteEpisodeTtp, noteEpisodeHotPath, buildSwitchEpisodeSummary, switchEpisodeRecoveryDecision, noteDestructiveWrite, settleSwitchEpisode, _reportScrollbackElided, _frameCols, _frameRows, _buildFramePatch, _settleAppliedFrame, _reportContentMismatch, _verifyContentReportOnly, _scheduleSurfaceConverge, SURFACE_CONVERGE_QUIET_MS, SURFACE_CONVERGE_MIN_INTERVAL_MS, _stage, _notePainted, _writeAndComplete, applyFrame, handleFrame };
})(globalThis.__StateSyncClientCore);
