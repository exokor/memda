'use strict';

const { WorkerTurnCounter } = require('../worker-turn-counter');
const { formatWorkerTerminalOutput } = require('../worker-terminal-output');
const oauthProxySupervisor = require('../oauth-proxy-supervisor');
const { sessionPolicy } = require('../session-class');
// `recordSessionExit` is the ONE exit writer
// for this path too, so the create-path exit stamps _processExited/_exitSource beside the exit code
// the readers derive from (same surface as retireWorkerOnExit right here).
const { releaseAdmissionOnExit, retireWorkerOnExit, scheduleWorkerObservation, recordSessionExit } = require('./delegate-worker');
// The `created` frame is the client's other ingestion path for a session's lead model, so the
// whole frame is built by the SAME bounded pure transport leaf (it copies the fixed typed whitelist out
// of the payload `_sessionPayload` already produced).
const { buildCreatedSessionPayload } = require('../coding-session-model-public');
// The module carries the
// rationale — a Codex config-load failure is a precondition failure, never a restart-budget consumer.
const { classifyCodexResumeExit } = require('./codex-resume-exit-classify');
const { codexProviderMissingMessage } = require('./codex-native-provider-gate'); // owns the one block sentence
const { titleRank } = require('../session-title/policy'); // Rank the exit-title propagation at rank >= 40
// The pure chooser for the block a deferred exit carries (a direct require, like the two leaves above: the injected `runtime` is built in server.js, which this module does not own).
const { deferBlockForExit } = require('../resume-blocked-wire');
const { noteCodexSpawn, noteCodexOutput, detectCodexUpdateExit, reportCodexUpdateExit } = require('./codex-update-exit');
const { createExitSnapshots } = require('./response-exit-snapshots'); // the exit snapshots
const { finalizeProviderSession } = require('./response-finalize'); // the provider session finalizer

// Best-effort proxy-token revoke for a worker session exiting on the CREATE path (never
// re-attached) -- mirrors server.js's attached-path PTY-exit handler's own revoke call.
// `supervisor` is injected (defaults to the real singleton) so a spy test can assert it
// fires exactly once without needing a real oauth-proxy.
function _revokeWorkerTokenOnCreatePathExit(session, supervisor = oauthProxySupervisor) {
  if (session && session.agentRole === 'worker' && session._workerToken) {
    supervisor.revokeWorkerToken(session._workerToken).catch(() => { /* expected: best-effort token revoke on create-path exit -- an unreachable/already-down proxy must never block session teardown */ });
  }
}

// The exit -> retire delay.
const RETIRE_EXITED_SESSION_DELAY_MS = 750;
function scheduleExitedSessionRetire(retire, setTimer = setTimeout) {
  const retireTimer = setTimer(retire, RETIRE_EXITED_SESSION_DELAY_MS);
  if (retireTimer && typeof retireTimer.unref === 'function') retireTimer.unref();
  return retireTimer;
}

