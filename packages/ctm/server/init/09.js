const S = require('../state');
const wsOutbound = require('../parts/01-ws-outbound');
const completeRestore = require('../parts/03-complete-restore');
const runCtm = require('../parts/06-run-ctm');
const scheduleRecent = require('../parts/17-schedule-recent');
const recordLifecycle = require('../parts/26-record-lifecycle');
const stateSync = require('../parts/27-state-sync');
const terminalTail = require('../parts/28-terminal-tail');
const waitState = require('../parts/30-wait-state');
const resolveMemda = require('../parts/31-resolve-memda');
const resumeLifecycle = require('../parts/32-resume-lifecycle');
const imageDelivery = require('../parts/36-image-delivery');
const handleClient = require('../parts/38-handle-client');
const { recordDeliverySilentRow } = require('../../lib/state-sync/delivery-silence');
const relayBoxMeta = require('../../lib/relay-box-meta');
const RECONCILE_INTERVAL_MS = 2500;



S.headlessWorker.on('message', S._perfTracker.wrap('worker:headless-terminal-message', (msg) => {
  if (msg.type === 'terminal-bootstrap-activated') {
    const client = Array.from(S.wss.clients).find(candidate => (
      String(candidate?.clientId || '') === String(msg.clientId || '')
      && Number(candidate?.socketGeneration || 0) === Number(msg.socketGeneration || 0)
    ));
    const gate = client?._terminalBootstrapGates?.get(String(msg.sessionId || ''));
    if (gate && gate.phase === 'installing' && gate.requestId === String(msg.requestId || '') && msg.accepted !== true) {
      imageDelivery._clearTerminalBootstrapGate(client, String(msg.sessionId || ''), {
        reason: 'session-not-live', notify: true,
      });
      return;
    }
    if (gate && gate.phase === 'installing' && gate.requestId === String(msg.requestId || '') && msg.accepted === true) {
      const session = S.sessions.get(String(msg.sessionId || ''));
      if (!session || session._exited || !session.ptyProcess
          || waitState._terminalProcessGeneration(session) !== gate.processGeneration) {
        return imageDelivery._clearTerminalBootstrapGate(client, String(msg.sessionId || ''), {
          reason: 'process-replaced', notify: true,
        });
      }
      if (!session.clients.includes(client)) {
        session.clients.push(client);
        handleClient._recordClientAttachDiagnostic(session, msg.sessionId, client);
      }
      if (!wsOutbound._subscribeStateSyncClient(client, msg.sessionId, 'terminal-bootstrap', { skipWorkerAttach: true })) {
        session.clients = session.clients.filter(item => item !== client);
        return imageDelivery._clearTerminalBootstrapGate(client, String(msg.sessionId || ''), {
          reason: 'session-not-live', notify: true,
        });
      }
      gate.provisionalAttached = true;
      // Worker activation and the server-side subscriber are both live now.
      // The browser may open raw input only after this proof, before tail flush.
      const ready = S.parseTerminalBootstrapReady({
        type: 'terminal-bootstrap-ready',
        id: String(msg.sessionId || ''),
        baseSeq: Number(gate.baseSeq || 0),
      });
      wsOutbound._wsSend(client, ready, {
        class: 'interactive', channel: 'terminal-bootstrap', sessionId: msg.sessionId,
      });
      imageDelivery._armTerminalBootstrapGateDeadline(client, String(msg.sessionId || ''), gate, 'flushing');
      S.headlessWorker.postMessage({
        type: 'terminal-bootstrap-flush', sessionId: msg.sessionId, requestId: gate.requestId,
        clientId: String(client.clientId || ''), socketGeneration: Number(client.socketGeneration || 0),
      });
    }
    return;
  }
  if (msg.type === 'terminal-bootstrap-flushed') {
    const client = Array.from(S.wss.clients).find(candidate => (
      String(candidate?.clientId || '') === String(msg.clientId || '')
      && Number(candidate?.socketGeneration || 0) === Number(msg.socketGeneration || 0)
    ));
    const gate = client?._terminalBootstrapGates?.get(String(msg.sessionId || ''));
    if (gate && gate.phase === 'flushing' && gate.requestId === String(msg.requestId || '')) {
      // Record completion before clearing the gate and its phase durations.
      if (msg.accepted === true) {
        const session = S.sessions.get(String(msg.sessionId || ''));
        if (!session || session._exited || !session.ptyProcess
            || waitState._terminalProcessGeneration(session) !== gate.processGeneration) {
          return imageDelivery._clearTerminalBootstrapGate(client, String(msg.sessionId || ''), {
            cancelWorker: true, detachProvisional: true, reason: 'process-replaced', notify: true,
          });
        }
        const baseSeq = Number(gate.baseSeq || 0);
        const throughSeq = Number(msg.throughSeq);
        if (!Number.isSafeInteger(throughSeq) || throughSeq < baseSeq) {
          return imageDelivery._clearTerminalBootstrapGate(client, String(msg.sessionId || ''), {
            cancelWorker: true, detachProvisional: true, reason: 'session-not-live', notify: true,
          });
        }
        wsOutbound._wsSend(client, S.parseTerminalBootstrapFlushComplete({
          type: 'terminal-bootstrap-flush-complete', id: String(msg.sessionId || ''), baseSeq, throughSeq,
        }), { class: 'interactive', channel: 'terminal-bootstrap', sessionId: msg.sessionId });
        const flushingMs = Number.isFinite(gate.phaseStartedAt) ? Date.now() - gate.phaseStartedAt : 0;
        wsOutbound.recordSessionDiagnostic(msg.sessionId, 'terminal-bootstrap-complete', {
          clientId: String(client?.clientId || '').slice(0, 12),
          socketGeneration: Number(client?.socketGeneration || 0),
          phaseMs: {
            serializing: Number(gate.phaseDurations?.serializing || 0),
            awaitAck: Number(gate.phaseDurations?.['await-ack'] || 0),
            installing: Number(gate.phaseDurations?.installing || 0),
            flushing: flushingMs,
          },
        });
        // Observe the mode dispatch in session_diagnostics.
        if (gate.bootstrapMode === 'keyframe') {
          wsOutbound.recordSessionDiagnostic(msg.sessionId, 'terminal-bootstrap-keyframe', {
            clientBufferLength: Number(gate.clientBufferLength || 0), rows: Number(gate.rows || 0),
          });
        }
      }
      imageDelivery._clearTerminalBootstrapGate(client, String(msg.sessionId || ''), {
        cancelWorker: msg.accepted !== true,
        detachProvisional: msg.accepted !== true,
        reason: msg.accepted === true ? '' : 'session-not-live',
        notify: msg.accepted !== true,
      });
    }
    return;
  }
  if (msg.type === 'visibility-dropped') {
    // The worker posts this when
    // a set-viewing arrives for a terminal it doesn't know about yet -- nothing recorded it
    // before, so the restore-window race left no trace of the dropped viewer update either.
    // The worker reports the dropped set's size as `viewers` (no `visibility` field).
    wsOutbound.recordSessionDiagnostic(msg.sessionId, 'visibility-dropped', { viewers: Number(msg.viewers || 0) });
    return;
  }
  if (msg.type === 'terminal-cursor-normalized') {
    wsOutbound.recordSessionDiagnostic(msg.sessionId, 'terminal-cursor-normalized', {
      axis: msg.axis === 'row' ? 'row' : 'col',
      reason: msg.reason === 'wrap-pending' ? 'wrap-pending' : 'surface-clamp',
      sourceValue: Math.floor(Number(msg.sourceValue) || 0),
      targetValue: Math.floor(Number(msg.targetValue) || 0),
      rows: Math.max(0, Math.floor(Number(msg.rows) || 0)),
      cols: Math.max(0, Math.floor(Number(msg.cols) || 0)),
    });
    return;
  }
  if (msg.type === 'state-sync-client-rejected') {
    const session = S.sessions.get(msg.sessionId);
    const rejectedClientId = String(msg.clientId || '');
    const rejectedGeneration = Number(msg.socketGeneration || 0);
    const rejected = Array.isArray(session?.clients) ? session.clients.find(client => (
      String(client?.clientId || '') === rejectedClientId
      && Number(client?.socketGeneration || 0) === rejectedGeneration
    )) : null;
    if (rejected) {
      // This is the worker's own capacity cap, not a delivery
      // gate -- the client still needs the reply so it stops waiting, but the fence side effects
      // (detach-as-fenced, ledger fenced:true) are deleted.
      wsOutbound._notifyStateSyncClientDetached(msg.sessionId, rejected, { source: 'capacity' });
      S._stateSyncClientLedger.noteSubscription({
        clientId: rejectedClientId,
        socketGeneration: rejectedGeneration,
        sessionId: msg.sessionId,
      });
      wsOutbound._wsSend(rejected, {
        type: 'state-sync-client-rejected',
        id: msg.sessionId,
        reason: String(msg.reason || 'capacity'),
        retryable: true,
      }, {
        class: 'interactive',
        channel: 'state-sync-client-rejected',
        sessionId: msg.sessionId,
      });
    }
    wsOutbound.recordSessionDiagnostic(msg.sessionId, 'state-sync-client-rejected', {
      reason: String(msg.reason || 'capacity'),
      clientFound: !!rejected,
    });
    return;
  }
  // The pending-keyframe registry's capacity cap no longer
  // refuses a request (and 'keyframe-refused' is deleted with that refusal path) -- at capacity
  // it evicts its oldest pending entry instead. Diagnostic only.
  if (msg.type === 'pending-keyframe-evicted') {
    wsOutbound.recordSessionDiagnostic(msg.sessionId, 'pending-keyframe-evicted', {
      evictedSessionId: String(msg.evictedSessionId || ''),
    });
    return;
  }
  if (msg.type === 'keyframe-route-status' || msg.type === 'keyframe-request-status') {
    wsOutbound.recordSessionDiagnostic(msg.sessionId, msg.type, {
      clientId: String(msg.clientId || ''),
      socketGeneration: Number(msg.socketGeneration || 0),
      route: String(msg.route || ''),
      disposition: String(msg.disposition || ''),
      reason: String(msg.reason || ''),
      // Report-only, distinct from `reason` above (the server's own emit/defer verdict)
      // -- this is the CLIENT's stated reason for asking for a keyframe in the first place.
      requestReason: String(msg.requestReason || '').slice(0, 48),
    });
    return;
  }
  // Option B: the worker computed a state-sync frame → forward it to this session's subscribed clients.
  if (msg.type === 'frame') {
    const session = S.sessions.get(msg.sessionId);
    // ROUTE fact, OBSERVE only — the
    // last seq the server saw for this session (monotonic by construction). Read by
    // wake-manifest's `dirty`/`recoveredFrameSeq`; never an input to a deliver/drop/fence/grant
    // decision.
    if (session) session._stateSyncLatestSeq = Math.max(Number(session._stateSyncLatestSeq || 0), Number(msg.seq || 0));
    // Measure the gate before anything is delivered or dropped, so a frame that the restore
    // hold or the fan-out plan later discards still contributes its mouse-mode evidence.
    terminalTail._noteMouseModeFromFrame(session, msg);
    if (session && msg.cursor && Number(msg.cursor.row) > 0 && Number(msg.cursor.col) > 0) {
      session._mirrorCursor = {
        row: Math.floor(Number(msg.cursor.row)),
        col: Math.floor(Number(msg.cursor.col)),
      };
    }
    const interactionIds = session
      ? resumeLifecycle._recordInputEchoFromFrame(session, msg.echoedThroughSeq, Date.now(), {
        targetClientId: String(msg.targetClientId || ''),
        targetSocketGeneration: Number(msg.targetSocketGeneration || 0),
        // `_stampMainArrival` (session-host-manager.js) stamped this frame object
        // when it first touched the main thread; 0 when the sender predates the stamp.
        frameArrivedAt: Number(msg._mainArrivedAt) || 0,
      })
      : [];
    const holdingRestoreFrames = stateSync._stateSyncHoldingRestoreFrames(session);
    if (holdingRestoreFrames) {
      // The hold still returns early, but this dropped frame must be
      // reported to the emitter for every client it would have reached (the same fan-out plan as
      // below). The emitter keeps a WINDOW of unacked frames, so a later delta would otherwise
      // be built on a frame the client never received -- noteUndeliverable resets the window to
      // one keyframe instead. Counters/diag stay.
      const heldPlan = S.planFrameFanout(session.clients, {
        isSubscribed: (client, sessionId) => client?.viewing instanceof Set && client.viewing.has(sessionId),
        targetClientId: msg.targetClientId,
        targetSocketGeneration: Number(msg.targetSocketGeneration || 0),
        sessionId: msg.sessionId,
      });
      for (const client of heldPlan.deliverTo) {
        terminalTail._postFrameUndeliverable({
          sessionId: msg.sessionId,
          clientId: client.clientId,
          socketGeneration: client.socketGeneration,
          seq: msg.seq,
          reason: 'restore-hold',
          wasKeyframe: Number(msg.baseSeq || 0) === 0,
        });
      }
      session._stateSyncRestoreHold.dropped = Number(session._stateSyncRestoreHold.dropped || 0) + 1;
      terminalTail._noteStateSyncFrameDrop(msg.sessionId, 'restore-hold');
      return;
    }
    if (session && session.clients) {
      const frame = {
        type: 'frame', id: msg.sessionId, seq: msg.seq, baseSeq: msg.baseSeq,
        gridRevision: Number(msg.gridRevision || 0),
        baseGridRevision: Number(msg.baseGridRevision || 0),
        keyframe: msg.keyframe === true,
        protocolVersion: Number(msg.protocolVersion || 0),
        kind: String(msg.kind || ''),
        surface: msg.surface,
        changedRows: msg.changedRows,
        rowDigests: msg.rowDigests, ...(typeof msg.surfaceDigest === 'string' && /^[0-9a-f]{64}$/.test(msg.surfaceDigest) ? { surfaceDigest: msg.surfaceDigest } : {}), // whole-surface convergence
        displayStable: msg.displayStable === true,
        scrollbackDelta: Number(msg.scrollbackDelta || 0), ...(Number(msg.scrollbackElidedCount) > 0 ? { scrollbackElidedCount: Number(msg.scrollbackElidedCount) } : {}), // Relay the elided count the client beacons on
        ...(msg.painted && typeof msg.painted === 'object' ? { painted: msg.painted } : {}), // This relay rebuilds the frame from an allowlist; the painted-row state and rows ride it
        targetSocketGeneration: Number(msg.targetSocketGeneration || 0),
        ansiPatch: msg.ansiPatch, cursor: msg.cursor, echoedThroughSeq: msg.echoedThroughSeq, ...relayBoxMeta.spread(msg.sessionId, { loadPressure: S._loadPressure, stallSpans: S._mainloopObservability?.stallSpans?.(), eventLoopIncidents: S._eventLoopIncidents }), // The box's load on the frame meta, at most once per second per session — frames between carry nothing. Folded onto this line so the handler stays at its own function-size budget; the cap and the readers live in lib/relay-box-meta.js, and the hub reads it in lib/relay-typing-rollup.js.
        // Forward the mirror grid dims so the client can detect a resumed-session dimension mismatch
        // (stale taller PTY/mirror vs the client's container-sized terminal) and reassert its own dims.
        rows: msg.rows, cols: msg.cols,
        liveOutputSeq: Math.max(0, Number(msg.liveOutputSeq || 0) || 0),
        outputEpoch: String(msg.outputEpoch || ''),
        requestToken: String(msg.requestToken || ''),
        processGeneration: waitState._terminalProcessGeneration(session),
        resumeGeneration: Number(session?._launchPlanGeneration || 0),
        clearScrollback: !!msg.clearScrollback,
        expectedGridRevision: Number(msg.gridRevision || 0) || undefined,
        lazyHistory: msg.lazyHistory === true || undefined,
        normalizationPasses: Number(msg.normalizationPasses || 0) || undefined,
        payloadBuildCalls: Number(msg.payloadBuildCalls || 0) || undefined,
        interactionIds: [],
      };
      const commonFrameV1 = S.projectFrameForProtocol(frame, S.FRAME_PROTOCOL_V1);
      const commonFrameEncoded = S.prepareFrameFanoutEncoding(commonFrameV1, S.CTM_CLASSIFY_TAIL_BOUND);
      // Only a whole-frame miss (delivered to NOBODY) is the silent-drop bug this defends against —
      // a targeted keyframe skipping every OTHER client in a multi-viewer session is normal routing.
      // frame-fanout
      // eligibility is ws.viewing.has(id) && readyState === 1 -- NOT the general attachment
      // authority (`isSubscribed`, used elsewhere for non-frame purposes).
      const plan = S.planFrameFanout(session.clients, {
        isSubscribed: (client, sessionId) => client?.viewing instanceof Set && client.viewing.has(sessionId),
        targetClientId: msg.targetClientId,
        targetSocketGeneration: Number(msg.targetSocketGeneration || 0),
        sessionId: msg.sessionId,
        frameKind: Number(msg.baseSeq || 0) === 0 ? 'keyframe' : 'diff',
      });
      // The invalid-baseline fence gate is deleted (see
      // lib/state-sync/frame-fanout.js) -- every skip left is 'not-eligible' (not subscribed /
      // socket not open), which has no delivery record in the emitter to clear, so it is traced
      // for typing-latency but never posted as frame-undeliverable.
      for (const skip of plan.skippedClients || []) {
        const skipClient = skip.client;
        const skippedInteractionIds = S._typingInteractionTracingEnabled
          ? S._typingInteractionTraces.forReporter(interactionIds, {
            sessionId: msg.sessionId,
            clientId: skipClient.clientId || '',
            socketGeneration: Number(skipClient.socketGeneration || 0),
          })
          : [];
        for (const interactionId of skippedInteractionIds) {
          wsOutbound._noteTypingInteraction({
            interactionId,
            stage: 'frame-dropped',
            reason: skip.reason,
            at: Date.now(),
            sessionId: msg.sessionId,
            clientId: skipClient.clientId || '',
            socketGeneration: Number(skipClient.socketGeneration || 0),
            frameSeq: Number(msg.seq || 0),
          });
        }
      }
      for (const client of plan.deliverTo) {
        const projectionBoundary = {
          clientId: String(client.clientId || ''),
          socketGeneration: Number(client.socketGeneration || 0),
          sessionId: msg.sessionId,
        };
        const clientInteractionIds = S._typingInteractionTracingEnabled
          ? S._typingInteractionTraces.forReporter(interactionIds, {
            sessionId: msg.sessionId,
            clientId: client.clientId || '',
            socketGeneration: Number(client.socketGeneration || 0),
          })
          : [];
        // The host emitter owns the viewer's baseline; seq/baseSeq/revision forward verbatim,
        // the ledger is diagnostics only.
        let internalPayload = clientInteractionIds.length > 0
          ? { ...frame, interactionIds: clientInteractionIds }
          : frame;
        internalPayload = {
          ...internalPayload,
          socketGeneration: Number(client.socketGeneration || 0),
        };
        const clientFrameProtocol = client.frameProtocol === S.FRAME_PROTOCOL_V2
          ? S.FRAME_PROTOCOL_V2
          : S.FRAME_PROTOCOL_V1;
        let payload;
        let preEncoded;
        try {
          payload = S.projectFrameForProtocol(internalPayload, clientFrameProtocol);
          if (preEncoded === undefined) {
            preEncoded = clientFrameProtocol === S.FRAME_PROTOCOL_V1 && internalPayload === frame
              ? commonFrameEncoded
              : S.prepareFrameFanoutEncoding(payload, S.CTM_CLASSIFY_TAIL_BOUND);
          }
        } catch (error) {
          // A throwing projection can never crash fan-out, but
          // it no longer fences the client, requests a recovery keyframe, quarantines the
          // delivery, or sends 'terminal-frame-delivery-degraded' -- just a rate-limited
          // diagnostic, skip this one frame for this client, and tell the worker via the same
          // frame-undeliverable wire every other skip uses.
          const diagnostic = wsOutbound.projectionFailureDiagnostic({
            ...projectionBoundary,
            protocol: clientFrameProtocol,
            seq: msg.seq,
            surface: internalPayload.surface,
            cursor: internalPayload.cursor,
            error,
          });
          wsOutbound.recordSessionDiagnostic(msg.sessionId, 'terminal-frame-projection-rejected', diagnostic);
          terminalTail._noteStateSyncFrameDrop(msg.sessionId, 'projection-error', client.clientId || '');
          terminalTail._postFrameUndeliverable({
            sessionId: msg.sessionId,
            clientId: client.clientId,
            socketGeneration: client.socketGeneration,
            seq: msg.seq,
            reason: 'projection-error',
            wasKeyframe: Number(msg.baseSeq || 0) === 0,
          });
          continue;
        }
        // The frame
        // channel never calls admission -- one frame in flight per (socket, session) until its
        // ack is the entire backpressure mechanism (lib/state-sync/frame-emitter.js's
        // sweepStalledInFlight), so send admission's stream-high-water/hard-ceiling checks would
        // only ever second-guess a channel that structurally can't build a backlog. The frame
        // channel calls sendFrame, which performs the send without an admission decision; the
        // only non-delivery left is a throwing/closed socket.
        // The frame channel bypasses _wsSend, so its bytes are counted HERE. The
        // frame's byte length is computed ONCE and reused by the ledger and the typing stamp below
        // (each used to recompute the same expression inline). bufferedAmount is read BEFORE the
        // send: the number needed is the backlog this frame was handed behind, not a backlog
        // that already includes the frame itself.
        const frameBytes = Buffer.byteLength(typeof preEncoded === 'string' ? preEncoded : JSON.stringify(payload));
        const frameSocketBufferedBytes = Number(client.bufferedAmount || 0);
        const sendFailed = !S.sendFrame(client, preEncoded !== undefined ? preEncoded : JSON.stringify(payload));
        if (!sendFailed) {
          wsOutbound._recordWsOutbound(S._wsOutbound, 'frame', 'frame', frameBytes);
          if (!(client._stateSyncSourceSeqBySession instanceof Map)) {
            client._stateSyncSourceSeqBySession = new Map();
          }
          client._stateSyncSourceSeqBySession.set(msg.sessionId, Number(msg.seq || 0));
          if (clientFrameProtocol === S.FRAME_PROTOCOL_V2) {
            if (!(client._lastFrameSurfaceEpochBySession instanceof Map)) {
              client._lastFrameSurfaceEpochBySession = new Map();
            }
            client._lastFrameSurfaceEpochBySession.set(
              msg.sessionId,
              Number(payload.surface?.epoch || 0),
            );
          }
          if (Number(msg.baseSeq || 0) === 0) {
            if (!(client._keyframeSeqBySession instanceof Map)) client._keyframeSeqBySession = new Map();
            client._keyframeSeqBySession.set(msg.sessionId, Number(msg.seq || 0));
          }
          session._lastFrameWsOutputAt = Date.now();
          wsOutbound._ensureSessionOutputGapWatchdog(session, msg.sessionId)?.noteFrameDelivered();
          // Observational only: the ledger records what was sent; nothing reads it to decide.
          S._stateSyncClientLedger.noteDelivered({
            clientId: client.clientId || '',
            socketGeneration: client.socketGeneration || 0,
            sessionId: msg.sessionId,
            seq: Number(msg.seq || 0),
            bufferedAmount: Number(client.bufferedAmount || 0),
            frameKind: Number(msg.baseSeq || 0) === 0 ? 'keyframe' : 'diff',
            frameBytes,
            gridRevision: Number(msg.gridRevision || 0),
          });
          for (const interactionId of clientInteractionIds) {
            wsOutbound._noteTypingInteraction({
              interactionId,
              stage: 'frame-sent',
              at: Date.now(),
              sessionId: msg.sessionId,
              clientId: client.clientId || '',
              socketGeneration: Number(client.socketGeneration || 0),
              frameSeq: Number(msg.seq || 0),
              frameKind: Number(msg.baseSeq || 0) === 0 ? 'keyframe' : 'diff',
              frameBytes,
              // The socket backlog this frame was handed behind -- read before the
              // send, so a slow frame with socketBufferedBytes === 0 is browser task-queue time.
              socketBufferedBytes: frameSocketBufferedBytes,
            });
          }
        } else {
          // Bypassing admission means the only drop reason left for this channel is a
          // throwing/closed socket -- 'hard-close' and 'backpressure' cannot happen here any more
          // (that bookkeeping lived in send admission, which the frame channel no longer calls).
          terminalTail._noteStateSyncFrameDrop(msg.sessionId, 'send-error', client.clientId || '');
          terminalTail._postFrameUndeliverable({
            sessionId: msg.sessionId,
            clientId: client.clientId,
            socketGeneration: client.socketGeneration,
            seq: msg.seq,
            reason: 'send-error',
            wasKeyframe: Number(msg.baseSeq || 0) === 0,
          });
          for (const interactionId of clientInteractionIds) {
            wsOutbound._noteTypingInteraction({
              interactionId,
              stage: 'frame-dropped',
              reason: 'send-error',
              at: Date.now(),
              sessionId: msg.sessionId,
              clientId: client.clientId || '',
              socketGeneration: Number(client.socketGeneration || 0),
              frameSeq: Number(msg.seq || 0),
            });
          }
        }
      }
      if (plan.dropReason) {
        terminalTail._noteStateSyncFrameDrop(msg.sessionId, plan.dropReason, msg.targetClientId || '');
        // A targeted keyframe that missed everyone (the
        // requesting client is not found / not open / not subscribed) is never NACKed. Tell the
        // worker the delivery is gone through the EXISTING detach notification so the emitter
        // deletes its in-flight state for that client -- the client's own reconnect/resubscribe
        // (or its no-budget retry) is what produces the next keyframe-req, not a wire refusal.
        // A non-targeted subscribed-miss (broadcast frame, zero subscribers) has no specific
        // client to notify -- and the emitter's noteUndeliverable is already a no-op without one.
        if (msg.targetClientId && (plan.dropReason === 'target-mismatch' || plan.dropReason === 'subscribed-miss')) {
          wsOutbound._postWorkerClientDetached(msg.sessionId, {
            clientId: msg.targetClientId,
            socketGeneration: Number(msg.targetSocketGeneration || 0),
          }, { source: 'frame-fanout-miss' });
        }
      }
    }
    return;
  }
  // Fast path: real-time approval detection from direct PTY feeds.
  // Bypasses all throttle/cooldown — the worker detected a prompt the instant
  // it rendered, so we act immediately regardless of main-thread timing state.
  if (msg.type === 'wait-hint') { // approval-shaped output reached the worker; a trigger to evaluate the screen, never a verdict
    const hinted = S.sessions.get(msg.sessionId);
    if (hinted) S._statusBindings.scheduleWaitEvaluation(hinted, 'approval-hint');
    return;
  }
  if (msg.type === 'approval-alert') {
    const source = msg.source || 'realtime';
    S._pushDebugSnapshot(msg.sessionId, {
      ...msg,
      rawDetected: true,
      hasApproval: true,
      source,
    });
    S._recordApprovalObservation(msg.sessionId, {
      ...msg,
      rawDetected: true,
      hasApproval: true,
      rawText: msg.text,
    }, {
      source,
      policyDecision: 'detected',
    });
    S._handleApprovalDetection(msg.sessionId, msg.text, msg.providerId, source);
    return;
  }

  if (msg.type === 'gate-miss') {
    console.log(`[shadow-approver] gate-miss session=${msg.sessionId.slice(0, 8)} reason=${msg.reason}`);
    S._pushDebugSnapshot(msg.sessionId, {
      ...msg,
      hasApproval: false,
      gateReason: msg.reason,
      text: null,
    });
    S._recordApprovalObservation(msg.sessionId, msg, {
      source: msg.source || 'realtime',
      rawDetected: true,
      gated: false,
      gateReason: msg.reason,
      policyDecision: 'gate_miss',
    });
    S._handleApprovalRescueMiss(msg.sessionId, msg, msg.source || 'gate-miss');
    return;
  }

  // Worker-side state-sync ack-stall watchdog (see lib/state-sync/frame-emitter.js
  // listStalledSessions + lib/headless-term-service.js's sweep interval). The worker already
  // console.warn'd immediately for local visibility; persist a DB diagnostic here so it survives
  // and shows up in session diagnostics history.
  // The heal-target resolution, the forced restore-hold release
  // (the restore hold already has its own bounded release -- settle timer + backstop cap, see
  // lib/resume-replay-dedup.js), and the ack-stall heal ladder itself are all deleted -- the
  // delivery path recovers on its own now (emitter forces a keyframe after 3 s of a lost ack).
  // Only the diagnostic row survives, carrying exactly the reduced fields the worker sends.
  if (msg.type === 'state-sync-ack-stall') {
    wsOutbound.recordSessionDiagnostic(msg.sessionId, 'state-sync-ack-stall', {
      clientId: String(msg.clientId || ''),
      socketGeneration: Number(msg.socketGeneration || 0),
      inFlightSeq: Number(msg.inFlightSeq || 0),
      inFlightKind: String(msg.inFlightKind || ''),
      ackedSeq: Number(msg.ackedSeq || 0),
      lastAckAgeMs: Number(msg.lastAckAgeMs || 0),
      lastAckClientId: String(msg.lastAckClientId || ''),
      sweepResends: Number(msg.sweepResends || 0),
      mirrorRows: Number(msg.mirrorRows || 0),
      mirrorCols: Number(msg.mirrorCols || 0), ignoredAcks: Number(msg.ignoredAcks || 0), lastIgnoredAckSeq: Number(msg.lastIgnoredAckSeq || 0), supersededReleases: Number(msg.supersededReleases || 0), lastSupersededSeq: Number(msg.lastSupersededSeq || 0),
    });
    return;
  } else if (msg.type === 'state-sync-delivery-silent') { recordDeliverySilentRow(wsOutbound, msg); return; }

  // The worker's report that a lost-ack sweep RECOVERED an in-flight frame (the recovery whose 3 s
  // wait is shortened). The worker throttles per session per 30 s and sends the window's count;
  // persist exactly the numeric fields it sends, next to the ack-stall row above.
  if (msg.type === 'state-sync-inflight-recovered') {
    wsOutbound.recordSessionDiagnostic(msg.sessionId, 'state-sync-inflight-recovered', {
      count: Number(msg.count || 0),
      inFlightKind: String(msg.inFlightKind || ''),
      lastInFlightAgeMs: Number(msg.lastInFlightAgeMs || 0),
      stallMs: Number(msg.stallMs || 0),
      hiddenCount: Number(msg.hiddenCount || 0),
    });
    return;
  }

  // The lib/scrollback-archive-capture.js blank-burst and
  // clear-unavailable diagnostics, plus the mirror-alt-enter-covered-rows (see
  // lib/mirror-alt-enter-observer.js), forwarded here over the same postTransport ->
  // pool 'headless-message' -> this listener IPC path 'write-stall' below already uses
  // (these run in the PTY pool process and cannot require('./db') directly). Durable
  // receipt only -- the source already did its own console.warn where applicable.
  if (S.RELAYED_HEADLESS_DIAGNOSTIC_TYPES.has(msg.type)) {
    const { type: _ignoredType, sessionId: _diagSessionId, ...details } = msg;
    wsOutbound.recordSessionDiagnostic(msg.sessionId, msg.type, details);
    return;
  }

  // Worker signal: a headless-terminal write took longer than WRITE_TIMEOUT_MS
  // and was force-advanced. The session's detection should be recovering but
  // this indicates xterm.js is in a degraded state (possibly leading to blank
  // tab + silent approver). Surface to clients and log for debugging.
  if (msg.type === 'write-stall') {
    console.warn(`[shadow-approver] WRITE-STALL session=${msg.sessionId.slice(0, 8)} count=${msg.count} timeoutMs=${msg.timeoutMs}`);
    const session = S.sessions.get(msg.sessionId);
    if (session && session.clients) {
      const payload = JSON.stringify({
        type: 'approver-health',
        sessionId: msg.sessionId,
        status: 'write-stall',
        stallCount: msg.count,
      });
      for (const client of session.clients) {
        if (client.readyState === 1) wsOutbound._wsSend(client, payload);
      }
    }
    return;
  }

  if (S.noteWorkerStageMessage(S._typingInteractionTraces, msg)) return; // report-only
  if (S.noteIfWorkerLoopLag(msg)) return; // report-only
  if (msg.type !== 'feed-result') return;

  // Safety-net path: throttled recheck results
  const buf = S.autoApprovalBuffers.get(msg.sessionId);
  if (!buf) return;
  buf._workerPending = false;

  // Debug: log buffer content periodically (every 30s per session)
  const now = Date.now();
  if (!buf._lastDebug || now - buf._lastDebug > 30000) {
    buf._lastDebug = now;
    if (msg.debugLines.length > 0) {
      console.log(`[shadow-approver:debug] session=${msg.sessionId.slice(0,8)} screen=` +
        JSON.stringify(msg.debugLines));
    }
  }

  // Store every feed-result in the debug ring buffer
  S._pushDebugSnapshot(msg.sessionId, msg);
  S._recordApprovalObservation(msg.sessionId, msg, {
    source: 'recheck',
    policyDecision: msg.hasApproval ? 'detected' : (msg.rawDetected ? 'gate_miss' : ''),
  });

  if (!msg.hasApproval) {
    // `hintDetected` is intentionally broad enough to rescue a partially painted
    // widget. It also matches ordinary post-decision prose such as "approved
    // request", so it cannot keep a durable approval pending after the provider's
    // full-viewport parser confirms that no approval artifact remains.
    if (!msg.rawDetected) {
      S._settleShadowRuntimeApproval(msg.sessionId, {
        status: 'resolved',
        decision: 'provider_prompt_cleared',
        decidedBy: 'provider-reconcile',
        source: 'shadow-approver:recheck',
      });
      // The prompt this delivery_blocked chip was raised for is
      // no longer on screen — clear within this recheck tick.
      S._clearDeliveryBlockedAttention(msg.sessionId, 'prompt-gone');
    }
    if (buf.manualReview && !msg.rawDetected && !msg.hintDetected) {
      S._clearManualApprovalReview(msg.sessionId, 'approval no longer visible');
    }
    if ((msg.rawDetected || msg.hintDetected) && msg.rawText) {
      S._handleApprovalRescueMiss(msg.sessionId, {
        ...msg,
        reason: msg.gateReason,
      }, 'recheck-gate-miss');
    }
    // No match — check if more data arrived while worker was processing
    if (buf.pending) S._dispatchToVtermWorker(msg.sessionId);
    return;
  }

  S._handleApprovalDetection(msg.sessionId, msg.text, msg.providerId, 'recheck');
}));

