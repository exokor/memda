const S = require('../state');
const functions1 = require('./01-functions');
const functions2 = require('./02-functions');
const { dropNormalUnderLiveAlt } = require('../../restore-seed-modes');
const HEADLESS_VIEWPORT_CONTRACT_VERSION = 2;
const DIRECT_APPROVAL_SCAN_INTERVAL_MS = 150;
const WAIT_HINT_INTERVAL_MS = 150;
const APPROVAL_SCROLLBACK_ROWS = 80;



async function handleMessage(msg) {
  switch (msg.type) {
    case 'create': {
      S._recentlyDestroyedSessions.delete(String(msg.sessionId || ''));
      functions1.getOrCreate(msg.sessionId, msg.cols, msg.rows, msg.outputEpoch);
      // Viewer seeding is a per-socket 'view' declaration relayed via case
      // 'set-viewing' below -- there is no pending-keyframe registry left to replay: a
      // keyframe request that arrives before 'create' is simply unknown-session (see case
      // 'keyframe-req'), and the client's own retry lands after 'set-viewing' forces one.
      break;
    }

    case 'feed': {
      // Feed data into the headless terminal buffer. Two modes:
      //
      // 1. Direct feed (no requestId): from PTY onData — keeps headless terminal
      //    current for snapshots. Also runs lightweight approval detection and sends
      //    an immediate 'approval-alert' if found. This catches prompts the instant
      //    they render, regardless of main-thread CPU load or throttle state.
      //
      // 2. Throttled feed (has requestId): from the approval engine's recheck cycle.
      //    Sends full feed-result with hasApproval flag. Acts as safety-net fallback
      //    for prompts missed by the direct-feed path (e.g. multi-chunk rendering).
      // Ids ride 'note-input' (see that case below), not this op --
      // 'note-input' is the op that reaches both transports for every keystroke, while a
      // pool-hosted session's 'feed' never leaves that child process. 'note-input' merges onto
      // `state.pendingTypingInteractionIds` and arms `typingIdsAwaitingFeed`; stamp
      // `worker-received` for whatever's pending on the FIRST non-seed feed since the last
      // note-input, then disarm so an unrelated later feed doesn't re-stamp.
      if (msg.seed !== true) {
        const feedEntry = functions1.getOrCreate(msg.sessionId);
        if (feedEntry.state.typingIdsAwaitingFeed && feedEntry.state.pendingTypingInteractionIds.length) {
          feedEntry.state.typingIdsAwaitingFeed = false;
          functions1._noteWorkerTypingStage(msg.sessionId, feedEntry.state.pendingTypingInteractionIds, 'worker-received');
          // The SAME ids, in
          // the same call pattern, gain a second stamp at the instant the host's mirror-feed
          // coalescer took the batch in (`hostReceivedAt`, carried from the deliver callback) --
          // 'worker-received' above is the parse leg, this one is the host's receipt leg, and the
          // delta between them is what there is to measure. Only a finite host time stamps
          // anything: a sender that predates the field leaves the stage absent, never at 0.
          if (Number.isFinite(msg.hostReceivedAt)) {
            functions1._noteWorkerTypingStage(
              msg.sessionId, feedEntry.state.pendingTypingInteractionIds, 'host-pty-data',
              { at: msg.hostReceivedAt },
            );
          }
        }
      }
      const byteCount = Buffer.byteLength(String(msg.data || ''));
      // Rebase before enqueueWrite; if capture advanced, suppress rather than corrupt row identity.
      let feedSeedAligned = msg.seedAligned === true;
      if (msg.seed === true && feedSeedAligned && Number.isFinite(msg.forwardDriftSeamRow)) {
        const rebased = functions1.getOrCreate(msg.sessionId).captureHandle?.setForwardDriftSeamRow(msg.forwardDriftSeamRow);
        if (rebased === false) feedSeedAligned = false;
      }
      await functions1.enqueueWrite(msg.sessionId, msg.data, {
        seed: msg.seed === true,
        // server.js's _hydrateRestoredScrollbackInBackground stamps every
        // feed message of a verified-aligned replay with seedAligned:true.
        seedAligned: feedSeedAligned,
        onApplied: (entry) => {
          entry.state.mutationSeq += 1;
          entry.state.lastFeedAt = Date.now();
          if (msg.seed === true) {
            entry.state.seedBytes += byteCount;
            functions1._ensureLiveEvidenceTerm(entry);
            return;
          }
          // The xterm write callback for THIS feed -- exactly where
          // `mirror-written` belongs.
          functions1._noteWorkerTypingStagePending(msg.sessionId, entry, 'mirror-written');
          // Per-key shadow echo matchers -- see lib/typing-worker-stages.js.
          S._typingWorkerStages.matchEchoPredictions(functions1.postTransport, msg.sessionId, entry, msg.data);
          entry.state.liveOutputSeq += 1;
          entry.state.liveBytesSinceSeed += byteCount;
          if (entry.state.pendingInputSeq > entry.state.echoedThroughInputSeq) {
            const blockedSeq = Number(entry.state.pendingInputBlockedBySyncSeq || 0);
            if (blockedSeq > entry.state.echoedThroughInputSeq) {
              // Input accepted while an older DEC-2026 transaction was already open cannot be
              // present in that transaction's closing bytes. Clear the fence when the old frame
              // closes, but require one later feed before claiming an authoritative echo.
              if (!functions1._stateSyncSynchronizedOutputOpen(msg.sessionId)) {
                entry.state.pendingInputBlockedBySyncSeq = 0;
              }
            } else {
              entry.state.echoedThroughInputSeq = entry.state.pendingInputSeq;
            }
          }
        },
      });

      const entry = S.terminals.get(msg.sessionId);
      if (!entry) break;
      if (msg.seed !== true && (entry.state.seedBytes > 0 || entry.liveEvidenceTerm)) {
        await functions1._writeLiveEvidence(entry, msg.data);
      }

      // Phase 1: track cursor/output movement for temporal gating below.
      // Called for BOTH direct-feed and throttled-feed so state is always fresh.
      functions1._trackCursor(entry);

      // Restored scrollback is display state, never evidence that the provider is
      // currently waiting for input. Preserve the request/response contract for
      // callers that use a seeded feed as a write barrier, but do not run either
      // approval detector against those pixels.
      if (msg.seed === true && msg.requestId != null) {
        S.postMessage({
          type: 'feed-result',
          sessionId: msg.sessionId,
          requestId: msg.requestId,
          hasApproval: false,
          providerId: null,
          text: null,
          rawDetected: false,
          hintDetected: false,
          rawText: null,
          debugLines: [],
          gateReason: 'seed_not_authority',
        });
      }
      if (msg.seed === true) break;

      if (msg.requestId == null) {
        // Direct feed — run real-time approval detection.
        if (!functions1._approvalOutputHasHint(msg.data)) break;
        const now = Date.now();
        // A wait-hint goes to the server before any widget gate: it only asks the server to look at this session's screen.
        if (!entry.state.nextWaitHintAt || now >= entry.state.nextWaitHintAt) {
          entry.state.nextWaitHintAt = now + WAIT_HINT_INTERVAL_MS;
          S.postMessage({ type: 'wait-hint', sessionId: msg.sessionId });
        }
        if (entry.state.nextDirectApprovalScanAt && now < entry.state.nextDirectApprovalScanAt) break;
        entry.state.nextDirectApprovalScanAt = now + DIRECT_APPROVAL_SCAN_INTERVAL_MS;
        const text = functions1.getVisibleText(entry.term);
        const { detected, providerId } = S.detectApprovalWithProvider(text);
        if (!detected) break;
        // Phase 1/2/3 gates — see _gateApproval for reasoning.
        const gate = S.approvalTrailingRecheck.evaluate(msg.sessionId, entry, text, {
          source: 'realtime', providerId, logMiss: true,
        });
        if (!gate.ok) break;
        S.postMessage({
          type: 'approval-alert',
          sessionId: msg.sessionId,
          providerId,
          text,
        });
        break;
      }

      // Throttled recheck path (safety net)
      const text = functions1.getVisibleText(entry.term);
      const { detected: hasApprovalRaw, providerId } = S.detectApprovalWithProvider(text);
      const hintDetected = functions1._approvalOutputHasHint(text);
      // Apply same gating to the throttled path — hasApproval reflects gated decision.
      let gatedApproval = hasApprovalRaw;
      let gateReason = null;
      if (hasApprovalRaw) {
        const gate = S.approvalTrailingRecheck.evaluate(msg.sessionId, entry, text);
        if (!gate.ok) { gatedApproval = false; gateReason = gate.reason; }
      }
      const debugLines = functions1._debugLinesFromText(text);

      S.postMessage({
        type: 'feed-result',
        sessionId: msg.sessionId,
        requestId: msg.requestId,
        hasApproval: gatedApproval,
        providerId,
        text: gatedApproval ? text : null,
        rawDetected: hasApprovalRaw,
        hintDetected,
        rawText: hasApprovalRaw || hintDetected ? text : null,
        debugLines,
        gateReason,
      });
      break;
    }

    case 'note-input': {
      const entry = S.terminals.get(msg.sessionId);
      if (!entry) break;
      // Belt-and-
      // braces guard -- server.js's mouse branch never posts 'note-input' at all, so this
      // never fires today, but it stops a future poster from arming the keystroke hold for mouse.
      if (msg.mouseOnly === true) break;
      const inputSeq = Math.max(0, Number(msg.inputSeq) || 0);
      if (inputSeq > entry.state.pendingInputSeq) {
        entry.state.pendingInputSeq = inputSeq;
        entry.state.lastUserInputAt = S._stateSyncClock.now(); // same clock as the input-priority hold read in _stateSyncOnMirrorWrite
        if (functions1._stateSyncSynchronizedOutputOpen(msg.sessionId)) {
          entry.state.pendingInputBlockedBySyncSeq = inputSeq;
        }
      }
      // 'note-input' is the op that reaches BOTH transports for
      // every keystroke (HeadlessTerminalRouter.postMessage, lib/session-host-manager.js
      // :1815-1834, forwards by sessionId to the pool host when one owns the session, else the
      // legacy worker thread) -- carry the pending typing-interaction ids here, not on 'feed'.
      // The pending-id merge above moved into armEchoPrediction, which also arms
      // this keystroke's shadow echo prediction when the message carries one.
      S._typingWorkerStages.armEchoPrediction(entry, msg);
      break;
    }

    case 'recheck': {
      // Re-evaluate current screen without feeding new data
      const entry = S.terminals.get(msg.sessionId);
      if (!entry) {
        // Send empty result so main thread's _workerPending gets cleared
        if (msg.requestId != null) {
          S.postMessage({
            type: 'feed-result', sessionId: msg.sessionId,
            requestId: msg.requestId, hasApproval: false, providerId: null, text: null,
            rawDetected: false, rawText: null, debugLines: [],
          });
        }
        break;
      }
      // Wait for any pending writes to complete (bounded — do not hang forever
      // on a stuck write queue)
      await functions1._awaitQueueBounded(msg.sessionId);

      const text = functions1.getVisibleText(entry.term);
      const { detected: hasApprovalRaw, providerId } = S.detectApprovalWithProvider(text);
      const hintDetected = functions1._approvalOutputHasHint(text);
      // Apply full gating on recheck too (structural + cooldown).
      // Temporal gate is skipped here because recheck fires without fresh
      // output — the structural widget validator is the primary signal.
      let hasApproval = hasApprovalRaw;
      let gateReason = null;
      if (hasApprovalRaw) {
        const gate = S.approvalTrailingRecheck.evaluate(msg.sessionId, entry, text);
        if (!gate.ok) { hasApproval = false; gateReason = gate.reason; }
      }
      const debugLines = functions1._debugLinesFromText(text);

      S.postMessage({
        type: 'feed-result',
        sessionId: msg.sessionId,
        requestId: msg.requestId,
        hasApproval,
        providerId,
        text: hasApproval ? text : null,
        rawDetected: hasApprovalRaw,
        hintDetected,
        rawText: hasApprovalRaw || hintDetected ? text : null,
        debugLines,
        gateReason,
      });
      break;
    }

    case 'verify-start': {
      // Phase 3: main thread just wrote a keystroke. Enter verification
      // window — skip all approval detection until verify-end or window expires.
      const entry = S.terminals.get(msg.sessionId);
      if (!entry) break;
      S.approvalTrailingRecheck.verifyStarted(msg.sessionId, entry, msg.windowMs);
      break;
    }

    case 'verify-end': {
      // Phase 3: main thread observed outcome. If verification failed
      // (the keystroke produced no state transition), enter cooldown.
      const entry = S.terminals.get(msg.sessionId);
      if (!entry) break;
      S.approvalTrailingRecheck.verifyEnded(msg.sessionId, entry, msg.failed, S.VERIFY_FAIL_COOLDOWN_MS);
      break;
    }

    case 'resize': {
      const entry = S.terminals.get(msg.sessionId);
      if (!entry) break;
      // Repaint-nudge bracketing: 'enter' (resize to cols-1) suppresses frames so the transient dim is
      // never advertised; 'exit' (restore to cols) lifts suppression BEFORE the keyframe so the client
      // re-syncs at the correct restored dims. (Mark before the resize so the suppression check sees it.)
      // The SAME bracket is the painted-row recorder's gate -- a nudge is not a real width
      // change, so the recorder must not seal two `cols` stretches and re-stamp live rows across it. An `exit`
      // with no open bracket leaves the gate null (nothing was opened).
      if (msg.nudge === 'enter') entry.paintedNudge = { phase: 'open', at: Date.now(), writes: 0 };
      else if (msg.nudge === 'exit' && entry.paintedNudge) entry.paintedNudge = { phase: 'exit', at: Date.now(), writes: 0 };
      if (msg.nudge === 'enter') functions1._stateSyncNudgeEnter(msg.sessionId);
      else if (msg.nudge === 'exit') functions1._stateSyncNudgeExit(msg.sessionId);
      const dimsChanged = entry.term.cols !== msg.cols || entry.term.rows !== msg.rows;
      if (dimsChanged) entry.term.resize(msg.cols, msg.rows);
      if (dimsChanged && entry.liveEvidenceTerm) entry.liveEvidenceTerm.resize(msg.cols, msg.rows);
      // A resize-origin keyframe uses the same trailing frame-rate gate as mirror writes. Calling
      // onKeyframeReq here bypassed that gate and turned repeated resize messages into an idle-session
      // keyframe storm. Dimension change detection still makes the settled emit a baseSeq:0 frame.
      if (dimsChanged && S._stateSyncEmitter && entry && !functions1._stateSyncFramesSuppressed(msg.sessionId)) {
        functions1._stateSyncOnMirrorWrite(msg.sessionId, 0);
      }
      break;
    }

    // Option B: bottom-anchor clamp. The main thread sets this to the held primary SHRINK target while a
    // rows-only resize is deferred mid-stream, so extractGrid emits only the bottom N viewport rows (the
    // agent's composer stays inside the frame instead of CUP-clamping blank onto a shorter client). rows<=0
    // clears it. The emitted grid SHAPE changes, so force a clean keyframe on any change (diffing a
    // bottom-anchored grid against a top-anchored acked grid would smear the transition).
    case 'set-emit-clamp': {
      const entry = S.terminals.get(msg.sessionId);
      if (!entry) break;
      const next = Math.max(0, Number(msg.rows) || 0);
      if (Number(entry.emitClampRows || 0) === next) break; // no change → no keyframe churn
      entry.emitClampRows = next;
      if (S._stateSyncEmitter && !functions1._stateSyncFramesSuppressed(msg.sessionId)) {
        S._stateSyncEmitter.forceKeyframeAll(msg.sessionId, {}); // Force every delivery, no shared rewind
      }
      break;
    }

    // Option B: client confirmed it applied frame `seq` (no-op when state-sync is off).
    case 'ack': {
      if (S._stateSyncEmitter && S.terminals.has(msg.sessionId)) {
        // Delivery-path reset: the server's ack relay is now plain --
        // {type:'ack', sessionId, clientId, socketGeneration, seq}, no proof fields -- and
        // onAck itself only ever checked "seq === inFlightSeq", so the proof
        // construction this used to forward is deleted along with the sender.
        // Mid ?2026 sync block: advance the diff base but HOLD the catch-up frame -- it would ship
        // the TUI's torn mid-redraw state. The held-emit retry ships it once the block closes.
        const holdCatchUp = functions1._stateSyncMidSyncHold(msg.sessionId);
        S._stateSyncEmitter.onAck(msg.sessionId, Number(msg.seq || 0), {
          clientId: msg.clientId || '', socketGeneration: Number(msg.socketGeneration || 0),
          holdCatchUp,
          // The main process measured this ack's main-side round trip on the ledger's
          // own sentAt; -1 when it had no evidence. Report-only, forwarded to the typing trace.
          mainRttMs: Number.isFinite(Number(msg.mainRttMs)) ? Number(msg.mainRttMs) : -1,
        });
        if (holdCatchUp) functions1._stateSyncScheduleHeldEmit(msg.sessionId);
      }
      break;
    }

    // frame-receipt/nack/client-fault stay no-ops -- no such input reaches the emitter.
    case 'frame-receipt':
    case 'nack':
    case 'client-fault':
      break;
    // A frame the client refused for its bootstrap gate is RELEASE-ONLY -- the window
    // empties and the diff base rewinds to the last ACKED state (no keyframe is owed; the bootstrap
    // base is the recoverer; ackedSeq/ackedGrid never move).
    case 'frame-superseded':
      if (S._stateSyncEmitter && S.terminals.has(msg.sessionId)) {
        S._stateSyncEmitter.onSupersededByBootstrap(msg.sessionId, {
          clientId: msg.clientId || '', socketGeneration: Number(msg.socketGeneration || 0), seq: Number(msg.seq || 0),
        });
      }
      break;

    case 'client-detached': {
      S.pendingStateSyncClients.detach({
        sessionId: msg.sessionId,
        clientId: msg.clientId,
        socketGeneration: msg.socketGeneration,
      });
      S._stalledSessionWarnings.detach({
        sessionId: msg.sessionId,
        clientId: msg.clientId,
        socketGeneration: msg.socketGeneration,
      });
      if (S._stateSyncEmitter && S.terminals.has(msg.sessionId)
          && typeof S._stateSyncEmitter.noteClientDetached === 'function') {
        S._stateSyncEmitter.noteClientDetached(msg.sessionId, msg.clientId, {
          fenced: msg.fenced === true,
          socketGeneration: Number(msg.socketGeneration || 0),
        });
      }
      break;
    }

    case 'client-attached': {
      if (!S.terminals.has(msg.sessionId)) {
        const clientId = String(msg.clientId || '');
        if (clientId) {
          functions1._rememberPendingStateSyncClient(msg.sessionId, clientId, msg.socketGeneration);
        }
      } else if (S._stateSyncEmitter
          && typeof S._stateSyncEmitter.noteClientAttached === 'function') {
        S._stateSyncEmitter.noteClientAttached(msg.sessionId, msg.clientId, {
          socketGeneration: Number(msg.socketGeneration || 0),
        });
      }
      break;
    }

    // Option B: client is missing the diff base (desync / cold attach / scroll-up) → send a keyframe.
    // msg.deferIfBlank (restore-hold release): defer the keyframe while the mirror is a blank cleared
    // screen so the client never paints a blank frame with the cursor parked at row 1 mid-resume.
    case 'keyframe-req': {
      if (S.terminals.has(msg.sessionId)) {
        functions1._deliverKeyframeRequest(msg);
      } else {
        // No registry to remember this in -- a request against a mirror that does not
        // exist (yet, or any more) is simply unknown-session; the client's own request/retry
        // path is what recovers it, not worker-side memory.
        functions1._pruneRecentlyDestroyedSessions();
        if (S._recentlyDestroyedSessions.has(String(msg.sessionId || ''))) break;
        functions1.postTransport({
          type: 'keyframe-request-status',
          ...S._keyframeRequestStatusIdentity(msg),
          emitted: false,
          disposition: 'unknown-session',
          reason: 'mirror-missing',
          requestReason: String(msg.reason || '').slice(0, 48), // report-only
        });
      }
      break;
    }

    // Main thread's frame fan-out reported a non-SENT admission verdict for this delivery.
    // noteUndeliverable no longer reads
    // `reason` at all (the noAudience/suppressed-probe standdown it used to gate is deleted) --
    // it only checks `seq` against the delivery's current in-flight seq (a notice for an older,
    // already-superseded frame is ignored) and, if current, clears in flight: a dropped KEYFRAME
    // leaves the delivery owing one, a dropped delta just leaves it dirty (lossless by
    // construction -- the next emit diffs against the unchanged ackedGrid). `reason` is still
    // forwarded for now since the server still sends it (we can drop the field once its own
    // sender is simplified).
    case 'frame-undeliverable': {
      if (S._stateSyncEmitter && S.terminals.has(msg.sessionId) && typeof S._stateSyncEmitter.noteUndeliverable === 'function') {
        S._stateSyncEmitter.noteUndeliverable(msg.sessionId, {
          clientId: msg.clientId || '',
          socketGeneration: Number(msg.socketGeneration || 0),
          seq: Number(msg.seq || 0),
          reason: String(msg.reason || ''),
          wasKeyframe: msg.wasKeyframe === true,
        });
      }
      break;
    }

    // Option B: client confirmed a full snapshot/reset was applied. The worker
    // must discard its incremental diff baseline; otherwise the next patch can
    // target the pre-snapshot client grid and splice live repaint bytes into
    // recomposed history.
    case 'restore-applied': {
      if (S._stateSyncEmitter && S.terminals.has(msg.sessionId) && !functions1._stateSyncFramesSuppressed(msg.sessionId)) {
        if (typeof S._stateSyncEmitter.onRestoreApplied === 'function') {
          S._stateSyncEmitter.onRestoreApplied(msg.sessionId, {
            deferIfBlank: true,
            clientRestoreSeq: Number(msg.clientRestoreSeq || 0),
            restoreSource: msg.restoreSource || '',
            clientId: msg.clientId || '',
            socketGeneration: Number(msg.socketGeneration || 0),
          });
        } else {
          S._stateSyncEmitter.forceKeyframeAll(msg.sessionId, { deferIfBlank: true }); // Force every delivery
        }
      }
      break;
    }

    // Option B: the server reports ONE session's viewer set (routed by sessionId so it reaches the
    // right session-host process — sessions run in per-session hosts, so a global broadcast wouldn't
    // arrive): two states only -- viewed (≥1 viewer, full frame extraction) or not (no frames
    // scheduled, nothing remembered). A session that just gained a viewer gets an immediate,
    // unconditional keyframe below so the switch paints fresh.
    case 'set-viewing': {
      // Replaces 'set-visibility'. The server posts the FULL per-session viewer set
      // (never a delta), keyed by clientId+socketGeneration.
      const viewerList = Array.isArray(msg.viewers) ? msg.viewers : [];
      const previous = S._stateSyncViewers.get(msg.sessionId) || new Set();
      const nextViewers = new Set();
      const gained = [];
      for (const v of viewerList) {
        const key = functions1._stateSyncViewerKey(v && v.clientId, v && v.socketGeneration);
        nextViewers.add(key);
        if (!previous.has(key)) gained.push(v);
      }
      if (!S.terminals.has(msg.sessionId)) {
        // Record the viewer set only for a create/set-viewing ordering race, not a destroyed
        // session that will never come back -- else it leaks a permanent orphan entry.
        functions1._pruneRecentlyDestroyedSessions();
        if (!S._recentlyDestroyedSessions.has(msg.sessionId)) {
          if (nextViewers.size) S._stateSyncViewers.set(msg.sessionId, nextViewers);
          else S._stateSyncViewers.delete(msg.sessionId);
        }
        functions1.postTransport({ type: 'visibility-dropped', sessionId: msg.sessionId, viewers: nextViewers.size });
        break;
      }
      if (nextViewers.size) S._stateSyncViewers.set(msg.sessionId, nextViewers);
      else S._stateSyncViewers.delete(msg.sessionId);
      if (!S._stateSyncEmitter) break;
      const visibility = nextViewers.size ? 'visible' : 'hidden';
      // Visibility bounds BYTES, not only frame cadence. Must run AFTER
      // the viewer set is updated above -- _shrinkMirror reads it to enforce the
      // never-shrink-a-viewed-mirror invariant.
      await functions2._applyMirrorSizeForVisibility(msg.sessionId, visibility);
      if (visibility === 'hidden' && S._stateSyncFlushTimers.has(msg.sessionId)) {
        S._stateSyncClock.clearTimer(S._stateSyncFlushTimers.get(msg.sessionId));
        S._stateSyncFlushTimers.delete(msg.sessionId);
        const flood = S._stateSyncFlood.get(msg.sessionId);
        if (flood) flood.firstPendingAt = 0;
      }
      // Gaining a viewer forces an immediate, unconditional keyframe to THAT delivery --
      // one force per gained delivery (several sockets can gain in one declaration).
      for (const v of gained) {
        S._stateSyncEmitter.onKeyframeReq(msg.sessionId, { clientId: v && v.clientId, socketGeneration: v && v.socketGeneration });
      }
      break;
    }

    case 'serialize':
    case 'serialize-bootstrap': {
      const entry = S.terminals.get(msg.sessionId);
      if (!entry) {
        S.postMessage({
          type: 'serialized', sessionId: msg.sessionId,
          requestId: msg.requestId, data: '', cols: 120, rows: 30,
          fp: S.EMPTY_FINGERPRINT,
        });
        break;
      }
      // Wait for any pending writes to complete before serializing (bounded).
      // Final-exit snapshots pass a longer wait so a large final PTY burst
      // cannot be serialized before xterm has applied it.
      await functions1._awaitQueueBounded(msg.sessionId, msg.queueWaitTimeoutMs);
      const gridFpBefore = functions1.viewportFingerprint(entry.term);

      const recentScrollbackClear = !!(
        S.STATE_SYNC_RECENT_SCROLLBACK_CLEAR_SNAPSHOT_MS > 0 &&
        Number(entry._recentScrollbackClearAt || 0) > 0 &&
        Date.now() - Number(entry._recentScrollbackClearAt || 0) < S.STATE_SYNC_RECENT_SCROLLBACK_CLEAR_SNAPSHOT_MS
      );
      const scrollback = recentScrollbackClear ? 0 : S.normalizeSnapshotScrollbackRows(msg.scrollback);
      let data = entry.serialize.serialize({ scrollback });
      // Strip the app's mouse-tracking enables (?1000/1002/1003/1006 h, ?1015h) from the snapshot — the
      // same modes the live byte path already strips (server.js). The serialize addon re-emits whatever
      // private modes the mirror holds, so for a hosted session (fed the RAW stream) the snapshot carries
      // mouse tracking; applying it would put the CLIENT xterm into mouse mode, which routes drags to the
      // app instead of doing local text selection — i.e. select/copy stops working. Both Claude
      // "fullscreen rendering" and Codex (>= 0.157 fullscreen) enable ?1000/1002/1003/1006h. CTM owns the
      // mouse on the client: local selection + the explicit wheel-forward keyed on `surface.mouse`, which
      // is minted from the mirror's parsed modes, not from these bytes. Alt-screen (?1049h) is kept.
      // The ONE consumer that restores a still-running app's mirror -- the host handoff seed
      // (lib/host-handoff.js restore()) -- re-applies the modes from the same-instant `mouse` field below.
      if (typeof data === 'string' && data.indexOf('\x1b[?') >= 0) {
        data = data.replace(/\x1b\[\?100[0236]h|\x1b\[\?1015h/g, '');
      }
      if (typeof data === 'string' && data.includes('\x1b[?2026h')) {
        data = S.coalesceSyncFrames(data);
      }
      const gridFpAfter = functions1.viewportFingerprint(entry.term);
      // Activation archive top-up (lib/terminal-archive-topup.js, orchestrated from
      // server.js's _projectTerminalActivationHistory): the mirror only holds up to
      // MIRROR_FOREGROUND_ROWS (or MIRROR_BACKGROUND_ROWS when backgrounded) rows of
      // scrollback, but a restore can ask for far more (request.scrollbackRows). The caller
      // needs to know exactly (a) how many rows THIS mirror currently holds, so it can tell
      // whether a top-up is needed at all, and (b) the absolute archive row index the archive
      // tail must be contiguous with to prepend safely ahead of this serialize's own data
      // without duplicating or gapping.
      //
      // `buffer.normal`, never `buffer.active` -- matches _shrinkMirrorStep's own measure
      // (see its comment): under a full-screen TUI `active` aliases the alternate buffer,
      // which xterm builds with no scrollback at all, so counting it here would report 0
      // scrollback for a session that genuinely has thousands of rows.
      const mirrorBufferLength = Number(entry.term.buffer?.normal?.length) || 0;
      // Kept as an HONEST measurement regardless of recentScrollbackClear -- it genuinely
      // is the mirror's current scrollback depth. The clear-honoring suppression belongs on
      // the archive CURSOR below, not here.
      const mirrorScrollbackRows = Math.max(0, mirrorBufferLength - (Number(entry.term.rows) || 0));
      const archiveCursor = (entry.captureHandle && !entry.captureDisabled
        && typeof entry.captureHandle.getArchiveCursor === 'function')
        ? entry.captureHandle.getArchiveCursor()
        : { absRowBase: null, nextAbsRow: null, suppressedTrims: 0, lossySuppressedTrims: 0, benignSuppressedTrims: 0, everTrimmed: false };
      // Clear-honoring suppression (defense in depth, source of truth): when this serialize
      // deliberately excluded scrollback (recentScrollbackClear -- `scrollback` above is 0
      // because the TUI cleared and STATE_SYNC_RECENT_SCROLLBACK_CLEAR_SNAPSHOT_MS hasn't
      // elapsed), the resulting snapshot must never be topped up with archived rows -- that
      // would resurrect exactly the scrollback the clear removed, in front of a payload that
      // deliberately has none. Suppressing `archiveNextAbsRow` to null here (rather than
      // relying solely on the caller checking `scrollback === 0`) means EVERY downstream
      // consumer of this response skips the top-up by construction, not just the one call
      // site (server.js's _composeActivationArchiveTopup) that currently remembers to check
      // `serializedScrollback` too.
      //
      // A non-aligned restore can drop rows while capture is suppressed, leaving an unknown
      // hole; never advertise an archive seam afterward. Aligned restores capture at their
      // verified row identity. Deliberate mirror shrink is different: captureBulkTrim archives
      // every victim before xterm trims, so only lossySuppressedTrims invalidates the seam.
      const archiveNextAbsRow = (recentScrollbackClear || archiveCursor.lossySuppressedTrims > 0)
        ? null
        : archiveCursor.nextAbsRow;
      /* Identity anchor, ONCE for both ops (was attach-only; see activation-topup.js's archiveRow0For header for the shortfall derivation, SEAM CONTRACT terminal-archive-topup.js:13-26, and scrollback-archive-capture.js ~line 289 for the null-branch fresh-session case). */ const _archiveRow0Seam = Math.max(0, mirrorScrollbackRows - scrollback); const _archiveRow0Fresh = !entry.captureDisabled && !recentScrollbackClear && archiveCursor.absRowBase === null && !archiveCursor.everTrimmed && archiveCursor.lossySuppressedTrims === 0 && archiveCursor.suppressedTrims === 0; const archiveRow0 = archiveNextAbsRow !== null ? Math.max(0, archiveNextAbsRow - 1) + _archiveRow0Seam : (_archiveRow0Fresh ? _archiveRow0Seam : null); let bootstrap = null; let bootstrapMode = 'base'; let sentArchiveRow0 = archiveRow0; // Nulled below if truncated
      if (msg.type === 'serialize-bootstrap') {
        const baseSeq = S._stateSyncEmitter.bootstrapCursor(msg.sessionId);
        // A populated client (clientBufferLength > rows) must never get a
        // serialize()-based base (RIS -> client-side full wipe); build a keyframe REPAINT
        // instead, the same way frame-emitter.js's emitTargetBaseline does.
        const keyframe = Number(msg.clientBufferLength || 0) > Number(entry.term.rows || 0);
        if (keyframe) bootstrapMode = 'keyframe';
        const sourceAnsi = keyframe
          ? S.keyframeBootstrapAnsi(functions2.extractGrid(msg.sessionId, { scrollbackRows: S.STATE_SYNC_SCROLLBACK_ROWS }))
          : data;
        // Byte-budget probe only (server.js builds the wire result from `bootstrap` below);
        // gridRevision/surfaceEpoch are required by the schema, so 0 placeholders satisfy it.
        let bounded = S.truncateBootstrapAnsi(sourceAnsi, (ansi) => S.composeTerminalBootstrapResult({ // archiveRow0 rides ONLY 'base'
          id: msg.sessionId, baseSeq, cols: Number(entry.term.cols || 0), rows: Number(entry.term.rows || 0),
          ansi, gridRevision: 0, surfaceEpoch: 0, ...(keyframe ? { mode: 'keyframe' } : { archiveRow0 }),
        }));
        if (!keyframe && bounded.ansi !== sourceAnsi) { // Tail-truncation drops the OLDEST rows, so a truncated base's seam is a lie
          bounded = S.truncateBootstrapAnsi(bounded.ansi, (ansi) => S.composeTerminalBootstrapResult({ id: msg.sessionId, baseSeq, cols: Number(entry.term.cols || 0), rows: Number(entry.term.rows || 0), ansi, gridRevision: 0, surfaceEpoch: 0, archiveRow0: null })); sentArchiveRow0 = null;
        }
        let bootstrapAnsi = bounded.ansi;
        let gridOverride = bootstrapAnsi === sourceAnsi
          ? null
          : await functions2._extractBootstrapReplayGrid(entry, bootstrapAnsi, {
            createTerminal: entry._bootstrapReplayTerminalFactory,
          });
        // The snapshot is still useful if a disposable replay parser fails: start the
        // client from a truthful empty same-grid base, then let one ordered live frame
        // carry every omitted byte. Never abandon the gate silently.
        if (!gridOverride && bootstrapAnsi !== sourceAnsi) {
          bootstrapAnsi = '';
          gridOverride = await functions2._extractBootstrapReplayGrid(entry, bootstrapAnsi);
        }
        if (!gridOverride && bootstrapAnsi !== sourceAnsi) {
          S.postMessage({
            type: 'serialized', sessionId: msg.sessionId, requestId: msg.requestId,
            data: '', cols: entry.term.cols, rows: entry.term.rows, fp: gridFpAfter,
            bootstrap: null,
          });
          break;
        }
        data = bootstrapAnsi;
        bootstrap = S._stateSyncEmitter.reserveBootstrap(msg.sessionId, {
          clientId: msg.clientId,
          socketGeneration: msg.socketGeneration,
          baseSeq,
          ...(gridOverride ? { gridOverride } : {}),
        });
      }
      S.postMessage({
        type: 'serialized',
        sessionId: msg.sessionId,
        requestId: msg.requestId,
        data,
        cols: entry.term.cols,
        rows: entry.term.rows,
        scrollback,
        fp: gridFpAfter,
        gridStable: gridFpBefore === gridFpAfter,
        gridLines: functions1.getViewportText(entry.term).split('\n'),
        mirrorScrollbackRows,
        archiveNextAbsRow, archiveRow0: sentArchiveRow0,
        bootstrap,
        bootstrapMode,
        //  gap fix: the mirror's own tracking/
        // encoding, read at the SAME instant as `data` (one authority, one instant) so
        // server.js's terminal-bootstrap-result carries mouse state even for an idle session
        // that has produced no frame since the last reload/restart.
        mouse: { tracking: S.mouseTrackingOfTerm(entry.term), encoding: S.mouseEncodingOfTerm(entry.term) },
      });
      break;
    }

    case 'terminal-bootstrap-ack': {
      const accepted = S._stateSyncEmitter.activateBootstrap(msg.sessionId, {
        clientId: msg.clientId,
        socketGeneration: msg.socketGeneration,
        baseSeq: msg.baseSeq,
      });
      functions1.postTransport({
        type: 'terminal-bootstrap-activated', sessionId: msg.sessionId,
        clientId: String(msg.clientId || ''), socketGeneration: Number(msg.socketGeneration || 0),
        requestId: String(msg.requestId || ''), accepted,
      });
      break;
    }

    case 'terminal-bootstrap-flush': {
      const receipt = S._stateSyncEmitter.flushBootstrap(msg.sessionId, {
        clientId: msg.clientId,
        socketGeneration: msg.socketGeneration,
      });
      functions1.postTransport({
        type: 'terminal-bootstrap-flushed', sessionId: msg.sessionId,
        clientId: String(msg.clientId || ''), socketGeneration: Number(msg.socketGeneration || 0),
        requestId: String(msg.requestId || ''), accepted: receipt.accepted, throughSeq: receipt.throughSeq,
      });
      break;
    }

    case 'terminal-bootstrap-cancel': {
      S._stateSyncEmitter.cancelBootstrap(msg.sessionId, {
        clientId: msg.clientId,
        socketGeneration: msg.socketGeneration,
      });
      break;
    }

    case 'fingerprint': {
      const entry = S.terminals.get(msg.sessionId);
      if (!entry) {
        S.postMessage({
          type: 'fingerprinted', sessionId: msg.sessionId,
          requestId: msg.requestId, fp: S.EMPTY_FINGERPRINT,
          cols: Number(msg.cols) || 0, rows: Number(msg.rows) || 0, scrollbackLen: 0,
        });
        break;
      }
      // Wait for pending writes so we fingerprint settled state, not mid-write.
      await functions1._awaitQueueBounded(msg.sessionId, msg.queueWaitTimeoutMs);
      // Measure at the CLIENT's dims so client and server fingerprint the same
      // grid (foreign-width content is real divergence). We resize, sample, then
      // resize BACK so the fingerprint probe never permanently mutates the
      // authoritative dims that serialize()/other ops depend on. Guard against
      // NaN/zero dims (hidden/zero-size client container).
      // NOTE: once the dimension-authority pillar keeps the headless term
      // at the client's dims at all times, this resize round-trip is a no-op.
      const origCols = entry.term.cols;
      const origRows = entry.term.rows;
      const wantResize = Number.isFinite(msg.cols) && Number.isFinite(msg.rows)
        && msg.cols >= 1 && msg.rows >= 1
        && (origCols !== msg.cols || origRows !== msg.rows);
      if (wantResize) entry.term.resize(msg.cols, msg.rows);
      const sampleCols = entry.term.cols;
      const sampleRows = entry.term.rows;
      const scrollbackLen = Math.max(0, entry.term.buffer.active.length - sampleRows);
      const fp = functions1.viewportFingerprint(entry.term);
      if (wantResize) entry.term.resize(origCols, origRows);
      S.postMessage({
        type: 'fingerprinted', sessionId: msg.sessionId,
        requestId: msg.requestId, fp,
        cols: sampleCols, rows: sampleRows, scrollbackLen,
      });
      break;
    }

    case 'getText': {
      const entry = S.terminals.get(msg.sessionId);
      if (!entry) {
        S.postMessage({ type: 'text', sessionId: msg.sessionId, requestId: msg.requestId, text: '' });
        break;
      }
      await functions1._awaitQueueBounded(msg.sessionId);
      const text = functions1.getVisibleText(entry.term);
      S.postMessage({ type: 'text', sessionId: msg.sessionId, requestId: msg.requestId, text });
      break;
    }

    case 'getTextFull': {
      const entry = S.terminals.get(msg.sessionId);
      if (!entry) {
        S.postMessage({ type: 'textFull', sessionId: msg.sessionId, requestId: msg.requestId, text: '' });
        break;
      }
      await functions1._awaitQueueBounded(msg.sessionId);
      const text = functions1.getFullText(entry.term);
      S.postMessage({ type: 'textFull', sessionId: msg.sessionId, requestId: msg.requestId, text });
      break;
    }

    case 'getViewportText': {
      const entry = S.terminals.get(msg.sessionId);
      // "" means BOTH "blank screen" and "no mirror" — report mirror state so callers can tell.
      if (!entry) {
        S.postMessage({
          type: 'viewport-text', sessionId: msg.sessionId, requestId: msg.requestId,
          text: '', missing: true, rows: 0, cols: 0, writesPending: false,
          queueWaitMs: 0, frameGeneration: 0,
        });
        break;
      }
      const queueResult = await functions1._awaitQueueBounded(msg.sessionId, msg.queueWaitTimeoutMs);
      const writesPending = queueResult.writesPending;
      const text = functions1.getViewportText(entry.term);
      const readinessText = entry.liveEvidenceTerm
        ? functions1.getViewportText(entry.liveEvidenceTerm)
        : text;
      S.postMessage({
        type: 'viewport-text', sessionId: msg.sessionId, requestId: msg.requestId,
        contractVersion: HEADLESS_VIEWPORT_CONTRACT_VERSION, text, readinessText, missing: false,
        rows: Number(entry.term?.rows) || 0,
        cols: Number(entry.term?.cols) || 0,
        seedProvenance: entry.state.liveBytesSinceSeed > 0
          ? 'live'
          : (entry.state.seedBytes > 0 ? 'seed-only' : 'unknown'),
        liveBytesSinceSeed: Math.max(0, Number(entry.state.liveBytesSinceSeed) || 0),
        echoedThroughInputSeq: Math.max(0, Number(entry.state.echoedThroughInputSeq) || 0),
        fp: functions1.viewportFingerprint(entry.term),
        frameGeneration: Math.max(0, Number(entry.state.mutationSeq) || 0),
        queueWaitMs: Math.max(0, Number(queueResult.queueWaitMs) || 0),
        gridLines: text.split('\n'),
        writesPending, // advisory only
      });
      break;
    }

    // The mirror-authoritative composer/ack probe. Reuses
    // the SAME scan rules as the client (public/js/image-composer-scan.js), evaluated against
    // this worker's own headless mirror instead of a client's possibly-stale one — the
    // reconciler's readiness (`known`) and ack-delta (`composerTokens`/`bufferTokens`) signals
    // both come from this one op. See lib/image-delivery-reconciler.js.
    case 'composer-probe': {
      const entry = S.terminals.get(msg.sessionId);
      if (!entry) {
        S.postMessage({
          type: 'composer-probe-result', sessionId: msg.sessionId, requestId: msg.requestId,
          known: false, composerActive: false, composerTokens: [], bufferTokens: [],
          missing: true, timedOut: false, mutationSeq: 0, feedAgeMs: -1,
          dialog: { active: false, kind: '' },
        });
        break;
      }
      await functions1._awaitQueueBounded(msg.sessionId);
      const snapshot = S.composerSnapshotFromTerm(entry.term, msg.agentType, S.providerPromptMarker);
      const bufferTokens = S.boundedBufferTokens(entry.term);
      const viewportText = functions1.getViewportText(entry.term);
      const waitState = S.evaluateWaitState({ providerId: msg.agentType, viewportText });
      S.postMessage({
        type: 'composer-probe-result', sessionId: msg.sessionId, requestId: msg.requestId,
        known: snapshot.known === true,
        composerActive: snapshot.known === true && snapshot.active === true,
        composerTokens: snapshot.known ? snapshot.tokens.map((t) => t.label) : [],
        bufferTokens,
        missing: false,
        timedOut: false,
        mutationSeq: Math.max(0, Number(entry.state.mutationSeq) || 0),
        feedAgeMs: entry.state.lastFeedAt ? Math.max(0, Date.now() - entry.state.lastFeedAt) : -1,
        dialog: {
          active: waitState.live === true && (waitState.kind === 'approval' || waitState.kind === 'choice'),
          kind: waitState.kind === 'approval' ? 'trust' : waitState.kind === 'choice' ? 'choice' : '',
        },
        mirrorSeeding: entry.state.seedBytes > 0 && entry.state.liveBytesSinceSeed === 0,
      });
      break;
    }

    // The visible-rows read and its new styled-viewport sibling share one
    // delegating body (`answerViewportRead` below) so this dispatcher does not grow. The reply
    // literal stays HERE, in the case, because tests/headless-missing-reply.test.js reads this switch
    // as the op -> reply-type authority -- that parity guard is what catches "op accepted, never
    // answered" (the resume incident), and it can only see what a case body posts.
    case 'getRows': await answerViewportRead(msg, (rows) => S.postMessage({ type: 'rows', sessionId: msg.sessionId, requestId: msg.requestId, rows: rows || [] })); break;
    case 'getScreen': await answerViewportRead(msg, (screen) => S.postMessage({ type: 'screen', sessionId: msg.sessionId, requestId: msg.requestId, screen: screen || null })); break;

    case 'reset': resetMirrorEntry(msg); break;
    case 'scrub-normal-under-alt': await scrubNormalUnderAlt(msg); break;

    // Activation archive top-up (lib/terminal-archive-topup.js): flush this session's
    // pending (not-yet-on-disk) archive rows BEFORE server.js reads the archive tail for a
    // prepend. ARCHIVE_FLUSH_MS (default 250ms) batches writes, so a row trimmed moments
    // ago can still be sitting in scrollback-archive-store.js's in-memory `pending` queue --
    // reading the tail without this first would see a stale (missing-newest-rows) archive
    // and either truncate the top-up short or (worse) misreport a gap that isn't real.
    // Per-session op (routed through enqueueSessionOp like 'serialize'), NOT the global
    // 'mirrors-report'/'trim-mirrors' ops below -- this flushes exactly the one archive this
    // caller is about to read, not every session's.
    case 'flush-archive': {
      // Rows captured before archive.bounds() resolves sit in the capture, not the store: await its `ready` first or this flush is no barrier and the caller reads a null cursor.
      try { await S.terminals.get(msg.sessionId)?.captureHandle?.ready; await functions1._getScrollbackArchive().flush(msg.sessionId); } catch { /* expected: flush() failing here must not block the top-up -- the caller re-checks tail contiguity against what actually made it to disk and truncates/skips honestly rather than trusting an unflushed read */ }
      // The same barrier covers the painted-row log (the quiesce step posts this op per session and nothing else).
      try { if (S.paintedStore.peekSharedPaintedRowStore() || S.paintedRowStoreEnabled()) await S._getPaintedRowStore().flush(msg.sessionId); } catch (error) { S.errorSink.report('painted-rows:flush', error, { sessionId: msg.sessionId }); }
      S.postMessage({ type: 'archive-flushed', sessionId: msg.sessionId, requestId: msg.requestId });
      break;
    }

    // The session is deleted (server.js's delete saga): its painted-row log is discarded and removed. Idempotent; works with or without a live terminal.
    case 'drop-painted': {
      try { await S._getPaintedRowStore().drop(msg.sessionId); } catch (error) { S.errorSink.report('painted-rows:drop', error, { sessionId: msg.sessionId }); }
      S.postMessage({ type: 'painted-dropped', sessionId: msg.sessionId, requestId: msg.requestId });
      break;
    }

    // Seam correctness (lib/terminal-history-viewport.js's computeSeam): report this
    // session's ACTUAL current mirror scrollback row count, not the static
    // MIRROR_FOREGROUND_ROWS constant -- a backgrounded/just-restored mirror can genuinely
    // hold far fewer rows (down to MIRROR_BACKGROUND_ROWS), and the static constant would
    // misreport the overlap between the client's live scrollback and the server archive.
    case 'mirror-status': {
      const entry = S.terminals.get(msg.sessionId); const bufferLength = entry ? (Number(entry.term.buffer?.normal?.length) || 0) : 0;
      const mirrorScrollbackRows = entry ? Math.max(0, bufferLength - (Number(entry.term.rows) || 0)) : 0; const seamProof = S._mirrorStatusSeamProof(entry);
      S.postMessage({
        type: 'mirror-status-result',
        sessionId: msg.sessionId,
        requestId: msg.requestId,
        known: !!entry,
        mirrorScrollbackRows,
        ...(entry ? { mirror: S.mirrorModesOfTerm(entry.term) } : {}),
        // The nudge-skip counter rides the painted status, and only next to a LIVE recorder -- a recorder
        // that was dropped after an error still answers exactly `{ errors }`, as before (tests/headless-mirrors-report.test.js).
        ...(entry ? { painted: entry.painted ? { ...S._paintedStatus(entry), nudgeSkipped: Number(entry.paintedNudgeSkipped) || 0 } : S._paintedStatus(entry) } : {}),
        ...(seamProof ? { seamProof } : {}), ...(entry && msg.withRowDigests === true ? { rowGrid: (({ rows, cols, rowDigests }) => ({ rows, cols, rowDigests }))(functions2.extractGrid(msg.sessionId, { scrollbackRows: S.STATE_SYNC_SCROLLBACK_ROWS })) } : {}), // whole-surface convergence
      });
      break;
    }

    // Painted rows by document index, answered by the host from the recorder (never the read pool). The result
    // always carries the recorder's current state; rows outside [floor, top) and rows of another epoch are not returned.
    case 'painted-read': {
      const painted = S.terminals.get(msg.sessionId)?.painted;
      const read = painted ? await painted.read(msg.epoch, msg.from, Math.min(500, Math.max(1, Math.floor(Number(msg.count)) || 1))) : null;   // A Promise when the rows are on disk
      S.postMessage({
        type: 'painted-read-result', sessionId: msg.sessionId, requestId: msg.requestId, known: !!read,
        epoch: read ? read.epoch : 0, top: read ? read.top : 0, pinned: read ? read.pinned : 0, floor: read ? read.floor : 0,
        revision: read ? read.revision : 0, revisedFrom: read ? read.revisedFrom : null, breaks: read ? read.breaks : [],
        from: read ? read.from : 0, rows: read ? read.rows : [],
        paintedAfter: painted && Number.isFinite(msg.afterMs) ? painted.firstIndexPaintedAfter(msg.afterMs) : null,
        // The second boundary from the same ask -- the write itself, no slack. The key is absent (not null) when the ask carried no
        // fenceMs, so an older caller's reply is byte-for-byte what it was.
        ...(Number.isFinite(msg.fenceMs) ? { paintedFence: painted ? painted.firstIndexPaintedAfter(msg.fenceMs) : null } : {}),
        ...(Number.isInteger(msg.capture) && msg.capture >= 0 ? { captures: painted ? painted.captures() : { total: 0, kept: 0 }, capture: painted ? (msg.tokens === true ? painted.exportCapture(msg.capture, { tokens: true }) : painted.capture(msg.capture)) : null } : {}), ...(msg.trace === true ? { trace: painted ? painted.trace() : [] } : {}),   // trace=1: the recorder's sample trace, absent (not null) unless asked
      });
      break;
    }

    case 'mirrors-report': {
      // Global op, no sessionId — see dispatchHeadlessMessage's no-sessionId branch below,
      // which calls handleMessage() directly instead of routing through enqueueSessionOp.
      // `frameEmitterSessions` and `archivePool` ride the SAME round trip
      // (sibling fields, not folded into the `mirrors` array) so lib/session-host-manager.js
      // and callers pinning `mirrors` to a plain array (tests/session-host-manager.test.js's
      // parity contract) are unaffected.
      S.postMessage({
        type: 'mirrors-report-result',
        requestId: msg.requestId,
        mirrors: functions2.getMirrorsReport(),
        frameEmitterSessions: functions2.getFrameEmitterSessionCount(),
        archivePool: functions1._getScrollbackArchive().report(),
      });
      break;
    }

    // Pressure relief that reaches the bytes. Global op (no sessionId), same
    // transport as 'mirrors-report' above. Shrinks every BACKGROUND/HIDDEN mirror; visible
    // mirrors are refused inside _shrinkMirror itself. Rows leaving RAM are
    // archived first. Entirely synchronous and filesystem-free -- archive.append()
    // is an O(1) in-memory push -- because this runs on the event loop that multiplexes
    // every session's PTY.
    case 'trim-mirrors': {
      const result = await functions2.trimMirrors({
        targetRows: Number.isFinite(Number(msg.targetRows))
          ? Number(msg.targetRows)
          : S.MIRROR_BACKGROUND_ROWS,
      });
      S.postMessage({
        type: 'trim-mirrors-result',
        requestId: msg.requestId,
        ...result,
        mirrors: functions2.getMirrorsReport(),
      });
      break;
    }

    // Archive this mirror's un-evicted tail (the rows between the archive cursor
    // and the end of the buffer, INCLUDING the viewport -- rows are cheap and read()
    // clamps) before the mirror is destroyed. Legal only immediately before mirror
    // death; see lib/scrollback-archive-capture.js's flushTail() for the enforcement
    // latch and refusal semantics.
    case 'flush-tail': {
      const entry = S.terminals.get(msg.sessionId);
      if (!entry) {
        S.postMessage({
          type: 'flush-tail-result', sessionId: msg.sessionId, requestId: msg.requestId,
          flushed: 0, refused: 'no-entry', nextAbsRow: null,
        });
        break;
      }
      await functions1._awaitQueueBounded(msg.sessionId, msg.queueWaitTimeoutMs);
      if (!entry.captureHandle || entry.captureDisabled || typeof entry.captureHandle.flushTail !== 'function') {
        S.postMessage({
          type: 'flush-tail-result', sessionId: msg.sessionId, requestId: msg.requestId,
          flushed: 0, refused: 'capture-not-attached', nextAbsRow: null,
        });
        break;
      }
      // Same clear-honoring suppression as 'serialize' above (search
      // recentScrollbackClear there for the full rationale): a deliberate scrollback
      // clear must never resurrect the cleared rows via a tail flush either.
      const recentScrollbackClear = !!(
        S.STATE_SYNC_RECENT_SCROLLBACK_CLEAR_SNAPSHOT_MS > 0 &&
        Number(entry._recentScrollbackClearAt || 0) > 0 &&
        Date.now() - Number(entry._recentScrollbackClearAt || 0) < S.STATE_SYNC_RECENT_SCROLLBACK_CLEAR_SNAPSHOT_MS
      );
      if (recentScrollbackClear) {
        S.postMessage({
          type: 'flush-tail-result', sessionId: msg.sessionId, requestId: msg.requestId,
          flushed: 0, refused: 'recent-scrollback-clear', nextAbsRow: null,
        });
        break;
      }
      const result = entry.captureHandle.flushTail();
      S.postMessage({
        type: 'flush-tail-result',
        sessionId: msg.sessionId,
        requestId: msg.requestId,
        flushed: result.flushed,
        refused: result.refused,
        nextAbsRow: result.nextAbsRow,
      });
      break;
    }

    // Host handoff (lib/host-handoff.js begin()): the old host exits without close(), so it seals each live painted
    // stretch (with its last screen, reason 'close') and flushes the log BEFORE the successor spawns and loads it.
    // A failed seal is reported and never fails the handoff.
    case 'painted-seal': {
      const entry = S.terminals.get(msg.sessionId);
      if (!entry) break;
      clearTimeout(entry.paintedTimer);
      try { if (entry.painted) await entry.painted.close(); else if (entry.paintedLog) await entry.paintedLog.close(); } catch (error) { S.errorSink.report('painted-rows:handoff-seal', error, { sessionId: msg.sessionId }); }
      entry.painted = null;
      entry.paintedLog = null;
      entry.paintedSealedForHandoff = true;
      break;
    }

    // The handoff aborted: this host keeps the session, so it reopens the log it sealed and records on (a new stretch
    // that joins the sealed one, exactly as a recreated mirror does).
    case 'painted-reopen': {
      const entry = S.terminals.get(msg.sessionId);
      if (!entry || !entry.paintedSealedForHandoff) break;
      const { paintedLog, painted } = functions1._createPaintedRecorder(msg.sessionId);
      entry.paintedLog = paintedLog;
      entry.painted = painted;
      entry.paintedSealedForHandoff = false;
      entry.paintedRowCache = null;
      break;
    }

    case 'destroy': {
      S.approvalTrailingRecheck.cancel(msg.sessionId);
      const entry = S.terminals.get(msg.sessionId);
      if (entry) {
        await functions1._awaitQueueBounded(msg.sessionId);
        // Review note: destroy deliberately does NOT flush-tail on its own. The
        // death paths that benefit (rollout-history sessions, whose durable snapshot is
        // viewport-only) are flushed by the SERVER via the 'flush-tail' RPC immediately
        // BEFORE the snapshot serialize that pairs with it (park / shutdown quiesce in
        // server.js) -- by the time destroy arrives, that flush already ran and latched.
        // An unconditional flush here would run AFTER the session's last persisted
        // snapshot, growing the archive past that snapshot's recorded seam and turning
        // every subsequent restore's alignment probe into a seam-moved refusal (or
        // worse, a duplicate band) for sessions whose snapshot carries full scrollback.
        clearTimeout(entry.paintedTimer);
        // The live stretch ends here (sealed with its last screen) and the log is flushed, so a recreated mirror of this session loads and joins it.
        try { if (entry.painted) await entry.painted.close(); else if (entry.paintedLog) await entry.paintedLog.close(); } catch (error) { S.errorSink.report('painted-rows:close', error, { sessionId: msg.sessionId }); }
        try { entry.captureHandle?.dispose(); } catch { /* expected: dispose() is a best-effort listener detach; the entry itself is discarded right after regardless */ }
        try { entry.modeProbe?.dispose(); } catch { /* expected: best-effort detach, entry discarded */ }
        try { entry.altEnterObserver?.dispose(); entry.bufferChangeObserver?.dispose(); } catch { /* expected: dispose() is a best-effort listener detach; the entry itself is discarded right after regardless */ }
        try { entry.term.dispose(); } catch {}
        try {
          entry.liveEvidenceTerm?.dispose();
        } catch (error) {
          S.errorSink.report('live-evidence:destroy-dispose', error, { sessionId: msg.sessionId });
        }
        // Destroy is a mirror teardown (park/hibernate/close), NOT archive deletion --
        // the archive must survive so a later restore can resume from bounds().lastRow
        // + 1. Flush any rows still buffered in the archive's pending queue so
        // a destroy immediately followed by process exit doesn't lose the last
        // flushMs-worth (default 250ms) of captured rows.
        try { await functions1._getScrollbackArchive().flush(msg.sessionId); } catch { /* expected: flush() failing here must not block session teardown -- the store's own background timer retries, and this session's rows are still buffered in memory until the next successful flush */ }
      }
      // Cleanup is deliberately idempotent: late state-sync controls can race
      // retirement after the terminal map entry has already disappeared.
      S.terminals.delete(msg.sessionId);
      S.pendingStateSyncClients.deleteSession(msg.sessionId);
      functions1._noteRecentlyDestroyedSession(msg.sessionId);
      S.writeQueues.delete(msg.sessionId);
      functions1._destroySessionState(msg.sessionId);
      break;
    }
  }
}
exports.handleMessage = handleMessage;

// The two viewport reads, one delegating body (so the dispatcher above does not grow):
//   'getRows'   -> the visible rows across the approval scrollback window (unchanged behaviour)
//   'getScreen' -> the styled VIEWPORT + cursor + modes + link ring
// Both wait on the same bounded write queue first, so the answer describes a settled mirror. `reply`
// is the case body's own post, called with `null` when the session has no mirror, so the reply TYPE
// stays readable in the switch (see the parity note there).
async function answerViewportRead(msg, reply) {
  const entry = S.terminals.get(msg.sessionId);
  if (!entry) { reply(null); return; }
  await functions1._awaitQueueBounded(msg.sessionId);
  reply(msg.type === 'getRows' ? S.getVisibleRows(entry.term, APPROVAL_SCROLLBACK_ROWS) : S.readScreen(entry));
}

// RIS rebuilds xterm's buffer -- re-subscribe both raw-trim hooks. Shared by a full mirror
// reset and the live residue scrub below.
function rehookAfterRis(entry) {
  if (entry.captureHandle && !entry.captureDisabled && typeof entry.captureHandle.rehook === 'function') entry.captureHandle.rehook();
  S._mirrorRawTrim.attachRawTrimFallback(entry, S.assertTrimHookReachable);
}

// 'reset': a full mirror reset for a NEW process generation -- RIS plus every piece of per-process state
// (write queue, input-echo tracking, live evidence, state-sync).
function resetMirrorEntry(msg) {
  const entry = S.terminals.get(msg.sessionId);
  if (!entry) return;
  entry.term.reset();
  rehookAfterRis(entry);
  // A reset starts a new process generation on a blank grid, so the OSC 8 ring of the
  // previous generation describes rows that no longer exist. Drop it rather than let a stale target
  // land in a coincidentally-overlapping viewport window.
  if (Array.isArray(entry.oscLinks)) entry.oscLinks.length = 0;
  try {
    entry.liveEvidenceTerm?.dispose();
  } catch (error) {
    S.errorSink.report('live-evidence:reset-dispose', error, { sessionId: msg.sessionId });
  }
  entry.liveEvidenceTerm = null;
  entry.state.seedBytes = 0;
  entry.state.liveBytesSinceSeed = 0;
  entry.state.pendingInputSeq = 0;
  entry.state.pendingInputBlockedBySyncSeq = 0;
  entry.state.echoedThroughInputSeq = 0;
  S.writeQueues.delete(msg.sessionId);
  functions1._stateSyncReset(msg.sessionId);
}

// Clean ONE
// live mirror in place -- drop the normal-buffer prefix that sits under its final, unclosed alt enter,
// keeping the alternate picture byte-for-byte. Serialized WITHOUT stripping the mouse modes (the
// successor/mirror re-applies its own), and never `reset`'s write-queue/echo state: this mirror belongs
// to a RUNNING process, so discarding queued PTY bytes would lose live output. Replies on the transport:
// {scrubbed:false, reason:'no-entry'|'not-alternate'|'nothing-to-drop'} or
// {scrubbed:true, normalPrefixBytesDropped, bufferTypeAfter}.
async function scrubNormalUnderAlt(msg) {
  const { sessionId, requestId } = msg;
  const entry = S.terminals.get(sessionId);
  if (!entry) {
    S.postMessage({ type: 'scrub-normal-under-alt-result', sessionId, requestId, scrubbed: false, reason: 'no-entry' });
    return;
  }
  // Every pending PTY write is applied first (as the serialize case does), so the serialize below sees a
  // settled mirror.
  const { writesPending } = await functions1._awaitQueueBounded(sessionId);
  if (writesPending) {
    // The bounded wait expired with PTY bytes still being applied: an RIS now could discard them. Skip;
    // the next adoption or handoff tries again (the scrub is idempotent).
    S.postMessage({ type: 'scrub-normal-under-alt-result', sessionId, requestId, scrubbed: false, reason: 'queue-busy' });
    return;
  }
  if (entry.term.buffer.active.type !== 'alternate') {
    // An inline (non-full-screen) agent has real normal-buffer history -- never touch it.
    S.postMessage({ type: 'scrub-normal-under-alt-result', sessionId, requestId, scrubbed: false, reason: 'not-alternate' });
    return;
  }
  // No await between the serialize, the reset and the write: nothing may interleave into the picture
  // being rebuilt. The full normal scrollback is included so the whole residue prefix is serialized.
  const scrollback = Math.max(0, Number(entry.term.buffer?.normal?.length) || 0);
  const raw = entry.serialize.serialize({ scrollback });
  const r = dropNormalUnderLiveAlt(raw);
  if (r.normalPrefixBytesDropped === 0) {
    S.postMessage({ type: 'scrub-normal-under-alt-result', sessionId, requestId, scrubbed: false, reason: 'nothing-to-drop' });
    return;
  }
  // RIS + re-hook only: resetMirrorEntry's write-queue delete and input-echo zeroing are deliberately NOT
  // run -- this process is still running.
  entry.term.reset();
  rehookAfterRis(entry);
  // The write applies on a later turn; awaiting its callback keeps the scrubbed picture ahead of any op
  // enqueued behind this one on the per-session chain, and makes bufferTypeAfter the real post-scrub type.
  await new Promise((resolve) => entry.term.write(r.data, resolve));
  S.postMessage({
    type: 'scrub-normal-under-alt-result', sessionId, requestId, scrubbed: true,
    normalPrefixBytesDropped: r.normalPrefixBytesDropped, bufferTypeAfter: entry.term.buffer.active.type,
  });
}
