'use strict';

const { buildPtyResizeAppliedDetail } = require('../geometry-diagnostic-rows');

// forward the host's ConPTY descriptor to every snapshot/attach payload, and only when
// the session record actually carries one. Spread of `{}` adds no key at all, so
// on every other platform the payload is byte-identical to before -- never `windowsPty: null`.
// The record's `windowsPty` is written where the host's `started` frame is already handled -- the
// `ptyProcess.onStarted` subscriber in lib/session-create/provider-process/parts/02-create-provider.js
// (the only other subscriber in the tree). It deliberately does not live here:
// `installAttachmentRuntime` is frozen at 221 own-lines (lint/function-size-baseline.json,
// oss export view) with no headroom, and it must not be compacted or refactored to fit.
function _windowsPtyFields(session) {
  return session && session.windowsPty ? { windowsPty: session.windowsPty } : {};
}

function installAttachmentRuntime(runtime) {
  const { APPROVAL_TRANSITION_ECHO_RELEASE_MS, CTM_CODEX_SEMANTIC_MAX_BYTES, INTERACTIVE_SYNC_TORN_FRAME_MS, PLAN_CARD_CONVERGE_INTERVAL_MS, PLAN_CARD_CONVERGE_MAX_ATTEMPTS, _appendScrollbackOnDbOwner, _applyPrimaryPtyResize, _cacheSerializedSnapshot, _coalesceSnapshotSynchronizedFrames, _codexRolloutHistoryActive, _composeCodexRolloutResp, _markCtmUiRefreshActivitySuppression, _markTerminalLifecycleChanged, _noteTurnCompleteSnapshot, _ptyOutputInFlight, _recordWaitCleared, _selectionCardFpForSession, _sessionHasOpenTurn, _snapshotOutputMarker, _storeExitedTerminalSnapshot, _syncHeadlessEmitClamp, createBoundedOutputHold, createCompletedSyncFrameCoalescer, createInteractionConvergenceBudget, createTerminalClassifierCarry, dispatchMobileNotification, headlessFeedFlushDelay, headlessFeedShouldDeliver, headlessWorker, mobileNotifications, normalizeSnapshotScrollbackRows, shouldReleaseCompletedInteractiveSyncFrame } = runtime;
  runtime.outputBuf = '';

  runtime.outputBufBytes = 0;

  runtime.outputFlushTimer = null;

  let _headlessFeedBuf = '';

  let _headlessFeedTimer = null;

  let _headlessFeedStartedAt = 0;

  function _flushHeadlessFeed() {
      if (_headlessFeedTimer) {
        clearTimeout(_headlessFeedTimer);
        _headlessFeedTimer = null;
      }
      if (!_headlessFeedBuf) return;
      // Check the delivery guards BEFORE consuming the buffer. The old order cleared _headlessFeedBuf
      // first, so a guard-return silently DROPPED the pending 16ms batch from the mirror feed whenever
      // a resume replaced the session object (sessions.get(id) !== session) or session-host ownership
      // flipped — a real byte-drop under the crash-loop's session churn. Keep the buffer on a miss; it
      // re-flushes on the next _enqueueHeadlessFeed tick once delivery is possible again.
      if (!headlessFeedShouldDeliver({
        hasSession: runtime.sessionRegistry.has(runtime.id),
        sameSession: runtime.sessionRegistry.get(runtime.id) === runtime.session,
        hostOwnsLiveHeadless: runtime._sessionHostOwnsLiveHeadless(runtime.id),
      })) return;
      const batch = runtime.coalesceSyncFrames(_headlessFeedBuf);
      _headlessFeedBuf = '';
      _headlessFeedStartedAt = 0;
      headlessWorker.postMessage({ type: 'feed', sessionId: runtime.id, data: batch });
    }

  runtime._enqueueHeadlessFeed = function _enqueueHeadlessFeed(data) {
      if (!data) return;
      if (!_headlessFeedBuf) _headlessFeedStartedAt = Date.now();
      _headlessFeedBuf += data;
      const lastInputAt = Number(runtime.session._lastInputTs || runtime.session.lastUserInputAt || 0);
      const recentInput = lastInputAt > 0 && Date.now() - lastInputAt <= 1500;
      const delayMs = headlessFeedFlushDelay(_headlessFeedBuf, { recentInput });
      const remainingMs = Math.max(0, delayMs - (Date.now() - _headlessFeedStartedAt));
      if (_headlessFeedTimer) clearTimeout(_headlessFeedTimer);
      _headlessFeedTimer = setTimeout(_flushHeadlessFeed, remainingMs);
    };

  runtime.session._flushHeadlessFeed = _flushHeadlessFeed;

  runtime._scrollbackSeq = 0;

  runtime._scrollbackPendingChunks = [];

  runtime._scrollbackDbTimer = null;

  runtime._flushScrollbackToDb = function _flushScrollbackToDb() {
      runtime._scrollbackDbTimer = null;
      if (!runtime._scrollbackPendingChunks.length) return;
      if (runtime.session._scrollbackPrepareInFlight && runtime.session._scrollbackPreparePromise) {
        if (!runtime.session._scrollbackFlushAfterPrepare) {
          runtime.session._scrollbackFlushAfterPrepare = true;
          runtime.session._scrollbackPreparePromise.finally(() => {
            runtime.session._scrollbackFlushAfterPrepare = false;
            if (runtime._scrollbackPendingChunks.length) runtime._flushScrollbackToDb();
          });
        }
        return;
      }
      const toWrite = runtime._scrollbackPendingChunks;
      runtime._scrollbackPendingChunks = [];
      _appendScrollbackOnDbOwner(runtime.id, toWrite);
    };

  runtime.session._flushScrollbackToDb = runtime._flushScrollbackToDb;

  runtime.OUTPUT_BUDGET_BYTES = 65536;

  runtime.OUTPUT_BULK_FAST_PATH_BYTES = 64 * 1024;

  runtime.REDRAW_CLASSIFY_TAIL_BYTES = runtime._flushRedrawMarkers.DEFAULT_TAIL_BYTES;

  runtime._outputBudgetUsed = 0;

  runtime._outputBudgetResetTimer = null;

  runtime._budgetSnapshotPending = false;

  runtime._budgetSerializeRequested = false;

  runtime._budgetGraceUntil = 0;

  runtime._budgetSnapshotPendingSince = 0;

  runtime._budgetDirtyNotified = false;

  let _codexNativeRedrawUntil = 0;

  let _claudeTuiRedrawUntil = 0;

  let _interactiveSyncFrameBuffer = '';

  let _interactiveSyncFrameTimer = null;

  let _interactiveSyncFrameAgentType = '';

  let _interactiveSyncFrameStartedAt = 0;

  let _codexComposerSemanticHoldBatch = '';

  let _codexComposerSemanticHoldTimer = null;

  let _codexComposerSemanticHoldStartedAt = 0;

  let _codexComposerLastSemanticTokenState = null;

  runtime._activeFlushCoalesce = null;

  runtime._terminalClassifierCarry = createTerminalClassifierCarry();

  runtime._completedSyncFrameCoalescer = createCompletedSyncFrameCoalescer();

  runtime._completedSyncFrameReleaseTimer = null;

  runtime._bypassCompletedSyncFrameCoalescer = false;

  runtime._postSnapshotBuffer = '';

  runtime.POST_SNAPSHOT_BUFFER_MAX = 1024 * 256;

  runtime._isRecentCodexNativeSkillRedraw = function _isRecentCodexNativeSkillRedraw(batch, controlMarkers = null, classifiedText = null) {
      if (!batch || runtime.detectAgentType(runtime.session.cmd || '') !== 'codex') return false;
      const lastInputTs = runtime.session._lastInputTs || runtime.session.lastUserInputAt || 0;
      if (!lastInputTs || Date.now() - lastInputTs > 1500) return false;

      // Codex's native $-skill picker redraws the whole ratatui screen on each
      // keystroke. Those frames can exceed the generic bulk-output budget even
      // though they are interactive input echo, not command output. Keep the
      // predicate narrow so a large tool result after Enter still uses the normal
      // dirty/snapshot recovery path.
      const raw = String(batch);
      const hasAlternateScreenOrCursorRedraw = runtime.CTM_CLASSIFY_TAIL_BOUND
        ? !!(controlMarkers?.syncAny || controlMarkers?.codexCursor)
        : raw.includes('\x1b[?2026') || /\x1b\[[0-9;?]*[HJfK]/.test(raw);
      if (!hasAlternateScreenOrCursorRedraw) return false;

      // Detect against the VISIBLE tail only — the picker/composer state Codex is echoing is at
      // the end of the batch; a marker in an earlier superseded frame isn't on screen. Bounding
      // the strip+regex here is what removes the multi-hundred-ms classify block on big batches.
      const text = classifiedText === null
        ? runtime._flushRedrawMarkers.markerTailText(raw, runtime.stripAnsi, runtime.REDRAW_CLASSIFY_TAIL_BYTES)
        : classifiedText;
      return runtime._flushRedrawMarkers.hasCodexSkillRedrawMarkers(text);
    };

  runtime._isCodexNativeRedrawContinuation = function _isCodexNativeRedrawContinuation(batch, controlMarkers = null) {
      if (!batch || Date.now() > _codexNativeRedrawUntil) return false;
      if (runtime.detectAgentType(runtime.session.cmd || '') !== 'codex') return false;
      const lastInputTs = runtime.session._lastInputTs || runtime.session.lastUserInputAt || 0;
      if (!lastInputTs || Date.now() - lastInputTs > 1500) return false;
      const raw = String(batch);
      if (!runtime.CTM_CLASSIFY_TAIL_BOUND) {
        return raw.includes('\x1b[?2026') || /\x1b\[[0-9;?]*[HJfK]/.test(raw);
      }
      return !!(controlMarkers?.syncAny || controlMarkers?.codexCursor);
    };

  runtime._isCodexComposerInputRedraw = function _isCodexComposerInputRedraw(batch, controlMarkers = null) {
      if (!batch || runtime.detectAgentType(runtime.session.cmd || '') !== 'codex') return false;
      const until = Number(runtime.session._codexComposerRedrawUntil || 0);
      if (!runtime.session._codexComposerInputHasDollar && (!until || Date.now() > until)) return false;
      const raw = String(batch);
      if (!runtime.CTM_CLASSIFY_TAIL_BOUND) {
        return raw.includes('\x1b[?2026') || /\x1b\[[0-9;?]*[HJfK]/.test(raw);
      }
      return !!(controlMarkers?.syncAny || controlMarkers?.codexCursor);
    };

  runtime._isCodexSynchronizedTuiRedraw = function _isCodexSynchronizedTuiRedraw(batch, controlMarkers = null, classifiedText = null) {
      if (!batch || runtime.detectAgentType(runtime.session.cmd || '') !== 'codex') return false;
      const raw = String(batch);
      if (runtime.CTM_CLASSIFY_TAIL_BOUND) {
        if (!controlMarkers?.syncOn) return false;
        if (!controlMarkers.erase2J && !controlMarkers.erase3J && !controlMarkers.cursorHome) return false;
      } else {
        if (!raw.includes('\x1b[?2026h')) return false;
        if (!raw.includes('\x1b[2J') && !raw.includes('\x1b[3J') && !/\x1b\[[0-9;?]*H/.test(raw)) return false;
      }

      // Codex/ratatui uses synchronized full-screen repaint frames for running
      // status updates as well as composer input. Treat those as TUI redraws, not
      // bulk command output, or the generic output budget drops the latest frame
      // and forces visible dirty/snapshot repair while Codex is still working.
      const text = classifiedText === null
        ? runtime._flushRedrawMarkers.markerTailText(raw, runtime.stripAnsi, runtime.REDRAW_CLASSIFY_TAIL_BYTES)
        : classifiedText;
      return runtime._flushRedrawMarkers.hasCodexSyncTuiMarkers(text);
    };

  runtime._isClaudeTuiRedraw = function _isClaudeTuiRedraw(batch, controlMarkers = null, classifiedText = null) {
      if (!batch || runtime.detectAgentType(runtime.session.cmd || '') !== 'claude') return false;
      const raw = String(batch);
      if (!raw) return false;

      // Claude Code's Ink UI often uses cursor-forward layout and truecolor
      // instead of full cursor-up clears. Captured real CC tool turns are mostly
      // CSI-C positioning plus fold indicators, so do not key only on H/J/K.
      const hasTuiControl = runtime.CTM_CLASSIFY_TAIL_BOUND
        ? !!(controlMarkers?.syncOn || controlMarkers?.syncOff || controlMarkers?.claudeCursor)
        : raw.includes('\x1b[?2026h') ||
          raw.includes('\x1b[?2026l') ||
          /\x1b\[[0-9;?]*[ACHJKf]/.test(raw);
      if (!hasTuiControl) return false;

      const text = classifiedText === null
        ? runtime._flushRedrawMarkers.markerTailText(raw, runtime.stripAnsi, runtime.REDRAW_CLASSIFY_TAIL_BYTES)
        : classifiedText;
      return runtime._flushRedrawMarkers.hasClaudeTuiMarkers(text);
    };

  runtime._isClaudeTuiRedrawContinuation = function _isClaudeTuiRedrawContinuation(batch, controlMarkers = null) {
      if (!batch || Date.now() > _claudeTuiRedrawUntil) return false;
      if (runtime.detectAgentType(runtime.session.cmd || '') !== 'claude') return false;
      const raw = String(batch);
      if (!runtime.CTM_CLASSIFY_TAIL_BOUND) {
        return raw.includes('\x1b[?2026') || /\x1b\[[0-9;?]*[ACHJKf]/.test(raw);
      }
      return !!(controlMarkers?.syncAny || controlMarkers?.claudeCursor);
    };

  function _buildSgrBoundaries(text) {
      const sgrRe = /\x1b\[([0-9;]*)m/g;
      const boundaries = [];
      const state = { fg: null, fgSgr: null };
      let match;
      while ((match = sgrRe.exec(text))) {
        const params = String(match[1] || '')
          .split(';')
          .filter((part) => part !== '')
          .map((part) => Number(part));
        const codes = params.length ? params : [0];
        for (let i = 0; i < codes.length; i += 1) {
          const code = codes[i];
          if (code === 0) {
            state.fg = null;
            state.fgSgr = null;
          } else if (code === 39) {
            state.fg = null;
            state.fgSgr = null;
          } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
            state.fg = code;
            state.fgSgr = String(code);
          } else if (code === 38 && codes[i + 1] === 5 && Number.isFinite(codes[i + 2])) {
            state.fg = codes[i + 2];
            state.fgSgr = `38;5;${codes[i + 2]}`;
            i += 2;
          } else if (code === 38 && codes[i + 1] === 2 &&
              Number.isFinite(codes[i + 2]) &&
              Number.isFinite(codes[i + 3]) &&
              Number.isFinite(codes[i + 4])) {
            state.fg = `${codes[i + 2]};${codes[i + 3]};${codes[i + 4]}`;
            state.fgSgr = `38;2;${codes[i + 2]};${codes[i + 3]};${codes[i + 4]}`;
            i += 4;
          }
        }
        boundaries.push({ matchIndex: match.index, fg: state.fg, fgSgr: state.fgSgr });
      }
      return boundaries;
    }

  function _sgrStateFromBoundaries(boundaries, rawIndex) {
      let lo = 0;
      let hi = boundaries.length - 1;
      let ans = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (boundaries[mid].matchIndex < rawIndex) {
          ans = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (ans < 0) return { fg: null, fgSgr: null };
      return { fg: boundaries[ans].fg, fgSgr: boundaries[ans].fgSgr };
    }

  function _rawTokenIndexes(raw, token) {
      const indexes = [];
      if (!raw || !token) return indexes;
      let at = String(raw).indexOf(token);
      while (at >= 0) {
        indexes.push(at);
        at = String(raw).indexOf(token, at + Math.max(1, token.length));
      }
      return indexes;
    }

  function _codexComposerSemanticTokenState(batch) {
      const raw = String(batch || '');
      if (!raw || runtime.detectAgentType(runtime.session.cmd || '') !== 'codex') return null;
      // Skip the cosmetic semantic-token pass on oversize batches (e.g. a long wrapped-command
      // approval prompt). Classifying it is the historic event-loop blocker; the frame still
      // renders correctly without the dim/recolor restyle. Ceiling disabled when set to 0.
      if (CTM_CODEX_SEMANTIC_MAX_BYTES > 0 && raw.length > CTM_CODEX_SEMANTIC_MAX_BYTES) return null;
      if (!raw.includes('\x1b[?2026') && !/\x1b\[[0-9;?]*[HJKf]/.test(raw)) return null;

      const text = runtime.stripAnsi(raw);
      const promptIdx = Math.max(text.lastIndexOf('›'), text.lastIndexOf('>'));
      if (promptIdx < 0) return null;

      // Keep this scoped to the visible composer prompt. `Use /skills...` appears
      // above the prompt in Codex frames and should not classify the frame as
      // semantic by itself.
      let promptText = text.slice(promptIdx + 1, promptIdx + 501);
      const footerIdx = promptText.search(/\b(?:gpt-[\w.-]+|o\d|claude|sonnet|opus|haiku|deepseek|gemini|qwen|llama|mistral|kimi|moonshot)\b/i);
      if (footerIdx >= 0) promptText = promptText.slice(0, footerIdx);
      const tokenRe = /(?:[$/][A-Za-z0-9][A-Za-z0-9_.:-]*|\[(?:Image #[0-9]+(?::[^\]]*)?|Attached images?:[^\]]+)\])/g;
      const tokens = [];
      const seen = new Set();
      let match;
      while ((match = tokenRe.exec(promptText))) {
        const token = match[0];
        if (!seen.has(token)) {
          seen.add(token);
          tokens.push(token);
        }
      }
      if (!tokens.length) return null;

      const styledTokens = new Set();
      const tokenStyles = new Map();
      const sgrBoundaries = _buildSgrBoundaries(raw);
      for (const token of tokens) {
        const indexes = _rawTokenIndexes(raw, token);
        for (const rawIndex of indexes) {
          const sgrState = _sgrStateFromBoundaries(sgrBoundaries, rawIndex);
          if (sgrState.fg !== null) {
            styledTokens.add(token);
            if (sgrState.fgSgr) tokenStyles.set(token, sgrState.fgSgr);
            break;
          }
        }
      }
      return {
        at: Date.now(),
        tokens,
        styledTokens,
        tokenStyles,
        tokenCount: tokens.length,
        styledTokenCount: styledTokens.size,
      };
    }

  function _codexComposerSemanticTokenStyleFor(previous, token) {
      if (!previous || !token) return '';
      const styles = previous.tokenStyles;
      if (styles instanceof Map) return styles.get(token) || '';
      if (styles && typeof styles === 'object') return styles[token] || '';
      return '';
    }

  function _restyleCodexComposerSemanticDowngrade(batch, state, previous) {
      if (!batch || !state || !previous) return String(batch || '');
      const raw = String(batch);
      const sgrBoundaries = _buildSgrBoundaries(raw);
      const occurrences = [];
      for (const token of state.tokens || []) {
        if (!token || (state.styledTokens instanceof Set && state.styledTokens.has(token))) continue;
        const sgr = _codexComposerSemanticTokenStyleFor(previous, token);
        if (!sgr || !/^\d+(?:;\d+)*$/.test(sgr)) continue;
        const open = `\x1b[${sgr}m`;
        const indexes = _rawTokenIndexes(raw, token);
        for (const index of indexes) {
          const currentStyle = _sgrStateFromBoundaries(sgrBoundaries, index);
          if (currentStyle.fg !== null) continue;
          occurrences.push({
            index,
            end: index + token.length,
            open,
            close: '\x1b[39m',
          });
        }
      }
      if (!occurrences.length) return raw;

      occurrences.sort((a, b) => a.index - b.index || b.end - a.end);
      let out = '';
      let cursor = 0;
      for (const occurrence of occurrences) {
        if (occurrence.index < cursor) continue;
        out += raw.slice(cursor, occurrence.index);
        out += occurrence.open;
        out += raw.slice(occurrence.index, occurrence.end);
        out += occurrence.close;
        cursor = occurrence.end;
      }
      out += raw.slice(cursor);
      return out;
    }

  function _clearCodexComposerSemanticHoldTimer() {
      if (_codexComposerSemanticHoldTimer) clearTimeout(_codexComposerSemanticHoldTimer);
      _codexComposerSemanticHoldTimer = null;
    }

  runtime._markCodexNativeRedrawBudgetSafe = function _markCodexNativeRedrawBudgetSafe() {
      _codexNativeRedrawUntil = Date.now() + 1000;
      runtime._outputBudgetUsed = 0;
      if (runtime._budgetSnapshotPending && !runtime._budgetSerializeRequested) {
        if (runtime._outputBudgetResetTimer) {
          clearTimeout(runtime._outputBudgetResetTimer);
          runtime._outputBudgetResetTimer = null;
        }
        runtime._budgetSnapshotPending = false;
        runtime._budgetSnapshotPendingSince = 0;
        runtime._budgetDirtyNotified = false;
        runtime._postSnapshotBuffer = '';
      }
    };

  runtime._markClaudeTuiRedrawBudgetSafe = function _markClaudeTuiRedrawBudgetSafe() {
      _claudeTuiRedrawUntil = Date.now() + 1000;
      runtime._outputBudgetUsed = 0;
      if (runtime._budgetSnapshotPending && !runtime._budgetSerializeRequested) {
        if (runtime._outputBudgetResetTimer) {
          clearTimeout(runtime._outputBudgetResetTimer);
          runtime._outputBudgetResetTimer = null;
        }
        runtime._budgetSnapshotPending = false;
        runtime._budgetSnapshotPendingSince = 0;
        runtime._budgetDirtyNotified = false;
        runtime._postSnapshotBuffer = '';
      }
    };

  function _releaseHeldOutputState(data, reason) {
      if (!data) return false;
      runtime.sessionEvents.emit('session:output', { id: runtime.id, data });
      if (runtime.CTM_FLUSH_BYTE_CAP) {
        try {
          // State-sync is the only browser output protocol. Asking its mirror for
          // an authoritative keyframe releases the held state without replaying
          // raw ANSI alongside cell-diff frames.
          headlessWorker.postMessage({ type: 'keyframe-req', sessionId: runtime.id });
        } catch (error) {
          runtime.recordSessionDiagnostic(runtime.id, 'held-output-keyframe-failed', {
            reason,
            message: String(error?.message || error || '').slice(0, 300),
          });
        }
      }
      return true;
    }

  const _approvalTransitionHold = createBoundedOutputHold({
      delayMs: APPROVAL_TRANSITION_ECHO_RELEASE_MS,
      reason: 'approval-transition-ceiling',
      release: _releaseHeldOutputState,
    });

  runtime._releaseApprovalTransitionOutput = function _releaseApprovalTransitionOutput(reason = 'approval-transition-ceiling') {
      return _approvalTransitionHold.release(reason);
    };

  runtime._holdApprovalTransitionOutput = function _holdApprovalTransitionOutput(data) {
      return _approvalTransitionHold.append(data);
    };

  runtime.session._forceReleaseOutputHolds = (reason = 'forced') => {
      runtime._flushInteractiveSyncFrameBuffer();
      runtime._flushCodexComposerSemanticHold();
      runtime._releaseApprovalTransitionOutput(reason);
    };

  runtime._flushCodexComposerSemanticHold = function _flushCodexComposerSemanticHold() {
      _clearCodexComposerSemanticHoldTimer();
      if (!_codexComposerSemanticHoldBatch) return false;
      const data = _codexComposerSemanticHoldBatch;
      _codexComposerSemanticHoldBatch = '';
      _codexComposerSemanticHoldStartedAt = 0;
      runtime._markCodexNativeRedrawBudgetSafe();
      _releaseHeldOutputState(data, 'codex-composer-semantic-hold');
      return true;
    };

  runtime._releaseSupersededCodexComposerSemanticHold = function _releaseSupersededCodexComposerSemanticHold(reason = 'codex-composer-semantic-superseded') {
      _clearCodexComposerSemanticHoldTimer();
      const data = _codexComposerSemanticHoldBatch;
      _codexComposerSemanticHoldBatch = '';
      _codexComposerSemanticHoldStartedAt = 0;
      return _releaseHeldOutputState(data, reason);
    };

  function _armCodexComposerSemanticHoldTimer() {
      if (_codexComposerSemanticHoldTimer) return;
      _codexComposerSemanticHoldTimer = setTimeout(() => {
        _codexComposerSemanticHoldTimer = null;
        runtime._flushCodexComposerSemanticHold();
      }, 100);
      if (_codexComposerSemanticHoldTimer && typeof _codexComposerSemanticHoldTimer.unref === 'function') {
        _codexComposerSemanticHoldTimer.unref();
      }
    }

  runtime._holdOrCompleteCodexComposerSemanticFrame = function _holdOrCompleteCodexComposerSemanticFrame(batch, isRedraw) {
      if (!batch || !isRedraw) {
        if (_codexComposerSemanticHoldBatch && batch) {
          const held = _codexComposerSemanticHoldBatch;
          _codexComposerSemanticHoldBatch = '';
          _codexComposerSemanticHoldStartedAt = 0;
          _clearCodexComposerSemanticHoldTimer();
          return { held: false, batch: held + (batch || ''), isRedraw: true };
        }
        return { held: false, batch, isRedraw };
      }

      const state = _codexComposerSemanticTokenState(batch);
      if (state && state.styledTokenCount > 0) {
        _codexComposerLastSemanticTokenState = state;
        if (_codexComposerSemanticHoldBatch) {
          _codexComposerSemanticHoldBatch = '';
          _codexComposerSemanticHoldStartedAt = 0;
          _clearCodexComposerSemanticHoldTimer();
        }
        return { held: false, batch, isRedraw: true };
      }

      const previous = _codexComposerLastSemanticTokenState;
      const previousStyledTokens = previous && previous.styledTokens instanceof Set ? previous.styledTokens : null;
      const hasRecentStyledPrompt = !!(previous && previousStyledTokens && previousStyledTokens.size && Date.now() - previous.at < 5000);
      const overlapsStyledPrompt = !!(state && hasRecentStyledPrompt && state.tokens.some((token) => previousStyledTokens.has(token)));
      const previousStyledTokenList = previous && previousStyledTokens
        ? previous.tokens.filter((token) => previousStyledTokens.has(token))
        : [];
      const droppedRecentSemanticToken = !!(
        state &&
        hasRecentStyledPrompt &&
        previousStyledTokenList.some((token) => !state.tokens.includes(token))
      );
      const isSemanticDowngrade = !!(state && (overlapsStyledPrompt || droppedRecentSemanticToken));

      if (!isSemanticDowngrade) {
        if (_codexComposerSemanticHoldBatch) {
          const held = _codexComposerSemanticHoldBatch;
          _codexComposerSemanticHoldBatch = '';
          _codexComposerSemanticHoldStartedAt = 0;
          _clearCodexComposerSemanticHoldTimer();
          return { held: false, batch: held + batch, isRedraw: true };
        }
        return { held: false, batch, isRedraw: true };
      }

      if (overlapsStyledPrompt && !droppedRecentSemanticToken) {
        const restyled = _restyleCodexComposerSemanticDowngrade(batch, state, previous);
        if (restyled && restyled !== batch) {
          return { held: false, batch: restyled, isRedraw: true };
        }
      }

      // Codex/Ratatui can produce a complete but semantically lower-fidelity
      // composer frame immediately after a keypress. If the frame still contains
      // all known semantic tokens, restyle and send it synchronously above. Only
      // hold the rarer missing-token downgrade briefly, replacing it with the
      // latest downgrade if the user types again.
      if (!_codexComposerSemanticHoldStartedAt) _codexComposerSemanticHoldStartedAt = Date.now();
      _codexComposerSemanticHoldBatch = batch;
      _armCodexComposerSemanticHoldTimer();
      if (Date.now() - _codexComposerSemanticHoldStartedAt > 250) {
        runtime._flushCodexComposerSemanticHold();
      }
      return { held: true, batch: '', isRedraw: true };
    };

  function _clearInteractiveSyncFrameTimer() {
      if (_interactiveSyncFrameTimer) clearTimeout(_interactiveSyncFrameTimer);
      _interactiveSyncFrameTimer = null;
    }

  runtime._flushInteractiveSyncFrameBuffer = function _flushInteractiveSyncFrameBuffer() {
      _clearInteractiveSyncFrameTimer();
      if (!_interactiveSyncFrameBuffer) return false;
      const agentType = _interactiveSyncFrameAgentType || runtime.detectAgentType(runtime.session.cmd || '');
      const data = runtime._coalesceInteractiveSynchronizedFrames(_interactiveSyncFrameBuffer, true, agentType);
      _interactiveSyncFrameBuffer = '';
      _interactiveSyncFrameAgentType = '';
      _interactiveSyncFrameStartedAt = 0;
      if (agentType === 'codex') {
        runtime._markCodexNativeRedrawBudgetSafe();
      } else if (agentType === 'claude') {
        runtime._markClaudeTuiRedrawBudgetSafe();
      }
      _releaseHeldOutputState(data, 'interactive-sync-frame');
      return true;
    };

  function _armInteractiveSyncFrameTimer(delayMs = INTERACTIVE_SYNC_TORN_FRAME_MS) {
      if (_interactiveSyncFrameTimer) return;
      _interactiveSyncFrameTimer = setTimeout(() => {
        _interactiveSyncFrameTimer = null;
        runtime._flushInteractiveSyncFrameBuffer();
      }, delayMs);
      if (_interactiveSyncFrameTimer && typeof _interactiveSyncFrameTimer.unref === 'function') {
        _interactiveSyncFrameTimer.unref();
      }
    }

  runtime._holdOrCompleteInteractiveSyncFrame = function _holdOrCompleteInteractiveSyncFrame(batch, isRedraw) {
      if (!batch) return { held: false, batch, isRedraw };
      const raw = String(batch);
      const agentType = runtime.detectAgentType(runtime.session.cmd || '');
      const isKnownInteractiveSession = agentType === 'codex' || agentType === 'claude';
      const startsSyncFrame = raw.includes('\x1b[?2026h');
      const endsSyncFrame = raw.includes('\x1b[?2026l');
      if (!_interactiveSyncFrameBuffer && !startsSyncFrame) {
        return { held: false, batch, isRedraw };
      }
      if (!_interactiveSyncFrameBuffer && startsSyncFrame && !isKnownInteractiveSession && !isRedraw) {
        return { held: false, batch, isRedraw };
      }
      if (!_interactiveSyncFrameBuffer && startsSyncFrame && endsSyncFrame && (!isKnownInteractiveSession || !isRedraw)) {
        return { held: false, batch, isRedraw: true };
      }

      if (!_interactiveSyncFrameAgentType) _interactiveSyncFrameAgentType = agentType;
      if (!_interactiveSyncFrameStartedAt) _interactiveSyncFrameStartedAt = Date.now();
      _interactiveSyncFrameBuffer += raw;
      const endIndex = _interactiveSyncFrameBuffer.lastIndexOf('\x1b[?2026l');
      if (endIndex >= 0) {
        const endSeqLen = '\x1b[?2026l'.length;
        const completeFrame = _interactiveSyncFrameBuffer.slice(0, endIndex + endSeqLen);
        const trailing = _interactiveSyncFrameBuffer.slice(endIndex + endSeqLen);
        const trailingIncompleteSyncFrame = !!(trailing && trailing.includes('\x1b[?2026h') && !trailing.includes('\x1b[?2026l'));
        if (isKnownInteractiveSession && isRedraw) {
          // A complete Codex DEC-2026 frame is already atomic. Waiting another
          // 40ms cannot improve it, and an unrelated event-loop stall can stretch
          // that timer into seconds, exposing `/status` repaint history one frame
          // at a time. Release complete Codex frames now; only a trailing torn
          // frame remains buffered behind the existing bounded backstop.
          if (shouldReleaseCompletedInteractiveSyncFrame(agentType, isRedraw)) {
            if (trailingIncompleteSyncFrame) {
              // Release exactly the bytes being delivered. The prefix is coalesced on its
              // own; the torn tail left below stays RAW so the frame that completes it can still
              // be merged. Coalescing the whole buffer up front would release the raw prefix here.
              const releasedCompleteFrame = runtime._coalesceInteractiveSynchronizedFrames(completeFrame, true, agentType);
              _interactiveSyncFrameBuffer = trailing;
              _clearInteractiveSyncFrameTimer();
              _armInteractiveSyncFrameTimer();
              return { held: false, batch: releasedCompleteFrame, isRedraw: true };
            }
            _interactiveSyncFrameBuffer = runtime._coalesceInteractiveSynchronizedFrames(
              _interactiveSyncFrameBuffer,
              true,
              agentType
            );
            const completed = _interactiveSyncFrameBuffer;
            _interactiveSyncFrameBuffer = '';
            _interactiveSyncFrameAgentType = '';
            _interactiveSyncFrameStartedAt = 0;
            _clearInteractiveSyncFrameTimer();
            return { held: false, batch: completed, isRedraw: true };
          }
          _interactiveSyncFrameBuffer = runtime._coalesceInteractiveSynchronizedFrames(
            _interactiveSyncFrameBuffer,
            true,
            agentType
          );
          if (Date.now() - _interactiveSyncFrameStartedAt > 250) {
            const completed = _interactiveSyncFrameBuffer;
            _interactiveSyncFrameBuffer = '';
            _interactiveSyncFrameAgentType = '';
            _interactiveSyncFrameStartedAt = 0;
            _clearInteractiveSyncFrameTimer();
            return { held: false, batch: completed, isRedraw: true };
          }
          _armInteractiveSyncFrameTimer(trailingIncompleteSyncFrame ? INTERACTIVE_SYNC_TORN_FRAME_MS : 40);
          return { held: true, batch: '', isRedraw: true };
        }
        if (trailingIncompleteSyncFrame) {
          _interactiveSyncFrameBuffer = trailing;
          _armInteractiveSyncFrameTimer();
          return { held: false, batch: completeFrame, isRedraw: true };
        }
        const completed = _interactiveSyncFrameBuffer;
        _interactiveSyncFrameBuffer = '';
        _interactiveSyncFrameAgentType = '';
        _interactiveSyncFrameStartedAt = 0;
        _clearInteractiveSyncFrameTimer();
        return { held: false, batch: completed, isRedraw: true };
      }

      _armInteractiveSyncFrameTimer();
      return { held: true, batch: '', isRedraw: true };
    };

  runtime._coalesceInteractiveSynchronizedFrames = function _coalesceInteractiveSynchronizedFrames(batch, isRedraw, agentType = runtime.detectAgentType(runtime.session.cmd || '')) {
      void isRedraw;
      void agentType;
      // "Latest frame wins" is NOT valid for TUIs: a preceding partial frame may
      // clear stale picker rows, restore semantic styling, or repair a prompt row
      // while the latest frame only updates status/no-match rows. So we only apply
      // the ONE provably-safe rule: any COMPLETE synchronized frame that precedes
      // the LAST full-screen-clear (`\x1b[2J`, +optional `\x1b[3J`/home) frame in
      // the batch is wiped by that clear and can be dropped without information
      // loss. Partial frames (no leading full clear) and everything at/after the
      // last full-clear are preserved. Agent-agnostic; see lib/coalesce-sync-frames.js.
      return (runtime._activeFlushCoalesce || runtime.coalesceSyncFrames)(batch);
    };

  runtime.APPROVAL_TRANSITION_SNAPSHOT_SETTLE_MS = 120;

  function _terminalExitBanner(exitCode) {
      return `\r\n\x1b[90m[Process exited with code ${exitCode}]\x1b[0m\r\n`;
    }

  function _snapshotExitCode(opts = {}) {
      const exitCode = Number(opts.exitCode);
      return Number.isFinite(exitCode) ? exitCode : 0;
    }

  runtime._sendCleanSnapshot = function _sendCleanSnapshot(sessionId, onDone, opts = {}) {
      runtime._terminalClassifierCarry.reset();
      const restoreSource = opts.restoreSource || opts.source || 'clean-snapshot';
      const restoreReason = opts.reason || opts.restoreReason || restoreSource || 'clean-snapshot';
      const finalExitSnapshot = restoreSource === 'codex-final-exit'
        || restoreSource === 'claude-final-exit'
        || restoreSource === 'approval-transition-before-exit';
      // Safety: session may have been killed before the timer fired
      if (!runtime.sessionRegistry.has(sessionId) || (!finalExitSnapshot && (!runtime.session.clients || !runtime.session.clients.length))) {
        if (onDone) onDone({ skipped: true, reason: 'no-session-or-client' });
        return;
      }
      runtime._releaseSupersededCodexComposerSemanticHold();
      if (typeof runtime.session._flushHeadlessFeed === 'function') runtime.session._flushHeadlessFeed();
      const scrollbackRows = normalizeSnapshotScrollbackRows(runtime.session._snapshotScrollbackRows);
      const reqId = `clean-snap-${Date.now()}`;
      const outputMarker = opts.outputMarker != null
        ? String(opts.outputMarker)
        : _snapshotOutputMarker(runtime.session);
      // Codex rollout-backed history: request the native live region only (scrollback:0)
      // and prepend synthesized settled history. The final-exit frame is authoritative
      // (carries the exit banner) — never recompose it.
      const useRolloutHistory = !finalExitSnapshot && _codexRolloutHistoryActive(runtime.session, sessionId);
      const timer = setTimeout(() => {
        headlessWorker.off('message', onSnap);
        if (onDone) onDone({ skipped: true, reason: 'timeout', marker: outputMarker || undefined });
      }, opts.timeoutMs || 3000);
      const onSnap = (resp) => {
        if (resp.type !== 'serialized' || resp.requestId !== reqId) return;
        clearTimeout(timer);
        headlessWorker.off('message', onSnap);
        if (useRolloutHistory && resp.data) resp = _composeCodexRolloutResp(runtime.session, sessionId, resp);
        let stale = false;
        let currentMarker = '';
        if (resp.data) {
          const stored = _cacheSerializedSnapshot(runtime.session, resp, outputMarker, {
            dirty: !!opts.cacheDirty,
            restoreSource,
            reason: restoreReason,
            allowStaleCache: !!opts.allowStaleCache,
          });
          stale = !!stored.stale;
          currentMarker = stored.current || _snapshotOutputMarker(runtime.session);
          if (stale) {
            runtime.recordSessionDiagnostic(sessionId, 'clean-snapshot-stale-output-after-request', {
              requestId: reqId,
              reason: restoreReason,
              marker: stored.marker,
              current: stored.current,
            });
          }
        }
        if (stale && !opts.skipIfStale && !opts.allowStaleSnapshotData && !opts._staleRetryAttempted) {
          runtime.recordSessionDiagnostic(sessionId, 'clean-snapshot-stale-retry', {
            requestId: reqId,
            reason: restoreReason,
            marker: outputMarker || undefined,
            current: currentMarker || _snapshotOutputMarker(runtime.session),
            restoreSource,
          });
          runtime._sendCleanSnapshot(sessionId, onDone, {
            ...opts,
            outputMarker: currentMarker || _snapshotOutputMarker(runtime.session),
            _staleRetryAttempted: true,
          });
          return;
        }
        if (stale && opts.skipIfStale) {
          if (onDone) onDone({ skipped: true, stale: true, marker: outputMarker || undefined, current: currentMarker });
          return;
        }
        const allowStaleSnapshotData = !!opts.allowStaleSnapshotData || (finalExitSnapshot && opts._staleRetryAttempted);
        if (stale && !allowStaleSnapshotData) {
          const stalePayload = JSON.stringify({
            type: 'snapshot',
            id: sessionId,
            data: null,
            restoreSource,
            restoreReason,
            snapshotMarker: outputMarker || undefined,
            snapshotCurrentMarker: currentMarker || _snapshotOutputMarker(runtime.session),
            snapshotRequestId: reqId,
            stale: true,
            ..._windowsPtyFields(runtime.session),
          });
          for (const client of runtime.session.clients) {
            if (client.readyState === 1) runtime._wsSend(client, stalePayload);
          }
          if (onDone) onDone({ skipped: true, stale: true, marker: outputMarker || undefined, current: currentMarker || _snapshotOutputMarker(runtime.session) });
          return;
        }
        if (resp.data) {
          const exitBannerIncluded = finalExitSnapshot;
          const exitCode = exitBannerIncluded ? _snapshotExitCode(opts) : undefined;
          // Under content-frame-v2 the browser's synthetic banner write is refused (the server
          // mirror owns every cell), and the next frame repaint erases a banner the snapshot alone
          // carries. So the mirror gets the banner too: later frames then carry it. Once fed, the
          // mirror's own serialization already contains it -- never append a second copy.
          const mirrorHasExitBanner = exitBannerIncluded && runtime.session._exitBannerFedToMirror === exitCode;
          const rawSnapshotResp = exitBannerIncluded && !mirrorHasExitBanner
            ? { ...resp, data: String(resp.data || '') + _terminalExitBanner(exitCode) }
            : resp;
          if (exitBannerIncluded && !mirrorHasExitBanner
            && runtime.sessionRegistry.get(runtime.id) === runtime.session) {
            runtime.session._exitBannerFedToMirror = exitCode;
            headlessWorker.postMessage({ type: 'feed', sessionId: runtime.id, data: _terminalExitBanner(exitCode) });
          }
          const snapshotResp = {
            ...rawSnapshotResp,
            data: _coalesceSnapshotSynchronizedFrames(rawSnapshotResp.data),
          };
          // Plan-card convergence: judge "delivered" from the AUTHORITATIVE
          // serialized text (what this snapshot actually carries), not a racy
          // viewport read. Stash it for _ensurePlanCardDelivered and tag the
          // payload so the client repaints past its anti-flash gates.
          let planCardFp;
          if (opts.planCardConverge) {
            try { planCardFp = _selectionCardFpForSession(runtime.session, runtime.stripAnsi(String(snapshotResp.data || ''))).fp || null; }
            catch { planCardFp = null; }
            runtime.session._planCardLastAuthFp = planCardFp;
            // A composed snapshot that drops the alt-screen live region (a Codex/Claude
            // fullscreen overlay) can never carry the overlay's text — the compose
            // serves history-only in that case. Stash so _ensurePlanCardDelivered can
            // tell "will never converge" from "not painted yet" and stop re-probing.
            runtime.session._planCardLastComposeDroppedAlt =
              !!(snapshotResp.terminalSurface && snapshotResp.terminalSurface.viewport === 'alt-screen');
          }
          if (finalExitSnapshot) {
            _storeExitedTerminalSnapshot(sessionId, snapshotResp, restoreSource, {
              marker: currentMarker || outputMarker || _snapshotOutputMarker(runtime.session),
              exitCode,
              signal: opts.signal,
              exitBannerIncluded: true,
            });
          }
          const payload = JSON.stringify({
            type: 'snapshot', id: sessionId, data: snapshotResp.data,
            ptyCols: snapshotResp.cols, ptyRows: snapshotResp.rows,
            scrollback: snapshotResp.scrollback,
            restoreSource,
            restoreReason,
            codexRolloutComposed: snapshotResp.codexRolloutComposed || undefined,
            frameOwnedViewport: snapshotResp.frameOwnedViewport || undefined,
            terminalDisplayMode: snapshotResp.terminalDisplayMode || undefined,
            renderProjection: snapshotResp.renderProjection || undefined,
            snapshotMarker: outputMarker || undefined,
            snapshotCurrentMarker: currentMarker || _snapshotOutputMarker(runtime.session),
            snapshotRequestId: reqId,
            stale,
            allowStaleSnapshotData,
            exitCode,
            signal: exitBannerIncluded ? opts.signal : undefined,
            exitBannerIncluded,
            planCardFp: opts.planCardConverge ? (planCardFp || undefined) : undefined,
            ..._windowsPtyFields(runtime.session),
          });
          for (const client of runtime.session.clients) {
            if (client.readyState === 1) runtime._wsSend(client, payload);
          }
        }
        if (onDone) onDone({ skipped: !resp.data, stale, marker: outputMarker || undefined, current: currentMarker || _snapshotOutputMarker(runtime.session) });
      };
      headlessWorker.on('message', onSnap);
      headlessWorker.postMessage({
        type: 'serialize',
        sessionId,
        requestId: reqId,
        scrollback: useRolloutHistory ? 0 : scrollbackRows,
        queueWaitTimeoutMs: opts.queueWaitTimeoutMs,
      });
    };

  runtime.session._sendCleanSnapshot = runtime._sendCleanSnapshot;

  function _forceCleanFinalRenderOnIdle(sessionId, reason) {
      if (!runtime.session.ptyProcess) return;
      if (runtime.session._waitingForInput) return;                                   // never clobber a live approval prompt
      if (runtime.session._intentionalKill || runtime.session._exited || runtime.session._closing) return; // process-exit has its own paths
      if (runtime.session._restoreDeferred) return;                                   // disposed cold cache owns restore
      if (runtime._budgetSnapshotPending) {                                           // budget path will deliver its own snapshot
        runtime.session._idleFinalRenderTurnToken = runtime.session._activeTurnStartedAt || Date.now();
        return;
      }
      // One-shot per turn: the token only changes when a NEW turn opens, so a
      // flapping idle detector can't re-nudge within the same turn.
      const turnToken = runtime.session._activeTurnStartedAt || Date.now();
      if (runtime.session._idleFinalRenderTurnToken && runtime.session._idleFinalRenderTurnToken === turnToken) return;
      runtime.session._idleFinalRenderTurnToken = turnToken;
      const now = Date.now();
      if (runtime.session._lastIdleFinalRenderAt && now - runtime.session._lastIdleFinalRenderAt < 4000) return; // debounce vs the 500ms idle checker
      runtime.session._lastIdleFinalRenderAt = now;
      // False-positive resume / mid-stream: output came back → the live stream is
      // already repainting; a SIGWINCH now would duplicate in-flight scrollback.
      // Checked directly. (The old probe called _deferPrimaryPtyResizeIfStreaming
      // with the PTY's OWN dims, which can never defer — same-dims is a no-op
      // there — but DID bounce-cancel a legitimately pending CLIENT resize at
      // exactly the turn-idle moment it had been waiting for. A busy session's
      // dims then never converged: the PTY sat at one row count vs the client's other
      // for whole turns, Codex scrolled against the taller held mirror, and the
      // divergence painted interleaved ghost rows.)
      if (_ptyOutputInFlight(runtime.session)) {
        // False-positive idle: the turn is still live. Un-consume the one-shot
        // token so the REAL turn-finish (same token) still gets its clean render.
        runtime.session._idleFinalRenderTurnToken = null;
        return;
      }
      _markCtmUiRefreshActivitySuppression(runtime.session, 'idle-final-render');
      // A stream-deferred client resize has been waiting for THIS quiet moment.
      // Apply it now — the real SIGWINCH is itself the repaint-from-source nudge,
      // at the dims the client actually wants — then serialize the settled grid.
      const pend = runtime.session._pendingPtyResize;
      const pendCols = pend ? Number(pend.cols) || 0 : 0;
      const pendRows = pend ? Number(pend.rows) || 0 : 0;
      if (pend) {
        runtime.session._pendingPtyResize = null;
        if (pendCols > 0 && pendRows > 0
            && (pendCols !== Number(runtime.session._ptyCols || 0) || pendRows !== Number(runtime.session._ptyRows || 0))) {
          runtime.recordSessionDiagnostic(sessionId, 'pty-resize-deferred-apply', {
            cols: pendCols, rows: pendRows, cause: 'idle-final-render',
            heldMs: now - (Number(pend.queuedAt) || now), source: pend.source,
          });
          _applyPrimaryPtyResize(runtime.session, sessionId, pendCols, pendRows, { site: 'idle-final-render-pending' });
          setTimeout(() => {
            if (!runtime.sessionRegistry.has(sessionId) || runtime.session._waitingForInput || runtime.session._exited) return;
            if (runtime._budgetSnapshotPending) return;                 // budget path took over during the settle
            if (_sessionHasOpenTurn(runtime.session)) return;     // a new turn opened during settle → real resume, abort
            runtime._sendCleanSnapshot(sessionId, null, {
              restoreSource: 'clean-snapshot',
              reason: `turn-finished-idle:${reason || ''}`,
              allowStaleSnapshotData: true,
              planCardConverge: true,
            });
            _noteTurnCompleteSnapshot(runtime.session, sessionId, turnToken);
          }, 200);
          return;
        }
        // Pending equals the current grid — a genuine client bounce-back. Cancel it
        // (zero SIGWINCHes) and release any held emit clamp, then nudge as usual.
        _syncHeadlessEmitClamp(runtime.session, sessionId);
        runtime.recordSessionDiagnostic(sessionId, 'pty-resize-bounce-cancel', {
          cols: pendCols, rows: pendRows, source: 'idle-final-render',
        });
      }
      const cols = Number(runtime.session._ptyCols) || 120;
      const rows = Number(runtime.session._ptyRows) || 30;
      const nudgeCols = cols > 20 ? cols - 1 : cols + 1;
      try {
        // A same-size resize often emits no SIGWINCH, so the TUI does not repaint.
        // Nudge one column, then restore the real grid and snapshot after the app
        // has had a chance to redraw from its own source state. We restore to the
        // CURRENT grid (cols/rows) so no viewer's width changes — pure repaint.
        runtime.session.ptyProcess.resize(nudgeCols, rows);
        runtime.recordSessionDiagnostic(sessionId, 'pty-resize-applied', buildPtyResizeAppliedDetail({ site: 'idle-final-render-nudge', cols: nudgeCols, rows, intent: 'nudge-enter' }));
        headlessWorker.postMessage({ type: 'resize', sessionId, cols: nudgeCols, rows, nudge: 'enter' });
      } catch (error) { void error; }
      setTimeout(() => {
        if (!runtime.sessionRegistry.has(sessionId) || runtime.session._waitingForInput || runtime.session._exited) return;
        try {
          runtime.session.ptyProcess.resize(cols, rows);
          runtime.recordSessionDiagnostic(sessionId, 'pty-resize-applied', buildPtyResizeAppliedDetail({ site: 'idle-final-render-nudge', cols, rows, intent: 'nudge-exit' }));
        } catch (error) { void error; }
        headlessWorker.postMessage({ type: 'resize', sessionId, cols, rows, nudge: 'exit' });
        setTimeout(() => {
          if (!runtime.sessionRegistry.has(sessionId) || runtime.session._waitingForInput || runtime.session._exited) return;
          if (runtime._budgetSnapshotPending) return;                 // budget path took over during the settle
          if (_sessionHasOpenTurn(runtime.session)) return;     // a new turn opened during settle → real resume, abort
          runtime._sendCleanSnapshot(sessionId, null, {
            restoreSource: 'clean-snapshot',
            reason: `turn-finished-idle:${reason || ''}`,
            allowStaleSnapshotData: true,
            // If this settled final frame actually carries a selection card (e.g. an
            // AskUserQuestion that painted just before its banner set _waitingForInput), tag
            // it so the client force-accepts past its anti-flash gates. Non-card frames get a
            // null fp → planCardForce stays false → all anti-flash safety is preserved.
            planCardConverge: true,
          });
          _noteTurnCompleteSnapshot(runtime.session, sessionId, turnToken);
        }, 120);
      }, 80);
    }

  runtime.session._forceCleanFinalRenderOnIdle = _forceCleanFinalRenderOnIdle;

  function _setPlanDecisionPending(rollingFp) {
      const now = Date.now();
      const firstTime = runtime.session._waitingForInputReason !== 'plan';
      const existingPending = runtime.session._planCardPending;
      const since = (existingPending && existingPending.since) || now;
      runtime.session._planCardPending = {
        fp: rollingFp || '',
        since,
        interactionId: (existingPending && existingPending.interactionId) || `${runtime.session.id}:${since}`,
      };
      if (!runtime.session._planCardConvergenceBudget) {
        runtime.session._planCardConvergenceBudget = createInteractionConvergenceBudget({
          maxAttempts: PLAN_CARD_CONVERGE_MAX_ATTEMPTS,
        });
      }
      runtime.session._waitingForInput = true;
      runtime.session._waitingForInputReason = 'plan';
      runtime.session._waitingForInputMessage = 'Plan ready — choose how to proceed';
      if (firstTime) {
        runtime.session._waitingForInputAt = now;
        // Protect this wait from the incidental-output clear (significant-output
        // path) — the card's own paint is "significant output".
        runtime.session._lastNonResolvingWaitingInputAt = now;
        runtime.session._lastWaitingResolveInputAt = 0;
        runtime._markServerSessionTurnClosed(runtime.session, now, 'plan-decision');
        _markTerminalLifecycleChanged(runtime.session, 'waiting-for-input:plan');
        try {
          dispatchMobileNotification(mobileNotifications.notifyApproval({
            sessionId: runtime.session.id,
            source: 'plan-decision',
            createdAt: now,
          }));
        } catch (error) { void error; /* notification is best-effort */ }
        runtime.broadcastSessionList(true, { reason: 'plan-decision' });
      }
    }

  function _clearPlanDecisionPending(reason) {
      const hadPlanWait = runtime.session._waitingForInputReason === 'plan';
      if (!runtime.session._planCardPending && !hadPlanWait) return;
      if (runtime.session._planCardConvergeTimer) {
        clearTimeout(runtime.session._planCardConvergeTimer);
        runtime.session._planCardConvergeTimer = null;
      }
      runtime.session._planCardConvergeInFlight = false;
      if (runtime.session._planCardPending?.interactionId && runtime.session._planCardConvergenceBudget) {
        runtime.session._planCardConvergenceBudget.clear(runtime.session._planCardPending.interactionId);
      }
      runtime.session._planCardConvergeAttempt = 0;
      runtime.session._planCardPending = null;
      runtime.session._planCardDeliveredSeenFp = undefined;
      runtime.session._planCardDeliveredFp = undefined;
      runtime.session._planCardLastAuthFp = undefined;
      runtime.session._planCardLastComposeDroppedAlt = undefined;
      if (hadPlanWait) {
        _recordWaitCleared(runtime.session, `plan-decision-cleared:${reason || ''}`);
        runtime.session._waitingForInput = false;
        runtime.session._waitingForInputReason = '';
        runtime.session._waitingForInputMessage = '';
        runtime.session._waitingForInputAt = 0;
        runtime.session._lastNonResolvingWaitingInputAt = 0;
        runtime.session._lastWaitingResolveInputAt = Date.now();
        _markTerminalLifecycleChanged(runtime.session, `plan-decision-cleared:${reason || ''}`);
      }
      // Always refresh the sidebar when plan state drops — the input / pty-resumed
      // callers reset the wait reason BEFORE calling here, so hadPlanWait can be
      // false even though the Needs-You chip must clear now.
      runtime.broadcastSessionList(true, { reason: 'plan-decision-cleared' });
    }

  function _ensurePlanCardDelivered(reason) {
      if (!runtime.session.ptyProcess || runtime.session._exited || runtime.session._closing) return;
      const pending = runtime.session._planCardPending;
      if (!pending) return;
      if (runtime.session._planCardConvergeInFlight) return;
      if (runtime.session._planCardDeliveredSeenFp === pending.fp) return; // this content already delivered
      const budget = runtime.session._planCardConvergenceBudget || (runtime.session._planCardConvergenceBudget =
        createInteractionConvergenceBudget({ maxAttempts: PLAN_CARD_CONVERGE_MAX_ATTEMPTS }));
      const claim = budget.claim(pending.interactionId, pending.fp);
      if (!claim.allowed) {
        runtime.recordSessionDiagnostic(runtime.session.id, 'plan-card-convergence-exhausted', {
          interactionId: pending.interactionId,
          attempts: claim.attempts,
          reason: reason || '',
        });
        return;
      }
      if (runtime.session._planCardConvergeTimer) clearTimeout(runtime.session._planCardConvergeTimer);
      runtime.session._planCardConvergeTimer = setTimeout(() => {
        runtime.session._planCardConvergeTimer = null;
        const still = runtime.session._planCardPending;
        if (!still || still.interactionId !== pending.interactionId) return;
        let requested = 0;
        for (const client of runtime.session.clients || []) {
          if (!client || client.readyState !== 1 || !client.clientId) continue;
          headlessWorker.postMessage({ type: 'keyframe-req', sessionId: runtime.session.id, clientId: client.clientId, socketGeneration: Number(client.socketGeneration || 0) });
          requested += 1;
        }
        if (requested > 0) {
          runtime.session._planCardDeliveredSeenFp = still.fp;
          runtime.recordSessionDiagnostic(runtime.session.id, 'plan-card-live-keyframe-requested', {
            interactionId: still.interactionId,
            clients: requested,
            attempt: claim.attempts,
          });
        }
      }, PLAN_CARD_CONVERGE_INTERVAL_MS);
      runtime.session._planCardConvergeTimer.unref?.();
    }

  function _planCardOnDetect(rollingFp, reason) {
      const isPlanReason = (reason || 'plan') === 'plan';
      // Agent-authored AskUserQuestion/permission cards live in the inline normal-
      // buffer TUI; a choice detected while the PTY is in alt-screen is a provider
      // fullscreen overlay (e.g. claude's /model picker), not an agent card — never
      // arm convergence for it. Best-effort only: the tui-mode scan can miss a
      // transition, which is why the detectInteractionOwnership and the
      // compose-dropped-alt stop above both exist as further backstops.
      if (!isPlanReason && runtime.session._tuiModes && runtime.session._tuiModes.altScreen === true) return;
      if (isPlanReason) {
        // ExitPlanMode: first-class 'plan' Needs-You state + render convergence (unchanged).
        _setPlanDecisionPending(rollingFp);
      } else {
        // AskUserQuestion / permission cards already have their own Needs-You owner (the
        // choice/approval banner + idle-notify). Drive ONLY the render convergence so the card
        // frame is force-delivered, without touching the wait state (no ownership conflict).
        const existingPending = runtime.session._planCardPending;
        const since = (existingPending && existingPending.since) || Date.now();
        runtime.session._planCardPending = {
          fp: rollingFp || '',
          since,
          interactionId: (existingPending && existingPending.interactionId) || `${runtime.session.id}:${since}`,
        };
        if (!runtime.session._planCardConvergenceBudget) {
          runtime.session._planCardConvergenceBudget = createInteractionConvergenceBudget({
            maxAttempts: PLAN_CARD_CONVERGE_MAX_ATTEMPTS,
          });
        }
      }
      if (runtime.session._planCardDeliveredSeenFp !== rollingFp) {
        // A NEW/changed card fp (e.g. the card finished painting after a mid-paint capture)
        // re-opens the one-shot final render so a stuck "~95%-painted" frame can self-heal.
        runtime.session._idleFinalRenderTurnToken = 0;
        _ensurePlanCardDelivered('detect');
      }
    }

  async function _maybeDetectPlanCardNow(reason) {
      if (!runtime.session.ptyProcess || runtime.session._exited || runtime.session._closing) return;
      let clean = '';
      try { clean = runtime.stripAnsi((await runtime._getHeadlessViewportText(runtime.session.id)) || ''); }
      catch { return; }
      if (!clean) return;
      const card = _selectionCardFpForSession(runtime.session, clean);
      if (card.fp) {
        _planCardOnDetect(card.fp, card.reason);
      } else if (runtime.session._planCardPending) {
        _clearPlanDecisionPending(reason || 'card-gone');
      }
    }

  runtime.session._setPlanDecisionPending = _setPlanDecisionPending;

  runtime.session._clearPlanDecisionPending = _clearPlanDecisionPending;

  runtime.session._ensurePlanCardDelivered = _ensurePlanCardDelivered;

  runtime.session._planCardOnDetect = _planCardOnDetect;

  runtime.session._maybeDetectPlanCardNow = _maybeDetectPlanCardNow;
  return runtime;
}

module.exports = { installAttachmentRuntime };