S._perfTracker.namedInterval('timer:approver-watchdog', () => {
  S._runApproverWatchdogSweep().catch(() => {});
}, S.APPROVER_WATCHDOG_INTERVAL_MS);

// --- Input-Waiting Detection & Notification ---
// Detects when Claude Code is idle and waiting for user input, then notifies clients.
S.idleNotifyState = new Map(); // sessionId -> { timer, notified, lastOutput, buf }

// Extraction (see lib/ui-refresh-suppression-replay.js); the follow-up
// dropped the busy-replay deps (see that module's header).
S._suppressionReplay = S.createSuppressionReplay({
  getSession: (sessionId) => S.sessions.get(sessionId), idleNotifyState: S.idleNotifyState, checkIdleNotify: S.idleNotify.checkIdleNotify, recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic,
  suppressUiRefreshActivity: completeRestore._suppressCtmUiRefreshActivity,
  restoreActivitySuppressed: S.restoreRuntime.restoreActivitySuppressed,
});

// Strip ALL ANSI/xterm escape sequences comprehensively.
//
// Perf: this runs 6+ global regexes over the full input string and is called
// MULTIPLE times on the SAME batch within a single flushOutput pass (each TUI
// classifier — _isCodexSynchronizedTuiRedraw, _isRecentCodexNativeSkillRedraw,
// _isClaudeTuiRedraw, … — re-strips the same bounded tail independently via
// markerTailText). During Codex/Claude typing the batch is a huge multi-frame
// ratatui repaint, so those redundant strips were a top event-loop-block
// contributor. The old 1-entry memo covered only back-to-back identical
// calls; any interleaved strip of a DIFFERENT string (blank-snapshot check,
// another session's flush) evicted it mid-flush. A small keyed LRU (cap 8)
// keeps every string stripped within a flush cluster warm — pure function,
// byte-identical output, so no classification decision can change. NOTE: the
// classifiers deliberately strip a bounded TAIL slice (strip-after-slice); a
// hoisted whole-batch pre-strip would both cost more and change the text they
// see (slice-then-strip ≠ strip-then-slice), so dedupe-by-memo is the correct
// form of "strip once per flush" here.
S._stripAnsiMemo = new Map(); // input -> output, bounded LRU


