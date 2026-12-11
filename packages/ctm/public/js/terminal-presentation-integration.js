(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TerminalPresentationIntegration = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function synchronizedFramePacingDecision(frame, disposition) {
    const raw = String(frame && frame.ansiPatch || '');
    const prefix = String.fromCharCode(27) + '[?2026';
    return {
      releaseImmediately: true,
      schedulePaintBoundary: String(disposition || '') === 'applied'
        && raw.includes(prefix + 'h') && raw.includes(prefix + 'l'),
    };
  }

  function recordStateSyncPaintCandidate(session, msg, schedulePaint) {
    const raw = String(msg.ansiPatch || '');
    const syncPrefix = String.fromCharCode(27) + '[?2026';
    session._stateSyncLastPaintReceiptFrame = {
      id: msg.id, seq: Number(msg.seq || 0), baseSeq: Number(msg.baseSeq || 0),
      socketGeneration: Number(msg.socketGeneration || 0), processGeneration: Number(msg.processGeneration || 0),
      outputEpoch: String(msg.outputEpoch || ''), _ctmAtomicTransferId: String(msg._ctmAtomicTransferId || ''),
      interactionIds: Array.isArray(msg.interactionIds) ? msg.interactionIds.slice(0, 16) : [],
      renderSerialAtApplyStart: Math.max(
        0,
        Number(msg._ctmRenderSerialAtApplyStart ?? session._terminalRenderSerial) || 0,
      ),
      projectionGeneration: Math.max(1, Number(session.writer?._writeGeneration) || 1),
      synchronizedFrame: raw.includes(syncPrefix + 'h') && raw.includes(syncPrefix + 'l'),
      presentationAttempts: 0,
    };
    schedulePaint(session);
    // Report-only Codex composer-row divergence probe (see js/terminal/composer-row-divergence.js).
    // `typeof window` keeps this module require-able in node (tests); in the browser the
    // guard is always true and the call is exactly the probe's one-line wiring.
    if (typeof window !== 'undefined' && window.ComposerRowDivergence && typeof _isClientCodexSession === 'function') window.ComposerRowDivergence.observeFrame(session, msg, { isCodexSession: _isClientCodexSession });
  }

  function createTerminalPresentationIntegration(options) {
    const deps = options || {};
    const state = deps.state;

    function generation(session) {
      return Math.max(1, Number(session?.writer?._writeGeneration || 0));
    }

    function inputSeq(session) {
      return Math.max(
        Number(session?._terminalInteractionSequence || 0),
        Number(session?._terminalProviderInputSeq || 0),
      );
    }

    function visible(session) {
      return !deps.isDocumentHidden()
        && !!session?.term
        && (state.activeTab === session._id || deps.isVisibleInSplit(session._id));
    }

    function runtimeFor(session) {
      if (!session || !deps.runtime?.createPresentationRuntime) return null;
      if (!session._terminalPresentationRuntime) {
        session._terminalPresentationRuntime = deps.runtime.createPresentationRuntime({
          deadlineMs: 2000,
          burstIdleMs: 250,
        });
        session._terminalPresentationRuntime.startGeneration(generation(session));
      }
      const runtime = session._terminalPresentationRuntime;
      if (runtime.getGeneration() !== generation(session)) {
        runtime.startGeneration(generation(session));
      }
      return runtime;
    }

    function observePendingInput(session, nowValue) {
      if (!visible(session)) return false;
      const seq = inputSeq(session);
      const inputAt = Number(session._lastTerminalInputAt || 0);
      const now = Number(nowValue || Date.now());
      if (!seq || !inputAt || now - inputAt > 3000) return false;
      const runtime = runtimeFor(session);
      if (!runtime) return false;
      return runtime.observeInputHighWater({
        seq,
        at: inputAt,
        generation: generation(session),
      });
    }

    function noteReceived(session, message) {
      const seq = inputSeq(session);
      if (!session || !seq) return false;
      const now = Date.now();
      const inputAt = Number(session._lastTerminalInputAt || 0);
      if (!session._terminalPresentationRuntime?.hasObligation?.()
          && (!inputAt || now - inputAt > 3000)) return false;
      const runtime = runtimeFor(session);
      if (!runtime) return false;
      const snapshot = runtime.snapshot();
      if (!snapshot.obligation && (!inputAt || now - inputAt > 3000)) return false;
      const currentGeneration = generation(session);
      runtime.observeInputHighWater({ seq, at: inputAt || now, generation: currentGeneration });
      runtime.noteReceived({ throughInputSeq: seq, generation: currentGeneration });
      session._terminalPresentationLastReceivedInputSeq = Math.max(
        Number(session._terminalPresentationLastReceivedInputSeq || 0),
        seq,
      );
      session._terminalPresentationLastReceivedAt = now;
      session._terminalPresentationLastReceivedSource = String(message?.type || 'output').slice(0, 32);
      deps.ensureMonitor();
      return true;
    }

    function noteParsed(session) {
      const runtime = session?._terminalPresentationRuntime;
      if (!runtime?.hasObligation?.()) return false;
      return runtime.noteParsedThroughReceived();
    }

    function noteRendered(session) {
      const runtime = session?._terminalPresentationRuntime;
      if (!runtime?.hasObligation?.()) return false;
      return runtime.noteRenderedThroughParsed();
    }

    function scheduleQualification(session, id) {
      const runtime = session?._terminalPresentationRuntime;
      if (!session || !id || !runtime || !runtime.hasObligation()) return false;
      session._terminalPresentationQualificationPending = true;
      return true;
    }

    function qualify(session) {
      if (!session?._terminalPresentationQualificationPending || !visible(session)) return false;
      const screen = session.term.element || session.container;
      if (!screen?.isConnected || session._rendererContextLostPending === true) return false;
      const runtime = session._terminalPresentationRuntime;
      if (!runtime?.hasObligation?.()) return false;
      session._terminalPresentationQualificationPending = false;
      return runtime.notePresentedThroughRendered();
    }

    function applyRecovery(session, reason) {
      if (!session?._id || !deps.recovery) return false;
      const decision = deps.recovery.recoveryDecision({ reason });
      // The presentation-output-stall keyframe heal is deleted -- a
      // 'keyframe' decision now falls through to report-only, same as 'diagnostic' below; the
      // diag send is unconditional and stays the one signal this path emits.
      if (decision.action === 'recreate-renderer') {
        deps.fallbackRenderer?.(session, reason);
      }
      deps.send({
        type: 'client-diag',
        id: session._id,
        event: 'composer-presentation-stall',
        details: { reason, action: decision.action },
      });
      return true;
    }

    function sweep(now) {
      let keepRunning = false;
      for (const session of state.sessions.values()) {
        const runtime = session?._terminalPresentationRuntime;
        if (!runtime) continue;
        if (!visible(session)) {
          runtime.acknowledgeRecovery();
          session._terminalPresentationRecoveryEvidence = null;
          continue;
        }
        observePendingInput(session, now);
        const seq = inputSeq(session);
        if (Number(session._terminalPresentationLastReceivedInputSeq || 0) >= seq) {
          runtime.noteReceived({ throughInputSeq: seq, generation: generation(session) });
        }
        const decision = runtime.decision(now);
        if (decision.action === 'wait') {
          keepRunning = true;
        } else if (decision.action === 'recover') {
          const confirmation = deps.recovery.confirmRecovery(
            session._terminalPresentationRecoveryEvidence,
            decision.reason,
            decision.reason === 'terminal_apply_gap' ? 1 : 2,
          );
          session._terminalPresentationRecoveryEvidence = confirmation.state;
          keepRunning = true;
          if (confirmation.confirmed) {
            applyRecovery(session, decision.reason);
            runtime.acknowledgeRecovery();
            session._terminalPresentationRecoveryEvidence = null;
          }
        } else {
          session._terminalPresentationRecoveryEvidence = null;
        }
      }
      return { keepRunning };
    }

    return {
      observePendingInput,
      noteReceived,
      noteParsed,
      noteRendered,
      scheduleQualification,
      qualify,
      applyRecovery,
      sweep,
    };
  }

  return { createTerminalPresentationIntegration, synchronizedFramePacingDecision, recordStateSyncPaintCandidate };
});