function installResponseRuntime(runtime) {
  const { CTM_FLOW_CONTROL_ENABLED, CTM_FLUSH_VERDICT_MEMO, CTM_INPUT_LATENCY_TELEMETRY, OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES, OUTPUT_FLUSH_MAX_BYTES, PTY_DATA_QUEUE_MAX_CHARS, PTY_OUTPUT_DRAIN_BUDGET_MS, PTY_OUTPUT_DRAIN_SLICE_CHARS, RESUME_EVENT, RESUME_FASTREADY_ENABLED, RESUME_FIRSTFRAME_MS, RESUME_FRAME_UNLOCK_ENABLED, RESUME_LIFECYCLE_V2_ENABLED, RESUME_PHASE, RESUME_PROMPT_FASTPATH_ENABLED, RESUME_VIEWPORT_READINESS_ENABLED, _answerPtyDeviceQueries, _blockResumeAttempt, _clearResumeLoading, _clearScrollbackOnDbOwner, _completeRestoreFromProviderFrame, _completeRestoreFromRuntimeActivity, _detachOwnerMutation, _dispatchResumePromptBeforeRenderedFrame, _ensureSessionOutputGapWatchdog, _executeGeometryRevokeGraceForSession, _fireResumeFirstFrameWatchdog, _forceFlowResume, _hasBufferedBusyStatusPtyEvidence, _hasRawEligiblePrimary, _isActivePtyChunk, _isBusyStatusPtyChunk, _isPtyUserInputEchoActivitySuppressed, _isRenderedFramePtyChunk, _isServerWaitingForInput, _isShuttingDown, _isStatusOnlyPtyChunk, _logResumeOutcome, _markCodexBackgroundTerminalEvidence, _markCodexSpinnerEvidence, _markHeartbeatDirty, _markProviderBusyStatusEvidence, _markServerSessionResumedFromPty, _markServerSessionTurnEvidence, _recordPtyChunkStatus, _maybePromoteResumeInputReadyFromRawSurface, _noteFirstPtyOutputForTyping, _noteTerminalBell, _perfTracker, _perfWrap, _providerIdFromCmd, _providerRestoreRequiresRenderedFrame, _providerResumeRequiresRenderedFrame, _recordLifecycleWakeFirstOutput, _recordLifecycleWakeTuiPainted, _recordResumeRawSurfaceDecision, _releaseResumeStormBudgetIfHeld, _reportWorkerIpc, _resumeAttemptTracker, _resumeLifecycleActive, _resumeLifecycleCoordinator, _resumeRestartArgs, _retireStartupTaskBeforeExitAck, _retireStartupTaskOnDbOwner, _runReadPoolOp, _samplePtyDetectionData, _scheduleFingerprintRefreshAfterOutputQuiet, _scheduleSecondaryPush, _scheduleStateSyncRestoreHoldRelease, _scheduleTurnSettleCleanSnapshotAfterOutputQuiet, _sessionStream, _shouldAutoRestartExitedSession, _stripPtyOutputReplies, _suppressCtmUiRefreshActivity, _useSessionHostProcessForPty, agentSessionKernel, broadcastToSession, bulkOutputFastPathDecision, canResumeAgent, checkAutoApproval, checkIdleNotify, classifyResumeNoise, cleanAutoApprovalBuffer, cleanIdleNotify, clearImmediate, codexLaunchHealth, computeFlushRedrawVerdict, createAgentType, createBoundedFlushScheduler, createFlushCoalesceMemo, createPtyDrainQueue, dbModule, getAgentCapabilities, handleCreatePrepared, isEarlyExit, isSessionResumeBlocked, isSubscribed, markResumeFailureExit, markSessionResumeBlocked, mirrorSessionTitle, planCappedOutputAppend, ptyRuntimeActivityDecision, ptyStartupAttempt, queueEngine, requestTargetedConversationImport, resolveLaunchFallback, restoreRuntime, resumeExitContext, resumeFailureDetail, runTerminalOutputStages, scanTuiInputModes, sessionDiagnostics, sessionExitPersistenceDecision, splitMirrorAndBrowserChunks, statusHooks, terminalOutputBatchSize, terminalOutputFlushDelay, tuiModesChanged, setTimer = setTimeout } = runtime;
  const {
    clearApprovalTransitionSnapshotTimer: _clearApprovalTransitionSnapshotTimer,
    approvalTransitionSnapshotPendingForExit: _approvalTransitionSnapshotPendingForExit,
    scheduleApprovalTransitionCleanSnapshot: _scheduleApprovalTransitionCleanSnapshot,
    sendApprovalTransitionSnapshotBeforeExit: _sendApprovalTransitionSnapshotBeforeExit,
    sendFinalCleanSnapshotBeforeExit: _sendFinalCleanSnapshotBeforeExit,
  } = createExitSnapshots(runtime);

  // Record the spawn binary identity + open the tail before any PTY byte can arrive.
  noteCodexSpawn(runtime.session);

  function _notifyOutputBudgetDirty(sessionId) {
      if (runtime._budgetDirtyNotified) return;
      runtime._budgetDirtyNotified = true;
      runtime.session._outputBudgetDirtyGeneration = Number(runtime.session._outputBudgetDirtyGeneration || 0) + 1;
      for (const client of runtime.session.clients) {
        if (client.readyState === 1 && isSubscribed(client, sessionId)) {
          runtime._wsSend(client, JSON.stringify({
            type: 'terminal-dirty',
            id: sessionId,
            reason: 'output-budget',
            dirtyGeneration: runtime.session._outputBudgetDirtyGeneration,
            socketGeneration: Number(client.socketGeneration || 0),
          }));
        }
      }
    }

  const flushOutput = _perfWrap(`pty:flushOutput:${runtime.id.slice(0, 8)}`, function flushOutput() {
      if (runtime.CTM_FLUSH_BYTE_CAP && runtime.outputFlushTimer) clearTimeout(runtime.outputFlushTimer);
      runtime.outputFlushTimer = null;
      if (!runtime.outputBuf) return;
      let batch = runtime.outputBuf;
      runtime.outputBuf = '';
      runtime.outputBufBytes = 0;
      if (runtime.CTM_FLUSH_BYTE_CAP && !runtime._bypassCompletedSyncFrameCoalescer) {
        const decision = runtime._completedSyncFrameCoalescer.offer(batch, runtime.detectAgentType(runtime.session.cmd || ''));
        if (decision.action === 'hold') {
          if (!runtime._completedSyncFrameReleaseTimer) {
            runtime._completedSyncFrameReleaseTimer = setTimeout(() => {
              runtime._completedSyncFrameReleaseTimer = null;
              const pending = runtime._completedSyncFrameCoalescer.takePending();
              if (pending) _flushForcedOutputBatch(pending, true);
            }, 32);
            if (typeof runtime._completedSyncFrameReleaseTimer.unref === 'function') {
              runtime._completedSyncFrameReleaseTimer.unref();
            }
          }
          return;
        }
        const pending = runtime._completedSyncFrameCoalescer.takePending();
        if (pending) {
          if (runtime._completedSyncFrameReleaseTimer) clearTimeout(runtime._completedSyncFrameReleaseTimer);
          runtime._completedSyncFrameReleaseTimer = null;
          batch = pending + decision.batch;
        } else {
          batch = decision.batch;
        }
      }
      // Phase 3D: scrollback array removed — headless terminal is source of truth.
      // Queue for persistent storage (debounced 1s writes to SQLite)
      runtime._scrollbackPendingChunks.push({ seq: runtime._scrollbackSeq++, data: batch }); runtime.sessionEvents.emit('session:tail-dirty', { id: runtime.id });
      if (!runtime._scrollbackDbTimer) runtime._scrollbackDbTimer = setTimeout(runtime._flushScrollbackToDb, 1000);
      // State-sync is the only terminal render transport (see STATE_SYNC_PREDICT_ENABLED above).
      // The legacy raw-byte classifier/hold/budget pipeline below no longer sends a byte to primary
      // viewers, but fresh sessions were still paying all of its bounded scans for every PTY batch.
      // Resumed sessions already take this direct persist + secondary-projection path in flushOutput2.
      // Keep the old branch dormant for an explicit compatibility experiment, never by accident.
      if (runtime.session._rawTerminalOutputEnabled !== true) {
        if (runtime.session._hasSecondaryViewers) _scheduleSecondaryPush(runtime.session, runtime.id, 'output');
        return;
      }

      const classifierControl = runtime.CTM_CLASSIFY_TAIL_BOUND
        ? runtime._terminalClassifierCarry.advance(batch)
        : null;

      // Approval transition: after auto-approver sends a keystroke, the TUI redraws
      // (erases options, shows spinner). Streaming intermediate frames causes garble.
      // Suppress WS output during the transition; a snapshot is sent when it expires.
      if (runtime.session._approvalTransitionUntil && Date.now() < runtime.session._approvalTransitionUntil) {
        _scheduleApprovalTransitionCleanSnapshot();
        runtime._holdApprovalTransitionOutput(batch);
        return; // skip WS send — headless terminal has the data
      }
      if (runtime.session._approvalTransitionUntil && Date.now() >= runtime.session._approvalTransitionUntil) {
        // Transition just ended — send a clean snapshot instead of garbled intermediate output
        _scheduleApprovalTransitionCleanSnapshot({ immediate: true });
        runtime._holdApprovalTransitionOutput(batch);
        runtime._releaseApprovalTransitionOutput('approval-transition-ended');
        return;
      }

      // Phase 3B: check output budget. If exceeded, skip WS send to prevent
      // event loop saturation during high-throughput output (e.g., `cat` of large file).
      // The headless terminal still receives all data (via direct PTY feed), so
      // snapshot restore on tab switch will have the complete state.
      const flushAgentType = runtime.detectAgentType(runtime.session.cmd || '');
      const recentInputAt = runtime.session._lastInputTs || runtime.session.lastUserInputAt || 0;
      const codexBulkInputRedrawActive = flushAgentType === 'codex' &&
        Number(runtime.session._codexComposerBulkInputRedrawUntil || 0) > Date.now();
      const batchBytes = runtime.CTM_CLASSIFY_TAIL_BOUND
        ? terminalOutputBatchSize(batch, true)
        : batch.length;
      const initialControlMarkers = classifierControl ? classifierControl.summary : null;
      const flushClassifiedText = CTM_FLUSH_VERDICT_MEMO
        ? runtime._flushRedrawMarkers.markerTailText(batch, runtime.stripAnsi, runtime.REDRAW_CLASSIFY_TAIL_BYTES)
        : null;
      const flushRedrawVerdict = CTM_FLUSH_VERDICT_MEMO ? computeFlushRedrawVerdict(batch, {
        agentType: flushAgentType,
        lastInputTs: recentInputAt,
        classifiedText: flushClassifiedText,
        predicates: {
          completeSyncFrame: () => !!(initialControlMarkers?.syncOn && initialControlMarkers?.syncOff),
          recentCodexNativeSkillRedraw: () => runtime._isRecentCodexNativeSkillRedraw(batch, initialControlMarkers, flushClassifiedText),
          codexComposerInputRedraw: () => runtime._isCodexComposerInputRedraw(batch, initialControlMarkers),
          codexSynchronizedTuiRedraw: () => runtime._isCodexSynchronizedTuiRedraw(batch, initialControlMarkers, flushClassifiedText),
          codexNativeRedrawContinuation: () => runtime._isCodexNativeRedrawContinuation(batch, initialControlMarkers),
          claudeTuiRedraw: () => runtime._isClaudeTuiRedraw(batch, initialControlMarkers, flushClassifiedText)
            || runtime._isClaudeTuiRedrawContinuation(batch, initialControlMarkers),
        },
      }) : null;
      const legacyCodexRedrawFastVerdict = !CTM_FLUSH_VERDICT_MEMO
        && (runtime._isRecentCodexNativeSkillRedraw(batch, initialControlMarkers)
          || runtime._isCodexComposerInputRedraw(batch, initialControlMarkers)
          || runtime._isCodexSynchronizedTuiRedraw(batch, initialControlMarkers)
          || runtime._isCodexNativeRedrawContinuation(batch, initialControlMarkers));
      const codexRedrawFastVerdict = runtime.CTM_CLASSIFY_TAIL_BOUND
        && batchBytes >= runtime.OUTPUT_BULK_FAST_PATH_BYTES
        && (flushRedrawVerdict?.isCodexRedraw || legacyCodexRedrawFastVerdict);
      const bulkFastDecision = runtime.CTM_CLASSIFY_TAIL_BOUND
        ? bulkOutputFastPathDecision({
            batchBytes,
            agentType: flushAgentType,
            controlMarkers: initialControlMarkers,
            codexRedraw: codexRedrawFastVerdict,
          })
        : null;
      const bulkOutputFastPath = runtime.CTM_CLASSIFY_TAIL_BOUND
        ? (CTM_FLUSH_VERDICT_MEMO && flushRedrawVerdict.fastRelease) || bulkFastDecision.fast
        : batch.length > runtime.OUTPUT_BULK_FAST_PATH_BYTES &&
          !codexBulkInputRedrawActive &&
          (!recentInputAt || Date.now() - recentInputAt > 1500);
      let isRecentCodexNativeSkillRedraw = CTM_FLUSH_VERDICT_MEMO
        ? flushRedrawVerdict.isCodexRedraw
        : bulkFastDecision?.codexRedraw === true;
      let isClaudeTuiRedraw = CTM_FLUSH_VERDICT_MEMO && flushRedrawVerdict.isClaudeTuiRedraw;
      let outputBudgetApplied = false;
      const applyClassifiedOutputBudget = () => {
        outputBudgetApplied = true;
        if (isRecentCodexNativeSkillRedraw) {
          runtime._markCodexNativeRedrawBudgetSafe();
        } else if (isClaudeTuiRedraw) {
          runtime._markClaudeTuiRedrawBudgetSafe();
        } else {
          runtime._outputBudgetUsed += batch.length;
        }
      };
      if ((!bulkOutputFastPath || isRecentCodexNativeSkillRedraw)
          && !(CTM_FLUSH_VERDICT_MEMO && flushRedrawVerdict.fastRelease)) {
        // Freeze probe: the classifier block still performs an exact linear control-marker
        // summary over the batch, then bounds textual regexes to the visible tail and memoizes
        // repeated coalesce inputs. Capture WHY if the residual pass is slow; context is built
        // lazily so the fast path pays nothing.
        const _classifyStart = Date.now();
        const _classifyBatchLen = batch.length;
        const _emitFlushClassifyProbe = () => {
          const dur = Date.now() - _classifyStart;
          const threshold = _perfTracker.FREEZE_PROBE_MS || 150;
          if (dur < threshold || !_perfTracker.shouldLogPerf(dur)) return;
          let frames = 0;
          try { frames = (batch.match(/\x1b\[\?2026h/g) || []).length; } catch (error) { void error; }
          const bufferedBytes = runtime.CTM_FLUSH_BYTE_CAP
            ? runtime.outputBufBytes
            : Buffer.byteLength(runtime.outputBuf || '', 'utf8');
          const bufferedKB = Math.round(bufferedBytes / 1024);
          console.warn(`[freeze-probe] pty:flushClassify sid=${runtime.id.slice(0, 8)} blocked ${dur}ms batchKB=${Math.round(batchBytes / 1024)} frames=${frames} agent=${flushAgentType} activeSessions=${runtime.sessionRegistry.size} bufferedKB=${bufferedKB}`);
        };
        // Keep the whole classify pass inside one probed `pty:classify` span in addition to
        // the finer flush:* sub-spans. The bounds retain exact control-marker verdicts
        // while making textual scans and duplicate coalescing measurable and bounded.
        const previousFlushCoalesce = runtime._activeFlushCoalesce;
        runtime._activeFlushCoalesce = runtime.CTM_CLASSIFY_TAIL_BOUND
          ? createFlushCoalesceMemo(runtime.coalesceSyncFrames)
          : null;
        let _classifyOutcome;
        try {
          _classifyOutcome = _perfTracker.runSyncProbed('pty:classify', () => {
        // Large Codex pastes can produce hundreds of complete synchronized
        // full-screen repaint frames before the flush timer fires. Drop obsolete
        // complete frames before running text classifiers; otherwise stripAnsi()
        // spends hundreds of ms on states the browser should never render.
        if (flushAgentType === 'codex' || flushAgentType === 'claude') {
          batch = _perfTracker.runSync('flush:coalesce-pre', () =>
            runtime._coalesceInteractiveSynchronizedFrames(batch, true, flushAgentType)
          );
        }
        const stages = runTerminalOutputStages({
          classifyFan: () => CTM_FLUSH_VERDICT_MEMO ? ({
            codex: flushRedrawVerdict.isCodexRedraw,
            claude: flushRedrawVerdict.isClaudeTuiRedraw,
          }) : ({
            codex: runtime._isRecentCodexNativeSkillRedraw(batch, initialControlMarkers)
              || runtime._isCodexComposerInputRedraw(batch, initialControlMarkers)
              || runtime._isCodexSynchronizedTuiRedraw(batch, initialControlMarkers)
              || runtime._isCodexNativeRedrawContinuation(batch, initialControlMarkers),
            claude: runtime._isClaudeTuiRedraw(batch, initialControlMarkers)
              || runtime._isClaudeTuiRedrawContinuation(batch, initialControlMarkers),
          }),
          holds: (_detect) => {
            isRecentCodexNativeSkillRedraw = _detect.codex;
            isClaudeTuiRedraw = _detect.claude;
            const interactiveSyncFrame = _perfTracker.runSync('flush:hold-interactive', () =>
              runtime._holdOrCompleteInteractiveSyncFrame(
                batch,
                isRecentCodexNativeSkillRedraw || isClaudeTuiRedraw
              )
            );
            if (interactiveSyncFrame.held) return true;
            batch = interactiveSyncFrame.batch;
            isRecentCodexNativeSkillRedraw = flushAgentType === 'codex' && interactiveSyncFrame.isRedraw;
            if (interactiveSyncFrame.isRedraw && flushAgentType === 'claude') {
              isClaudeTuiRedraw = true;
            }
            const codexSemanticFrame = _perfTracker.runSync('flush:hold-codex-composer', () =>
              runtime._holdOrCompleteCodexComposerSemanticFrame(batch, isRecentCodexNativeSkillRedraw)
            );
            if (codexSemanticFrame.held) return true;
            batch = codexSemanticFrame.batch;
            isRecentCodexNativeSkillRedraw = codexSemanticFrame.isRedraw;
            batch = _perfTracker.runSync('flush:coalesce-post', () =>
              runtime._coalesceInteractiveSynchronizedFrames(
                batch,
                isRecentCodexNativeSkillRedraw || isClaudeTuiRedraw,
                flushAgentType
              )
            );
            return false;
          },
          outputBudget: applyClassifiedOutputBudget,
        });
        _emitFlushClassifyProbe();
        return stages.held ? 'held' : 'done';
          }, { context: () => ({ bytes: _classifyBatchLen, agent: flushAgentType }) });
        } finally {
          runtime._activeFlushCoalesce = previousFlushCoalesce;
        }
        if (_classifyOutcome === 'held') return;
      }
      if (!outputBudgetApplied) applyClassifiedOutputBudget();
      // Fresh sessions use this flush path; resumed sessions use flushOutput2 below.
      // Keep secondary viewers live in both cases. Without this schedule, a fresh
      // secondary only repainted on geometry-owner handoff and froze between transfers.
      if (runtime.session._hasSecondaryViewers) _scheduleSecondaryPush(runtime.session, runtime.id, 'output');
      // Grace period: after a snapshot restores the terminal, allow output freely
      // for 2s to prevent rapid re-triggering during TUI bursts (Claude Code redraws
      // multiple frames quickly after tool results). Without this, each redraw
      // re-exceeds the budget, creating periodic blackouts.
      // Honor the closure-local _budgetGraceUntil (set by _sendCleanSnapshot)
      // AND a session-level grace (set by handleAttach when serving a snapshot)
      // so PTY redraws right after tab-switch don't re-trip the budget.
      const sessionGraceUntil = runtime.session && runtime.session._budgetGraceUntil ? runtime.session._budgetGraceUntil : 0;
      const effectiveGraceUntil = Math.max(runtime._budgetGraceUntil, sessionGraceUntil);
      if (Date.now() < effectiveGraceUntil) {
        runtime._outputBudgetUsed = 0; // don't accumulate during grace
      }
      // Flow control demotes the output budget to a last-resort ceiling. When a live
      // raw consumer can be paused, NEVER drop+repair (drop-then-snapshot is exactly
      // what left the active frame half-painted) — the client's watermark pauses the
      // PTY before per-flush volume can spike. Hold the accumulator at 0 so it can't
      // false-trip the instant flow control disengages (e.g. the last client
      // disconnects). Fall back to the budget only when there is no client to pause
      // (headless / secondary-only) or a repair cycle is already mid-flight (let it
      // finish rather than interleave raw output with a pending snapshot).
      if (CTM_FLOW_CONTROL_ENABLED && !runtime._budgetSnapshotPending && _hasRawEligiblePrimary(runtime.session, runtime.id)) {
        runtime._outputBudgetUsed = 0;
      } else if (runtime._outputBudgetUsed > runtime.OUTPUT_BUDGET_BYTES || runtime._budgetSnapshotPending) {
        // While snapshot is pending, continue suppressing raw output — raw cursor-up
        // sequences would reference stale positions and cause TUI duplication.
        //
        // CRITICAL: only bytes that arrive AFTER the serialize request was posted
        // to the headless worker need buffering. Earlier bytes feed the headless
        // terminal BEFORE the worker processes the serialize message (worker is
        // single-threaded and processes messages in order), so they ARE reflected
        // in the snapshot. Buffering them too would double-apply them on the
        // client after snapshot replay.
        if (runtime._budgetSnapshotPending && runtime._budgetSerializeRequested) {
          runtime._postSnapshotBuffer += batch;
          if (runtime._postSnapshotBuffer.length > runtime.POST_SNAPSHOT_BUFFER_MAX) {
            runtime._postSnapshotBuffer = runtime._postSnapshotBuffer.slice(-runtime.POST_SNAPSHOT_BUFFER_MAX / 2);
          }
        }
        if (!runtime._budgetSnapshotPending) {
          runtime._budgetSnapshotPending = true;
          runtime._budgetSnapshotPendingSince = Date.now();
          runtime._budgetDirtyNotified = false;
          runtime._budgetSerializeRequested = false;
          runtime._postSnapshotBuffer = ''; // fresh buffer for this snapshot cycle
        }
        _notifyOutputBudgetDirty(runtime.id);
        if (!runtime._budgetSerializeRequested) {
          const elapsed = Date.now() - (runtime._budgetSnapshotPendingSince || Date.now());
          // Debounce the repair snapshot while the burst is still arriving so
          // the headless terminal captures the final state (including sentinels
          // like ===END===) instead of an early partial screen. Bound the wait so
          // an endless stream still gets periodic repair frames.
          if (runtime._outputBudgetResetTimer) clearTimeout(runtime._outputBudgetResetTimer);
          runtime._outputBudgetResetTimer = setTimeout(() => {
            runtime._outputBudgetResetTimer = null;
            runtime._outputBudgetUsed = 0;
            runtime._budgetSerializeRequested = true; // from now on, buffer new bytes
            // Frames were dropped — client terminal is out of sync.
            // Send snapshot to restore correct state. Raw output stays suppressed
            // (via _budgetSnapshotPending) until snapshot is delivered.
            runtime._sendCleanSnapshot(runtime.id, () => {
              runtime._budgetSnapshotPending = false;
              runtime._budgetSerializeRequested = false;
              runtime._budgetSnapshotPendingSince = 0;
              runtime._budgetDirtyNotified = false;
              runtime._budgetGraceUntil = Date.now() + 2000; // 2s grace after snapshot delivery
              // Flush post-snapshot buffer: bytes that arrived while snapshot was
              // in flight. Send as a normal output message — client applies them
              // AFTER the snapshot, producing correct final state.
              if (runtime._postSnapshotBuffer) {
                // State-sync delivers these post-snapshot bytes via the next 'frame' (the worker mirror
                // already holds them) — just clear the buffer. Secondaries get a reflowed snapshot push.
                runtime._postSnapshotBuffer = '';
                if (runtime.session._hasSecondaryViewers) _scheduleSecondaryPush(runtime.session, runtime.id, 'post-snapshot');
              }
            }, {
              restoreSource: 'clean-snapshot',
              reason: 'output-budget',
              allowStaleSnapshotData: true,
            });
            // Safety: clear pending flag after 3s even if snapshot never arrives
            setTimeout(() => {
              if (runtime._budgetSnapshotPending) {
                runtime._budgetSnapshotPending = false;
                runtime._budgetSerializeRequested = false;
                runtime._budgetSnapshotPendingSince = 0;
                runtime._budgetDirtyNotified = false;
                runtime._budgetGraceUntil = Date.now() + 2000;
                // Drop buffer — client will be permanently out of sync, but at
                // least we don't leak memory. This path is a safety net only.
                runtime._postSnapshotBuffer = '';
              }
            }, 3000);
          }, elapsed > 1000 ? 0 : 200); // debounce quiet bursts, but don't starve endless output
        }
        runtime.sessionEvents.emit('session:output', { id: runtime.id, data: batch });
        return; // skip WS send — headless terminal has the data
      }
    });

  function _flushForcedOutputBatch(batch, bypassFrameCoalescer = false) {
      if (!batch) return;
      const pending = runtime.outputBuf;
      const pendingBytes = runtime.outputBufBytes;
      const pendingTimer = runtime.outputFlushTimer;
      runtime.outputBuf = batch;
      runtime.outputBufBytes = Buffer.byteLength(batch, 'utf8');
      runtime.outputFlushTimer = null;
      const previousBypass = runtime._bypassCompletedSyncFrameCoalescer;
      runtime._bypassCompletedSyncFrameCoalescer = bypassFrameCoalescer;
      try {
        flushOutput();
      } finally {
        runtime._bypassCompletedSyncFrameCoalescer = previousBypass;
        runtime.outputBuf = pending;
        runtime.outputBufBytes = pendingBytes;
        runtime.outputFlushTimer = pendingTimer;
      }
    }

  const _cappedFlushScheduler = createBoundedFlushScheduler({
      flush: batch => _flushForcedOutputBatch(batch),
      onIdle: () => {
        if (runtime.outputBuf && !runtime.outputFlushTimer) {
          runtime.outputFlushTimer = setTimeout(flushOutput, terminalOutputFlushDelay(runtime.outputBuf, runtime.session));
        }
      },
    });

  const processPtyData = _perfWrap(`pty:processData:${runtime.id.slice(0, 8)}`, (data) => {
      const now = Date.now();
      _answerPtyDeviceQueries(runtime.session, runtime.id, data, 'feed-primary');
      const rawTerminalData = _stripPtyOutputReplies(runtime.session, runtime.id, data, 'feed-primary');
      if (runtime.session.agentRole === 'worker') {
        runtime.session._workerTurnCounter ||= new WorkerTurnCounter({ agent: runtime.session._workerAgent });
        if (runtime.session._workerTurnCounter.feed(rawTerminalData)) runtime.session._workerTurnCount = runtime.session._workerTurnCounter.count;
        scheduleWorkerObservation(runtime.id, runtime.session);
      }
      const terminalData = formatWorkerTerminalOutput(runtime.session, rawTerminalData);
      if (terminalData) _noteFirstPtyOutputForTyping(runtime.session, now);
      _noteTerminalBell(runtime.session.id, runtime.session, terminalData);
      const detectionData = _samplePtyDetectionData(terminalData);
      // Monotonic output byte counter — read by approval-agent's Phase 3
      // post-keystroke verification (sendApprovalKeystroke in approval-agent.js)
      // and by turn-settle snapshot eligibility. Keep this ahead of any
      // scheduling that uses the output marker so first/short bursts are eligible.
      runtime.session._outputBytesCounter = (runtime.session._outputBytesCounter || 0) + terminalData.length;
      // A provider's first cursor-addressed repaint — active OR idle — is the authoritative
      // "interactive TUI is ready" signal. It ends startup-restore suppression and refreshes the
      // sidebar immediately. Line-oriented startup diagnostics cannot complete this transition.
      const renderedFrameChunk = _isRenderedFramePtyChunk(runtime.session, detectionData);
      let promptBeforeRenderedFrame = false;
      if (renderedFrameChunk || RESUME_PROMPT_FASTPATH_ENABLED) {
        // A prompt can itself be a cursor-addressed frame. Classify the bounded raw attempt tail
        // synchronously before RENDERED_FRAME so normal composer input is never exposed during the
        // viewport classifier's settle delay. The reducer then records the frame while preserving
        // AWAITING_USER, and prompt answer resumes directly into STREAMING.
        promptBeforeRenderedFrame = _dispatchResumePromptBeforeRenderedFrame(runtime.session, detectionData, now);
        _recordLifecycleWakeTuiPainted(runtime.session, now);
      }
      _completeRestoreFromProviderFrame(runtime.session, renderedFrameChunk, now);
      if (renderedFrameChunk && (RESUME_FRAME_UNLOCK_ENABLED || runtime.session._resumeLoading)) {
        if (_resumeLifecycleActive(runtime.session)) {
          if (!RESUME_VIEWPORT_READINESS_ENABLED && runtime.session._resumeLoading) {
            _resumeLifecycleCoordinator.dispatch(runtime.session, {
              type: RESUME_EVENT.INPUT_READY,
              generation: runtime.session._launchPlanGeneration,
              at: now,
              evidence: { source: 'legacy-first-frame' },
            });
          } else if (RESUME_FRAME_UNLOCK_ENABLED || RESUME_FASTREADY_ENABLED) {
            // Fast-ready. Clears _resumeLoading (via _publishResumeLifecycle's phase='streaming'
            // projection) directly off this raw-stream frame detection, instead of waiting on the
            // viewport classifier's headless round-trip to declare READY_SCREEN.
            _resumeLifecycleCoordinator.dispatch(runtime.session, {
              type: RESUME_EVENT.RENDERED_FRAME,
              generation: runtime.session._launchPlanGeneration,
              at: now,
              evidence: { source: 'raw-frame-chunk' },
            });
            if (!promptBeforeRenderedFrame) {
              const rawDecision = _maybePromoteResumeInputReadyFromRawSurface(runtime.session, now, 'raw-frame-chunk');
              _recordResumeRawSurfaceDecision(runtime.session, 'raw-frame-chunk', rawDecision);
            }
          }
        } else if (runtime.session._resumeLoading) {
          _clearResumeLoading(runtime.session, 'first-frame');
        }
      }
      // Strip escape sequences that interfere with the browser terminal:
      // - \e[?1000h/1002h/1003h/1006h/1015h (mouse tracking) — steals mouse from xterm.js selection/scroll
      // - \e[3J (Erase Scrollback) for non-Codex sessions only.
      //
      // Codex's ratatui screen clears pair \e[2J with \e[3J. If CTM strips 3J
      // but keeps 2J, xterm clears the viewport while preserving old scrollback,
      // creating the huge blank pages between repeated Codex prompts after a turn
      // settles. Respect Codex's 3J so the headless and browser terminals agree
      // with the CLI's intent. Keep the historical non-Codex behavior because
      // older shell/Claude replay paths rely on scrollback not being wiped.
      // TWO feeds, one chunk (lib/mirror-feed-sanitize.js splitMirrorAndBrowserChunks, which owns
      // the rule and its load-bearing transform ORDER). `mirrorData` feeds the headless MIRROR and
      // keeps the ?1000/?1002/?1003/?1006/?1015 enables, because the mirror's parsed
      // `term.modes.mouseTrackingMode` is the authority for `frame.surface.mouse`
      // and a mirror fed the browser copy parses
      // no mouse mode at all. `cleanData` feeds the BROWSER -- and the persisted scrollback_log via
      // outputBuf/flushOutput -- and is byte-identical to the pre-change strip-then-sanitize
      // computation (un-stripping would activate the client xterm's own mouse protocol and
      // destroy text selection).
      const { mirror: mirrorData, browser: cleanData } = splitMirrorAndBrowserChunks(
        terminalData,
        runtime.session.cmd || '',
      );

      // Track the app's full-screen TUI input modes from the RAW stream (we strip mouse-tracking from the
      // browser fan-out just above, so the client can't see it). The client keys its wheel→PTY forwarding on
      // this so alt-screen / mouse-mode apps (Codex; Claude "fullscreen rendering") become scrollable — they
      // own their viewport and have no terminal scrollback. Broadcast only on a state change (cheap).
      // Gate on a bare '\x1b' (not just '\x1b[?') and on a carried-over `pending` torn-escape fragment —
      // a DECSET split across chunks (e.g. '...\x1b' | '[?1049h...') would otherwise never be seen because
      // neither half contains the literal '\x1b[?' substring. Always adopt `_nextTui` (it carries `pending`
      // forward even on an unchanged scan) but only broadcast when the actual modes changed.
      if ((runtime.session._tuiModes && runtime.session._tuiModes.pending) || terminalData.indexOf('\x1b') >= 0) {
        const _prevTui = runtime.session._tuiModes;
        const _nextTui = scanTuiInputModes(_prevTui, terminalData);
        const _tuiChanged = tuiModesChanged(_prevTui, _nextTui);
        // `scanTuiInputModes`
        // returns ONLY the DECSET-derived input modes, so the provider-overlay facts are carried across
        // the scan by hand. `overlay` resets to '' when altScreen flips false (the pager cannot
        // outlive the alternate screen); `backtrack` is independent of altScreen.
        runtime.session._tuiModes = {
          ..._nextTui,
          overlay: _nextTui.altScreen ? ((_prevTui && _prevTui.overlay) || '') : '',
          backtrack: (_prevTui && _prevTui.backtrack) || '',
        };
        if (_tuiChanged) {
          try {
            broadcastToSession(runtime.id, runtime.session, {
              type: 'tui-mode', id: runtime.id,
              altScreen: _nextTui.altScreen, appMouse: _nextTui.appMouse, mouseEnc: _nextTui.mouseEnc,
              overlay: runtime.session._tuiModes.overlay, backtrack: runtime.session._tuiModes.backtrack,
            });
          } catch (error) { void error; }
        }
        // Refine the
        // alt-screen fact into an overlay kind and read the primed-backtrack footer from the headless
        // mirror. Reached through the injected runtime dep (server/init/10.js), the way this file reads
        // every other server-side service — lib must not import server. Debounced + async, so it is
        // scheduled, never awaited, on the synchronous output path.
        try { runtime._scheduleCodexProviderOverlayClassify?.(runtime.session); } catch (error) { void error; }
      }

      // Batch output for WS delivery. Only true tiny/plain input echoes get the
      // 1ms path; ANSI/TUI redraw frames get a short coalescing window so typing
      // does not fan out into many tiny websocket/browser writes.
      if (!runtime.CTM_FLUSH_BYTE_CAP) {
        runtime.outputBuf += cleanData;
        if (cleanData && !runtime.outputFlushTimer) {
          runtime.outputFlushTimer = setTimeout(flushOutput, terminalOutputFlushDelay(cleanData, runtime.session));
        }
      } else if (cleanData) {
        const bulkInputActive = Number(runtime.session._codexComposerBulkInputUntil || 0) > now;
        const byteCap = bulkInputActive
          ? OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES
          : OUTPUT_FLUSH_MAX_BYTES;
        const appendPlan = planCappedOutputAppend(runtime.outputBuf, cleanData, byteCap, runtime.outputBufBytes);
        if (appendPlan.flushes.length) {
          if (runtime.outputFlushTimer) clearTimeout(runtime.outputFlushTimer);
          runtime.outputFlushTimer = null;
          _cappedFlushScheduler.enqueue(appendPlan.flushes);
        }
        runtime.outputBuf = appendPlan.pending;
        runtime.outputBufBytes = appendPlan.pendingBytes;
        if (runtime.outputBuf && !_cappedFlushScheduler.pending && !runtime.outputFlushTimer) {
          runtime.outputFlushTimer = setTimeout(flushOutput, terminalOutputFlushDelay(cleanData, runtime.session));
        }
      }

      // Legacy in-process PTYs still feed the shared headless worker through a
      // per-session 16ms batch. Hosted PTYs feed their embedded headless terminal
      // directly in the session host, so the primary process only fans out raw
      // output to browser clients.
      if (!runtime._sessionHostOwnsLiveHeadless(runtime.id)) runtime._enqueueHeadlessFeed(mirrorData);
      // Mark the cached snapshot as stale — the snapshot/attach handlers use
      // this flag to decide whether the cached serialize is still authoritative
      // for the next tab activation. Without this, every attach used to emit
      // two `snapshot` WS frames (cache then fresh) and the user saw a re-
      // render flash on every tab switch.
      if (cleanData && cleanData.length) {
        runtime.session._cachedSnapshotDirty = true;
        // Option B: each restore-repaint chunk re-arms the frame-delivery hold's settle timer, so the
        // keyframe sent on release reflects the FULLY-settled resume repaint, not an intermediate frame.
        if (runtime.session._stateSyncRestoreHold) _scheduleStateSyncRestoreHoldRelease(runtime.session, 'restore-repaint-settled');
      }

      // Defer the activity/status detector fan and heavy post-effects (queueEngine,
      // codex MCP failure record, auto-approval, idle/notify, sessionStream feed,
      // status-hook bus)
      // off this synchronous call. WS dispatch + headless feed + snapshot flag
      // are already done above; the keystroke echo path doesn't depend on any of
      // the deferred work. A single batched setImmediate keeps these in FIFO
      // order while letting the drain finish in <8ms per batch (CPU profile
      // showed cumulative 100s of ms of self-time in queueEngine.feedOutput +
      // checkAutoApproval on hot codex sessions). The
      // Rendered-frame detection remains synchronous above because resume input
      // readiness depends on it. Sidebar/activity evidence can follow one event-
      // loop turn without delaying echo delivery.
      setImmediate(() => {
        // Codex and Claude both emit idle TUI redraws that contain a few printable
        // characters. Classify the bounded tail once output is already enqueued.
        const activeChunk = _isActivePtyChunk(runtime.session, detectionData);
        const statusOnlyChunk = _isStatusOnlyPtyChunk(runtime.session, detectionData);
        const busyStatusChunk = _isBusyStatusPtyChunk(runtime.session, detectionData);
        const busyStatusEvidenceChunk = busyStatusChunk
          || _hasBufferedBusyStatusPtyEvidence(runtime.session, detectionData, now);
        const waitingForInput = _isServerWaitingForInput(runtime.id, runtime.session);
        const suppressedUiRefreshChunk = _suppressCtmUiRefreshActivity(runtime.session, statusOnlyChunk);
        const restoreActivitySuppressed = restoreRuntime.restoreActivitySuppressed(runtime.session, now);
        const suppressedInputEchoChunk = _isPtyUserInputEchoActivitySuppressed(runtime.session, detectionData, {
          statusOnlyChunk,
          busyStatusChunk,
        });
        if (busyStatusEvidenceChunk && !restoreActivitySuppressed && !suppressedInputEchoChunk) {
          _markProviderBusyStatusEvidence(
            runtime.id,
            runtime.session,
            now,
            suppressedUiRefreshChunk ? 'pty-ui-refresh' : 'pty'
          );
        }
        if (!restoreActivitySuppressed) {
          _markCodexBackgroundTerminalEvidence(runtime.session, detectionData, now);
          _markCodexSpinnerEvidence(runtime.id, runtime.session, detectionData, now);
        }
        const { activityChunk, runtimeActivityChunk } = ptyRuntimeActivityDecision({ activeChunk, statusOnlyChunk,
          busyStatusChunk, waitingForInput, suppressedUiRefreshChunk, suppressedInputEchoChunk, restoreActivitySuppressed });
        if (activeChunk && !statusOnlyChunk && !suppressedInputEchoChunk) {
          _scheduleTurnSettleCleanSnapshotAfterOutputQuiet(
            runtime.session,
            suppressedUiRefreshChunk ? 'output-quiet:ui-refresh-suppressed' : 'output-quiet'
          );
          _scheduleFingerprintRefreshAfterOutputQuiet(runtime.session);
        }
        if (busyStatusChunk && waitingForInput && !restoreActivitySuppressed && !suppressedInputEchoChunk) {
          const providerId = runtime.session?._providerId || _providerIdFromCmd(runtime.session?.cmd || '') || 'provider';
          _markServerSessionResumedFromPty(runtime.id, runtime.session, `${providerId}-busy-status`);
        }
        _recordPtyChunkStatus(runtime.session, detectionData, { now, waitingForInput, suppressedUiRefreshChunk, suppressedInputEchoChunk, restoreActivitySuppressed });
        if (runtimeActivityChunk) {
          runtime.session.lastActivity = now;
          runtime.session.lastPtyActivity = now;
          if (runtime.session._activeTurnOpen) _markServerSessionTurnEvidence(runtime.session, now, 'pty-activity', { ledger: false });
          _completeRestoreFromRuntimeActivity(runtime.session, now, _providerRestoreRequiresRenderedFrame(runtime.session));
          // Providers without a frame detector release on their first significant output.
          if (runtime.session._resumeLoading
              && !_providerResumeRequiresRenderedFrame(runtime.session)
              && !classifyResumeNoise(runtime.session._resumeAgentType, detectionData).noiseOnly) {
            if (_resumeLifecycleActive(runtime.session)) {
              if (!RESUME_VIEWPORT_READINESS_ENABLED) {
                _resumeLifecycleCoordinator.dispatch(runtime.session, {
                  type: RESUME_EVENT.INPUT_READY,
                  generation: runtime.session._launchPlanGeneration,
                  at: now,
                  evidence: { source: 'legacy-first-output' },
                });
              } else if (RESUME_FASTREADY_ENABLED) {
                _resumeLifecycleCoordinator.dispatch(runtime.session, {
                  type: RESUME_EVENT.RENDERED_FRAME,
                  generation: runtime.session._launchPlanGeneration,
                  at: now,
                  evidence: { source: 'raw-first-output' },
                });
                const rawDecision = _maybePromoteResumeInputReadyFromRawSurface(runtime.session, now, 'raw-first-output');
                _recordResumeRawSurfaceDecision(runtime.session, 'raw-first-output', rawDecision);
              }
            } else {
              _clearResumeLoading(runtime.session, 'first-output');
            }
          }
        }

        try { queueEngine.feedOutput(runtime.id, detectionData); } catch (e) { void e; /* non-fatal */ }

        if (createAgentType === 'codex') {
          try {
            const failures = codexLaunchHealth.recordCodexMcpFailuresFromOutput(detectionData, { dbModule });
            if (failures.length) {
              if (!runtime.session._codexMcpFailureSeen) runtime.session._codexMcpFailureSeen = new Set();
              for (const failure of failures) {
                const key = `${failure.server}:${failure.reason}`;
                if (runtime.session._codexMcpFailureSeen.has(key)) continue;
                runtime.session._codexMcpFailureSeen.add(key);
                runtime.recordSessionDiagnostic(runtime.id, 'codex-mcp-startup-failure', {
                  server: failure.server,
                  reason: failure.reason,
                });
              }
            }
          } catch (e) { void e; /* non-fatal */ }
        }

        try { checkAutoApproval(runtime.id, runtime.session, detectionData); } catch (e) { void e; /* non-fatal */ }
        try { checkIdleNotify(runtime.id, runtime.session, detectionData); } catch (e) { void e; /* non-fatal */ }

        if (_sessionStream && runtimeActivityChunk) {
          try { _sessionStream.feedPtyActivity(runtime.id); } catch (e) { void e; /* non-fatal */ }
        }

      });
    });

  const _ptyDataQueue = createPtyDrainQueue({
      sliceChars: PTY_OUTPUT_DRAIN_SLICE_CHARS,
      maxChars: PTY_DATA_QUEUE_MAX_CHARS,
      onDiagnostic: ({ evictedChars, queuedChars }) => {
        runtime.recordSessionDiagnostic(runtime.id, 'pty-queue-evict', { evictedChars, queuedChars });
      },
    });

  let _ptyDataDrainTimer = null;

  let _ptyDataDraining = false;

  function _schedulePtyDataDrain() {
      if (_ptyDataDrainTimer || _ptyDataDraining || !_ptyDataQueue.queuedChars) return;
      _ptyDataDrainTimer = setImmediate(() => _drainPtyData(false));
      if (_ptyDataDrainTimer && typeof _ptyDataDrainTimer.unref === 'function') {
        _ptyDataDrainTimer.unref();
      }
    }

  function _drainPtyData(force = false) {
      if (_ptyDataDrainTimer) {
        clearImmediate(_ptyDataDrainTimer);
        _ptyDataDrainTimer = null;
      }
      if (_ptyDataDraining) return;
      _ptyDataDraining = true;
      try {
        _ptyDataQueue.drain({
          force,
          budgetMs: PTY_OUTPUT_DRAIN_BUDGET_MS,
          process: processPtyData,
        });
      } finally {
        _ptyDataDraining = false;
      }
      if (_ptyDataQueue.queuedChars > 0) _schedulePtyDataDrain();
    }

  runtime.session._drainPtyData = _drainPtyData;

  const onRawPtyData = (data) => {
      const text = String(data || '');
      if (!text) return;
      runtime._noteWheelRttOutput(runtime.id);
      const rawOutputAt = Date.now();
      _recordLifecycleWakeFirstOutput(runtime.session, rawOutputAt);
      // RAW output recency for the mid-stream resize guard (_ptyOutputInFlight).
      // Deliberately unfiltered: lastPtyActivity is suppression-classified (a resize
      // arms a 7s UI-refresh window that hides genuine streaming), but a SIGWINCH is
      // dangerous whenever ANY bytes are flowing — including post-redraw repaints.
      runtime.session._lastRawPtyOutputAt = rawOutputAt;
      noteCodexOutput(runtime.session, text); // The updater-exit tail (Codex only)
      _ensureSessionOutputGapWatchdog(runtime.session, runtime.id)?.notePtyOutput(rawOutputAt, Buffer.byteLength(text, 'utf8'));
      _markHeartbeatDirty(runtime.session);
      // _resumeLoading clears as soon as the STREAMING phase is reached (fast-ready), but
      // the coordinator's own tracking (quiet/safety watchdogs, classifier scheduling) must keep
      // running past that point until a real terminal phase — so this raw-byte feed stays open on
      // `_resumeLifecycleActive` too, not just the (now earlier-clearing) `_resumeLoading` flag.
      if (runtime.session._resumeLoading || _resumeLifecycleActive(runtime.session)) {
        const lifecycleWasActive = _resumeLifecycleActive(runtime.session);
        const attemptTail = String(runtime.session._resumeAttemptOutput || '') + text;
        runtime.session._resumeAttemptOutput = attemptTail.slice(-8192);
        const attempt = _resumeAttemptTracker.noteFirstByte(
          runtime.id,
          rawOutputAt,
          runtime.session._launchPlanGeneration,
        );
        // Output-liveness stamp for the first-frame watchdog. Bumped on EVERY resume-loading chunk
        // (not just the first) so a still-streaming transcript replay slides the silence deadline
        // forward — the watchdog fails only after the stream actually goes quiet with no frame.
        runtime.session._resumeLoadingLastOutputAt = rawOutputAt;
        if (lifecycleWasActive) {
          _resumeLifecycleCoordinator.noteOutput(runtime.session, text, rawOutputAt);
        } else if (_providerResumeRequiresRenderedFrame(runtime.session) && !runtime.session._resumeFirstFrameWatchdogTimer) {
          runtime.session._resumeFirstFrameWatchdogTimer = setTimeout(
            () => _fireResumeFirstFrameWatchdog(runtime.session, runtime.id), RESUME_FIRSTFRAME_MS,
          );
        }
        if (attempt && !runtime.session._resumeFirstByteLoggedAt) runtime.session._resumeFirstByteLoggedAt = rawOutputAt;
      }
      // The first-byte watchdog's contract is literally "no bytes AT ALL" — cancel it here
      // on the raw unfiltered stream, rather than at the (semantic) activity/frame clears below,
      // so it can never misfire against a real resume that is merely slow to paint a first frame.
      if (runtime.session._resumeFirstByteWatchdogTimer) {
        clearTimeout(runtime.session._resumeFirstByteWatchdogTimer);
        runtime.session._resumeFirstByteWatchdogTimer = null;
      }
      _ptyDataQueue.push(text);
      _schedulePtyDataDrain();
    };

  const ptyDataHandler = CTM_INPUT_LATENCY_TELEMETRY
      ? _perfWrap('pty:onData:raw', onRawPtyData)
      : onRawPtyData;

  // The production-used cleanup FACTORY captures the exact owner and the TRUSTED host
  // classification BEFORE this handler is installed; the handler then passes its FULL event through it.
  const leadRouteCleanup = runtime.session.agentRole === 'worker' ? null : require('./lead-route-launch').createLeadRouteLifetimeCleanup({ sessionId: runtime.session.id, ownership: runtime.session._leadRouteTokenOwnership, hosted: _useSessionHostProcessForPty() === true });
  // Classify THIS attempt's buffer — never scrollback — before the
  // auto-restart decision, and block a Codex config-load failure instead of spending the budget.
  // Moved verbatim out of `onPtyExit`, whose own-line budget sits exactly at its ratchet, into
  // this sibling helper. Behaviour is unchanged (same diagnostic, same block arguments, same order);
  // it returns the classification so the exit handler can keep naming what was blocked.
  function _blockCodexProviderMissingResumeExit(agentType, exitedBeforeResumeReady, exitCode) {
    const codexProviderMissingExit = (agentType === 'codex' && exitedBeforeResumeReady) ? classifyCodexResumeExit(runtime.session._resumeAttemptOutput || '') : null;
    if (!codexProviderMissingExit) return null;
    runtime.recordSessionDiagnostic(runtime.id, 'codex-provider-missing-exit', { provider: codexProviderMissingExit.provider, exitCode });
    // Marked ONCE. This is what makes the auto-restart decision below false
    // (`resumeBlocked: isSessionResumeBlocked(runtime.id)`), so `handleCreatePrepared` is never
    // scheduled for this exit; the flow then falls through to the ordinary exit-persistence path,
    // which sees the session already blocked and keeps the placeholder + startup recipe as is.
    markSessionResumeBlocked(runtime.id, {
      code: 'codex_provider_missing', detail: codexProviderMissingExit.line, agentType: 'codex', deterministic: true,
      message: codexProviderMissingMessage(codexProviderMissingExit.provider),
    }, 'codex-provider-exit');
    return codexProviderMissingExit;
  }
  const onPtyExit = async (exitEvent) => {
      const { exitCode, signal, exitSource } = exitEvent || {};
      runtime.sessionInputAuthority.observeProvider({ sessionId: runtime.id, status: 'exited' });
      runtime.session._ptyExitLifecycle = {
        stage: 'capturing-viewport',
        generation: Math.max(0, Number(runtime.session._launchPlanGeneration) || 0),
        startedAt: Date.now(),
        completedAt: 0,
      };
      // safety net: the PTY is gone one way or another, so no more resume-loading
      // parsing can happen for it. `_clearResumeLoading` (below, via the exit-before-ready
      // branch) is the primary release point; this covers the rare case where resume-loading
      // tracking never engaged for this session (e.g. disabled) while it still held a slot.
      _releaseResumeStormBudgetIfHeld(runtime.session);
      // Don't let a grace-deferred geometry revoke outlive the PTY it was
      // guarding ownership of.
      _executeGeometryRevokeGraceForSession(runtime.id);
      if (runtime.session.agentRole === 'worker') {
        if (typeof runtime.session._drainPtyData === 'function') runtime.session._drainPtyData(true);
        processPtyData('\n');
      }
      // Mirrors server.js's attached-path PTY-exit handler -- revoke a worker
      // session's proxy token on its OWN exit too, at the same point in the exit sequence
      // (right after the geometry-revoke grace, before the `_isShuttingDown`/`_parking`
      // early returns below) so a worker whose whole lifetime stays on the create path --
      // never re-attached, so it never reaches server.js's PTY-exit handler -- still gets
      // its token revoked, even during shutdown. Before this fix only the attached path
      // ever revoked; a create-path-only worker leaked a live token for the rest of its
      // 24h10m TTL. Extracted to a named, exported helper (below module.exports) so
      // tests-integration/api-sessions-delegate.test.js can spy on it directly
      // without reconstructing this whole closure's free-variable graph.
      _revokeWorkerTokenOnCreatePathExit(runtime.session, oauthProxySupervisor);
      // A routed LEAD's token is revoked on the
      // same PTY exit (fire-and-forget; the helper no-ops for a session with no live lead token).
      if (leadRouteCleanup) await require('./native-lead-lifetime').runLeadRouteLifetimeCleanup(leadRouteCleanup, exitEvent, { reason: 'session-exit' });
      // Lifecycle mirrors server.js's attached-path twin -- report this worker's ending to
      // admission (a 429 ending records a throttle and the provider's Retry-After) on ITS OWN exit
      // too, at the same point in the sequence as the token revoke right above, so a create-path
      // worker's ending is never unreported.
      releaseAdmissionOnExit(runtime.session, exitCode);
      // Lifecycle stamp terminal_at + arm the retirement timer on
      // THIS exit too. Stamp _exitCode here (getWorkerStatus reads it); repeats further down.
      // The shared writer stamps the same three
      // fields AND _processExited/_exitSource (session-host loss rides to getWorkerStatus as
      // worker_host_lost).
      recordSessionExit(runtime.session, { exitCode, signal, exitEvent });
      retireWorkerOnExit(runtime.session);
      const initialResumeExit = resumeExitContext(runtime.session);
      const resumePhaseAtExit = runtime.session._resumeAttemptState?.phase || '';
      const hasV2ResumeAttempt = RESUME_LIFECYCLE_V2_ENABLED
        && Number(runtime.session._resumeAttemptState?.generation || 0) > 0;
      const exitedBeforeResumeReady = hasV2ResumeAttempt
        ? resumePhaseAtExit !== RESUME_PHASE.READY && resumePhaseAtExit !== RESUME_PHASE.CANCELLED
        : initialResumeExit.failedBeforeReady;
      const lifecycleAlreadyBlocked = resumePhaseAtExit === RESUME_PHASE.BLOCKED;
      let resumeExitViewport = '';
      if (hasV2ResumeAttempt) {
        try { resumeExitViewport = String(await runtime._getHeadlessViewportText(runtime.id, 900) || ''); } catch (error) { void error; }
        runtime.session._ptyExitLifecycle.stage = 'coordinator-exit';
        _resumeLifecycleCoordinator.onExit(runtime.session, {
          generation: runtime.session._launchPlanGeneration,
          at: Date.now(),
          exitCode,
          signal,
          evidence: { viewport: resumeExitViewport },
        });
      }
      // Clean up resume-check timer if session exits before the check fires
      if (runtime.session._resumeCheckTimer) { clearTimeout(runtime.session._resumeCheckTimer); runtime.session._resumeCheckTimer = null; }
      if (runtime.session._codexRolloutMaterializeTimer) {
        clearTimeout(runtime.session._codexRolloutMaterializeTimer);
        runtime.session._codexRolloutMaterializeTimer = null;
      }
      if (runtime.session._fingerprintQuietTimer) { clearTimeout(runtime.session._fingerprintQuietTimer); runtime.session._fingerprintQuietTimer = null; }
      // The process is gone — the first-byte watchdog no longer applies (there will never
      // be a byte), and an honest exit-driven signal (below) supersedes it either way.
      if (runtime.session._resumeFirstByteWatchdogTimer) {
        clearTimeout(runtime.session._resumeFirstByteWatchdogTimer);
        runtime.session._resumeFirstByteWatchdogTimer = null;
      }
      if (runtime.session._resumeFirstFrameWatchdogTimer) {
        clearTimeout(runtime.session._resumeFirstFrameWatchdogTimer);
        runtime.session._resumeFirstFrameWatchdogTimer = null;
      }
      if (exitedBeforeResumeReady && !lifecycleAlreadyBlocked) {
        const detail = resumeExitViewport
          || resumeFailureDetail(runtime.session._resumeAgentType, runtime.session._resumeAttemptOutput || '');
        const failedAttempt = _resumeAttemptTracker.fail(runtime.id, {
          generation: runtime.session._launchPlanGeneration,
          detail,
          endedAt: Date.now(),
          exitCode,
        });
        markResumeFailureExit(runtime.session, {
          code: failedAttempt?.blocked ? 'resume_exit_loop' : 'resume_exit_before_ready',
          source: 'pty-exit',
        });
        // A clean `exit 0` is not a resume
        // failure regardless of which phase the attempt was in when the process exited — the
        // previous `resumePhaseAtExit === RESUME_PHASE.STREAMING` guard meant an exit 0 landing in
        // any OTHER phase (LOADING/SPAWNING/AWAITING_USER) was still stamped 'exit-before-ready',
        // polluting the outcome stats depends. `exitedBeforeResumeReady`/`failedAttempt`
        // above (retry/quarantine accounting) are unchanged — this only affects which OUTCOME
        // STRING lands on the [resume] line and diagnostics ring.
        const resumeExitOutcome = exitCode === 0
          ? 'exit-clean-before-ready'
          : 'exit-before-ready';
        _logResumeOutcome(runtime.session, resumeExitOutcome, {
          endedAt: Date.now(),
          exitCode,
          blocked: !!failedAttempt?.blocked,
          code: failedAttempt?.blocked ? 'resume_exit_loop' : '',
        });
        if (failedAttempt?.blocked) {
          const label = getAgentCapabilities(runtime.session._resumeAgentType).label || 'The agent';
          _blockResumeAttempt(
            runtime.session,
            'resume_exit_loop',
            `${label} exited ${failedAttempt.failures} times while resuming.`,
            detail,
          );
        } else {
          _clearResumeLoading(runtime.session, 'pty-exit');
        }
      }
      // Flow control: the PTY is gone — clear any pause state + watchdog timer.
      _forceFlowResume(runtime.session, runtime.id, 'pty-exit');
      runtime.session._outputGapWatchdog?.dispose();
      runtime.session._outputGapWatchdog = null;
      // Flush any remaining buffered output before sending exit
      if (runtime.session.agentRole !== 'worker' && typeof runtime.session._drainPtyData === 'function') runtime.session._drainPtyData(true);
      if (runtime.outputFlushTimer) { clearTimeout(runtime.outputFlushTimer); flushOutput(); }
      runtime._flushInteractiveSyncFrameBuffer();
      // Flush pending scrollback to DB
      if (runtime._scrollbackDbTimer) { clearTimeout(runtime._scrollbackDbTimer); runtime._flushScrollbackToDb(); }
      // Check for a pending parkExitResolve BEFORE the _isShuttingDown early
      // return, not after. `_waitForLifecycleExit` (reused by the clean-provider-exit
      // quiesce path below) lazily creates `_parkExitResolve` the moment something
      // starts waiting on this session's exit -- but `_isShuttingDown` is already true
      // by the time process-exit quiesce runs (set in shutdown()/restart() before
      // `_quiesceSessionsForProcessExit`). The original ordering (isShuttingDown
      // return first) meant that promise could NEVER resolve during shutdown, even
      // though `session._parking` is false there -- it only becomes true via the
      // explicit parkSession() flow. Checking parkExitResolve's mere existence (not
      // just `_parking`) is behavior-preserving for the existing park flow (which
      // always sets both together) and additionally unblocks quiesce's wait.
      // Review fix on top of that: resolve the waiter UNCONDITIONALLY, but keep the early
      // return scoped to `_parking || _isShuttingDown`. `_waitForLifecycleExit` is called
      // before parkSession's abort gates and `_parkExitResolve` is never cleared on an
      // aborted park -- treating its mere existence as "swallow this exit" would make any
      // session that survived an aborted park skip normal exit handling (crash detection,
      // startup-task retention) on every later exit. Resolving an unawaited promise is
      // harmless; skipping crash handling is not.
      if (typeof runtime.session._parkExitResolve === 'function') {
        runtime.session._parkExitedAt = Date.now();
        runtime.session._parkExitResolve({ exitCode, signal });
      }
      if (runtime.session._parking) return;
      if (_isShuttingDown) return;

      // Stamp session._exitCode
      // unconditionally, as early as the attached path does, so delegate-worker.js's
      // getWorkerStatus can always derive 'failed'/'report_ready' from it -- this create
      // path was the inventory gap the attached path already closed.
      runtime.session._exitCode = exitCode; runtime.session._processExited = true; // The later unconditional stamp records the exit too
      const isWorkerSession = runtime.session.agentRole === 'worker';

      // Determine if this is a crash (non-zero exit, not user-initiated kill) for a
      // coding agent session that can be resumed. Crash exits keep the startup_task
      // entry and attempt auto-restart so transient failures (network drop, API
      // timeout) don't permanently lose active sessions.
      const agentType = runtime.detectAgentType(runtime.session.cmd);
      const isResumable = canResumeAgent(agentType);
      // Readiness, not the provider's exit code, decides whether a resume attempt failed. Some CLIs
      // exit 0 after printing only a continuation hint; those attempts still need the same bounded
      // retry path as an exit 1 rather than being mistaken for a completed terminal lifecycle.
      const maxAutoRestarts = 3;
      const restartCount = runtime.session._autoRestartCount || 0;
      // The classification + block live in the sibling helper above.
      const codexProviderMissingExit = _blockCodexProviderMissingResumeExit(agentType, exitedBeforeResumeReady, exitCode);
      // A worker continuation does launch `-p --resume` / `exec resume`, but its exit is terminal and
      // never an interactive auto-restart (that would relaunch it as a TUI under the worker's identity,
      // stuck at worker-status 'starting'). lib/session-class.js declares that: relaunchFromRestore=false.
      // The two-fact
      // updater-exit test (spawn identity vs exit identity + the vendor success line) feeds the gate.
      const codexUpdateExit = await detectCodexUpdateExit(runtime.session, { exitCode, signal });
      const shouldAutoRestart = sessionPolicy(runtime.session).relaunchFromRestore && _shouldAutoRestartExitedSession({
        intentionalKill: runtime.session._intentionalKill,
        exitCode, signal, // A signal-only death must reach the gate, not just the card
        isResumable,
        exitedBeforeResumeReady,
        hasResumeIdentity: !!runtime.session._claudeSessionId,
        restartCount,
        maxAutoRestarts,
        resumeBlocked: isSessionResumeBlocked(runtime.id),
        updatedAgent: codexUpdateExit.updated,
      });
      // The diagnostic + log line live in the leaf; a no-op unless `updated`.
      reportCodexUpdateExit(runtime, codexUpdateExit, shouldAutoRestart);

      const sendExitPayload = (type) => {
        const payload = JSON.stringify({
          type,
          id: runtime.id,
          exitCode,
          signal,
          resumeAttempt: exitedBeforeResumeReady,
          ...(type === 'exit' && runtime.session._userCloseAccepted ? { intentional: true } : {}),
        });
        // The exit verdict is a session-LIFECYCLE notice, not an output frame, so it must not be
        // scoped to `clients` alone. `clients` is the frame-fanout set (lib/ws/lifecycle.js `_viewGainId`),
        // and a tab switch removes this socket from it (`_viewLoseId`) -- yet the client keeps the session
        // row and only the `exit` frame sets `s._exited`, which is what makes onSessionsList() PRESERVE the
        // row instead of disposing it (public/index.html:24250/24263-24271). Measured before this fix: a
        // multi-tab exit delivered to 0 recipients and the row vanished as `element(s) not found`.
        // `_exitVerdictClients` is the retained set of sockets that viewed this session and left the view.
        const recipients = new Set([
          ...(Array.isArray(runtime.session.clients) ? runtime.session.clients : []),
          ...(Array.isArray(runtime.session._exitVerdictClients) ? runtime.session._exitVerdictClients : []),
        ]);
        for (const client of recipients) {
          if (client.readyState === 1) runtime._wsSend(client, payload);
        }
      };

      const flushExitTailBuffers = () => {
        if (runtime.outputFlushTimer) { clearTimeout(runtime.outputFlushTimer); flushOutput(); }
        runtime._flushInteractiveSyncFrameBuffer();
        runtime._flushCodexComposerSemanticHold();
        if (runtime._scrollbackDbTimer) { clearTimeout(runtime._scrollbackDbTimer); runtime._flushScrollbackToDb(); }
      };

      const runAfterExitDrain = (fn) => {
        const hasApprovalTransitionSnapshotPending = _approvalTransitionSnapshotPendingForExit();
        if (hasApprovalTransitionSnapshotPending) runtime.session._approvalTransitionExitPending = true;
        if (agentType !== 'codex' && !hasApprovalTransitionSnapshotPending) {
          fn();
          return;
        }
        const timer = setTimeout(fn, 250);
        if (timer && typeof timer.unref === 'function') timer.unref();
      }

      // Propagate user-renamed title to the Claude Code session ID.
      // CTM uses its own UUID for sessions, but Claude Code creates a separate
      // JSONL file with its own UUID. Without bridging, the rename is lost
      // when the session appears in "recent sessions" (which uses the JSONL ID).
      // If _claudeSessionId wasn't detected yet (session exited before the 20s timer),
      // attempt detection now — the JSONL file should exist by exit time.
      if (!runtime.session._claudeSessionId && runtime.session._detectClaudeSession) {
        runtime.session._detectClaudeSession();
      }
      _runReadPoolOp('readLaunchMetadata', {
        dbPath: dbModule.getDbPath(), sessionId: runtime.id, telemetryReason: 'session-exit-title',
      }, { timeoutMs: 5000 }).then((metadata) => {
        const titleInfo = metadata?.title;
        // Propagate a rank >= 40 row (user or program) and forward its stored SOURCE
        // rather than re-deriving `user`. The projection currently carries only {title,userRenamed}
        // (workers/read-pool-worker/parts/02-parse-json.js), so a program row is not yet reachable here.
        if (titleInfo?.title && titleRank(titleInfo) >= 40 && runtime.session._claudeSessionId) {
          return _detachOwnerMutation('propagate-user-title', () => {
            dbModule.setSessionTitleNew(runtime.session._claudeSessionId, titleInfo.title, titleInfo.userRenamed === true, { source: titleInfo.titleSource || 'user' });
            // Re-assert the mirror on the same
            // exit-time propagation path. Never awaited; mirrorSessionTitle never throws
            // — this catch is defensive only.
            void mirrorSessionTitle({ db: dbModule, sessionId: runtime.session._claudeSessionId }).catch((error) => { void error; });
          });
        }
        return null;
      }).catch((error) => { void error; });

      if (shouldAutoRestart) {
        // The asynchronous launch preflight owns missing-resume detection. It returns a typed
        // blocked state without spawning, so crash recovery never scans provider roots on main.
        sendExitPayload('restarting');
        runtime.sessionEvents.emit('session:crashed', { id: runtime.id, exitCode, signal, restartCount: restartCount + 1 });
        console.log(`  Session ${runtime.session.label || runtime.id.slice(0, 8)} crashed (exit ${exitCode}) — auto-restarting (attempt ${restartCount + 1}/${maxAutoRestarts})...`);

          // Brief delay before restart to avoid tight crash loops
          const delay = Math.min(2000 * Math.pow(2, restartCount), 15000); // 2s, 4s, 8s
          runtime.session._restartTimer = setTimeout(async () => {
            _clearApprovalTransitionSnapshotTimer();
            await runtime._destroySession(runtime.id, 'process-restart');
            queueEngine.onSessionExit(runtime.id);
            cleanAutoApprovalBuffer(runtime.id);
            cleanIdleNotify(runtime.id);

            try {
              const restartTitle = runtime.session.title || runtime.session.label;
              const model_id = runtime.session.model_id;

              // Launch-preset fallback: on the SECOND early-exit in a row for a
              // session that takes known-fallible flags (claude --resume, codex
              // --thread, etc.), drop the flag so the user keeps working with a
              // fresh session. Only applied once per id (`_fallbackApplied` guard).
              // Explicit-id providers rebuild their canonical resume args. Provider-native
              // continuation recipes without an id (notably OpenCode --continue) retain the
              // original recipe; handleCreatePrepared still reruns launch planning on every spawn.
              let retryArgs = _resumeRestartArgs(agentType, runtime.session, exitedBeforeResumeReady);
              const wasEarly = isEarlyExit({ createdAt: runtime.session.createdAt, exitedAt: Date.now() });
              if (wasEarly && !exitedBeforeResumeReady && restartCount >= 1 && !runtime.session._fallbackApplied) {
                const fb = resolveLaunchFallback(runtime.session.cmd, retryArgs);
                if (fb) {
                  console.log(`    ↪ Launch-preset fallback: ${fb.presetId} (${fb.reason})`);
                  retryArgs = fb.fallbackArgs;
                  runtime.session._fallbackApplied = true;
                  runtime.sessionEvents.emit('session:launch-fallback', {
                    id: runtime.id, presetId: fb.presetId, reason: fb.reason, origArgs: runtime.session.args, fallbackArgs: retryArgs,
                  });
                }
              }

              await handleCreatePrepared(null, {
                id: runtime.id,
                title: restartTitle,
                label: restartTitle,
                cmd: runtime.session.cmd,
                args: retryArgs,
                cwd: runtime.session.cwd,
                env: { ...(runtime.session._launchEnvOverrides || {}) },
                model_id,
                _isRestore: true,
                _ctmOriginalCreatedAt: runtime.session._ctmOriginalCreatedAt,
                _autoRestartCount: restartCount + 1,
                _fallbackApplied: runtime.session._fallbackApplied,
                // A retry replaces the PTY, not the CTM session. Preserve the sockets that
                // subscribed to the original session so the replacement's lifecycle events
                // (including the terminal resume-blocked event) retain the same owners.
                _resumeClients: Array.isArray(runtime.session.clients) ? runtime.session.clients.slice() : [],
              });
              console.log(`    ✓ Restarted ${restartTitle || runtime.id.slice(0, 8)}`);
            } catch (e) {
              console.log(`    ✗ Restart failed: ${e.message}`);
              // Startup task was already in DB from original create — leave it for
              // manual restart or next CTM boot
              runtime.broadcastSessionList(true, { reason: 'resume-restart-failed' });
            }
        }, delay);
        return;
      }

      const exitPersistence = sessionExitPersistenceDecision({
        intentionalKill: !!runtime.session._intentionalKill,
        exitCode,
        signal, exitSource,
        isResumable, hostClosed: exitEvent?.hostClosed === true, agentType: agentType || 'shell', /* DetectAgentType is null for a plain $SHELL; `|| 'shell'` is the same classification 53-restore-task.js:330 uses */
        resumeContext: resumeExitContext(runtime.session), deferOnAbnormalExit: sessionPolicy(runtime.session).deferOnAbnormalExit,
      });
      runtime.session._ptyExitLifecycle.stage = `persistence-${String(exitPersistence.action || 'unknown')}`;
      if (exitPersistence.action === 'defer') {
        const latestResumeExit = resumeExitContext(runtime.session);
        const label = getAgentCapabilities(agentType).label || 'The agent';
        // The block comes from the exit EVIDENCE -- an unknown exit yields null (defer with no block: exited, and the next input resumes it).
        const block = deferBlockForExit({ exitPersistence, latestResumeExit, exitCode, signal, autoRestartCount: runtime.session._autoRestartCount || 0, label, hostClosed: exitEvent?.hostClosed === true });
        if (block && !isSessionResumeBlocked(runtime.id)) {
          markSessionResumeBlocked(runtime.id, {
            ...block,
            detail: resumeFailureDetail(agentType, runtime.session._resumeAttemptOutput || ''),
            agentType,
          }, 'response-defer');
        }
        // Keep the CTM identity and startup recipe as a deferred placeholder. Retiring the startup task here would make
        // retry impossible. Failed resume mirrors also stay provisional so they cannot replace the known-good seed with startup noise.
        runAfterExitDrain(() => {
          // The defer teardown is likewise generation-blind by id. Capture the run
          // and fence on it; a same-id successor skips every id-keyed cleanup below. The closure-local
          // writes to `runtime.session.*` (the captured object) still run -- none of them touch the id.
          const capturedSession = runtime.session;
          const superseded = !(runtime.sessionRegistry && runtime.sessionRegistry.get(runtime.id) === capturedSession);
          runtime.session._ptyExitLifecycle.stage = 'defer-finalizing';
          flushExitTailBuffers();
          runtime._destroySession(runtime.id, 'process-teardown', { deleteSession: false, expectSession: capturedSession })
            .catch(error => _reportWorkerIpc('destroy-after-cancel', error, runtime.id));
          runtime.session.pid = null;
          runtime.session.ptyProcess = null;
          runtime.session._restoreDeferred = true;
          runtime.session._restoreDeferredAt = Date.now();
          runtime.session._restoreStarting = false;
          runtime.session._lifecycleState = 'deferred';
          runtime._markServerSessionTurnClosed(runtime.session, Date.now(), 'session-exit'); // PROCESS_EXIT, never a dead wait
          // Read the flag, never assert it -- a defer with no block is "exited, resumes on input", not "resuming".
          runtime.session._resumeBlocked = isSessionResumeBlocked(runtime.id);
          runtime.session._exitPersistenceReason = exitPersistence.reason;
          runtime.session._restoreTask = {
            session_id: runtime.id,
            label: runtime.session.title || runtime.session.label,
            cmd: runtime.session.cmd,
            args: Array.isArray(runtime.session.args) ? runtime.session.args.slice() : [],
            cwd: runtime.session.cwd,
            model_id: runtime.session.model_id,
            model_provider: runtime.session.model_provider,
            created_at: runtime.session._ctmOriginalCreatedAt || runtime.session.createdAt,
            branch: runtime.session.branch,
            worktree_path: runtime.session.worktree_path,
          };
          runtime.session._ptyExitLifecycle.stage = 'deferred';
          runtime.session._ptyExitLifecycle.completedAt = Date.now();
          // Only the run that owns the id may run these id-keyed follow-ups.
          if (superseded) return;
          queueEngine.onSessionExit(runtime.id);
          cleanAutoApprovalBuffer(runtime.id);
          cleanIdleNotify(runtime.id);
          try { statusHooks.unregisterSession(runtime.id); } catch (error) { void error; }
          runtime._announceLiveDefer(runtime.session, runtime.id, 'crash-defer'); // The open tab learns of the live defer
          runtime.broadcastSessionList(true, { reason: 'session-crash-defer' });
        });
        return;
      }

      const completeNormalExit = () => {
        runtime._markServerSessionTurnClosed(runtime.session, Date.now(), 'session-exit');
        sendExitPayload('exit');
        runtime.sessionEvents.emit('session:exited', { id: runtime.id, exitCode, signal, intentional: !!runtime.session._intentionalKill });
        const retireExitedSession = async () => {
          _clearApprovalTransitionSnapshotTimer();
          // This deferred teardown belongs to the run that scheduled it. Object
          // identity is the token: compute supersession BEFORE the destroy (which, with deleteSession
          // true, removes the map entry) so a same-id successor installed inside the 750 ms retire
          // window (worker resume, auto-restart, restore) is never torn down or cleaned up by its
          // predecessor. `sessionRegistry` is `S.sessions` -- the SAME map `_destroySession` reads.
          const capturedSession = runtime.session;
          const superseded = !(runtime.sessionRegistry && runtime.sessionRegistry.get(runtime.id) === capturedSession);
          // A worker session keeps its in-memory row (deleteSession:false) so a
          // caller polling worker-status right after this exit still finds
          // session._exitCode -- deleting it here would collapse getWorkerStatus's
          // `!session` branch back to 'exited'/row-existence, which can't distinguish a
          // genuine failure from a clean teardown. Mirrors server.js's attached-path exit
          // handler; non-worker sessions keep today's behaviour exactly.
          // The session-list broadcast below must wait for the destroy: _destroySession
          // deletes the map row at its end, so broadcasting earlier re-lists the closed tab.
          await runtime._destroySession(runtime.id, 'process-teardown', { ...(isWorkerSession ? { deleteSession: false } : {}), expectSession: capturedSession })
            .catch(error => _reportWorkerIpc('destroy-after-cancel', error, runtime.id));
          // The id now names a different run -- none of the id-keyed cleanups below
          // may run against it. (Closure-local cleanup of the captured object already ran above.)
          if (superseded) return;
          agentSessionKernel.forgetSession(runtime.id);
          sessionDiagnostics.clear(runtime.id); // Session fully retired -- ring must not outlive it
          _clearScrollbackOnDbOwner(runtime.id).catch((error) => { void error; });
          queueEngine.onSessionExit(runtime.id);
          cleanAutoApprovalBuffer(runtime.id);
          cleanIdleNotify(runtime.id);
          try { statusHooks.unregisterSession(runtime.id); } catch (e) { void e; /* non-fatal */ }
          if (_sessionStream && runtime.session._claudeSessionId) _sessionStream.removeSession(runtime.session._claudeSessionId);
          runtime.broadcastSessionList(true, { reason: 'session-exit' });

          // Fresh-cache the conversation rows immediately on exit,
          // so the review page serves from DB without waiting for the background scan.
          // Compact-pair handling lives in importSessionFile: when both <id>.jsonl
          // and <id>.jsonl.bak exist (Claude Code's /compact rotation), it merges
          // both into one cached row.
          if (runtime.session._claudeSessionId && runtime.session._claudeProjectDir) {
            const agentId = runtime.session._claudeSessionId;
            // Queue the full importer on the db-owner worker; do not parse/write the
            // transcript on the main loop during session teardown.
            void requestTargetedConversationImport(agentId, 'session-exit-fresh-cache', {
              cursorOnly: false,
              priority: 'low',
            }).catch((error) => { void error; /* expected: fresh-cache-on-exit import can fail; the review page just falls back to waiting for the periodic background conversation scan instead of serving from the pre-warmed cache, no data is lost */ });
          }
        };
        scheduleExitedSessionRetire(retireExitedSession, setTimer);
      };

      const finishNormalExit = () => {
        if (runtime.session._intentionalKill) {
          _retireStartupTaskBeforeExitAck(runtime.id, 'session-exit')
            .finally(completeNormalExit);
        } else {
          _retireStartupTaskOnDbOwner(runtime.id, 'session-exit', { exitingSession: runtime.session }).catch((error) => { void error; });
          completeNormalExit();
        }
      };

      runAfterExitDrain(() => {
        flushExitTailBuffers();
        if (agentType === 'codex' && !runtime.session._claudeSessionId && runtime.session._detectCodexSession) {
          Promise.resolve(runtime.session._detectCodexSession()).catch((e) => console.error('[codex-detect] on-exit error:', e.message));
        }
        _sendApprovalTransitionSnapshotBeforeExit(() => {
          _sendFinalCleanSnapshotBeforeExit(() => {
            finishNormalExit();
          }, { exitCode, signal });
        }, { exitCode, signal });
      });
    };

  const startupCommit = ptyStartupAttempt.reservation.attach({
      onData: ptyDataHandler,
      onExit: onPtyExit,
    });

  runtime.session._ptyLifecycleAttached = true;

  runtime.session._ptyStartupBufferedBytes = Math.max(0, Number(startupCommit.bufferedBytes || 0));

  runtime.session._ptyStartupEarlyExit = startupCommit.earlyExit === true;

  ptyStartupAttempt.attached = true;
  return runtime;
}

module.exports = { installResponseRuntime, finalizeProviderSession, _revokeWorkerTokenOnCreatePathExit, scheduleExitedSessionRetire, RETIRE_EXITED_SESSION_DELAY_MS };