S.IDLE_PROMPT_PATTERNS = [
  // No Claude entries: an idle Claude composer is the detector's ready composer (claude-code.js detectReadyComposer,
  // recorded as AGENT_READY_COMPOSER). The former Claude-tagged entries never matched (the provider id is
  // 'claude-code'), and every provider tag here must be a key of PROVIDER_STATUS_POLICY (unit-tested).
  // Approval / choice prompts
  { pattern: /Do you want to (proceed|make this edit|create )\S/, reason: 'approval' }, // Approval prompt
  { pattern: /\d+\.\s*Yes.*\d+\.\s*No/s, reason: 'choice' },       // Numbered choice menu
  { pattern: /\(Y\/n\)\s*$/i, reason: 'approval' },                 // Y/n prompt
  { pattern: /Enter to confirm/i, reason: 'choice' },               // Claude Code confirm
  // NOTE: Codex approval/choice widgets are detected by the codex state detector's
  // anchored `detectWaitingInput` (workers/state-detectors/codex.js), NOT by global
  // content regexes here — those matched the agent's printed prose (e.g. "Would you
  // like to run…" quoted in output, the passive "tell Codex what to do differently"
  // interrupt line) and raised false "Approval needed" banners on idle/finished
  // Codex sessions. See isSessionAtLivePrompt / _providerWaitingInputDetection.
  // Shell prompts (for non-Claude sessions)
  { pattern: /[→▶]\s*$/, reason: 'input' },                         // Arrow-style prompts (zsh themes)
  { pattern: /[\$#%]\s*$/, reason: 'input' },                       // Shell prompts: $, #, %
];


// Derive a human-meaningful label for the pending-approval banner from the live
// viewport. For approvals, reuse the auto-approver's parser to surface the actual
// command (escalationCommandParts) — far better than the box-drawing border, the
// numbered Yes/No menu, or the action footer that sit at the bottom of the widget
// (those produced blank/divider-looking banner labels). Falls back to the most
// informative non-junk prompt line. Returns '' when nothing useful is found (the
// caller then falls back to the session title).


// ── Canonical wait-state reconcile ──────────────────────────────────────────
// Single source of truth for the approval/choice "Needs You" card. Re-derives the
// state from the SETTLED headless viewport via evaluateWaitState and owns the card
// idempotently (keyed by fingerprint), so the LIVE UI matches what a restart would
// show — within one tick, without a restart. The historical bug was that the card
// was emitted only by an edge-triggered, multi-detector idle path: if the prompt was
// the last output then silence, and any one gate said "no" on that single pass, the
// card never appeared until a restart re-evaluated a clean frame. This warm reconcile
// is that clean re-evaluation, running continuously.
// (sessionId, launch generation) -> { fp, owner, raisedAt } | undefined (= no card).
// owner records WHO raised the card so the clear gate can be authoritative for
// reconcile's own cards but conservative for escalation cards the provider detector
// can't structurally re-confirm (e.g. Codex). Reconcile is the single clearer.
S._waitStateFp = S.createGenerationScopedMap();

     // require a settled frame (no fresh render mid-flight)


// ── Parked Claude PreToolUse hook approvals ─────────────────────────────────
// A hook-governed Claude session that needs a human keeps its PreToolUse HTTP
// request OPEN while CTM raises the normal escalation card. The human's answer
// (local UI 'approval-resolve', or remote/phone) resolves the parked promise →
// allow/deny is returned to the still-open hook response: no keystroke, no widget,
// bound to the exact tool call (no TOCTOU). If unanswered before the park deadline
// (well under the hook's own 600s timeout), we resolve 'ask' so Claude falls back to
// its native prompt — the proven fail-closed path. One parked request per session
// (the agent blocks on each tool call sequentially).
S.HOOK_PARK_DEADLINE_MS = Math.max(5000, Number(process.env.CTM_APPROVAL_HOOK_PARK_MS) || 590000);
// The Map/promise/timeout mechanics live in lib/approval-hook (unit-tested); the card
// raise/clear side effects stay here. onTimeout fires when a parked request reaches
// the deadline unanswered → clear our card so Claude's native prompt takes over.
S._hookApprovalPark = S.approvalHook.createHookApprovalPark({
  deadlineMs: S.HOOK_PARK_DEADLINE_MS,
  onTimeout: (sessionId, requestId) => {
    const s = S.sessions.get(sessionId);
    if (s) {
      try { const b = S.autoApprovalBuffers.get(sessionId); if (b) b.manualReview = null; } catch {}
      waitState._clearWaitCard(sessionId, s, 'hook-park-deadline', 'escalation');
    }
    // Drop the row-id mapping but leave the approval_decisions row 'escalated':
    // the command needed a human and fell to the native prompt — that belongs
    // in the Permission Pending tab until reviewed there.
    S._hookParkDecisionRow.delete(sessionId);
    try {
      S.runtimeApprovals.recordRuntimeApprovalResolved(S.dbModule, `hook:${requestId}`, {
        ctmSessionId: sessionId,
        adapter: 'claude',
        source: 'approval-hook-timeout',
        requestId,
        status: 'expired',
        decision: 'ask',
        decidedBy: 'timeout',
      });
    } catch (e) {
      console.error('[runtime-approval] hook timeout record failed:', e.message);
    }
    wsOutbound.recordSessionDiagnostic(sessionId, 'approval-hook-park-timeout', { requestId });
  },
});

// approval_decisions row ids for parked hook escalations, so a human answer
// marks the row resolved. A park that times out keeps its row 'escalated' —
// the command genuinely needed a human, which is exactly what the Permission
// "Pending" tab should show (parity with the scrape path's records).
S._hookParkDecisionRow = new Map();

// ── Parked Claude PermissionRequest AskUserQuestion dialogs ──────────
// A CTM-spawned Claude that asks the user a QUESTION fires a PermissionRequest
// hook; CTM holds that request in its own park (SEPARATE from the approval park
// above, so a question never evicts a live approval) while the native dialog stays
// on screen and answerable. The phone answers structurally, the
// terminal answers first, or the deadline lapses — whichever comes first wins.
// The park instance is INSTALLED into lib/approval-hook.js so the pure lib layer
// (the hook route, the resolver and the phone's select_choice handler) reaches this
// one instance without a per-call injected dep through server/init/14.js.
S._hookQuestionPark = S.approvalHook.installQuestionPark(S.approvalHook.createHookApprovalPark({
  deadlineMs: S.HOOK_PARK_DEADLINE_MS,
  onTimeout: (sessionId, requestId) => {
    // The deadline resolves the park to a non-answer, so the hook responds `{}` and Claude
    // keeps the dialog it was already showing. Drop the live form so the NEXT tail frame stops
    // advertising the question.
    S.approvalHook.clearQuestionForm(sessionId);
    wsOutbound.recordSessionDiagnostic(sessionId, 'approval-hook-question-timeout', { requestId });
    terminalTail.requestTerminalTailFlush(sessionId, 'question-timeout');
  },
}), {
  // A parked question writes nothing to the PTY, so force one frame carrying `choice.form`.
  onPark: (sessionId) => terminalTail.requestTerminalTailFlush(sessionId, 'question-park'),
  // EVERY release path — the phone answer, the terminal-first / ingress release and the
  // deadline — must leave the phone with no stale form. The two resolve paths clear the form in
  // lib/approval-hook.js#resolveQuestionPark and land here for the frame; the deadline path clears
  // it in `onTimeout` above (which flushes with its own reason).
  onRelease: (sessionId) => terminalTail.requestTerminalTailFlush(sessionId, 'question-release'),
});

// ── Prompt-intent AI backstop ──────────────────────────────────────────────
// When the structural detectors conflict on an ambiguous frame, an LLM classifies
// the frame's intent (approval/choice/none). Deduped per frame fingerprint; one
// shared cache so the reconcile (card) and approver paths can't disagree.

// Bounded per-(session, frame-fingerprint) verdict cache. NOT a single entry per
// session: a flickering widget alternates frame variants, and a single entry gets
// ping-ponged — every tick re-classifies (an LLM call each) and never settles.
S._promptIntentCache = S.promptIntent.createIntentVerdictCache(4); // sessionId -> fp -> { fp, intent|null, source, at }
S._promptIntentPending = new Map();  // sessionId -> { fp, deadline }
S._promptIntentInflight = new Set();

// While a resume attempt is non-terminal, a slow reconcile tick re-sends the current
// projection so a client that missed the edge-triggered broadcast (dropped socket, attach-race,
// a transition that fired before the client subscribed) is not stuck on a stale projection until
// the attempt happens to transition again. Capped at one republish per session per
// RESUME_PROJECTION_RECONCILE_MS regardless of how often the sweep itself runs.
S.RESUME_PROJECTION_RECONCILE_ENABLED = (process.env.CTM_RESUME_PROJECTION_RECONCILE !== '0');


S._reconcileWaitStateSweepInFlight = false;
S._perfTracker.namedInterval('timer:wait-state-reconcile', () => {
  waitState._runReconcileWaitStateSweep().catch(() => {});
  // The
  // usage-limit sweep RIDES this existing tick — it adds no timer of its own. `tick()` throttles itself
  // to one real run per TICK_MIN_MS and no-ops entirely with no open episode, so an idle fleet pays one
  // call and one length check per reconcile. REPORT: a sweep failure is reported, never fatal to the
  // reconcile tick that carries it.
  try {
    S.usageLimitService?.tick?.();
  } catch (error) {
    S.errorSink.report('wait-reconcile:usage-limit-tick', error);
  }
  // The owner question is LEVEL-triggered, and this tick is what makes it so. An
  // `opened`/`member` whose question the surface refused, or a `cleared` whose close failed, is retried
  // here instead of being lost; `sweep()` throttles itself to one ACTING run per 60 s and returns with
  // no settings read at all when nothing is owed and no episode is open, so an idle fleet pays one call
  // and one length check per reconcile, exactly like the service tick above it. REPORT: a sweep failure
  // is reported, never fatal to the reconcile tick that carries it.
  try {
    S.usageLimitOwner?.sweep?.();
  } catch (error) {
    S.errorSink.report('wait-reconcile:usage-limit-owner-sweep', error);
  }
}, RECONCILE_INTERVAL_MS).unref?.();
// The projection republish runs on its OWN tick, NOT inside _runReconcileWaitStateSweep:
// that sweep early-returns under _underTransientLoadSurge() — i.e. during the post-restart
// restore storm, which is exactly the window where an attached client races the edge
// broadcast and needs the level-triggered resend (observed: server in
// awaiting_user for a stretch while the attached tab still rendered 'loading'). The republish is
// storm-safe by construction: a cheap map walk with at most one targeted send per session
// per RESUME_PROJECTION_RECONCILE_MS, and only for non-terminal resume attempts.
S._perfTracker.namedInterval('timer:resume-projection-republish', () => {
  try {
    waitState._reconcileResumeProjectionRepublish(Date.now());
  } catch (error) {
    S.errorSink.report('resume-projection:republish', error);
  }
}, RECONCILE_INTERVAL_MS).unref?.();

// A transport-layer failure is CTM losing the HTTP/SSE link to the Memda process,
// NOT evidence the turn itself failed: the orchestrator on the other end keeps
// running regardless of what happens to this connection. A dropped frame can make CTM
// write a terminal 'failed' record for a turn that is in fact still running, so CTM must
// not declare a turn dead that it has merely lost sight of. This is a CLOSED set of error codes
// memda-client.js's requestSse can itself raise for the connection dying (never a
// code the orchestrator reports — those carry err.providerError or classify as
// 'provider' via isProviderErrorCode in lib/memda-turn-terminal.js).
S.MEMDA_TRANSPORT_FAILURE_CODES = new Set([
  'MEMDA_SSE_IDLE',
  // Kept for defense-in-depth against an older/rolled-back writer that still
  // sends one oversized frame instead of chunking — the reader now degrades
  // this in-stream so it should no longer reach here at all.
  'MEMDA_SSE_FRAME_TOO_LARGE',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
]);

// The raw transport errorMessage is CTM's own jargon ("Memda SSE frame exceeded
// 1048576 bytes"), which tells the user nothing about what happened to their turn —
// a turn that hit it may in fact still be running. Lead with
// what CTM actually knows and does not know. Shared by the durable transcript notice
// and the live work-bar summary so the two surfaces cannot drift into disagreeing
// about the same event.


// Off-thread Memda history reads are reserved for live runtime context and recovery views.
// Canonical conversation import never consumes this projected array; it advances directly from
// the source byte cursor through requestTargetedConversationImport. On pool failure/degrade/timeout
// this returns null so callers can defer rather than parse on the main thread.
S._memdaHistoryReadBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_MEMDA_HISTORY_READPOOL_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_MEMDA_HISTORY_READPOOL_DEGRADE_COOLDOWN_MS) || 30000),
});
S._MEMDA_HISTORY_READPOOL_TIMEOUT_MS = Math.max(5000, Number(process.env.CTM_MEMDA_HISTORY_READPOOL_TIMEOUT_MS) || 30000);

