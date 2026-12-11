// Client-side terminal render self-evaluation + minimal self-correction.
//
// Layer A — content correctness: compute the SAME fingerprint as the server
// (lib/terminal-fingerprint.js) over the client's xterm visible grid; on mismatch
// the client render content has diverged -> request a single `reconcile`.
// Layer B — render correctness (buffer right, pixels stale): handled by the wiring
// (visibilitychange / WebGL context-loss -> force repaint); this module just exposes
// the decision logic + fingerprint.
//
// IMPORTANT: this is the browser MIRROR of lib/terminal-fingerprint.js. The two MUST
// stay byte-identical (FNV-1a, same header format, same /\s+$/ trim, EMPTY sentinel)
// or fingerprints diverge and the client reconciles forever. terminal-reconciler.test.js
// asserts parity against the lib version.
(function (global) {
  'use strict';

  var FNV_OFFSET = 0x811c9dc5, FNV_PRIME = 0x01000193, EMPTY_FINGERPRINT = '0:empty';
  // Bounded recent-scrollback window folded into the content fingerprint (in-place stranded
  // fragments leave the viewport + row count unchanged). MUST match the server
  // (lib/headless-term-service.js SCROLLBACK_FP_TAIL_ROWS) or fingerprints diverge.
  var SCROLLBACK_FP_TAIL_ROWS = 256;
  function fnv1a(str, seed) {
    var h = seed >>> 0;
    for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, FNV_PRIME); }
    return h >>> 0;
  }
  // IMPORTANT: keep byte-identical to lib/terminal-fingerprint.js fingerprintRows.
  function fingerprintRows(rowStrings, meta) {
    var cols = Number(meta && meta.cols) || 0, rows = Number(meta && meta.rows) || 0;
    var scrollbackLen = Number(meta && meta.scrollbackLen) || 0;
    var tail = (meta && Object.prototype.toString.call(meta.scrollbackTail) === '[object Array]') ? meta.scrollbackTail : null;
    var tailLen = tail ? tail.length : 0;
    var h = FNV_OFFSET, nonEmpty = false;
    h = fnv1a(cols + 'x' + rows + '|' + scrollbackLen + '|' + tailLen + '\n', h);
    for (var i = 0; i < rowStrings.length; i++) {
      var t = String(rowStrings[i] == null ? '' : rowStrings[i]).replace(/\s+$/, '');
      if (t.length) nonEmpty = true;
      h = fnv1a(i + ':' + t + '\n', h);
    }
    for (var j = 0; j < tailLen; j++) {
      var st = String(tail[j] == null ? '' : tail[j]).replace(/\s+$/, '');
      if (st.length) nonEmpty = true;
      h = fnv1a('s' + j + ':' + st + '\n', h);
    }
    return nonEmpty ? (cols + 'x' + rows + ':' + h.toString(16)) : EMPTY_FINGERPRINT;
  }

  // Read the visible grid (+ bounded recent-scrollback tail) out of an xterm Terminal instance.
  function clientVisibleRows(term) {
    var buf = term.buffer && term.buffer.active;
    if (!buf) return { rows: [], cols: term.cols, rowCount: term.rows, scrollbackLen: 0, scrollbackTail: [] };
    var rowStrings = [];
    var base = buf.viewportY;
    for (var i = 0; i < term.rows; i++) {
      var line = buf.getLine(base + i);
      rowStrings.push(line ? line.translateToString(true) : '');
    }
    // Bounded recent-scrollback tail (rows just above the viewport), matching the server window.
    var tail = [];
    var tailStart = Math.max(0, base - SCROLLBACK_FP_TAIL_ROWS);
    for (var k = tailStart; k < base; k++) {
      var tl = buf.getLine(k);
      tail.push(tl ? tl.translateToString(true) : '');
    }
    return {
      rows: rowStrings,
      cols: term.cols,
      rowCount: term.rows,
      scrollbackLen: Math.max(0, buf.length - term.rows),
      scrollbackTail: tail,
    };
  }

  function clientFingerprint(term) {
    var v = clientVisibleRows(term);
    return fingerprintRows(v.rows, { cols: v.cols, rows: v.rowCount, scrollbackLen: v.scrollbackLen, scrollbackTail: v.scrollbackTail });
  }

  // Decide what to do given the server's authoritative fp/seq and local state.
  // opts: { userEditingWithFocus, localSeq, serverSeq, pendingWrites, serverFp, clientFp }
  // Returns 'ok' | 'reconcile' | 'defer'.
  //   defer    — transient mismatch is expected (user typing w/ focus, not caught up,
  //              or writes still draining); do nothing.
  //   ok       — fingerprints match; client render is correct.
  //   reconcile— caught up and quiescent but fingerprints differ -> request resync.
  // The `stalledBehind` override
  // (two self-check ticks with no localSeq progress => "the server is behind, reconcile anyway")
  // is deleted with the timer that set it -- a client that is behind always defers.
  function decide(opts) {
    if (opts.userEditingWithFocus) return 'defer';
    if (Number(opts.pendingWrites) > 0) return 'defer';
    // Lifecycle gate (the flash fix): the seq is "<outputBytes>:<lifecycle>". A
    // resume/restart bumps the lifecycle. If the server's last heartbeat fingerprint
    // is from a DIFFERENT lifecycle than the client's current one, that fp is a dead
    // signal — it can NEVER match the live buffer, so an fp compare would diverge
    // forever and the self-check would reconcile every tick (the measured cause of
    // persistent flashing on Claude/Cursor/idle TUI sessions: localSeq …:14 vs a
    // frozen serverSeq …:13). Defer until a fresh same-lifecycle heartbeat arrives
    // (the server now emits one on a lifecycle bump).
    var pl = parseSeq(opts.localSeq), ps = parseSeq(opts.serverSeq);
    if (pl.life !== ps.life) return 'defer';
    if (seqLess(opts.localSeq, opts.serverSeq)) return 'defer';
    if (opts.serverFp === opts.clientFp) return 'ok';
    return 'reconcile';
  }

  // Codex idle-frame repair policy.
  //
  // A plain `reconcile` re-serializes the server's headless terminal, which mirrors
  // Codex's UN-SETTLED final-frame bytes verbatim. So for a stale Codex idle frame a
  // reconcile is structurally incapable of fixing it (both sides hold the same
  // un-settled grid) AND, worse, it reverts a user's manual reflow back to that grid
  // — the "reflow fixes it, then it reverts" class. Only a redraw-reflow (a PTY
  // SIGWINCH nudge that makes Codex repaint its settled frame from its own source
  // state) can actually settle it.
  //
  // So when a diverged+quiescent Codex session reaches this path we drive a
  // redraw-reflow instead of a reconcile, rate-limited by cooldownMs. Inside the
  // cooldown we return 'skip' — deliberately doing NOTHING rather than firing a plain
  // reconcile, so a stale headless serialize can never revert the just-settled frame.
  //
  // failStreak: consecutive reflows that did NOT converge THIS SAME divergence pair
  // (the caller resets it on a converged 'ok' or a new fingerprint pair). Each one doubles
  // the effective cooldown, capped at maxCooldownMs — a reflow is a full-TUI repaint the
  // user SEES, so an unconvergeable divergence must back off instead of flashing at every
  // base-cooldown expiry forever. The cooldown is pair-aware: a stale cooldown from a prior
  // client/server fingerprint pair must not block a newly-bad frame, or the session stays
  // broken until activation bypasses the cooldown.
  // opts: { now, lastReflowAt, cooldownMs, failStreak, maxCooldownMs, currentKey, lastKey }.
  // Returns 'reflow' | 'skip'.
  function codexReconcileAction(opts) {
    var now = Number(opts && opts.now) || 0;
    var cooldownMs = Number(opts && opts.cooldownMs) || 12000;
    var lastReflowAt = Number(opts && opts.lastReflowAt) || 0;
    var failStreak = Math.max(0, Number(opts && opts.failStreak) || 0);
    var maxCooldownMs = Number(opts && opts.maxCooldownMs) || 0;
    var currentKey = opts && opts.currentKey != null ? String(opts.currentKey) : '';
    var lastKey = opts && opts.lastKey != null ? String(opts.lastKey) : '';
    if (lastReflowAt && currentKey && lastKey && currentKey !== lastKey) return 'reflow';
    var effectiveCooldownMs = cooldownMs * Math.pow(2, Math.min(failStreak, 30));
    if (maxCooldownMs > 0 && effectiveCooldownMs > maxCooldownMs) effectiveCooldownMs = maxCooldownMs;
    if (lastReflowAt && now - lastReflowAt < effectiveCooldownMs) return 'skip';
    return 'reflow';
  }

  // When classifyChurn has declared a non-Codex flash loop, decide how to break it.
  // A forced redraw-reflow SIGWINCHes the PTY so it repaints from source. On Claude that
  // re-emits the just-finished transcript into the MAIN scrollback (Claude's conversation
  // is not a contained alt-screen) — the recurring "duplicate scrollback / sudden flash"
  // on an idle session. Per the redraw contract, a Claude redraw is only justified by
  // REAL garble (a stranded right-edge fragment). A benign Claude flash loop (no garble)
  // is an unconvergeable serializer round-trip artifact between the server @xterm/headless
  // (raw stream) and the client xterm (snapshot-applied): a redraw CANNOT converge it and
  // only dumps scrollback every backoff cycle, so we 'give-up' (memoize + stop reconciling
  // that exact frame until new output changes the fingerprint). Other providers keep the
  // forced redraw heal.
  //
  // opts: { provider, hasGarble }. Returns 'give-up' or 'redraw'.
  function flashHealAction(opts) {
    var provider = opts && opts.provider;
    var hasGarble = !!(opts && opts.hasGarble);
    if (provider === 'claude' && !hasGarble) return 'give-up';
    return 'redraw';
  }

  // Confirmed-STABLE authoritative-divergence policy for the Claude composer/frame.
  //
  // The narrow stranded-right-edge detector (_claudeViewportHasStrandedRightFragment)
  // only catches one garble shape. Many "wired state" composer frames are a clean-but-
  // STALE client frame while the server's headless terminal holds the correct one — they
  // never match that pattern, so the mid-typing redraw never fires and the band stays
  // garbled until a manual reflow. This policy detects that class directly from the
  // authoritative fingerprint divergence (server fp != client fp at matching dims) and
  // routes it to the SAME draft-preserving SIGWINCH redraw the viewport-garble path uses.
  //
  // The discriminator vs ACTIVE TYPING: a real stuck frame is a STABLE mismatch — neither
  // fingerprint moves. Every keystroke changes clientFp, and the keystroke->PTY-echo
  // roundtrip changes serverFp on the next heartbeat, so either side moving re-ARMS the
  // window. Only a pair that disagrees yet holds steady past windowMs is genuine garble.
  // Keyed on the {client,server} PAIR (not a lone timestamp) so any change resets it,
  // mirroring _reconcileConfirmAction's arm/wait/fire shape.
  //
  // opts: { now, clientFp, serverFp, dimsMatch, prev: {client,server,since}|null, windowMs }.
  // Returns { action: 'clear'|'arm'|'wait'|'fire', since }.
  //   clear — no actionable divergence (fps equal/missing or dims mismatch): drop the memo.
  //   arm   — first sighting of THIS exact pair: record {client,server,since:now}.
  //   wait  — same pair, window not yet elapsed.
  //   fire  — same pair persisted >= windowMs: caller drives the redraw.
  function claudeStableDivergeAction(opts) {
    var now = Number(opts && opts.now) || 0;
    var windowMs = Number(opts && opts.windowMs) || 1800;
    var clientFp = opts && opts.clientFp;
    var serverFp = opts && opts.serverFp;
    var prev = opts && opts.prev;
    if (!opts || !opts.dimsMatch || clientFp == null || serverFp == null || clientFp === serverFp) {
      return { action: 'clear', since: 0 };
    }
    if (!prev || prev.client !== clientFp || prev.server !== serverFp || !prev.since) {
      return { action: 'arm', since: now };
    }
    if (now - prev.since < windowMs) return { action: 'wait', since: prev.since };
    return { action: 'fire', since: prev.since };
  }

  // Flash detection: is the active session stuck in a non-converging reconcile loop?
  //
  // The 3s self-check re-runs decide() on the idle active session. If the client/server
  // fingerprints diverge for a reason a plain `reconcile` can't fix (the snapshot is
  // re-serialized from the same diverged headless grid, or onSnapshot rejects it as a
  // routine-clean/render-health regression), decide() returns 'reconcile' every tick and
  // the screen flashes once per debounce window forever — until the user switches tab
  // away+back. `events` is a rolling list of NON-CONVERGING reconcile timestamps (the
  // caller only records a reconcile that produced no localSeq progress and left the
  // fingerprint diverged/rejected). When enough pile up inside the window, we declare a
  // flash loop so the caller can break it and escalate to a forced redraw-reflow (the
  // convergent recovery the Codex idle path already uses) instead of looping.
  //
  // opts: { now, windowMs, threshold }. Returns { flashing, count, windowMs }.
  function classifyChurn(events, opts) {
    var now = Number(opts && opts.now) || 0;
    var windowMs = Number(opts && opts.windowMs) || 15000;
    var threshold = Number(opts && opts.threshold) || 3;
    var count = 0;
    var list = events || [];
    for (var i = 0; i < list.length; i++) {
      if (now - Number(list[i]) <= windowMs) count++;
    }
    return { flashing: count >= threshold, count: count, windowMs: windowMs };
  }

  // Should the client adopt the server's heartbeat lifecycle into its own localSeq?
  //
  // The client's localSeq only advances from OUTPUT frames. A status change
  // (idle / waiting-for-input) bumps the server's terminal lifecycle and emits a
  // fresh heartbeat at the new lifecycle, but carries NO new output bytes — so the
  // client is stranded a lifecycle behind with nothing to catch it up. decide()'s
  // lifecycle gate then defers forever and the idle self-heal never fires (a real
  // bug: an idle session that suffers buffer corruption can't recover).
  //
  // When the heartbeat is a PURE lifecycle bump — server lifecycle is HIGHER but the
  // byte count is IDENTICAL — the client is genuinely current on content (no output
  // it hasn't seen), so it can safely adopt the server's lifecycle and let a normal
  // same-lifecycle fp compare run. This is the INVERSE of the flash bug (client
  // AHEAD by a lifecycle, where the server fp is dead and must never reconcile);
  // there server.life < local.life so this returns false. It also returns false when
  // byte counts differ (client is genuinely behind on output and should wait for the
  // frames, which will carry the new lifecycle themselves).
  //
  // opts.frameOwned relaxes the byte-identity check for a state-sync frame-owned viewport.
  // There, raw 'output' sends are suppressed (state-sync frames are the only render path),
  // so localSeq's byte count never advances and can never equal the server's live byte
  // counter — the byte-identity proxy this function normally uses to prove "client is
  // current on content" would starve forever. A frame that just APPLIED is itself direct
  // proof of content currency (state-sync's own baseSeq ack chain guarantees it), a
  // stronger signal than byte-identity, so the caller (a frame-apply hook) may pass
  // frameOwned:true to adopt on lifecycle alone. Still never adopts BACKWARD/no-op
  // (ps.life > pl.life is required first) — this only ever moves localSeq's lifecycle
  // forward to a lifecycle the server has actually reached.
  function shouldAdoptServerLifecycle(localSeq, serverSeq, opts) {
    var pl = parseSeq(localSeq), ps = parseSeq(serverSeq);
    if (ps.life <= pl.life) return false;
    if (opts && opts.frameOwned) return true;
    return ps.bytes === pl.bytes;
  }

  // seq is "<outputBytes>:<lifecycle>". a < b if lifecycle is older, or same lifecycle
  // and fewer output bytes. Returns true when `a` is strictly behind `b`.
  function seqLess(a, b) {
    var pa = parseSeq(a), pb = parseSeq(b);
    if (pa.life !== pb.life) return pa.life < pb.life;
    return pa.bytes < pb.bytes;
  }
  function parseSeq(s) {
    var str = String(s == null ? '' : s);
    var idx = str.indexOf(':');
    if (idx < 0) return { bytes: Number(str) || 0, life: 0 };
    return { bytes: Number(str.slice(0, idx)) || 0, life: Number(str.slice(idx + 1)) || 0 };
  }

  global.TerminalReconciler = {
    fingerprintRows: fingerprintRows,
    clientFingerprint: clientFingerprint,
    clientVisibleRows: clientVisibleRows,
    decide: decide,
    codexReconcileAction: codexReconcileAction,
    flashHealAction: flashHealAction,
    claudeStableDivergeAction: claudeStableDivergeAction,
    classifyChurn: classifyChurn,
    shouldAdoptServerLifecycle: shouldAdoptServerLifecycle,
    seqLess: seqLess,
    EMPTY_FINGERPRINT: EMPTY_FINGERPRINT,
  };
})(typeof window !== 'undefined' ? window : globalThis);