// Cap oversized tool OUTPUTS for the chat display payload. A single MCP tool result can be many MB
// (a packed session or context dump can return tens of MB). The client
// renders the output in a collapsible card and the server must
// JSON.stringify it — a multi-second main-loop block from ONE message, which message-count windowing
// can't fix because the bytes are tool output, not turns. The full output stays in the durable row
// store / JSONL; the view gets a head slice + a truncation marker (client can offer "load full").
S.MEMDA_DISPLAY_TOOL_OUTPUT_CAP = Math.max(4096, Number(process.env.CTM_MEMDA_TOOL_OUTPUT_DISPLAY_CAP) || 32 * 1024);
S.MEMDA_HISTORY_SERIALIZE_MAX_MESSAGES = Math.max(5, Math.min(60,
  Number(process.env.CTM_MEMDA_HISTORY_SERIALIZE_MAX_MESSAGES) || 20));

// CHEAP freshness check for the Memda durable rows. The DB owner and file watcher publish
// every input to the row-cursor registry; request paths must never stat the JSONL or query SQLite.
// An unseeded cursor is conservatively stale and triggers the existing off-thread catch-up.
S._memdaFreshnessReadKeyMismatchAt = new Map();

S._memdaRowsCatchUpInFlight = new Set();

// A lag-only catch-up (kind 'lag' from catchUpKind) is a LIFECYCLE, not a
// per-request event. One 'memda-history-catchup' diagnostic per session per 30s keeps the
// diagnostics table sampled instead of flooded on every history request during a running
// turn. A stall -- lag
// still open past 60s with no open turn to close it via its own persist imports -- escalates
// to a rate-limited console.error plus a forced re-schedule; the existing dedupe Set inside
// _scheduleMemdaSessionRowsCatchUp already prevents that extra call from piling up imports.
S._memdaHistoryCatchUpEpisodes = new Map();

// A cursor/watermark expiry is a request-shaped event (the client's fence just
// aged out), not a per-session lifecycle like catch-up lag -- but it can fire on every request
// during a busy turn just the same, so sample it identically: one 'memda-history-cursor-expired'
// diagnostic per session per 30s. Eviction may be added to this map later; for now it is small and
// bounded by live session count, same as _memdaHistoryCatchUpEpisodes above.
S._memdaHistoryCursorExpiredDiagnosticAt = new Map();
S._perfTracker.namedInterval('timer:memda-history-catchup-episode-sweep', () => {
  resolveMemda._sweepMemdaHistoryCatchUpEpisodes();
}, 60_000).unref?.();

// After EVERY Memda turn closes — success, failure, OR cancel alike —
// resync the durable session_message_rows store from the JSONL and push `conversation-updated`
// so any subscribed client (attach always subscribes, even mid-restore) refetches.
// Before this fix only the SUCCESS path fire-and-forget-persisted (never notified), so a
// failed/cancelled turn never advanced the durable store or told a live tab anything landed —
// and even a successful turn's tab never got a push telling it to refetch. Fire-and-forget,
// best-effort, off-thread ONLY (allowMainFallback:false — never a synchronous parse on main); a
// dropped sync heals on the next cold rebuild or catch-up sweep. Per-session in-flight dedupe
// mirrors _memdaRowsCatchUpInFlight above so a turn-close sync can't pile up behind a slow parse.
S._memdaTurnCloseSyncInFlight = new Set();
// ONE sandbox participant
// guard shared by BOTH pool engines below (credentials + config). A dev instance joins a pool ONLY when
// `CTM_DEV_POOL_SANDBOX` is on AND EVERY machine row's dial origin is loopback (127.0.0.1 / ::1 /
// localhost). Any non-loopback row logs `pool_sandbox_refused` once and keeps the instance a
// non-participant. `isParticipant()` is RE-EVALUATED on each tick/sweep and each route read, so
// a non-loopback row added later also drops participation. A real (non-dev) instance is unaffected.
let poolSandboxGuard;
try {
  const { createPoolSandboxGuard } = require('../../lib/pool-config');
  const sandboxFlags = require('../../lib/env-flags');
  poolSandboxGuard = createPoolSandboxGuard({
    devInstance: sandboxFlags.ctmDevInstance(),
    sandbox: sandboxFlags.devPoolSandbox(),
    machineRows: () => (S.remoteMachineCatalog && typeof S.remoteMachineCatalog.machineRows === 'function')
      ? S.remoteMachineCatalog.machineRows() : [],
    log: console,
  });
} catch {
  // expected: best-effort wiring — a guard construction failure falls back to the legacy dev default
  // (`participant: !devInstance`), never stops boot.
  poolSandboxGuard = null;
}
function _poolParticipant() {
  if (poolSandboxGuard) return poolSandboxGuard.isParticipant();
  return !require('../../lib/env-flags').ctmDevInstance();
}

// The plugin-parity reconcile's install context. `reconcile.js` builds a
// default ENGINE but no layout and no deps, so this reuses the setup-plugins route's own deps and
// layout: a reconcile install lands exactly where an owner install from Settings does.
function _parityInstallContext() {
  const { pluginDeps, pluginLayout } = require('../../lib/api/setup-plugins');
  const deps = pluginDeps();
  return { layout: pluginLayout(deps.env), deps };
}

// The repository this CTM ships in — the path `scheduleFleetIdleRestart`'s `repoPaths` guard compares
// against (its own default root is resolved the same marker-walk way, through the same helper).
function _parityRepoRoot() {
  return require('@memda/shared/repo-root').resolveRepoRoot(__dirname);
}
// The credential-group engine and its routes, built BEFORE the pool-config loop below so that loop can
// take it as a constructor arg (its per-member sweep runs the credential exchange over the SAME bounded
// forward). SAME participant guard as the config loop. The hub never decrypts and never stores
// plaintext: the engine seals to each member's verified encKey and exchanges ciphertext
// envelopes only. The group adapters (google / ai_keys) are not built yet — until then the bundle is EMPTY, so
// capture lists nothing and the engine is inert but fully wired.
try {
  const { createPoolCredentials } = require('../../lib/pool-credentials');
  const credentialCrypto = require('../../lib/pool-credential-crypto');
  const peerIdentity = require('../../lib/peer-identity');
  const poolCredentialsApi = require('../../lib/api/pool-credentials');
  const machinePool = require('../../lib/api/machine-pool');
  const credIdentityAccess = require('../../lib/instance-identity-access');
  const credRemoteProxy = require('../../lib/remote-machine-proxy');
  const { createPoolCredentialAdapters, createMachineOnlyStatus, createOwnAccountCounter } = require('../../lib/pool-credential-adapters');
  const { memdaOwnerWrite } = require('../parts/02-get-memda');
  const machineOnlyStatus = createMachineOnlyStatus({ memdaOwnerWrite });
  // This machine's OWN Google account counts (its own gws account list, pool imports
  // excluded). Refresh rides the engine tick and the owner status read — never the hub's item count.
  const ownAccountCounter = createOwnAccountCounter({ memdaOwnerWrite });
  const credInstanceId = credIdentityAccess.getInstanceIdentity({ required: false })?.instanceId || '';
  const encIdentity = credentialCrypto.loadEncIdentity({});
  S.poolCredentials = createPoolCredentials({
    db: S.dbModule,
    adapters: createPoolCredentialAdapters({ memdaOwnerWrite }), // The real google/ai_keys adapters
    // This machine's machine-only status rows (Claude CLI / Codex / GitHub / Slack /
    // iMessage), recomputed by the status route before each read.
    machineOnly: () => machineOnlyStatus.rows(),
    // The sync own-account reader the engine's snapshot()/status() derive the google words
    // from (see the SHAPE header of lib/pool-credentials.js).
    ownAccounts: ownAccountCounter,
    crypto: credentialCrypto,
    identity: {
      instanceId: credInstanceId,
      privateKey: encIdentity && encIdentity.privateKey,
      encKey: encIdentity && encIdentity.encKey,
      memberKey: peerIdentity.selfMemberKey({}),
      signDetached: (text) => peerIdentity.signDetached(text),
      // The local capture-by-digest salt (`<dataDir>/peer-identity/pool-cred-salt`); null falls
      // back to the derived per-instance value, so an unwritable data dir is never fatal.
      salt: credentialCrypto.loadCredSalt({}),
    },
    // The members the hub fans out to, WITH their verified peer block (encKey/encKeySig). A catalog
    // that cannot answer is "no members", never a thrown sweep.
    members: () => {
      try { return machinePool.rosterMembers(); } catch { return []; }
    },
    forward: (request) => credRemoteProxy.forwardMachineHttp(request),
    now: () => Date.now(),
    // The shared sandbox guard (function-valued so it re-evaluates each capture/sweep).
    participant: () => _poolParticipant(),
    log: console,
  });
  poolCredentialsApi.configure({
    credentials: S.poolCredentials,
    machineOnly: machineOnlyStatus,
    // The status route collects this before instance.status() so its words are current.
    ownAccounts: ownAccountCounter,
    readJsonRequestBody: require('../parts/04-handle-memda').readJsonRequestBody,
    sendJsonResponse: require('../parts/04-handle-memda').sendJsonResponse,
  });
  poolCredentialsApi.register();
} catch {
  // expected: the credential loop is best-effort background wiring — a failure here must never stop
  // boot, and a missing engine simply means no credential sharing (config replication is unaffected)
}
// The pool-config CAPTURE + FAN-OUT loop — the per-machine half of pool-shared
// configuration. One register row per pool key (lib/pool-config-registry.js), a hybrid-logical-
// clock rev (lib/pool-config-hlc.js), adapters that read/apply/clear the store (lib/pool-config-
// adapters.js via memdaOwnerWrite, the SAME owner write server/init/13.js injects into the setup API),
// a local 15 s tick that captures store changes into registers, and — on the ONE hub — the sweep that
// fans those registers out to every member through `forwardMachineHttp` (one hop). Machine
// overrides are added later and are deliberately absent. The notification pref
// (`ctm.ui_notify_prefs`) is now one of these register rows — its private
// reconciler and peer routes are gone. The pool owns no timer of its own (both timer functions, the
// clock, the db and the catalog are injected) and its tick is unref'd, so it can never keep the
// process alive. Also registers the owner read GET /api/pool/config and the peer write PUT
// /api/pool/config here, so the routes and the instance land in one place.
try {
  const { createPoolConfig } = require('../../lib/pool-config');
  const poolConfigRegistry = require('../../lib/pool-config-registry');
  const { createAdapters } = require('../../lib/pool-config-adapters');
  const poolConfigApi = require('../../lib/api/pool-config');
  const identityAccess = require('../../lib/instance-identity-access');
  const remoteMachineProxy = require('../../lib/remote-machine-proxy');
  const memdaOwnerWrite = require('../parts/02-get-memda').memdaOwnerWrite;
  S.poolConfig = createPoolConfig({
    db: S.dbModule,
    registry: poolConfigRegistry,
    adapters: createAdapters({
      memdaOwnerWrite,
      db: S.dbModule,
      broadcastUiPrefs: (keys, originatorId) => resumeLifecycle.broadcastUiPrefs(keys, originatorId),
    }),
    selfInstanceId: identityAccess.getInstanceIdentity({ required: false })?.instanceId || '',
    machineRows: () => S.remoteMachineCatalog.machineRows(),
    forward: (request) => remoteMachineProxy.forwardMachineHttp(request),
    // The credential engine created just above; the hub's per-member sweep dials it.
    credentials: S.poolCredentials || null,
    now: () => Date.now(),
    // A dev instance built
    // from a primary snapshot carries the primary's machine catalog, so it must never join the pool — no
    // capture tick, no sweep, and 409 pool_dev_instance on both pool-config routes — EXCEPT when
    // CTM_DEV_POOL_SANDBOX is on AND every machine row's origin is loopback (the two-dev proof).
    // Function-valued so it re-evaluates on each tick/sweep.
    participant: () => _poolParticipant(),
    setIntervalFn: (fn, ms) => S._perfTracker.namedInterval('timer:pool-config-tick', fn, ms),
    clearIntervalFn: (handle) => clearInterval(handle),
    log: console,
  });
  S.poolConfig.start();
  poolConfigApi.configure({
    pool: S.poolConfig,
    readJsonRequestBody: require('../parts/04-handle-memda').readJsonRequestBody,
    sendJsonResponse: require('../parts/04-handle-memda').sendJsonResponse,
  });
  poolConfigApi.register();
  // The pool's EXPECTED plugin set — the owner write surface (PUT /api/pool/plugins/
  // expected, POST .../adopt). It shares this instance's pool and the same db module the adapters read,
  // so its `db.setSetting('pool_plugins_expected', …)` IS the adapter's store.
  // The hub-side fan-out behind `GET /api/pool/plugins` and the
  // `plugin_drift` problem. It reads the register off THIS pool instance's snapshot (the register
  // value, never the adapter store), runs the local `machine.state` op for its own box, and dials every
  // other box over the existing relay leg with a 4 s deadline each. It is published as the process
  // collector so `lib/pool-status.js` reads its cache with no fan-out on the status path.
  // Follow-up: read the identity PER CALL, not once at wiring time. This value is the
  // relay `actor.machineInstanceId` the collector stamps on every peer dial — a boot-time snapshot goes
  // stale the moment this box's id is (re)minted, and the receiver then attributes the frame to a
  // machine that no longer exists. A function is read at each use (both `createPluginCollector` and
  // `pluginParityApi.configure` accept `string|Function`).
  const selfInstanceId = () => identityAccess.getInstanceIdentity({ required: false })?.instanceId || '';
  const pluginParityApi = require('../../lib/api/plugin-parity');
  const pluginCollectorModule = require('../../lib/plugin-parity/collector');
  const pluginCollector = pluginCollectorModule.createPluginCollector({
    selfInstanceId,
    listMachines: () => S.remoteMachineCatalog.machineRows(),
    runSelf: async () => {
      const verdict = await require('../../lib/hub-bridge').runLocalOp('machine.state', {}, {});
      return verdict && verdict.ok === true ? verdict.result : null;
    },
    callPeer: async (row, { timeoutMs, machineId } = {}) => {
      const id = String(machineId || (row && row.instanceId) || '');
      const forwarded = await remoteMachineProxy.forwardMachineHttp({
        machine: row,
        pathname: '/api/hub-bridge/relay',
        method: 'POST',
        body: JSON.stringify({
          v: 1,
          op: 'machine.state',
          args: {},
          actor: { machineInstanceId: selfInstanceId(), machineName: '', callerSessionId: '' },
          target: id,
        }),
        deps: { timeoutMs },
      });
      if (!forwarded || forwarded.ok !== true) {
        throw new Error(`machine_unreachable: ${(forwarded && forwarded.error) || 'no answer'}`);
      }
      let body = null;
      try {
        body = JSON.parse(String(forwarded.text == null ? '' : forwarded.text));
      } catch {
        throw new Error('machine_unreachable: unreadable relay answer');
      }
      if (!body || body.ok !== true) {
        const code = (body && body.error && body.error.code) || 'op_failed';
        throw Object.assign(new Error(code), { code });
      }
      return body.result;
    },
    readExpected: () => {
      const snap = typeof S.poolConfig.snapshot === 'function' ? S.poolConfig.snapshot() : null;
      const rows = snap && Array.isArray(snap.registers) ? snap.registers : [];
      const row = rows.find((candidate) => candidate && candidate.key === pluginParityApi.EXPECTED_KEY);
      return row ? { value: row.value, rev: row.rev } : null;
    },
    now: () => Date.now(),
  });
  pluginCollectorModule.setSharedCollector(pluginCollector);
  // The reconcile RUNTIME — the one pass that brings
  // this box to the pool's expected plugin set, run at boot, on a register change, and from the owner's
  // Fix. It is published as the process singleton so the report (lib/plugin-parity/report.js) and the
  // Fix route read the same state; `enabled` is the CTM_PLUGIN_PARITY flag (default ON; '0' disables
  // the two automatic triggers only).
  const parityRuntimeModule = require('../../lib/plugin-parity/runtime');
  const fleetUpdate = require('../../lib/fleet-update');
  const parityRuntime = parityRuntimeModule.createParityRuntime({
    // The expected set lives in the CTM setting `pool_plugins_expected` (the adapter store, written on
    // every box — lib/pool-config-adapters.js `_applyPoolPluginsExpected`). The main thread reads it
    // through the published control snapshot (init/03 forbids a direct `dbModule.getSetting` there),
    // which the DB owner updates on every committed `setSetting`.
    readExpected: () => {
      const value = S._controlSnapshot.getSetting('pool_plugins_expected', null);
      if (value === undefined || value === null || value === '') return null;
      if (typeof value !== 'string') return value;
      try { return JSON.parse(value); } catch { return null; } // expected: an unparseable setting is no expectation
    },
    inventory: () => require('@memda/shared/plugin-host').pluginInventory({ host: 'ctm' }),
    reconcileFn: (options) => {
      const { layout, deps } = _parityInstallContext();
      return require('../../lib/plugin-parity/reconcile').reconcile({ ...options, layout, deps });
    },
    // The owner's Fix is the ONLY restart, and only when it installed something. NOTE the
    // deviation from the named `scheduleLocalApply`: that helper needs a target git sha and
    // refuses `already_current` (lib/fleet-update.js), and a plugin install changes no build sha —
    // the SAME reasoning `fleet-apply.js --idle-restart` states (`skipIfAlreadyRunning: false`).
    // `scheduleFleetIdleRestart` is the existing idle-restart entry point that restarts this box onto
    // its current build.
    scheduleRestart: () => fleetUpdate.scheduleFleetIdleRestart({ repoPaths: [_parityRepoRoot()] }),
    enabled: () => require('../../lib/env-flags').pluginParityEnabled(),
  });
  parityRuntimeModule.setSharedRuntime(parityRuntime);
  pluginParityApi.configure({
    pool: S.poolConfig,
    db: S.dbModule,
    readJsonRequestBody: require('../parts/04-handle-memda').readJsonRequestBody,
    sendJsonResponse: require('../parts/04-handle-memda').sendJsonResponse,
    selfInstanceId,
    collector: pluginCollector,
    // The Fix route reconciles through this runtime and tells a known peer (forward it) from an
    // unknown id (404) by the same machine catalog the pool reads.
    runtime: parityRuntime,
    listMachines: () => S.remoteMachineCatalog.machineRows(),
    // The owner's fix for a PEER box forwards over the EXISTING owner machine channel
    // (lib/api/hub-role.js `forwardOwnerRoute`), so the PEER runs its own reconcile. Required lazily
    // to keep the boot require graph flat.
    forwardOwnerRoute: (...args) => require('../../lib/api/hub-role').forwardOwnerRoute(...args),
  });
  pluginParityApi.register();
  // A replicated expected set applied on this box → reconcile ('register'). Fire-and-forget: the
  // writer must never be blocked or failed by a reconcile (expected.js already swallows a throwing
  // subscriber), and neither path ever restarts the box.
  require('../../lib/plugin-parity/expected').onApplied(() => {
    parityRuntime.run('register').catch((error) => {
      console.warn(`[plugin-parity] register reconcile failed: ${(error && error.message) || error}`);
    });
  });
  // The boot reconcile runs ONCE, here, against the plugins that actually loaded — not
  // before `loadPlugins` — and never blocks boot or restarts the box.
  parityRuntime.run('boot').catch((error) => {
    console.warn(`[plugin-parity] boot reconcile failed: ${(error && error.message) || error}`);
  });
  // The per-box plugin inventory read (`GET /api/plugins/inventory`); its handler and
  // the production report collector carry their own defaults.
  const pluginInventoryApi = require('../../lib/api/plugin-inventory');
  pluginInventoryApi.configure({
    sendJsonResponse: require('../parts/04-handle-memda').sendJsonResponse,
  });
  pluginInventoryApi.register();
} catch {
  // expected: the capture loop is best-effort background wiring — a failure here must never stop
  // boot, and a missing pool simply means no local capture (the notify-prefs path above is unaffected)
}
// Wire the broadcaster into api-prompts.js so handlePutSettings can call it
// without a circular require. Has to run AFTER broadcastUiPrefs is defined.
// The ONE place a
// `ui_tab_order` save is observed. A tab-order change CAPTURES the local saved-tab owner hints
// FIRST and awaits the write, and only then runs the normal broadcast — so a successful PUT is
// causal proof that BOTH the order and its owner hints are persisted before any restart, and no
// observer can see the broadcast before its own hints exist. The result is typed and returned only
// for that relevant update; api-prompts turns a refused capture into a 202 partial, never a silent
// success. The returned object carries a named code only — never an error message.
try {
  const broadcastUiPrefs = resumeLifecycle.broadcastUiPrefs;
  if (typeof broadcastUiPrefs === 'function') {
    S.setUiPrefsBroadcaster(async (keys, originatorId) => {
      if (!Array.isArray(keys) || !keys.includes('ui_tab_order') || !S.remoteTabInterests) {
        return broadcastUiPrefs(keys, originatorId);
      }
      let remoteTabHints;
      try {
        remoteTabHints = await S.remoteTabInterests.capture();
      } catch {
        remoteTabHints = { ok: false, code: 'remote_tab_hints_write_failed', partial: true };
      }
      broadcastUiPrefs(keys, originatorId);
      return { remoteTabHints };
    });
  }
} catch {}
// Wire the read-pool offload for /api/prompt-executions (heavy SELECT * off the request path).
try { S.setPromptExecutionsOffThread(scheduleRecent._listPromptExecutionsOffThread); } catch {}
try { S.setPromptExecutionStatsOffThread(scheduleRecent._getPromptExecutionStatsOffThread); } catch {}
try { S.setPromptStatsOffThread(scheduleRecent._getPromptStatsOffThread); } catch {}
try {
  S.setControlSnapshotReader({
    getSetting: (key, defaultValue) => S._controlSnapshot.getSetting(key, defaultValue),
    getSettingsByPrefix: (prefix) => S._controlSnapshot.getSettingsByPrefix(prefix),
    getPermissionRules: () => S._controlSnapshot.getPermissionRules(),
    getPermRules: (opts) => S._controlSnapshot.getPermRules(opts),
  });
} catch {}
try { S.setRequestControlReader(scheduleRecent._readRequestControlOffThread); } catch {}
S.approvalAgent.setApprovalExecutionSettingReader((key, defaultValue) => S._controlSnapshot.getSetting(key, defaultValue));
S.approvalAgent.setApprovalRunOp(runCtm._runCtmDbWorkerOp); // goal-grounding read, off the DB-owner worker
S.approvalAgent.setApprovalAdmissionRecorder(S._recordApprovalAdmissionTelemetry);
S.approvalAgent.setApprovalRuleAuditRecorder((sessionId, observation) => wsOutbound.recordSessionDiagnostic(sessionId || 'approval-audit', 'approval-broad-rule-observation', observation));
// Approval auto-answer
// writes go through the SAME lifecycle funnel every other write uses.
S.approvalAgent.setLifecyclePtyWriter((session, data, source) => recordLifecycle._writeLifecyclePty(session, data, source));
// Durable codex Network(host) rules that fire more than
// CTM_APPROVAL_REPEAT_MAX times per window stop being auto-answered; this
// reuses the SAME escalate-to-Pending path (and its own 10-min
// _rescueEscalatedSeen cooldown, keyed by promptId — identical fingerprint to
// the repeat counter) that unresolved-rescue prompts already use, so a
// repeat-escalated Network prompt gets exactly one Pending card per window,
// not one per occurrence.
S.approvalAgent.setApprovalRepeatEscalationHandler(({ sessionId, session, interaction, count, windowMs }) => {
  const minutes = Math.max(1, Math.round(windowMs / 60000));
  return S._escalateUnresolvedApprovalToPending(
    sessionId,
    session,
    interaction,
    `CTM auto-answered this ${count}× in the last ${minutes} min — choose: persist / block / keep answering.`,
  );
});
